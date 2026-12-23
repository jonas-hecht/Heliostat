import type { AppNotification, LiveState, LogEntry, SessionInfo, Settings } from '../../shared/types.ts';

/**
 * Client-side store: live state via Server-Sent Events, cached in localStorage so the last known
 * data is shown (with a warning) when the server cannot be reached.
 * All URLs are relative, so Heliostat also works below a sub-path of a reverse proxy.
 */

const CACHE_KEY = 'heliostat.state.v1';
const SETTINGS_KEY = 'heliostat.settings.v1';
/** Without any event (incl. pings every 10 s) for this long, the connection is considered dead. */
const DEAD_AFTER_MS = 25_000;

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Listener = () => void;

class Store extends EventTarget {
  state: LiveState | null = null;
  /** When the shown state was received from the server. */
  receivedAt: number | null = null;
  connected = false;
  settings: Settings | null = null;
  session: SessionInfo = { authenticated: false, passwordConfigured: true };

  private es: EventSource | null = null;
  private lastEventAt = 0;
  private watchdog: number | null = null;
  private logListeners = new Set<(e: LogEntry) => void>();
  private notificationListeners = new Set<(n: AppNotification) => void>();

  constructor() {
    super();
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null') as { state: LiveState; receivedAt: number } | null;
      if (cached) {
        this.state = cached.state;
        this.receivedAt = cached.receivedAt;
      }
      this.settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null') as Settings | null;
    } catch {
      // ignore broken cache
    }
  }

  start(): void {
    this.connect();
    this.watchdog = window.setInterval(() => {
      if (this.connected && Date.now() - this.lastEventAt > DEAD_AFTER_MS) {
        this.setConnected(false);
        this.reconnect();
      }
    }, 5000);
    document.addEventListener('visibilitychange', () => {
      // mobile browsers kill background connections – reconnect immediately when visible again
      if (document.visibilityState === 'visible' && (!this.connected || Date.now() - this.lastEventAt > 12_000)) {
        this.reconnect();
      }
    });
    void this.refreshSession();
    void this.loadSettings();
  }

  subscribe(fn: Listener): () => void {
    const h = () => fn();
    this.addEventListener('change', h);
    return () => this.removeEventListener('change', h);
  }

  onLog(fn: (e: LogEntry) => void): () => void {
    this.logListeners.add(fn);
    return () => this.logListeners.delete(fn);
  }

  onNotification(fn: (n: AppNotification) => void): () => void {
    this.notificationListeners.add(fn);
    return () => this.notificationListeners.delete(fn);
  }

  private emit(): void {
    this.dispatchEvent(new Event('change'));
  }

  private connect(): void {
    this.es?.close();
    const es = new EventSource('api/events');
    this.es = es;
    es.addEventListener('state', (ev) => {
      this.lastEventAt = Date.now();
      this.state = JSON.parse((ev as MessageEvent).data) as LiveState;
      this.receivedAt = Date.now();
      this.setConnected(true);
      this.persistState();
      this.emit();
    });
    es.addEventListener('ping', () => {
      this.lastEventAt = Date.now();
      this.setConnected(true);
    });
    es.addEventListener('log', (ev) => {
      this.lastEventAt = Date.now();
      const entry = JSON.parse((ev as MessageEvent).data) as LogEntry;
      for (const l of this.logListeners) l(entry);
    });
    es.addEventListener('notification', (ev) => {
      this.lastEventAt = Date.now();
      const n = JSON.parse((ev as MessageEvent).data) as AppNotification;
      for (const l of this.notificationListeners) l(n);
    });
    es.onerror = () => {
      this.setConnected(false);
      // EventSource retries by itself (retry: 3000); if it gave up, reconnect manually
      if (es.readyState === EventSource.CLOSED) window.setTimeout(() => this.reconnect(), 5000);
    };
  }

  private reconnect(): void {
    this.connect();
  }

  private setConnected(c: boolean): void {
    if (this.connected === c) return;
    this.connected = c;
    if (c) {
      void this.refreshSession();
      void this.loadSettings();
    }
    this.emit();
  }

  private persistTimer: number | null = null;
  private persistState(): void {
    if (this.persistTimer) return;
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ state: this.state, receivedAt: this.receivedAt }));
      } catch {
        // storage full / private mode
      }
    }, 2000);
  }

  // ------------------------------------------------------------------ API

  async api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`api/${path}`, {
        method: init.method ?? 'GET',
        headers: init.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        credentials: 'same-origin',
      });
    } catch {
      throw new ApiError(0, 'Server not reachable');
    }
    const json = (await res.json().catch(() => ({}))) as { error?: string; details?: string };
    if (!res.ok) {
      if (res.status === 401 && this.session.authenticated) {
        this.session = { ...this.session, authenticated: false };
        this.emit();
      }
      throw new ApiError(res.status, json.details ? `${json.error}: ${json.details}` : (json.error ?? `HTTP ${res.status}`));
    }
    return json as T;
  }

  async refreshSession(): Promise<void> {
    try {
      this.session = await this.api<SessionInfo>('session');
      this.emit();
    } catch {
      // offline
    }
  }

  async login(password: string): Promise<void> {
    this.session = await this.api<SessionInfo>('login', { method: 'POST', body: { password } });
    this.emit();
  }

  async logout(): Promise<void> {
    this.session = await this.api<SessionInfo>('logout', { method: 'POST' });
    this.emit();
  }

  async loadSettings(): Promise<void> {
    try {
      this.setSettings(await this.api<Settings>('settings'));
    } catch {
      // offline – cached settings stay
    }
  }

  setSettings(s: Settings): void {
    this.settings = s;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
    } catch {
      // ignore
    }
    this.emit();
  }
}

export const store = new Store();
