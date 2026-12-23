import { css, html, LitElement, nothing, unsafeCSS, type PropertyValues } from 'lit';
import uPlot from 'uplot';
import uplotCss from 'uplot/dist/uPlot.min.css?inline';
import { fmtClock, fmtDate, fmtDateTime, shared } from '../styles.ts';
import { THEME_EVENT } from '../theme.ts';

export interface ChartSeries {
  label: string;
  /** CSS variable name, e.g. --c-pv */
  colorVar: string;
  values: (number | null)[];
  fill?: boolean;
  /** Dashed line, e.g. for a projection. */
  dashed?: boolean;
}

/** Time series line chart (uPlot) with crosshair readout, theme-aware colors and responsive width. */
/** Axis label for a tick (seconds) given the tick spacing (seconds), in the browser's locale. */
function timeTick(t: number, incr: number): string {
  const d = new Date(t * 1000);
  if (incr >= 365 * 86400) return d.toLocaleDateString(undefined, { year: 'numeric' });
  if (incr >= 28 * 86400) return d.toLocaleDateString(undefined, { month: '2-digit', year: 'numeric' });
  if (incr >= 86400 || (d.getHours() === 0 && d.getMinutes() === 0)) return d.toLocaleDateString(undefined, { day: '2-digit', month: '2-digit' });
  return fmtClock(d.getTime());
}

export class HsTimeChart extends LitElement {
  static styles = [
    shared,
    unsafeCSS(uplotCss),
    css`
      .wrap {
        position: relative;
        width: 100%;
      }
      .tip {
        position: absolute;
        pointer-events: none;
        background: var(--surface);
        border: 1px solid var(--border-strong);
        border-radius: 8px;
        padding: 6px 8px;
        font-size: 12px;
        box-shadow: 0 4px 14px rgb(0 0 0 / 0.15);
        white-space: nowrap;
        z-index: 2;
      }
      .tip .t {
        color: var(--text-2);
        margin-bottom: 2px;
      }
      .tip .r {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .tip .r b {
        margin-left: auto;
        padding-left: 12px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
      .legend {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 16px;
        font-size: 13px;
        color: var(--text-2);
        margin-bottom: 6px;
      }
      .legend span {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .legend i {
        width: 14px;
        height: 3px;
        border-radius: 2px;
        display: inline-block;
      }
      .u-legend {
        display: none;
      }
      .legend .reset {
        margin-left: auto;
        min-height: 30px;
        padding: 2px 10px;
        font-size: 13px;
      }
    `,
  ];

  declare x: number[];
  declare series: ChartSeries[];
  declare unit: string;
  declare decimals: number;
  declare height: number;
  declare dateOnly: boolean;
  declare yMin: number | null;
  declare yMax: number | null;
  declare zoomed: boolean;
  static properties = {
    zoomed: { state: true },
    x: { attribute: false },
    series: { attribute: false },
    unit: {},
    decimals: { type: Number },
    height: { type: Number },
    dateOnly: { type: Boolean },
    yMin: { attribute: false },
    yMax: { attribute: false },
  };

  private plot: uPlot | null = null;
  private ro: ResizeObserver | null = null;

  constructor() {
    super();
    this.x = [];
    this.series = [];
    this.unit = '';
    this.decimals = 1;
    this.height = 240;
    this.dateOnly = false;
    this.yMin = null;
    this.yMax = null;
    this.zoomed = false;
  }

  connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener(THEME_EVENT, this.rebuild);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener(THEME_EVENT, this.rebuild);
    this.ro?.disconnect();
    this.plot?.destroy();
    this.plot = null;
  }

  protected updated(changed: PropertyValues): void {
    if (changed.has('x') || changed.has('series')) this.rebuild();
  }

  private rebuild = () => {
    this.plot?.destroy();
    this.plot = null;
    const el = this.renderRoot.querySelector('.plot') as HTMLElement | null;
    if (!el || !this.x.length) return;
    const cs = getComputedStyle(this);
    const v = (name: string) => cs.getPropertyValue(name).trim() || '#888';
    const axis = {
      stroke: v('--text-2'),
      grid: { stroke: v('--grid'), width: 1 },
      ticks: { stroke: v('--axis'), width: 1, size: 4 },
      font: '12px system-ui, sans-serif',
    };
    const unit = this.unit;
    const opts: uPlot.Options = {
      width: Math.max(200, el.clientWidth),
      height: this.height,
      legend: { show: false },
      cursor: { points: { size: 8 }, drag: { x: true, y: false, setScale: true } },
      scales: {
        x: { time: true },
        y: this.yMin !== null || this.yMax !== null ? { range: [this.yMin ?? 0, this.yMax ?? 100] } : { range: (_u, _min, max) => [0, Math.max(1, max * 1.08)] },
      },
      axes: [
        // uPlot's own time labels are always 12-hour; format with the browser locale instead
        { ...axis, values: (_u, ticks, _i, _space, incr) => ticks.map((t) => timeTick(t, incr)) },
        { ...axis, size: 48, values: (_u, ticks) => ticks.map((t) => `${t}${unit === '%' ? '%' : ''}`) },
      ],
      series: [
        {},
        ...this.series.map((s) => ({
          label: s.label,
          stroke: v(s.colorVar),
          width: 2,
          dash: s.dashed ? [6, 5] : undefined,
          // canvas does not understand color-mix(): append an alpha byte to the hex color
          fill: s.fill && /^#[0-9a-f]{6}$/i.test(v(s.colorVar)) ? `${v(s.colorVar)}2e` : undefined,
          points: { show: false },
          spanGaps: false,
        })),
      ],
      hooks: {
        setCursor: [(u) => this.showTip(u)],
        setScale: [(u, key) => key === 'x' && (this.zoomed = this.isZoomed(u))],
      },
    };
    const data: uPlot.AlignedData = [this.x.map((t) => t / 1000), ...this.series.map((s) => s.values)];
    this.plot = new uPlot(opts, data, el);
    this.zoomed = false;
    this.attachTouch(this.plot);
    this.ro?.disconnect();
    this.ro = new ResizeObserver(() => this.plot?.setSize({ width: Math.max(200, el.clientWidth), height: this.height }));
    this.ro.observe(el);
  };

  /** Full x range of the data (seconds). */
  private fullRange(): [number, number] {
    return [this.x[0] / 1000, this.x[this.x.length - 1] / 1000];
  }

  private isZoomed(u: uPlot): boolean {
    const [lo, hi] = this.fullRange();
    const { min, max } = u.scales.x;
    return min !== undefined && max !== undefined && (min > lo + 1 || max < hi - 1);
  }

  private resetZoom = () => {
    const [min, max] = this.fullRange();
    this.plot?.setScale('x', { min, max });
  };

  /**
   * Touch gestures (uPlot itself only zooms with a mouse): pinch to zoom, swipe sideways to move a
   * zoomed chart, double-tap to reset. Vertical swipes keep scrolling the page.
   */
  private attachTouch(u: uPlot) {
    const over = u.over;
    over.style.touchAction = 'pan-y';
    const [lo, hi] = this.fullRange();
    const step = this.x.length > 1 ? (this.x[1] - this.x[0]) / 1000 : 60;
    const minRange = Math.min(hi - lo, Math.max(step * 3, 1800));
    let g: { pinch: boolean; dist: number; x: number; min: number; max: number; moved: boolean } | null = null;
    let lastTap = 0;
    const px = (t: Touch) => t.clientX - over.getBoundingClientRect().left;
    const begin = (e: TouchEvent) => {
      const min = u.scales.x.min ?? lo;
      const max = u.scales.x.max ?? hi;
      if (e.touches.length >= 2) {
        const a = px(e.touches[0]);
        const b = px(e.touches[1]);
        g = { pinch: true, dist: Math.max(10, Math.abs(a - b)), x: (a + b) / 2, min, max, moved: false };
      } else if (e.touches.length === 1) {
        g = { pinch: false, dist: 0, x: px(e.touches[0]), min, max, moved: false };
      }
    };
    const show = (min: number, range: number) => {
      range = Math.min(Math.max(range, minRange), hi - lo);
      min = Math.min(Math.max(min, lo), hi - range);
      u.setScale('x', { min, max: min + range });
    };
    over.addEventListener('touchstart', begin, { passive: true });
    over.addEventListener(
      'touchmove',
      (e) => {
        if (!g) return;
        const w = over.clientWidth || 1;
        const range = g.max - g.min;
        if (g.pinch && e.touches.length >= 2) {
          const a = px(e.touches[0]);
          const b = px(e.touches[1]);
          const next = range * (g.dist / Math.max(10, Math.abs(a - b)));
          // keep the point that was under the fingers' midpoint under it
          const anchor = g.min + (g.x / w) * range;
          const clamped = Math.min(Math.max(next, minRange), hi - lo);
          show(anchor - (((a + b) / 2) / w) * clamped, clamped);
          g.moved = true;
        } else if (!g.pinch && e.touches.length === 1) {
          const dx = px(e.touches[0]) - g.x;
          if (Math.abs(dx) > 8) g.moved = true;
          if (this.isZoomed(u)) show(g.min - (dx / w) * range, range);
        }
      },
      { passive: true },
    );
    over.addEventListener('touchend', (e) => {
      if (g && !g.pinch && !g.moved && e.touches.length === 0) {
        const now = Date.now();
        if (now - lastTap < 350) {
          this.resetZoom();
          lastTap = 0;
        } else {
          lastTap = now;
        }
      }
      // a finger left a pinch: continue as a swipe with the remaining one
      if (e.touches.length > 0) begin(e);
      else g = null;
    });
  }

  private showTip(u: uPlot) {
    const tip = this.renderRoot.querySelector('.tip') as HTMLElement;
    const idx = u.cursor.idx;
    if (idx === null || idx === undefined || u.cursor.left === undefined || u.cursor.left < 0) {
      tip.style.display = 'none';
      return;
    }
    const t = new Date(this.x[idx]);
    const time = this.dateOnly
      ? fmtDate(t.getTime(), { weekday: true })
      : fmtDateTime(t.getTime());
    const cs = getComputedStyle(this);
    tip.innerHTML = '';
    const head = document.createElement('div');
    head.className = 't';
    head.textContent = time;
    tip.append(head);
    for (const s of this.series) {
      const r = document.createElement('div');
      r.className = 'r';
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = cs.getPropertyValue(s.colorVar);
      const val = s.values[idx];
      const b = document.createElement('b');
      b.textContent = val === null || val === undefined ? '–' : `${val.toFixed(this.decimals)} ${this.unit}`;
      r.append(dot, document.createTextNode(s.label), b);
      tip.append(r);
    }
    tip.style.display = 'block';
    const plotLeft = u.over.offsetLeft;
    const x = plotLeft + u.cursor.left;
    const w = tip.offsetWidth;
    const max = (this.renderRoot.querySelector('.wrap') as HTMLElement).clientWidth;
    tip.style.left = `${Math.min(Math.max(0, x + 12 + w > max ? x - w - 12 : x + 12), max - w)}px`;
    tip.style.top = `${u.over.offsetTop + 8}px`;
  }

  render() {
    return html`<div class="legend">
        ${this.series.length > 1
          ? this.series.map((s) => html`<span><i style="background:${s.dashed ? `repeating-linear-gradient(90deg, var(${s.colorVar}) 0 4px, transparent 4px 6px)` : `var(${s.colorVar})`}"></i>${s.label}</span>`)
          : nothing}
        ${this.zoomed ? html`<button class="icon reset" @click=${this.resetZoom}>Reset zoom</button>` : nothing}
      </div>
      <div class="wrap">
        <div class="plot"></div>
        <div class="tip" style="display:none"></div>
      </div>`;
  }
}
customElements.define('hs-time-chart', HsTimeChart);
