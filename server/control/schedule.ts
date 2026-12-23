import type { Schedule } from '../../shared/types.ts';

/** A schedule that has started and is being worked on. */
export interface ScheduleRun {
  scheduleId: string;
  startedAt: number;
  targetSoc: number;
  amps: number;
  /** Set once the car was seen plugged in during the run. */
  sawPluggedIn: boolean;
  /** Set once the SoC was seen below the target, i.e. reaching it is news. */
  sawBelowTarget?: boolean;
  /** Raising the car's charge limit to the target failed (e.g. key without permission) – don't retry. */
  limitFailed?: boolean;
}

/** A run ends at the latest this long after its start (e.g. car never plugged in). */
export const MAX_RUN_MS = 12 * 3600_000;

/** ISO weekday (1 = Monday … 7 = Sunday) of a local date. */
export function isoWeekday(d: Date): number {
  const wd = d.getDay();
  return wd === 0 ? 7 : wd;
}

/**
 * All schedule start times (local time) within (fromMs, toMs].
 * Used every control tick with the time of the previous tick, so starts are never missed or doubled.
 */
export function startsBetween(schedules: Schedule[], fromMs: number, toMs: number): { schedule: Schedule; at: number }[] {
  // Don't catch up on more than two days (e.g. after a long downtime).
  return occurrences(schedules, Math.max(fromMs, toMs - 2 * 86400_000), toMs);
}

function occurrences(schedules: Schedule[], fromMs: number, toMs: number): { schedule: Schedule; at: number }[] {
  const out: { schedule: Schedule; at: number }[] = [];
  if (toMs <= fromMs) return out;
  const from = fromMs;
  for (const s of schedules) {
    if (!s.enabled) continue;
    const [h, m] = s.time.split(':').map(Number);
    const day = new Date(from);
    day.setHours(0, 0, 0, 0);
    while (day.getTime() <= toMs) {
      const at = new Date(day);
      at.setHours(h, m, 0, 0);
      const t = at.getTime();
      if (t > fromMs && t <= toMs && s.days.includes(isoWeekday(at))) out.push({ schedule: s, at: t });
      day.setDate(day.getDate() + 1);
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Next start of any enabled schedule after `nowMs` (for display). */
export function nextStart(schedules: Schedule[], nowMs: number): { schedule: Schedule; at: number } | null {
  const found = occurrences(schedules, nowMs, nowMs + 8 * 86400_000);
  return found[0] ?? null;
}

export type RunEnd = 'target-reached' | 'unplugged' | 'timeout' | 'schedule-removed' | null;

/** Whether an active run is finished, given the latest (fresh) car data. */
export function runEnded(
  run: ScheduleRun,
  nowMs: number,
  schedules: Schedule[],
  car: { soc: number | null; pluggedIn: boolean | null; fresh: boolean },
): RunEnd {
  const sched = schedules.find((s) => s.id === run.scheduleId);
  if (!sched || !sched.enabled) return 'schedule-removed';
  if (nowMs - run.startedAt > MAX_RUN_MS) return 'timeout';
  if (car.fresh && car.soc !== null && car.soc >= run.targetSoc) return 'target-reached';
  if (car.fresh && car.pluggedIn === false && run.sawPluggedIn) return 'unplugged';
  return null;
}
