const fs=require('fs'),vm=require('vm'),assert=require('assert');
(async()=>{
 const now=Math.floor(Date.now()/1000),makeToken=(aud,exp=now+600,sub='u1')=>Buffer.from(JSON.stringify({aud,sub,exp,name:'한글'})).toString('base64url')+'.mock-signature';
 const valid=makeToken('moaru-magicnote'),renewed=makeToken('moaru-magicnote',now+900),refresh=makeToken('moaru-magicnote-refresh',now+86400);
 const listeners=new Map(),timers=new Map(),notices=[],popups=[];let next=0,stored=null,user={user_id:'u1',username:'test',notebookSession:valid,notebookRefresh:refresh},responseToken=renewed,responseId='u1',calls=0,blocked=false;
 function makePopup(){if(blocked)return null;const p={closed:false,document:{body:{}},messages:[],location:{replace(url){p.url=url}},focus(){},close(){this.closed=true},postMessage(message,origin){this.messages.push({message,origin})}};popups.push(p);return p;}
 const ctx={console,URL,URLSearchParams,atob,TextDecoder,Uint8Array,location:{search:'?noteRoom=room&noteInvite=invite'},setTimeout:fn=>{timers.set(++next,fn);return next},clearTimeout:id=>timers.delete(id),window:null,MiniTalk:{Features:{Tools:{openNotebookPopup:makePopup}},Store:{get:()=>user,set:(k,v)=>{user=v}},Persistence:{set:(k,v)=>{stored=v}},AuthApi:{refreshNotebook:async(t)=>{assert.equal(t,refresh);calls++;return {user_id:responseId,notebookSession:responseToken}}},UI:{Shell:{toast:m=>notices.push(m),modal(){throw Error('Unexpected authentication modal')}}},Registry:{register(){}}}};
 ctx.window=ctx;ctx.addEventListener=(type,fn)=>listeners.set(type,fn);ctx.removeEventListener=(type,fn)=>{if(listeners.get(type)===fn)listeners.delete(type)};
 for(const file of ['auth','magicnote'])vm.runInNewContext(fs.readFileSync(`js/features/${file}.js`,'utf8'),ctx);
 const note=ctx.MiniTalk.Features.MagicNote,origin='https://moaru-magicnote.tmdrb445-f03.workers.dev',tick=()=>new Promise(r=>setImmediate(r));
 const ready=(source,originArg=origin)=>listeners.get('message')?.({source,origin:originArg,data:{type:'magicnote:ready',nonce:'nonce1'}});
 assert(note.open());const first=popups[0];assert(first.url.startsWith(origin+'/magicnote/launch.html?'));assert(!first.url.includes(valid));assert(first.url.includes('noteRoom=room'));assert(note.open());assert.equal(popups.length,1);assert.equal(calls,0);
 ready(first,'https://evil.example');ready({});assert.equal(first.messages.length,0);ready(first);assert.equal(first.messages[0].message.token,valid);assert.equal(first.messages[0].origin,origin);assert.equal(listeners.size,0);
 user={...user,notebookSession:null};assert(note.open());assert(note.open());assert.equal(popups.length,2);assert(!popups[1].url);await tick();assert.equal(calls,1);assert.equal(stored.notebookSession,renewed);ready(popups[1]);assert.equal(popups[1].messages[0].message.token,renewed);
 user={...user,notebookSession:null};responseId='wrong';assert(note.open());await tick();assert(popups[2].closed);assert.equal(user.notebookSession,null);
 responseId='u1';assert(note.open());note.cancel();await tick();assert(popups[3].closed);assert(!popups[3].url);
 user={...user,notebookSession:null,notebookRefresh:null};assert(!note.open());assert(notices.at(-1).includes('다시 로그인'));assert.equal(popups.length,4);
 user={user_id:'guest',isGuest:true};assert(!note.open());assert.equal(popups.length,4);
 user={user_id:'u1',notebookSession:valid,notebookRefresh:refresh};blocked=true;assert(!note.open());assert(notices.at(-1).includes('팝업'));
 console.log('MAGICNOTE_POPUP_SESSION_OK');
})().catch(e=>{console.error(e);process.exitCode=1});
