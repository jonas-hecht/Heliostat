/**
 * Color theme per device: follows the system by default, or is fixed to light/dark.
 * The choice is applied as data-theme on <html> (an inline script in index.html does this before
 * the first paint); the colors themselves are defined in index.html.
 */
export type Theme = 'system' | 'light' | 'dark';

const KEY = 'heliostat.theme';
/** Fired on window when the effective theme may have changed (charts redraw on it). */
export const THEME_EVENT = 'hs-theme';
const BAR_COLOR = { light: '#f5f5f2', dark: '#0f1012' };

export function getTheme(): Theme {
  try {
    const t = localStorage.getItem(KEY);
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}

export function setTheme(t: Theme): void {
  try {
    if (t === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {
    // private mode etc. – still apply for this page
  }
  applyTheme(t);
}

export function applyTheme(t: Theme = getTheme()): void {
  const root = document.documentElement;
  if (t === 'system') delete root.dataset.theme;
  else root.dataset.theme = t;
  // browser UI color (address bar on phones)
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const scheme = meta.media.includes('dark') ? 'dark' : 'light';
    meta.content = BAR_COLOR[t === 'system' ? scheme : t];
  }
  window.dispatchEvent(new Event(THEME_EVENT));
}

/** Next theme for the header toggle: system → light → dark → system. */
export function nextTheme(t: Theme): Theme {
  return t === 'system' ? 'light' : t === 'light' ? 'dark' : 'system';
}

// the system theme changing matters too while it is followed
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (getTheme() === 'system') window.dispatchEvent(new Event(THEME_EVENT));
});
