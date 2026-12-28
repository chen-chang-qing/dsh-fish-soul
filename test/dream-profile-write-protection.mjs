import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { openDatabase, getProfile, setProfile, getKv, setKv } from '../lib/db.js';
import { LifeEngine } from '../lib/life.js';
import { mergeProfileFields } from '../lib/soul-memory.js';

const owner = 'user:fictional-person';
const now = Date.now();

function fixture(t) {
	process.env.DSH_HOME = tmpHome('dsh-profile-protection-rebuild-');
	const db = openDatabase();
	t.after(() => db.close());
	db.prepare(`INSERT INTO memory
		(character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, evidence)
		VALUES ('feiyu', ?, 'qq-private', 'fictional-channel', 'fact', 'synthetic fact', 'synthetic fact', 2, ?, ?, 'active', 'synthetic')`)
		.run(owner, now, now);
	const logs = [];
	const prompts = [];
	const run = (reply) => {
		const life = new LifeEngine({
			db, clock: { now: () => now }, getConfig: () => ({ memory: {}, proactive: { enabled: false } }),
			callLlm: async (prompt) => { prompts.push(prompt); return JSON.stringify(await (typeof reply === 'function' ? reply() : reply)); },
			deliver: async () => { throw new Error('unexpected delivery'); }, log: (...args) => logs.push(args), persona: () => ({}),
		});
		return life.runDream(owner).then(() => {
			assert.equal(logs.filter(([level]) => level === 'error').length, 0);
			assert.equal(getKv(db, 'dream.watermark.' + owner, null) !== null, true);
		});
	};
	const read = () => getProfile(db, owner);
	const manual = (fields) => mergeProfileFields(db, owner, fields, 'user');
	const legacy = (text, locked = false) => setProfile(db, owner, { text, locked, by: locked ? 'user' : 'dream' });
	const profileLogged = () => (getKv(db, 'dream.log', []) ?? []).some(item => item.profile);
	const pending = () => db.prepare('SELECT COUNT(*) AS n FROM pending WHERE owner_id = ?').get(owner).n;
	return { db, run, read, manual, legacy, profileLogged, pending, prompts };
}

test('legacy reply without old profile creates old format', async t => {
	const f = fixture(t);
	await f.run({ profile: 'synthetic description' });
	assert.equal(f.read().text, 'synthetic description');
	assert(f.profileLogged());
});
test('old unlocked text may be replaced by old format', async t => {
	const f = fixture(t); f.legacy('old synthetic description');
	await f.run({ profile: 'new synthetic description' });
	assert.equal(f.read().text, 'new synthetic description');
	assert(f.profileLogged());
});
test('manual structured field never downgraded by legacy reply', async t => {
	const f = fixture(t); f.manual({ call: 'manual label' }); const old = f.read();
	await f.run({ profile: 'wrong replacement' });
	assert.deepEqual(f.read(), old);
	assert(!f.profileLogged());
});
test('unlocked structured data never downgraded by legacy reply', async t => {
	const f = fixture(t); mergeProfileFields(f.db, owner, { city: 'synthetic city' }); const old = f.read();
	await f.run({ profile: 'wrong representation' });
	assert.deepEqual(f.read(), old);
	assert(!f.profileLogged());
});
test('even empty structured fields protect the representation', async t => {
	const f = fixture(t); f.legacy('synthetic text');
	setKv(f.db, 'profile.' + owner, { ...f.read(), fields: {}, lockedFields: [] });
	const old = f.read();
	await f.run({ profile: 'wrong representation' }); assert.deepEqual(f.read(), old);
});
test('legacy record with field locks never loses them', async t => {
	const f = fixture(t); f.legacy('synthetic text');
	setKv(f.db, 'profile.' + owner, { ...f.read(), lockedFields: ['call'] });
	const old = f.read();
	await f.run({ profile: 'wrong representation' }); assert.deepEqual(f.read(), old);
});
test('model response after whole-record lock cannot replace with legacy', async t => {
	const f = fixture(t); f.legacy('old description');
	await f.run(async () => { f.legacy('new manual description', true); return { profile: 'late stale result' }; });
	assert.equal(f.read().text, 'new manual description'); assert.equal(f.read().locked, true); assert(!f.profileLogged());
});
test('model response after whole-record lock cannot update fields', async t => {
	const f = fixture(t); f.legacy('old description');
	await f.run(async () => { f.legacy('new manual description', true); return { profileFields: { city: 'late stale' } }; });
	assert.equal(f.read().text, 'new manual description'); assert.equal(f.read().locked, true); assert(!f.profileLogged());
});
test('late structured response preserves most recent field locks', async t => {
	const f = fixture(t); f.manual({ call: 'initial' });
	await f.run(async () => { f.manual({ city: 'new manual city' }); return { profileFields: { call: 'wrong', city: 'wrong', likes: 'synthetic food' } }; });
	assert.deepEqual(f.read().fields, { call: 'initial', city: 'new manual city', likes: 'synthetic food' });
	assert.deepEqual(f.read().lockedFields.sort(), ['call', 'city']); assert(f.profileLogged());
});
test('old-format record can upgrade to structure when unlocked', async t => {
	const f = fixture(t); f.legacy('old description');
	await f.run({ profileFields: { city: 'synthetic city' } });
	assert.equal(f.read().fields.city, 'synthetic city'); assert(f.profileLogged());
});
test('normal structured merge preserves manual and unknown fields', async t => {
	const f = fixture(t); f.manual({ call: 'manual' }); mergeProfileFields(f.db, owner, { city: 'old city', likes: 'old food' });
	await f.run({ profileFields: { call: 'wrong', city: 'new city', likes: '不知道' } });
	assert.deepEqual(f.read().fields, { call: 'manual', city: 'new city', likes: 'old food' }); assert(f.profileLogged());
});
test('locked record ignores legacy response but other memory work completes', async t => {
	const f = fixture(t); f.legacy('locked description', true); const old = f.read();
	const source = f.db.prepare('SELECT id FROM memory WHERE owner_id = ?').get(owner).id;
	await f.run({ profile: 'unrequested', missedPending: [{ dueInHours: 1, reason: 'synthetic reminder', source }] });
	assert.deepEqual(f.read(), old); assert.equal(f.pending(), 1); assert(!f.profileLogged());
});
test('unchanged legacy result does not log a write', async t => {
	const f = fixture(t); f.legacy('same synthetic text');
	const old = f.read();
	await f.run({ profile: 'same synthetic text' });
	assert.deepEqual(f.read(), old); assert(!f.profileLogged());
});

// v0.20.12: keep the upstream Dream expiry guard even while protecting the
// profile write. Expired active rows may not yet have been archived by tick.
test('expired temporary memory stays outside Dream input while profile lock is preserved', async t => {
	const f = fixture(t); f.manual({ call: 'manual synthetic label' });
	const seed = f.db.prepare(`INSERT INTO memory
		(character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at, updated_at, status, evidence, expires_at)
		VALUES ('feiyu', ?, 'qq-private', 'fictional-channel', 'fact', ?, 'synthetic', 4, ?, ?, 'active', 'synthetic', ?)`);
	seed.run(owner, 'EXPIRED_SYNTHETIC_MARKER', now - 100, now - 100, now);
	seed.run(owner, 'VALID_SYNTHETIC_MARKER', now - 100, now - 100, now + 1000);
	await f.run({ profile: 'wrong legacy replacement' });
	assert.match(f.prompts[0], /VALID_SYNTHETIC_MARKER/);
	assert.doesNotMatch(f.prompts[0], /EXPIRED_SYNTHETIC_MARKER/);
	assert.equal(f.read().fields.call, 'manual synthetic label');
	assert(!f.profileLogged());
});
