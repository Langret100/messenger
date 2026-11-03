const fs=require('fs'),vm=require('vm'),assert=require('assert'),path=require('path');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');let clock=100000,calls=0,intervalFn=null;const listeners=new Map();
class Fixed extends Date{static now(){return clock}}
const document={visibilityState:'hidden',addEventListener:(n,f)=>listeners.set(n,f),removeEventListener:n=>listeners.delete(n)};
const M={Events:{emit(){},on(){}},Store:{get:()=>({user_id:'u'})},AuthApi:{userCommands:async()=>{calls++;return[]}},Economy:{CoinWallet:{revision:()=>0}},Features:{},Registry:{register(){}}};
const c={MiniTalk:M,MiniTalkConfig:{paths:{},firebase:{}},console,Date:Fixed,document,window:{},Map,Set,queueMicrotask,setInterval:(f,ms)=>{assert.equal(ms,30000);intervalFn=f;return 1},clearInterval:()=>intervalFn=null,localStorage:{getItem:()=>null,removeItem(){}}};vm.createContext(c);
vm.runInContext(read('js/adapters/realtime.js').replace('return{init,cleanup,','return{bindTest:(m="firebase")=>{mode=m;user={user_id:"u"}},pollTest:pollServerCommands,startTest:startServerCommandPolling,init,cleanup,'),c);
const api=M.Realtime,settle=async()=>{for(let i=0;i<8;i++)await Promise.resolve()};
(async()=>{
 api.bindTest();await api.pollTest();assert.equal(calls,1);
 clock+=30000;await api.pollTest();assert.equal(calls,1,'hidden periodic tick performed a request');
 await api.pollTest(true);assert.equal(calls,2,'immediate wakeup was throttled');
 clock+=300000;await api.pollTest();assert.equal(calls,3,'hidden safety recovery stopped');
 document.visibilityState='visible';clock+=30000;await api.pollTest();assert.equal(calls,4,'visible 30-second recovery changed');
 document.visibilityState='hidden';api.startTest();await settle();assert(listeners.has('visibilitychange'));const before=calls;document.visibilityState='visible';listeners.get('visibilitychange')();await settle();assert.equal(calls,before+1,'return to foreground did not check immediately');
 api.cleanup();assert.equal(intervalFn,null);assert.equal(listeners.size,0,'visibility listener leaked after logout');
 api.bindTest();document.visibilityState='hidden';let release;const oldApi=M.AuthApi.userCommands;M.AuthApi.userCommands=()=>{calls++;if(!release)return new Promise(r=>release=r);return Promise.resolve([])};
 const start=calls,p=api.pollTest(true);await api.pollTest(true);assert.equal(calls,start+1,'concurrent calls were not coalesced');release([]);await p;await settle();assert.equal(calls,start+2,'wakeup during a request was lost in the hidden-page throttle');M.AuthApi.userCommands=oldApi;
 api.cleanup();api.bindTest('local');await api.pollTest();const local=calls;clock+=30000;await api.pollTest();assert.equal(calls,local+1,'local mode without wakeups lost its safety polling');api.cleanup();
 vm.runInContext(read('js/features/admin.js').replace('return{id:"admin",','return{adminViewVisible,id:"admin",'),c);const admin=M.Features.Admin;
 assert(!admin.adminViewVisible({ownerDocument:{visibilityState:'hidden'}}));assert(admin.adminViewVisible({ownerDocument:{visibilityState:'visible'}}));
 assert(!read('js/features/admin.js').includes('if(!adminViewVisible(targetList))'),'coin display polling must retain its original behavior');assert(read('js/features/admin.js').includes('await loadBalances(true);applyBalances()'));assert(read('js/features/admin.js').includes('if(!adminViewVisible(section))'));
 console.log('BACKGROUND_REQUEST_BUDGET_OK hidden safety polling, immediate wakeups, foreground catch-up, cleanup, local fallback and admin popup visibility');
})().catch(e=>{console.error(e);process.exitCode=1});
