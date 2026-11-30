(function(){
"use strict";
const notebookOrigin="https://moaru-magicnote.tmdrb445-f03.workers.dev";
let pending=null;
function toast(message){MiniTalk.UI.Shell.toast(message);}
function cancel(){if(pending)pending.cancel();}
// Payload is only a local expiry hint; the Worker verifies signature and identity.
function sessionUsable(token){
 if(typeof token!=="string"||!token.trim())return false;
 try{
  const parts=token.split(".");
  if(parts.length!==2||!parts[0]||!parts[1])return false;
  const data=JSON.parse(atob(parts[0].replace(/-/g,"+").replace(/_/g,"/")));
  return data.aud==="moaru-magicnote"&&Number.isSafeInteger(data.exp)&&data.exp>Math.floor(Date.now()/1000)+15;
 }catch{return false;}
}
function launchPopup(popup,user){
 if(!popup||popup.closed)return false;
 if(!sessionUsable(user?.notebookSession)||user.isGuest){try{popup.close();}catch{}return false;}
 cancel();
 const launch=new URL("/magicnote/launch.html",notebookOrigin);
 const params=new URLSearchParams(location.search);
 for(const key of ["noteRoom","noteInvite"])if(params.has(key))launch.searchParams.set(key,params.get(key));
 let timer;
 const cleanup=()=>{window.removeEventListener("message",handoff);clearTimeout(timer);if(pending?.popup===popup)pending=null;};
 const close=()=>{cleanup();try{popup.close();}catch{}};
 const handoff=event=>{
  if(event.origin!==notebookOrigin||event.source!==popup||event.data?.type!=="magicnote:ready"||typeof event.data.nonce!=="string"||!event.data.nonce)return;
  const active=MiniTalk.Store.get("user");
  if(active?.user_id!==user.user_id||active.isGuest||active.notebookSession!==user.notebookSession){close();toast("로그인 상태가 변경되었습니다. 다시 열어 주세요.");return;}
  try{popup.postMessage({type:"magicnote:session",nonce:event.data.nonce,token:user.notebookSession},notebookOrigin);cleanup();}
  catch{close();toast("마법노트 인증 정보를 전달하지 못했습니다.");}
 };
 pending={popup,cancel:close};
 window.addEventListener("message",handoff);
 timer=setTimeout(()=>{cleanup();if(!popup.closed)toast("마법노트 인증 연결을 확인하지 못했습니다. 새 창과 팝업 설정을 확인해 주세요.");},25000);
 try{popup.location.replace(launch.href);return true;}
 catch{close();toast("마법노트 주소를 열지 못했습니다.");return false;}
}
function createPopup(){
 const popup=MiniTalk.Features.Tools.openNotebookPopup();
 if(!popup)toast("팝업을 허용한 뒤 마법노트를 다시 눌러 주세요.");
 return popup;
}
function renew(){
 const D=MiniTalk.UI.Dom;
 const pw=D.el("input",{type:"password",autocomplete:"current-password",required:true,placeholder:"모아루 비밀번호"});
 const message=D.el("p",{class:"muted",text:"모아루 로그인은 유지됩니다. 마법노트용 인증을 한 번 확인해 주세요."});
 const submit=D.el("button",{type:"submit",class:"button primary",text:"인증하고 마법노트 열기"});
 const form=D.el("form",{class:"tool-modal-body"},[message,D.el("label",{class:"field"},["비밀번호",pw]),submit]);
 let busy=false;
 form.addEventListener("submit",async event=>{
  event.preventDefault();if(busy||!pw.value)return;
  const popup=createPopup();if(!popup)return;
  busy=true;submit.disabled=true;
  const password=pw.value;pw.value="";
  message.textContent="마법노트 인증 확인 중…";
  try{popup.document.title="마법노트";popup.document.body.textContent="마법노트를 연결하는 중입니다…";}catch{}
  try{
   const user=await MiniTalk.Features.Auth.refreshNotebookSession(password);
   if(popup.closed){message.textContent="인증이 완료되었습니다. 마법노트를 다시 눌러 주세요.";return;}
   if(launchPopup(popup,user))MiniTalk.UI.Shell.closeModal();
   else message.textContent="새 창을 다시 열어 주세요.";
  }catch(error){try{popup.close();}catch{}message.textContent=error.message||"마법노트 인증에 실패했습니다.";}
  finally{busy=false;submit.disabled=false;}
 });
 MiniTalk.UI.Shell.modal("마법노트 인증",form);
}
function open(){
 const user=MiniTalk.Store.get("user");
 if(!user?.user_id||user.isGuest){toast("마법노트는 모아루 계정 로그인 후 이용할 수 있어요.");return false;}
 if(!sessionUsable(user.notebookSession)){renew();return false;}
 if(pending&&!pending.popup.closed){try{pending.popup.focus();}catch{}return true;}
 const popup=createPopup();return popup?launchPopup(popup,user):false;
}
const feature={id:"magicnote",title:"마법노트",icon:"📓",nav:false,render(host){
 MiniTalk.UI.Shell.setHeader("마법노트",[],{back:()=>MiniTalk.Router.go("tools")});
 host.replaceChildren(MiniTalk.UI.Dom.el("button",{class:"button primary",type:"button",text:"마법노트 새 창으로 열기",onclick:open}));
},open,cancel,renew};
MiniTalk.Features=MiniTalk.Features||{};
MiniTalk.Features.MagicNote=feature;
MiniTalk.Registry.register(feature);
})();
