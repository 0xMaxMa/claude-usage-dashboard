import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadDashboard } from './fake-dom.mjs';
import { normalizeGptUsage } from '../providers/gpt.mjs';
import { usageWindows } from '../accounts.mjs';

const soon = (h) => new Date(Date.now() + h * 3600e3).toISOString();

// Claude account with both windows, then a ChatGPT Pro account that only has a 7-day window.
const usage = {
  claude: {
    ok: true,
    account_id: 'gamma', account_name: 'Gamma', provider: 'claude',
    windows: { session: '5-hour', weekly: 'Weekly' },
    data: {
      five_hour_pct: 61.5, five_hour_resets_at: soon(2),
      seven_day_pct: 37.4, seven_day_resets_at: soon(50),
      seven_day_sonnet_pct: 12.6, raw: {},
    },
  },
  gpt: {
    ok: true,
    account_id: 'chatgpt', account_name: 'ChatGPT', provider: 'gpt',
    windows: { session: null, weekly: 'Weekly' },
    data: {
      five_hour_pct: null, five_hour_resets_at: null,
      seven_day_pct: 9, seven_day_resets_at: soon(23),
      seven_day_sonnet_pct: null, raw: {},
    },
  },
};

function routes() {
  return {
    '/api/accounts': () => [
      { id: 'gamma', name: 'Gamma', provider: 'claude' },
      { id: 'chatgpt', name: 'ChatGPT', provider: 'gpt' },
    ],
    '/api/usage': (u) => (u.searchParams.get('account') === 'chatgpt' ? usage.gpt : usage.claude),
    '/api/accounts-summary': () => [],
    '/api/trend': () => ({ ok: false, data: null }),
    '/api/health': () => ({ ok: true }),
    '/api/status': () => ({ claude: null, openai: null }),
  };
}

test('switching account never leaves the previous account\'s numbers on screen (regression: Gamma 37% shown for ChatGPT)', async () => {
  const dash = await loadDashboard(routes());
  await dash.context.selectAccount('gamma');
  await dash.settle();
  assert.match(dash.text('weekly-status-text'), /37\.4%/);
  assert.match(dash.text('session-status-text'), /61\.5%/);

  await dash.context.selectAccount('chatgpt');
  await dash.settle();
  const screen = dash.allText();
  for (const stale of ['61.5', '37.4', '12.6']) {
    assert.ok(!screen.includes(stale), `Gamma's ${stale}% still shown after switching:\n${screen.split('\n').filter((l) => l.includes(stale)).join('\n')}`);
  }
  assert.match(dash.text('weekly-status-text'), /9\.0%/);
});

test('window labels are human words from the account, never raw hours', async () => {
  const dash = await loadDashboard(routes());
  await dash.context.selectAccount('chatgpt');
  await dash.settle();
  assert.equal(dash.text('weekly-title'), 'Weekly · All Models');
  assert.equal(dash.text('weekly-reset-label'), 'Weekly Reset');
  assert.match(dash.text('weekly-status-text'), /^Weekly at/);

  await dash.context.selectAccount('gamma');
  await dash.settle();
  assert.equal(dash.text('session-title'), 'Current Session (5-hour window)');
  assert.equal(dash.text('session-reset-label'), '5-hour Reset');
  assert.doesNotMatch(dash.allText(), /\b(168h|7d window|\d+h window)\b/);
});

// The live ChatGPT Pro response (2026-12-01): one 7-day primary window, no secondary.
test('a ChatGPT 7-day window fills the Weekly panel, not the session panel (regression: "Current Session (168h window)")', async () => {
  const raw = {
    plan_type: 'pro',
    rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { reset_at: Math.floor(Date.now() / 1000) + 82560, used_percent: 9, reset_after_seconds: 82560, limit_window_seconds: 604800 },
      secondary_window: null,
    },
  };
  // the same path the server takes: normalize → snapshot columns → /api/usage
  const u = normalizeGptUsage(raw);
  const payload = {
    ok: true, account_id: 'delta', account_name: 'Delta', provider: 'gpt', windows: usageWindows('gpt', raw),
    data: {
      five_hour_pct: u.session_pct, five_hour_resets_at: u.session_resets_at,
      seven_day_pct: u.weekly_pct, seven_day_resets_at: u.weekly_resets_at, seven_day_sonnet_pct: null, raw,
    },
  };
  const summary = [
    { id: 'gamma', name: 'Gamma', provider: 'claude', session_pct: null, weekly_pct: 37, weekly_resets_at: soon(50), windows: usageWindows('claude') },
    { id: 'delta', name: 'Delta', provider: 'gpt', session_pct: u.session_pct, session_resets_at: u.session_resets_at,
      weekly_pct: u.weekly_pct, weekly_resets_at: u.weekly_resets_at, windows: payload.windows },
  ];
  const dash = await loadDashboard({ ...routes(), '/api/usage': () => payload, '/api/accounts-summary': () => summary });
  await dash.context.selectAccount('delta');
  await dash.settle();

  assert.equal(dash.elements.get('session-card').style.display, 'none');
  assert.equal(dash.elements.get('session-reset-row').style.display, 'none');
  assert.equal(dash.text('weekly-pct-text'), '9.0% utilized');
  assert.equal(dash.text('weekly-badge'), '9.0% used');
  assert.notEqual(dash.text('weekly-reset-abs'), '—');
  assert.match(dash.text('weekly-status-text'), /Weekly at .*9\.0%/);
  assert.match(dash.text('account-overview-bar'), /GPT · WEEKLY/);
  assert.doesNotMatch(dash.text('account-overview-bar'), /SESSION/);
});

// One threshold for every usage colour (status line, weekly pill, tooltip total, donut).
test('usageLevel: under 60% green, 60–79.9% yellow, 80% and above red', async () => {
  const { context } = await loadDashboard(routes());
  const cases = [[0, 'green'], [59.9, 'green'], [60, 'yellow'], [79.9, 'yellow'], [80, 'red'], [100, 'red']];
  for (const [pct, level] of cases) assert.equal(context.usageLevel(pct), level, `${pct}%`);
});

test('weekly pill and status line use the same colour for the same percentage (regression: pill always yellow)', async () => {
  for (const [pct, level] of [[37.4, 'green'], [65, 'yellow'], [91, 'red']]) {
    const claude = { ...usage.claude, data: { ...usage.claude.data, seven_day_pct: pct } };
    const dash = await loadDashboard({ ...routes(), '/api/usage': () => claude });
    await dash.context.selectAccount('gamma');
    await dash.settle();
    assert.match(dash.elements.get('weekly-badge').className, new RegExp(`\\bpill-${level}\\b`), `${pct}%`);
    assert.match(dash.text('weekly-status-text'), new RegExp(`class="text-${level} `), `${pct}%`);
  }
});

test('chart bars use the neutral series colour, not a warning colour', async () => {
  const { context, elements } = await loadDashboard(routes());
  const at = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  context.renderTrend({
    total_delta: 3, latest_pct: 0, pace_now_pct: null, pace: null,
    buckets: [
      { start: at(3), end: at(2), samples: 2, delta: 3, weekly_pct: 70, reset: false },
      { start: at(2), end: at(1), samples: 2, delta: 0, weekly_pct: 70, reset: false },
      { start: at(1), end: at(0), samples: 2, delta: 0, weekly_pct: 0, reset: true },
    ],
  });
  const bars = elements.get('history-bars').innerHTML;
  assert.match(bars, /class="bar-series /);
  assert.match(bars, /class="bar-pink /);
  assert.match(bars, /class="bg-surface-container-highest /);
  assert.doesNotMatch(bars, /bar-(yellow|green|red)/);
});

// 6 hourly buckets ending now: data, data, gap, reset, data, data; current window started 2h ago.
function sampleTrend() {
  const hour = 3600e3;
  const t0 = Math.floor(Date.now() / hour) * hour - 5 * hour;
  const iso = (ms) => new Date(ms).toISOString();
  const b = (i, samples, delta, weekly_pct, reset, pace_pct) => ({
    start: iso(t0 + i * hour), end: iso(t0 + (i + 1) * hour), samples, delta, reset, pace_pct,
    weekly_pct: samples ? weekly_pct : null, weekly_ts: samples ? iso(t0 + i * hour + 50 * 60e3) : null,
  });
  return {
    range: '24h', bucket_minutes: 60, total_delta: 9, latest_pct: 7, pace_now_pct: 1.5,
    pace: { window_start: iso(t0 + 3 * hour), resets_at: iso(t0 + 3 * hour + 168 * hour),
      from: { ts: iso(t0 + 3 * hour), pct: 0 }, to: { ts: iso(t0 + 6 * hour), pct: 1.79 } },
    buckets: [b(0, 3, 1, 90, false, null), b(1, 3, 2, 92, false, null), b(2, 0, 0, null, false, null),
      b(3, 3, 3, 3, true, 0.6), b(4, 3, 2, 5, false, 1.19), b(5, 2, 2, 7, false, 1.5)],
  };
}

test('trend legend names the bars as increase per period, plus weekly total, pace and reset', async () => {
  const dash = await loadDashboard(routes());
  await dash.context.selectAccount('gamma');
  await dash.settle();
  dash.context.renderTrend(sampleTrend());
  assert.equal(dash.text('trend-legend-used'), 'Used per hour (% of weekly limit)');
  assert.equal(dash.text('trend-legend-cum'), 'Weekly total');
  assert.equal(dash.text('trend-legend-pace'), 'Even pace');
  assert.equal(dash.text('trend-legend-reset'), 'weekly reset');
  assert.doesNotMatch(dash.allText(), /% of weekly limit used/);

  dash.context.setTrendRange('7d');
  dash.context.renderTrend(sampleTrend());
  assert.equal(dash.text('trend-legend-used'), 'Used per 6h (% of weekly limit)');
  assert.equal(dash.text('trend-title'), 'Usage per 6 hours (7d)');
});

test('trend lines: weekly total breaks at a data gap and drops at the reset; pace is one dashed line', async () => {
  const { context, elements } = await loadDashboard(routes());
  context.renderTrend(sampleTrend());
  const svg = elements.get('trend-lines').innerHTML;
  const cum = [...svg.matchAll(/<polyline class="trend-cum" points="([^"]+)"/g)].map((m) => m[1].split(' ').map((p) => p.split(',').map(Number)));
  assert.equal(cum.length, 2, 'the empty bucket splits the line in two');
  assert.deepEqual(cum[0].map(([, y]) => 100 - y), [90, 92]);
  assert.deepEqual(cum[1].map(([, y]) => 100 - y), [3, 5, 7]); // dropped after the reset
  assert.ok(cum[1][0][0] > 3 && cum[1][0][0] < 4, 'point sits at its sample time inside the bucket');
  const pace = [...svg.matchAll(/<polyline class="trend-pace" points="([^"]+)"/g)];
  assert.equal(pace.length, 1);
  assert.deepEqual(pace[0][1].split(' ').map((p) => p.split(',').map(Number)), [[3, 100], [6, 98.21]]);
  assert.match(elements.get('trend-axis-right').innerHTML, /100%/);
  assert.match(elements.get('trend-total').innerHTML, /\+9\.0% in 24h · ahead of pace \(7% vs 2%\)/);
  assert.doesNotMatch(svg + elements.get('history-bars').innerHTML, /bar-(yellow|green|red)|#facc15|#49e095|#ef4444/);
});

test('trend tooltip: increase in the period, weekly total at its end, and pace at that time', async () => {
  const { context } = await loadDashboard(routes());
  const t = sampleTrend();
  const html = context.trendTooltipHtml(t.buckets[4], false);
  assert.match(html, /Used in period<\/span><span class="tt-val series">\+2\.0%/);
  assert.match(html, /Weekly total at end<\/span><span class="tt-val cum">5\.0%/);
  assert.match(html, /Even pace<\/span><span class="tt-val pace">1\.2%/);
  const before = context.trendTooltipHtml(t.buckets[0], false);
  assert.doesNotMatch(before, /Even pace/); // previous weekly window: no pace
  assert.match(context.trendTooltipHtml(t.buckets[2], false), /No data/);
  assert.match(context.trendTooltipHtml(t.buckets[3], false), /weekly reset/);
});

test('no pace when the account has no known window; hint is omitted', async () => {
  const { context, elements } = await loadDashboard(routes());
  context.renderTrend({ ...sampleTrend(), pace: null, pace_now_pct: null });
  assert.doesNotMatch(elements.get('trend-lines').innerHTML, /trend-pace/);
  assert.doesNotMatch(elements.get('trend-total').innerHTML, /pace/);
});
