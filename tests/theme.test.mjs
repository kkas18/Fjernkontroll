// theme.js: tema og tekststørrelse settes før siden tegnes. Kjøres i en isolert kontekst med falske
// document, localStorage, matchMedia og (for Android-appen) FjernAndroid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync('public/theme.js', 'utf8');

function run({ stored, systemDark = true, native = null } = {}) {
  const meta = { setAttribute(name, value) { this[name] = value; } };
  const listeners = [];
  const media = { matches: systemDark, addEventListener: (type, listener) => listeners.push(listener) };
  const storage = new Map();
  if (stored !== undefined) storage.set('fjern-settings', typeof stored === 'string' ? stored : JSON.stringify(stored));
  const document = { documentElement: { dataset: {} }, querySelector: (selector) => (selector === 'meta[name="theme-color"]' ? meta : null) };
  const window = { matchMedia: () => media };
  if (native) window.FjernAndroid = native;
  vm.runInNewContext(source, { window, document, localStorage: { getItem: (key) => storage.get(key) ?? null } });
  return { root: document.documentElement, meta, window, listeners };
}

function fakeAndroid(systemDark) {
  const calls = [];
  return { calls, systemDark: () => systemDark, setTheme: (dark) => calls.push(dark) };
}

test('Automatisk følger telefonen, og statuslinjen får samme farge', () => {
  const dark = run({ systemDark: true });
  assert.equal(dark.root.dataset.theme, 'dark');
  assert.equal(dark.meta.content, '#0b0b0e');
  const light = run({ systemDark: false });
  assert.equal(light.root.dataset.theme, 'light');
  assert.equal(light.meta.content, '#f4f4f7');
});

test('fast valg (Lyst/Mørkt) gjelder uansett telefonens tema', () => {
  assert.equal(run({ stored: { theme: 'light' }, systemDark: true }).root.dataset.theme, 'light');
  assert.equal(run({ stored: { theme: 'dark' }, systemDark: false }).root.dataset.theme, 'dark');
});

test('stor tekst og knapper settes før siden tegnes', () => {
  assert.equal(run({ stored: { large: true } }).root.dataset.size, 'large');
  assert.equal(run({ stored: { large: false } }).root.dataset.size, undefined);
  assert.equal(run({ stored: { large: 'ja' } }).root.dataset.size, undefined, 'bare true slår det på');
});

test('ødelagte eller ukjente innstillinger gir standard (Automatisk, vanlig størrelse)', () => {
  for (const stored of ['{ikke json', 'null', '"tekst"', JSON.stringify({ theme: 'lilla' })]) {
    const { root } = run({ stored, systemDark: false });
    assert.equal(root.dataset.theme, 'light', stored);
    assert.equal(root.dataset.size, undefined, stored);
  }
});

test('nettleseren: bytter når telefonen bytter, men bare når Automatisk er valgt', () => {
  const auto = run({ systemDark: false });
  assert.equal(auto.listeners.length, 1);
  auto.listeners[0]({ matches: true });
  assert.equal(auto.root.dataset.theme, 'dark');
  const fixed = run({ stored: { theme: 'light' }, systemDark: false });
  fixed.listeners[0]({ matches: true });
  assert.equal(fixed.root.dataset.theme, 'light');
});

test('Android-appen: spør telefonen direkte og farger systemlinjene, én gang per bytte', () => {
  const android = fakeAndroid(false);
  const { root, window, listeners } = run({ systemDark: true, native: android });
  assert.equal(root.dataset.theme, 'light', 'telefonen (ikke nettleserens media) avgjør');
  assert.equal(listeners.length, 0, 'Android sier selv fra om bytter');
  assert.deepEqual(android.calls, [false]);
  window.__fjernSystemTheme(true);
  assert.equal(root.dataset.theme, 'dark');
  window.__fjernSystemTheme(true);
  assert.deepEqual(android.calls, [false, true], 'ingen nye kall uten endring');
});

test('app.js bruker nye innstillinger med en gang', () => {
  const { root, window, meta } = run({ systemDark: true });
  window.__fjernApplySettings({ theme: 'light', large: true });
  assert.equal(root.dataset.theme, 'light');
  assert.equal(root.dataset.size, 'large');
  assert.equal(meta.content, '#f4f4f7');
  window.__fjernApplySettings({ theme: 'auto', large: false });
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(root.dataset.size, undefined);
});

test('eldre Android-app uten temastøtte: ingen feil, faller tilbake til nettleserens media', () => {
  const { root } = run({ systemDark: false, native: { request() {} } });
  assert.equal(root.dataset.theme, 'light');
});
