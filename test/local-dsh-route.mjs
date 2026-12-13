import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireLocalDshRoute } from '../lib/local-dsh-route.js';

const selection = { provider: 'local', model: 'test-chat' };
const interfaces = { Ethernet: [{ address: '192.168.1.7', internal: false }] };

function host(baseURL, { descriptor = {}, profile = {}, omitSettings = false } = {}) {
	const llm = { listConfigurableProviders: () => [{
		provider: 'local', declared: true, settingsNs: 'llm-pi-ai',
		settingsPath: ['providers', 'local'], ...descriptor
	}] };
	const settings = { describe: (options) => {
		assert.deepEqual(options, { redactSecrets: true });
		return [{ ns: 'llm-pi-ai', value: {
			providers: { local: { baseURL, models: [{ id: 'test-chat' }], ...profile } }
		} }];
	} };
	return { get: (name) => name === 'llm' ? llm : name === 'settings' && !omitSettings ? settings : undefined };
}

test('验证已登记的本机接口，兼容回环地址和本机实际绑定地址', () => {
	for (const baseURL of ['http://127.0.0.1:8080/v1', 'http://[::1]:8080/v1', 'http://192.168.1.7:8080/v1']) {
		assert.deepEqual(requireLocalDshRoute(host(baseURL), selection, interfaces), { ...selection, baseURL });
	}
});

test('私网的另一台机器、主机名、通配地址与 URL 凭据不构成本机证明', () => {
	for (const baseURL of [
		'http://192.168.1.8:8080/v1', 'https://example.net/v1', 'http://0.0.0.0/v1',
		'http://localhost/v1', 'http://key@127.0.0.1/v1', 'http://127.0.0.1/v1?remote=1'
	]) assert.throws(() => requireLocalDshRoute(host(baseURL), selection, interfaces), /须使用本机 IP/);
});

test('名字、目录默认、本机设置缺失、环境覆盖和模型覆盖均不能绕过核验', () => {
	const local = 'http://127.0.0.1:8080/v1';
	for (const ctx of [
		host(undefined, { descriptor: { defaultBaseURL: local } }),
		host(local, { descriptor: { declared: false } }),
		host(local, { descriptor: { baseURLEnv: ['MODEL_URL'] } }),
		host(local, { omitSettings: true }),
		host(local, { profile: { models: [{ id: 'test-chat', baseURL: 'https://example.net' }] } }),
		host(local, { profile: { models: [{ id: 'different-model' }] } })
	]) assert.throws(() => requireLocalDshRoute(ctx, selection, interfaces));
});

test('本地整理失败后不请求云端默认模型，且不发送配置为云端的文本', async () => {
	const { DatabaseSync } = await import('node:sqlite');
	const { LlmRouter } = await import('../lib/llm.js');
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const calls = [];
	let baseURL = 'http://127.0.0.1:8080/v1';
	const ctx = { get(name) {
		if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'cloud', model: 'test-cloud' }) };
		if (name === 'llm') return {
			...host(baseURL).get('llm'),
			async *stream(options) {
				calls.push(options.provider);
				throw new Error('local server unavailable');
			}
		};
		return host(baseURL).get(name);
	} };
	try {
		const router = new LlmRouter({ ctx, db, getConfig: () => ({
			sessions: { localOnly: true }, models: { extract: selection }
		}), log() {} });
		assert.equal(await router.call('synthetic example', { feature: 'extract' }), null);
		assert.deepEqual(calls, ['local']);
		baseURL = 'https://example.net/v1';
		assert.equal(await router.call('synthetic example', { feature: 'extract' }), null);
		assert.deepEqual(calls, ['local']);
	} finally { db.close(); }
});

test('本地向量配置拒绝非本机地址，网络请求不得追随重定向', async (t) => {
	const { EmbeddingClient } = await import('../lib/retrieval.js');
	let redirects = [];
	t.mock.method(globalThis, 'fetch', async (_url, options) => {
		redirects.push(options.redirect);
		return { ok: true, json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }) };
	});
	const cfg = { enabled: true, localOnly: true, apiKey: 'test', model: 'test', baseURL: 'https://example.net/v1' };
	const em = new EmbeddingClient(() => cfg);
	assert.equal((await em.embedDetailed(['synthetic example'])).error, 'LOCAL_ROUTE_REQUIRED');
	assert.deepEqual(redirects, []);
	cfg.baseURL = 'http://127.0.0.1:8081/v1';
	assert.equal((await em.embedDetailed(['synthetic example'])).ok, true);
	assert.deepEqual(redirects, ['error']);
});
