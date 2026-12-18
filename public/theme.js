// Tema og tekststørrelse settes før siden tegnes, så skjermen aldri blinker i feil farge.
// Lastes i <head> (vanlig skript, ikke modul). Innstillingene lagres av app.js i «fjern-settings».
//   theme: 'auto' (følger telefonen), 'light' eller 'dark' · large: stor tekst og knapper
(() => {
  const root = document.documentElement;
  const native = window.FjernAndroid;
  const COLORS = { dark: '#0b0b0e', light: '#f4f4f7' };
  const read = () => {
    try {
      const value = JSON.parse(localStorage.getItem('fjern-settings'));
      return value && typeof value === 'object' ? value : {};
    } catch {
      return {};
    }
  };
  // Android-appen spør telefonen direkte; nettleseren bruker prefers-color-scheme. Ukjent: mørkt.
  const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  let systemDark = true;
  try {
    systemDark = native?.systemDark ? Boolean(native.systemDark()) : media ? media.matches : true;
  } catch { /* behold mørkt */ }

  let lastDark = null;
  function apply(settings = read()) {
    const theme = settings.theme === 'light' || settings.theme === 'dark' ? settings.theme : 'auto';
    const dark = theme === 'auto' ? systemDark : theme === 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    if (settings.large === true) root.dataset.size = 'large';
    else delete root.dataset.size;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? COLORS.dark : COLORS.light);
    // Statuslinjen og navigasjonsfeltet i Android-appen får samme farge (bare når temaet faktisk endres).
    if (dark !== lastDark) {
      lastDark = dark;
      try { native?.setTheme?.(dark); } catch { /* eldre app uten temastøtte */ }
    }
    return dark;
  }

  window.__fjernApplySettings = apply;
  // Telefonen byttet mellom lyst og mørkt mens appen var åpen (Android sier fra; nettleseren via media).
  window.__fjernSystemTheme = (dark) => {
    systemDark = Boolean(dark);
    apply();
  };
  if (!native?.systemDark) media?.addEventListener?.('change', (event) => window.__fjernSystemTheme(event.matches));
  apply();
})();
