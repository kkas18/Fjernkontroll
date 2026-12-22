import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createKeyStore, createLgSession, describeSource, LG_STATE, MANIFEST_REVISION, NO_WAKE, PERMISSIONS, pointerUrls, RECONNECT_DELAYS, registrationPayload, SOURCE_MS } from '../lib/lg.mjs';
import { magicPacket, normalizeMac } from '../lib/wol.mjs';
import { UserError } from '../lib/errors.mjs';

const HOST = '192.168.1.42';
const TV_CERT = 'AA:BB:CC';

// Etterligner en LG-TV: svarer på registrering, pekersocket og SSAP-kall.
// silent: TV-en svarer ikke lenger (halvåpen forbindelse). failPointer: 'all' eller 'secure' pekersocketer feiler.
// foreground: appen eller inngangen TV-en viser (appId); foregroundDenied: TV-en oppgir ikke kilde.
function fakeTv({ failSecure = false, failAll = false, approve = true, muted = false, fingerprint = TV_CERT, pointerDenied = false, playState = null, failPointer = null, foregroundDenied = false } = {}) {
  const flags = { silent: false, foreground: 'com.webos.app.livetv' };
  const opened = [];
  const sockets = [];
  const sent = { control: [], pointer: [] };
  class FakeSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 1;
      this.kind = url.includes('pointer') ? 'pointer' : 'control';
      this.peerFingerprint = url.startsWith('wss:') ? fingerprint : null;
    }
    send(text) {
      sent[this.kind].push(text);
      if (this.kind !== 'control') return;
      const message = JSON.parse(text);
      if (flags.silent) return;
      const reply = (data) => queueMicrotask(() => this.emit('message', JSON.stringify(data)));
      if (message.type === 'register') {
        if (approve) reply({ type: 'registered', id: 'register_0', payload: { 'client-key': 'nøkkel-123' } });
        return;
      }
      const uri = message.uri;
      if (uri.endsWith('getPointerInputSocket') && pointerDenied) reply({ type: 'error', id: message.id, error: '401 insufficient permissions' });
      else if (uri.endsWith('getPointerInputSocket')) reply({ type: 'response', id: message.id, payload: { socketPath: `ws://${HOST}:3000/pointer` } });
      else if (uri.endsWith('getStatus')) reply({ type: 'response', id: message.id, payload: { mute: muted } });
      else if (uri.endsWith('connectionmanager/getinfo')) reply({ type: 'response', id: message.id, payload: { wifiInfo: { macAddress: 'A8-23-FE-01-02-03' } } });
      else if (uri.endsWith('listLaunchPoints')) reply({ type: 'response', id: message.id, payload: { launchPoints: [
        { id: 'netflix', title: 'Netflix', bgColor: '#E50914', icon: `http://${HOST}:3000/resources/netflix.png` },
        { id: 'com.palmdts.devmode', title: 'Developer Mode', systemApp: true, icon: 'http://evil.example/x.png' },
        { id: 'bad id!', title: 'Ugyldig' },
      ] } });
      else if (uri.endsWith('getExternalInputList')) reply({ type: 'response', id: message.id, payload: { devices: [
        { id: 'HDMI_1', label: 'HDMI 1', connected: true, appId: 'com.webos.app.hdmi1' }, { id: 'HDMI_2', label: 'PlayStation', connected: false, appId: 'com.webos.app.hdmi2' }, { id: 'bad id!', label: 'x' },
      ] } });
      else if (uri.endsWith('applicationManager/getForegroundAppInfo') && foregroundDenied) reply({ type: 'error', id: message.id, error: '401 insufficient permissions' });
      else if (uri.endsWith('applicationManager/getForegroundAppInfo')) reply({ type: 'response', id: message.id, payload: { appId: flags.foreground, returnValue: true } });
      else if (uri.endsWith('com.webos.media/getForegroundAppInfo') && !playState) reply({ type: 'error', id: message.id, error: '404 no such service' });
      else if (uri.endsWith('com.webos.media/getForegroundAppInfo')) reply({ type: 'response', id: message.id, payload: { foregroundAppInfo: [{ playState }] } });
      else if (uri.endsWith('getSystemInfo')) reply({ type: 'response', id: message.id, payload: { modelName: 'OLED55C14LB' } });
      else if (uri.endsWith('channelUp')) reply({ type: 'error', id: message.id, error: '401 insufficient permissions' });
      else reply({ type: 'response', id: message.id, payload: { returnValue: true } });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close');
    }
  }
  const openSocket = async (url, options = {}) => {
    opened.push(url);
    if (failAll || (failSecure && url.startsWith('wss:'))) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    if (url.includes('pointer') && (failPointer === 'all' || (failPointer === 'secure' && url.startsWith('wss:')))) {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    }
    if (url.startsWith('wss:') && options.expectFingerprint && options.expectFingerprint !== fingerprint) {
      throw Object.assign(new Error('mismatch'), { name: 'CertificateMismatch' });
    }
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket;
  };
  return { openSocket, opened, sent, sockets, flags };
}

function memoryKeys(initial = {}) {
  const keys = new Map(Object.entries(initial));
  return {
    keys,
    get: async (h) => keys.get(h),
    update: async (h, patch) => { keys.set(h, { ...keys.get(h), ...patch }); },
    remove: async (h) => { keys.delete(h); },
  };
}

const settle = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

async function readySession(options = {}) {
  const tv = fakeTv(options.tv);
  const keyStore = options.keyStore || memoryKeys();
  const lg = createLgSession({ keyStore, openSocket: tv.openSocket, log: () => {}, ...options.session });
  await lg.connect(HOST);
  await settle();
  return { tv, keyStore, lg };
}

test('parer, lagrer nøkkel, sertifikatavtrykk og MAC, og blir klar', async () => {
  const { tv, keyStore, lg } = await readySession();
  assert.equal(lg.ready, true);
  assert.equal(lg.state, LG_STATE.ready);
  assert.deepEqual(keyStore.keys.get(HOST), { key: 'nøkkel-123', rev: MANIFEST_REVISION, fingerprint: TV_CERT, mac: 'a8:23:fe:01:02:03' });
  assert.equal(lg.canWake, true);
  assert.equal(tv.opened[0], `wss://${HOST}:3001/`, 'prøver sikker port først');
});

test('faller tilbake til ws://:3000 for TV-er som ikke er låst', async () => {
  const { tv, lg } = await readySession({ tv: { failSecure: true } });
  assert.deepEqual(tv.opened.slice(0, 2), [`wss://${HOST}:3001/`, `ws://${HOST}:3000/`]);
  assert.equal(lg.ready, true);
});

test('en låst TV nedgraderes aldri til ukryptert ws://', async () => {
  const tv = fakeTv({ failSecure: true });
  const lg = createLgSession({ keyStore: memoryKeys({ [HOST]: { key: 'k', fingerprint: TV_CERT } }), openSocket: tv.openSocket, log: () => {} });
  await lg.connect(HOST);
  assert.deepEqual(tv.opened, [`wss://${HOST}:3001/`]);
  assert.equal(lg.ready, false);
  assert.equal(lg.state, LG_STATE.unreachable);
});

test('endret sertifikat stopper tilkoblingen og gir kode for ny paring', async () => {
  const keyStore = memoryKeys({ [HOST]: { key: 'k', fingerprint: 'GAMMELT' } });
  const tv = fakeTv();
  const lg = createLgSession({ keyStore, openSocket: tv.openSocket, log: () => {} });
  await lg.connect(HOST);
  assert.equal(lg.state, LG_STATE.certChanged);
  assert.equal(lg.code, 'cert-changed');
  assert.equal(tv.sent.control.length, 0, 'ingen nøkkel sendes til en ukjent motpart');
  await lg.forget(HOST);
  await lg.connect(HOST);
  await settle();
  assert.equal(lg.ready, true);
  assert.equal(keyStore.keys.get(HOST).fingerprint, TV_CERT);
});

test('kobler til igjen automatisk når en klar forbindelse faller ut', async () => {
  const { tv, lg } = await readySession({ session: { reconnectDelays: [5, 5] } });
  const control = tv.sockets.find((s) => s.kind === 'control');
  control.close();
  assert.equal(lg.state, LG_STATE.reconnecting);
  await settle(40);
  assert.equal(lg.ready, true);
  assert.ok(tv.sockets.filter((s) => s.kind === 'control').length >= 2);
});

test('gir tydelig tilstand når TV-en ikke kan nås', async () => {
  const lg = createLgSession({ keyStore: memoryKeys(), openSocket: fakeTv({ failAll: true }).openSocket, log: () => {} });
  await lg.connect(HOST);
  assert.equal(lg.ready, false);
  assert.equal(lg.state, LG_STATE.unreachable);
});

test('tidsavbrudd når paringen ikke godkjennes', async () => {
  const lg = createLgSession({ keyStore: memoryKeys(), openSocket: fakeTv({ approve: false }).openSocket, pairingTimeout: 20, log: () => {} });
  await lg.connect(HOST);
  assert.equal(lg.state, LG_STATE.pairing);
  await settle(40);
  assert.equal(lg.state, LG_STATE.pairingTimeout);
});

test('navigasjon via pekersocket, volum og slett via SSAP', async () => {
  const { tv, lg } = await readySession();
  await lg.command('Up');
  assert.equal(tv.sent.pointer.at(-1), 'type:button\nname:UP\n\n');
  await lg.command('VolumeUp');
  assert.equal(JSON.parse(tv.sent.control.at(-1)).uri, 'ssap://audio/volumeUp');
  await lg.command('Backspace');
  assert.deepEqual(JSON.parse(tv.sent.control.at(-1)).payload, { count: 1 });
});

test('Lyd av leser faktisk status før den veksler', async () => {
  const { tv, lg } = await readySession({ tv: { muted: true } });
  await lg.command('Mute');
  const last = JSON.parse(tv.sent.control.at(-1));
  assert.equal(last.uri, 'ssap://audio/setMute');
  assert.deepEqual(last.payload, { mute: false });
});

test('avvist kommando gir norsk feil', async () => {
  const { lg } = await readySession();
  await assert.rejects(lg.command('ChannelUp'), (e) => e instanceof UserError && /avviste/.test(e.message));
});

test('kommandoer før tilkobling avvises med tilstanden', async () => {
  const lg = createLgSession({ keyStore: memoryKeys(), openSocket: fakeTv().openSocket, log: () => {} });
  await assert.rejects(lg.command('Up'), (e) => e instanceof UserError && e.message === LG_STATE.idle);
});

test('apper: bare gyldige id-er, og bare kjente apper kan startes', async () => {
  const { tv, lg } = await readySession();
  assert.deepEqual(await lg.apps(), [
    { id: 'netflix', name: 'Netflix', system: false, color: '#E50914' },
    { id: 'com.palmdts.devmode', name: 'Developer Mode', system: true, color: null },
  ]);
  assert.equal(lg.iconUrl('netflix'), `http://${HOST}:3000/resources/netflix.png`);
  assert.equal(lg.iconUrl('com.palmdts.devmode'), null, 'ikoner fra andre verter avvises');
  assert.equal(lg.iconUrl('finnes-ikke'), null);
  assert.equal(lg.model, 'LG OLED55C14LB', 'modellnavnet hentes fra TV-en');
  await lg.launch('netflix');
  assert.deepEqual(JSON.parse(tv.sent.control.at(-1)).payload, { id: 'netflix' });
  await assert.rejects(lg.launch('com.webos.app.hack'), UserError);
});

test('slå på sender Wake-on-LAN til lagret MAC og kobler til igjen', async () => {
  const wol = [];
  const tv = fakeTv();
  const lg = createLgSession({
    keyStore: memoryKeys({ [HOST]: { key: 'k', mac: 'a8:23:fe:01:02:03' } }),
    openSocket: tv.openSocket,
    sendWol: async (mac, host) => { wol.push([mac, host]); },
    wakeDelays: [5],
    log: () => {},
  });
  await lg.powerOn(HOST);
  assert.deepEqual(wol, [['a8:23:fe:01:02:03', HOST]]);
  assert.equal(lg.state, LG_STATE.waking);
  await settle(40);
  assert.equal(lg.ready, true);
});

test('slå på uten kjent MAC gir forklaring', async () => {
  const lg = createLgSession({ keyStore: memoryKeys(), openSocket: fakeTv().openSocket, log: () => {} });
  await assert.rejects(lg.powerOn(HOST), (e) => e instanceof UserError && e.message === NO_WAKE);
});

test('Wake-on-LAN-pakken har riktig format', () => {
  assert.equal(normalizeMac('A8-23-FE-01-02-03'), 'a8:23:fe:01:02:03');
  assert.equal(normalizeMac('ikke en mac'), null);
  const packet = magicPacket('a8:23:fe:01:02:03');
  assert.equal(packet.length, 102);
  assert.ok(packet.subarray(0, 6).every((b) => b === 0xff));
  assert.equal(packet.subarray(96).toString('hex'), 'a823fe010203');
  assert.throws(() => magicPacket('x'), UserError);
});

test('nøkkellager: samtidige skrivinger går ikke tapt, filen er privat, gammelt format leses', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fjern-'));
  const file = path.join(dir, 'data', 'lg-keys.json');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify({ '10.0.0.1': 'gammel-nøkkel' }), { mode: 0o644 });
  const store = createKeyStore(file);
  await store.protect();
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await store.get('10.0.0.1'), { key: 'gammel-nøkkel' });
  await Promise.all(Array.from({ length: 10 }, (_, i) => store.update(`10.0.0.${i + 2}`, { key: `k${i}` })));
  const all = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(Object.keys(all).length, 11);
  await store.remove('10.0.0.1');
  assert.equal(await store.get('10.0.0.1'), undefined);
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter((f) => f.endsWith('.tmp')), []);
  await fs.rm(dir, { recursive: true, force: true });
});

test('registreringen ber om tillatelsen navigasjonen krever, uten falsk signatur', () => {
  const payload = registrationPayload(undefined);
  assert.ok(PERMISSIONS.includes('CONTROL_MOUSE_AND_KEYBOARD'));
  assert.deepEqual(payload.manifest.permissions, PERMISSIONS);
  assert.equal(payload.manifest.signatures, undefined);
  assert.equal(payload.pairingType, 'PROMPT');
  assert.equal(payload['client-key'], undefined);
});

test('nøkler fra eldre tillatelser gjenbrukes ikke, så TV-en spør på nytt', () => {
  assert.equal(registrationPayload({ key: 'gammel' })['client-key'], undefined);
  assert.equal(registrationPayload({ key: 'gammel', rev: 1 })['client-key'], undefined);
  assert.equal(registrationPayload({ key: 'ny', rev: MANIFEST_REVISION })['client-key'], 'ny');
});

test('avvist navigasjon gir forklaring og kode for ny paring', async () => {
  const logs = [];
  const tv = fakeTv({ pointerDenied: true });
  const lg = createLgSession({ keyStore: memoryKeys(), openSocket: tv.openSocket, log: (m) => logs.push(m) });
  await lg.connect(HOST);
  await settle();
  assert.equal(lg.ready, false);
  assert.equal(lg.state, LG_STATE.noPointer);
  assert.equal(lg.code, 'needs-repair');
  assert.ok(logs.some((m) => m.includes('401 insufficient permissions')), 'TV-ens feilmelding logges');
});

test('full fjernkontroll: tall, farger, guide og innstillinger går via pekersocketen', async () => {
  const { tv, lg } = await readySession();
  for (const [key, name] of [['Num7', '7'], ['Red', 'RED'], ['Guide', 'PROGRAM'], ['Settings', 'MENU'], ['Exit', 'EXIT']]) {
    await lg.command(key);
    assert.equal(tv.sent.pointer.at(-1), `type:button\nname:${name}\n\n`, key);
  }
  await lg.command('Enter');
  assert.equal(JSON.parse(tv.sent.control.at(-1)).uri, 'ssap://com.webos.service.ime/sendEnterKey');
});

test('YouTube-video spilles på TV-en med contentTarget (som casting)', async () => {
  const { tv, lg } = await readySession();
  await lg.playYoutube('rFZHOHl-L8A');
  const sent = JSON.parse(tv.sent.control.at(-1));
  assert.equal(sent.uri, 'ssap://system.launcher/launch');
  assert.equal(sent.payload.id, 'youtube.leanback.v4');
  assert.equal(sent.payload.params.contentTarget, 'https://www.youtube.com/tv?v=rFZHOHl-L8A');
  await assert.rejects(lg.playYoutube('x&list=evil'), UserError, 'ugyldig video-id avvises');
});

test('innganger: bare gyldige id-er, og bare kjente innganger kan velges', async () => {
  const { tv, lg } = await readySession();
  assert.deepEqual(await lg.inputs(), [{ id: 'HDMI_1', name: 'HDMI 1', connected: true }, { id: 'HDMI_2', name: 'PlayStation', connected: false }]);
  await lg.switchInput('HDMI_2');
  assert.deepEqual(JSON.parse(tv.sent.control.at(-1)).payload, { inputId: 'HDMI_2' });
  await assert.rejects(lg.switchInput('HDMI_9'), UserError);
});

test('én knapp for spill av / pause: følger TV-ens avspillingsstatus', async () => {
  const playing = await readySession({ tv: { playState: 'playing' } });
  await playing.lg.command('PlayPause');
  assert.equal(JSON.parse(playing.tv.sent.control.at(-1)).uri, 'ssap://media.controls/pause');
  const paused = await readySession({ tv: { playState: 'paused' } });
  await paused.lg.command('PlayPause');
  assert.equal(JSON.parse(paused.tv.sent.control.at(-1)).uri, 'ssap://media.controls/play');
});

test('én knapp for spill av / pause: veksler lokalt når TV-en ikke oppgir status', async () => {
  const { tv, lg } = await readySession();
  await lg.command('PlayPause');
  assert.equal(JSON.parse(tv.sent.control.at(-1)).uri, 'ssap://media.controls/play');
  await lg.command('PlayPause');
  assert.equal(JSON.parse(tv.sent.control.at(-1)).uri, 'ssap://media.controls/pause');
});


// ---------- Stabil forbindelse (mammas LG: «kobler til, men faller ut») ----------

test('TV-en lukker navigasjonen: forblir klar, og neste knappetrykk åpner en ny pekersocket', async () => {
  const { tv, lg } = await readySession();
  const first = tv.sockets.find((s) => s.kind === 'pointer');
  first.close();
  assert.equal(lg.ready, true, 'volum, apper og resten virker fortsatt');
  assert.equal(lg.state, LG_STATE.ready);
  await lg.command('Down');
  const pointers = tv.sockets.filter((s) => s.kind === 'pointer');
  assert.ok(pointers.length >= 2, 'ny pekersocket');
  assert.equal(tv.sent.pointer.at(-1), 'type:button\nname:DOWN\n\n');
  assert.equal(pointers.at(-1).readyState, 1);
});

test('navigasjonen åpnes også på nytt i bakgrunnen, så neste trykk går rett gjennom', async () => {
  const { tv, lg } = await readySession();
  tv.sockets.find((s) => s.kind === 'pointer').close();
  await settle(600);
  assert.equal(tv.sockets.filter((s) => s.kind === 'pointer' && s.readyState === 1).length, 1);
  await lg.command('Left');
  assert.equal(tv.sent.pointer.at(-1), 'type:button\nname:LEFT\n\n');
});

test('samtidige knappetrykk mens navigasjonen åpnes, deler ett forsøk', async () => {
  const { tv, lg } = await readySession();
  tv.sockets.find((s) => s.kind === 'pointer').close();
  await Promise.all([lg.command('Up'), lg.command('Up'), lg.command('Right')]);
  assert.equal(tv.sockets.filter((s) => s.kind === 'pointer').length, 2);
  assert.deepEqual(tv.sent.pointer.slice(-3).sort(), ['type:button\nname:RIGHT\n\n', 'type:button\nname:UP\n\n', 'type:button\nname:UP\n\n']);
});

test('kryptert TV: pekersocket på ws://…:3000 prøves som wss://…:3001 først', async () => {
  assert.deepEqual(pointerUrls(`ws://${HOST}:3000/resources/abc/netinput.pointer.sock`, true),
    [`wss://${HOST}:3001/resources/abc/netinput.pointer.sock`, `ws://${HOST}:3000/resources/abc/netinput.pointer.sock`]);
  assert.deepEqual(pointerUrls(`ws://${HOST}:3000/p`, false), [`ws://${HOST}:3000/p`]);
  assert.deepEqual(pointerUrls(`wss://${HOST}:3001/p`, true), [`wss://${HOST}:3001/p`]);
  const { tv, lg } = await readySession();
  assert.ok(tv.opened.includes(`wss://${HOST}:3001/pointer`));
  await lg.command('Up');
  assert.equal(tv.sent.pointer.at(-1), 'type:button\nname:UP\n\n');
});

test('kryptert TV der wss-pekersocketen feiler: faller tilbake til ws://…:3000', async () => {
  const { tv, lg } = await readySession({ tv: { failPointer: 'secure' } });
  const pointerOpens = tv.opened.filter((url) => url.includes('pointer'));
  assert.deepEqual(pointerOpens, [`wss://${HOST}:3001/pointer`, `ws://${HOST}:3000/pointer`]);
  await lg.command('Select');
  assert.equal(tv.sent.pointer.at(-1), 'type:button\nname:ENTER\n\n');
});

test('navigasjonen kan ikke åpnes: tydelig feil på piltaster, men volum virker', async () => {
  const { tv, lg } = await readySession({ tv: { failPointer: 'all' } });
  assert.equal(lg.ready, true);
  await assert.rejects(lg.command('Up'), (error) => error instanceof UserError && error.message === LG_STATE.pointerFailed);
  await lg.command('VolumeUp');
  assert.equal(JSON.parse(tv.sent.control.at(-1)).uri, 'ssap://audio/volumeUp');
});

test('død forbindelse: livstegn uten svar kobler til på nytt med lagret nøkkel', async () => {
  const { tv, lg } = await readySession({ session: { heartbeatMs: 0, heartbeatTimeout: 10, reconnectDelays: [20, 20] } });
  const controls = () => tv.sockets.filter((s) => s.kind === 'control');
  tv.flags.silent = true; // TV-en gikk i hvilemodus, eller telefonen byttet Wi‑Fi-punkt
  lg.keepAlive();
  await settle(25);
  assert.equal(lg.ready, true, 'ett uteblitt svar er ikke nok');
  lg.keepAlive();
  await settle(25);
  assert.equal(controls()[0].readyState, 3, 'den døde forbindelsen er lukket');
  assert.equal(lg.state, LG_STATE.reconnecting);
  tv.flags.silent = false;
  await settle(60);
  assert.equal(lg.ready, true, 'klar igjen');
  assert.ok(controls().length >= 2);
});

test('livstegn sendes bare når TV-en har vært stille, og ikke før den er klar', async () => {
  const tv = fakeTv({ approve: false });
  const lg = createLgSession({ keyStore: memoryKeys(), openSocket: tv.openSocket, log: () => {}, heartbeatMs: 0 });
  await lg.connect(HOST);
  const before = tv.sent.control.length;
  lg.keepAlive();
  assert.equal(tv.sent.control.length, before, 'ingen livstegn under paring');
  lg.disconnect();
  const { tv: tv2, lg: lg2 } = await readySession({ session: { heartbeatMs: 60_000 } });
  const count = tv2.sent.control.length;
  lg2.keepAlive();
  assert.equal(tv2.sent.control.length, count, 'nylig kontakt: ingen livstegn');
});

test('to kommandoer uten svar på rad kobler til på nytt', async () => {
  const { tv, lg } = await readySession({ session: { requestTimeout: 10, reconnectDelays: [20] } });
  tv.flags.silent = true;
  await assert.rejects(lg.command('VolumeUp'), /svarte ikke/);
  assert.equal(lg.ready, true);
  await assert.rejects(lg.command('VolumeDown'), /svarte ikke/);
  assert.equal(lg.state, LG_STATE.reconnecting);
  tv.flags.silent = false;
  await settle(50);
  assert.equal(lg.ready, true);
});

test('et svar imellom nullstiller tellingen', async () => {
  const { tv, lg } = await readySession({ session: { requestTimeout: 10 } });
  tv.flags.silent = true;
  await assert.rejects(lg.command('VolumeUp'), /svarte ikke/);
  tv.flags.silent = false;
  await lg.command('VolumeUp');
  tv.flags.silent = true;
  await assert.rejects(lg.command('VolumeUp'), /svarte ikke/);
  assert.equal(lg.ready, true, 'bare ett uteblitt svar siden forrige svar');
});

test('gjenoppkoblingen gir ikke opp etter et halvt minutt', () => {
  const total = RECONNECT_DELAYS.reduce((sum, ms) => sum + ms, 0);
  assert.ok(total >= 4 * 60_000, `prøver i ${total / 1000} s`);
  assert.ok(Math.max(...RECONNECT_DELAYS) <= 30_000, 'aldri mer enn 30 s mellom forsøkene');
});

test('forbindelsen faller ut mens navigasjonen hentes: kobler til på nytt, ikke «Par på nytt»', async () => {
  const { tv, lg } = await readySession({ session: { reconnectDelays: [20] } });
  const control = tv.sockets.find((s) => s.kind === 'control');
  tv.sockets.find((s) => s.kind === 'pointer').close();
  tv.flags.silent = true; // forespørselen om ny pekersocket blir hengende …
  const pressing = lg.command('Up').catch((error) => error);
  await settle(5);
  control.close(); // … og så faller forbindelsen ut
  await pressing;
  await settle(5);
  assert.notEqual(lg.code, 'needs-repair');
  assert.equal(lg.state, LG_STATE.reconnecting);
  tv.flags.silent = false;
  await settle(60);
  assert.equal(lg.ready, true);
});

// ---------- Hvilken kilde TV-en viser (TV-boks via HDMI, f.eks. Allente) ----------

test('kilde: HDMI-inngang får navnet brukeren har gitt den; apper og TV-kanaler gir ingen kilde', () => {
  const inputs = [{ id: 'HDMI_2', name: 'Allente', appId: 'com.webos.app.hdmi2' }];
  assert.deepEqual(describeSource('com.webos.app.hdmi2', inputs), { id: 'HDMI_2', name: 'Allente' });
  assert.deepEqual(describeSource('com.webos.app.hdmi3', inputs), { id: 'com.webos.app.hdmi3', name: 'HDMI 3' }, 'ukjent navn: HDMI-nummeret');
  assert.deepEqual(describeSource('com.webos.app.externalinput.component', []), { id: 'com.webos.app.externalinput.component', name: 'Ekstern kilde' });
  for (const appId of ['netflix', 'com.webos.app.livetv', 'youtube.leanback.v4', '', null, undefined, 42]) assert.equal(describeSource(appId, inputs), null, String(appId));
});

test('kilde: TV-en viser HDMI 2, og appen får vite at det er «PlayStation»', async () => {
  const { tv, lg } = await readySession();
  tv.flags.foreground = 'com.webos.app.hdmi2';
  lg.refreshSource();
  await settle();
  assert.deepEqual(lg.source, { id: 'HDMI_2', name: 'PlayStation' });
  assert.deepEqual(await lg.inputs(), [{ id: 'HDMI_1', name: 'HDMI 1', connected: true }, { id: 'HDMI_2', name: 'PlayStation', connected: false }], 'inngangslisten til appen er uendret');
});

test('kilde: hentes høyst hvert 4. sekund, og forsvinner når TV-en bytter til en app', async () => {
  const { tv, lg } = await readySession();
  const asked = () => tv.sent.control.filter((text) => text.includes('applicationManager/getForegroundAppInfo')).length;
  tv.flags.foreground = 'com.webos.app.hdmi1';
  const start = Date.now();
  lg.refreshSource(start);
  await settle();
  lg.refreshSource(start + 1000);
  await settle();
  assert.equal(asked(), 1, 'ingen ny forespørsel innen 4 s');
  assert.equal(lg.source?.name, 'HDMI 1');
  tv.flags.foreground = 'netflix';
  lg.refreshSource(start + SOURCE_MS + 1);
  await settle();
  assert.equal(asked(), 2);
  assert.equal(lg.source, null);
});

test('kilde: TV som ikke oppgir kilde, spørres ikke igjen, og ingenting annet påvirkes', async () => {
  const logs = [];
  const { tv, lg } = await readySession({ tv: { foregroundDenied: true }, session: { log: (line) => logs.push(line) } });
  const asked = () => tv.sent.control.filter((text) => text.includes('applicationManager/getForegroundAppInfo')).length;
  lg.refreshSource(Date.now());
  await settle();
  lg.refreshSource(Date.now() + 2 * SOURCE_MS);
  await settle();
  assert.equal(asked(), 1);
  assert.equal(lg.source, null);
  assert.equal(lg.ready, true);
  assert.equal(logs.filter((line) => line.includes('oppgir ikke kilde')).length, 1);
});

test('kilde: spørres ikke før TV-en er klar, og nullstilles ved frakobling', async () => {
  const tv = fakeTv({ approve: false });
  const lg = createLgSession({ keyStore: memoryKeys(), openSocket: tv.openSocket, log: () => {} });
  await lg.connect(HOST);
  lg.refreshSource();
  assert.equal(tv.sent.control.filter((text) => text.includes('applicationManager')).length, 0);
  lg.disconnect();
  const { tv: tv2, lg: lg2 } = await readySession();
  tv2.flags.foreground = 'com.webos.app.hdmi2';
  lg2.refreshSource();
  await settle();
  assert.ok(lg2.source);
  lg2.disconnect();
  assert.equal(lg2.source, null);
});
