import { describe, expect, it } from 'vitest';
import type { LogEntry } from '../shared/types.ts';
import { groupRepeats } from '../web/src/log-groups.ts';

const e = (ts: number, message: string, p: Partial<LogEntry> = {}): LogEntry => ({ id: ts, ts, level: 'warn', source: 'car', message, ...p });

describe('groupRepeats', () => {
  it('merges consecutive repeats, keeping the newest entry and the first time', () => {
    const g = groupRepeats([e(5, 'b'), e(4, 'a'), e(3, 'a'), e(2, 'a'), e(1, 'b')]);
    expect(g.map((x) => [x.latest.ts, x.latest.message, x.count, x.firstTs])).toEqual([
      [5, 'b', 1, 5],
      [4, 'a', 3, 2],
      [1, 'b', 1, 1],
    ]);
  });

  it('keeps entries apart that differ in level, source or data', () => {
    const entries = [e(5, 'a'), e(4, 'a', { level: 'info' }), e(3, 'a', { source: 'plugs' }), e(2, 'a', { data: { x: 1 } }), e(1, 'a', { data: { x: 2 } })];
    expect(groupRepeats(entries)).toHaveLength(5);
    expect(groupRepeats([e(2, 'a', { data: { x: 1 } }), e(1, 'a', { data: { x: 1 } })])).toHaveLength(1);
  });
});
