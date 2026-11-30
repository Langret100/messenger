const fs=require('fs'),vm=require('vm'),assert=require('node:assert/strict');
const read=p=>fs.readFileSync(p,'utf8');
const source=read('docs/apps-script/coin-shopping-extension.gs');
let rows=[['u1','id','pw','학생'],['u2','id2','pw2','학생2']],reads=0,cacheGets=0,cachePuts=0,storedCache=JSON.stringify([{user_id:'u1',nickname:'학생'},{user_id:'u2',nickname:'학생2'}]),sheetFail=false,cacheFail=false;
const gs={console,LOGIN_SHEET:'로그인',CacheService:{getScriptCache:()=>({get(){cacheGets++;return storedCache},put(k,v){cachePuts++;if(cacheFail)throw Error('cache failure');storedCache=v}})},getSheet_:()=>({getLastRow(){if(sheetFail)throw Error('sheet failure');return rows.length+1},getRange(a,b,n,m){assert.deepEqual([a,b,n,m],[2,1,rows.length,4]);reads++;return{getValues:()=>rows}}}),shopJson_:v=>v};
vm.createContext(gs);vm.runInContext(source,gs);gs.shopJson_=v=>v;
function query(user_id,verify_login='1'){return gs.handleUserDirectory({parameter:{user_id,verify_login}})}
assert.equal(query('u1').verified_user_id,'u1');assert.equal(reads,1);assert.equal(cacheGets,0);assert(!JSON.stringify(query('u1')).includes('pw'));
rows=rows.slice(1);storedCache=JSON.stringify([{user_id:'u1',nickname:'학생'}]);assert.equal(query('u1').error,'ACCOUNT_NOT_FOUND');assert.equal(cacheGets,0);assert.equal(query('u1').error,'ACCOUNT_NOT_FOUND');assert.equal(query('u2').ok,true);
const before=reads;assert.equal(query('u2','').ok,true);assert.equal(reads,before);assert.equal(cacheGets,1);
cacheFail=true;assert.equal(query('u2').ok,true);cacheFail=false;sheetFail=true;assert.throws(()=>query('u2'),/sheet failure/);sheetFail=false;
rows=[];assert.equal(query('u2').error,'ACCOUNT_NOT_FOUND');rows=[['u1','id','pw','학생'],['u2','id2','pw2','학생2']];
async function scenario(kind){
  const old={user_id:'u1',username:'id',nickname:'학생',notebookSession:'session',notebookRefresh:'refresh'};
  let saved=kind==='fresh'||kind==='signup'?null:{...old},last='id',calls=[],success=0,events=[],state={},now=Date.now();
  const controls={};for(const id of ['authMessage','authForm','loginAction','signupToggle','guestAction','authId','authPw','authNick','nickField'])controls['#'+id]={value:'',textContent:'',placeholder:'',classList:{toggle(){}},focus(){},addEventListener(e,fn){this[e]=fn}};
  const host={classList:{remove(){}},querySelector:id=>controls[id]||null,innerHTML:''};
  const MiniTalk={Features:{},UI:{Shell:{setAuthMode(){},beginLoading:()=>()=>{}}},WindowMode:{standalone:()=>true},MobileImmersive:{isMobile:()=>true},Economy:{},Persistence:{get:(k,d)=>k==='session.user'?saved:k==='auth.lastUsername'?last:d,set(k,v){if(k==='session.user')saved=v;if(k==='auth.lastUsername')last=v},remove(k){if(k==='session.user')saved=null}},Store:{get:k=>state[k],set(k,v){state[k]=v}},Events:{emit(k,v){events.push(k);if(k==='auth:success')success++}}};
  const c={MiniTalk,MiniTalkConfig:{sheetUrl:'http://fake.invalid'},URLSearchParams,AbortController,setTimeout,clearTimeout,console:{info(){},warn(){},error(){}},crypto:require('node:crypto').webcrypto,fetch:async(u,o)=>{const p=Object.fromEntries(o.body);calls.push(p);let data;if(p.mode==='user_directory'&&p.verify_login==='1'){
      if(kind==='offline')throw new Error('offline');if(kind==='old-server')data={ok:true,users:[{user_id:'u1',nickname:'학생'}]};else if(kind==='deleted')data={ok:false,error:'ACCOUNT_NOT_FOUND'};else if(kind==='switch'){saved={user_id:'u2',username:'id2',notebookRefresh:'other'};data={ok:true,verified_user_id:'u1',users:[]}}else data=query(p.user_id);
    }else if(p.mode==='login'||p.mode==='signup')data={ok:true,user_id:'u2',nickname:'학생2'};else if(p.mode==='user_directory')data={ok:true,users:[{user_id:'u2',nickname:'학생2'}]};else throw Error(p.mode);return{ok:true,json:async()=>data}}};
  vm.createContext(c);for(const f of ['js/adapters/auth-api.js','js/core/user-directory.js','js/features/auth.js'])vm.runInContext(read(f),c,{filename:f});MiniTalk.Features.Auth.restore();MiniTalk.Features.Auth.render(host);
  controls['#authId'].value=kind==='fresh'||kind==='signup'?'id2':'id';controls['#authPw'].value=kind==='fresh'||kind==='signup'?'pw2':'';
  if(kind==='signup')controls['#signupToggle'].onclick();if(kind==='guest')controls['#guestAction'].onclick();else await controls['#authForm'].submit({preventDefault(){}});
  if(kind==='deleted'){assert.equal(success,0);assert.equal(saved,null);assert.equal(calls.length,1);assert.match(controls['#authMessage'].textContent,/등록된 계정/);assert.equal(controls['#authPw'].placeholder,'비밀번호');}
  else if(['offline','old-server','switch'].includes(kind)){assert.equal(success,0);assert(saved);assert.equal(saved.user_id,kind==='switch'?'u2':'u1');assert.equal(calls.length,1);}
  else if(kind==='guest'){assert.equal(success,1);assert.equal(calls.length,0);assert(state.user.isGuest);}
  else if(kind==='fresh'||kind==='signup'){assert.equal(success,1);assert.equal(calls.length,1);assert.equal(calls[0].mode,kind==='fresh'?'login':'signup');await MiniTalk.UserDirectory.refresh();assert.equal(calls.length,2);}
  else {assert.equal(success,1);assert.equal(calls.length,1);assert.equal(calls[0].verify_login,'1');assert.equal(saved.notebookRefresh,old.notebookRefresh);await MiniTalk.UserDirectory.refresh();await MiniTalk.UserDirectory.refresh();assert.equal(calls.length,1);assert.equal(MiniTalk.UserDirectory.all()[0].user_id,'u2');}
  console.log('ACCOUNT_CASE_OK',kind,'requests='+calls.length);
}
(async()=>{for(const k of ['remembered','deleted','offline','old-server','switch','fresh','signup','guest'])await scenario(k);console.log('REMEMBERED_ACCOUNT_CHECK_OK')})().catch(e=>{console.error(e);process.exit(1)});
