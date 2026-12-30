import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpHome } from './_tmp.mjs';
import { openDatabase, ensureMasterPerson, insertChatSession } from '../lib/db.js';
import { ChatGateway } from '../lib/gateway.js';
import { ChatJournal, ChatDigester, recordLocalFishTurn } from '../lib/soul-memory.js';
import { createLocalFishPolicy, enablesExternalFishFeature } from '../lib/local-fish-policy.js';
import { recallSync } from '../lib/retrieval.js';

test('desktop memory keeps owner QQ opt-in and other platforms disabled across restarts', () => {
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
	const stored = { sessions: { localOnly: false }, retrieval: { channelScope: 'private-shared' }, qq: { enabled: true }, tools: { web: { enabled: true } }, proactive: { diary: { qzone: true } } };
	const safe = after.restrict(stored);
	assert.equal(safe.retrieval.channelScope, 'channel', 'desktop policy never enables arbitrary cross-channel recall');
	assert.equal(stored.retrieval.channelScope, 'private-shared', 'saved general preference is not rewritten');
	assert.equal(safe.sessions.desktopMemory, true, 'the desktop memory scope survives restart');
	assert.equal(safe.sessions.localOnly, false, 'desktop memory policy does not override model settings');
	assert.equal(safe.qq.enabled, true);
	assert.equal(safe.qq.allGroups, false);
	assert.equal(safe.qq.allFriends, false);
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

test('workspace and QQ settings share memories only with the bound owner DM', async () => {
	const { Readable } = await import('node:stream');
	const { apply, testHooks } = await import('../lib/index.js');
	process.env.DSH_HOME = tmpHome('fish-native-search-');
	const registered = new Map();
	const listeners = new Map();
	const disposers = [];
	const restrictions = new Map();
	const rules = new Map();
	const contexts = new Map();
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
					context: ({ text }) => contexts.set(opts.sessionId, text)
				},
			});
			return { agent: { id: opts.sessionId, followup: async (msg) => followed.push(msg) } };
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
	const followed = [];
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

		const gateway = testHooks.gateway;
		// A legacy conversation may have the same owner identity. Its memories must
		// not leak into the explicitly scoped desktop fish or bound QQ DM.
		const insertLegacy = gateway.db.prepare(`INSERT INTO memory
			(character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, created_at, updated_at, status, visibility)
			VALUES ('feiyu','user:master',?,?, 'fact', ?, '纸雕 蓝玻璃 望远镜', 5, 0, ?, ?, 'active','normal')`);
		const now = Date.now();
		insertLegacy.run('qq-private', 'private:20002', '纸雕 蓝玻璃 望远镜 不应召回旧私聊', now, now);
		insertLegacy.run('qq-group', 'group:30003', '纸雕 蓝玻璃 望远镜 不应召回群聊', now, now);
		const scopedRecall = await registered.get('recall').tool.execute({ query: '纸雕 蓝玻璃 望远镜' }, second);
		assert.match(scopedRecall, /我在纸雕实验中喜欢使用蓝玻璃望远镜/);
		assert.doesNotMatch(scopedRecall, /不应召回/);
		const channel = gateway.channel;
		channel.restart = () => {};
		channel.selfId = '90001';
		// Exercise the actual settings route and gateway, using a synthetic OneBot link.
		await request('POST', '/channels/qq-config', { enabled: true, masterQqUin: '10001', allGroups: true, allFriends: true });
		assert.equal(gateway.qqConfig().enabled, true);
		assert.equal(gateway.qqConfig().allGroups, false);
		const accepted = [];
		gateway.enqueue = (m, person) => accepted.push({ m, person });
		const incoming = (id, sender, type, extra = {}) => ({
			post_type: 'message', message_type: type, user_id: sender, self_id: 90001,
			message_id: id, sub_type: 'friend', sender: { nickname: '主人' },
			message: [{ type: 'text', data: { text: '纸雕 蓝玻璃 望远镜' } }], ...extra
		});
		await gateway.onEvent(incoming(1, 20002, 'private'));
		await gateway.onEvent(incoming(2, 10001, 'group', { group_id: 30003 }));
		await gateway.onEvent(incoming(3, 90001, 'private'));
		await gateway.onEvent(incoming(6, 10001, 'private', { self_id: 99999 }));
		await gateway.onEvent(incoming(4, 10001, 'private'));
		assert.equal(accepted.length, 1, 'other accounts and groups never resolve a memory owner');
		assert.equal(accepted[0].person.canonical_id, 'master');
		gateway.ensureWorkspace = async () => workspaces[0];
		await gateway.dispatch('private:10001', accepted);
		assert.equal(followed.length, 1);
		const row = gateway.allSessions().find((r) => r.channel_id === 'private:10001');
		const qq = { agent: { id: row.session_id } };
		assert.notEqual(qq.agent.id, second.agent.id, 'sharing memory does not merge conversations');
		assert.equal(await listeners.get('agent/request')(qq, () => 'ok'), 'ok');
		assert.match(contexts.get(qq.agent.id)(qq), /我在纸雕实验中喜欢使用蓝玻璃望远镜/, 'automatic QQ recall');
		assert.doesNotMatch(contexts.get(qq.agent.id)(qq), /不应召回/);
		assert.match(await registered.get('recall').tool.execute({ query: '纸雕 蓝玻璃 望远镜' }, qq), /我在纸雕实验中喜欢使用蓝玻璃望远镜/);
		await registered.get('remember').tool.execute({ content: '我用白色软木搭建袖珍车站模型', private: true, importance: 5 }, qq);
		assert.match(await registered.get('recall').tool.execute({ query: '白色 软木 车站' }, second), /白色软木搭建袖珍车站/);
		listeners.get('agent/inbox/inserted')({ ...second, message: { source: { kind: 'user' }, content: [{ type: 'text', text: '白色软木 袖珍车站' }] } });
		assert.match(contexts.get(second.agent.id)(second), /白色软木搭建袖珍车站/, 'automatic desktop recall');
		assert.match(await registered.get('chat_search').tool.execute({ query: '纸雕', channel: gateway.chatForSession(first.agent.id).channel_id }, qq), /只能在当前聊天/);
		for (const other of ['private:10001', 'ext:qqbot:private:owner']) assert.match(await registered.get('chat_search').tool.execute({ query: '纸雕', channel: other }, second), /只能在当前聊天/);
		assert.match(guard({ ...qq, name: 'send_elsewhere' }), /不开放/);
		assert.match(guard({ ...qq, name: 'forget' }), /不开放/);
		assert.equal(await gateway.triggerProactive('private:10001', '不要主动推送'), false);
		const deliveries = [];
		channel.call = async (action, data) => { deliveries.push({ action, data }); return { message_id: 1234 }; };
		const result = await gateway.sendReply(qq.agent.id, { text: '这是一条测试回复', channelId: 'private:10001', fromUs: true });
		assert.equal(result, true);
		assert.equal(deliveries.filter((d) => d.action === 'send_private_msg').length, 1);
		await assert.rejects(channel.send('group:30003', []), /不是绑定的主人/);
		await assert.rejects(channel.send('private:20002', []), /不是绑定的主人/);
		const voiceCalls = [];
		const wav = Buffer.from('RIFF1234WAVEfake');
		testHooks.voiceFetch = async (url, init) => {
			voiceCalls.push({ url, init });
			assert.equal(init.redirect, 'error');
			if (url.includes(':15503/')) return new Response(null, { status: 503 });
			if (url.endsWith('/audio/transcriptions')) return Response.json({ text: '这里是合成语音的转写' });
			if (url.endsWith('/audio/speech')) return new Response(Buffer.from('ID3fixture'));
			throw new Error('unexpected voice endpoint');
		};
		const record = (id, sender, type, extra = {}) => incoming(id, sender, type, {
			message: [{ type: 'record', data: { file: 'test-record' } }], ...extra
		});
		await request('POST', '/voice/config', {
			enabled: true, sttBaseURL: 'https://old-cloud.example/v1', sttApiKey: 'old-cloud-key',
			ttsBaseURL: 'http://localhost:15502/v1', ttsModel: 'local-voice'
		});
		channel.call = async (action, data) => {
			deliveries.push({ action, data });
			return action === 'get_record' ? { base64: wav.toString('base64') } : { message_id: 4321 };
		};
		await gateway.onEvent(record(10, 10001, 'private'));
		assert.equal(voiceCalls.length, 0, 'legacy cloud address cannot receive audio without manual cloud opt-in');
		const nBefore = accepted.length;
		await request('POST', '/voice/config', { sttBaseURL: 'http://127.0.0.1:15501/v1', sttModel: 'sensevoice-local' });
		await gateway.onEvent(record(11, 20002, 'private'));
		await gateway.onEvent(record(12, 10001, 'group', { group_id: 30003 }));
		assert.equal(accepted.length, nBefore);
		assert.equal(voiceCalls.length, 0);
		assert.equal(deliveries.filter((d) => d.action === 'get_record').length, 0);
		await gateway.onEvent(record(13, 10001, 'private'));
		assert.equal(accepted.length, nBefore + 1);
		assert.match(accepted.at(-1).m.text, /这里是合成语音的转写/);
		assert.equal(accepted.at(-1).m.voicePaths, undefined);
		assert.equal(voiceCalls.at(-1).url, 'http://127.0.0.1:15501/v1/audio/transcriptions');
		gateway.moodVoice = () => true;
		await gateway.sendReply(qq.agent.id, { text: '[语音] 这是测试语音', channelId: 'private:10001', fromUs: true });
		assert.equal(voiceCalls.at(-1).url, 'http://127.0.0.1:15502/v1/audio/speech');
		assert.deepEqual(JSON.parse(voiceCalls.at(-1).init.body).input, '这是测试语音');
		assert.equal(deliveries.at(-1).action, 'send_private_msg');
		assert.equal(deliveries.at(-1).data.message[0].type, 'record');
		await request('POST', '/voice/config', { sttProvider: 'openai', sttBaseURL: 'https://explicit-cloud.example/v1' });
		await gateway.onEvent(record(14, 10001, 'private'));
		assert.equal(voiceCalls.at(-1).url, 'https://explicit-cloud.example/v1/audio/transcriptions');
		assert.equal(gateway.voice.getConfig().ttsLocal, true);
		const count = voiceCalls.length;
		await request('POST', '/voice/config', { sttProvider: '' });
		await gateway.onEvent(record(15, 10001, 'private'));
		assert.equal(voiceCalls.length, count, 'automatic provider cannot use the prior cloud endpoint');
		await request('POST', '/voice/config', { sttBaseURL: 'http://127.0.0.1:15503/v1', sttApiKey: '' });
		await gateway.onEvent(record(16, 10001, 'private'));
		assert.equal(voiceCalls.length, count + 1, 'local failure triggers no cloud attempt');
		assert.equal(voiceCalls.at(-1).url, 'http://127.0.0.1:15503/v1/audio/transcriptions');
		assert.equal(voiceCalls.at(-1).init.headers.authorization, undefined);
		assert.match(accepted.at(-1).m.text, /没听清/);
		const acceptedBeforeUnbind = accepted.length;
		await request('POST', '/channels/qq-config', { enabled: true, masterQqUin: '' });
		await gateway.onEvent(incoming(5, 10001, 'private'));
		assert.equal(accepted.length, acceptedBeforeUnbind, 'clearing the binding revokes access');
		await assert.rejects(registered.get('recall').tool.execute({ query: '纸雕' }, qq), /只能在鱼会话里使用/);
		assert.equal(await gateway.sendReply(qq.agent.id, { text: '旧轮次不得补发', channelId: 'private:10001', fromUs: true }), false);
		assert.doesNotMatch(await registered.get('recall').tool.execute({ query: '白色 软木 车站' }, second), /白色软木搭建袖珍车站/, 'unbound QQ memories leave desktop recall scope');
		assert.match(await registered.get('recall').tool.execute({ query: '纸雕 蓝玻璃 望远镜' }, second), /我在纸雕实验中喜欢使用蓝玻璃望远镜/);

	} finally {
		delete testHooks.webFetch;
		delete testHooks.voiceFetch;
		for (const dispose of disposers.reverse()) await dispose();
	}
});

test('multi-channel scope filters both lexical and vector recall, including after binding changes', async () => {
	process.env.DSH_HOME = tmpHome('fish-recall-scope-');
	const { writeVecMeta } = await import('../lib/db.js');
	const { vectorRanks, normalizeToBlob } = await import('../lib/retrieval.js');
	const { createMemoryScope } = await import('../lib/memory-scope.js');
	const db = openDatabase();
	try {
		const now = Date.now() + 3_600_000; // virtual clock deliberately differs from real time
		const insert = db.prepare(`INSERT INTO memory
			(character_id, owner_id, channel, channel_id, kind, content, keywords, importance, emotion, created_at, updated_at, status, visibility)
			VALUES ('feiyu','user:master',?,?, 'fact', ?, '望远镜', 4, 0, ?, ?, 'active','private')`);
		const add = (channel, id) => Number(insert.run(channel, id, '望远镜 ' + id, now, now).lastInsertRowid);
		const local = add('dsh', 'dsh-local:old');
		const owner = add('qq-private', 'private:10001');
		const expired = add('qq-private', 'private:10001-expired-fixture');
		db.prepare("UPDATE memory SET channel_id = 'private:10001', expires_at = ?, content = '望远镜 expired-only-fixture' WHERE id = ?").run(now, expired);
		const other = add('qq-private', 'private:20002');
		const group = add('qq-group', 'group:30003');
		writeVecMeta(db, { model_id: 'fake-embed', dim: 2, generation_id: 1, status: 'ready', built_at: now }, now);
		const vector = db.prepare("INSERT OR REPLACE INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, 'fake-embed', 2, 1, ?)");
		for (const id of [local, owner, other, group, expired]) vector.run(id, normalizeToBlob([1, 0]));
		const policy = createLocalFishPolicy(db);
		policy.enable();
		let binding = '10001';
		const embedder = { async embed(texts) { return { ok: true, vectors: texts.map(() => [1, 0]), latencyMs: 1 }; }, getConfig: () => ({ model: 'fake-embed' }) };
		const embeddingCfg = () => ({ model: 'fake-embed' });
		const helper = createMemoryScope({ db, clock: { now: () => now }, localFishPolicy: policy, getGateway: () => ({ masterQq: () => binding }), ownerQqAllowed: (id) => !!binding && id === 'private:' + binding, embedder, embeddingCfg });
		const session = { channelId: 'dsh-local:new' };
		const scope = helper.recallScope(session);
		const args = { db, clock: { now: () => now }, config: { topK: 20, channelScope: 'private-shared' }, channelScope: 'private-shared', characterId: 'feiyu', ownerId: 'user:master', query: '望远镜', channelId: scope };
		const vec = await vectorRanks({ ...args, embedder, embeddingCfg: embeddingCfg(), now });
		const sp = { ownerId: 'user:master', searchQuery: '望远镜' };
		await helper.prefetchVec(sp, false, scope);
		assert.deepEqual([...sp.vec.vectorizedIds].sort(), [local, owner].sort(), 'prefetch respects scoped virtual-clock expiration');
		assert.deepEqual([...vec.vectorizedIds].sort(), [local, owner].sort());
		assert.deepEqual(recallSync({ ...args, vec }).map((r) => r.id).sort(), [local, owner].sort());
		binding = '';
		const next = helper.recallScope(session);
		const nextVec = await vectorRanks({ ...args, channelId: next, embedder, embeddingCfg: embeddingCfg(), now });
		assert.deepEqual([...nextVec.vectorizedIds], [local]);
		assert.deepEqual(recallSync({ ...args, channelId: next, vec: nextVec }).map((r) => r.id), [local]);
		assert.deepEqual(recallSync({ ...args, channelId: next, vec }).map((r) => r.id), [local], 'even a stale vector rank cannot admit revoked channels');
		const { buildEpisodeLines } = await import('../lib/routes.js');
		db.prepare("UPDATE memory SET kind = 'episode'").run();
		const episodes = buildEpisodeLines(db, 'user:master', 20, now, new Set(), scope).join('\n');
		assert.match(episodes, /dsh-local:old/);
		assert.match(episodes, /private:10001/);
		assert.doesNotMatch(episodes, /private:20002|group:30003|expired-only-fixture/);
		const afterUnbind = buildEpisodeLines(db, 'user:master', 20, now, new Set(), next).join('\n');
		assert.match(afterUnbind, /dsh-local:old/);
		assert.doesNotMatch(afterUnbind, /private:10001/);

	} finally { db.close(); }
});
