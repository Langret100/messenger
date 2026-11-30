(function(){
"use strict";
const notebookOrigin="https://moaru-magicnote.tmdrb445-f03.workers.dev";
let pending=null;
function toast(message){MiniTalk.UI.Shell.toast(message);}
function cancel(){if(pending)pending.cancel();}
// Payload is only a local expiry hint; the Worker verifies signature and identity.
function tokenUsable(token,audience,userId){
 if(typeof token!=="string"||!token.trim())return false;
 try{
  const parts=token.split(".");
  if(parts.length!==2||!parts[0]||!parts[1])return false;
  const data=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(parts[0].replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0))));
  return data.aud===audience&&data.sub===String(userId)&&Number.isSafeInteger(data.exp)&&data.exp>Math.floor(Date.now()/1000)+15;
 }catch{return false;}
}
function sessionUsable(user){return tokenUsable(user?.notebookSession,"moaru-magicnote",user?.user_id);}
function open(){
 const user=MiniTalk.Store.get("user");
 if(!user?.user_id||user.isGuest){toast("마법노트는 모아루 계정 로그인 후 이용할 수 있어요.");return false;}
 if(pending&&!pending.popup.closed){try{pending.popup.focus();}catch{}return true;}
 cancel();
 if(!sessionUsable(user)&&!tokenUsable(user.notebookRefresh,"moaru-magicnote-refresh",user.user_id)){
  toast("모아루에서 한 번 다시 로그인하면 마법노트가 자동으로 연결돼요.");return false;
 }
 const popup=MiniTalk.Features.Tools.openNotebookPopup();
 if(!popup){toast("팝업을 허용한 뒤 마법노트를 다시 눌러 주세요.");return false;}
 let timer, handoff;
 const cleanup=()=>{if(handoff)window.removeEventListener("message",handoff);clearTimeout(timer);if(pending===job)pending=null;};
 const close=()=>{cleanup();try{popup.close();}catch{}};
 const job={popup,cancel:close};pending=job;
 try{popup.document.title="마법노트";popup.document.body.textContent="마법노트를 여는 중…";}catch{}
 const launch=active=>{
  if(pending!==job||popup.closed){cleanup();return;}
  if(!sessionUsable(active)||active.user_id!==user.user_id||active.isGuest){close();toast("모아루 로그인 상태를 확인해 주세요.");return;}
  const url=new URL("/magicnote/launch.html",notebookOrigin);
  const params=new URLSearchParams(location.search);
  for(const key of ["noteRoom","noteInvite"])if(params.has(key))url.searchParams.set(key,params.get(key));
  handoff=event=>{
   if(event.origin!==notebookOrigin||event.source!==popup||event.data?.type!=="magicnote:ready"||typeof event.data.nonce!=="string"||!event.data.nonce)return;
   const current=MiniTalk.Store.get("user");
   if(current?.user_id!==active.user_id||current.isGuest||current.notebookSession!==active.notebookSession){close();toast("로그인 상태가 변경되었습니다. 다시 열어 주세요.");return;}
   try{popup.postMessage({type:"magicnote:session",nonce:event.data.nonce,token:active.notebookSession},notebookOrigin);cleanup();}
   catch{close();toast("마법노트 인증 정보를 전달하지 못했습니다.");}
  };
  window.addEventListener("message",handoff);
  timer=setTimeout(()=>{cleanup();if(!popup.closed)toast("마법노트 연결을 확인하지 못했습니다. 새 창을 확인해 주세요.");},25000);
  try{popup.location.replace(url.href);}catch{close();toast("마법노트 주소를 열지 못했습니다.");}
 };
 if(sessionUsable(user))launch(user);
 else MiniTalk.Features.Auth.refreshNotebookSession().then(launch).catch(error=>{if(pending!==job)return;close();toast(error.code==="NOTE_LOGIN_REQUIRED"?"모아루에서 한 번 다시 로그인해 주세요.":"마법노트 연결에 실패했습니다. 다시 눌러 주세요.");});
 return true;
}
const feature={id:"magicnote",title:"마법노트",icon:"📓",nav:false,render(host){
 MiniTalk.UI.Shell.setHeader("마법노트",[],{back:()=>MiniTalk.Router.go("tools")});
 host.replaceChildren(MiniTalk.UI.Dom.el("button",{class:"button primary",type:"button",text:"마법노트 새 창으로 열기",onclick:open}));
},open,cancel};
MiniTalk.Features=MiniTalk.Features||{};
MiniTalk.Features.MagicNote=feature;
MiniTalk.Registry.register(feature);
})();
