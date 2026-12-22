// LG webOS via SSAP over WebSocket. Nyere firmware krever wss:// på port 3001 med et
// selvsignert sertifikat; eldre modeller bruker ws:// på port 3000. Sertifikatet låses ved
// første paring (trust on first use), og en låst TV faller aldri tilbake til ukryptert ws://.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { MAX_APPS, validAppId } from './validate.mjs';
import { openWebSocket } from './ws-client.mjs';
import { normalizeMac, sendWakeOnLan } from './wol.mjs';
import { tvVideoTarget } from './youtube.mjs';

// Samme tillatelser som LG-biblioteket i Home Assistant (aiowebostv). CONTROL_MOUSE_AND_KEYBOARD
// er påkrevd for pekersocketen (navigasjon); uten den svarer TV-en «401 insufficient permissions».
export const PERMISSIONS = [
  'APP_TO_APP', 'CLOSE', 'CONTROL_AUDIO', 'CONTROL_DISPLAY', 'CONTROL_INPUT_JOYSTICK',
  'CONTROL_INPUT_MEDIA_PLAYBACK', 'CONTROL_INPUT_MEDIA_RECORDING', 'CONTROL_INPUT_TEXT', 'CONTROL_INPUT_TV',
  'CONTROL_MOUSE_AND_KEYBOARD', 'CONTROL_POWER', 'CONTROL_TV_SCREEN', 'LAUNCH', 'LAUNCH_WEBAPP',
  'READ_APP_STATUS', 'READ_COUNTRY_INFO', 'READ_CURRENT_CHANNEL', 'READ_INPUT_DEVICE_LIST',
  'READ_INSTALLED_APPS', 'READ_LGE_SDX', 'READ_LGE_TV_INPUT_EVENTS', 'READ_NETWORK_STATE',
  'READ_NOTIFICATIONS', 'READ_POWER_STATE', 'READ_RUNNING_APPS', 'READ_SETTINGS', 'READ_TV_CHANNEL_LIST',
  'READ_TV_CURRENT_TIME', 'READ_UPDATE_INFO', 'SEARCH', 'TEST_OPEN', 'TEST_PROTECTED', 'TEST_SECURE',
  'UPDATE_FROM_REMOTE_APP', 'WRITE_NOTIFICATION_ALERT', 'WRITE_NOTIFICATION_TOAST', 'WRITE_SETTINGS',
];

// Økes når tillatelsene endres. En nøkkel fra en eldre revisjon gir ikke de nye tillatelsene,
// så da parer vi på nytt (TV-en viser forespørselen igjen) i stedet for å gjenbruke den.
export const MANIFEST_REVISION = 2;

export function registrationPayload(stored) {
  const reuseKey = stored?.key && stored.rev === MANIFEST_REVISION;
  return {
    forcePairing: false,
    pairingType: 'PROMPT',
    manifest: { manifestVersion: 1, appVersion: '1.1', permissions: PERMISSIONS },
    ...(reuseKey ? { 'client-key': stored.key } : {}),
  };
}

// Navigasjon går via pekersocketen, resten via SSAP-kall.
// Knappenavn for pekersocketen (samme liste som LG-fjernkontrollen; se homebridge-webos-tv).
export const LG_BUTTONS = Object.freeze({
  Up: 'UP', Down: 'DOWN', Left: 'LEFT', Right: 'RIGHT', Select: 'ENTER', Back: 'BACK', Home: 'HOME',
  Num0: '0', Num1: '1', Num2: '2', Num3: '3', Num4: '4', Num5: '5', Num6: '6', Num7: '7', Num8: '8', Num9: '9',
  Red: 'RED', Green: 'GREEN', Yellow: 'YELLOW', Blue: 'BLUE',
  Info: 'INFO', Guide: 'PROGRAM', List: 'LIST', Dash: 'DASH', Exit: 'EXIT', Settings: 'MENU',
  Subtitles: 'CC', Teletext: 'TELETEXT', Aspect: 'ASPECT_RATIO', Recent: 'RECENT',
});
export const LG_EXTRA_KEYS = Object.freeze([
  'Num0', 'Num1', 'Num2', 'Num3', 'Num4', 'Num5', 'Num6', 'Num7', 'Num8', 'Num9', 'Red', 'Green', 'Yellow', 'Blue',
  'Info', 'Guide', 'List', 'Dash', 'Exit', 'Settings', 'Subtitles', 'Teletext', 'Aspect', 'Recent', 'Enter',
]);
export const YOUTUBE_APP_ID = 'youtube.leanback.v4';
export const LG_REQUESTS = Object.freeze({
  VolumeUp: ['ssap://audio/volumeUp'],
  VolumeDown: ['ssap://audio/volumeDown'],
  PowerOff: ['ssap://system/turnOff'],
  Play: ['ssap://media.controls/play'],
  Pause: ['ssap://media.controls/pause'],
  Rewind: ['ssap://media.controls/rewind'],
  FastForward: ['ssap://media.controls/fastForward'],
  ChannelUp: ['ssap://tv/channelUp'],
  ChannelDown: ['ssap://tv/channelDown'],
  Backspace: ['ssap://com.webos.service.ime/deleteCharacters', { count: 1 }],
  Enter: ['ssap://com.webos.service.ime/sendEnterKey'],
});

export const LG_STATE = Object.freeze({
  idle: 'Frakoblet',
  connecting: 'Kobler til LG TV …',
  reconnecting: 'Forbindelsen falt ut. Kobler til igjen …',
  waking: 'Slår på TV-en …',
  pairing: 'Godkjenn paringen på TV-skjermen.',
  preparing: 'Paring godkjent. Klargjør navigasjon …',
  ready: 'Tilkoblet',
  unreachable: 'Fikk ikke kontakt med LG TV. Sjekk at den er på og at IP-adressen stemmer.',
  pairingTimeout: 'Paringen ble ikke godkjent i tide. Velg TV-en og prøv igjen.',
  rejected: 'TV-en avviste paringen. Velg TV-en og prøv igjen.',
  noPointer: 'TV-en ga ikke tilgang til navigasjon. Trykk «Par på nytt» og godkjenn forespørselen på TV-en.',
  pointerLost: 'Navigasjonen ble frakoblet. Velg TV-en for å koble til igjen.',
  pointerFailed: 'Fikk ikke kontakt med navigasjonen på TV-en. Prøv igjen om litt.',
  lost: 'LG TV ble frakoblet. Velg TV-en for å koble til igjen.',
  certChanged: 'TV-ens sertifikat er endret siden paringen. Det kan bety at noen utgir seg for TV-en. Par på nytt bare hvis TV-en er tilbakestilt eller oppdatert.',
});

// Gjenoppkobling når en klar forbindelse faller ut: raskt først, deretter hvert 30. sekund i ca. 4,5 minutter
// (TV-en kan være i ferd med å starte, eller telefonen bytter Wi‑Fi-punkt).
export const RECONNECT_DELAYS = Object.freeze([1000, 2000, 4000, 8000, 15_000, ...Array(8).fill(30_000)]);
// Livstegn: har TV-en vært stille så lenge mens appen er åpen, spør vi om lydstatus. To svar som uteblir
// betyr at forbindelsen er død (TV-en i hvilemodus, nytt Wi‑Fi-punkt), og da kobler vi til på nytt.
export const HEARTBEAT_MS = 15_000;
export const POINTER_URI = 'ssap://com.webos.service.networkinput/getPointerInputSocket';

// Pekersocketen (navigasjon): TV-en oppgir ofte ws://…:3000 selv når kontrollforbindelsen er kryptert,
// men nyere webOS har stengt port 3000. Da prøves wss://…:3001 først.
export function pointerUrls(socketPath, secure) {
  const match = /^ws:\/\/([^/]+):3000(\/.*)?$/.exec(socketPath);
  if (secure && match) return [`wss://${match[1]}:3001${match[2] || '/'}`, socketPath];
  return [socketPath];
}

// Hvilken kilde TV-en viser. En HDMI- eller annen ekstern inngang er en egen «app» på webOS
// (com.webos.app.hdmi2 osv.). Inngangslisten gir appId per inngang, med navnet brukeren har gitt den
// (for eksempel «Allente»). Apper og TV-kanaler gir null.
export const INPUT_APP = /^com\.webos\.app\.(hdmi\d+|externalinput\.[\w.]+|av\d*|component\d*)$/i;
export const SOURCE_MS = 4000;
export function describeSource(appId, inputs = []) {
  if (typeof appId !== 'string' || !INPUT_APP.test(appId)) return null;
  const input = inputs.find((entry) => entry.appId === appId);
  if (input) return { id: input.id, name: input.name };
  const hdmi = /hdmi(\d+)$/i.exec(appId);
  return { id: appId, name: hdmi ? `HDMI ${hdmi[1]}` : 'Ekstern kilde' };
}

export const NO_WAKE = 'Slå på krever at TV-en har vært tilkoblet én gang, og at «Slå på via Wi‑Fi» er aktivert i TV-ens innstillinger.';

// Lagring av paringsnøkkel, sertifikatavtrykk og MAC per TV. Skrivinger går i kø, så
// samtidige oppdateringer ikke overskriver hverandre.
export function createKeyStore(file) {
  let queue = Promise.resolve();
  const read = async () => {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return {}; }
  };
  // Eldre versjoner lagret bare nøkkelen som tekst.
  const normalize = (value) => (typeof value === 'string' ? { key: value } : value && typeof value === 'object' ? value : undefined);
  const write = (mutate) => {
    const next = queue.then(async () => {
      const stored = await read();
      mutate(stored);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      // Nøkkelen gir full kontroll over TV-en: bare eieren får lese filen.
      await fs.writeFile(temp, JSON.stringify(stored, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temp, file);
    });
    queue = next.catch(() => {});
    return next;
  };
  return {
    async get(host) {
      await queue;
      return normalize((await read())[host]);
    },
    update(host, patch) {
      return write((stored) => { stored[host] = { ...normalize(stored[host]), ...patch }; });
    },
    remove(host) {
      return write((stored) => { delete stored[host]; });
    },
    async protect() {
      await fs.chmod(file, 0o600).catch(() => {});
    },
  };
}

export function createLgSession({
  keyStore,
  log = () => {},
  openSocket = openWebSocket,
  sendWol = sendWakeOnLan,
  connectTimeout = 5000,
  pairingTimeout = 30_000,
  requestTimeout = 4000,
  reconnectDelays = RECONNECT_DELAYS,
  heartbeatMs = HEARTBEAT_MS,
  heartbeatTimeout = 5000,
  wakeDelays = [3000, 3000, 4000, 5000, 5000, 5000, 5000],
} = {}) {
  const fresh = () => ({ control: null, pointer: null, pointerOpening: null, secure: false, ready: false, code: null, canWake: false, apps: [], model: null, lastPlay: false, lastHeard: 0, misses: 0, probing: false, source: null, sourceAt: 0, sourceBusy: false, sourceUnsupported: false });
  const session = { host: null, state: LG_STATE.idle, generation: 0, ...fresh() };
  let inputList = [];
  const pending = new Map();
  let sequence = 0;
  let pairingTimer = null;
  let reconnectTimer = null;

  const current = (generation) => generation === session.generation;

  function rejectPending(reason) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new UserError(reason, 502));
    }
    pending.clear();
  }

  function disconnect() {
    session.generation += 1;
    clearTimeout(pairingTimer);
    clearTimeout(reconnectTimer);
    rejectPending(LG_STATE.lost);
    for (const socket of [session.pointer, session.control]) {
      try { socket?.close(); } catch { /* allerede lukket */ }
    }
    Object.assign(session, { host: null, state: LG_STATE.idle, ...fresh() });
    inputList = [];
  }

  // Kontrollforbindelsen svarer ikke (halvåpen etter hvilemodus eller Wi‑Fi-bytte): lukk den, så
  // close-handleren kobler til på nytt med lagret nøkkel.
  function dropControl(reason) {
    const control = session.control;
    if (!control) return;
    log(`LG: ${reason}, kobler til på nytt`);
    try { control.close(); } catch { /* allerede lukket */ }
  }

  // Et svar som uteblir, telles. To på rad (uten noe annet fra TV-en imellom) betyr død forbindelse.
  function missed() {
    session.misses += 1;
    if (session.misses >= 2 && session.ready) dropControl('TV-en svarer ikke');
  }

  function scheduleReconnect(host, attempt, delays, state = LG_STATE.reconnecting) {
    if (attempt >= delays.length) {
      session.state = LG_STATE.unreachable;
      return;
    }
    const generation = session.generation;
    session.state = state;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      if (current(generation)) connect(host, { auto: { attempt, delays, state } });
    }, delays[attempt]);
  }

  function request(uri, payload, timeout = requestTimeout) {
    const control = session.control;
    if (!control || control.readyState !== 1) return Promise.reject(new UserError(session.state || 'LG TV er ikke tilkoblet.', 409));
    const id = `req_${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new UserError('LG TV svarte ikke på kommandoen.', 504));
        missed();
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      control.send(JSON.stringify({ type: 'request', id, uri, ...(payload ? { payload } : {}) }));
    });
  }

  async function openControl(host, pinned) {
    const attempts = [{ url: `wss://${host}:3001/`, insecureTls: true, expectFingerprint: pinned }];
    // En TV med låst sertifikat skal aldri nedgraderes til ukryptert forbindelse.
    if (!pinned) attempts.push({ url: `ws://${host}:3000/`, insecureTls: false });
    let lastError;
    for (const attempt of attempts) {
      try {
        const socket = await openSocket(attempt.url, { timeout: connectTimeout, insecureTls: attempt.insecureTls, expectFingerprint: attempt.expectFingerprint });
        log(`LG: tilkoblet ${attempt.url}`);
        return { socket, secure: attempt.url.startsWith('wss:') };
      } catch (error) {
        if (error?.name === 'CertificateMismatch') {
          log('LG: sertifikatet stemmer ikke med det som ble låst ved paring');
          throw error;
        }
        lastError = error;
        log(`LG: ${attempt.url} feilet (${error.code || error.message})`);
      }
    }
    throw lastError;
  }

  async function rememberMac(host) {
    try {
      const info = await request('ssap://com.webos.service.connectionmanager/getinfo');
      const mac = normalizeMac(info?.wifiInfo?.macAddress) || normalizeMac(info?.wiredInfo?.macAddress);
      if (mac) {
        session.canWake = true;
        await keyStore.update(host, { mac });
      }
    } catch (error) {
      log(`LG: fant ikke MAC-adresse (${error.message})`);
    }
  }

  // TV-en ga ikke tilgang til navigasjon (manglende tillatelse): det krever ny paring.
  function denyPointer() {
    session.ready = false;
    session.state = LG_STATE.noPointer;
    session.code = 'needs-repair';
  }

  // Henter adressen til pekersocketen og åpner den. TV-en lukker den av og til selv; da åpnes en ny
  // (i bakgrunnen og ved neste knappetrykk) uten at resten av forbindelsen påvirkes.
  async function openPointer(generation) {
    let socketPath;
    try {
      socketPath = (await request(POINTER_URI))?.socketPath;
    } catch (error) {
      if (!current(generation)) return;
      log(`LG: pekersocket avvist (${error.detail || error.message})`);
      // Bare et eksplisitt nei fra TV-en over en levende forbindelse betyr manglende tillatelse. Et
      // tidsavbrudd, eller en forbindelse som falt ut imens, skal gi ny tilkobling, ikke «Par på nytt».
      if (error.detail && session.control?.readyState === 1) denyPointer();
      return;
    }
    if (!current(generation)) return;
    if (!/^wss?:\/\//.test(socketPath || '')) return denyPointer();
    for (const url of pointerUrls(socketPath, session.secure)) {
      try {
        const pointer = await openSocket(url, { timeout: connectTimeout, insecureTls: url.startsWith('wss:') });
        if (!current(generation) || session.control?.readyState !== 1) return pointer.close();
        session.pointer = pointer;
        log(`LG: navigasjon tilkoblet (${url.startsWith('wss:') ? 'kryptert' : 'ukryptert'})`);
        const lost = () => {
          if (!current(generation) || session.pointer !== pointer) return;
          session.pointer = null;
          log('LG: TV-en lukket navigasjonen, åpner en ny');
          setTimeout(() => {
            if (current(generation) && session.ready && !session.pointer) ensurePointer().catch(() => {});
          }, 500);
        };
        pointer.on('error', lost);
        pointer.on('close', lost);
        return;
      } catch (error) {
        log(`LG: pekersocket ${url} feilet (${error.code || error.message})`);
      }
    }
  }

  // Gir en åpen pekersocket, og åpner en ny hvis TV-en har lukket den. Samtidige kall deler forsøket.
  function ensurePointer() {
    if (session.pointer?.readyState === 1) return Promise.resolve(session.pointer);
    const generation = session.generation;
    if (!session.pointerOpening) {
      session.pointerOpening = openPointer(generation).finally(() => {
        if (current(generation)) session.pointerOpening = null;
      });
    }
    return session.pointerOpening.then(() => {
      if (current(generation) && session.pointer?.readyState === 1) return session.pointer;
      throw new UserError(session.ready ? LG_STATE.pointerFailed : session.state, 502);
    });
  }

  // Kalles ved hver statusforespørsel fra appen (hvert 2,5 s mens den er åpen). Har TV-en vært stille
  // lenge, spør vi om lydstatus; svar som uteblir, telles i request(). I bakgrunnen sendes ingenting.
  function keepAlive(now = Date.now()) {
    if (!session.ready || session.probing || session.control?.readyState !== 1) return;
    if (now - session.lastHeard < heartbeatMs) return;
    session.probing = true;
    request('ssap://audio/getStatus', undefined, heartbeatTimeout)
      .catch(() => { /* tidsavbrudd telles i request(); en feilmelding fra TV-en betyr at den lever */ })
      .finally(() => { session.probing = false; });
  }

  function onMessage(generation, raw, socket, secure) {
    if (!current(generation)) return;
    session.lastHeard = Date.now();
    session.misses = 0;
    let message;
    try { message = JSON.parse(String(raw)); } catch { return; }
    const waiting = message.id && pending.get(message.id);
    if (waiting) {
      pending.delete(message.id);
      clearTimeout(waiting.timer);
      if (message.type === 'error' || message.payload?.returnValue === false) {
        waiting.reject(Object.assign(new UserError('TV-en avviste kommandoen.', 502), { detail: message.error || null }));
      } else {
        waiting.resolve(message.payload);
      }
      return;
    }
    if (message.id !== 'register_0') return;
    if (message.type === 'registered') {
      clearTimeout(pairingTimer);
      const patch = {};
      const key = message.payload?.['client-key'];
      if (key) Object.assign(patch, { key, rev: MANIFEST_REVISION });
      if (secure && socket.peerFingerprint) patch.fingerprint = socket.peerFingerprint;
      if (Object.keys(patch).length) keyStore.update(session.host, patch).catch((error) => log(`LG: kunne ikke lagre nøkkel (${error.message})`));
      // Kontrollforbindelsen er godkjent: TV-en er klar (volum, apper …). Navigasjonen åpnes ved siden av,
      // og på nytt ved behov.
      session.ready = true;
      session.state = LG_STATE.ready;
      session.code = null;
      log('LG: paring godkjent, klar');
      ensurePointer().catch(() => {});
      rememberMac(session.host);
      rememberModel();
    } else if (message.type === 'error') {
      clearTimeout(pairingTimer);
      log(`LG: registrering avvist (${message.error || 'ukjent'})`);
      session.state = LG_STATE.rejected;
    }
  }

  async function connect(host, { auto = null } = {}) {
    disconnect();
    const generation = session.generation;
    session.host = host;
    session.state = auto ? auto.state : LG_STATE.connecting;

    const stored = await keyStore.get(host);
    if (!current(generation)) return;
    session.canWake = Boolean(stored?.mac);

    let opened;
    try {
      opened = await openControl(host, stored?.fingerprint);
    } catch (error) {
      if (!current(generation)) return;
      if (error?.name === 'CertificateMismatch') {
        session.state = LG_STATE.certChanged;
        session.code = 'cert-changed';
      } else if (auto) {
        scheduleReconnect(host, auto.attempt + 1, auto.delays, auto.state);
      } else {
        session.state = LG_STATE.unreachable;
      }
      return;
    }
    if (!current(generation)) return opened.socket.close();
    const { socket, secure } = opened;
    session.control = socket;
    session.secure = secure;
    session.lastHeard = Date.now();
    socket.on('message', (raw) => onMessage(generation, raw, socket, secure));
    socket.on('error', (error) => log(`LG: ${error.code || error.message}`));
    socket.on('close', () => {
      if (!current(generation)) return;
      const wasReady = session.ready || session.pointer !== null;
      clearTimeout(pairingTimer);
      rejectPending(LG_STATE.lost);
      session.ready = false;
      session.control = null;
      const pointer = session.pointer;
      session.pointer = null;
      try { pointer?.close(); } catch { /* allerede lukket */ }
      if (wasReady) scheduleReconnect(host, 0, reconnectDelays);
      else if (session.state !== LG_STATE.pairingTimeout) session.state = LG_STATE.lost;
    });

    const payload = registrationPayload(stored);
    session.state = LG_STATE.pairing;
    socket.send(JSON.stringify({ type: 'register', id: 'register_0', payload }));
    pairingTimer = setTimeout(() => {
      if (!current(generation) || session.ready || session.state !== LG_STATE.pairing) return;
      try { socket.close(); } catch { /* allerede lukket */ }
      session.state = LG_STATE.pairingTimeout;
    }, pairingTimeout);
  }

  async function pressButton(name) {
    if (!session.ready) throw new UserError(session.state, 409);
    const pointer = await ensurePointer();
    pointer.send(`type:button\nname:${name}\n\n`);
  }

  async function command(key) {
    if (!session.ready) throw new UserError(session.state, 409);
    if (LG_BUTTONS[key]) return pressButton(LG_BUTTONS[key]);
    if (key === 'PlayPause') {
      // Én knapp: spør TV-en om noe spilles av, og send pause eller play etter det.
      let playing = session.lastPlay;
      try {
        const info = await request('ssap://com.webos.media/getForegroundAppInfo');
        const state = info?.foregroundAppInfo?.[0]?.playState;
        if (state) playing = state === 'playing';
      } catch (error) {
        log(`LG: fant ikke avspillingsstatus (${error.detail || error.message}), veksler lokalt`);
      }
      const next = playing ? 'Pause' : 'Play';
      await request(...LG_REQUESTS[next]);
      session.lastPlay = next === 'Play';
      return;
    }
    if (key === 'Mute') {
      // Les faktisk lydstatus, slik at appen ikke kommer i utakt med den vanlige fjernkontrollen.
      try {
        const status = await request('ssap://audio/getStatus');
        await request('ssap://audio/setMute', { mute: !status?.mute });
      } catch {
        await pressButton('MUTE');
      }
      return;
    }
    const call = LG_REQUESTS[key];
    if (!call) throw new UserError('Denne kommandoen støttes ikke av LG.');
    await request(...call);
  }

  async function powerOn(host) {
    const stored = await keyStore.get(host);
    if (!stored?.mac) throw new UserError(NO_WAKE, 409);
    await sendWol(stored.mac, host, { log });
    disconnect();
    session.host = host;
    session.canWake = true;
    scheduleReconnect(host, 0, wakeDelays, LG_STATE.waking);
  }

  async function text(value) {
    if (!session.ready) throw new UserError(session.state, 409);
    await request('ssap://com.webos.service.ime/insertText', { text: value, replace: 0 });
  }

  async function apps() {
    if (!session.ready) throw new UserError(session.state, 409);
    // Applisten kan ta noen sekunder på TV-er med mange apper.
    const result = await request('ssap://com.webos.applicationManager/listLaunchPoints', undefined, 10_000);
    const list = [];
    for (const point of result?.launchPoints || []) {
      try {
        list.push({
          id: validAppId(point.id),
          name: String(point.title || point.id).slice(0, 80),
          system: point.systemApp === true,
          color: /^#[0-9a-f]{6}$/i.test(point.bgColor || '') ? point.bgColor : null,
          // largeIcon er skarpere på telefoner med høy oppløsning.
          icon: [point.largeIcon, point.icon].find((url) => typeof url === 'string' && url) || null,
        });
      } catch { /* hopp over ugyldige id-er */ }
      if (list.length >= MAX_APPS) break;
    }
    session.apps = list;
    // Ikonadressen er intern: grensesnittet henter ikonet via broen.
    return list.map(({ icon, ...app }) => app);
  }

  async function loadInputs() {
    const result = await request('ssap://tv/getExternalInputList', undefined, 8000);
    inputList = (result?.devices || [])
      .filter((device) => typeof device.id === 'string' && /^[\w.:-]{1,80}$/.test(device.id))
      .slice(0, 24)
      .map((device) => ({
        id: device.id,
        name: String(device.label || device.id).slice(0, 60),
        connected: device.connected !== false,
        appId: typeof device.appId === 'string' ? device.appId.slice(0, 120) : null,
      }));
    return inputList;
  }

  async function inputs() {
    if (!session.ready) throw new UserError(session.state, 409);
    return (await loadInputs()).map(({ appId, ...input }) => input);
  }

  // Hvilken kilde TV-en viser, hentet høyst hvert 4. sekund og bare når appen spør etter status (den er
  // åpen). Navnet på inngangen hentes første gang en ukjent inngang vises. Sier TV-en nei (manglende
  // tillatelse eller eldre webOS), spør vi ikke igjen i denne økten.
  function refreshSource(now = Date.now()) {
    if (!session.ready || session.sourceBusy || session.sourceUnsupported || now - session.sourceAt < SOURCE_MS) return;
    session.sourceBusy = true;
    session.sourceAt = now;
    const generation = session.generation;
    (async () => {
      const appId = (await request('ssap://com.webos.applicationManager/getForegroundAppInfo'))?.appId;
      if (INPUT_APP.test(appId || '') && !inputList.some((input) => input.appId === appId)) await loadInputs().catch(() => {});
      if (current(generation)) session.source = describeSource(appId, inputList);
    })()
      .catch((error) => {
        if (!current(generation) || !error.detail) return;
        session.sourceUnsupported = true;
        log(`LG: TV-en oppgir ikke kilde (${error.detail})`);
      })
      .finally(() => { if (current(generation)) session.sourceBusy = false; });
  }

  async function switchInput(id) {
    if (!session.ready) throw new UserError(session.state, 409);
    if (!inputList.some((input) => input.id === id)) throw new UserError('Ukjent inngang.', 404);
    await request('ssap://tv/switchInput', { inputId: id });
  }

  // Spiller en YouTube-video på TV-en, som casting (contentTarget, som i homebridge-webos-tv).
  async function playYoutube(videoId) {
    if (!session.ready) throw new UserError(session.state, 409);
    const id = session.apps.find((app) => /youtube/i.test(app.id))?.id || YOUTUBE_APP_ID;
    log(`LG: spiller YouTube-video ${videoId}`);
    await request('ssap://system.launcher/launch', { id, params: { contentTarget: tvVideoTarget(videoId) } });
  }

  // Bare ikoner som ligger på TV-en selv, over http eller https.
  function iconUrl(id) {
    const url = session.apps.find((app) => app.id === id)?.icon;
    if (!url) return null;
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.hostname !== session.host) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }

  // Modellnavnet brukes som TV-navn når brukeren ikke har valgt et eget.
  async function rememberModel() {
    try {
      const info = await request('ssap://system/getSystemInfo');
      const model = String(info?.modelName || '').trim().slice(0, 40);
      if (model) session.model = `LG ${model}`;
    } catch (error) {
      log(`LG: fant ikke modellnavn (${error.message})`);
    }
  }

  async function launch(id) {
    if (!session.ready) throw new UserError(session.state, 409);
    if (!session.apps.some((app) => app.id === id)) throw new UserError('Ukjent app.', 404);
    await request('ssap://system.launcher/launch', { id });
  }

  async function forget(host) {
    await keyStore.remove(host);
  }

  return {
    connect: (host) => connect(host),
    disconnect,
    command,
    powerOn,
    text,
    apps,
    launch,
    forget,
    get ready() { return session.ready; },
    get state() { return session.state; },
    get code() { return session.code; },
    get host() { return session.host; },
    get canWake() { return session.canWake; },
    get model() { return session.model; },
    get source() { return session.source; },
    keepAlive,
    refreshSource,
    iconUrl,
    inputs,
    switchInput,
    playYoutube,
  };
}
