// The desktop uses the workspace context-menu contract; old hosts retain the panel.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function load(fetch) {
  let factory;
  vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (definition) => { factory = definition.factory; } } }, fetch, console,
  });
  const plugin = factory(() => ({ createElement() {}, Component: class {} }));
  const definitions = new Map();
  vm.runInNewContext(readFileSync(new URL('../lib/client.local-fish.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (definition) => definitions.set(definition.chunk, definition.factory) } },
  });
  const local = definitions.get('client.local-fish.js')(() => ({}));
  plugin.__test.installWorkspaceFishMenu = (ctx) => local.installWorkspaceFishMenu(ctx, async (method, path, body) => {
    const options = { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
    const response = await fetch('/api/plugins/fish-soul' + path, options);
    return response.json();
  }, () => {});
  return plugin;
}

test('workspace menu uses its captured workspace ID, then opens exactly the returned session', async () => {
  const calls = [];
  let release;
  let postStarted;
  const started = new Promise((resolve) => { postStarted = resolve; });
  const response = new Promise((resolve) => { release = resolve; });
  const plugin = load(async (url, options) => {
    calls.push([url, options.method, options.body === undefined ? undefined : JSON.parse(options.body)]);
    if (options.method === "POST") postStarted();
    return options.method === 'GET' ? { json: async () => ({ ok: true, nonce: 'fixture' }) } : response;
  });
  let menu;
  const dispose = plugin.__test.installWorkspaceFishMenu({
    contextMenus: { register: (entry) => { menu = entry; return () => calls.push('unregistered'); }, notify: assert.fail },
    uiWorkspace: { openSession: (id) => calls.push(['open', id]) },
  });
  assert.equal(menu.target, 'workspace');
  assert.equal(menu.resolve({}).length, 0);
  const [action] = menu.resolve({ workspaceId: 'test', path: '/not-to-be-sent' });
  assert.equal(action.label, '新建鱼会话');
  assert.equal(action.icon.key, 'fish-soul.workspace-fish');
  const first = action.run();
  assert.equal(menu.resolve({ workspaceId: 'test' })[0].disabled, true);
  await action.run();
  await started;
  assert.deepEqual(calls, [
    ['/api/plugins/fish-soul/sessions/local/intent?workspaceId=test', 'GET', undefined],
    ['/api/plugins/fish-soul/sessions/local', 'POST', { workspaceId: 'test', nonce: 'fixture' }],
  ]);
  release({ json: async () => ({ ok: true, sessionId: 'fish-soul-123' }) });
  await first;
  assert.deepEqual(calls[2], ['open', 'fish-soul-123']);
  dispose();
  await action.run();
  assert.deepEqual(calls.slice(3), ['unregistered']);
});

test('backend rejection is displayed and never navigates; supported hosts hide both legacy entry points', async () => {
  const plugin = load(async (_url, options) => ({ json: async () => options.method === 'GET' ? { ok: true, nonce: 'fixture' } : { ok: false, error: '工作区已被移除' } }));
  const { installWorkspaceFishMenu, visibleSubtabs, buildQuickJumpEntries } = plugin.__test;
  assert.equal(installWorkspaceFishMenu({}), undefined);
  assert.equal(visibleSubtabs('guide', false).length, 0);
  assert.equal(visibleSubtabs('guide', true).length, 0);
  assert.equal(visibleSubtabs('channels', false).some(([id]) => id === 'local'), true);
  assert.equal(visibleSubtabs('channels', true).some(([id]) => id === 'local'), false);
  assert.equal(buildQuickJumpEntries(true, true).some((x) => x.subtab === 'local'), false);
  assert.equal(buildQuickJumpEntries(true, false).some((x) => x.subtab === 'local'), true);
  let entry;
  const messages = [];
  const cleanup = installWorkspaceFishMenu({
    contextMenus: { register: (value) => { entry = value; return () => {}; }, notify: (...args) => messages.push(args) },
    uiWorkspace: { openSession: () => assert.fail('must not open on failure') },
  });
  await entry.resolve({ workspaceId: 'test' })[0].run();
  assert.deepEqual(messages, [['工作区已被移除', false]]);
  cleanup();
});

test('desktop without Fetch Metadata needs a one-time intent for the exact workspace', async () => {
  const { Readable } = await import('node:stream');
  const { registerRoutes } = await import('../lib/routes.js');
  let handler;
  const selected = [];
  registerRoutes({}, {
    gate: { ready: (fn) => { handler = fn; } },
    gateway: { createLocalSession: async (id) => { selected.push(id); return { sessionId: 'fish-soul-456' }; } },
  });
  async function request(method, raw, site, path = '/sessions/local', media = 'application/json', extraHeaders = {}) {
    const req = Readable.from(raw ? [Buffer.from(raw)] : []);
    const headers = { ...(site ? { 'sec-fetch-site': site } : {}), 'content-type': media, ...extraHeaders };
    Object.assign(req, { url: '/api/plugins/fish-soul' + path, method, headers });
    let status, responseHeaders, body;
    await handler(req, { writeHead: (code, headers) => { status = code; responseHeaders = headers; }, end: (value) => { body = JSON.parse(value); } });
    return { status, responseHeaders, body };
  }
  const issue = (site) => request('GET', null, site, '/sessions/local/intent?workspaceId=test');
  const post = (raw, site, media) => request('POST', raw, site, undefined, media);
  assert.equal((await issue('cross-site')).status, 403);
  assert.equal((await request('GET', null, undefined, '/sessions/local/intent?workspaceId=test', 'application/json', { origin: 'https://foreign.example', host: 'localhost' })).status, 403);
  assert.equal((await post('{"workspaceId":"test"}')).status, 403);
  for (const raw of ['{', '{"path":"/tmp"}', '{"workspaceId":null}', '{"workspaceId":" "}', '[]', 'null']) {
    assert.equal((await post(raw, 'same-origin')).status, 400, raw);
  }
  assert.deepEqual(selected, []);
  const permit = await issue();
  assert.equal(permit.status, 200);
  assert.equal(permit.responseHeaders['cache-control'], 'no-store');
  assert.equal(permit.responseHeaders['cross-origin-resource-policy'], 'same-origin');
  assert.match(permit.body.nonce, /^[A-Za-z0-9_-]{32}$/);
  const payload = JSON.stringify({ workspaceId: 'test', nonce: permit.body.nonce });
  assert.equal((await post(payload, 'cross-site')).status, 403);
  assert.equal((await request('POST', payload, undefined, '/sessions/local', 'application/json', { origin: 'https://foreign.example', host: 'localhost' })).status, 403);
  assert.equal((await post(payload, undefined, 'text/plain')).status, 403);
  assert.equal((await post(JSON.stringify({ workspaceId: 'other', nonce: permit.body.nonce }))).status, 403);
  assert.deepEqual((await post(payload)).body, { ok: true, sessionId: 'fish-soul-456' });
  assert.equal((await post(payload)).status, 403, 'must reject replay');
  assert.equal((await post('{}')).status, 403, 'legacy panel still requires same-origin');
  assert.equal((await post('{}', 'same-origin')).body.ok, true);
  assert.deepEqual(selected, ['test', undefined]);
});
