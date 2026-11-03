const fs=require('fs'),vm=require('vm'),assert=require('assert'),path=require('path');
const src=fs.readFileSync(path.join(__dirname,'../docs/apps-script/INVENTORY_RETENTION.gs'),'utf8'),DAY=86400000,clock=Date.UTC(2026,10,3),root='moaru/v3/economyRuntime';
let tree={},changedId='',omitTag=false;const props=new Map(),requests=[],triggers=[];
const copy=v=>v==null?v:JSON.parse(JSON.stringify(v)),get=p=>p.split('/').reduce((v,k)=>v?.[k],tree)??null;
function set(p,v){const a=p.split('/'),k=a.pop();let n=tree;for(const part of a)n=n[part]??={};if(v==null)delete n[k];else n[k]=copy(v)}
function response(v,code=200,headers={}){return{getResponseCode:()=>code,getContentText:()=>JSON.stringify(v),getAllHeaders:()=>headers}}
const context={console:{log(){}},Date:class extends Date{static now(){return clock}},MOARU_ECONOMY_FIREBASE_ROOT:root,moaruEconomyFirebasePath_:p=>'https://fixture.test/'+p+'.json',moaruEconomyFirebaseAccessToken_:()=> 'fixture-token',moaruEconomyFirebaseKey_:v=>Buffer.from(v).toString('base64url'),moaruEconomyFirebasePatch_:(p,v)=>set(p,{...get(p),...v}),PropertiesService:{getScriptProperties:()=>({getProperty:k=>props.get(k),setProperty:(k,v)=>props.set(k,v)})},ScriptApp:{getProjectTriggers:()=>triggers.slice(),deleteTrigger:t=>triggers.splice(triggers.indexOf(t),1),newTrigger:handler=>{const b={timeBased:()=>b,everyDays:()=>b,atHour:()=>b,create:()=>triggers.push({getHandlerFunction:()=>handler})};return b}},UrlFetchApp:{fetch:(url,o)=>{const u=new URL(url),p=u.pathname.slice(1,-5);requests.push({p,q:Object.fromEntries(u.searchParams),o});
 if(o.method==='delete'){
  assert(o.headers['if-match'],'unconditional deletion is forbidden');
  if(p.endsWith('/'+changedId)){set(p,{...get(p),usedAt:0,deliveryStatus:'requested'});return response(null,412)}
  assert.equal(o.headers['if-match'],JSON.stringify(get(p)));set(p,null);return response(null);
 }
 let v=get(p);if(u.searchParams.get('shallow'))v=Object.fromEntries(Object.keys(v||{}).map(k=>[k,true]));
 if(u.searchParams.has('orderBy')){assert.equal(JSON.parse(u.searchParams.get('orderBy')),'usedAt');const cutoff=Number(u.searchParams.get('endAt'));v=Object.fromEntries(Object.entries(v||{}).filter(([,x])=>Number(x.usedAt)>=1&&Number(x.usedAt)<=cutoff).sort((a,b)=>a[1].usedAt-b[1].usedAt).slice(0,Number(u.searchParams.get('limitToFirst'))));}
 return response(v,200,o.headers['X-Firebase-ETag']&&!omitTag?{ETag:JSON.stringify(v)}:{});
 }}};
vm.createContext(context);vm.runInContext(src,context);
function fixture(){tree={};props.clear();requests.length=0;changedId='race';omitTag=false;set(root+'/inventory/u',{unused:{id:'unused'},shipping:{id:'shipping',usedAt:clock-20*DAY,deliveryStatus:'shipping'},old:{id:'old',usedAt:clock-8*DAY,deliveryStatus:'completed',purchaseKey:'p'},edge:{id:'edge',usedAt:clock-7*DAY,deliveryStatus:'completed'},recent:{id:'recent',usedAt:clock-DAY,deliveryStatus:'completed'},changed:{id:'changed',usedAt:clock-8*DAY,deliveryCompletedAt:clock-DAY,deliveryStatus:'completed'},race:{id:'race',usedAt:clock-8*DAY,deliveryStatus:'completed'}});set(root+'/users/u/recentOps/'+Buffer.from('purchase:p').toString('base64url'),{type:'purchase',inventoryReady:false})}
fixture();const result=context.cleanupMoaruExpiredFirebaseInventory();assert.equal(result.deleted,2);assert(!get(root+'/inventory/u/old'));assert(!get(root+'/inventory/u/edge'));for(const k of ['unused','shipping','recent','changed','race'])assert(get(root+'/inventory/u/'+k),k+' was wrongly removed');assert.equal(get(root+'/users/u/recentOps/'+Buffer.from('purchase:p').toString('base64url')).inventoryReady,true);assert(requests.filter(r=>r.p===root+'/inventory').every(r=>r.q.shallow==='true'));assert(requests.filter(r=>r.p===root+'/inventory/u').every(r=>r.q.limitToFirst==='50'));
fixture();omitTag=true;assert.throws(()=>context.cleanupMoaruExpiredFirebaseInventory(),/ETAG_MISSING/);assert(get(root+'/inventory/u/old'));
tree={};props.clear();changedId='';omitTag=false;for(let i=0;i<350;i++)set(root+'/inventory/u/i'+i,{id:'i'+i,usedAt:clock-9*DAY,deliveryStatus:'completed'});assert.equal(context.cleanupMoaruExpiredFirebaseInventory().deleted,300);assert.equal(context.cleanupMoaruExpiredFirebaseInventory().deleted,50);
context.setupMoaruInventoryRetention();context.setupMoaruInventoryRetention();assert.equal(triggers.length,1,'setup duplicated the daily trigger');
console.log('INVENTORY_RETENTION_SERVER_OK expired only, active goods protected, ETag race, purchase settlement, 300-item budget, idempotent schedule');
