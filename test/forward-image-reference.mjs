import assert from 'node:assert/strict';
import test from 'node:test';
import { forwardLines, FORWARD_MARK } from '../lib/behavior.js';
import { ChatGateway } from '../lib/gateway.js';
const image = (n) => ({ type: 'image', data: { url: 'https://example.invalid/' + n + '.jpg' } });
const txt = (text)=>({type:'text',data:{text}});
const node = (...content)=>({ sender:{nickname:'fixture'}, content });
const msg = (data, text = FORWARD_MARK, images = [], messageId = 'm')=>({
 channelId:'group:fixture', chatType:'group', userId:'u', nickname:'fixture', text, images,
 forwards:data.map((content,i)=>({id:String(i),content})), messageId,timeMs:Date.now()
});
const gateway = ()=>Object.assign(Object.create(ChatGateway.prototype), {
 backlog:new Map(), channel:{connected:true,call:async()=>null},
 getConfig:()=>({behavior:{forward:{enabled:true,maxLines:15}}}), masterQqSafe:()=>'', log(){},
});
test('image after an 80-character boundary is not an orphan; partial marker is removed',()=>{
 const a=forwardLines([node(txt('a'.repeat(90)),image(0))]);
 assert.equal(a.images.length,0); assert.equal(a.lines[0], 'fixture：'+'a'.repeat(80));
 const b=forwardLines([node(txt('a'.repeat(76)),image(0))]);
 assert.equal(b.images.length,1); assert.ok(b.lines[0].endsWith('【图1】'));
 const c=forwardLines([node(txt('a'.repeat(77)),image(0))]);
 assert.equal(c.images.length,0); assert.equal(c.lines[0], 'fixture：'+'a'.repeat(77));
});
test('line limit and image limit keep contiguous references and describe omitted images',()=>{
 const byLine=forwardLines([node(txt('abc'),image(0)),node(txt('def'),image(1))],{maxLines:1});
 assert.equal(byLine.images.length,1); assert.ok(byLine.lines[0].endsWith('【图1】')); assert.ok(byLine.lines[1].includes('还有 1 条'));
 const byImage=forwardLines([node(image(0),image(1))],{maxImages:1,imgBase:2});
 assert.equal(byImage.images.length,1); assert.ok(byImage.lines[0].includes('【图3】')); assert.ok(byImage.lines[0].includes('【图片未选入】')); assert.ok(!byImage.lines[0].includes('【图4】'));
});
test('missing URL/file does not consume numbering; typed lookalike stays user text',()=>{
 const a=forwardLines([node(txt('【图1】'),{type:'image',data:{}},image(1))]);
 assert.equal(a.images.length,1); assert.ok(a.lines[0].includes('〔图1〕')); assert.ok(a.lines[0].includes('【图片未取得】')); assert.ok(a.lines[0].endsWith('【图1】'));
});
test('partial forward failure leaves its own placeholder and subsequent success in correct slot',async()=>{
 const gw=gateway(); const m=msg([null,[node(txt('second'),image(1))]],'first:'+FORWARD_MARK+' second:'+FORWARD_MARK);
 await gw.expandForwards(m); assert.equal(m.images.length,1); assert.ok(m.text.startsWith('first:'+FORWARD_MARK+' second:')); assert.ok(m.text.endsWith('fixture：second【图1】\n】'));
 const first=m.text; await gw.expandForwards(m); assert.equal(m.text,first); assert.equal(m.images.length,1);
});
test('complete forward failure never fabricates image or text',async()=>{
 const gw=gateway(); const m=msg([null,null],FORWARD_MARK+' '+FORWARD_MARK);
 await gw.expandForwards(m); assert.equal(m.text,FORWARD_MARK+' '+FORWARD_MARK); assert.equal(m.images.length,0);
});
test('mixed ordinary image and multiple forwards maintain original indices and backlog remapping',async()=>{
 const gw=gateway();const m=msg([[node(txt('one'),image(1))],[node(txt('two'),image(2))]],'【图片】'+FORWARD_MARK+' '+FORWARD_MARK,[{url:'https://example.invalid/0.jpg'}]);
 await gw.expandForwards(m); assert.equal(m.images.length,3); assert.ok(m.text.includes('one【图2】')); assert.ok(m.text.includes('two【图3】'));
 gw.pushBacklog(m);const r=gw.takeBacklog(m.channelId,new Set());
 assert.deepEqual(r.images.map(x=>x.img.url),['https://example.invalid/1.jpg','https://example.invalid/2.jpg']);
 assert.ok(r.lines[0].includes('one【图1（候选）】')); assert.ok(r.lines[0].includes('two【图2（候选）】')); assert.ok(r.lines[0].includes('【图片】'));
});
test('four forwarded images become only the last two backlog candidates with exact references',async()=>{
 const gw=gateway();const m=msg([[0,1,2,3].map(i=>node(txt('text'+i),image(i)))]);
 await gw.expandForwards(m);gw.pushBacklog(m);const r=gw.takeBacklog(m.channelId,new Set());
 assert.deepEqual(r.images.map(x=>x.img.url),['https://example.invalid/2.jpg','https://example.invalid/3.jpg']);
 assert.ok(r.lines[0].includes('text0【图片未选入】'));assert.ok(r.lines[0].includes('text1【图片未选入】'));
 assert.ok(r.lines[0].includes('text2【图1（候选）】')); assert.ok(r.lines[0].includes('text3【图2（候选）】'));
});
test('backlog labels across messages use per-message source position, while ordinary image behavior remains',async()=>{
 const gw=gateway();const a=msg([[node(txt('older'),image(0)),node(txt('newer'),image(1))]],FORWARD_MARK,[],'first');
 await gw.expandForwards(a);gw.pushBacklog(a);
 const b=msg([],'【图片】',[{url:'https://example.invalid/2.jpg'}],'second');gw.pushBacklog(b);
 const r=gw.takeBacklog(a.channelId,new Set());
 assert.deepEqual(r.images.map(x=>x.img.url),['https://example.invalid/1.jpg','https://example.invalid/2.jpg']);
 assert.ok(r.lines[0].includes('older【图片未选入】')); assert.ok(r.lines[0].includes('newer【图1（候选）】')); assert.ok(r.lines[1].includes('【图2在下面】'));
});
test('backlog character cap does not keep a forwarded image with no complete reference',async()=>{
 const gw=gateway();const m=msg([[node(txt('late'),image(1))]],'a'.repeat(1999)+FORWARD_MARK);
 await gw.expandForwards(m);assert.equal(m.images.length,1);gw.pushBacklog(m);
 const r=gw.takeBacklog(m.channelId,new Set());
 assert.equal(r.images.length,0);
});
test('an omitted early image does not consume numbering on the next kept line',()=>{
 const r=forwardLines([node(txt('a'.repeat(90)),image(0)),node(txt('kept'),image(1))],{maxImages:1});
 assert.equal(r.images.length,1); assert.equal(r.images[0].url,'https://example.invalid/1.jpg');
 assert.ok(r.lines[1].endsWith('kept【图1】')); assert.ok(!r.lines[0].includes('【图'));
});
test('a partially clipped backlog reference never becomes an image candidate',async()=>{
 const gw=gateway();const probe=msg([[node(txt('edge'),image(1))]]);
 await gw.expandForwards(probe);const marker=probe.text.indexOf('【图1】');
 // Put the prefix into the inbound message before expansion, as the gateway does in production.
 const m=msg([[node(txt('edge'),image(1))]],'a'.repeat(2000-marker-2)+FORWARD_MARK);
 await gw.expandForwards(m);gw.pushBacklog(m);const r=gw.takeBacklog(m.channelId,new Set());
 assert.equal(r.images.length,0);assert.ok(!r.lines[0].endsWith('【图'));
});

import {normalizeMessageEvent} from '../lib/channels/onebot.js';
function qqEvent(content, nickname='fixture') {
 return normalizeMessageEvent({post_type:'message',message_type:'group',group_id:9001,user_id:10001,message_id:'normalized',sender:{nickname},message:content});
}
test('normalized ordinary user text and nickname lookalikes remain literal; ordinary backlog text is never remapped',()=>{
 const gw=gateway(); const ordinary=qqEvent([txt('普通【图1】')],'【图1】');
 gw.pushBacklog(ordinary); const a=gw.takeBacklog(ordinary.channelId,new Set());
 assert.deepEqual(a.lines,['〔图1〕：普通〔图1〕']);
 // A nonstandard OneBot segment is normalized via the existing unknown-message fallback.
 const unknown=qqEvent([{type:'图1',data:{}}]); assert.equal(unknown.text,'【图1】');
 gw.pushBacklog(unknown); const b=gw.takeBacklog(unknown.channelId,new Set());
 assert.deepEqual(b.lines,['fixture：【图1】']); assert.deepEqual(b.images,[]);
 // The backlog entry point must also preserve ordinary text from callers that already supply normalized content.
 const plain=msg([],'普通【图1】');gw.pushBacklog(plain);
 const c=gw.takeBacklog(plain.channelId,new Set());assert.deepEqual(c.lines,['fixture：普通【图1】']);
});
test('outer OneBot marker lookalike cannot rescue a clipped real forwarded image',async()=>{
 const gw=gateway(); const m=qqEvent([{type:'图1',data:{}},txt('a'.repeat(1990)),{type:'forward',data:{content:[node(txt('late'),image(1))]}}],'【图1】');
 assert.ok(m.text.startsWith('【图1】')); await gw.expandForwards(m); assert.equal(m.images.length,1); assert.ok(m.text.includes('late【图1】'));
 gw.pushBacklog(m); const r=gw.takeBacklog(m.channelId,new Set());
 assert.equal(r.images.length,0); assert.ok(r.lines[0].startsWith('〔图1〕：【图1】')); assert.ok(!r.lines[0].includes('候选'));
});
test('outer lookalike stays literal when the real forwarded candidate survives too',async()=>{
 const gw=gateway();const m=qqEvent([{type:'图1',data:{}},{type:'forward',data:{content:[node(txt('real'),image(1))]}}]);
 await gw.expandForwards(m);gw.pushBacklog(m);const r=gw.takeBacklog(m.channelId,new Set());
 assert.equal(r.images.length,1);assert.ok(r.lines[0].startsWith('fixture：【图1】'));assert.ok(r.lines[0].includes('real【图1（候选）】'));
});

test('if earlier generated offsets no longer match text, do not infer a candidate from a lookalike elsewhere',async()=>{
 const gw=gateway();const m=msg([[node(txt('edge'),image(1))]]);
 await gw.expandForwards(m);m.text='modified 【图1】'+m.text;
 gw.pushBacklog(m);const r=gw.takeBacklog(m.channelId,new Set());
 assert.equal(r.images.length,0);assert.ok(r.lines[0].includes('modified 【图1】'));assert.ok(!r.lines[0].includes('候选'));
});
