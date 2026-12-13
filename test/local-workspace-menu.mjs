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
  return factory(() => ({ createElement() {}, Component: class {} }));
}

test('workspace menu uses its captured workspace ID, then opens exactly the returned session', async () => {
  const calls = [];
  let release;
  const response = new Promise((resolve) => { release = resolve; });
  const plugin = load(async (url, options) => { calls.push([url, options.method, JSON.parse(options.body)]); return response; });
  let menu;
  const dispose = plugin.__test.installWorkspaceFishMenu({
    contextMenus: { register: (entry) => { menu = entry; return () => calls.push('unregistered'); }, notify: assert.fail },
    uiWorkspace: { openSession: (id) => calls.push(['open', id]) },
  });
  assert.equal(menu.target, 'workspace');
  assert.equal(menu.resolve({}).length, 0);
  const [action] = menu.resolve({ workspaceId: 'test', path: '/not-to-be-sent' });
  assert.equal(action.label, '新建鱼会话');
  const first = action.run();
  assert.equal(menu.resolve({ workspaceId: 'test' })[0].disabled, true);
  await action.run();
  assert.deepEqual(calls, [['/api/plugins/fish-soul/sessions/local', 'POST', { workspaceId: 'test' }]]);
  release({ json: async () => ({ ok: true, sessionId: 'fish-soul-123' }) });
  await first;
  assert.deepEqual(calls[1], ['open', 'fish-soul-123']);
  dispose();
  await action.run();
  assert.deepEqual(calls.slice(2), ['unregistered']);
});

test('backend rejection is displayed and never navigates; supported hosts hide both legacy entry points', async () => {
  const plugin = load(async () => ({ json: async () => ({ ok: false, error: '工作区已被移除' }) }));
  const { installWorkspaceFishMenu, visibleSubtabs, buildQuickJumpEntries } = plugin.__test;
  assert.equal(installWorkspaceFishMenu({}), undefined);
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

test('POST accepts an exact workspace ID, rejects malformed targets and preserves the same-origin fence', async () => {
  const { Readable } = await import('node:stream');
  const { registerRoutes } = await import('../lib/routes.js');
  let handler;
  const selected = [];
  registerRoutes({}, {
    gate: { ready: (fn) => { handler = fn; } },
    gateway: { createLocalSession: async (id) => { selected.push(id); return { sessionId: 'fish-soul-456' }; } },
  });
  async function post(raw, origin = 'same-origin') {
    const req = Readable.from([Buffer.from(raw)]);
    Object.assign(req, { url: '/api/plugins/fish-soul/sessions/local', method: 'POST', headers: { 'sec-fetch-site': origin } });
    let status, body;
    await handler(req, { writeHead: (code) => { status = code; }, end: (value) => { body = JSON.parse(value); } });
    return { status, body };
  }
  assert.equal((await post('{"workspaceId":"test"}', 'cross-site')).status, 403);
  for (const raw of ['{', '{"path":"/tmp"}', '{"workspaceId":null}', '{"workspaceId":" "}', '[]', 'null']) {
    assert.equal((await post(raw)).status, 400, raw);
  }
  assert.deepEqual(selected, []);
  assert.deepEqual(await post('{"workspaceId":"test"}'), { status: 200, body: { ok: true, sessionId: 'fish-soul-456' } });
  assert.equal((await post('{}')).body.ok, true);
  assert.deepEqual(selected, ['test', undefined]);
});
