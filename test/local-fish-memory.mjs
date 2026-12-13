import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpHome } from './_tmp.mjs';
import { openDatabase, ensureMasterPerson, insertChatSession } from '../lib/db.js';
import { ChatGateway } from '../lib/gateway.js';
import { ChatJournal, ChatDigester, recordLocalFishTurn } from '../lib/soul-memory.js';
import { createLocalFishPolicy, enablesExternalFishFeature } from '../lib/local-fish-policy.js';
import { recallSync } from '../lib/retrieval.js';

test('desktop memory stays out of messaging platforms across restarts and legacy sessions', () => {
	process.env.DSH_HOME = tmpHome('fish-native-policy-');
	let db = openDatabase();
	const local = createLocalFishPolicy(db);
	assert.equal(local.active({}), false);
	local.enable();
	assert.equal(local.active({}), true);
	assert.equal(enablesExternalFishFeature({ qq: { enabled: true } }, { qq: { enabled: true }, relay: { enabled: true } }), true);
	db.close();
	db = openDatabase();
	const after = createLocalFishPolicy(db);
	const stored = { sessions: { localOnly: false }, qq: { enabled: true }, tools: { web: { enabled: true } }, proactive: { diary: { qzone: true } } };
	const safe = after.restrict(stored);
	assert.equal(safe.sessions.desktopMemory, true, 'a later config change cannot enable platform sharing');
	assert.equal(safe.sessions.localOnly, false, 'desktop memory policy does not override model settings');
	assert.equal(safe.qq.enabled, false);
	assert.equal(safe.tools.web.enabled, true, 'search is independent of platform sharing');
	assert.equal(enablesExternalFishFeature({}, { tools: { web: { enabled: true } } }), false);
	assert.equal(safe.proactive.diary.qzone, false);
	assert.equal(stored.qq.enabled, true, 'do not rewrite settings');
	db.close();

	process.env.DSH_HOME = tmpHome('fish-native-legacy-');
	db = openDatabase();
	insertChatSession(db, { channel: 'dsh', channelId: 'dsh-local:legacy', sessionId: 'old', workspacePath: '/legacy', title: '鱼', nowMs: 1 });
	assert.equal(createLocalFishPolicy(db).active({}), true, 'existing local session does not require a manual flag or data migration');
	db.close();
});

test('only completed local fish turns are queued, then digested and recalled after reopen', async () => {
	process.env.DSH_HOME = tmpHome('fish-native-autorecall-');
	let db = openDatabase();
	const clock = { now: () => Date.now() };
	const owner = ensureMasterPerson(db, clock.now());
	createLocalFishPolicy(db).enable();
	const channel = 'dsh-local:session-one';
	const archived = [];
	let journal = new ChatJournal({ db, onAdd: (_c, line) => archived.push(line.text) });
	const gateway = Object.assign(Object.create(ChatGateway.prototype), {
		db, bound: new Map([['local', { channel: 'dsh', channel_id: channel }]]),
		turns: new Map(), waiters: new Map(), interjectTurns: new Set(), douyin: null,
		getConfig: () => ({}), note() {}, log() {}, resetRecycleBreaker() {},
		soul: {
			recordLocalTurn: (key, messages, reply) => recordLocalFishTurn(journal, key, owner, '鱼', messages, reply),
			archiveDesktop: () => assert.fail('local turn must not be archived twice')
		},
		sendReply: async () => assert.fail('local turn must not send externally')
	});
	const text = '蓝玻璃望远镜是我的长期收藏主题，我更喜欢收藏古董黄铜镜筒。';
	function turn(id, userText, status) {
		gateway.onSessionEvent({ id }, { type: 'user/message', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } } });
		gateway.onSessionEvent({ id }, { type: 'user/message', data: { message: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '秘密系统提示' }] } } });
		gateway.onSessionEvent({ id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '原来你喜欢这样的收藏。' }] } } });
		gateway.onSessionEvent({ id }, { type: 'turn/end', data: { reason: { kind: status } } });
	}
	turn('ordinary', '这不是鱼的普通会话', 'completed');
	turn('local', '刚才那轮生成失败了', 'error');
	assert.equal(journal.pendingCount(), 0);
	turn('local', text, 'completed');
	assert.deepEqual(archived, [text, '原来你喜欢这样的收藏。']);
	assert.equal(journal.pendingCount(), 2);
	db.close();

	// Restart before the idle task runs; there is no immortal in-memory context.
	db = openDatabase();
	journal = new ChatJournal({ db });
	assert.deepEqual(journal.recent(channel), []);
	assert.equal(journal.pendingCount(), 2);
	let calls = 0;
	const digester = new ChatDigester({
		db, clock, journal, worker: null, related: async () => [], personaName: () => '鱼',
		getConfig: () => ({ enabled: true }), idleMsOverride: 0, now: () => Date.now() + 1000,
		callLlm: async (prompt, opts) => {
			calls++;
			assert.equal(opts.feature, 'extract');
			assert.ok(prompt.includes(text));
			assert.ok(!prompt.includes('秘密系统提示') && !prompt.includes('不是鱼的普通会话') && !prompt.includes('生成失败了'));
			return JSON.stringify({ memories: [{ kind: 'fact', importance: 4, content: text }] });
		}
	});
	await digester.check();
	assert.equal(calls, 1);
	assert.equal(journal.pendingCount(), 0);
	const memory = db.prepare("SELECT id, channel, channel_id FROM memory WHERE evidence = '聊完自动记'").get();
	assert.ok(memory?.id);
	assert.equal(memory.channel, 'dsh');
	assert.equal(memory.channel_id, channel);
	db.close();

	db = openDatabase();
	insertChatSession(db, { channel: 'dsh', channelId: 'dsh-local:session-two', sessionId: 'another', workspacePath: '/different', title: '鱼', nowMs: clock.now() });
	const hits = recallSync({ db, clock, config: { topK: 5 }, characterId: 'feiyu', ownerId: `user:${owner.canonical_id}`, query: '我喜欢收藏什么样的望远镜？', vec: null });
	assert.ok(hits.some((hit) => hit.id === memory.id), 'must find the persisted memory ID without a shared transcript');
	db.close();
});

test('workspace menu backend opens desktop fish with original search and private owner recall', async () => {
	const { Readable } = await import('node:stream');
	const { apply, testHooks } = await import('../lib/index.js');
	process.env.DSH_HOME = tmpHome('fish-native-search-');
	const registered = new Map();
	const listeners = new Map();
	const disposers = [];
	const restrictions = new Map();
	const rules = new Map();
	const workspaces = ['first', 'second'].map((id) => ({
		id, path: process.env.DSH_HOME, attachSession() {}
	}));
	const services = {
		agents: { async create(opts) {
			await opts.setup({
				effect: (fn) => fn(),
				tools: { restrict: ({ allow }) => restrictions.set(opts.sessionId, allow) },
				systemPrompt: {
					section: (section) => { if (section.name === 'fish-soul-rules') rules.set(opts.sessionId, section.text); },
					context() {}
				},
			});
			return { agent: { id: opts.sessionId } };
		} },
		sessionTitle: { rename() {} },
		workspaceRegistry: { list: () => workspaces, get: (id) => workspaces.find((w) => w.id === id) }
	};
	let handler;
	let guard;
	const errors = [];
	const ctx = {
		logger: { info() {}, debug() {}, warn() {}, error: (msg) => errors.push(msg) },
		effect(fn) { const stop = fn(); if (typeof stop === 'function') disposers.push(stop); },
		get: (name) => services[name],
		on(event, callback) { listeners.set(event, callback); return () => {}; },
		webServer: { register(route) { handler = route.handler; return () => {}; } },
		tools: {
			register(tool, options) { registered.set(tool.name, { tool, options }); return () => {}; },
			get(name) { return registered.get(name)?.tool; },
			guard(fn) { guard = fn; return () => {}; }
		}
	};
	async function request(method, path, data) {
		const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
		Object.assign(req, { url: '/api/plugins/fish-soul' + path, method, headers: { 'content-type': 'application/json', ...(path === '/sessions/local' ? {} : { 'sec-fetch-site': 'same-origin' }) } });
		let body;
		await handler(req, { writeHead() {}, end: (value) => { body = JSON.parse(value); } });
		assert.equal(body.ok, true, JSON.stringify(body));
		return body;
	}
	async function create(workspaceId) {
		const { nonce } = await request('GET', '/sessions/local/intent?workspaceId=' + workspaceId);
		const { sessionId } = await request('POST', '/sessions/local', { workspaceId, nonce });
		return { agent: { id: sessionId } };
	}
	const queries = [];
	testHooks.webFetch = async (url) => {
		queries.push(new URL(url).searchParams.get('q'));
		return new Response(JSON.stringify({ results: [{ title: 'Fixture result', url: 'https://example.test/source', content: 'Fixture body' }] }));
	};
	try {
		await apply(ctx, {
			tools: { desktopAsMaster: false, web: { enabled: true, provider: 'host' } },
			embedding: { enabled: false }, update: { autoCheck: false }, backup: { auto: false }
		});
		assert.deepEqual(errors, []);
		const first = await create('first');
		assert.deepEqual(restrictions.get(first.agent.id), ['remember', 'recall', 'forget', 'chat_search', 'web_search', 'web_fetch']);
		assert.match(rules.get(first.agent.id)(first), /web_search/);
		assert.equal(guard({ ...first, name: 'web_search' }), undefined);
		assert.match(guard({ ...first, name: 'fish_search' }), /DSH 自带/);
		assert.match(guard({ ...first, name: 'send_elsewhere' }), /不能用/);
		assert.match(guard({ ...first, name: 'run_code' }), /不能运行代码/);

		const secret = '我在纸雕实验中喜欢使用蓝玻璃望远镜';
		await registered.get('remember').tool.execute({ content: secret, private: true, importance: 5 }, first);
		await request('POST', '/models/config', { web: { enabled: true, provider: 'searxng', baseURL: 'https://example.test', perDay: 2 } });
		const second = await create('second');
		assert.deepEqual(restrictions.get(second.agent.id), ['remember', 'recall', 'forget', 'chat_search', 'fish_search']);
		assert.match(rules.get(second.agent.id)(second), /fish_search/);
		assert.match(await registered.get('recall').tool.execute({ query: '纸雕 蓝玻璃 望远镜' }, second), /我在纸雕实验中喜欢使用蓝玻璃望远镜/);
		await assert.rejects(registered.get('recall').tool.execute({ query: '纸雕' }, { agent: { id: 'ordinary' } }), /只能在鱼会话里使用/);
		const { tool, options } = registered.get('fish_search');
		assert.equal(options.when(second), true);
		assert.equal(options.when({ agent: { id: 'ordinary' } }), false);
		assert.equal(guard({ ...second, name: 'fish_search' }), undefined);
		assert.match(await tool.execute({ query: 'public fixture' }, second), /Fixture result/);
		assert.deepEqual(queries, ['public fixture']);
		assert.match(guard({ ...second, name: 'fish_search' }), /次数用完/);
		assert.match(guard({ ...second, name: 'web_search' }), /自己配/);
	} finally {
		delete testHooks.webFetch;
		for (const dispose of disposers.reverse()) await dispose();
	}
});
