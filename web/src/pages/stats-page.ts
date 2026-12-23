import { css, html, LitElement, nothing } from 'lit';
import type { StatsResponse } from '../../../shared/types.ts';
import { store } from '../store.ts';
import { fmtDate, fmtEur, fmtKwh, shared } from '../styles.ts';
import '../components/time-chart.ts';

const CACHE_KEY = 'heliostat.stats.v1';

/** Calendar days between then and today. */
function daysSince(ts: number): number {
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((day(Date.now()) - day(ts)) / 86400_000)); // rounded: DST days have 23/25 h
}

export class HsStatsPage extends LitElement {
  static styles = [
    shared,
    css`
      .tiles {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(165px, 1fr));
        gap: 12px;
        margin-bottom: 16px;
      }
      .tile {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 14px;
        padding: 14px;
      }
      .tile .k {
        font-size: 13px;
        color: var(--text-2);
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .tile .v {
        font-size: 22px;
        font-weight: 650;
        margin-top: 4px;
        font-variant-numeric: tabular-nums;
      }
      .tile .s {
        font-size: 12px;
        color: var(--text-2);
        margin-top: 2px;
      }
      .charts {
        display: grid;
        gap: 16px;
      }
      .range {
        margin: 0 0 12px;
        color: var(--text-2);
        font-size: 14px;
      }
      table {
        width: 100%;
        border-collapse: collapse;
        font-size: 13px;
        font-variant-numeric: tabular-nums;
      }
      th,
      td {
        text-align: right;
        padding: 6px 8px;
        border-bottom: 1px solid var(--border);
      }
      th:first-child,
      td:first-child {
        text-align: left;
      }
      th {
        color: var(--text-2);
        font-weight: 500;
        position: sticky;
        top: 0;
        background: var(--surface);
      }
      .tablewrap {
        max-height: 420px;
        overflow: auto;
      }
    `,
  ];

  declare stats: StatsResponse | null;
  declare error: string;
  declare tableDaily: boolean;
  declare tableSoc: boolean;
  static properties = { stats: { state: true }, error: { state: true }, tableDaily: { state: true }, tableSoc: { state: true } };

  constructor() {
    super();
    this.error = '';
    this.tableDaily = false;
    this.tableSoc = false;
    try {
      this.stats = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null') as StatsResponse | null;
    } catch {
      this.stats = null;
    }
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private async load() {
    try {
      this.stats = await store.api<StatsResponse>('stats');
      this.error = '';
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(this.stats));
      } catch {
        // too large for storage – fine
      }
    } catch (err) {
      this.error = (err as Error).message;
    }
  }

  private tile(label: string, value: string, sub?: string, color?: string) {
    return html`<div class="tile">
      <div class="k">${color ? html`<span class="dot" style="background:var(${color})"></span>` : nothing}${label}</div>
      <div class="v">${value}</div>
      ${sub ? html`<div class="s">${sub}</div>` : nothing}
    </div>`;
  }

  private carTiles(s: StatsResponse) {
    // `car` is missing in statistics cached by an older version
    if (!s.car || (s.car.averageSoc === null && !store.settings?.car.enabled)) return nothing;
    const { averageSoc, lastFullChargeAt: full } = s.car;
    const days = full === null ? null : daysSince(full);
    return html`${this.tile('Average car SoC', averageSoc === null ? '–' : `${Math.round(averageSoc)} %`, undefined, '--c-car')}
    ${this.tile(
      'Last 100 % charge of the car',
      days === null ? '–' : days === 0 ? 'Today' : `${days} ${days === 1 ? 'day' : 'days'} ago`,
      full === null ? 'None recorded' : fmtDate(full, { weekday: true }),
      '--c-car',
    )}`;
  }

  /** Daily SoC min/max for the table view. */
  private socDaily(s: StatsResponse) {
    const days = new Map<string, { t: number; min: number; max: number }>();
    s.soc.t.forEach((t, i) => {
      const v = s.soc.soc[i];
      if (v === null) return;
      const d = new Date(t);
      d.setHours(0, 0, 0, 0);
      const key = d.toDateString();
      const e = days.get(key);
      if (!e) days.set(key, { t: d.getTime(), min: v, max: v });
      else {
        e.min = Math.min(e.min, v);
        e.max = Math.max(e.max, v);
      }
    });
    return [...days.values()].reverse();
  }

  render() {
    const s = this.stats;
    if (!s) {
      return html`<div class="card">${this.error ? html`<span class="error">${this.error}</span>` : 'Loading…'}</div>`;
    }
    const t = s.totals;
    const days = s.from && s.to ? Math.max(1, Math.round((s.to - s.from) / 86400_000)) : 0;
    const selfConsumed = Math.max(0, t.pvKwh - t.gridExportKwh);
    const autarky = t.consumptionKwh > 0 ? Math.max(0, 1 - t.gridImportKwh / t.consumptionKwh) : null;
    const net = t.importCostEur - t.exportRevenueEur;
    return html`
      <p class="range">
        Complete timeline${s.from ? html` · ${fmtDate(s.from)} – ${fmtDate(s.to!)} (${days} days)` : ' · no data yet'}
        ${this.error ? html` · <span class="error">offline – showing cached statistics</span>` : nothing}
      </p>
      <div class="tiles">
        ${this.tile('Consumed', fmtKwh(t.consumptionKwh, 0), `House ${fmtKwh(t.homeKwh, 0)} · Car ${fmtKwh(t.carKwh, 0)}`, '--c-home')}
        ${this.tile('Self-produced', fmtKwh(t.pvKwh, 0), `${fmtKwh(selfConsumed, 0)} used yourself`, '--c-pv')}
        ${this.tile('From grid', fmtKwh(t.gridImportKwh, 0), autarky !== null ? `Self-sufficiency ${Math.round(autarky * 100)} %` : undefined, '--c-grid')}
        ${this.tile('To grid', fmtKwh(t.gridExportKwh, 0), undefined, '--c-grid')}
        ${this.tile('Grid import cost', fmtEur(t.importCostEur))}
        ${this.tile('Feed-in revenue', fmtEur(t.exportRevenueEur))}
        ${this.tile('Net electricity cost', fmtEur(net), net < 0 ? 'Revenue exceeds cost' : undefined)}
        ${this.tile('Car charged', fmtKwh(t.carKwh, 0), undefined, '--c-car')}
        ${this.carTiles(s)}
        ${this.tile('Home battery', fmtKwh(t.batteryChargeKwh, 0), `charged · ${fmtKwh(t.batteryDischargeKwh, 0)} discharged`, '--c-battery')}
        ${s.consumers.map((c) => this.tile(c.name, fmtKwh(c.kwh, 0), 'consumed (part of house)', '--c-plug'))}
      </div>

      <div class="charts">
        <div class="card">
          <h2>
            <span class="grow">Energy per day</span>
            <button class="icon" @click=${() => (this.tableDaily = !this.tableDaily)}>${this.tableDaily ? 'Chart' : 'Table'}</button>
          </h2>
          ${this.tableDaily
            ? html`<div class="tablewrap">
                <table>
                  <thead><tr><th>Day</th><th>Solar</th><th>Consumed</th><th>From grid</th><th>To grid</th><th>Car</th></tr></thead>
                  <tbody>
                    ${s.daily.t
                      .map((d, i) => i)
                      .reverse()
                      .map(
                        (i) => html`<tr>
                          <td>${fmtDate(s.daily.t[i], { weekday: true })}</td>
                          <td>${s.daily.pvKwh[i].toFixed(1)}</td>
                          <td>${s.daily.consumptionKwh[i].toFixed(1)}</td>
                          <td>${s.daily.gridImportKwh[i].toFixed(1)}</td>
                          <td>${s.daily.gridExportKwh[i].toFixed(1)}</td>
                          <td>${s.daily.carKwh[i].toFixed(1)}</td>
                        </tr>`,
                      )}
                  </tbody>
                </table>
              </div>`
            : html`<hs-time-chart
                .x=${s.daily.t}
                .series=${[
                  { label: 'Solar', colorVar: '--c-pv', values: s.daily.pvKwh },
                  { label: 'Consumed', colorVar: '--c-home', values: s.daily.consumptionKwh },
                  { label: 'From grid', colorVar: '--c-grid', values: s.daily.gridImportKwh },
                ]}
                unit="kWh"
                .decimals=${1}
                dateOnly
              ></hs-time-chart>`}
        </div>

        <div class="card">
          <h2>
            <span class="dot" style="background:var(--c-battery)"></span><span class="grow">Home battery SoC</span>
            <button class="icon" @click=${() => (this.tableSoc = !this.tableSoc)}>${this.tableSoc ? 'Chart' : 'Table'}</button>
          </h2>
          ${this.tableSoc
            ? html`<div class="tablewrap">
                <table>
                  <thead><tr><th>Day</th><th>Min</th><th>Max</th></tr></thead>
                  <tbody>
                    ${this.socDaily(s).map(
                      (d) => html`<tr>
                        <td>${fmtDate(d.t, { weekday: true })}</td>
                        <td>${Math.round(d.min)} %</td>
                        <td>${Math.round(d.max)} %</td>
                      </tr>`,
                    )}
                  </tbody>
                </table>
              </div>`
            : html`<hs-time-chart
                .x=${s.soc.t}
                .series=${[{ label: 'SoC', colorVar: '--c-battery', values: s.soc.soc, fill: true }]}
                unit="%"
                .decimals=${0}
                .yMin=${0}
                .yMax=${100}
              ></hs-time-chart>`}
          <div class="muted small" style="margin-top:6px">Zoom: drag across the chart (pinch on touch screens), reset with a double-click or double-tap.</div>
        </div>
      </div>
    `;
  }
}
customElements.define('hs-stats-page', HsStatsPage);
