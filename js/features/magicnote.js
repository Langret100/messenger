(function(){
"use strict";
const notebookOrigin="https://moaru-magicnote.tmdrb445-f03.workers.dev";
let pending;
function open(){
 const user=MiniTalk.Store.get("user");
 if(!user?.notebookSession||user.isGuest)return false;
 pending?.();
 const launch=new URL("/magicnote/launch.html",notebookOrigin);
 const params=new URLSearchParams(location.search);
 for(const key of ["noteRoom","noteInvite"])if(params.has(key))launch.searchParams.set(key,params.get(key));
 const popup=window.open(launch.href,"_blank","popup,width=1050,height=760");
 if(!popup)return false;
 const cleanup=()=>{window.removeEventListener("message",handoff);clearTimeout(timer);if(pending===cleanup)pending=null;};
 const handoff=event=>{
  if(event.origin!==notebookOrigin||event.source!==popup||event.data?.type!=="magicnote:ready"||typeof event.data.nonce!=="string")return;
  popup.postMessage({type:"magicnote:session",nonce:event.data.nonce,token:user.notebookSession},notebookOrigin);
  cleanup();
 };
 const timer=setTimeout(cleanup,18000);
 pending=cleanup;
 window.addEventListener("message",handoff);
 return true;
}
const feature={id:"magicnote",title:"마법노트",icon:"📓",nav:false,render(host){
 MiniTalk.UI.Shell.setHeader("마법노트",[],{back:()=>MiniTalk.Router.go("tools")});
 const user=MiniTalk.Store.get("user");
 const D=MiniTalk.UI.Dom;
 if(!user?.notebookSession||user.isGuest){
  const message=D.el("p",{class:"card",text:"마법노트를 열려면 모아루 계정으로 로그인해 주세요."});
  const login=D.el("button",{class:"button primary",type:"button",text:"모아루 로그인",onclick:()=>MiniTalk.Features.Auth.logout()});
  host.replaceChildren(message,login);return;
 }
 host.replaceChildren(D.el("button",{class:"button primary",type:"button",text:"마법노트 열기",onclick:()=>{if(!open())MiniTalk.UI.Shell.toast("팝업을 허용한 뒤 다시 눌러 주세요.");}}));
},open};
MiniTalk.Features=MiniTalk.Features||{};
MiniTalk.Features.MagicNote=feature;
MiniTalk.Registry.register(feature);
})();
