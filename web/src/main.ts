import { css, html, LitElement, nothing, svg } from 'lit';
import { store } from './store.ts';
import { ensureLogin, fmtTime, shared, toast } from './styles.ts';
import { applyTheme, getTheme, nextTheme, setTheme, type Theme } from './theme.ts';
import './pages/home-page.ts';
import './pages/stats-page.ts';
import './pages/logs-page.ts';
import './pages/settings-page.ts';

type Route = 'home' | 'stats' | 'logs' | 'settings';
const ROUTES: { id: Route; label: string; icon: string }[] = [
  { id: 'home', label: 'Overview', icon: 'M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z' },
  { id: 'stats', label: 'Statistics', icon: 'M4 20V10M10 20V4M16 20v-7M22 20H2' },
  { id: 'logs', label: 'Log', icon: 'M5 5h14M5 10h14M5 15h10M5 20h7' },
  { id: 'settings', label: 'Settings', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z' },
];

const THEME_LABEL: Record<Theme, string> = { system: 'System', light: 'Light', dark: 'Dark' };
const THEME_ICON = {
  system: svg`<circle cx="12" cy="12" r="8" /><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" />`,
  light: svg`<circle cx="12" cy="12" r="4" /><path
      d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"
    />`,
  dark: svg`<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" />`,
};

function currentRoute(): Route {
  const r = location.hash.replace(/^#\/?/, '') as Route;
  return ROUTES.some((x) => x.id === r) ? r : 'home';
}

export class HsApp extends LitElement {
  static styles = [
    shared,
    css`
      :host {
        min-height: 100vh;
        padding-bottom: calc(72px + env(safe-area-inset-bottom));
      }
      header {
        position: sticky;
        top: 0;
        z-index: 10;
        background: color-mix(in srgb, var(--bg) 88%, transparent);
        backdrop-filter: blur(10px);
        border-bottom: 1px solid var(--border);
      }
      .bar {
        max-width: 1200px;
        margin: 0 auto;
        display: flex;
        align-items: center;
        gap: 16px;
        padding: 10px 16px;
        padding-top: calc(10px + env(safe-area-inset-top));
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 8px;
        font-weight: 650;
        font-size: 17px;
      }
      .brand img {
        width: 26px;
        height: 26px;
      }
      nav.top {
        display: none;
        gap: 4px;
      }
      nav a {
        color: var(--text-2);
        text-decoration: none;
        display: flex;
        align-items: center;
        gap: 6px;
        border-radius: 9px;
        padding: 6px 10px;
        font-size: 14px;
        font-weight: 500;
      }
      nav a[aria-current='page'] {
        color: var(--text);
        background: var(--chip-bg);
      }
      nav svg {
        width: 20px;
        height: 20px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
      nav.bottom {
        position: fixed;
        bottom: 0;
        left: 0;
        right: 0;
        z-index: 10;
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        background: var(--surface);
        border-top: 1px solid var(--border);
        padding-bottom: env(safe-area-inset-bottom);
      }
      nav.bottom a {
        flex-direction: column;
        gap: 2px;
        font-size: 11px;
        padding: 8px 0;
        border-radius: 0;
        background: none;
      }
      nav.bottom a[aria-current='page'] {
        color: var(--accent);
      }
      @media (min-width: 800px) {
        :host {
          padding-bottom: 24px;
        }
        nav.top {
          display: flex;
        }
        nav.bottom {
          display: none;
        }
      }
      .banner {
        max-width: 1200px;
        margin: 12px auto 0;
        padding: 0 16px;
      }
      .banner div {
        border-radius: 12px;
        padding: 10px 14px;
        font-size: 14px;
        background: var(--warn-bg);
        color: var(--warn-text);
        display: flex;
        gap: 8px;
        align-items: center;
      }
      main {
        max-width: 1200px;
        margin: 0 auto;
        padding: 16px;
      }
      dialog {
        border: 1px solid var(--border);
        border-radius: 16px;
        background: var(--surface);
        color: var(--text);
        padding: 20px;
        width: min(360px, calc(100vw - 32px));
      }
      dialog::backdrop {
        background: rgb(0 0 0 / 0.4);
      }
      dialog h3 {
        margin: 0 0 6px;
      }
      dialog form {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .toasts {
        position: fixed;
        left: 50%;
        transform: translateX(-50%);
        bottom: calc(84px + env(safe-area-inset-bottom));
        z-index: 20;
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: min(440px, calc(100vw - 32px));
      }
      .toast {
        background: var(--text);
        color: var(--bg);
        border-radius: 10px;
        padding: 10px 14px;
        font-size: 14px;
        box-shadow: 0 4px 16px rgb(0 0 0 / 0.2);
      }
      .toast.error {
        background: var(--bad-text);
        color: #fff;
      }
      .session {
        margin-left: auto;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      button.theme {
        padding: 6px 8px;
        display: inline-flex;
        align-items: center;
      }
      button.theme svg {
        width: 20px;
        height: 20px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
    `,
  ];

  declare route: Route;
  declare loginError: string;
  declare toasts: { id: number; message: string; kind: string }[];
  declare theme: Theme;
  private pendingLogin: ((ok: boolean) => void)[] = [];
  private unsub: (() => void) | null = null;
  private tick: number | null = null;

  static properties = {
    route: { state: true },
    loginError: { state: true },
    toasts: { state: true },
    theme: { state: true },
  };

  constructor() {
    super();
    this.route = currentRoute();
    this.loginError = '';
    this.toasts = [];
    this.theme = getTheme();
    applyTheme(this.theme);
  }

  private cycleTheme() {
    this.theme = nextTheme(this.theme);
    setTheme(this.theme);
    toast(`Theme: ${THEME_LABEL[this.theme]}${this.theme === 'system' ? ' (follows the device)' : ''}`);
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('hashchange', this.onHash);
    window.addEventListener('hs-login-request', this.onLoginRequest as EventListener);
    window.addEventListener('hs-toast', this.onToast as EventListener);
    this.unsub = store.subscribe(() => this.requestUpdate());
    // re-render once per 10 s for "x min ago" texts
    this.tick = window.setInterval(() => this.requestUpdate(), 10_000);
    store.start();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('hashchange', this.onHash);
    window.removeEventListener('hs-login-request', this.onLoginRequest as EventListener);
    window.removeEventListener('hs-toast', this.onToast as EventListener);
    this.unsub?.();
    if (this.tick) clearInterval(this.tick);
  }

  private onHash = () => {
    this.route = currentRoute();
    window.scrollTo({ top: 0 });
  };

  private onToast = (e: CustomEvent<{ message: string; kind: string }>) => {
    const id = Date.now() + Math.random();
    this.toasts = [...this.toasts, { id, ...e.detail }];
    window.setTimeout(() => (this.toasts = this.toasts.filter((t) => t.id !== id)), e.detail.kind === 'error' ? 7000 : 3500);
  };

  private onLoginRequest = (e: CustomEvent<{ resolve: (ok: boolean) => void }>) => {
    if (store.session.authenticated) {
      e.detail.resolve(true);
      return;
    }
    this.pendingLogin.push(e.detail.resolve);
    this.loginError = store.session.passwordConfigured ? '' : 'No admin password is configured on the server (ADMIN_PASSWORD).';
    const dlg = this.renderRoot.querySelector('dialog');
    if (dlg && !dlg.open) dlg.showModal();
    window.setTimeout(() => (this.renderRoot.querySelector('#pw') as HTMLInputElement | null)?.focus(), 50);
  };

  private async submitLogin(ev: Event) {
    ev.preventDefault();
    const input = this.renderRoot.querySelector('#pw') as HTMLInputElement;
    try {
      await store.login(input.value);
      input.value = '';
      (this.renderRoot.querySelector('dialog') as HTMLDialogElement).close();
      this.resolveLogin(true);
    } catch (err) {
      this.loginError = (err as Error).message;
    }
  }

  private cancelLogin() {
    (this.renderRoot.querySelector('dialog') as HTMLDialogElement).close();
    this.resolveLogin(false);
  }

  private resolveLogin(ok: boolean) {
    const pending = this.pendingLogin;
    this.pendingLogin = [];
    for (const r of pending) r(ok);
  }

  private navLinks() {
    return ROUTES.map(
      (r) => html`<a href="#/${r.id === 'home' ? '' : r.id}" aria-current=${this.route === r.id ? 'page' : nothing}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d=${r.icon} /></svg>${r.label}</a
      >`,
    );
  }

  render() {
    const offline = !store.connected;
    return html`
      <header>
        <div class="bar">
          <div class="brand"><img src="./favicon.svg" alt="" />Heliostat</div>
          <nav class="top" aria-label="Main">${this.navLinks()}</nav>
          <div class="session">
            <button
              class="icon theme"
              title="Theme: ${THEME_LABEL[this.theme]} – click to change"
              aria-label="Theme: ${THEME_LABEL[this.theme]}. Change theme"
              @click=${() => this.cycleTheme()}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">${THEME_ICON[this.theme]}</svg>
            </button>
            ${store.session.authenticated
              ? html`<button class="icon" @click=${() => store.logout()} title="Log out">Log out</button>`
              : html`<button class="icon" @click=${() => void ensureLogin()}>Log in</button>`}
          </div>
        </div>
      </header>
      ${offline
        ? html`<div class="banner" role="status">
            <div>
              <strong>Not connected to the server.</strong>
              <span>${store.receivedAt ? `Showing the last known data from ${fmtTime(store.receivedAt)}.` : 'No data yet.'}</span>
            </div>
          </div>`
        : nothing}
      <main>
        ${this.route === 'home'
          ? html`<hs-home-page></hs-home-page>`
          : this.route === 'stats'
            ? html`<hs-stats-page></hs-stats-page>`
            : this.route === 'logs'
              ? html`<hs-logs-page></hs-logs-page>`
              : html`<hs-settings-page></hs-settings-page>`}
      </main>
      <nav class="bottom" aria-label="Main">${this.navLinks()}</nav>
      <dialog @cancel=${(e: Event) => { e.preventDefault(); this.cancelLogin(); }}>
        <form @submit=${this.submitLogin}>
          <div>
            <h3>Log in</h3>
            <div class="muted small">Changing settings or controlling devices requires the admin password.</div>
          </div>
          <input id="pw" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" />
          ${this.loginError ? html`<div class="error">${this.loginError}</div>` : nothing}
          <div class="row">
            <span class="grow"></span>
            <button type="button" @click=${this.cancelLogin}>Cancel</button>
            <button type="submit" class="primary">Log in</button>
          </div>
        </form>
      </dialog>
      <div class="toasts" aria-live="polite">
        ${this.toasts.map((t) => html`<div class="toast ${t.kind}">${t.message}</div>`)}
      </div>
    `;
  }
}
customElements.define('hs-app', HsApp);

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').catch(() => undefined);
}
