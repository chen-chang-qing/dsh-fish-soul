import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { LlmRouter } from '../lib/llm.js';
import { EmbeddingClient } from '../lib/retrieval.js';

test('automatic extraction uses the selected feature model and original host fallback', async () => {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const calls = [];
	const models = { extract: { provider: 'feature-cloud', model: 'extract' } };
	const getConfig = () => ({ sessions: { localOnly: true, desktopMemory: true }, models });
	const ctx = { get(name) {
		if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'host-cloud', model: 'default' }) };
		if (name !== 'llm') return undefined;
		return {
			listProviders: () => [{ id: 'feature-cloud' }, { id: 'host-cloud' }],
			async *stream(options) {
				calls.push([options.provider, options.model]);
				if (options.provider === 'feature-cloud') throw new Error('fixture model disconnected');
				yield { type: 'text-delta', text: '由宿主默认模型处理' };
			}
		};
	} };
	try {
		const router = new LlmRouter({ ctx, db, getConfig, log() {} });
		assert.equal(await router.call('synthetic only', { feature: 'extract' }), '由宿主默认模型处理');
		assert.deepEqual(calls, [['feature-cloud', 'extract'], ['host-cloud', 'default']]);
	} finally { db.close(); }
});

test('embedding accepts the configured cloud or loopback endpoint without rewriting it', async (t) => {
	const requests = [];
	t.mock.method(globalThis, 'fetch', async (url) => {
		requests.push(url);
		return { ok: true, json: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }) };
	});
	const cfg = { enabled: true, localOnly: true, apiKey: 'test', model: 'test', baseURL: 'https://embed.example.test/v1' };
	const client = new EmbeddingClient(() => cfg);
	assert.equal((await client.embedDetailed(['synthetic only'])).ok, true);
	cfg.baseURL = 'http://127.0.0.1:8081/v1';
	assert.equal((await client.embedDetailed(['synthetic only'])).ok, true);
	assert.deepEqual(requests, ['https://embed.example.test/v1/embeddings', 'http://127.0.0.1:8081/v1/embeddings']);
});
