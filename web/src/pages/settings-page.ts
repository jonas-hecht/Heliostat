import { css, html, LitElement, nothing } from 'lit';
import type { EvccImportResult, PlugSettings, Settings } from '../../../shared/types.ts';
import { store } from '../store.ts';
import { ensureLogin, fmtAgo, fmtDate, LINK_LABEL, shared, toast } from '../styles.ts';

type Path = (string | number)[];

export class HsSettingsPage extends LitElement {
  static styles = [
    shared,
    css`
      .stack {
        display: grid;
        gap: 16px;
        max-width: 760px;
      }
      .fields {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
        gap: 12px;
      }
      .plug {
        display: grid;
        grid-template-columns: 1fr 1fr 150px auto;
        gap: 8px;
        align-items: end;
        padding: 10px 0;
        border-top: 1px dashed var(--border);
      }
      .wide {
        grid-column: 1 / -1;
      }
      @media (max-width: 640px) {
        .plug {
          grid-template-columns: 1fr 1fr;
        }
      }
      .savebar {
        position: sticky;
        bottom: calc(72px + env(safe-area-inset-bottom));
        z-index: 5;
        display: flex;
        gap: 8px;
        align-items: center;
        background: var(--surface);
        border: 1px solid var(--border-strong);
        border-radius: 14px;
        padding: 10px 14px;
        box-shadow: 0 6px 20px rgb(0 0 0 / 0.12);
      }
      @media (min-width: 800px) {
        .savebar {
          bottom: 16px;
        }
      }
      .locked {
        display: flex;
        gap: 12px;
        align-items: center;
        background: var(--chip-bg);
        border-radius: 12px;
        padding: 10px 14px;
      }
      .status {
        font-size: 13px;
        margin: -4px 0 12px;
      }
      .result {
        font-size: 14px;
        margin-top: 10px;
      }
    `,
  ];

  declare draft: Settings | null;
  declare saving: boolean;
  declare error: string;
  declare importing: boolean;
  declare importResult: EvccImportResult | null;
  declare testing: boolean;
  static properties = {
    draft: { state: true },
    saving: { state: true },
    error: { state: true },
    importing: { state: true },
    importResult: { state: true },
    testing: { state: true },
  };
  private unsub: (() => void) | null = null;

  constructor() {
    super();
    this.draft = null;
    this.saving = false;
    this.error = '';
    this.importing = false;
    this.importResult = null;
    this.testing = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.unsub = store.subscribe(() => this.requestUpdate());
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsub?.();
  }

  private get current(): Settings | null {
    return this.draft ?? store.settings;
  }

  private get dirty(): boolean {
    return this.draft !== null && JSON.stringify(this.draft) !== JSON.stringify(store.settings);
  }

  private set(path: Path, value: unknown) {
    const next = structuredClone(this.current!) as unknown as Record<string | number, unknown>;
    let o = next;
    for (const k of path.slice(0, -1)) o = o[k] as Record<string | number, unknown>;
    o[path.at(-1)!] = value;
    this.draft = next as unknown as Settings;
  }

  private num(path: Path, label: string, opts: { step?: number; min?: number; max?: number; hint?: string } = {}) {
    let v: unknown = this.current;
    for (const k of path) v = (v as Record<string | number, unknown> | undefined)?.[k]; // cached settings of an older version may lack it
    return html`<label class="field"
      >${label}
      <input
        type="number"
        inputmode="decimal"
        step=${opts.step ?? 1}
        min=${opts.min ?? nothing}
        max=${opts.max ?? nothing}
        .value=${String(v ?? '')}
        ?disabled=${!store.session.authenticated}
        @input=${(e: Event) => this.set(path, Number((e.target as HTMLInputElement).value))}
      />${opts.hint ? html`<span class="hint">${opts.hint}</span>` : nothing}</label
    >`;
  }

  private text(path: Path, label: string, opts: { placeholder?: string; hint?: string; type?: 'text' | 'date' } = {}) {
    let v: unknown = this.current;
    for (const k of path) v = (v as Record<string | number, unknown> | undefined)?.[k]; // cached settings of an older version may lack it
    return html`<label class="field"
      >${label}
      <input
        type=${opts.type ?? 'text'}
        autocapitalize="off"
        spellcheck="false"
        placeholder=${opts.placeholder ?? ''}
        .value=${String(v ?? '')}
        ?disabled=${!store.session.authenticated}
        @input=${(e: Event) => this.set(path, (e.target as HTMLInputElement).value.trim())}
      />${opts.hint ? html`<span class="hint">${opts.hint}</span>` : nothing}</label
    >`;
  }

  /** "Unstable connection" checkbox (spans the whole row of a fields grid). */
  private unstable(path: Path) {
    let v: unknown = this.current;
    for (const k of path) v = (v as Record<string | number, unknown> | undefined)?.[k]; // cached settings of an older version may lack it
    return html`<label class="row small wide" title="For devices whose connection drops often, e.g. on weak WiFi">
      <input
        type="checkbox"
        .checked=${v === true}
        ?disabled=${!store.session.authenticated}
        @change=${(e: Event) => this.set(path, (e.target as HTMLInputElement).checked)}
      />
      <span>Unstable connection <span class="muted">– log disconnects only as debug messages (warns after 1 h offline)</span></span>
    </label>`;
  }

  private async save() {
    if (!this.draft || !(await ensureLogin())) return;
    this.saving = true;
    this.error = '';
    try {
      store.setSettings(await store.api<Settings>('settings', { method: 'PUT', body: this.draft }));
      this.draft = null;
      toast('Settings saved');
    } catch (err) {
      this.error = (err as Error).message;
    } finally {
      this.saving = false;
    }
  }

  private async runImport(ev: Event) {
    ev.preventDefault();
    if (!(await ensureLogin())) return;
    const f = new FormData(ev.target as HTMLFormElement);
    this.importing = true;
    this.importResult = null;
    try {
      this.importResult = await store.api<EvccImportResult>('import/evcc', {
        method: 'POST',
        body: {
          url: String(f.get('url')),
          password: String(f.get('password') ?? ''),
          importSettings: f.get('importSettings') === 'on',
          importHistory: f.get('importHistory') === 'on',
        },
      });
      await store.loadSettings();
      this.draft = null;
      toast('Import finished');
    } catch (err) {
      toast(`Import failed: ${(err as Error).message}`, 'error');
    } finally {
      this.importing = false;
    }
  }

  private async testNotification() {
    if (!(await ensureLogin())) return;
    this.testing = true;
    try {
      await store.api('notifications/test', { method: 'POST' });
      toast('Test notification sent');
    } catch (err) {
      toast(`Test notification failed: ${(err as Error).message}`, 'error');
    } finally {
      this.testing = false;
    }
  }

  private renderNotifications(locked: boolean) {
    const ready = Boolean(store.settings?.notifications?.ntfyUrl) && !this.dirty;
    return html`<div class="card">
      <h2>
        <span class="grow">Notifications (ntfy)</span>
        <button class="icon" ?disabled=${locked || this.testing || !ready} title=${this.dirty ? 'Save the settings first' : ''} @click=${this.testNotification}>
          Send test
        </button>
      </h2>
      <div class="muted small" style="margin-bottom:12px">
        When a schedule starts, when the charging target is reached, and when the car does not accept a command sent from Heliostat. Subscribe to
        the topic in the ntfy app to get them on your phone.
      </div>
      <div class="fields">
        ${this.text(['notifications', 'ntfyUrl'], 'ntfy server', { placeholder: 'http://ntfy', hint: 'As reachable from Heliostat. Empty = off' })}
        ${this.text(['notifications', 'topic'], 'Topic')}
      </div>
    </div>`;
  }

  private addPlug() {
    const plugs = [...this.current!.plugs];
    plugs.push({ id: crypto.randomUUID?.() ?? `plug-${Date.now()}`, name: 'Plug', host: '', enabled: true, minBatterySoc: 0 });
    this.set(['plugs'], plugs);
  }

  private removePlug(i: number) {
    const plugs = this.current!.plugs.filter((_, j) => j !== i);
    this.set(['plugs'], plugs);
  }

  private renderPlug(p: PlugSettings, i: number) {
    const st = store.state?.plugs.find((x) => x.id === p.id);
    const locked = !store.session.authenticated;
    return html`<div class="plug">
      ${this.text(['plugs', i, 'name'], 'Name')} ${this.text(['plugs', i, 'host'], 'Host / IP', { placeholder: '192.168.0.21' })}
      <label class="field"
        >Needs home battery ≥
        <select ?disabled=${locked} @change=${(e: Event) => this.set(['plugs', i, 'minBatterySoc'], Number((e.target as HTMLSelectElement).value))}>
          ${[0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 100].map(
            (v) => html`<option value=${v} .selected=${v === p.minBatterySoc}>${v === 0 ? 'always on' : `${v} %`}</option>`,
          )}
        </select>
      </label>
      <div class="row" style="padding-bottom:4px">
        <label class="row small"><input type="checkbox" .checked=${p.enabled} ?disabled=${locked} @change=${(e: Event) => this.set(['plugs', i, 'enabled'], (e.target as HTMLInputElement).checked)} />active</label>
        <button class="icon danger" ?disabled=${locked} @click=${() => this.removePlug(i)} aria-label="Remove plug">✕</button>
      </div>
      ${this.unstable(['plugs', i, 'unstableConnection'])}
      ${st
        ? html`<div class="muted small" style="grid-column:1/-1">
            ${st.online ? `online · ${st.on ? 'on' : 'off'}` : `offline (last seen ${fmtAgo(st.lastUpdate)})${st.lastError ? ` – ${st.lastError}` : ''}`}
          </div>`
        : nothing}
    </div>`;
  }

  render() {
    const s = this.current;
    if (!s) return html`<div class="card">Loading…</div>`;
    const locked = !store.session.authenticated;
    const inv = store.state?.inverter;
    const car = store.state?.car;
    return html`<div class="stack">
      ${locked
        ? html`<div class="locked">
            <span class="grow">Everybody can view the settings. Log in to change them.</span>
            <button class="primary" @click=${() => ensureLogin()}>Log in</button>
          </div>`
        : nothing}

      <div class="card">
        <h2>Electricity prices</h2>
        <div class="fields">
          ${this.num(['prices', 'importEurPerKwh'], 'Grid import (€/kWh)', { step: 0.001, min: 0 })}
          ${this.num(['prices', 'exportEurPerKwh'], 'Feed-in (€/kWh)', { step: 0.001, min: 0 })}
        </div>
      </div>

      <div class="card">
        <h2>System payoff</h2>
        <div class="fields">
          ${this.num(['system', 'costEur'], 'Costs of the system (€)', { step: 0.01, min: 0, hint: 'Shows on the statistics page when it breaks even. 0 = off' })}
          ${this.text(['system', 'since'], 'In operation since (optional)', { type: 'date', hint: 'Savings before the first recorded day are estimated' })}
        </div>
      </div>

      <div class="card">
        <h2>Inverter (GoodWe ET, Modbus TCP)</h2>
        ${inv
          ? html`<div class="status ${inv.online ? 'muted' : 'error'}">
              ${inv.online ? `Online · last reading ${fmtAgo(inv.lastUpdate)}` : `Offline${inv.lastError ? ` – ${inv.lastError}` : ''}`}
            </div>`
          : nothing}
        <div class="fields">
          ${this.text(['inverter', 'host'], 'Host / IP', { placeholder: '192.168.0.20' })} ${this.num(['inverter', 'port'], 'Port')}
          ${this.num(['inverter', 'unitId'], 'Modbus unit id', { hint: 'GoodWe default: 247' })}
          ${this.num(['inverter', 'pollIntervalSec'], 'Poll interval (s)', { min: 1, max: 60 })}
          ${this.num(['battery', 'capacityKwh'], 'Home battery capacity (kWh)', { step: 0.1, min: 0 })}
          ${this.unstable(['inverter', 'unstableConnection'])}
        </div>
      </div>

      <div class="card">
        <h2>
          <span class="grow">Car (Tesla via TeslaBleHttpProxy)</span>
          <label class="switch" aria-label="Car enabled"
            ><input type="checkbox" .checked=${s.car.enabled} ?disabled=${locked} @change=${(e: Event) => this.set(['car', 'enabled'], (e.target as HTMLInputElement).checked)} /><span></span
          ></label>
        </h2>
        ${car?.configured
          ? html`<div class="status ${car.proxyReachable ? 'muted' : 'error'}">
              ${car.proxyReachable ? `Proxy reachable · car ${car.link && car.link !== 'ok' ? LINK_LABEL[car.link] : car.sleep}` : `Proxy not reachable${car.lastError ? ` – ${car.lastError}` : ''}`}
            </div>`
          : nothing}
        <div class="fields">
          ${this.text(['car', 'name'], 'Name')} ${this.text(['car', 'proxyUrl'], 'Proxy URL', { placeholder: 'http://192.168.0.22:8080' })}
          ${this.text(['car', 'vin'], 'VIN')} ${this.num(['car', 'minAmps'], 'Min. current (A)', { min: 1, max: 48 })}
          ${this.num(['car', 'maxAmps'], 'Max. current (A)', { min: 1, max: 48 })}
          ${this.num(['car', 'phases'], 'Phases', { min: 1, max: 3 })} ${this.num(['car', 'voltage'], 'Voltage (V)')}
          ${this.num(['car', 'capacityKwh'], 'Battery capacity (kWh)', { step: 0.1 })}
          ${this.unstable(['car', 'unstableConnection'])}
        </div>
      </div>

      ${this.renderNotifications(locked)}

      <div class="card">
        <h2>Solar charging timing</h2>
        <div class="fields">
          ${this.num(['charging', 'enableDelaySec'], 'Start after surplus for (s)', { min: 0, hint: 'Also the delay before the car is woken up' })}
          ${this.num(['charging', 'disableDelaySec'], 'Stop after deficit for (s)', { min: 0 })}
        </div>
      </div>

      <div class="card">
        <h2><span class="grow">Smart plugs (Shelly)</span><button class="icon" ?disabled=${locked} @click=${this.addPlug}>+ Add</button></h2>
        ${s.plugs.length ? s.plugs.map((p, i) => this.renderPlug(p, i)) : html`<div class="muted">No plugs configured.</div>`}
      </div>

      ${this.dirty || this.error
        ? html`<div class="savebar">
            <span class="grow ${this.error ? 'error' : 'muted'}">${this.error || 'Unsaved changes'}</span>
            <button @click=${() => ((this.draft = null), (this.error = ''))}>Discard</button>
            <button class="primary" ?disabled=${this.saving || !this.dirty} @click=${this.save}>Save</button>
          </div>`
        : nothing}

      <div class="card">
        <h2>Import from evcc</h2>
        <p class="muted small" style="margin-top:0">
          Imports the 15-minute energy history (grid, solar, home battery, car, consumers) and optionally the device settings. Can be repeated –
          data recorded by Heliostat itself is never overwritten.
        </p>
        <form @submit=${this.runImport}>
          <div class="fields">
            <label class="field">evcc URL<input name="url" type="url" required placeholder="http://evcc.local" ?disabled=${locked} /></label>
            <label class="field">evcc password<input name="password" type="password" autocomplete="off" ?disabled=${locked} /></label>
          </div>
          <div class="row" style="margin-top:10px;flex-wrap:wrap;gap:16px">
            <label class="row small"><input type="checkbox" name="importHistory" checked ?disabled=${locked} />Energy history</label>
            <label class="row small"><input type="checkbox" name="importSettings" ?disabled=${locked} />Settings (prices, devices, limits)</label>
            <span class="grow"></span>
            <button class="primary" type="submit" ?disabled=${locked || this.importing}>${this.importing ? 'Importing…' : 'Import'}</button>
          </div>
        </form>
        ${this.importResult
          ? html`<div class="result">
              Imported ${this.importResult.slotsImported.toLocaleString()} 15-minute slots
              ${this.importResult.from
                ? `(${fmtDate(this.importResult.from)} – ${fmtDate(this.importResult.to!)})`
                : ''}${this.importResult.settingsImported ? ' and the settings' : ''}.
              ${this.importResult.warnings.length ? html`<div class="muted small">${this.importResult.warnings.join(' · ')}</div>` : nothing}
            </div>`
          : nothing}
      </div>
      <div class="muted small">Heliostat ${store.state?.version ?? ''}</div>
    </div>`;
  }
}
customElements.define('hs-settings-page', HsSettingsPage);
