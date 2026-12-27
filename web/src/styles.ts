import type { CarLink } from '../../shared/types.ts';
import { css } from 'lit';

/** Design tokens live in index.html (:root). This is the shared component styling. */
export const shared = css`
  :host {
    display: block;
    color: var(--text);
    font: inherit;
  }
  * {
    box-sizing: border-box;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px;
  }
  .card h2 {
    margin: 0 0 12px;
    font-size: 15px;
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .card h2 .grow {
    flex: 1;
  }
  .muted {
    color: var(--text-2);
  }
  .small {
    font-size: 13px;
  }
  .num {
    font-variant-numeric: tabular-nums;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .grow {
    flex: 1;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 500;
    background: var(--chip-bg);
    color: var(--text-2);
    white-space: nowrap;
  }
  .chip.good {
    color: var(--good-text);
    background: var(--good-bg);
  }
  .chip.warn {
    color: var(--warn-text);
    background: var(--warn-bg);
  }
  .chip.bad {
    color: var(--bad-text);
    background: var(--bad-bg);
  }
  button {
    font: inherit;
    font-size: 14px;
    border-radius: 10px;
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--text);
    padding: 8px 14px;
    cursor: pointer;
    min-height: 40px;
  }
  button:hover:not(:disabled) {
    background: var(--hover);
  }
  button.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  button.primary:hover:not(:disabled) {
    filter: brightness(1.08);
    background: var(--accent);
  }
  button.danger {
    color: var(--bad-text);
  }
  button.icon {
    padding: 6px 10px;
    min-height: 36px;
  }
  button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  input,
  select {
    font: inherit;
    font-size: 15px;
    color: var(--text);
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: 9px;
    padding: 8px 10px;
    min-height: 40px;
    width: 100%;
  }
  input:disabled,
  select:disabled {
    opacity: 0.7;
  }
  input[type='checkbox'] {
    width: auto;
    min-height: 0;
  }
  label.field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 13px;
    color: var(--text-2);
  }
  label.field .hint {
    font-size: 12px;
  }
  .error {
    color: var(--bad-text);
    font-size: 13px;
  }
  .switch {
    position: relative;
    display: inline-block;
    width: 46px;
    height: 28px;
    flex: none;
  }
  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
  }
  .switch span {
    position: absolute;
    inset: 0;
    border-radius: 999px;
    background: var(--border-strong);
    transition: background 0.15s;
    cursor: pointer;
  }
  .switch span::after {
    content: '';
    position: absolute;
    top: 3px;
    left: 3px;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: #fff;
    transition: transform 0.15s;
    box-shadow: 0 1px 2px rgb(0 0 0 / 0.3);
  }
  .switch input:checked + span {
    background: var(--accent);
  }
  .switch input:checked + span::after {
    transform: translateX(18px);
  }
  .switch input:focus-visible + span {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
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
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 3px;
    flex: none;
    display: inline-block;
  }
`;

// ------------------------------------------------------------------ formatting

export function fmtPower(w: number | null | undefined): string {
  if (w === null || w === undefined) return '–';
  const a = Math.abs(w);
  if (a >= 1000) return `${(w / 1000).toFixed(a >= 10_000 ? 1 : 2)} kW`;
  return `${Math.round(w)} W`;
}

export function fmtKwh(kwh: number | null | undefined, digits?: number): string {
  if (kwh === null || kwh === undefined) return '–';
  const d = digits ?? (Math.abs(kwh) >= 100 ? 0 : 1);
  return `${kwh.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })} kWh`;
}

export function fmtEur(eur: number | null | undefined): string {
  if (eur === null || eur === undefined) return '–';
  return eur.toLocaleString(undefined, { style: 'currency', currency: 'EUR' });
}

// Dates and times: one numeric style everywhere, in the browser's locale (e.g. 19/12/2026 16:05 in en-GB).
const DATE: Intl.DateTimeFormatOptions = { day: '2-digit', month: '2-digit', year: 'numeric' };
const CLOCK: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };

/** Date, optionally with the short weekday. */
export function fmtDate(ts: number, opts: { weekday?: boolean } = {}): string {
  return new Date(ts).toLocaleDateString(undefined, { ...DATE, ...(opts.weekday ? { weekday: 'short' } : {}) });
}

/** Time of day. */
export function fmtClock(ts: number, seconds = false): string {
  return new Date(ts).toLocaleTimeString(undefined, { ...CLOCK, ...(seconds ? { second: '2-digit' } : {}) });
}

/** Date and time. */
export const LINK_LABEL: Record<Exclude<CarLink, 'ok'>, string> = {
  'out-of-range': 'not in range',
  refused: 'refuses connection',
  failed: 'not reachable',
};

export function fmtDateTime(ts: number, seconds = false): string {
  return new Date(ts).toLocaleString(undefined, { ...DATE, ...CLOCK, ...(seconds ? { second: '2-digit' } : {}) });
}

/** Time only for today, otherwise date and time. */
export function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '–';
  return new Date(ts).toDateString() === new Date().toDateString() ? fmtClock(ts, true) : fmtDateTime(ts);
}

export function fmtAgo(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

// ------------------------------------------------------------------ auth helper

/**
 * Ensures the user is logged in before a write. Opens the login dialog if needed.
 * Resolves true when logged in, false when the user cancelled.
 */
export function ensureLogin(): Promise<boolean> {
  return new Promise((resolve) => {
    window.dispatchEvent(new CustomEvent('hs-login-request', { detail: { resolve } }));
  });
}

export function toast(message: string, kind: 'info' | 'error' = 'info'): void {
  window.dispatchEvent(new CustomEvent('hs-toast', { detail: { message, kind } }));
}
