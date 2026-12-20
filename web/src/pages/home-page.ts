import { css, html, LitElement, nothing } from 'lit';
import { store } from '../store.ts';
import { fmtAgo, fmtEur, fmtKwh, fmtPower, shared } from '../styles.ts';
import '../components/power-flow.ts';
import '../components/car-card.ts';

export class HsHomePage extends LitElement {
  static styles = [
    shared,
    css`
      .grid {
        display: grid;
        gap: 16px;
        grid-template-columns: 1fr;
      }
      @media (min-width: 900px) {
        .grid {
          grid-template-columns: 1.1fr 1fr;
          align-items: start;
        }
        .col {
          display: grid;
          gap: 16px;
        }
      }
      .col {
        display: grid;
        gap: 16px;
      }
      .battery .big {
        font-size: 34px;
        font-weight: 650;
        line-height: 1.1;
      }
      .gauge {
        height: 12px;
        border-radius: 6px;
        background: var(--chip-bg);
        overflow: hidden;
        margin: 12px 0 8px;
      }
      .gauge div {
        height: 100%;
        background: var(--c-battery);
        border-radius: 6px;
      }
      .kv {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
        gap: 12px;
      }
      .kv div span {
        display: block;
      }
      .kv .k {
        font-size: 12px;
        color: var(--text-2);
      }
      .kv .v {
        font-size: 17px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
      .plug {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 0;
      }
      .plug + .plug {
        border-top: 1px solid var(--border);
      }
      .plug .name {
        font-weight: 550;
      }
    `,
  ];

  private unsub: (() => void) | null = null;

  connectedCallback(): void {
    super.connectedCallback();
    this.unsub = store.subscribe(() => this.requestUpdate());
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.unsub?.();
  }

  private renderBattery() {
    const s = store.state;
    const b = s?.battery;
    const soc = b?.soc ?? null;
    const p = b?.powerW ?? null;
    const status = p === null ? '' : p < -30 ? `Charging · ${fmtPower(-p)}` : p > 30 ? `Discharging · ${fmtPower(p)}` : 'Idle';
    return html`<div class="card battery">
      <h2>
        <span class="dot" style="background:var(--c-battery)"></span><span class="grow">Home battery</span>
        ${s && !s.inverter.online ? html`<span class="chip warn">last known</span>` : nothing}
      </h2>
      <div class="row">
        <span class="big num">${soc === null ? '–' : `${Math.round(soc)} %`}</span>
        <span class="grow"></span>
        <span class="muted">${status}</span>
      </div>
      <div class="gauge" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${soc ?? 0} aria-label="Home battery state of charge">
        <div style="width:${soc ?? 0}%"></div>
      </div>
      <div class="muted small num">
        ${b?.energyKwh === null || b?.energyKwh === undefined ? '–' : fmtKwh(b.energyKwh)} of ${fmtKwh(b?.capacityKwh ?? null, 1)} stored
      </div>
    </div>`;
  }

  private renderToday() {
    const t = store.state?.today;
    if (!t) return nothing;
    return html`<div class="card">
      <h2>Today</h2>
      <div class="kv">
        <div><span class="k">Solar produced</span><span class="v">${fmtKwh(t.pvKwh)}</span></div>
        <div><span class="k">Consumed</span><span class="v">${fmtKwh(t.consumptionKwh)}</span></div>
        <div><span class="k">From grid</span><span class="v">${fmtKwh(t.gridImportKwh)}</span></div>
        <div><span class="k">To grid</span><span class="v">${fmtKwh(t.gridExportKwh)}</span></div>
        <div><span class="k">Grid cost</span><span class="v">${fmtEur(t.importCostEur)}</span></div>
        <div><span class="k">Feed-in revenue</span><span class="v">${fmtEur(t.exportRevenueEur)}</span></div>
      </div>
    </div>`;
  }

  private renderPlugs() {
    const plugs = store.state?.plugs ?? [];
    if (!plugs.length) return nothing;
    const settings = store.settings?.plugs ?? [];
    return html`<div class="card">
      <h2><span class="dot" style="background:var(--c-plug)"></span>Smart plugs</h2>
      ${plugs.map((p) => {
        const cfg = settings.find((x) => x.id === p.id);
        const rule = cfg && cfg.minBatterySoc > 0 ? `Allowed while home battery ≥ ${cfg.minBatterySoc} %` : 'Always on';
        // the reason is optional and may repeat the rule
        const details = [rule, p.reason].filter((x, i, all) => x && all.indexOf(x) === i).join(' · ');
        return html`<div class="plug">
          <div class="grow">
            <div class="name">${p.name}</div>
            <div class="muted small">${details}</div>
          </div>
          <div style="text-align:right">
            ${!p.online
              ? html`<span class="chip warn" title=${p.lastError ?? ''}>offline · ${fmtAgo(p.lastUpdate)}</span>`
              : html`<span class="chip ${p.on ? 'good' : ''}">${p.on ? 'on' : 'off'}</span>`}
            <div class="small num" style="margin-top:4px">${p.online ? fmtPower(p.powerW) : ''}</div>
          </div>
        </div>`;
      })}
    </div>`;
  }

  render() {
    return html`<div class="grid">
      <div class="col">
        <hs-power-flow .state=${store.state}></hs-power-flow>
        ${this.renderBattery()} ${this.renderPlugs()}
      </div>
      <div class="col">
        <hs-car-card></hs-car-card>
        ${this.renderToday()}
      </div>
    </div>`;
  }
}
customElements.define('hs-home-page', HsHomePage);
