// Runs the dashboard's own <script> from public/index.html against a minimal fake DOM, so the
// test exercises the real rendering code (no browser available on the host).
import fs from 'fs';
import vm from 'vm';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// textContent and innerHTML share one value, as in a real DOM (setting one replaces the other).
function makeElement(id) {
  let html = '';
  const el = {
    id, className: '', value: '', style: {}, dataset: {},
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); },
    get textContent() { return html.replace(/<[^>]*>/g, ''); },
    set textContent(v) { html = String(v).replace(/</g, '&lt;'); },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    querySelector: () => makeElement(`${id} child`),
    querySelectorAll: () => [],
    addEventListener() {}, setAttribute() {}, getAttribute: () => null,
  };
  if (!id.endsWith(' icon')) el.previousElementSibling = makeElement(`${id} icon`);
  return el;
}

// `routes`: path (without query) → function(url) returning the JSON body.
export async function loadDashboard(routes, htmlFile = path.join(root, 'public', 'index.html')) {
  const html = fs.readFileSync(htmlFile, 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const main = scripts[scripts.length - 1];

  const elements = new Map();
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };
  const storage = new Map();
  const pending = new Set();
  const fetch = (url) => {
    const p = (async () => {
      const u = new URL(url, 'http://dash.local');
      const handler = routes[u.pathname];
      if (!handler) throw new Error(`no route for ${u.pathname}`);
      const body = await handler(u);
      return { ok: true, status: 200, json: async () => body };
    })();
    pending.add(p);
    p.finally(() => pending.delete(p)).catch(() => {});
    return p;
  };
  const document = {
    getElementById: byId,
    querySelector: () => makeElement('q'),
    querySelectorAll: () => [],
    documentElement: makeElement('html'),
    addEventListener() {},
    body: makeElement('body'),
  };
  const context = {
    document, fetch, console, URL, Date, Math, JSON, Promise, encodeURIComponent,
    window: { innerWidth: 1280, addEventListener() {} },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    setInterval: () => 0, clearInterval() {}, setTimeout: (fn) => { fn(); return 0; }, clearTimeout() {},
  };
  vm.createContext(context);
  vm.runInContext(main, context);

  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setImmediate(r));
      if (pending.size === 0) await new Promise((r) => setImmediate(r));
    }
  };
  await settle();
  return {
    context, elements, settle,
    text: (id) => byId(id).innerHTML,
    allText: () => [...elements.values()].map((e) => `${e.id}: ${e.innerHTML}`).join('\n'),
  };
}
