import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { parseStatusSummary, fetchStatus, fetchAllStatus, STATUS_PAGES, UNKNOWN_STATUS } from '../status.mjs';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// Trimmed from a live https://status.openai.com/api/v2/summary.json (incident.io, Statuspage
// format: no `incidents` key).
const openaiSummary = {
  page: { id: 'p', name: 'OpenAI', url: 'https://status.openai.com/' },
  status: { description: 'Partially Degraded Service', indicator: 'minor' },
  components: [
    { name: 'Chat Completions', status: 'operational' },
    { name: 'Responses', status: 'operational' },
    { name: 'Login', status: 'operational' },
    { name: 'Conversations', status: 'degraded_performance' },
    { name: 'Voice mode', status: 'partial_outage' },
    { name: 'Codex in ChatGPT Desktop', status: 'operational' },
  ],
};

test('OpenAI summary: overall status, listed components, plus any degraded one', () => {
  const s = parseStatusSummary(openaiSummary, STATUS_PAGES.openai.components);
  assert.equal(s.indicator, 'minor');
  assert.equal(s.description, 'Partially Degraded Service');
  assert.deepEqual(s.components, [
    { name: 'API', status: 'operational' },
    { name: 'ChatGPT', status: 'degraded_performance' },
    { name: 'Voice mode', status: 'partial_outage' },
    { name: 'Codex', status: 'operational' },
  ]);
  assert.deepEqual(s.incidents, []);
});

test('Claude summary keeps incidents', () => {
  const s = parseStatusSummary({
    status: { indicator: 'major', description: 'Partial System Outage' },
    components: [{ name: 'Claude Code', status: 'major_outage' }, { name: 'Claude for Government', status: 'operational' }],
    incidents: [{ name: 'Elevated errors', status: 'investigating' }],
  }, STATUS_PAGES.claude.components);
  assert.deepEqual(s.components, [{ name: 'Claude Code', status: 'major_outage' }]);
  assert.deepEqual(s.incidents, [{ name: 'Elevated errors', status: 'investigating' }]);
});

test('a failed or malformed status fetch reports unknown instead of throwing', async () => {
  globalThis.fetch = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  assert.deepEqual(await fetchStatus(STATUS_PAGES.openai), UNKNOWN_STATUS);
  globalThis.fetch = async () => new Response('<html>oops</html>', { status: 503 });
  assert.equal((await fetchStatus(STATUS_PAGES.openai)).indicator, 'unknown');
  globalThis.fetch = async () => new Response('{"hello":1}', { status: 200 });
  assert.equal((await fetchStatus(STATUS_PAGES.claude)).indicator, 'unknown');
});

test('fetchAllStatus returns both providers even when one fails', async () => {
  globalThis.fetch = async (url) => (String(url).includes('openai')
    ? new Response(JSON.stringify(openaiSummary), { status: 200 })
    : Promise.reject(new Error('timeout')));
  const all = await fetchAllStatus();
  assert.equal(all.openai.indicator, 'minor');
  assert.equal(all.claude.indicator, 'unknown');
});
