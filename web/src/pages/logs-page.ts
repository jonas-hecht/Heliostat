import { css, html, LitElement, nothing } from 'lit';
import type { LogEntry, LogLevel } from '../../../shared/types.ts';
import { groupRepeats } from '../log-groups.ts';
import { store } from '../store.ts';
import { fmtDateTime, shared } from '../styles.ts';

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
const PAGE = 200;

export class HsLogsPage extends LitElement {
  static styles = [
    shared,
    css`
      .filters {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
        margin-bottom: 12px;
      }
      .filters input[type='search'] {
        flex: 1 1 200px;
        width: auto;
      }
      .filters select {
        width: auto;
      }
      .lv {
        border-radius: 999px;
        padding: 4px 12px;
        min-height: 34px;
        font-size: 13px;
      }
      .lv[aria-pressed='true'],
      .lv[aria-pressed='true']:hover:not(:disabled) {
        background: var(--text);
        color: var(--bg);
        border-color: var(--text);
      }
      .lv[aria-pressed='true']:hover:not(:disabled) {
        opacity: 0.85;
      }
      .list {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12.5px;
      }
      .e {
        display: grid;
        grid-template-columns: auto auto auto 1fr;
        gap: 4px 10px;
        padding: 6px 4px;
        border-bottom: 1px solid var(--border);
        align-items: baseline;
      }
      .e .ts {
        color: var(--text-2);
        white-space: nowrap;
      }
      .e .src {
        color: var(--text-2);
      }
      .e .msg {
        word-break: break-word;
      }
      .e .count {
        display: inline-block;
        margin-right: 4px;
        padding: 0 7px;
        border: 1px solid var(--border-strong);
        border-radius: 999px;
        font-weight: 700;
      }
      .e .since {
        color: var(--text-2);
      }
      .e .data {
        grid-column: 1 / -1;
        color: var(--text-2);
        white-space: pre-wrap;
        word-break: break-all;
        padding-left: 4px;
      }
      .lvl {
        font-weight: 700;
        font-size: 11px;
        text-transform: uppercase;
      }
      .lvl.warn {
        color: var(--warn-text);
      }
      .lvl.error {
        color: var(--bad-text);
      }
      .lvl.debug {
        color: var(--text-2);
      }
      .lvl.info {
        color: var(--accent);
      }
      @media (max-width: 600px) {
        .e {
          grid-template-columns: auto auto 1fr;
        }
        .e .msg {
          grid-column: 1 / -1;
        }
      }
      .more {
        display: flex;
        justify-content: center;
        padding: 12px;
      }
    `,
  ];

  declare entries: LogEntry[];
  declare sources: string[];
  declare levels: Set<LogLevel>;
  declare source: string;
  declare query: string;
  declare live: boolean;
  declare allRuns: boolean;
  declare loading: boolean;
  declare exhausted: boolean;
  declare error: string;
  static properties = {
    entries: { state: true },
    sources: { state: true },
    levels: { state: true },
    source: { state: true },
    query: { state: true },
    live: { state: true },
    allRuns: { state: true },
    loading: { state: true },
    exhausted: { state: true },
    error: { state: true },
  };

  private unsubLog: (() => void) | null = null;
  private searchTimer: number | null = null;

  constructor() {
    super();
    this.entries = [];
    this.sources = [];
    this.levels = new Set(['info', 'warn', 'error']);
    this.source = '';
    this.query = '';
    this.live = true;
    this.allRuns = false;
    this.loading = false;
    this.exhausted = false;
    this.error = '';
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.load(true);
    this.unsubLog = store.onLog((e) => {
      if (!this.live || !this.entryMatches(e)) return;
      this.entries = [e, ...this.entries].slice(0, 2000);
    });
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsubLog?.();
  }

  private entryMatches(e: LogEntry): boolean {
    if (!this.levels.has(e.level)) return false;
    if (this.source && e.source !== this.source) return false;
    if (this.query) {
      const q = this.query.toLowerCase();
      const hay = (e.message + ' ' + (e.data ? JSON.stringify(e.data) : '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  private async load(reset: boolean) {
    this.loading = true;
    try {
      const params = new URLSearchParams({ limit: String(PAGE), level: [...this.levels].join(',') });
      if (this.source) params.set('source', this.source);
      if (this.query) params.set('q', this.query);
      if (this.allRuns) params.set('all', '1');
      const last = this.entries.filter((e) => e.id > 0).at(-1);
      if (!reset && last) params.set('before', String(last.id));
      const r = await store.api<{ entries: LogEntry[]; sources: string[] }>(`logs?${params}`);
      this.entries = reset ? r.entries : [...this.entries, ...r.entries];
      this.sources = r.sources;
      this.exhausted = r.entries.length < PAGE;
      this.error = '';
    } catch (err) {
      this.error = (err as Error).message;
    } finally {
      this.loading = false;
    }
  }

  private toggleLevel(l: LogLevel) {
    const next = new Set(this.levels);
    if (next.has(l)) next.delete(l);
    else next.add(l);
    if (next.size === 0) return;
    this.levels = next;
    void this.load(true);
  }

  private onSearch(e: Event) {
    this.query = (e.target as HTMLInputElement).value;
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = window.setTimeout(() => void this.load(true), 300);
  }

  render() {
    return html`<div class="card">
      <div class="filters">
        ${LEVELS.map(
          (l) => html`<button class="lv" aria-pressed=${this.levels.has(l)} @click=${() => this.toggleLevel(l)}>${l}</button>`,
        )}
        <select
          aria-label="Source"
          @change=${(e: Event) => {
            this.source = (e.target as HTMLSelectElement).value;
            void this.load(true);
          }}
        >
          <option value="">All sources</option>
          ${this.sources.map((s) => html`<option value=${s} .selected=${s === this.source}>${s}</option>`)}
        </select>
        <input type="search" placeholder="Search…" aria-label="Search" .value=${this.query} @input=${this.onSearch} />
        <label class="row small"><input type="checkbox" .checked=${this.live} @change=${(e: Event) => (this.live = (e.target as HTMLInputElement).checked)} />Live</label>
        <label class="row small" title="By default only the logs since Heliostat was last started are shown"
          ><input
            type="checkbox"
            .checked=${this.allRuns}
            @change=${(e: Event) => {
              this.allRuns = (e.target as HTMLInputElement).checked;
              void this.load(true);
            }}
          />Earlier runs</label
        >
      </div>
      ${this.error ? html`<div class="error">${this.error}</div>` : nothing}
      <div class="list" role="log">
        ${this.entries.length === 0 && !this.loading
          ? html`<div class="muted">No log entries${this.allRuns ? '' : ' since the last start'}.</div>`
          : nothing}
        ${groupRepeats(this.entries).map(
          ({ latest: e, count, firstTs }) => html`<div class="e">
            <span class="ts">${fmtDateTime(e.ts, true)}</span>
            <span class="lvl ${e.level}">${e.level}</span>
            <span class="src">${e.source}</span>
            <span class="msg"
              >${count > 1 ? html`<span class="count">${count}×</span>` : nothing} ${e.message}
              ${count > 1 ? html`<span class="since">(since ${fmtDateTime(firstTs, true)})</span>` : nothing}</span
            >
            ${e.data !== undefined ? html`<span class="data">${JSON.stringify(e.data)}</span>` : nothing}
          </div>`,
        )}
      </div>
      ${!this.exhausted && this.entries.length > 0
        ? html`<div class="more"><button ?disabled=${this.loading} @click=${() => this.load(false)}>Load older</button></div>`
        : nothing}
    </div>`;
  }
}
customElements.define('hs-logs-page', HsLogsPage);
