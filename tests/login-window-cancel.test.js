const fs=require('fs'),vm=require('vm'),assert=require('node:assert/strict');
const read=f=>fs.readFileSync(f,'utf8');
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}};
const tick=()=>new Promise(r=>setTimeout(r,0));
async function scenario(kind,stage){
  const identity={user_id:'u1',username:'id',nickname:'학생',notebookRefresh:'keep'};
  let saved={...identity},success=0,starts=0,ends=0,requests=0,returns=0,cancels=0;
  const state={},calls=[],controls={},nodes={};
  const classList={add(){},remove(){},toggle(){}};
  function makeNode(tag){return {tagName:tag.toUpperCase(),dataset:{},classList,append(){},remove(){},focus(){}}}
  const host={classList,querySelector:id=>controls[id]||null,set innerHTML(v){for(const id of ['authMessage','authForm','loginAction','signupToggle','guestAction','authId','authPw','authNick','nickField','authKeepOnTop'])controls['#'+id]={value:id==='authId'?'id':'',checked:id==='authKeepOnTop',textContent:'',classList,focus(){},addEventListener(e,f){this[e]=f}}}};
  nodes.authHost=host;for(const id of ['appShell','toastHost','notificationHost','overlayHost','modalHost','launchView','workspace'])nodes[id]={id,classList};
  const response=deferred(),style=deferred(),show=deferred(),frame=deferred();
  let pagehide,windowOpened=false;
  const pipDoc={head:{append(...ns){if(ns.some(n=>n.tagName==='LINK'))style.promise.then(()=>ns.find(n=>n.tagName==='LINK').onload())}},body:{append(n){calls.push(n.id)}},createElement:makeNode,getElementById:()=>null,documentElement:{dataset:{},style:{setProperty(){}}}};
  const pipWin={closed:false,document:pipDoc,focus(){},addEventListener(e,f){if(e==='pagehide')pagehide=f},requestAnimationFrame(cb){frame.promise.then(cb)}};
  const doc={baseURI:'https://example.test/',styleSheets:stage==='styles'?[{href:'style.css',get cssRules(){throw Error('test')}}]:[],body:{append(){}},documentElement:{classList,dataset:{},style:{setProperty(){}}},getElementById:id=>nodes[id]||null};
  const mt={Features:{},Events:{emit(k){if(k==='auth:success')success++}},Persistence:{get:(k,d)=>k==='session.user'?saved:k==='auth.lastUsername'?'id':d,set(k,v){if(k==='session.user')saved=v},remove(k){if(k==='session.user')saved=null}},Store:{get:k=>state[k],set(k,v){state[k]=v}},UI:{Shell:{setAuthMode(){},resetWorkspaceSession(){},beginLoading(){starts++;return()=>{ends++}},showApp:()=>stage==='show'?show.promise:Promise.resolve()}},Economy:{},Realtime:{cleanup(){}},UserDirectory:{seedVerified(){}},MobileImmersive:{isMobile:()=>false},AuthApi:{verifyRememberedAccount(){requests++;return response.promise},login(){requests++;return response.promise},signup(){requests++;return response.promise}}};
  const ctx={MiniTalk:mt,MiniTalkConfig:{appName:'모아루'},document:doc,documentPictureInPicture:{requestWindow:async()=>{windowOpened=true;return pipWin}},window:null,location:{href:'https://example.test/',search:'',reload(){}},navigator:{userAgent:'Desktop'},screen:{availWidth:1200,availHeight:900,availLeft:0,availTop:0},matchMedia:()=>({matches:false}),URL,URLSearchParams,addEventListener(){},setTimeout,clearTimeout,setInterval,clearInterval,console,crypto:require('node:crypto').webcrypto};ctx.window=ctx;vm.createContext(ctx);
  for(const f of ['js/adapters/window-mode.js','js/features/auth.js'])vm.runInContext(read(f),ctx,{filename:f});
  const auth=mt.Features.Auth;const oldReturn=auth.returnToLogin,oldCancel=auth.cancelPendingLogin;auth.returnToLogin=()=>{returns++;oldReturn()};auth.cancelPendingLogin=()=>{cancels++;oldCancel()};auth.restore();auth.render(host);
  if(kind==='password'||kind==='signup')controls['#authPw'].value='pw';if(kind==='signup')controls['#signupToggle'].onclick();
  const first=controls['#authForm'].submit({preventDefault(){}});await tick();assert(windowOpened&&pagehide);if(stage==='frame')assert.equal(calls.length,5);if(stage==='styles')assert.equal(calls.length,0);
  pipWin.closed=true;pagehide(); // immediately resolve before deferred returnToLogin callback, reproducing the original race
  if(kind==='overlap'){
    await tick();controls['#authKeepOnTop'].checked=false;const next=deferred();mt.AuthApi.verifyRememberedAccount=()=>{requests++;return next.promise};
    const second=controls['#authForm'].submit({preventDefault(){}});response.resolve([{user_id:'u1',nickname:'학생'}]);await first;assert.equal(success,0);assert.equal(controls['#loginAction'].disabled,true);assert.equal(ends,1);
    next.resolve([{user_id:'u1',nickname:'학생'}]);await second;assert.equal(success,1);assert.equal(requests,2);assert.equal(ends,2);frame.resolve();console.log('LOGIN_WINDOW_CANCEL_OK',kind,stage);return;
  }
  if(kind==='deleted'){response.reject(Object.assign(Error('removed'),{code:'ACCOUNT_NOT_FOUND'}))}else response.resolve(kind==='password'||kind==='signup'?identity:[{user_id:'u1',nickname:'학생'}]);
  await first;await tick();style.resolve();show.resolve();frame.resolve();await tick();
  assert.equal(success,0);assert.equal(requests,1);assert.equal(starts,1);assert.equal(ends,1);assert.equal(returns,1);assert.equal(cancels,1);assert.equal(saved.user_id,'u1');assert.equal(state.user,null);assert.equal(controls['#loginAction'].disabled,undefined);if(stage==='styles')assert.equal(calls.length,0);
  // New login after cancellation is a fresh job; old completion cannot clear it.
  controls['#authKeepOnTop'].checked=false;mt.AuthApi.verifyRememberedAccount=async()=>{requests++;return[{user_id:'u1',nickname:'학생'}]};await controls['#authForm'].submit({preventDefault(){}});assert.equal(success,1);assert.equal(requests,2);assert.equal(starts,2);assert.equal(ends,2);
  console.log('LOGIN_WINDOW_CANCEL_OK',kind,stage);
}
(async()=>{for(const [kind,stage] of [['saved','styles'],['saved','show'],['saved','frame'],['deleted','frame'],['password','frame'],['signup','frame'],['overlap','frame']])await scenario(kind,stage);console.log('LOGIN_WINDOW_CANCEL_ALL_OK')})().catch(e=>{console.error(e);process.exit(1)});
