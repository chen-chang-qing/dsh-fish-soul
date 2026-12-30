import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpHome } from './_tmp.mjs';
import { installSmokeNetwork } from './_smoke-network.js';
const guard = installSmokeNetwork();
const { openDatabase } = await import('../lib/db.js');
const { ChatDigester, insertMemory, memoryExpirationAt, archiveExpiredMemories } = await import('../lib/soul-memory.js');
const { recallSync } = await import('../lib/retrieval.js');

const owner = 'user:fictional-owner';
const channel = 'private:fictional-channel';
const date = '2030-01-02';
const expiry = Date.parse('2030-01-02T16:00:00Z');
const day = 86400000;
const content = '实验期间晚上十点之前不要发送语音提醒';
const record = (extra = {}) => ({ who: '虚构主人', kind: 'fact', content, importance: 2, expiresAt: date, ...extra });

function fixture(t, initial = expiry - 1) {
 process.env.DSH_HOME = tmpHome('dsh-digest-expiry-fix-');
 const db = openDatabase();
 t.after(() => db.close());
 let now = initial;
 const queued = [];
 const worker = { enqueueRealtime: (id, text) => queued.push({ id, text }) };
 const seed = (extra = {}, at = expiry-day) => insertMemory(db, null, {
   ownerId: owner, channel: 'qq-private', channelId: channel, kind: 'fact', content, importance: 2, ...extra
 }, at);
 const row = id => db.prepare('SELECT * FROM memory WHERE id=?').get(id);
 const rows = () => db.prepare("SELECT * FROM memory WHERE owner_id=? AND kind='fact' ORDER BY id").all(owner);
 const vec = id => db.prepare('SELECT * FROM vec WHERE memory_id=?').get(id);
 const addVector = id => db.prepare("INSERT INTO vec(memory_id,model_id,dim,generation_id,blob) VALUES (?,'fictional',1,1,x'00000000')").run(id);
 const recall = (query=content, at=now) => recallSync({db,clock:{now:()=>at},config:{topK:20},characterId:'feiyu',ownerId:owner,query,vec:null});
 const run = (reply, { channelId=channel, known=[], speakerLines=[] }={}) => {
   const dig = new ChatDigester({db,clock:{now:()=>now},personaName:()=> '鱼',worker,
     related:async oid=>oid===owner?known:[],callLlm:async prompt=>JSON.stringify(await (typeof reply==='function'?reply(prompt):reply))});
   return dig.run(channelId,[{who:'虚构主人',ownerId:owner,text:content,self:false},...speakerLines]);
 };
 return {db,seed,row,rows,vec,addVector,recall,run,queued,setNow:value=>{now=value},now:()=>now};
}
function archived(f,row,cutoff=expiry) {
 assert.equal(row.status,'archived'); assert.equal(row.expires_at,cutoff);
 assert.equal(row.valid_to,f.now()); assert.equal(row.created_at,f.now()); assert.equal(row.updated_at,f.now());
 assert(!f.queued.some(q=>q.id===row.id)); assert(!f.recall(row.content).some(r=>r.id===row.id));
 assert.equal(f.vec(row.id),undefined);
}
function active(f,row,cutoff) {
 assert.equal(row.status,'active'); assert.equal(row.valid_to,null); assert.equal(row.expires_at,cutoff);
 assert(f.queued.some(q=>q.id===row.id)); assert(f.recall(row.content).some(r=>r.id===row.id));
}
test('first extraction one millisecond before expiry is valid',async t=>{
 const f=fixture(t); await f.run({memories:[record()]});
 assert.equal(f.rows().length,1); const row=f.rows()[0]; active(f,row,expiry);
 assert(!f.recall(content,expiry).some(r=>r.id===row.id));
});
for (const [name,at] of [['exact expiry',expiry],['offline one hour later',expiry+3600000]]) test(name,async t=>{
 const f=fixture(t,at); await f.run({memories:[record()]});
 assert.equal(f.rows().length,1); archived(f,f.rows()[0]); assert.equal(f.queued.length,0);
});
test('explicit indefinite preference remains active without cutoff',async t=>{
 const f=fixture(t,expiry+3600000); await f.run({memories:[record({expiresAt:null})]});
 assert.equal(f.rows().length,1); active(f,f.rows()[0],null);
});
test('temporary same-meaning valid extraction never shortens an indefinite preference',async t=>{
 const f=fixture(t); const id=f.seed(); await f.run({memories:[record()]});
 assert.equal(f.rows().length,1); assert.equal(f.row(id).expires_at,null);
 assert.equal(archiveExpiredMemories(f.db,expiry+day).archived,0); assert.equal(f.row(id).status,'active');
});
test('valid finite preference can be explicitly extended',async t=>{
 const f=fixture(t); const id=f.seed({expiresAt:expiry});
 await f.run({memories:[record({expiresAt:'2030-01-03'})]});
 assert.equal(f.rows().length,1); assert.equal(f.row(id).expires_at,expiry+day);
});
test('expired replacement retains old current row and vector in full',async t=>{
 const f=fixture(t,expiry); const id=f.seed({content:'长期习惯每天傍晚发送一条文字提醒'}); f.addVector(id);
 const previous=f.row(id), vector=f.vec(id);
 const r=await f.run({memories:[record({replaces:id})]},{known:[previous]});
 assert.deepEqual(f.row(id),previous); assert.deepEqual(f.vec(id),vector); assert.equal(r.replaced,0);
 const history=f.rows().find(row=>row.id!==id); assert(history); archived(f,history);
});
test('weekly source remains indefinite and summary unchanged',async t=>{
 const f=fixture(t); const id=f.seed(); const summary=f.seed({kind:'weekly',content:'本周摘要'});
 f.db.prepare('INSERT INTO weekly_source(summary_id,source_id) VALUES (?,?)').run(summary,id);
 f.addVector(summary); const before=f.row(summary), vector=f.vec(summary);
 await f.run({memories:[record()]});
 assert.equal(f.row(id).expires_at,null); assert.deepEqual(f.row(summary),before); assert.deepEqual(f.vec(summary),vector);
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM weekly_source WHERE source_id=?').get(id).n,1);
});
test('model result crosses deadline while pending',async t=>{
 const f=fixture(t); let entered, finish;
 const started=new Promise(r=>entered=r), reply=new Promise(r=>finish=r);
 const run=f.run(async prompt=>{assert.match(prompt,/虚构主人/);entered();return await reply;});
 await started; f.setNow(expiry); finish({memories:[record()]}); await run;
 assert.equal(f.rows().length,1); archived(f,f.rows()[0]);
});
test('repeated same expired extraction is one historical record, distinct cutoff is separate',async t=>{
 const f=fixture(t,expiry+2*day);
 await f.run({memories:[record()]}); assert.equal(f.rows().length,1); archived(f,f.rows()[0]);
 const before=f.rows()[0]; await f.run({memories:[record()]}); assert.deepEqual(f.rows(),[before]);
 await f.run({memories:[record({expiresAt:'2030-01-03'})]});
 assert.equal(f.rows().length,2); archived(f,f.rows()[1],expiry+day); assert.equal(f.queued.length,0);
});
test('expired same-meaning extraction must not touch stable existing row and vector',async t=>{
 const f=fixture(t,expiry); const id=f.seed(); f.addVector(id); const previous=f.row(id), vector=f.vec(id);
 await f.run({memories:[record({importance:5})]});
 assert.deepEqual(f.row(id),previous); assert.deepEqual(f.vec(id),vector);
 assert.equal(f.rows().length,2); archived(f,f.rows()[1]);
});
test('historical dedupe respects channel, visibility and about',async t=>{
 const f=fixture(t,expiry+1);
 await f.run({memories:[record()]});
 await f.run({memories:[record()]},{channelId:'private:other-channel'});
 await f.run({memories:[record({private:true})]});
 await f.run({memories:[record({about:'虚构朋友'})]},{speakerLines:[{who:'虚构朋友',ownerId:'user:fictional-friend',text:'在场的虚构说话人',self:false}]});
 assert.equal(f.rows().length,4); assert.equal(f.queued.length,0);
 for(const row of f.rows()) archived(f,row);
 assert.equal(new Set(f.rows().map(r=>JSON.stringify([r.channel_id,r.visibility,r.about]))).size,4);
});
test('missing, null, invalid date preserves existing finite expiry',async t=>{
 const f=fixture(t); const id=f.seed({expiresAt:expiry});
 for (const expiresAt of [undefined,null,'2030-02-30']) {
   await f.run({memories:[record({expiresAt})]});
   assert.equal(f.row(id).expires_at,expiry);
 }
});
test('same-batch expired and permanent same-meaning records can coexist',async t=>{
 const f=fixture(t,expiry+1);
 await f.run({memories:[record(),record({expiresAt:null})]});
 const [history,current]=f.rows(); assert.equal(f.rows().length,2);
 archived(f,history); active(f,current,null);
});
test('mixed round retains independent explicit outdated behavior',async t=>{
 const f=fixture(t,expiry+1); const id=f.seed({content:'旧的旅行安排已取消'}); f.addVector(id);
 const r=await f.run({memories:[record()],outdated:[{id,reason:'明确取消旅行安排'}]},{known:[f.row(id)]});
 assert.equal(r.outdated,1); assert.equal(f.row(id).status,'outdated'); assert.equal(f.vec(id),undefined);
 archived(f,f.rows().find(row=>row.id!==id));
});
test('do not resurrect a rejected same-meaning history',async t=>{
 const f=fixture(t,expiry); const id=f.seed(); f.db.prepare("UPDATE memory SET status='archived', valid_to=?, updated_at=? WHERE id=?").run(expiry-1,expiry-1,id);
 const before=f.row(id); const r=await f.run({memories:[record()]}); assert.equal(r.tombstoneSkipped,1); assert.deepEqual(f.rows(),[before]); assert.equal(f.queued.length,0);
});
test('existing date helper and other insertMemory callers preserve their contracts', async t=>{
 const f=fixture(t,expiry+1);
 assert.equal(memoryExpirationAt(date,expiry),null); assert.equal(memoryExpirationAt(date),expiry);
 const id=f.seed({expiresAt:expiry},expiry+1);
 assert.equal(f.row(id).status,'active');assert.equal(f.row(id).expires_at,null);
});
test.after(()=>guard.assertNoUnexpectedNetwork());
