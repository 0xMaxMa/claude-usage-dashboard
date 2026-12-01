// "How much did I use in each period": per-bucket increase of the weekly utilization %.
// The weekly % only grows inside one weekly window, so the difference between consecutive
// snapshots is the usage in between. A weekly reset is counted as usage-since-reset, never negative.

const HOUR = 3600 * 1000;
export const RANGES = {
  '24h': { bucketMs: HOUR, buckets: 24 },
  '7d': { bucketMs: 6 * HOUR, buckets: 28 },
};

function toMs(v) {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

// True when `cur` belongs to a new weekly window compared with `prev`.
export function isWeeklyReset(prev, cur) {
  const a = toMs(prev.seven_day_resets_at);
  const b = toMs(cur.seven_day_resets_at);
  // resets_at jitters by up to a second between polls; a new window moves it by days.
  if (a !== null && b !== null) return b - a > HOUR;
  return cur.seven_day_pct < prev.seven_day_pct;
}

export function rangeStart(range, now = Date.now()) {
  const { bucketMs, buckets } = RANGES[range];
  return Math.floor(now / bucketMs) * bucketMs - (buckets - 1) * bucketMs;
}

// Even-usage pace of one weekly window: 0% at its start (reset time minus window length),
// 100% at the reset. Null outside that window.
export function paceAt(t, window) {
  if (!window) return null;
  const end = toMs(window.resets_at);
  const len = window.window_ms;
  if (end === null || !(len > 0)) return null;
  const start = end - len;
  if (t < start || t > end) return null;
  return Math.round(((t - start) / len) * 10000) / 100;
}

// The pace line across the visible range [from, to], clipped to the current window.
function paceLine(window, from, to) {
  const end = toMs(window?.resets_at);
  if (end === null || !(window.window_ms > 0)) return null;
  const a = Math.max(from, end - window.window_ms);
  const b = Math.min(to, end);
  if (a >= b) return null;
  return {
    window_start: new Date(end - window.window_ms).toISOString(),
    resets_at: new Date(end).toISOString(),
    from: { ts: new Date(a).toISOString(), pct: paceAt(a, window) },
    to: { ts: new Date(b).toISOString(), pct: paceAt(b, window) },
  };
}

// rows: [{ ts, seven_day_pct, seven_day_resets_at }] sorted by ts; may include one row before the range.
// window: the account's current weekly window { resets_at, window_ms } for the pace line, or null.
// Each bucket carries
//   delta      usage inside the bucket (bars)
//   weekly_pct cumulative weekly % at the bucket's last sample, at weekly_ts (line); null = no data
//   pace_pct   even pace at the end of the bucket (or now, for the current one); null = other window
export function computeTrend(rows, range, now = Date.now(), window = null) {
  const { bucketMs, buckets: count } = RANGES[range];
  const start = rangeStart(range, now);
  const buckets = Array.from({ length: count }, (_, i) => ({
    start: new Date(start + i * bucketMs).toISOString(),
    end: new Date(start + (i + 1) * bucketMs).toISOString(),
    delta: 0,
    weekly_pct: null,
    weekly_ts: null,
    pace_pct: paceAt(Math.min(start + (i + 1) * bucketMs, now), window),
    samples: 0,
    reset: false,
  }));

  let prev = null;
  for (const row of rows) {
    if (row.seven_day_pct === null || row.seven_day_pct === undefined) continue;
    const t = toMs(row.ts);
    const idx = Math.floor((t - start) / bucketMs);
    const bucket = idx >= 0 && idx < count ? buckets[idx] : null;
    if (bucket) {
      bucket.samples += 1;
      bucket.weekly_pct = row.seven_day_pct;
      bucket.weekly_ts = new Date(t).toISOString();
      if (prev) {
        const reset = isWeeklyReset(prev, row);
        bucket.delta += reset ? row.seven_day_pct : Math.max(0, row.seven_day_pct - prev.seven_day_pct);
        if (reset) bucket.reset = true;
      }
    }
    prev = row;
  }

  for (const b of buckets) b.delta = Math.round(b.delta * 100) / 100;
  const total = Math.round(buckets.reduce((s, b) => s + b.delta, 0) * 100) / 100;
  const last = [...buckets].reverse().find((b) => b.samples > 0);
  return {
    range,
    bucket_minutes: bucketMs / 60000,
    total_delta: total,
    // the latest weekly % against where even usage would be right now
    latest_pct: last ? last.weekly_pct : null,
    pace_now_pct: paceAt(now, window),
    pace: paceLine(window, start, start + count * bucketMs),
    buckets,
  };
}
