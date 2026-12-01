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
    total_delta: 3,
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
