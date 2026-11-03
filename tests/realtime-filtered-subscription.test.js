const fs=require('fs'),vm=require('vm'),assert=require('assert'),path=require('path');
const calls=[],store=new Map();const data={unused:{id:'unused'},zero:{id:'zero',usedAt:0},old:{id:'old',usedAt:10},recent:{id:'recent',usedAt:100}};
class Ref{constructor(p,q={}){this.p=p;this.q=q}orderByChild(v){return new Ref(this.p,{...this.q,orderByChild:v})}startAt(v){return new Ref(this.p,{...this.q,startAt:v})}endAt(v){return new Ref(this.p,{...this.q,endAt:v})}on(type,fn,error){calls.push({type,p:this.p,q:this.q,fn,error});fn({val:()=>({recent:data.recent})})}off(type,fn){calls.push({off:true,type,q:this.q,fn})}}
const c={MiniTalk:{Events:{emit(){}}},MiniTalkConfig:{paths:{},firebase:{}},console,Date,Map,Set,localStorage:{getItem:k=>store.get(k)??null},window:{}};
vm.createContext(c);const src=fs.readFileSync(path.join(__dirname,'../js/adapters/realtime.js'),'utf8');vm.runInContext(src.replace('return{init,cleanup,','return{bindTest:dbFixture=>{db=dbFixture;mode="firebase"},init,cleanup,'),c);const api=c.MiniTalk.Realtime;
(async()=>{
 api.bindTest({ref:p=>new Ref(p)});let result;const off=api.cloudSubscribe('inventory',v=>result=v,{orderByChild:'usedAt',startAt:90});assert(result.recent);assert.equal(calls[0].q.startAt,90);assert.equal(calls[0].q.orderByChild,'usedAt');off();assert(calls.at(-1).off);
 const off2=api.cloudSubscribe('inventory',v=>result=v,{orderByChild:'usedAt',endAt:0});assert.equal(calls.at(-1).q.endAt,0);off2();
 api.bindTest(null);store.set('miniTalk.v3.data.cloud.inventory',JSON.stringify(data));const rows=await api.cloudQueryChildren('inventory',{orderByChild:'usedAt',endAt:0});assert.deepEqual(Array.from(rows.map(r=>r.key)),['unused','zero']);
 console.log('REALTIME_FILTERED_SUBSCRIPTION_OK server-side range and matching unsubscribe');
})().catch(e=>{console.error(e);process.exitCode=1});
