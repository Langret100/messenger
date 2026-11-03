const fs=require('fs'),vm=require('vm'),assert=require('assert'),path=require('path');
const source=fs.readFileSync(path.join(__dirname,'../js/economy/runtime.js'),'utf8');
const DAY=86400000,ROOT='moaru/v3/economyRuntime';let clock=Date.UTC(2026,10,2),user={user_id:'bob'},failBackup=false,backupCalls=0;
class FixedDate extends Date{static now(){return clock}}
const key=s=>Buffer.from(s).toString('base64url'),inventories={},pending={},queries=[],subscriptions=[],events=[],timers=new Map();let timerId=0;
const bob=key('bob'),ann=key('ann');inventories[bob]={oldOwned:{id:'oldOwned',createdAt:clock-400*DAY},zero:{id:'zero',usedAt:0},recent:{id:'recent',usedAt:clock-DAY},edge:{id:'edge',usedAt:clock-7*DAY},requested:{id:'requested',deliveryStatus:'requested',createdAt:clock-50*DAY}};
for(let i=0;i<2000;i++)inventories[bob]['old'+i]={id:'old'+i,usedAt:clock-100*DAY,deliveryStatus:'completed',description:'x'.repeat(1024)};
inventories[ann]={shipping:{id:'shipping',deliveryStatus:'shipping'},expired:{id:'expired',usedAt:clock-80*DAY}};
function query(p,o){queries.push({p,o});let rows=Object.entries(p.endsWith('/pending')?pending[p]||{}:inventories[p.split('/').at(-1)]||{}).map(([key,value])=>({key,value}));
 const val=r=>r.value[o.orderByChild]??null;
 rows.sort((a,b)=>(val(a)??-Infinity)-(val(b)??-Infinity)||a.key.localeCompare(b.key));
 if(o.startAt!==undefined)rows=rows.filter(r=>val(r)!==null&&val(r)>=o.startAt);
 if(o.endAt!==undefined)rows=rows.filter(r=>val(r)===null||val(r)<=o.endAt);
 if(o.limitToFirst)rows=rows.slice(0,o.limitToFirst);return rows;
}
const rt={getMode:()=> 'firebase',cloudGet:async(p,f)=>{assert(!p.includes('/inventory'),'unbounded inventory read');return f;},cloudKeys:async p=>{assert.equal(p,ROOT+'/inventory');return Object.keys(inventories)},cloudQueryChildren:async(p,o)=>query(p,o),cloudSubscribe:(p,fn,o={})=>{const sub={p,fn,o,off:false};subscriptions.push(sub);if(p.includes('/inventory/'))fn(Object.fromEntries(query(p,o).map(r=>[r.key,r.value])));return()=>sub.off=true},cloudRemove:async p=>{const parts=p.split('/'),id=parts.pop();delete pending[parts.join('/')]?.[id]}};
const c={MiniTalkConfig:{paths:{}},MiniTalk:{Economy:{},Store:{get:()=>user},Events:{on:()=>()=>{},emit:(name,value)=>events.push({name,value})},Realtime:rt,AuthApi:{economySheetSync:async()=>{backupCalls++;if(failBackup)throw Error('backup offline')}}},console:{warn(){}},Date:FixedDate,Map,Set,btoa:s=>Buffer.from(s).toString('base64'),unescape,encodeURIComponent,setTimeout:fn=>{timers.set(++timerId,fn);return timerId},clearTimeout:id=>timers.delete(id)};
vm.createContext(c);vm.runInContext(source,c);const api=c.MiniTalk.Economy.Runtime;
(async()=>{
 const [a,b]=await Promise.all([api.inventory('bob'),api.inventory('bob')]);assert.equal(queries.length,2,'concurrent reads must share the two range queries');assert.deepEqual(Array.from(a.map(i=>i.id)).sort(),['oldOwned','recent','requested','zero']);assert.equal(b.length,4);
 const originalBytes=JSON.stringify(inventories[bob]).length,visibleBytes=JSON.stringify(a).length;assert(visibleBytes<originalBytes/100,'historical payload was not excluded');
 api.start(user);await Promise.resolve();assert(api.isInventoryLive());
 const live=events.filter(e=>e.name==='economy:inventory').at(-1).value;assert.equal(Object.keys(live).length,4);assert(!live.old0);
 const invSubs=subscriptions.filter(s=>s.p.includes('/inventory/'));assert.equal(invSubs.length,2);assert(invSubs.every(s=>s.o.orderByChild==='usedAt'));assert.equal(invSubs[0].o.endAt,0);assert.equal(invSubs[1].o.startAt,clock-7*DAY);
 // Changing ownership/use moves the item between queries, then deletion removes it.
 inventories[bob].oldOwned.usedAt=clock;
 for(const sub of invSubs)sub.fn(Object.fromEntries(query(sub.p,sub.o).map(r=>[r.key,r.value])));
 assert(events.at(-1).value.oldOwned);delete inventories[bob].oldOwned;
 for(const sub of invSubs)sub.fn(Object.fromEntries(query(sub.p,sub.o).map(r=>[r.key,r.value])));
 assert(!events.at(-1).value.oldOwned);
 // Renew the server cutoff for long-running sessions; old callbacks cannot publish.
 const oldFn=invSubs[0].fn;clock+=8*DAY;const [tid,timer]=timers.entries().next().value;timers.delete(tid);timer();assert(invSubs.every(s=>s.off));
 assert(!events.at(-1).value.recent);const eventCount=events.length;oldFn({ghost:{id:'ghost'}});assert.equal(events.length,eventCount);
 api.stop();assert.equal(timers.size,0);assert(!api.isInventoryLive());
 user={user_id:'ann'};api.start(user);await Promise.resolve();assert(events.at(-1).value.shipping);assert(!events.at(-1).value.zero);const switched=events.length;oldFn({ghost:{id:'ghost'}});assert.equal(events.length,switched);api.stop();
 queries.length=0;const deliveries=await api.deliveryList();assert.deepEqual(Array.from(deliveries.map(x=>x.id)).sort(),['requested','shipping']);assert.equal(queries.length,4);assert(queries.every(q=>q.o.orderByChild==='deliveryStatus'&&q.o.startAt===q.o.endAt));
 // Backlog is streamed in bounded batches; failures preserve records and back off.
 const pendingPath=ROOT+'/users/'+bob+'/pending';pending[pendingPath]={};for(let i=0;i<61;i++)pending[pendingPath]['p'+i]={createdAt:clock+i,type:'inventory',txnId:'t'+i};
 queries.length=0;await api.flushPending('bob');assert.equal(Object.keys(pending[pendingPath]).length,0);assert.equal(backupCalls,61);assert.equal(queries.length,3);assert(queries.every(q=>q.o.limitToFirst===25));
 pending[pendingPath].retry={createdAt:clock,type:'inventory',txnId:'retry'};failBackup=true;await api.flushPending('bob');const readCount=queries.length;await api.flushPending('bob');assert.equal(queries.length,readCount);assert(pending[pendingPath].retry);
 failBackup=false;clock+=30001;await api.flushPending('bob');assert.equal(Object.keys(pending[pendingPath]).length,0);
 const rules=JSON.parse(fs.readFileSync(path.join(__dirname,'../database.rules.json'),'utf8')).rules.moaru.v3.economyRuntime;assert(rules.inventory.$userKey['.indexOn'].includes('usedAt'));assert(rules.inventory.$userKey['.indexOn'].includes('deliveryStatus'));assert(rules.users.$userKey.pending['.indexOn'].includes('createdAt'));
 console.log('ECONOMY_INVENTORY_WINDOW_OK '+originalBytes+' -> '+visibleBytes+' simulated inventory bytes; live ranges, rollover, account switch, admin queue, bounded backup');
})().catch(e=>{console.error(e);process.exitCode=1});
