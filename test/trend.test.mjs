import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTrend, isWeeklyReset, rangeStart } from '../trend.mjs';

const H = 3600 * 1000;
const now = Date.parse('2026-12-01T06:30:00Z');
const at = (iso) => new Date(iso);
const RESET_A = '2026-12-02T16:59:59.807032+00:00';
const RESET_A_JITTER = '2026-12-02T17:00:00.253873+00:00';
const RESET_B = '2026-12-09T17:00:00+00:00';

test('24h range has 24 hourly buckets ending with the current hour', () => {
  const t = computeTrend([], '24h', now);
  assert.equal(t.buckets.length, 24);
  assert.equal(t.buckets[23].start, '2026-12-01T06:00:00.000Z');
  assert.equal(rangeStart('24h', now), Date.parse('2026-11-30T07:00:00Z'));
});

test('per-hour delta is the growth of weekly %, using the row before the range as baseline', () => {
  const rows = [
    { ts: at('2026-11-30T06:55:00Z'), seven_day_pct: 30, seven_day_resets_at: RESET_A }, // before range
    { ts: at('2026-11-30T07:05:00Z'), seven_day_pct: 32, seven_day_resets_at: RESET_A_JITTER },
    { ts: at('2026-11-30T07:50:00Z'), seven_day_pct: 35, seven_day_resets_at: RESET_A },
    { ts: at('2026-12-01T06:10:00Z'), seven_day_pct: 40, seven_day_resets_at: RESET_A },
  ];
  const t = computeTrend(rows, '24h', now);
  assert.equal(t.buckets[0].delta, 5); // 30 → 32 → 35
  assert.equal(t.buckets[0].samples, 2);
  assert.equal(t.buckets[0].weekly_pct, 35);
  assert.equal(t.buckets[0].reset, false); // resets_at jitter is not a reset
  assert.equal(t.buckets[23].delta, 5); // 35 → 40 across empty hours lands in the hour it was observed
  assert.equal(t.total_delta, 10);
});

test('a weekly reset counts usage since the reset, never a negative bar', () => {
  const rows = [
    { ts: at('2026-12-01T03:00:00Z'), seven_day_pct: 90, seven_day_resets_at: RESET_A },
    { ts: at('2026-12-01T04:00:00Z'), seven_day_pct: 3, seven_day_resets_at: RESET_B },
    { ts: at('2026-12-01T04:30:00Z'), seven_day_pct: 5, seven_day_resets_at: RESET_B },
  ];
  const t = computeTrend(rows, '24h', now);
  const b = t.buckets.find((x) => x.start === '2026-12-01T04:00:00.000Z');
  assert.equal(b.delta, 5);
  assert.equal(b.reset, true);
  assert.ok(t.buckets.every((x) => x.delta >= 0));
});

test('without resets_at, a drop is treated as a reset; null rows are skipped', () => {
  assert.equal(isWeeklyReset({ seven_day_pct: 50 }, { seven_day_pct: 2 }), true);
  assert.equal(isWeeklyReset({ seven_day_pct: 2 }, { seven_day_pct: 4 }), false);
  const rows = [
    { ts: at('2026-12-01T05:00:00Z'), seven_day_pct: 10, seven_day_resets_at: null },
    { ts: at('2026-12-01T05:10:00Z'), seven_day_pct: null, seven_day_resets_at: null },
    { ts: at('2026-12-01T05:20:00Z'), seven_day_pct: 12, seven_day_resets_at: null },
  ];
  const t = computeTrend(rows, '24h', now);
  assert.equal(t.buckets[22].delta, 2);
  assert.equal(t.buckets[22].samples, 2);
});

test('7d range uses 28 six-hour buckets', () => {
  const t = computeTrend([], '7d', now);
  assert.equal(t.buckets.length, 28);
  assert.equal(t.bucket_minutes, 360);
  assert.equal(t.buckets[27].start, '2026-12-01T06:00:00.000Z');
});
