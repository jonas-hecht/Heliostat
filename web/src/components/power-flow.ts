import { css, html, LitElement, nothing } from 'lit';
import type { LiveState } from '../../../shared/types.ts';
import { fmtAgo, fmtPower, shared } from '../styles.ts';

interface Segment {
  key: string;
  label: string;
  color: string;
  w: number;
}

/**
 * "Where does the power come from and where does it go": two proportional bars
 * (sources / destinations) with a labelled legend. Identity never relies on color alone.
 */
export class HsPowerFlow extends LitElement {
  static styles = [
    shared,
    css`
      .section + .section {
        margin-top: 18px;
      }
      .head {
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        margin-bottom: 8px;
      }
      .head .title {
        font-size: 13px;
        color: var(--text-2);
        font-weight: 500;
      }
      .head .total {
        font-size: 20px;
        font-weight: 650;
      }
      .bar {
        display: flex;
        gap: 2px;
        height: 34px;
        border-radius: 8px;
        overflow: hidden;
        background: var(--chip-bg);
      }
      .seg {
        min-width: 3px;
        transition: flex-grow 0.6s ease;
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        font-size: 12px;
        font-weight: 600;
        color: #fff;
        white-space: nowrap;
      }
      .seg.pv {
        color: #0b0b0b;
      }
      ul {
        list-style: none;
        margin: 10px 0 0;
        padding: 0;
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
        gap: 6px 16px;
      }
      li {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 14px;
      }
      li .v {
        margin-left: auto;
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
        font-weight: 500;
      }
      li.zero {
        color: var(--text-2);
      }
      .stale {
        opacity: 0.55;
      }
      .empty {
        color: var(--text-2);
        font-size: 14px;
        padding: 8px 0;
      }
    `,
  ];

  declare state: LiveState | null;
  static properties = { state: { attribute: false } };

  constructor() {
    super();
    this.state = null;
  }

  private segments(): { sources: Segment[]; sinks: Segment[] } | null {
    const s = this.state;
    const inv = s?.inverter;
    if (!s || !inv || inv.pvW === null || inv.gridW === null || inv.batteryW === null) return null;
    const pv = Math.max(0, inv.pvW);
    const imp = Math.max(0, inv.gridW);
    const dis = Math.max(0, inv.batteryW);
    const exp = Math.max(0, -inv.gridW);
    const chg = Math.max(0, -inv.batteryW);
    const consumption = Math.max(0, pv + inv.gridW + inv.batteryW);
    let rest = consumption;
    const car = Math.min(rest, Math.max(0, s.car.charging ? (s.car.powerW ?? 0) : 0));
    rest -= car;
    const plugSegs: Segment[] = [];
    for (const p of s.plugs) {
      if (!p.online || !p.powerW) continue;
      const w = Math.min(rest, p.powerW);
      rest -= w;
      plugSegs.push({ key: `plug-${p.id}`, label: p.name, color: 'var(--c-plug)', w });
    }
    return {
      sources: [
        { key: 'pv', label: 'Solar', color: 'var(--c-pv)', w: pv },
        { key: 'battery', label: 'Battery', color: 'var(--c-battery)', w: dis },
        { key: 'grid', label: 'Grid', color: 'var(--c-grid)', w: imp },
      ],
      sinks: [
        { key: 'home', label: 'House', color: 'var(--c-home)', w: rest },
        ...plugSegs,
        { key: 'car', label: 'Car', color: 'var(--c-car)', w: car },
        { key: 'battery', label: 'Battery', color: 'var(--c-battery)', w: chg },
        { key: 'grid', label: 'Grid export', color: 'var(--c-grid)', w: exp },
      ].filter((x) => x.key !== 'car' || s.car.configured),
    };
  }

  private renderSection(title: string, segs: Segment[]) {
    const total = segs.reduce((a, b) => a + b.w, 0);
    const visible = segs.filter((x) => x.w >= 1);
    return html`<div class="section">
      <div class="head">
        <span class="title">${title}</span>
        <span class="total num">${fmtPower(total)}</span>
      </div>
      <div class="bar" role="img" aria-label="${title}: ${visible.map((x) => `${x.label} ${fmtPower(x.w)}`).join(', ')}">
        ${visible.map(
          (x) =>
            html`<div class="seg ${x.key}" style="flex-grow:${x.w};background:${x.color}" title="${x.label}: ${fmtPower(x.w)}">
              ${total > 0 && x.w / total > 0.18 ? x.label : ''}
            </div>`,
        )}
      </div>
      <ul>
        ${segs.map(
          (x) =>
            html`<li class=${x.w < 1 ? 'zero' : ''}>
              <span class="dot" style="background:${x.color}"></span>${x.label}<span class="v">${fmtPower(x.w)}</span>
            </li>`,
        )}
      </ul>
    </div>`;
  }

  render() {
    const inv = this.state?.inverter;
    const segs = this.segments();
    return html`<div class="card">
      <h2>
        <span class="grow">Power flow</span>
        ${inv && !inv.online
          ? html`<span class="chip warn" title=${inv.lastError ?? ''}>Inverter offline · data ${fmtAgo(inv.lastUpdate)}</span>`
          : nothing}
      </h2>
      ${segs
        ? html`<div class=${inv?.online ? '' : 'stale'}>
            ${this.renderSection('Where it comes from', segs.sources)} ${this.renderSection('Where it goes', segs.sinks)}
          </div>`
        : html`<div class="empty">No data from the inverter yet.</div>`}
    </div>`;
  }
}
customElements.define('hs-power-flow', HsPowerFlow);
