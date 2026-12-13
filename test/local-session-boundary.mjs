import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase, listChatSessions } from '../lib/db.js';
import { sessionMethods } from '../lib/gateway-session.js';
import { dispatchMethods } from '../lib/gateway-dispatch.js';
import { ChatGateway } from '../lib/gateway.js';
import { platformOf, sessionChannelOf } from '../lib/gateway-util.js';
import { tmpHome } from './_tmp.mjs';

test('本地会话标识不会被解释成 QQ 私聊', () => {
	assert.equal(platformOf('dsh-local:sample'), 'dsh');
	assert.equal(sessionChannelOf('dsh-local:sample'), 'dsh');
	assert.equal(platformOf('private:123'), 'qq');
	assert.equal(sessionChannelOf('group:123'), 'qq-group');
});

test('创建并登记本地会话时必须指定模型，而不是使用宿主默认值', async () => {
	process.env.DSH_HOME = tmpHome('local-fish-session-');
	const db = openDatabase();
	const selection = { provider: 'test-loopback', model: 'test-fish' };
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
			modelSelection: () => assert.fail('不得查询宿主默认模型'),
			log: () => {}
		};
		const local = { channelId: 'dsh-local:sample', chatType: 'private', targetId: 'sample' };
		await assert.rejects(ctx.createSession(local, 'test-workspace'), /显式模型/);
		assert.deepEqual(calls, []);
		const agent = await ctx.createSession(local, 'test-workspace', '', { localModel: selection });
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
	assert.deepEqual(sessionMethods.allowedTools.call({}, {}, channelId), ['remember', 'recall', 'forget', 'chat_search']);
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

test('新建无需开关，但核验配置与模型，先保护记忆再挂载会话', async () => {
	process.env.DSH_HOME = tmpHome('local-fish-create-');
	const db = openDatabase();
	const events = [];
	let config = {};
	let protectedStore = false;
	let actualBaseURL = 'https://example.net/v1';
	const ctx = { get(name) {
		if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'custom', model: 'fixture' }) };
		if (name === 'sessionTitle') return { rename: async (_session, title) => events.push(['title', title]) };
		if (name === 'llm') return { listConfigurableProviders: () => [{ provider: 'custom', declared: true, settingsNs: 'fixture', settingsPath: [] }] };
		if (name === 'settings') return { describe: () => [{ ns: 'fixture', value: { baseURL: actualBaseURL, models: [{ id: 'fixture' }] } }] };
	} };
	const g = {
		...sessionMethods, ctx, db, bound: new Map(), getConfig: () => config,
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
		config = { qq: { enabled: true } };
		await assert.rejects(g.createLocalSession(), /正在用于外部渠道/);
		config.qq.enabled = false;
		await assert.rejects(g.createLocalSession(), /须使用本机 IP/);
		assert.deepEqual(events, []);
		assert.equal(protectedStore, false);
		actualBaseURL = 'http://127.0.0.1:8080/v1';
		const first = await g.createLocalSession();
		const second = await g.createLocalSession();
		assert.notEqual(first.sessionId, second.sessionId);
		assert.equal(listChatSessions(db, 'dsh').length, 2);
		assert.deepEqual(events.slice(0, 3), [
			['create', { provider: 'custom', model: 'fixture' }], ['title', '鱼 · 本地对话'], ['attach']
		]);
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
