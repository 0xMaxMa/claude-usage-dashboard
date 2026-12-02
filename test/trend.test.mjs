import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTrend, isWeeklyReset, paceAt, rangeStart } from '../trend.mjs';
import { weeklyWindowMs } from '../accounts.mjs';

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

const WEEK = 7 * 24 * H;

test('cumulative line: weekly % at the last sample of each bucket, dropping at a reset', () => {
  const rows = [
    { ts: at('2026-12-01T02:10:00Z'), seven_day_pct: 88, seven_day_resets_at: RESET_A },
    { ts: at('2026-12-01T02:50:00Z'), seven_day_pct: 90, seven_day_resets_at: RESET_A },
    { ts: at('2026-12-01T03:20:00Z'), seven_day_pct: 1, seven_day_resets_at: RESET_B },
    { ts: at('2026-12-01T03:40:00Z'), seven_day_pct: 4, seven_day_resets_at: RESET_B },
  ];
  const t = computeTrend(rows, '24h', now);
  const b2 = t.buckets.find((x) => x.start === '2026-12-01T02:00:00.000Z');
  const b3 = t.buckets.find((x) => x.start === '2026-12-01T03:00:00.000Z');
  assert.equal(b2.weekly_pct, 90);
  assert.equal(b2.weekly_ts, '2026-12-01T02:50:00.000Z');
  assert.equal(b3.weekly_pct, 4); // the line drops: end-of-bucket value is after the reset
  assert.equal(b3.reset, true);
  assert.equal(t.latest_pct, 4);
});

test('missing data: buckets without samples have no cumulative point (the line breaks, no fake values)', () => {
  const rows = [
    { ts: at('2026-11-30T08:30:00Z'), seven_day_pct: 10, seven_day_resets_at: RESET_A },
    { ts: at('2026-12-01T05:30:00Z'), seven_day_pct: 20, seven_day_resets_at: RESET_A },
  ];
  const t = computeTrend(rows, '24h', now);
  const withData = t.buckets.filter((b) => b.weekly_pct !== null).map((b) => b.start);
  assert.deepEqual(withData, ['2026-11-30T08:00:00.000Z', '2026-12-01T05:00:00.000Z']);
  assert.ok(t.buckets.filter((b) => b.samples === 0).every((b) => b.weekly_pct === null && b.weekly_ts === null));
  assert.equal(computeTrend([], '24h', now).latest_pct, null);
});

test('pace: 0% at window start, 100% at reset, null outside the window', () => {
  const w = { resets_at: '2026-12-08T00:00:00Z', window_ms: WEEK };
  assert.equal(paceAt(Date.parse('2026-12-01T00:00:00Z'), w), 0);
  assert.equal(paceAt(Date.parse('2026-12-04T12:00:00Z'), w), 50);
  assert.equal(paceAt(Date.parse('2026-12-08T00:00:00Z'), w), 100);
  assert.equal(paceAt(Date.parse('2026-11-30T23:00:00Z'), w), null);
  assert.equal(paceAt(Date.parse('2026-12-08T01:00:00Z'), w), null);
  assert.equal(paceAt(Date.now(), null), null);
  assert.equal(paceAt(Date.now(), { resets_at: w.resets_at, window_ms: null }), null);
});

test('pace line covers only the current window inside the visible range, per bucket and now', () => {
  // window started 2026-12-01T00:00Z: earlier buckets (previous window) get no pace
  const w = { resets_at: '2026-12-08T00:00:00Z', window_ms: WEEK };
  const t = computeTrend([], '24h', now, w);
  assert.equal(t.buckets.find((b) => b.start === '2026-11-30T22:00:00.000Z').pace_pct, null);
  assert.equal(t.buckets.find((b) => b.start === '2026-11-30T23:00:00.000Z').pace_pct, 0); // ends exactly at window start
  assert.equal(t.buckets.find((b) => b.start === '2026-12-01T00:00:00.000Z').pace_pct, Math.round((H / WEEK) * 10000) / 100);
  assert.equal(t.buckets[23].pace_pct, paceAt(now, w)); // current bucket: pace now, not at the bucket end
  assert.equal(t.pace_now_pct, paceAt(now, w));
  assert.equal(t.pace.window_start, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(t.pace.from, { ts: '2026-12-01T00:00:00.000Z', pct: 0 });
  assert.equal(t.pace.to.ts, '2026-12-01T07:00:00.000Z'); // end of the visible range
  // a window that ended before the range has no pace line
  assert.equal(computeTrend([], '24h', now, { resets_at: '2026-11-29T00:00:00Z', window_ms: WEEK }).pace, null);
});

test('GPT 7-day window: pace uses the length ChatGPT reports and the account\'s own reset time', () => {
  const resetSec = Math.floor(Date.parse('2026-12-02T00:00:00Z') / 1000);
  const raw = { rate_limit: { primary_window: { used_percent: 9, reset_at: resetSec, limit_window_seconds: 604800 }, secondary_window: null } };
  const windowMs = weeklyWindowMs('gpt', raw);
  assert.equal(windowMs, WEEK);
  assert.equal(weeklyWindowMs('claude', null), WEEK);
  assert.equal(weeklyWindowMs('gpt', {}), null); // unknown length → no pace line
  const w = { resets_at: new Date(resetSec * 1000).toISOString(), window_ms: windowMs };
  const t = computeTrend([], '7d', now, w);
  assert.equal(t.pace.window_start, '2026-11-25T00:00:00.000Z');
  assert.equal(t.pace.from.pct, 0);
  // 6 days 6.5 hours into a 7-day window
  assert.equal(t.pace_now_pct, Math.round(((6 * 24 + 6.5) * H / WEEK) * 10000) / 100);
  assert.ok(t.buckets.some((b) => b.pace_pct === null)); // 7d range starts before this window
});
