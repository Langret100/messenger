const fs=require('fs'),vm=require('vm'),assert=require('assert');
(async()=>{
 const makeToken=(exp=Math.floor(Date.now()/1000)+600)=>Buffer.from(JSON.stringify({aud:'moaru-magicnote',exp})).toString('base64url')+'.mock-signature'; const validToken=makeToken(),renewedToken=makeToken(Math.floor(Date.now()/1000)+900);
 const listeners=new Map(),timers=new Map(),notices=[],popups=[],routes=[];let next=0,modal=null,stored=null,user={user_id:'u1',username:'test',notebookSession:validToken},responseToken=null,responseId='u1';
 function el(tag,attr={},children=[]){return {tag,...attr,children,textContent:attr.text||'',value:'',addEventListener(type,fn){this[type]=fn}};}
 function makePopup(){const p={closed:false,document:{body:{}},messages:[],location:{replace(url){p.url=url}},focus(){},close(){this.closed=true},postMessage(message,origin){this.messages.push({message,origin})}};popups.push(p);return p;}
 const ctx={console,URL,URLSearchParams,atob,location:{search:'?noteRoom=room&noteInvite=invite'},setTimeout:fn=>{timers.set(++next,fn);return next},clearTimeout:id=>timers.delete(id),window:null,MiniTalk:{Features:{Tools:{openNotebookPopup:makePopup}},Store:{get:()=>user,set:(k,v)=>{user=v}},Persistence:{set:(k,v)=>{stored=v}},AuthApi:{login:async()=>({user_id:responseId,notebookSession:responseToken})},UI:{Dom:{el},Shell:{toast:m=>notices.push(m),modal:(title,body)=>{modal=body},closeModal:()=>{modal=null}}},Registry:{register(){}},Router:{go:r=>routes.push(r)}}};
 ctx.window=ctx;ctx.addEventListener=(type,fn)=>listeners.set(type,fn);ctx.removeEventListener=(type,fn)=>{if(listeners.get(type)===fn)listeners.delete(type)};
 for(const file of ['auth','magicnote'])vm.runInNewContext(fs.readFileSync(`js/features/${file}.js`,'utf8'),ctx);
 const note=ctx.MiniTalk.Features.MagicNote,origin='https://moaru-magicnote.tmdrb445-f03.workers.dev';
 assert(note.open());const first=popups[0];assert(first.url.startsWith(origin+'/magicnote/launch.html?'));assert(!first.url.includes(validToken));assert(first.url.includes('noteRoom=room'));assert(note.open());assert.equal(popups.length,1);
 const ready=(source,originArg=origin)=>listeners.get('message')?.({source,origin:originArg,data:{type:'magicnote:ready',nonce:'nonce1'}});
 ready(first,'https://evil.example');ready({});assert.equal(first.messages.length,0);ready(first);assert.equal(first.messages.length,1);assert.equal(first.messages[0].message.token,validToken);assert.equal(first.messages[0].origin,origin);assert.equal(listeners.size,0);
 user={...user,notebookSession:null};assert.equal(note.open(),false);assert(modal);const password=modal.children[1].children[1];password.value='pw';await modal.submit({preventDefault(){}});assert(popups[1].closed);assert(modal.children[0].textContent.includes('발급하지 않았습니다'));assert.equal(user.user_id,'u1');assert.equal(user.notebookSession,null);assert.equal(stored,null);
 responseId='wrong-account';password.value='pw';await modal.submit({preventDefault(){}});assert(popups[2].closed);assert.equal(user.user_id,'u1');assert(modal.children[0].textContent.includes('계정이 변경'));
 responseId='u1';responseToken=renewedToken;password.value='pw';await modal.submit({preventDefault(){}});assert.equal(modal,null);assert.equal(stored.notebookSession,renewedToken);ready(popups[3]);assert.equal(popups[3].messages[0].message.token,renewedToken);assert.equal(routes.length,0);
 user={...user,notebookSession:makeToken(Math.floor(Date.now()/1000)-1)};assert.equal(note.open(),false);assert(modal);assert.equal(popups.length,4);
 user={user_id:'guest',isGuest:true};assert.equal(note.open(),false);assert.equal(popups.length,4);assert(notices.length);
 const tools=fs.readFileSync('js/features/tools.js','utf8');assert(!tools.includes('|| MiniTalk.Router.go("magicnote")'));assert(tools.includes('externalGamePopupBounds(sourceView)'));console.log('MAGICNOTE_POPUP_SESSION_OK');
})().catch(e=>{console.error(e);process.exitCode=1});
