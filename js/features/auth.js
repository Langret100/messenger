/* 인증 기능. 이전 아이디와 로그인 세션을 기억하지만 실제 비밀번호는 저장하지 않습니다. */
MiniTalk.Features=MiniTalk.Features||{};
MiniTalk.Features.Auth=(()=>{
  const KEY="session.user",LAST_ID_KEY="auth.lastUsername";
  let rememberedUser=null,pendingLogin=null,activeNotice=null;
  // 창 닫기/화면 교체는 진행 중인 로그인 응답의 반영만 취소합니다. 서버 추가 요청 없음.
  function clearNotice(){
    const notice=activeNotice;activeNotice=null;
    if(!notice)return;
    clearTimeout(notice.fadeTimer);clearTimeout(notice.removeTimer);notice.node.remove();
  }
  // 로그인 실패 안내는 앱 중앙에만 표시하며, PiP로 이동하는 appShell과 함께 이동합니다.
  function showNotice(host,msg,text){
    clearNotice();
    const doc=host.ownerDocument,shell=host.closest?.("#appShell");
    if(!doc||!shell){msg.textContent=text;return;}
    msg.textContent="";
    const node=doc.createElement("div");node.id="authCenterNotice";node.setAttribute("role","alert");
    node.style.cssText="position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:65000;box-sizing:border-box;width:max-content;max-width:calc(100% - 32px);padding:13px 18px;border:1px solid var(--line-strong, #aaa);border-radius:14px;background:var(--surface-raised, #fff);color:var(--text, #172033);box-shadow:0 6px 24px rgba(0,0,0,.24);font-size:14px;font-weight:600;line-height:1.5;text-align:center;overflow-wrap:anywhere;pointer-events:none;";
    shell.append(node);node.textContent=text;
    const reduce=doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const intro=reduce?0:180,outro=reduce?0:280;
    const notice={node,fadeTimer:0,removeTimer:0};activeNotice=notice;
    if(intro)node.animate?.([{opacity:0,transform:"translate(-50%,-50%) translateY(6px)"},{opacity:1,transform:"translate(-50%,-50%)"}],{duration:intro,easing:"ease-out"});
    notice.fadeTimer=setTimeout(()=>{
      if(activeNotice!==notice)return;
      if(!outro){clearNotice();return;}
      node.animate?.([{opacity:1},{opacity:0}],{duration:outro,easing:"ease-in-out",fill:"forwards"});
      notice.removeTimer=setTimeout(()=>{if(activeNotice===notice)clearNotice()},outro);
    },intro+2000);
  }
  function cancelPendingLogin(){const job=pendingLogin;pendingLogin=null;job?.cancel();clearNotice();}

  function save(user,verifiedRows=null){
    // 로그인 세션은 신원 정보만 보존합니다. 코인 잔액은 CoinWallet의 서버 스냅샷이 단독 관리합니다.
    // 과거 로그인 응답의 coin 값이 다음 실행에서 현재 잔액처럼 복원되는 일을 막습니다.
    const sessionUser=user&&typeof user==="object"?(({coin,...identity})=>identity)(user):user;
    rememberedUser=sessionUser;
    MiniTalk.Persistence.set(KEY,sessionUser);
    if(!sessionUser?.isGuest&&sessionUser?.username)MiniTalk.Persistence.set(LAST_ID_KEY,sessionUser.username);
    MiniTalk.Store.set("user",sessionUser);
    if(verifiedRows!==null)MiniTalk.UserDirectory.seedVerified(sessionUser.user_id,verifiedRows);
    if(user?.coin !== undefined && user?.coin !== null && String(user.coin).trim() !== "" && Number.isSafeInteger(Number(user.coin)))MiniTalk.Economy.CoinWallet?.setLocal?.(Number(user.coin),"login");
    MiniTalk.Events.emit("auth:success",sessionUser)
  }
  function restore(){
    const stored=MiniTalk.Persistence.get(KEY);
    const user=stored&&typeof stored==="object"?(({coin,...identity})=>identity)(stored):stored;
    rememberedUser=user?.user_id&&!user.isGuest?user:null;
    if(stored?.isGuest)MiniTalk.Persistence.remove(KEY);
    else if(stored?.user_id&&Object.prototype.hasOwnProperty.call(stored,"coin"))MiniTalk.Persistence.set(KEY,user);
    return rememberedUser
  }

  function render(host){
    cancelPendingLogin();
    MiniTalk.UI.Shell?.setAuthMode?.(true);
    host.classList.remove("hidden");
    const desktop=!MiniTalk.MobileImmersive?.isMobile?.();
    const keepDefault=MiniTalk.Persistence.get("window.keepOnTopAfterLogin",true)!==false;
    const lastId=String(rememberedUser?.username||MiniTalk.Persistence.get(LAST_ID_KEY,"")||"");
    const hasSession=Boolean(rememberedUser?.user_id);
    const topOption=desktop?`<label class="auth-keep-on-top"><input id="authKeepOnTop" type="checkbox" ${keepDefault?"checked":""}><span><strong>로그인 후 항상 위로 유지</strong><small>지원되는 PC·웨일북에서 작은 고정 창으로 열어요.</small></span></label>`:"";
    const installAction=MiniTalk.WindowMode.standalone?.()?"":`<button id="authInstallAction" type="button" class="button auth-install-action">모아루 앱 설치</button>`;
    host.innerHTML=`<section class="auth-card"><div class="auth-brand"><span class="app-mark app-mark-mascot"><img src="assets/mascot-avatar.png?v=64.5.1" alt=""></span><div><strong>모아루</strong><small>대화와 일상을 한곳에</small></div></div><form id="authForm"><h2>로그인</h2><label class="field">아이디<input id="authId" value="${escapeAttribute(lastId)}" autocomplete="username"></label><label class="field">비밀번호<input id="authPw" type="password" autocomplete="current-password" placeholder="${hasSession?"••••••••":"비밀번호"}"></label><label class="field hidden" id="nickField">닉네임<input id="authNick" autocomplete="nickname"></label>${topOption}<button id="loginAction" type="submit" class="button primary">로그인</button><small id="authMessage" class="muted auth-message" role="status" aria-live="polite">${hasSession?"저장된 로그인 정보가 있습니다. 로그인 버튼을 누르세요.":""}</small><button id="signupToggle" type="button" class="button secondary">회원가입</button>${installAction}<button id="guestAction" type="button" class="button text">게스트로 시작</button></form></section>`;

    let signup=false,busy=false;
    const msg=host.querySelector("#authMessage"),form=host.querySelector("#authForm"),login=host.querySelector("#loginAction"),toggle=host.querySelector("#signupToggle"),guest=host.querySelector("#guestAction"),installButton=host.querySelector("#authInstallAction");
    const setBusy=value=>{busy=value;[login,toggle,guest].forEach(control=>{control.disabled=value})};
    const prepareWindow=async()=>{
      const keep=Boolean(host.querySelector("#authKeepOnTop")?.checked);
      MiniTalk.Persistence.set("window.keepOnTopAfterLogin",keep);
      if(!keep)return;
      msg.textContent="항상 위 창을 준비하는 중...";
      try{await MiniTalk.WindowMode.openForLogin()}catch(error){console.warn("로그인 항상 위 창 전환 실패",error)}
    };

    toggle.onclick=()=>{
      if(busy)return;clearNotice();signup=!signup;
      host.querySelector("#nickField").classList.toggle("hidden",!signup);
      login.textContent=signup?"회원가입":"로그인";
      toggle.textContent=signup?"로그인":"회원가입";
      msg.textContent=""
    };
    form.addEventListener("submit",async event=>{
      event.preventDefault();if(busy)return;clearNotice();
      const id=host.querySelector("#authId").value.trim(),password=host.querySelector("#authPw").value;
      const canReuse=!signup&&rememberedUser?.user_id&&id===String(rememberedUser.username||"")&&!password;
      if(!id||(!password&&!canReuse)){showNotice(host,msg,"아이디와 비밀번호를 입력하세요.");return}
      const previous=rememberedUser;
      setBusy(true);const endLoading=MiniTalk.UI.Shell.beginLoading?.()||(()=>{});
      let ended=false;
      const finish=()=>{if(!ended){ended=true;endLoading()}};
      const job={cancel(){setBusy(false);msg.textContent="";finish()}};
      pendingLogin=job;
      try{
        msg.textContent="처리 중...";
        /* 인증 서버 요청을 가장 먼저 시작합니다. 창/PiP 준비는 로그인 네트워크 요청의 앞을 막지 않습니다. */
        let verifiedRows=null;
        const authReady=canReuse?MiniTalk.AuthApi.verifyRememberedAccount(previous.user_id).then(rows=>{
          const current=MiniTalk.Persistence.get(KEY);
          if(!current||current.user_id!==previous.user_id||current.username!==previous.username||current.notebookRefresh!==previous.notebookRefresh)throw new Error("로그인 정보가 변경되었습니다. 다시 로그인해 주세요.");
          verifiedRows=rows;return current;
        }):(signup?MiniTalk.AuthApi.signup(id,password,host.querySelector("#authNick").value.trim()):MiniTalk.AuthApi.login(id,password));
        const windowReady=prepareWindow();
        const user=await authReady;windowReady.catch(()=>{});
        if(pendingLogin!==job)return;
        save(user,verifiedRows)
      }catch(error){
        if(pendingLogin!==job)return;
        if(canReuse&&error.code==="ACCOUNT_NOT_FOUND"){
          const current=MiniTalk.Persistence.get(KEY);
          if(current?.user_id===previous?.user_id&&current?.username===previous?.username&&current?.notebookRefresh===previous?.notebookRefresh)MiniTalk.Persistence.remove(KEY);
          if(rememberedUser?.user_id===previous?.user_id&&rememberedUser?.username===previous?.username&&rememberedUser?.notebookRefresh===previous?.notebookRefresh){rememberedUser=null;host.querySelector("#authPw").placeholder="비밀번호";}
          finish();showNotice(host,msg,"등록된 계정이 없습니다. 관리자에게 확인해 주세요.");
        }else {finish();showNotice(host,msg,error.message||"인증에 실패했습니다.");}
        setBusy(false)
      }finally{if(pendingLogin===job)pendingLogin=null;finish()}
    });
    guest.onclick=()=>{if(busy)return;clearNotice();setBusy(true);save({user_id:`guest-${crypto.randomUUID().slice(0,8)}`,username:"guest",nickname:"게스트",isGuest:true})};
    if(installButton)installButton.onclick=async()=>{if(MiniTalk.WindowMode.canInstall?.()){installButton.disabled=true;try{const outcome=await MiniTalk.WindowMode.install();MiniTalk.UI.Shell.toast(outcome==="accepted"?"모아루 앱 설치를 시작했습니다.":"앱 설치를 취소했습니다.")}catch(error){MiniTalk.UI.Shell.toast(error.message||"앱 설치를 시작하지 못했습니다.")}finally{installButton.disabled=false}return}showInstallGuide()};
    setTimeout(()=>host.querySelector(lastId?"#authPw":"#authId")?.focus(),0)
  }

  function showInstallGuide(){const D=MiniTalk.UI.Dom,ua=navigator.userAgent||"",ios=/iPhone|iPad|iPod/i.test(ua),mobile=MiniTalk.MobileImmersive?.isMobile?.(),steps=ios?["Safari의 공유 버튼을 누르세요.","‘홈 화면에 추가’를 선택하세요.","홈 화면의 모아루 아이콘으로 실행하세요."]:mobile?["브라우저의 ⋮ 메뉴를 여세요.","‘앱 설치’ 또는 ‘홈 화면에 추가’를 선택하세요.","홈 화면의 모아루 아이콘으로 실행하세요."]:["주소창 오른쪽의 설치 아이콘을 누르세요.","아이콘이 없으면 브라우저 메뉴에서 ‘앱 설치’를 선택하세요.","설치된 모아루를 실행하면 주소창 없이 열립니다."];const body=D.el("div",{class:"install-guide"},[D.el("p",{class:"muted",text:"모아루를 설치하면 주소창 없이 앱처럼 실행할 수 있습니다."}),D.el("ol",{},steps.map(text=>D.el("li",{text}))),D.el("button",{class:"button primary",type:"button",text:"확인",onclick:()=>MiniTalk.UI.Shell.closeModal()})]);MiniTalk.UI.Shell.modal("모아루 앱 설치",body)}

  function escapeAttribute(value){return String(value||"").replace(/[&<>'"]/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[char]))}
  /* PiP/보조창을 닫는 것은 로그아웃이 아닙니다.
     서버 연결과 현재 화면만 정리하고 저장된 로그인 세션(KEY)은 그대로 둡니다. */
  function returnToLogin(){
    cancelPendingLogin();
    MiniTalk.AdminSession?.clear?.();
    MiniTalk.Economy.Runtime?.stop?.();
    MiniTalk.Realtime.cleanup?.();
    MiniTalk.Store.set("user",null);
    MiniTalk.UI.Shell?.resetWorkspaceSession?.();
    const launch=document.getElementById("launchView"),shell=document.getElementById("appShell"),host=document.getElementById("authHost"),workspace=document.getElementById("workspace");
    /* PiP의 appShell이 원본 document로 돌아온 뒤 launcher까지 동시에 보이면
       body grid가 두 행으로 나뉘어 로그인 카드가 아래로 밀립니다. */
    launch?.classList.add("hidden");
    shell?.classList.remove("hidden");
    document.documentElement.classList.add("app-visible");
    MiniTalk.UI.Shell?.setAuthMode?.(true);
    workspace?.classList.add("hidden");
    host?.classList.remove("hidden");
    if(host)render(host);
  }
  // 마법노트를 열 때만 서버가 서명한 갱신권을 사용한다. 비밀번호 입력/저장 없음.
  async function refreshNotebookSession(){
    const current=MiniTalk.Store.get("user");
    if(!current?.user_id||current.isGuest||!current.notebookRefresh)throw Object.assign(new Error("모아루 로그인 필요"),{code:"NOTE_LOGIN_REQUIRED"});
    const verified=await MiniTalk.AuthApi.refreshNotebook(current.notebookRefresh);
    const active=MiniTalk.Store.get("user");
    if(!active||active.isGuest||active.user_id!==current.user_id||active.notebookRefresh!==current.notebookRefresh||verified.user_id!==current.user_id)throw Object.assign(new Error("로그인 계정 변경"),{code:"NOTE_LOGIN_REQUIRED"});
    if(typeof verified.notebookSession!=="string"||!verified.notebookSession.trim())throw new Error("마법노트 토큰 누락");
    const updated={...active,notebookSession:verified.notebookSession};
    rememberedUser=updated;
    MiniTalk.Persistence.set(KEY,updated);
    MiniTalk.Store.set("user",updated);
    return updated;
  }
  function logout(){
    cancelPendingLogin();MiniTalk.Features.MagicNote?.cancel?.();void fetch("/api/magicnote/session",{method:"DELETE",keepalive:true}).catch(()=>{});MiniTalk.AdminSession?.clear?.();MiniTalk.Economy.Runtime?.stop?.();MiniTalk.Realtime.cleanup?.();MiniTalk.Persistence.remove(KEY);rememberedUser=null;location.reload()}
  return{render,restore,returnToLogin,logout,refreshNotebookSession,cancelPendingLogin};
})();
