import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { installSmokeNetwork } from './_smoke-network.js';
const guard = installSmokeNetwork();
const { openDatabase, getKv } = await import('../lib/db.js');
const { LifeEngine } = await import('../lib/life.js');
const { archiveExpiredMemories } = await import('../lib/soul-memory.js');

const owner = 'user:fictional-expiry-owner';
const start = Date.parse('2030-01-01T00:00:00Z');
const expiry = start + 1000;
const cases = [
 { name: 'returns one ms before expiry', at: expiry-1, expected: 1 },
 { name: 'returns at expiry before archival', at: expiry, expected: 0 },
 { name: 'returns after expiry and archival', at: expiry+1, archive: true, expected: 0 },
 { name: 'indefinite source remains eligible', at: expiry+10, noExpiry: true, expected: 1 },
 { name: 'wrong owner', at: expiry-1, sourceOwner: 'user:other-fictional', expected: 0 },
 { name: 'already archived source', at: expiry-1, status: 'archived', validTo: start-1, expected: 0 },
 { name: 'active source with valid_to', at: expiry-1, validTo: start-1, expected: 0 },
 { name: 'wrong character', at: expiry-1, character: 'other-fictional-character', expected: 0 },
 { name: 'already outdated source', at: expiry-1, status: 'outdated', expected: 0 },
];
for (const c of cases) test(c.name, async t => {
 process.env.DSH_HOME = tmpHome('dsh-dream-pending-source-expiry-');
 const db = openDatabase();
 t.after(() => db.close());
 let now = start, alarmCalls = 0, deliveries = 0, entered = 0;
 let modelResolve;
 const model = new Promise(r => { modelResolve = r; });
 const seed = db.prepare(`INSERT INTO memory
     (character_id, owner_id, channel, channel_id, kind, content, keywords, importance, created_at,updated_at,status,evidence, expires_at,valid_to)
     VALUES (?,?,'qq-private','fictional-channel','fact',?,'synthetic',4,?,? ,?,'synthetic',?,?)`);
 // Keep Dream runnable even when the model invents an ineligible source.
 seed.run('feiyu', owner, 'anchor for Dream', start, start, 'active', null, null);
 const source = Number(seed.run(c.character ?? 'feiyu', c.sourceOwner ?? owner, 'SYNTHETIC_DEADLINE_MARKER', start, start, c.status ?? 'active', c.noExpiry ? null : expiry,c.validTo ?? null).lastInsertRowid);
 db.prepare(`INSERT INTO pending (character_id,owner_id,channel,channel_id,due_at,reason,status,created_at,origin)
     VALUES ('feiyu',?,'qq-private','fictional-channel',?,'existing synthetic reminder','pending',?,'dream')`).run(owner,start+7200000,start);
 const readOld = () => db.prepare("SELECT * FROM pending WHERE reason='existing synthetic reminder'").all();
 const old = readOld();
 let prompt;
 const logs = [];
 const life = new LifeEngine({db,clock:{now:()=>now},getConfig:()=>({memory:{},proactive:{enabled:false}}),
  callLlm:async p=>{entered++;prompt=p;return await model;},
  deliver:async()=>{deliveries++;throw Error('unexpected delivery');},log:(...args)=>logs.push(args),persona:()=>({})});
 life.armPendingAlarm=()=>{alarmCalls++};
 const run = life.runDream(owner);
 assert.equal(entered,1);
 const ineligibleInitially = Boolean(c.character || c.sourceOwner || c.status || c.validTo);
 assert.equal(prompt.includes('SYNTHETIC_DEADLINE_MARKER'),!ineligibleInitially);
 now=c.at;
 if(c.archive) assert.equal(archiveExpiredMemories(db,now).archived,1);
 const state=db.prepare('SELECT status,valid_to,expires_at FROM memory WHERE id=?').get(source);
 modelResolve(JSON.stringify({missedPending:[{dueInHours:1,reason:'new synthetic reminder',source}]}));
 await run;
 const fresh=db.prepare("SELECT owner_id,channel,channel_id,origin,status,due_at,created_at FROM pending WHERE reason='new synthetic reminder'").all();
 assert.deepEqual(readOld(),old);
 assert.equal(deliveries,0);
 assert.equal(logs.filter(([l])=>l==='error').length,0);
 assert.notEqual(getKv(db,'dream.watermark.'+owner,null),null);
 console.log(JSON.stringify({case:c.name,state,newPending:fresh.length,alarmCalls,existingUnchanged:true,deliveries,expected:c.expected}));
 assert.equal(fresh.length,c.expected);
 assert.equal(alarmCalls,c.expected);
 if(c.expected) assert.deepEqual({...fresh[0]},{owner_id:owner,channel:'qq-private',channel_id:'fictional-channel',origin:'dream',status:'pending',due_at:now+3600000,created_at:now});
});
test.after(()=>guard.assertNoUnexpectedNetwork());
