import { css, html, LitElement, nothing } from 'lit';
import type { CarDecisionMode, CarState, ChargeLimitResult, ChargingSettings, Schedule, Settings } from '../../../shared/types.ts';
import { store } from '../store.ts';
import { ensureLogin, fmtAgo, fmtKwh, fmtPower, LINK_LABEL, shared, toast } from '../styles.ts';

const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

const MODE_LABEL: Record<CarDecisionMode, string> = {
  idle: 'Idle',
  'hands-off': 'Not controlled',
  manual: 'Charging now',
  'min-soc': 'Minimum SoC',
  schedule: 'Schedule',
  smart: 'Solar charging',
  'smart-wait': 'Waiting for sun',
  stopped: 'Stopped',
};

/** The user's own charge limit (not a temporary one raised by a schedule). */
function normalLimit(car: CarState | undefined): number | null {
  if (!car) return null;
  return car.scheduleLimit?.restoreTo ?? car.pendingChargeLimitSoc ?? car.chargeLimitSoc;
}

export class HsCarCard extends LitElement {
  static styles = [
    shared,
    css`
      .soc {
        font-size: 34px;
        font-weight: 650;
        line-height: 1.1;
      }
      .gauge {
        position: relative;
        height: 14px;
        border-radius: 7px;
        background: var(--chip-bg);
        margin: 12px 0 22px;
      }
      .gauge.has-min {
        margin-top: 26px;
      }
      .gauge .fill {
        position: absolute;
        inset: 0 auto 0 0;
        background: var(--c-car);
        border-radius: 7px;
      }
      .gauge .mark {
        position: absolute;
        top: -4px;
        bottom: -4px;
        width: 2px;
        background: var(--text);
      }
      .gauge .mark span {
        position: absolute;
        top: 22px;
        transform: translateX(-50%);
        font-size: 11px;
        color: var(--text-2);
        white-space: nowrap;
      }
      .gauge .mark.min {
        background: var(--text-2);
      }
      .gauge .mark.min span {
        top: auto;
        bottom: 22px;
      }
      .gauge .mark.end span {
        transform: translateX(calc(-100% + 2px));
      }
      .status {
        border-radius: 10px;
        background: var(--surface-2);
        border: 1px solid var(--border);
        padding: 10px 12px;
        margin: 4px 0 14px;
        font-size: 14px;
      }
      .status strong {
        font-weight: 600;
      }
      .kv {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
        margin-bottom: 14px;
      }
      .kv .k {
        display: block;
        font-size: 12px;
        color: var(--text-2);
      }
      .kv .v {
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
      .control {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 12px 0;
        border-top: 1px solid var(--border);
      }
      .control .label {
        flex: 1;
      }
      .control .label div:first-child {
        font-weight: 550;
      }
      .control select {
        width: auto;
        min-width: 96px;
      }
      .sub {
        padding: 0 0 12px 0;
        display: grid;
        gap: 10px;
      }
      .sched {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 0;
        border-top: 1px dashed var(--border);
      }
      .days {
        display: flex;
        gap: 4px;
        flex-wrap: wrap;
      }
      .day {
        font-size: 11px;
        width: 26px;
        height: 22px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border-radius: 6px;
        background: var(--chip-bg);
        color: var(--text-2);
      }
      .day.on,
      button.day.on:hover:not(:disabled) {
        background: var(--accent);
        color: #fff;
      }
      button.day.on:hover:not(:disabled) {
        filter: brightness(1.08);
      }
      button.day {
        min-height: 32px;
        width: 36px;
        padding: 0;
        border: none;
        font-size: 12px;
      }
      .editor {
        display: grid;
        gap: 10px;
        padding: 12px;
        border-radius: 10px;
        border: 1px solid var(--border);
        background: var(--surface-2);
        margin-top: 8px;
      }
      .editor .fields {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 8px;
      }
      .actions {
        display: grid;
        gap: 8px;
        margin-top: 16px;
      }
      .warnline {
        font-size: 12px;
        color: var(--warn-text);
      }
    `,
  ];

  declare editing: Schedule | null;
  declare busy: boolean;
  /** New charge limit the "wake up the car?" dialog is asking about. */
  declare askWake: number | null;
  static properties = { editing: { state: true }, busy: { state: true }, askWake: { state: true } };
  private unsub: (() => void) | null = null;

  constructor() {
    super();
    this.editing = null;
    this.busy = false;
    this.askWake = null;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.unsub = store.subscribe(() => this.requestUpdate());
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsub?.();
  }

  private async patchCharging(patch: Partial<ChargingSettings>) {
    if (!(await ensureLogin())) return;
    this.busy = true;
    try {
      store.setSettings(await store.api<Settings>('charging', { method: 'PUT', body: patch }));
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      this.busy = false;
    }
  }

  /** Limit chosen: a sleeping car only gets it later, so offer to wake it. */
  private async chooseLimit(soc: number) {
    if (!(await ensureLogin())) return;
    const s = store.state;
    const scheduleDecides = s?.car.scheduleLimit && s.carDecision.activeScheduleId; // applied after the schedule anyway
    if (s?.car.sleep === 'asleep' && !scheduleDecides) {
      this.askWake = soc;
      await this.updateComplete;
      this.renderRoot.querySelector('dialog')?.showModal();
    } else {
      await this.setLimit(soc, false);
    }
  }

  private closeWakeDialog(wake?: boolean) {
    const soc = this.askWake;
    this.renderRoot.querySelector('dialog')?.close();
    this.askWake = null;
    if (soc !== null && wake !== undefined) void this.setLimit(soc, wake);
  }

  private renderWakeDialog(car: CarState) {
    const soc = this.askWake;
    if (soc === null) return nothing;
    const charges = car.pluggedIn !== false && (car.soc === null || car.soc < soc);
    return html`<dialog @cancel=${(e: Event) => { e.preventDefault(); this.closeWakeDialog(); }}>
      <h3>Wake up the car and apply?</h3>
      <div class="muted small">
        The car is asleep.
        ${charges
          ? html`Waking it sets the limit to ${soc} % and <strong>charges to ${soc} % right away with full power</strong>, also from the grid.`
          : html`Waking it sets the limit to ${soc} % right away.`}
        Otherwise the limit is set when the car wakes up next.
      </div>
      <div class="actions">
        <button class="primary" autofocus @click=${() => this.closeWakeDialog(true)}>${charges ? 'Wake up and charge' : 'Wake up and apply'}</button>
        <button @click=${() => this.closeWakeDialog(false)}>Apply when it wakes up</button>
        <button @click=${() => this.closeWakeDialog()}>Cancel</button>
      </div>
    </dialog>`;
  }

  private async setLimit(soc: number, wake: boolean) {
    this.busy = true;
    try {
      const r = await store.api<ChargeLimitResult>('car/charge-limit', { method: 'POST', body: { soc, wake } });
      toast(
        r.applied
          ? `Charge limit set to ${soc} %`
          : r.afterSchedule
            ? `Charge limit ${soc} % will be set after the schedule`
            : r.waking
              ? `Waking the car to set the limit to ${soc} %…`
              : `Car is asleep – limit ${soc} % will be set when it wakes up`,
      );
    } catch (err) {
      toast(`Could not set the charge limit: ${(err as Error).message}`, 'error');
    } finally {
      this.busy = false;
    }
  }

  private saveSchedule(s: Schedule) {
    const list = store.settings?.charging.schedules ?? [];
    const exists = list.some((x) => x.id === s.id);
    const schedules = exists ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s];
    void this.patchCharging({ schedules }).then(() => (this.editing = null));
  }

  private deleteSchedule(id: string) {
    const schedules = (store.settings?.charging.schedules ?? []).filter((x) => x.id !== id);
    void this.patchCharging({ schedules });
  }

  private sleepChip() {
    const car = store.state?.car;
    if (!car) return nothing;
    if (!car.proxyReachable) return html`<span class="chip bad" title=${car.lastError ?? ''}>BLE proxy offline</span>`;
    if (car.link && car.link !== 'ok') return html`<span class="chip warn" title=${car.lastError ?? ''}>${LINK_LABEL[car.link]}</span>`;
    if (car.sleep === 'asleep') return html`<span class="chip">asleep</span>`;
    if (car.sleep === 'awake') return html`<span class="chip good">awake</span>`;
    return html`<span class="chip">unknown</span>`;
  }

  private renderScheduleEditor(s: Schedule) {
    const set = (patch: Partial<Schedule>) => (this.editing = { ...s, ...patch });
    const carMax = store.settings?.car.maxAmps ?? 16;
    const carMin = store.settings?.car.minAmps ?? 6;
    const limit = normalLimit(store.state?.car);
    return html`<div class="editor">
      <div class="days" role="group" aria-label="Weekdays">
        ${DAYS.map((d, i) => {
          const day = i + 1;
          const on = s.days.includes(day);
          return html`<button
            class="day ${on ? 'on' : ''}"
            aria-pressed=${on}
            @click=${() => set({ days: on ? s.days.filter((x) => x !== day) : [...s.days, day].sort() })}
          >
            ${d}
          </button>`;
        })}
      </div>
      <div class="fields">
        <label class="field">Start<input type="time" .value=${s.time} @change=${(e: Event) => set({ time: (e.target as HTMLInputElement).value })} /></label>
        <label class="field"
          >Target SoC
          <select @change=${(e: Event) => set({ targetSoc: Number((e.target as HTMLSelectElement).value) })}>
            ${[50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100].map((v) => html`<option .selected=${v === s.targetSoc} value=${v}>${v} %</option>`)}
          </select>
        </label>
        <label class="field"
          >Current
          <select @change=${(e: Event) => set({ amps: Number((e.target as HTMLSelectElement).value) })}>
            ${Array.from({ length: carMax - carMin + 1 }, (_, i) => carMin + i).map(
              (v) => html`<option .selected=${v === s.amps} value=${v}>${v} A</option>`,
            )}
          </select>
        </label>
      </div>
      ${limit && s.targetSoc > limit
        ? html`<div class="muted small">The car's charge limit is raised from ${limit} % to ${s.targetSoc} % while this schedule runs, and set back to ${limit} % once the car has stopped charging.</div>`
        : nothing}
      <div class="row">
        <label class="row small"><input type="checkbox" .checked=${s.enabled} @change=${(e: Event) => set({ enabled: (e.target as HTMLInputElement).checked })} />Enabled</label>
        <span class="grow"></span>
        <button @click=${() => (this.editing = null)}>Cancel</button>
        <button class="primary" ?disabled=${this.busy || s.days.length === 0} @click=${() => this.saveSchedule(s)}>Save</button>
      </div>
    </div>`;
  }

  private renderSchedules(c: ChargingSettings) {
    const editing = this.editing;
    return html`<div class="control" style="flex-direction:column;align-items:stretch">
      <div class="row">
        <div class="label">
          <div>Schedules</div>
          <div class="muted small">Wakes the car at the start time and charges to the target SoC.</div>
        </div>
        <button
          class="icon"
          @click=${async () => {
            if (!(await ensureLogin())) return;
            this.editing = { id: crypto.randomUUID?.() ?? String(Date.now()), enabled: true, days: [1, 2, 3, 4, 5], time: '06:00', targetSoc: 80, amps: store.settings?.car.maxAmps ?? 16 };
          }}
        >
          + Add
        </button>
      </div>
      ${c.schedules.map((s) =>
        editing?.id === s.id
          ? this.renderScheduleEditor(editing)
          : html`<div class="sched">
              <div class="grow">
                <div class="row">
                  <strong class="num">${s.time}</strong>
                  <span class="muted small">→ ${s.targetSoc} % · ${s.amps} A</span>
                  ${s.enabled ? nothing : html`<span class="chip">disabled</span>`}
                  ${store.state?.carDecision.activeScheduleId === s.id ? html`<span class="chip good">active</span>` : nothing}
                </div>
                <div class="days" style="margin-top:4px">${DAYS.map((d, i) => html`<span class="day ${s.days.includes(i + 1) ? 'on' : ''}">${d}</span>`)}</div>
              </div>
              <button class="icon" @click=${async () => (await ensureLogin()) && (this.editing = { ...s })}>Edit</button>
              <button class="icon danger" ?disabled=${this.busy} @click=${() => this.deleteSchedule(s.id)} aria-label="Delete schedule">✕</button>
            </div>`,
      )}
      ${editing && !c.schedules.some((s) => s.id === editing.id) ? this.renderScheduleEditor(editing) : nothing}
    </div>`;
  }

  /** Error to show in the status box (proxy offline / not in range are already shown as a chip). */
  private errorLine(car: CarState): string | null {
    if (!car.lastError || !car.proxyReachable || car.link === 'out-of-range') return null;
    return car.link === 'refused'
      ? 'The car is in range but accepts no further Bluetooth connection. Usually too many phones or watches are connected to it; if none are nearby, restart the BLE proxy.'
      : car.lastError;
  }

  render() {
    const s = store.state;
    const settings = store.settings;
    const car = s?.car;
    const name = settings?.car.name ?? 'Car';
    if (!car?.configured) {
      return html`<div class="card">
        <h2><span class="dot" style="background:var(--c-car)"></span>${name}</h2>
        <div class="muted">No car configured. Add the BLE proxy in <a href="#/settings">Settings</a>.</div>
      </div>`;
    }
    const c = settings?.charging;
    const d = s!.carDecision;
    const limit = normalLimit(car);
    // where charging stops: a running schedule may have raised the car's limit
    const stopAt = car.scheduleLimit?.raisedTo ?? limit;
    const minSoc = c && c.minSoc > 0 ? c.minSoc : null;
    const limitOptions = [50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100];
    if (limit !== null && !limitOptions.includes(limit)) limitOptions.push(limit);
    limitOptions.sort((a, b) => a - b);
    const showStatus = !(d.mode === 'idle' && car.pluggedIn === false) || this.errorLine(car) !== null;
    const soc = car.soc;
    return html`<div class="card">
      <h2>
        <span class="dot" style="background:var(--c-car)"></span><span class="grow">${name}</span>
        ${this.sleepChip()}
        ${car.pluggedIn === true
          ? html`<span class="chip ${car.charging ? 'good' : ''}">${car.charging ? 'charging' : 'plugged in'}</span>`
          : car.pluggedIn === false
            ? html`<span class="chip">not plugged in</span>`
            : nothing}
      </h2>

      <div class="row">
        <span class="soc num">${soc === null ? '–' : `${soc} %`}</span>
        <span class="grow"></span>
        <span class="muted small">data ${fmtAgo(car.lastDataUpdate)}</span>
      </div>
      <div class="gauge ${minSoc !== null ? 'has-min' : ''}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${soc ?? 0} aria-label="Car state of charge">
        <div class="fill" style="width:${soc ?? 0}%"></div>
        ${stopAt !== null
          ? html`<div class="mark ${stopAt >= 90 ? 'end' : ''}" style="left:${stopAt}%">
              <span>${car.scheduleLimit ? 'schedule' : 'limit'} ${stopAt} %</span>
            </div>`
          : nothing}
        ${minSoc !== null ? html`<div class="mark min" style="left:${minSoc}%"><span>min ${minSoc} %</span></div>` : nothing}
      </div>

      ${showStatus
        ? html`<div class="status">
            <strong>${MODE_LABEL[d.mode]}</strong> · <span>${d.reason}</span>
            ${this.errorLine(car) !== null ? html`<div class="warnline">${this.errorLine(car)}</div>` : nothing}
          </div>`
        : nothing}

      ${car.charging
        ? html`<div class="kv">
            <div><span class="k">Power</span><span class="v">${fmtPower(car.powerW)}</span></div>
            <div><span class="k">Current</span><span class="v">${car.actualAmps ?? '–'} / ${car.requestedAmps ?? '–'} A</span></div>
            <div><span class="k">Added</span><span class="v">${fmtKwh(car.energyAddedKwh, 1)}</span></div>
          </div>`
        : nothing}

      ${c
        ? html`
            <div class="control">
              <div class="label">
                <div>Solar charging</div>
                <div class="muted small">Charges with the solar surplus; adjusts the current automatically.</div>
              </div>
              <label class="switch" aria-label="Solar charging">
                <input type="checkbox" .checked=${c.smartEnabled} ?disabled=${this.busy} @change=${(e: Event) => {
                  const el = e.target as HTMLInputElement;
                  const want = el.checked;
                  el.checked = c.smartEnabled; // reflect only after the server confirmed
                  void this.patchCharging({ smartEnabled: want });
                }} /><span></span>
              </label>
            </div>
            ${c.smartEnabled
              ? html`<div class="sub">
                  <label class="field"
                    >Home battery charges first below
                    <select ?disabled=${this.busy} @change=${(e: Event) => void this.patchCharging({ prioritySoc: Number((e.target as HTMLSelectElement).value) })}>
                      ${[0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((v) => html`<option .selected=${v === c.prioritySoc} value=${v}>${v === 0 ? 'never (car first)' : `${v} %`}</option>`)}
                    </select>
                  </label>
                  <label class="field"
                    >Home battery may bridge cloudy phases while above
                    <select ?disabled=${this.busy} @change=${(e: Event) => {
                      const v = (e.target as HTMLSelectElement).value;
                      void this.patchCharging({ supportSoc: v === 'off' ? null : Number(v) });
                    }}>
                      <option value="off" .selected=${c.supportSoc === null}>never</option>
                      ${[10, 20, 30, 40, 50, 60, 70, 80, 90].map((v) => html`<option .selected=${v === c.supportSoc} value=${v}>${v} %</option>`)}
                    </select>
                    <span class="hint muted">Keeps the car charging at minimum current instead of stopping.</span>
                  </label>
                </div>`
              : nothing}
            <div class="control">
              <div class="label">
                <div>Minimum SoC</div>
                <div class="muted small">Charges with full power up to this when at least 3 % below it, plugged in and awake.</div>
              </div>
              <select ?disabled=${this.busy} @change=${(e: Event) => void this.patchCharging({ minSoc: Number((e.target as HTMLSelectElement).value) })}>
                ${[0, 10, 20, 30, 40, 50, 60, 70, 80].map((v) => html`<option .selected=${v === c.minSoc} value=${v}>${v === 0 ? 'off' : `${v} %`}</option>`)}
              </select>
            </div>
            <div class="control">
              <div class="label">
                <div>Charge limit</div>
                <div class="muted small">
                  ${car.scheduleLimit
                    ? html`Raised to ${car.scheduleLimit.raisedTo} % for a schedule – back to ${car.scheduleLimit.restoreTo} % afterwards.`
                    : car.pendingChargeLimitSoc !== null
                      ? html`<span class="warnline">${car.pendingChargeLimitSoc} % pending – set when the car wakes up</span>`
                      : 'Sets the limit in the car itself.'}
                </div>
              </div>
              <select
                aria-label="Charge limit"
                ?disabled=${this.busy || limit === null}
                @change=${(e: Event) => {
                  const el = e.target as HTMLSelectElement;
                  const want = Number(el.value);
                  el.value = String(limit); // reflect only after the server confirmed
                  void this.chooseLimit(want);
                }}
              >
                ${limit === null ? html`<option selected>–</option>` : nothing}
                ${limitOptions.map((v) => html`<option .selected=${v === limit} value=${v}>${v} %</option>`)}
              </select>
            </div>
            ${this.renderSchedules(c)} ${this.renderWakeDialog(car)}
          `
        : nothing}
    </div>`;
  }
}
customElements.define('hs-car-card', HsCarCard);
