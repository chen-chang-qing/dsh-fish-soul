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
	assert.equal(safe.tools.web.enabled, false);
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
