// Public service status of Claude and OpenAI. Both pages serve the Statuspage summary format
// (status.openai.com is incident.io with a Statuspage-compatible /api/v2/summary.json).

const TIMEOUT_MS = 10000;

export const STATUS_PAGES = {
  claude: {
    url: 'https://status.claude.com/api/v2/summary.json',
    // component name on the page → short label shown on the dashboard
    components: {
      'claude.ai': 'claude.ai',
      'Claude API (api.anthropic.com)': 'API',
      'Claude Code': 'Claude Code',
      'Claude Console (platform.claude.com)': 'Console',
    },
  },
  openai: {
    url: 'https://status.openai.com/api/v2/summary.json',
    components: {
      Conversations: 'ChatGPT',
      'Codex in ChatGPT Desktop': 'Codex',
      Responses: 'API',
    },
  },
};

export const UNKNOWN_STATUS = Object.freeze({
  indicator: 'unknown', description: 'Status unknown', components: [], incidents: [], fetched_at: null,
});

// Listed components always; any other component only while it is not operational.
export function parseStatusSummary(raw, shortNames = {}) {
  if (!raw || typeof raw !== 'object' || !raw.status?.indicator) throw new Error('not a status summary');
  const components = [];
  const seen = new Set();
  for (const c of Array.isArray(raw.components) ? raw.components : []) {
    if (!c?.name || !c.status || c.group) continue; // groups repeat their children's status
    const label = shortNames[c.name];
    if (!label && c.status === 'operational') continue;
    const name = label || c.name;
    if (seen.has(name)) continue;
    seen.add(name);
    components.push({ name, status: c.status });
  }
  return {
    indicator: raw.status.indicator,
    description: raw.status.description || '',
    components,
    incidents: (Array.isArray(raw.incidents) ? raw.incidents : [])
      .filter((i) => i?.name)
      .map((i) => ({ name: i.name, status: i.status || '' })),
    fetched_at: new Date().toISOString(),
  };
}

// Never throws: a failed fetch reports "unknown".
export async function fetchStatus(page) {
  try {
    const res = await fetch(page.url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseStatusSummary(await res.json(), page.components);
  } catch (err) {
    console.error(`Status fetch failed (${page.url}):`, err.message);
    return UNKNOWN_STATUS;
  }
}

export async function fetchAllStatus() {
  const [claude, openai] = await Promise.all([fetchStatus(STATUS_PAGES.claude), fetchStatus(STATUS_PAGES.openai)]);
  return { claude, openai };
}
