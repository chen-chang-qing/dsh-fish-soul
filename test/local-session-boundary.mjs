import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase, listChatSessions } from '../lib/db.js';
import { sessionMethods } from '../lib/gateway-session.js';
import { dispatchMethods } from '../lib/gateway-dispatch.js';
import { AgentVisibleTools } from '../lib/agent-tools.js';
import { buildChatToolWhen } from '../lib/index-tools.js';
import { ChatGateway } from '../lib/gateway.js';
import { onExtMessage, sendExtReply, sendExtCommandReply, registerExternalPlatformHost } from '../lib/ext-platform-gateway.js';
import { platformOf, sessionChannelOf } from '../lib/gateway-util.js';
import { tmpHome } from './_tmp.mjs';

test('本地会话标识不会被解释成 QQ 私聊', () => {
	assert.equal(platformOf('dsh-local:sample'), 'dsh');
	assert.equal(sessionChannelOf('dsh-local:sample'), 'dsh');
	assert.equal(platformOf('private:123'), 'qq');
	assert.equal(sessionChannelOf('group:123'), 'qq-group');
});

test('指定聊天模型优先于宿主默认值，不按本机或云端过滤', async () => {
	process.env.DSH_HOME = tmpHome('local-fish-session-');
	const db = openDatabase();
	const selection = { provider: 'test-cloud', model: 'test-fish' };
	try {
		const calls = [];
		const ctx = {
			...sessionMethods, db, bound: new Map(),
			ctx: { get: (name) => name === 'sessionTitle' ? { rename: async () => {} } : undefined },
			ensureWorkspace: async (path) => ({ path, attachSession: async (id) => calls.push(['attach', id]) }),
			agentsService: () => ({ create: async (args) => {
				calls.push(['create', args.agentOptions, args.sessionId]);
				await args.setup({});
				return { agent: { id: args.sessionId } };
			} }),
			setupAgent: async (_ctx, channel) => calls.push(['setup', channel]),
			chatModelFor: () => selection,
			modelSelection: () => assert.fail('聊天模型优先，不能查宿主默认模型'),
			log: () => {}
		};
		const local = { channelId: 'dsh-local:sample', chatType: 'private', targetId: 'sample' };
		const agent = await ctx.createSession(local, 'test-workspace');
		assert.deepEqual(calls, [['create', selection, agent.id], ['setup', local.channelId], ['attach', agent.id]]);
		assert.equal(ctx.bound.get(agent.id).channel, 'dsh');
		assert.deepEqual(listChatSessions(db, 'dsh').map(r => r.session_id), [agent.id]);
		assert.deepEqual(listChatSessions(db, 'qq'), []);
	} finally {
		db.close();
	}
});

test('本地会话不开放平台工具，而且发信及主动开口均拒绝', async () => {
	const channelId = 'dsh-local:sample';
	assert.deepEqual(sessionMethods.allowedTools.call({ getConfig: () => ({}) }, {}, channelId), ['remember', 'recall', 'forget', 'chat_search']);
	assert.equal(sessionMethods.sessionOpenFor.call({}, channelId), false);
	await assert.rejects(sessionMethods.setupAgent.call({}, {}, channelId), /限制会话工具/);
	const context = { bound: new Map([
		['local', { channel: 'dsh', channel_id: channelId }],
		['qq', { channel: 'qq', channel_id: 'private:123' }]
	]) };
	assert.equal(await ChatGateway.prototype.sendReply.call(context, 'local', { channelId: 'private:123' }), false);
	assert.equal(await ChatGateway.prototype.sendReply.call(context, 'qq', { channelId }), false);
	assert.equal(await dispatchMethods.triggerProactive.call({}, channelId, 'test'), false);
});

test('新建无需开关，跟随宿主默认模型并单独保护桌面记忆', async () => {
	process.env.DSH_HOME = tmpHome('local-fish-create-');
	const db = openDatabase();
	const events = [];
	let config = {};
	let protectedStore = false;
	let defaultSelection = { provider: 'cloud', model: 'fixture' };
	const ctx = { get(name) {
		if (name === 'agentDefaultModel') return { currentSelection: () => defaultSelection };
		if (name === 'sessionTitle') return { rename: async (_session, title) => events.push(['title', title]) };
	} };
	const g = {
		...sessionMethods, ctx, db, bound: new Map(), getConfig: () => config, chatModelFor: () => null,
		enableLocalFish: () => { protectedStore = true; },
		workspacePath: () => 'isolated-workspace',
		ensureWorkspace: async (path) => ({ path, attachSession: async () => events.push(['attach']) }),
		agentsService: () => ({ create: async (args) => {
			assert.equal(protectedStore, true);
			events.push(['create', args.agentOptions]);
			return { agent: { id: args.sessionId } };
		} }),
		log() {}
	};
	try {
		config = { bili: { enabled: true } };
		await assert.rejects(g.createLocalSession(), /正在用于外部渠道/);
		config = { qq: { enabled: true } };
		assert.deepEqual(events, []);
		assert.equal(protectedStore, false);
		config.tools = { web: { enabled: true } }; // users can keep search enabled when creating desktop fish
		config.sessions = { localOnly: true }; // legacy test config must not force local routing
		const first = await g.createLocalSession();
		defaultSelection = { provider: 'local', model: 'qwen-local' };
		const second = await g.createLocalSession();
		assert.notEqual(first.sessionId, second.sessionId);
		assert.equal(listChatSessions(db, 'dsh').length, 2);
		assert.deepEqual(events.slice(0, 3), [
			['create', { provider: 'cloud', model: 'fixture' }], ['title', '鱼 · 本地对话'], ['attach']
		]);
		assert.deepEqual(events[3], ['create', { provider: 'local', model: 'qwen-local' }]);
		const workspace = { path: '/registered/test', attachSession: async (id) => events.push(['selected workspace', id]) };
		g.registry = () => ({ get: (id) => id === 'workspace-test' ? workspace : undefined });
		const before = events.length;
		await assert.rejects(g.createLocalSession('missing-workspace'), /工作区已不存在/);
		await assert.rejects(g.createLocalSession('/unregistered/path'), /工作区已不存在/);
		assert.equal(events.length, before, 'invalid selections must not create a session');
		g.ensureWorkspace = async () => assert.fail('selected workspace must not be recreated or modified');
		const third = await g.createLocalSession('workspace-test');
		assert.deepEqual(events.at(-1), ['selected workspace', third.sessionId]);
		assert.equal(g.bound.get(third.sessionId).workspace_path, '/registered/test');
		workspace.attachSession = async () => { throw new Error('attach failed'); };
		await assert.rejects(g.createLocalSession('workspace-test'), /attach failed/);
		assert.equal(listChatSessions(db, 'dsh').length, 3, 'failed attachment is not registered as a fish session');

	} finally { db.close(); }
});

test('重新打开桌面鱼时按新的 Agent 对象配置搜索，不给普通会话或其他 QQ 开放', async () => {
	const desk = 'dsh-local:sample', owner = 'private:10001', other = 'private:10002';
	const web = { enabled: true, provider: 'custom' };
	const getConfig = () => ({ sessions: { desktopMemory: true }, tools: { sessionAllow: 'all', web }, relay: { enabled: true } });
	const g = {
		...sessionMethods, getConfig, log() {},
		agentTools: new AgentVisibleTools(),
		isMasterPrivateChat: (ch) => ch === owner,
		ownerQqMemoryChannel: (ch) => ch === owner
	};
	g.agentTools.register({ name: 'fish_search' });
	g.agentTools.register({ name: 'send_elsewhere' });
	g.visibleToolNames = buildChatToolWhen({
		getGateway: () => g, sessions: new Map(), getConfig, webConfig: () => web,
		OWN_WEB_TOOL: 'fish_search', RELAY_TOOL: 'send_elsewhere', RELAY_FRIEND_TOOL: 'relay_to_friend',
		DOUYIN_VIDEO_TOOL: 'make_douyin_video', DOUYIN_NOTE_TOOL: 'make_douyin_note'
	}).visibleToolNames;
	const first = { id: 'fish' }, reopened = { id: 'fish' }, ordinary = { id: 'ordinary' };
	const allowLists = [];
	const agentCtx = { tools: { restrict({ allow }) { allowLists.push(allow); } } };
	await g.setupAgent(agentCtx, desk, first);
	assert.deepEqual(g.agentTools.namesFor(first), ['fish_search']);
	assert.deepEqual(g.agentTools.namesFor(reopened), []);
	await g.setupAgent(agentCtx, desk, reopened);
	assert.deepEqual(g.agentTools.namesFor(reopened), ['fish_search']);
	assert.ok(allowLists.at(-1).includes('fish_search'));
	assert.deepEqual(g.agentTools.namesFor(ordinary), []);
	assert.deepEqual(g.visibleToolNames(owner), ['fish_search']);
	assert.deepEqual(g.visibleToolNames(other), []);
});

test('桌面共享记忆拒绝外置平台，即使外置平台标记主人', async () => {
 const gw = {
  getConfig: () => ({ sessions: { desktopMemory: true } }),
  extPlatforms: { get: () => assert.fail('不能查询外置适配器') }
 };
 const id = 'ext:qqbot:private:owner';
 assert.equal(await onExtMessage(gw, 'qqbot', { chatType: 'private', externalUserId: 'owner', isMaster: true, linkQqUin: '123', text: '/鱼 暂停' }), false);
 assert.equal(await sendExtCommandReply(gw, id, 'fixture'), false);
 assert.equal(await sendExtReply(gw, { channel_id: id }, {}, { netText: 'fixture' }), false);
 assert.equal(platformOf(id), 'ext');
 assert.equal(sessionChannelOf(id), 'ext-private');
 assert.equal(sessionChannelOf('ext:qqbot:group:sample'), 'ext-group');
});

test('外置平台宿主语音回调在共享记忆开启时关闭，普通模式仍可用', async () => {
 let host;
 let active = false;
 const voice = { synthesize: async () => Buffer.from('fixture'), transcribe: async () => 'fixture' };
 registerExternalPlatformHost({
  ctx: { effect: fn => fn() },
  extPlatforms: { attachHost: supplied => { host = supplied; } },
  gateway: {}, log() {}, fishSoulDir: 'fixture', getConfig: () => ({}), voice,
  localFishPolicy: { active: () => active }
 });
 assert.equal((await host.synthesizeVoice('fixture')).toString(), 'fixture');
 assert.equal(await host.transcribeVoice(Buffer.from('fixture')), 'fixture');
 active = true;
 assert.equal(await host.synthesizeVoice('fixture'), null);
 assert.equal(await host.transcribeVoice(Buffer.from('fixture')), '');
});

test('桌面独立会话的实际模型解析按主通道区分，QQ 活跃轮不串改桌面模型', () => {
	const config = { sessions: { desktopMemory: true }, chatModels: { private: { provider: 'synthetic', model: 'desktop-default' }, overrides: [
		{ channelId: 'private:123', provider: 'synthetic', model: 'owner-qq' }
	] } };
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		ctx: { get: () => undefined }, getConfig: () => config, log: () => {},
		bound: new Map([
			['a', { channel_id: 'dsh-local:a', workspace_path: '/synthetic/a' }],
			['b', { channel_id: 'dsh-local:b', workspace_path: '/synthetic/b' }],
			['q', { channel_id: 'private:123', workspace_path: '/synthetic/q' }]
		]),
		titleOf: (c) => c, chatForSession(id) { return this.bound.get(id); }
	});
	const agent = (id) => {
		let selected = { provider: 'synthetic', model: 'default' };
		return { id, model: { current: () => selected, select: (x) => { selected = x; } } };
	};
	const a = agent('a'), b = agent('b'), q = agent('q');
	gw.applyChatModelFor(a, 'dsh-local:a');
	gw.applyChatModelFor(b, 'dsh-local:b');
	gw.applyChatModelFor(q, 'private:123');
	assert.equal(a.model.current().model, 'desktop-default');
	assert.equal(b.model.current().model, 'desktop-default');
	assert.equal(q.model.current().model, 'owner-qq');
	gw.applyChatModelFor(q, 'dsh-local:a');
	assert.equal(q.model.current().model, 'owner-qq', '路由共用记忆不代表改主通道模型');
	assert.equal(a.model.current().model, 'desktop-default');
});
