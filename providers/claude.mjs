// Claude (claude.ai subscription) usage via the web session cookie.
// Credential: { session_key, org_id }.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/122.0 Safari/537.36';
const TIMEOUT_MS = 20000;

function headers(sessionKey) {
  return { Cookie: `sessionKey=${sessionKey}`, 'User-Agent': UA, Accept: 'application/json' };
}

export function parseClaudeCredential(input) {
  const sessionKey = String(input?.session_key ?? '').trim();
  const orgId = String(input?.org_id ?? '').trim();
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(sessionKey)) throw new Error('Session key must look like sk-ant-sid…');
  if (orgId && !/^[0-9a-f-]{36}$/i.test(orgId)) throw new Error('Org ID must be a UUID');
  return { session_key: sessionKey, org_id: orgId };
}

export function claudeHint(cred) {
  const key = cred.session_key || '';
  return key ? `${key.slice(0, 10)}…${key.slice(-4)}` : '';
}

// Fills in org_id when the user left it blank: keep the account's current org, otherwise use
// the session key's only organization. With several orgs we cannot guess which one has the
// subscription, so the user has to pick (the error lists them).
export async function resolveClaudeOrg(cred, { currentOrgId = '' } = {}) {
  if (cred.org_id) return cred;
  if (currentOrgId) return { ...cred, org_id: currentOrgId };
  const res = await fetch('https://api.anthropic.com/api/organizations', {
    headers: headers(cred.session_key), signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Could not list organizations: HTTP ${res.status}`);
  const body = await res.json();
  const orgs = Array.isArray(body) ? body.filter((o) => typeof o?.uuid === 'string' && o.uuid) : [];
  if (orgs.length === 0) throw new Error('No organization found for this session key');
  if (orgs.length > 1) {
    const list = orgs.map((o) => `${o.name || 'unnamed'} (${o.uuid})`).join(', ');
    throw new Error(`This session key has ${orgs.length} organizations — enter the Org ID to use: ${list}`);
  }
  return { ...cred, org_id: orgs[0].uuid };
}

export function normalizeClaudeUsage(raw) {
  return {
    session_pct: raw?.five_hour?.utilization ?? null,
    weekly_pct: raw?.seven_day?.utilization ?? null,
    sonnet_pct: raw?.seven_day_sonnet?.utilization ?? null,
    session_resets_at: raw?.five_hour?.resets_at ?? null,
    weekly_resets_at: raw?.seven_day?.resets_at ?? null,
    raw,
  };
}

export async function fetchClaudeUsage(cred) {
  const url = `https://api.anthropic.com/api/organizations/${cred.org_id}/usage`;
  const res = await fetch(url, { headers: headers(cred.session_key), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Anthropic API error: ${res.status} ${res.statusText}`);
  return normalizeClaudeUsage(await res.json());
}
