import type { LogEntry } from '../../shared/types.ts';

export interface LogGroup {
  /** The newest of the repeated entries. */
  latest: LogEntry;
  count: number;
  firstTs: number;
}

/**
 * Merges consecutive entries (newest first) with the same content. Done in the viewer and not when storing, so that
 * every occurrence keeps its time and entries hidden by a filter do not split a run.
 */
export function groupRepeats(entries: LogEntry[]): LogGroup[] {
  const groups: LogGroup[] = [];
  for (const e of entries) {
    const g = groups.at(-1);
    if (g && sameContent(g.latest, e)) {
      g.count++;
      g.firstTs = e.ts;
    } else groups.push({ latest: e, count: 1, firstTs: e.ts });
  }
  return groups;
}

function sameContent(a: LogEntry, b: LogEntry): boolean {
  return a.message === b.message && a.level === b.level && a.source === b.source && JSON.stringify(a.data) === JSON.stringify(b.data);
}
