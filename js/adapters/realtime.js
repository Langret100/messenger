/* ============================================================
   실시간 통신 어댑터
   - 외부 Firebase SDK는 실제 키가 있을 때만 지연 로드합니다.
   - 기능 모듈은 Firebase/localStorage를 직접 호출하지 않습니다.
   - 재로그인·재진입 시 기존 구독과 타이머를 반드시 정리합니다.
   ============================================================ */
MiniTalk.Realtime=(()=>{
  let mode="idle",db=null,user=null,channel=null,heartbeat=null,storageHandler=null,presenceRef=null,connectionError="",firebaseAuthenticated=false;
  let initGeneration=0,transportReady=Promise.resolve("idle"),resolveTransportReady=null,requestedMessageRoom=null,roomListRequested=false,roomIndexReady=Promise.resolve();
  let currentProfiles={},legacyProfiles={},presenceCache={},roomsCache={},roomDirectoryCache={},memberRoomMemberships={};
  let roomCacheWriteQueued=false;
  let messageGeneration=0;let messageUnsub=null,shopInventoryUnsub=null,shopInventoryFallback=false,serverCommandTimer=0,serverCommandPolling=false,serverCommandRepoll=false,lastCommandPollAt=0,groupRoomUnsubs=[];
  const memberSummaryUnsubs=new Map();
  const unsubs=[];
  const handledCommands=new Set();
  const pendingAdminDispatches=new Map();
  const pruneLastAt=new Map();
  const localPrefix="miniTalk.v3.data.";
  const CHAT_PAGE_SIZE=25;

  const validKey=()=>{const k=MiniTalkConfig.firebase.apiKey;return Boolean(k&&!k.includes("__FIREBASE")&&k.length>20)};
  const emit=(type,data)=>MiniTalk.Events.emit(`rt:${type}`,data);
  const localGet=(key,fallback={})=>{try{const raw=localStorage.getItem(localPrefix+key);if(raw===null)return fallback;const parsed=JSON.parse(raw);if(Array.isArray(fallback))return Array.isArray(parsed)?parsed:fallback;if(fallback&&typeof fallback==="object"&&!Array.isArray(fallback))return parsed&&typeof parsed==="object"&&!Array.isArray(parsed)?parsed:fallback;return parsed??fallback}catch{return fallback}};
  const localSet=(key,value)=>{try{localStorage.setItem(localPrefix+key,JSON.stringify(value))}catch(error){if(error?.name==="QuotaExceededError")throw new Error("이 기기의 로컬 저장 공간이 부족합니다.");throw error}};
  const localRemove=key=>{try{localStorage.removeItem(localPrefix+key)}catch{}};
  const memberValue=(role="member")=>({user_id:user.user_id,nickname:user.nickname,role,status:"member",joinedAt:Date.now(),acceptedAt:Date.now()});
  const roomMembers=room=>room?.members&&typeof room.members==="object"&&!Array.isArray(room.members)?room.members:{};
  /* 신규 초대만 status:"invited"로 판정합니다.
     구버전은 초대 순간 멤버로 저장했고 acceptedAt/status를 기록하지 않았으므로
     invitedAt만 보고 미수락 초대로 재해석하면 정상 레거시 방이 사라집니다. */
  const isPendingInviteRecord=member=>Boolean(member&&typeof member==="object"&&String(member.status||"")==="invited");
  const isAcceptedMemberRecord=member=>Boolean(member&&typeof member==="object"&&!isPendingInviteRecord(member));
  function parseLegacyParticipantList(value){
    if(Array.isArray(value))return value;
    if(typeof value!=="string")return[];
    const raw=value.trim();if(!raw)return[];
    if(raw.startsWith("[")){try{const parsed=JSON.parse(raw);if(Array.isArray(parsed))return parsed}catch{}}
    return raw.split(/[,|\n]/).map(item=>item.trim()).filter(Boolean)
  }
  /* 멤버 권한은 닉네임이 아니라 서버의 user_id/내 userRooms 인덱스로만 판정합니다.
     _member는 방 목록용 summary에서만 신뢰하고, 상세 room에 남은 내부 플래그는 권한 판정에 쓰지 않습니다. */
  const isRoomMember=room=>room?.id==="global"||(room?._summary===true&&room?._member===true)||isAcceptedMemberRecord(roomMembers(room)[String(user?.user_id||"")])||String(room?.creator||"")===String(user?.user_id||"");
  const roomSummariesPath=()=>MiniTalkConfig.paths.roomSummaries||"moaru/v3/roomSummaries";
  const ROOM_SUMMARY_CACHE_MAX_IDLE=30*24*60*60*1000;
  const roomSummaryCacheKey=()=>`room.summaryCache.${user?.user_id||"guest"}`;
  function purgeStaleRoomSummaryCaches(){
    const prefix=localPrefix+"room.summaryCache.",at=Date.now();
    try{
      for(let i=localStorage.length-1;i>=0;i--){
        const storageKey=localStorage.key(i);if(!storageKey?.startsWith(prefix))continue;
        let saved=null;try{saved=JSON.parse(localStorage.getItem(storageKey)||"null")}catch{}
        const lastUsed=Number(saved?.lastAccessedAt||saved?.savedAt||0);
        if(!lastUsed||at-lastUsed>=ROOM_SUMMARY_CACHE_MAX_IDLE)localStorage.removeItem(storageKey);
      }
    }catch{}
  }
  function hydrateRoomSummaryCache(){
    purgeStaleRoomSummaryCaches();
    if(!user?.user_id||user.isGuest)return;
    const key=roomSummaryCacheKey(),saved=localGet(key,{}),lastUsed=Number(saved?.lastAccessedAt||saved?.savedAt||0),idle=Date.now()-lastUsed,cached=saved?.rooms;
    if(!lastUsed||idle>=ROOM_SUMMARY_CACHE_MAX_IDLE){localRemove(key);return}
    if(cached&&typeof cached==="object"&&!Array.isArray(cached)&&Object.keys(cached).length){
      roomsCache={...cached};roomDirectoryCache={...roomsCache};
      /* 실제로 재사용한 순간만 마지막 사용 시각을 갱신합니다. */
      try{localSet(key,{...saved,lastAccessedAt:Date.now(),rooms:{...cached}})}catch{}
      publishRooms();
    }
  }
  function persistRoomSummaryCacheSoon(){
    if(roomCacheWriteQueued||!user?.user_id||user.isGuest)return;roomCacheWriteQueued=true;
    queueMicrotask(()=>{roomCacheWriteQueued=false;try{const at=Date.now();localSet(roomSummaryCacheKey(),{savedAt:at,lastAccessedAt:at,rooms:{...roomsCache}})}catch{}})
  }
  const userRoomsPath=userId=>`${MiniTalkConfig.paths.userRooms||"moaru/v3/userRooms"}/${String(userId||"")}`;
  const roomSchemaPath=()=>MiniTalkConfig.paths.roomSchema||"moaru/v3/schema/roomSummaryVersion";
  const roomIndexUsersPath=userId=>`${MiniTalkConfig.paths.roomIndexUsers||"moaru/v3/roomIndexUsers"}/${String(userId||"")}`;
  const requireWritableUser=()=>{if(!user?.user_id||user.isGuest)throw new Error("게스트는 내용을 볼 수만 있습니다.");return user};
  const messagesPath=roomId=>roomId==="global"?MiniTalkConfig.paths.globalMessages:`${MiniTalkConfig.paths.roomMessages}/${roomId}`;
  const commandSignalRoom=userId=>`admin-${String(userId||"").replace(/[^0-9A-Za-z_-]/g,"_").slice(0,100)}`;
  function normalizeRoom(id,value={}){
    const participantSource=value.participants??value.memberNames??value.member_names??(Array.isArray(value.members)||typeof value.members==="string"?value.members:[]);
    const participants=parseLegacyParticipantList(participantSource);
    const members={},structuredMembers=Object.entries(roomMembers(value)),legacyMembers=[],modernNicknames=new Set(),legacyNicknames=new Set();
    structuredMembers.forEach(([key,entry])=>{
      const member=entry&&typeof entry==="object"?entry:{nickname:String(entry||key)};
      const nickname=String(member.nickname||member.name||key).trim();
      const memberId=String(member.user_id||member.userId||key).trim();if(!memberId)return;
      const synthetic=/^legacy-/i.test(String(key))||/^legacy-/i.test(memberId);
      if(synthetic){legacyMembers.push({key,member,memberId,nickname});return}
      /* 동일 계정이 members 안에서 다른 Firebase key로 남아 있어도 실제 user_id 하나로 합칩니다. */
      members[memberId]={...members[memberId],...member,user_id:memberId,nickname:nickname||members[memberId]?.nickname||memberId};
      if(nickname)modernNicknames.add(nickname)
    });
    /* 예전 정규화 결과가 saveRoom을 거쳐 members 안에 legacy-* 로 저장된 방도 있습니다.
       이런 합성 멤버는 실제 user_id 멤버와 같은 닉네임이면 유령 중복이므로 버리고,
       합성 멤버끼리도 같은 닉네임은 한 번만 유지합니다. 실제 user_id가 서로 다른 사용자는
       닉네임이 같아도 절대 합치지 않습니다. */
    legacyMembers.forEach(({member,memberId,nickname})=>{
      if(!nickname||modernNicknames.has(nickname)||legacyNicknames.has(nickname))return;
      legacyNicknames.add(nickname);members[memberId]={...member,user_id:memberId,nickname}
    });
    /* 구형 participants/memberNames는 호환용 미러입니다. 실제 user_id members가 있는 방에서는
       문자열 미러를 다시 멤버로 만들지 않습니다. 명시적 user_id object만 누락 계정을 보완하고,
       진짜 레거시 방에서는 합성 닉네임도 한 번만 복구합니다. */
    const hasModernMembers=modernNicknames.size>0||Object.keys(members).some(id=>!/^legacy-/i.test(id));
    participants.forEach((entry,index)=>{
      const isObject=entry&&typeof entry==="object",explicitId=String(isObject&&(entry.user_id||entry.userId)||"").trim();
      const nickname=String(typeof entry==="string"?entry:(entry?.nickname||entry?.name||"")).trim();if(!nickname)return;
      if(explicitId){if(members[explicitId])return;members[explicitId]={...(isObject?entry:{}),user_id:explicitId,nickname,role:index===0?"owner":"member",joinedAt:Number((isObject&&entry.joinedAt)||0)};modernNicknames.add(nickname);return}
      if(hasModernMembers||modernNicknames.has(nickname)||legacyNicknames.has(nickname))return;
      const memberId=`legacy-${index}-${nickname.replace(/[.#$\[\]/]/g,"-")}`;
      legacyNicknames.add(nickname);members[memberId]={user_id:memberId,nickname,role:index===0?"owner":"member",joinedAt:0}
    });
    const creatorRaw=String(value.creator||value.creator_user_id||value.owner||"");
    /* 방장도 닉네임 일치만으로 현재 사용자라고 간주하지 않습니다. */
    const creator=creatorRaw;
    const lastMessage=String(value.lastMessage||value.last_message||value.preview||"");
    const explicitLastAt=Number(value.lastMessageAt||value.last_message_at||value.latestMessageAt||value.latest_message_at||0);
    const lastMessageAt=explicitLastAt>0?explicitLastAt:(lastMessage?Number(value.updatedAt||value.updated_at||0):0);
    return{...value,id:String(value.id||value.room_id||id),title:String(value.title||value.name||(id==="global"?"전체 대화":"대화방")),creator,members,participants,lastMessage,hasPassword:Boolean(value.hasPassword||value.has_password||value.password),lastMessageAt,_detail:true}
  }
  function roomSummaryValue(room={}){
    const members=roomMembers(room),memberCount=Object.values(members).filter(isAcceptedMemberRecord).length;
    return{id:String(room.id||""),title:String(room.title||room.name||"대화방"),name:String(room.title||room.name||"대화방"),type:String(room.type||"group"),hasPassword:Boolean(room.hasPassword),lastMessage:String(room.lastMessage||room.last_message||room.preview||""),lastMessageEmoticon:room.lastMessageEmoticon||null,lastMessageAt:Number(room.lastMessageAt||room.last_message_at||0),lastMessageUserId:String(room.lastMessageUserId||room.last_message_user_id||""),lastMessageNickname:String(room.lastMessageNickname||room.last_message_nickname||""),updatedAt:Number(room.updatedAt||Date.now()),memberCount}
  }
  function normalizeRoomSummary(id,value={},membership=null){
    const summary=roomSummaryValue({...value,id:String(value.id||id)}),member=Boolean(id==="global"||(membership&&String(membership.status||"")!=="invited"));
    return{...value,...summary,id:String(value.id||id),_summary:true,_detail:false,_member:member,_membership:membership&&typeof membership==="object"?membership:null}
  }
  function membershipValue(member={}){const pending=isPendingInviteRecord(member);return{role:String(member.role||(pending?"invite":"member")),status:pending?"invited":"member",nickname:String(member.nickname||""),joinedAt:Number(member.joinedAt||0),acceptedAt:Number(member.acceptedAt||0),invitedAt:Number(member.invitedAt||0),invitedBy:String(member.invitedBy||"")}}
  const firebaseRoomValue=room=>({...room,name:String(room?.title||room?.name||"대화방")});
  async function passwordHash(password,salt){
    if(!crypto?.subtle||typeof TextEncoder==="undefined")throw new Error("이 브라우저에서는 대화방 비밀번호를 사용할 수 없습니다.");
    const bytes=new TextEncoder().encode(`${salt}:${password}`),digest=await crypto.subtle.digest("SHA-256",bytes);
    return[...new Uint8Array(digest)].map(v=>v.toString(16).padStart(2,"0")).join("")
  }
  function passwordSalt(){const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);return[...bytes].map(v=>v.toString(16).padStart(2,"0")).join("")}

  function addScript(src){return new Promise((resolve,reject)=>{const existing=[...document.scripts].find(s=>s.src===src);if(existing){if(window.firebase)return resolve();existing.addEventListener("load",resolve,{once:true});existing.addEventListener("error",reject,{once:true});return}const script=document.createElement("script");script.src=src;script.onload=resolve;script.onerror=()=>reject(new Error(`SDK 로드 실패: ${src}`));document.head.append(script)})}
  async function loadFirebase(){
    if(!window.firebase?.app)await addScript("https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js");
    if(!window.firebase?.database)await addScript("https://www.gstatic.com/firebasejs/9.23.0/firebase-database-compat.js")
  }

  function watchConnection(database){
    const ref=database.ref(".info/connected");
    let connected=false,waitTimer=0;
    const clearNotice=()=>{if(waitTimer){clearTimeout(waitTimer);waitTimer=0}};
    const scheduleNotice=()=>{clearNotice();waitTimer=setTimeout(()=>{if(!connected)emit("connection-wait",{state:navigator.onLine===false?"offline":"waiting"})},8000)};
    const onValue=snapshot=>{connected=snapshot.val()===true;if(connected){clearNotice();emit("connection-wait",{state:"connected"})}else scheduleNotice()};
    const onOffline=()=>{if(!connected)emit("connection-wait",{state:"offline"})};
    const onOnline=()=>{if(!connected)scheduleNotice()};
    const onError=error=>{clearNotice();emit("connection-wait",{state:"error"});console.warn("Firebase 연결 상태 확인 실패",error)};
    addEventListener("offline",onOffline);addEventListener("online",onOnline);ref.on("value",onValue,onError);
    unsubs.push(()=>{clearNotice();ref.off("value",onValue);removeEventListener("offline",onOffline);removeEventListener("online",onOnline)})
  }

  function bind(ref,event,fn,errorMessage="실시간 데이터를 읽지 못했습니다."){
    const fail=error=>{console.error(errorMessage,error);emit("error",{message:errorMessage,code:String(error?.code||"")})};
    ref.on(event,fn,fail);const off=()=>ref.off(event,fn);unsubs.push(off);return off
  }
  function bindFirstValue(ref,fn,errorMessage="실시간 데이터를 읽지 못했습니다."){
    return new Promise(resolve=>{let pending=true;const finish=()=>{if(!pending)return;pending=false;resolve()};const success=snapshot=>{try{fn(snapshot)}finally{finish()}};const fail=error=>{console.error(errorMessage,error);emit("error",{message:errorMessage,code:String(error?.code||"")});finish()};ref.on("value",success,fail);unsubs.push(()=>ref.off("value",success))})
  }
  function normalizeProfiles(source={}){
    const result={};
    Object.entries(source||{}).forEach(([key,raw])=>{
      const rawAvatar=typeof raw==="string"?raw:"",value=raw&&typeof raw==="object"?raw:{};
      const userId=String(value.user_id||value.userId||value.uid||key);
      const nickname=String(value.nickname||value.name||value.username||key);
      const avatar=String(value.avatar||value.profileImage||value.profile_image||value.profileImageUrl||value.profile_image_url||value.avatarUrl||value.photoURL||value.photoUrl||value.imageUrl||value.image_url||value.picture||value.image||rawAvatar||"");
      const statusMsg=String(value.statusMsg||value.statusMessage||value.status_message||value.status||"");
      const profile={...value,user_id:userId,nickname,avatar,statusMsg};
      result[key]=profile;result[userId]=profile;if(nickname)result[nickname]=profile;
    });
    return result
  }
  function publishProfiles(){emit("profiles",{...normalizeProfiles(legacyProfiles),...normalizeProfiles(currentProfiles)})}
  const profileCacheType=kind=>`profile-${kind}`;
  async function startProfileCollection(ref,kind,label){
    const generation=initGeneration,profileOwner=user?.user_id,active=()=>generation===initGeneration&&profileOwner===user?.user_id;
    const cacheType=profileCacheType(kind),assign=(key,value)=>{if(kind==="legacy")legacyProfiles[key]=value;else currentProfiles[key]=value};
    const removeLocal=key=>{if(kind==="legacy")delete legacyProfiles[key];else delete currentProfiles[key]};
    let cached=[];
    try{cached=await MiniTalk.DataCache?.list?.(cacheType)||[]}catch{}
    if(!active())return;
    if(cached.length){
      cached.forEach(row=>assign(row.key,row.value||{}));publishProfiles();
      const path=kind==="legacy"?MiniTalkConfig.paths.legacyProfiles:MiniTalkConfig.paths.profiles;
      try{
        const serverKeys=await shallowChildKeys(path);if(!active())return;const serverSet=new Set(serverKeys),cachedKeys=new Set(cached.map(row=>row.key));
        for(const row of cached)if(!serverSet.has(row.key)){removeLocal(row.key);MiniTalk.DataCache?.remove?.(cacheType,row.key).catch(()=>{})}
        for(const key of serverKeys)if(!cachedKeys.has(key)){const snap=await ref.child(key).once("value");if(!active())return;if(snap.exists()){const value=snap.val()||{};assign(key,value);MiniTalk.DataCache?.put?.(cacheType,key,value,{sortAt:Number(value?.updatedAt)||0}).catch(()=>{})}}
        publishProfiles();cached=await MiniTalk.DataCache?.list?.(cacheType)||cached;
      }catch(error){console.warn(`${label} 캐시 키 동기화 실패`,error)}
    }
    let latest=cached.reduce((max,row)=>Math.max(max,Number(row.value?.updatedAt)||0),0);
    if(!cached.length){
      try{
        const snapshot=await ref.once("value");if(!active())return;const source=snapshot.val()||{};
        Object.entries(source).forEach(([key,value])=>{assign(key,value||{});latest=Math.max(latest,Number(value?.updatedAt)||0);MiniTalk.DataCache?.put?.(cacheType,key,value||{},{sortAt:Number(value?.updatedAt)||0}).catch(()=>{})});
        publishProfiles();
      }catch(error){console.error(`${label} 목록을 읽지 못했습니다.`,error);emit("error",{message:`${label} 목록을 읽지 못했습니다.`,code:String(error?.code||"")})}
    }
    if(!active())return;
    const merge=(snapshot)=>{if(!active())return;const value=snapshot.val()||{},key=snapshot.key;if(JSON.stringify((kind==="legacy"?legacyProfiles:currentProfiles)[key])===JSON.stringify(value))return;assign(key,value);MiniTalk.DataCache?.put?.(cacheType,key,value,{sortAt:Number(value?.updatedAt)||0}).catch(()=>{});publishProfiles()};
    const drop=snapshot=>{removeLocal(snapshot.key);MiniTalk.DataCache?.remove?.(cacheType,snapshot.key).catch(()=>{});publishProfiles()};
    /* 캐시 이후의 변경분과 마지막 저장 시각에 해당하는 프로필만 확인합니다.
       수정/삭제 감시도 같은 범위에 붙입니다. 전체 ref에 붙이면 SDK가 모든 사진을 다시 받습니다.
       마지막 밀리초는 포함하여 같은 시각에 저장된 변경을 놓치지 않습니다. */
    const delta=ref.orderByChild("updatedAt").startAt(Math.max(1,latest));
    delta.on("child_added",merge,error=>console.warn(`${label} 신규 프로필 동기화 실패`,error));
    delta.on("child_changed",merge,error=>console.warn(`${label} 프로필 변경 동기화 실패`,error));
    delta.on("child_removed",drop,error=>console.warn(`${label} 프로필 삭제 동기화 실패`,error));
    unsubs.push(()=>delta.off("child_added",merge),()=>delta.off("child_changed",merge),()=>delta.off("child_removed",drop));
  }
  function beginTransportInit(){
    const generation=++initGeneration;
    mode="initializing";
    transportReady=new Promise(resolve=>{resolveTransportReady=resolve});
    return generation
  }
  function finishTransportInit(generation,nextMode){
    if(generation!==initGeneration)return false;
    mode=nextMode;
    resolveTransportReady?.(mode);resolveTransportReady=null;
    return true
  }
  async function awaitTransport(){
    if(mode==="initializing")await transportReady;
    return mode
  }
  function deferSubscription(setup){
    let closed=false,off=null;
    const attach=()=>{if(closed)return;try{off=setup()||null}catch(error){console.warn("실시간 구독 연결 실패",error)}};
    if(mode==="initializing")transportReady.then(attach);else attach();
    return()=>{closed=true;try{off?.()}catch{};off=null}
  }

  function cleanup(){
    const previousUser=user;
    initGeneration++;resolveTransportReady?.("idle");resolveTransportReady=null;transportReady=Promise.resolve("idle");roomIndexReady=Promise.resolve();requestedMessageRoom=null;roomListRequested=false;
    messageUnsub?.();messageUnsub=null;
    clearGroupRoomSubscription();clearMemberSummarySubscriptions();
    shopInventoryUnsub?.();shopInventoryUnsub=null;shopInventoryFallback=false;
    while(unsubs.length){try{unsubs.pop()()}catch{}}
    if(heartbeat){clearInterval(heartbeat);heartbeat=null}
    if(serverCommandTimer){clearInterval(serverCommandTimer);serverCommandTimer=0}serverCommandPolling=false;serverCommandRepoll=false;lastCommandPollAt=0;
    if(storageHandler){removeEventListener("storage",storageHandler);storageHandler=null}
    if(channel){channel.close();channel=null}
    if(mode==="firebase"&&presenceRef){presenceRef.update({online:false,lastSeen:firebase.database.ServerValue.TIMESTAMP}).catch(()=>{});presenceRef=null}
    if(mode==="local"&&previousUser?.user_id){try{const all=localGet("presence",{});if(all[previousUser.user_id]){all[previousUser.user_id].online=false;all[previousUser.user_id].lastSeen=Date.now();localSet("presence",all)}}catch{}}
    previewRepairs.clear();summaryRevisions.clear();
    memberRoomMemberships={};roomsCache={};roomDirectoryCache={};handledCommands.clear();pendingAdminDispatches.clear();pruneLastAt.clear();
  }

  function makePacket(type,data){return{type,data,id:crypto.randomUUID(),at:Date.now()}}
  function broadcast(type,data){const packet=makePacket(type,data);if(channel)channel.postMessage(packet);else localStorage.setItem(localPrefix+"pulse",JSON.stringify(packet));handleLocal(packet)}
  function handleLocal(packet){
    if(!packet?.type)return;
    const {type,data}=packet;
    if(type==="message")emit("message",data);
    else if(type==="rooms")emit("rooms",data);
    else if(type==="presence")emit("presence",data);
    else if(type==="profiles")emit("profiles",data);
    else if(type==="shop-inventory"&&data.target===user?.user_id)emit("shop-inventory",localGet(`shop.inventory.${user.user_id}`,{}));
    else if(type==="task"&&data.target===user?.user_id)emit("tasks",localGet(`tasks.${user.user_id}`,{}));
    else if(type==="command"&&data.target===user?.user_id){const cmd=data.command;if(cmd?.id&&!handledCommands.has(cmd.id)){handledCommands.add(cmd.id);emit("command",cmd)}}
  }

  async function init(nextUser){
    cleanup();user=nextUser;db=null;connectionError="";firebaseAuthenticated=false;shopInventoryFallback=false;currentProfiles={};legacyProfiles={};presenceCache={};roomsCache={};roomDirectoryCache={};memberRoomMemberships={};roomIndexReady=Promise.resolve();
    const generation=beginTransportInit();hydrateRoomSummaryCache();
    // 사용자 신원 확인은 Apps Script 로그인에서 끝냅니다. Firebase 데이터 채널은 별도로 준비하며 첫 화면 진입을 막지 않습니다.
    let nextMode="local";
    if(validKey()&&!nextUser?.isGuest){
      try{
        await loadFirebase();
        if(generation!==initGeneration)return"idle";
        if(!firebase.apps.length)firebase.initializeApp(MiniTalkConfig.firebase);
        db=firebase.database();nextMode="firebase";watchConnection(db);startFirebase();
      }catch(error){connectionError=String(error?.code||error?.message||error);console.warn("Firebase 초기화 실패, 로컬 모드로 전환",error);db=null;nextMode="local"}
    }
    if(generation!==initGeneration)return"idle";
    finishTransportInit(generation,nextMode);
    MiniTalk.Store.set("transport",mode);
    if(mode==="firebase")roomIndexReady=prepareRoomIndexes().catch(error=>{console.error("대화방 경량 인덱스 준비 실패",error);emit("error",{message:"대화방 목록을 준비하지 못했습니다.",code:String(error?.code||"")})});
    else if(mode==="local")await startLocal();
    if(!nextUser?.isGuest)startServerCommandPolling();
    return mode;
  }

  function publishRooms(){persistRoomSummaryCacheSoon();emit("rooms",{...(roomListRequested?roomDirectoryCache:roomsCache)})}
  function clearGroupRoomSubscription(){while(groupRoomUnsubs.length){try{groupRoomUnsubs.pop()()}catch{}}}
  function clearMemberSummarySubscriptions(){for(const off of memberSummaryUnsubs.values()){try{off()}catch{}}memberSummaryUnsubs.clear()}
  function previewFromMessage(value={}){const type=value.type||(value.fileUrl?"file":(value.image||value.imageUrl?"image":"text"));return type==="file"?`[파일] ${value.fileName||"파일"}`:type==="image"?"[사진]":String(value.text||"")}
  async function lastMessageSummary(roomId,room){
    if(String(room.lastMessage||"").trim()&&room.lastMessageUserId)return roomSummaryValue(room);
    // Only legacy/missing previews need this repair. A one-row query never downloads 25 messages.
    const base=db.ref(messagesPath(roomId)).orderByChild("ts");let query=base,latest=null;
    for(let attempt=0;attempt<100;attempt++){
      const snap=await query.limitToLast(1).once("value");latest=null;snap.forEach(child=>{latest={...(child.val()||{}),id:child.key}});
      if(!latest||latest.type!=="game"||latest.game?.kind==="game-invite")break;
      query=base.endBefore(Number(latest.ts)||0,latest.id);
    }
    if(!latest)return {...roomSummaryValue(room),previewVersion:1};
    if(latest.type==="game"&&latest.game?.kind!=="game-invite"){
      const cached=await MiniTalk.DataCache?.getMessages?.(user.user_id+"|"+roomId,CHAT_PAGE_SIZE)||[];
      latest=[...cached].reverse().find(row=>row.type!=="game"||row.game?.kind==="game-invite")||null;
    }
    return {...roomSummaryValue({...room,lastMessage:latest?previewFromMessage(latest):"",lastMessageAt:latest?(Number(latest.ts)||Number(latest.clientTs)||0):0,lastMessageUserId:String(latest?.user_id||""),lastMessageNickname:String(latest?.nickname||"")}),previewVersion:1};
  }
  async function repairMemberPreview(roomId,value,revision){
    const generation=initGeneration;
    const cached=await MiniTalk.DataCache?.getMessages?.(user.user_id+"|"+roomId,CHAT_PAGE_SIZE)||[];
    const candidate=[...cached].filter(row=>row.type!=="game"||row.game?.kind==="game-invite").sort((a,b)=>(Number(b.ts)||Number(b.clientTs)||0)-(Number(a.ts)||Number(a.clientTs)||0))[0];
    const cachedAt=Number(candidate?.ts)||Number(candidate?.clientTs)||0;
    let preview;
    if(candidate&&cachedAt>=Number(value.lastMessageAt||0)&&cachedAt>=Number(value.updatedAt||0))preview={...value,lastMessage:previewFromMessage(candidate),lastMessageAt:cachedAt,lastMessageUserId:String(candidate.user_id||""),lastMessageNickname:String(candidate.nickname||""),previewVersion:1};
    else{
      const detail=await getRoom(roomId);
      const source=detail&&Number(detail.lastMessageAt||0)>=Number(value.lastMessageAt||0)?{...value,...detail,id:roomId}:value;
      preview=await lastMessageSummary(roomId,source);
      preview.previewVersion=1;
    }
    if(generation!==initGeneration||summaryRevisions.get(roomId)!==revision||!canReadRoomMessages(roomId))return null;
    const ref=db.ref(roomSummariesPath()+"/"+roomId);
    // Never overwrite a new message sent while the one-time repair was in flight.
    const result=await ref.transaction(current=>{
      if(!current||String(current.lastMessage||"").trim()&&current.lastMessageUserId)return;
      if(Number(current.lastMessageAt||0)>Number(value.lastMessageAt||0))return;
      return {...current,lastMessage:preview.lastMessage,lastMessageAt:preview.lastMessageAt,lastMessageUserId:preview.lastMessageUserId,lastMessageNickname:preview.lastMessageNickname,lastMessageEmoticon:preview.lastMessageEmoticon||null,previewVersion:1};
    },undefined,false);
    return result.snapshot?.val?.()||preview;
  }
  async function migrateAllRoomSummaries(){
    const roomsRef=db.ref(MiniTalkConfig.paths.rooms),snap=await roomsRef.once("value"),source=snap.val()||{},updates={};
    for(const [id,value] of Object.entries(source)){
      const room=normalizeRoom(id,value||{}),summary=roomSummaryValue(room);updates[`${roomSummariesPath()}/${id}`]=summary;
      Object.entries(roomMembers(room)).forEach(([memberId,member])=>{if(memberId&&!memberId.startsWith("legacy-"))updates[`${userRoomsPath(memberId)}/${id}`]=membershipValue(member)});
      if(isRoomMember(room))updates[`${userRoomsPath(user.user_id)}/${id}`]=membershipValue(roomMembers(room)[user.user_id]||{nickname:user.nickname,role:room.creator===user.user_id?"owner":"member"})
    }
    updates[roomSchemaPath()]=1;await db.ref().update(updates)
  }
  async function ensureCurrentUserRoomIndex(){
    const readyRef=db.ref(roomIndexUsersPath(user.user_id)),ready=await readyRef.once("value");if(Number(ready.val()||0)>=1)return;
    const ref=db.ref(userRoomsPath(user.user_id)),roomsSnap=await db.ref(MiniTalkConfig.paths.rooms).once("value"),updates={};
    for(const [id,value] of Object.entries(roomsSnap.val()||{})){
      const room=normalizeRoom(id,value||{});if(!isRoomMember(room))continue;
      updates[id]=membershipValue(roomMembers(room)[user.user_id]||{nickname:user.nickname,role:room.creator===user.user_id?"owner":"member"});
      const summarySnap=await db.ref(`${roomSummariesPath()}/${id}`).once("value");if(!summarySnap.exists())await db.ref(`${roomSummariesPath()}/${id}`).set(await lastMessageSummary(id,room))
    }
    if(Object.keys(updates).length)await ref.update(updates);await readyRef.set(1)
  }
  const previewRepairs=new Map(),summaryRevisions=new Map();
  function attachMemberSummary(roomId,membership){
    memberRoomMemberships[roomId]=membership&&typeof membership==="object"?membership:{role:"member",status:"member"};
    memberSummaryUnsubs.get(roomId)?.();
    const generation=initGeneration,ownerId=user.user_id;
    const active=()=>generation===initGeneration&&ownerId===user?.user_id&&Boolean(memberRoomMemberships[roomId]);
    const ref=db.ref(`${roomSummariesPath()}/${roomId}`),onValue=async snapshot=>{
      if(!active())return;
      const revision=(summaryRevisions.get(roomId)||0)+1;summaryRevisions.set(roomId,revision);
      let value=snapshot.val();
      if(!value){const detail=await getRoom(roomId).catch(()=>null);if(!active())return;if(!detail){db.ref(`${userRoomsPath(user.user_id)}/${roomId}`).remove().catch(()=>{});delete memberRoomMemberships[roomId];delete roomsCache[roomId];delete roomDirectoryCache[roomId];publishRooms();return}value=roomSummaryValue(detail);ref.set(value).catch(()=>{})}
      const member=memberRoomMemberships[roomId];
      if(String(member?.status||"")!=="invited"&&(!String(value.lastMessage||"").trim()||!value.lastMessageUserId)&&Number(value.previewVersion||0)<1){
        if(!previewRepairs.has(roomId)){
          const task=repairMemberPreview(roomId,value,revision);previewRepairs.set(roomId,task);
          try{const repaired=await task;if(repaired)value=repaired}catch(error){console.warn("대화방 최신 글 요약 복구 실패",error)}finally{if(previewRepairs.get(roomId)===task)previewRepairs.delete(roomId)}
        }
      }
      if(!active()||summaryRevisions.get(roomId)!==revision)return;
      const next=normalizeRoomSummary(roomId,value,memberRoomMemberships[roomId]);roomsCache[roomId]=next;if(roomListRequested)roomDirectoryCache[roomId]=next;publishRooms()
    };
    ref.on("value",onValue,error=>console.warn("내 대화방 요약을 읽지 못했습니다.",error));memberSummaryUnsubs.set(roomId,()=>ref.off("value",onValue))
  }
  async function validateIndexedMembership(roomId,membership){
    const value=membership&&typeof membership==="object"?membership:{};
    const status=String(value.status||"");
    if(status==="invited"&&requestedMessageRoom===String(roomId))unsubscribeMessages();
    if(roomId==="global"||status==="member"){attachMemberSummary(roomId,value);return}
    if(status==="invited"){
      /* 신규 초대는 방이 삭제된 경우에만 인덱스를 정리합니다. */
      const detail=await getRoom(roomId).catch(()=>null);
      if(!detail){await db.ref(`${userRoomsPath(user.user_id)}/${roomId}`).remove().catch(()=>{});return}
      attachMemberSummary(roomId,value);return
    }
    /*
     * status가 없는 값은 구버전 userRooms 데이터입니다.
     * 구버전에는 "초대 수락" 상태 자체가 없어서 실제 사용방과 미방문 초대를
     * 서버 데이터만으로 안전하게 구분할 수 없습니다. 따라서 자동 삭제/강등하지 않고
     * 기존 소속으로 보존합니다. 앞으로 생성되는 초대만 status:"invited"를 사용합니다.
     */
    attachMemberSummary(roomId,{...value,status:"member",legacy:true});
  }
  function startMemberRoomIndexSubscription(){
    clearMemberSummarySubscriptions();const ref=db.ref(userRoomsPath(user.user_id));
    const add=s=>{validateIndexedMembership(s.key,s.val()||{}).catch(error=>console.warn("대화방 소속 인덱스 검증 실패",error))};
    const change=s=>{validateIndexedMembership(s.key,s.val()||{}).catch(error=>console.warn("대화방 소속 인덱스 검증 실패",error))};
    const remove=s=>{memberSummaryUnsubs.get(s.key)?.();memberSummaryUnsubs.delete(s.key);delete memberRoomMemberships[s.key];delete roomsCache[s.key];delete roomDirectoryCache[s.key];if(requestedMessageRoom===String(s.key))unsubscribeMessages();publishRooms()};
    bind(ref,"child_added",add,"내 대화방 인덱스를 읽지 못했습니다.");bind(ref,"child_changed",change,"내 대화방 인덱스를 읽지 못했습니다.");bind(ref,"child_removed",remove,"내 대화방 인덱스를 읽지 못했습니다.")
  }
  async function ensureGlobalRoom(){
    const detailRef=db.ref(`${MiniTalkConfig.paths.rooms}/global`),snap=await detailRef.child("name").once("value");let room=snap.exists()?normalizeRoom("global",{id:"global",name:String(snap.val()||"전체 대화")}):null;
    if(!room){room=normalizeRoom("global",{id:"global",name:"전체 대화",title:"전체 대화",type:"group",createdAt:Date.now(),updatedAt:Date.now(),lastMessage:""});await detailRef.set(firebaseRoomValue(room));MiniTalk.Chat.ServerBackup?.room("CREATE",room)}
    const summaryRef=db.ref(`${roomSummariesPath()}/global`),summarySnap=await summaryRef.once("value");if(!summarySnap.exists())await summaryRef.set(await lastMessageSummary("global",room));
    await db.ref(`${userRoomsPath(user.user_id)}/global`).set({role:"member",status:"member",nickname:user.nickname,joinedAt:Number(room.createdAt||Date.now()),acceptedAt:Number(room.createdAt||Date.now()),invitedAt:0,invitedBy:""})
  }
  async function prepareRoomIndexes(){
    await ensureGlobalRoom();const schema=await db.ref(roomSchemaPath()).once("value");if(Number(schema.val()||0)<1)await migrateAllRoomSummaries();await ensureCurrentUserRoomIndex();startMemberRoomIndexSubscription()
  }

  function stopRoomListSubscription(){roomListRequested=false;clearGroupRoomSubscription();roomDirectoryCache={...roomsCache};publishRooms()}
  async function startRoomListSubscription(){
    roomListRequested=true;await awaitTransport();await roomIndexReady;if(!roomListRequested)return;
    if(mode!=="firebase"||!db){emit("rooms",localGet("rooms",{}));return}
    clearGroupRoomSubscription();roomDirectoryCache={...roomsCache};publishRooms();
    const query=db.ref(roomSummariesPath()).orderByChild("lastMessageAt").startAt(1);
    const upsert=s=>{roomDirectoryCache[s.key]=normalizeRoomSummary(s.key,s.val()||{},memberRoomMemberships[s.key]||null);publishRooms()};
    const remove=s=>{delete roomDirectoryCache[s.key];publishRooms()};
    query.on("child_added",upsert,error=>console.warn("그룹 대화방 요약을 읽지 못했습니다.",error));query.on("child_changed",upsert,error=>console.warn("그룹 대화방 요약을 읽지 못했습니다.",error));query.on("child_removed",remove,error=>console.warn("그룹 대화방 요약을 읽지 못했습니다.",error));
    groupRoomUnsubs.push(()=>query.off("child_added",upsert),()=>query.off("child_changed",upsert),()=>query.off("child_removed",remove))
  }

  function startFirebase(){
    const presenceListRef=db.ref(MiniTalkConfig.paths.presence);
    const legacyProfilesRef=db.ref(MiniTalkConfig.paths.legacyProfiles);
    const currentProfilesRef=db.ref(MiniTalkConfig.paths.profiles);

    // 프로필은 IndexedDB 캐시를 즉시 사용하고, 이후에는 updatedAt 이후 변경분만 보충합니다.
    // 전체 프로필의 대용량 avatar 문자열을 매 로그인마다 다시 받지 않습니다.
    startProfileCollection(legacyProfilesRef,"legacy","기존 프로필").catch(error=>console.warn("기존 프로필 캐시 동기화 실패",error));
    startProfileCollection(currentProfilesRef,"current","프로필").catch(error=>console.warn("프로필 캐시 동기화 실패",error));

    presenceRef=db.ref(`${MiniTalkConfig.paths.presence}/${user.user_id}`);
    presenceRef.set({user_id:user.user_id,nickname:user.nickname,online:true,lastSeen:firebase.database.ServerValue.TIMESTAMP}).catch(error=>console.warn("접속 상태 기록 실패",error));
    presenceRef.onDisconnect().update({online:false,lastSeen:firebase.database.ServerValue.TIMESTAMP}).catch(error=>console.warn("접속 종료 상태 예약 실패",error));
    /* child_added가 기존 접속자도 처음 한 번씩 전달하므로 once("value")로 전체 목록을 중복 다운로드하지 않습니다. */
    bind(presenceListRef,"child_added",s=>{const next=s.val()||{};if(JSON.stringify(presenceCache[s.key])===JSON.stringify(next))return;presenceCache[s.key]=next;emit("presence",{...presenceCache})},"접속 상태를 읽지 못했습니다.");
    bind(presenceListRef,"child_changed",s=>{presenceCache[s.key]=s.val()||{};emit("presence",{...presenceCache})},"접속 상태를 읽지 못했습니다.");
    bind(presenceListRef,"child_removed",s=>{delete presenceCache[s.key];emit("presence",{...presenceCache})},"접속 상태를 읽지 못했습니다.");

    shopInventoryFallback=true;emit("shop-inventory",localGet(`shop.inventory.${user.user_id}`,{}));emit("tasks",{});
    bind(db.ref(`signals/${commandSignalRoom(user.user_id)}/wakeup`),"value",snapshot=>{if(snapshot.exists())pollServerCommands(true)},"관리자 알림 신호를 읽지 못했습니다.");
  }

  async function startLocal(){
    if("BroadcastChannel" in window){channel=new BroadcastChannel("mini-talk-v3");channel.onmessage=e=>handleLocal(e.data)}
    else{storageHandler=e=>{if(e.key===localPrefix+"pulse"&&e.newValue){try{handleLocal(JSON.parse(e.newValue))}catch{}}};addEventListener("storage",storageHandler)}
    await ensureDefaultRoom();updatePresence();heartbeat=setInterval(updatePresence,15000);
    emit("rooms",localGet("rooms",{}));emit("profiles",localGet("profiles",{}));emit("tasks",localGet(`tasks.${user.user_id}`,{}));emit("shop-inventory",localGet(`shop.inventory.${user.user_id}`,{}));
  }

  async function pollServerCommands(force=false){
    if(!user?.user_id||user.isGuest||!MiniTalk.AuthApi?.userCommands)return;
    // Hidden Firebase clients still receive immediate wakeups; only the recovery poll is sparse.
    if(!force&&mode==="firebase"&&document.visibilityState==="hidden"&&lastCommandPollAt>0&&Date.now()-lastCommandPollAt<300000)return;
    if(serverCommandPolling){serverCommandRepoll=true;return}
    lastCommandPollAt=Date.now();
    serverCommandPolling=true;
    const coinRevision=MiniTalk.Economy.CoinWallet?.revision?.() ?? 0;
    const commandGeneration=initGeneration,commandUserId=user.user_id;
    try{
      const commandState=await MiniTalk.AuthApi.userCommands(user.user_id),commands=Array.isArray(commandState)?commandState:(commandState?.commands||[]),ack=[];
      if(commandGeneration!==initGeneration||commandUserId!==user?.user_id)return;
      for(const command of commands){
        if(!command?.id||handledCommands.has(command.id)){if(command?.id)ack.push(command.id);continue}
        handledCommands.add(command.id);ack.push(command.id);
        if(command.type==="TASK"){
          const task={...(command.payload?.task||command.payload||{}),id:command.id,status:"open",createdAt:command.createdAt||Date.now(),issuedBy:command.issuedBy||"admin"};
          const current={...(MiniTalk.Store.get("tasks")||{}),[task.id]:task};localSet(`server.tasks.${user.user_id}`,current);emit("tasks",current);
        }else emit("command",command);
      }
      const hasCoinCommand=commands.some(command=>command?.type==="COIN_REWARD"||command?.type==="TASK_COMPLETED");
      if(MiniTalk.Realtime?.getMode?.()==="firebase"&&MiniTalk.Economy.Runtime){
        // Firebase 경제 런타임이 현재값의 권위 저장소입니다. user_commands의 coin은
        // Sheets 백업이 끝나기 전의 과거 총량일 수 있으므로 화면 잔액을 절대 덮지 않습니다.
        if(hasCoinCommand)MiniTalk.Economy.CoinWallet?.refresh?.(true).catch(()=>{});
      }else if(commandState?.coin!==null&&commandState?.coin!==undefined&&String(commandState.coin).trim()!==""&&Number.isSafeInteger(Number(commandState.coin))){
        MiniTalk.Economy.CoinWallet?.setServerSnapshot?.(Number(commandState.coin),coinRevision,"command-sync");
      }else if(hasCoinCommand)MiniTalk.Economy.CoinWallet?.refresh?.(true).catch(()=>{});
      if(ack.length)await MiniTalk.AuthApi.userCommands(commandUserId,ack);
    }catch(error){console.warn("서버 명령 확인 실패",error)}finally{if(commandGeneration===initGeneration){serverCommandPolling=false;if(serverCommandRepoll){serverCommandRepoll=false;queueMicrotask(()=>pollServerCommands(true))}}}
  }
  function startServerCommandPolling(){
    const saved=localGet(`server.tasks.${user.user_id}`,{});if(Object.keys(saved).length)emit("tasks",{...(MiniTalk.Store.get("tasks")||{}),...saved});
    /* Firebase wakeup 신호는 즉시 반응용으로 유지합니다.
     * Apps Script 명령 큐는 보조 복구용이며, 화면 표시 중 30초/숨김 중 5분 간격입니다.
     * 이 폴링은 Apps Script 요청이며 Firebase Realtime Database 다운로드량과는 별개입니다. */
    pollServerCommands();
    const onVisible=()=>{if(document.visibilityState!=="hidden")pollServerCommands(true)};
    document.addEventListener?.("visibilitychange",onVisible);unsubs.push(()=>document.removeEventListener?.("visibilitychange",onVisible));
    if(!serverCommandTimer)serverCommandTimer=setInterval(pollServerCommands,30000);
  }

  async function ensureDefaultRoom(){
    const room={id:"global",name:"전체 대화",title:"전체 대화",type:"group",updatedAt:Date.now(),lastMessage:""};
    if(mode==="firebase"){const ref=db.ref(`${MiniTalkConfig.paths.rooms}/global`);const snap=await ref.once("value");let value=snap.val();if(!snap.exists()){await ref.set(room);MiniTalk.Chat.ServerBackup?.room("CREATE",room);value=room}roomsCache.global=normalizeRoom("global",value||room);emit("rooms",{...roomsCache})}
    else{const rooms=localGet("rooms",{});if(!rooms.global){rooms.global=room;localSet("rooms",rooms)}}
  }
  function updatePresence(){const all=localGet("presence",{}),now=Date.now();for(const id of Object.keys(all))all[id].online=Boolean(all[id].online&&now-(all[id].lastSeen||0)<45000);all[user.user_id]={user_id:user.user_id,nickname:user.nickname,online:true,lastSeen:now};localSet("presence",all);broadcast("presence",all)}

  function unsubscribeMessages(){messageGeneration++;requestedMessageRoom=null;messageUnsub?.();messageUnsub=null}
  function canReadRoomMessages(roomId){
    if(String(roomId)==="global")return true;
    const membership=memberRoomMemberships[String(roomId)];
    return membership?String(membership.status||"")!=="invited":isRoomMember(roomsCache[String(roomId)]);
  }
  async function subscribeMessages(roomId){
    unsubscribeMessages();const generation=messageGeneration;requestedMessageRoom=String(roomId);emit("message-reset",roomId);
    const cacheRoom=`${user.user_id}|${roomId}`,cachedRaw=await MiniTalk.DataCache?.getMessages?.(cacheRoom,CHAT_PAGE_SIZE)||[],cached=[];
    cached.push(...cachedRaw.filter(Boolean));
    if(generation!==messageGeneration||requestedMessageRoom!==String(roomId))return;
    cached.filter(message=>message.type!=="game").forEach(message=>emit("message",message));
    await awaitTransport();
    if(generation!==messageGeneration||requestedMessageRoom!==String(roomId))return;
    if(mode==="firebase"&&db){
      if(!canReadRoomMessages(roomId)){unsubscribeMessages();return}
      if(cached.some(message=>message.type==="game")){
        // Game cleanup deletes transient packets. Check their IDs, never download cached photos to validate them.
        const serverIds=new Set(await shallowChildKeys(messagesPath(roomId)));
        if(generation!==messageGeneration||requestedMessageRoom!==String(roomId))return;
        for(let i=cached.length-1;i>=0;i--)if(cached[i].type==="game"&&!serverIds.has(cached[i].id)){MiniTalk.DataCache?.removeMessage?.(cacheRoom,cached[i].id).catch(()=>{});cached.splice(i,1)}
        cached.filter(message=>message.type==="game").forEach(message=>emit("message",message));
      }
      const lastTs=cached.reduce((max,message)=>Math.max(max,Number(message?.ts)||Number(message?.clientTs)||0),0);
      const base=db.ref(messagesPath(roomId)).orderByChild("ts");
      const newest=[...cached].sort((a,b)=>(Number(b.ts)||Number(b.clientTs)||0)-(Number(a.ts)||Number(a.clientTs)||0)||(String(b.id)>String(a.id)?1:String(b.id)<String(a.id)?-1:0))[0];
      const ref=cached.length&&lastTs>0?base.startAfter(lastTs,String(newest.id)).limitToLast(CHAT_PAGE_SIZE):base.limitToLast(CHAT_PAGE_SIZE);
      const fn=s=>{if(!alive||generation!==messageGeneration)return;const value=s.val()||{},message={...value,id:s.key,roomId:value.roomId||roomId};MiniTalk.DataCache?.putMessage?.(cacheRoom,message).catch(()=>{});emit("message",message)};
      const fail=error=>{console.error("대화내역 구독 실패",error);emit("error",{message:"대화내역을 읽을 권한이 없습니다.",code:String(error?.code||"")})};
      let alive=true;
      const drop=async snapshot=>{
        // A limited query emits child_removed on window eviction as well as deletion.
        // Check only the timestamp scalar, never re-fetch the old photo/file body.
        try{
          const exists=await db.ref(messagesPath(roomId)+"/"+snapshot.key+"/ts").once("value");
          if(!alive||requestedMessageRoom!==String(roomId)||exists.exists())return;
          MiniTalk.DataCache?.removeMessage?.(cacheRoom,snapshot.key).catch(()=>{});emit("message-removed",{roomId,id:snapshot.key});
        }catch(error){console.warn("메시지 삭제 확인 실패",error)}
      };
      // All events use the same bounded query (newer than cache on a warm open). An unfiltered changed/removed
      // listener would download the whole room even if its callback stays silent.
      ref.on("child_added",fn,fail);ref.on("child_changed",fn,fail);ref.on("child_removed",drop,fail);
      // Existing immutable text/photos stay local. Only unfinished file rows need a completion listener.
      const pendingOffs=cached.filter(row=>row.type==="file"&&row.uploadState==="pending").map(row=>{
        const pendingRef=db.ref(messagesPath(roomId)+"/"+row.id),pendingFn=snapshot=>{if(alive&&snapshot.exists())fn(snapshot)};
        pendingRef.on("value",pendingFn,fail);return()=>pendingRef.off("value",pendingFn);
      });
      messageUnsub=()=>{alive=false;ref.off("child_added",fn);ref.off("child_changed",fn);ref.off("child_removed",drop);pendingOffs.forEach(off=>off())};

    }else localGet(`messages.${roomId}`,[]).slice(-CHAT_PAGE_SIZE).forEach(message=>emit("message",message));
  }
  async function loadOlderMessages(roomId,beforeTs,beforeId=""){
    const room=String(roomId),cutoff=Number(beforeTs)||Number.MAX_SAFE_INTEGER,cacheRoom=`${user.user_id}|${room}`;
    const cached=await MiniTalk.DataCache?.getMessagesBefore?.(cacheRoom,cutoff,beforeId,CHAT_PAGE_SIZE)||[];
    if(cached.length)return{messages:cached,hasMore:true,source:"cache"};
    await awaitTransport();
    if(mode==="firebase"&&db){
      if(!canReadRoomMessages(room))return{messages:[],hasMore:false,source:"cache"};
      let query=db.ref(messagesPath(room)).orderByChild("ts").endAt(cutoff,String(beforeId||"\uf8ff")).limitToLast(CHAT_PAGE_SIZE+1),rows=[];
      const snap=await query.once("value");snap.forEach(child=>{const value=child.val()||{},ts=Number(value.ts)||Number(value.clientTs)||0;if(ts<cutoff||String(child.key)!==String(beforeId||""))rows.push({...value,id:child.key,roomId:value.roomId||room})});
      rows=rows.slice(-CHAT_PAGE_SIZE);for(const message of rows)MiniTalk.DataCache?.putMessage?.(cacheRoom,message).catch(()=>{});
      return{messages:rows,hasMore:rows.length===CHAT_PAGE_SIZE,source:"server"}
    }
    const rows=localGet(`messages.${room}`,[]).filter(message=>(Number(message.ts)||Number(message.clientTs)||0)<cutoff).slice(-CHAT_PAGE_SIZE);
    return{messages:rows,hasMore:rows.length===CHAT_PAGE_SIZE,source:"local"}
  }
  async function shallowChildKeys(path){
    const base=String(MiniTalkConfig.firebase.databaseURL||"").replace(/\/$/,"");
    if(!base)throw new Error("Firebase Database URL이 없습니다.");
    const encoded=String(path||"").split("/").filter(Boolean).map(encodeURIComponent).join("/");
    const response=await fetch(`${base}/${encoded}.json?shallow=true`,{cache:"no-store"});
    if(!response.ok)throw new Error(`Firebase shallow 조회 실패 (${response.status})`);
    const value=await response.json();
    return value&&typeof value==="object"&&!Array.isArray(value)?Object.keys(value):[]
  }
  async function pruneRoomMessages(roomId,keep=100){
    if(mode!=="firebase"||!db)return;
    const path=messagesPath(roomId),now=Date.now(),last=Number(pruneLastAt.get(path)||0);
    /* 메시지를 보낼 때마다 최근 150개 본문을 다시 읽던 기존 방식은 다운로드를 크게 늘렸습니다.
     * 이제 90초에 한 번만 REST shallow=true로 '키 목록'만 받아 개수를 확인합니다.
     * Firebase push key는 시간순 정렬이 가능하므로 일반 메시지는 본문을 읽지 않고 오래된 키만 삭제합니다. */
    if(now-last<90000)return;
    pruneLastAt.set(path,now);
    try{
      const keys=await shallowChildKeys(path);
      if(keys.length<=keep)return;
      const excess=keys.length-keep,pushKey=/^[-0-9A-Z_a-z]{20}$/;
      let removeKeys=[];
      if(keys.every(key=>pushKey.test(key)))removeKeys=keys.sort().slice(0,excess);
      else{
        /* 과거 데이터에 push key가 아닌 ID가 섞인 경우에만 ts 기준으로 삭제 대상만 최소 조회합니다. */
        const snap=await db.ref(path).orderByChild("ts").limitToFirst(excess).once("value");
        snap.forEach(child=>{removeKeys.push(child.key)});
      }
      for(let i=0;i<removeKeys.length;i+=50){const updates={};removeKeys.slice(i,i+50).forEach(key=>updates[key]=null);if(Object.keys(updates).length)await db.ref(path).update(updates)}
    }catch(error){console.warn("오래된 대화 정리 실패",error)}
  }


  function roomMessagePreview(message){
    return message?.type==="file"?`[파일] ${message.fileName||"파일"}`:message?.type==="image"?"[사진]":message?.type==="game"?(message.text||"[대화방 게임]"):String(message?.text||"");
  }
  async function removeGameMessages(roomId,messageIds=[]){
    await awaitTransport();
    requireWritableUser();
    const ids=[...new Set((messageIds||[]).map(id=>String(id||"").trim()).filter(Boolean))];
    if(!ids.length)return{removed:0};
    if(mode==="firebase"){
      const updates={};ids.forEach(id=>updates[`${messagesPath(roomId)}/${id}`]=null);
      await db.ref().update(updates);
      const snap=await db.ref(messagesPath(roomId)).orderByChild("ts").limitToLast(50).once("value"),tail=[];
      snap.forEach(child=>{tail.push({id:child.key,...(child.val()||{})})});
      const latest=[...tail].reverse().find(message=>message?.type!=="game"||message?.game?.kind==="game-invite")||null;
      const meta=latest?{lastMessage:roomMessagePreview(latest),lastMessageEmoticon:latest.emoticon||null,lastMessageAt:Number(latest.ts)||Number(latest.clientTs)||0,lastMessageUserId:latest.user_id||"",lastMessageNickname:latest.nickname||""}:{lastMessage:"",lastMessageEmoticon:null,lastMessageAt:0,lastMessageUserId:"",lastMessageNickname:""};
      await db.ref().update({[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessage`]:meta.lastMessage,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageEmoticon`]:meta.lastMessageEmoticon,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageAt`]:meta.lastMessageAt,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageUserId`]:meta.lastMessageUserId,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageNickname`]:meta.lastMessageNickname,[`${roomSummariesPath()}/${roomId}/lastMessage`]:meta.lastMessage,[`${roomSummariesPath()}/${roomId}/lastMessageEmoticon`]:meta.lastMessageEmoticon,[`${roomSummariesPath()}/${roomId}/lastMessageAt`]:meta.lastMessageAt,[`${roomSummariesPath()}/${roomId}/lastMessageUserId`]:meta.lastMessageUserId,[`${roomSummariesPath()}/${roomId}/lastMessageNickname`]:meta.lastMessageNickname});
      return{removed:ids.length,lastMessage:latest};
    }
    const key=`messages.${roomId}`,before=localGet(key,[]),removeSet=new Set(ids),after=before.filter(message=>!removeSet.has(String(message?.id||"")));localSet(key,after);
    const latest=[...after].reverse().find(message=>message?.type!=="game"||message?.game?.kind==="game-invite")||null,rooms=localGet("rooms",{});if(rooms[roomId]){rooms[roomId]={...rooms[roomId],lastMessage:latest?roomMessagePreview(latest):"",lastMessageEmoticon:latest?.emoticon||null,lastMessageAt:latest?(Number(latest.ts)||Number(latest.clientTs)||0):0,lastMessageUserId:latest?.user_id||"",lastMessageNickname:latest?.nickname||""};localSet("rooms",rooms);broadcast("rooms",rooms)}
    return{removed:before.length-after.length,lastMessage:latest};
  }


  async function sendMessage(roomId,payload){
    await awaitTransport();
    requireWritableUser();
    payload=payload||{};
    const message={
      roomId,user_id:user.user_id,nickname:user.nickname,
      type:payload.type||(payload.fileUrl?"file":(payload.image||payload.imageUrl?"image":"text")),
      text:payload.text||"",image:payload.image||null,imageUrl:payload.imageUrl||null,
      fileUrl:payload.fileUrl||null,fileName:payload.fileName||null,uploadState:payload.uploadState||null,emoticon:payload.emoticon||null,game:payload.game&&typeof payload.game==="object"?payload.game:null,clientTs:Date.now(),ts:Date.now()
    };
    const preview=roomMessagePreview(message);
    if(mode==="firebase"){
      const ref=db.ref(messagesPath(roomId)).push(),serverMessage={...message,ts:firebase.database.ServerValue.TIMESTAMP},roomMeta={lastMessage:preview,lastMessageEmoticon:message.emoticon||null,lastMessageAt:firebase.database.ServerValue.TIMESTAMP,lastMessageUserId:user.user_id,lastMessageNickname:user.nickname,updatedAt:firebase.database.ServerValue.TIMESTAMP},updates={[`${messagesPath(roomId)}/${ref.key}`]:serverMessage},gamePreview=message.type!=="game"||message.game?.kind==="game-invite";
      if(gamePreview)Object.assign(updates,{[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessage`]:roomMeta.lastMessage,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageEmoticon`]:roomMeta.lastMessageEmoticon,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageAt`]:roomMeta.lastMessageAt,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageUserId`]:roomMeta.lastMessageUserId,[`${MiniTalkConfig.paths.rooms}/${roomId}/lastMessageNickname`]:roomMeta.lastMessageNickname,[`${MiniTalkConfig.paths.rooms}/${roomId}/updatedAt`]:roomMeta.updatedAt,[`${roomSummariesPath()}/${roomId}/lastMessage`]:roomMeta.lastMessage,[`${roomSummariesPath()}/${roomId}/lastMessageEmoticon`]:roomMeta.lastMessageEmoticon,[`${roomSummariesPath()}/${roomId}/lastMessageAt`]:roomMeta.lastMessageAt,[`${roomSummariesPath()}/${roomId}/lastMessageUserId`]:roomMeta.lastMessageUserId,[`${roomSummariesPath()}/${roomId}/lastMessageNickname`]:roomMeta.lastMessageNickname,[`${roomSummariesPath()}/${roomId}/updatedAt`]:roomMeta.updatedAt});
      await db.ref().update(updates);
      /* 방금 쓴 메시지를 Firebase에서 다시 읽지 않습니다. 목록 사용자는 roomSummaries의 작은 변경만 받습니다. */
      const saved={id:ref.key,...message};if(saved.type!=="game")MiniTalk.Chat.ServerBackup?.message(saved);pruneRoomMessages(roomId).catch(()=>{});return saved;
    }
    const value={id:crypto.randomUUID(),...message},list=localGet(`messages.${roomId}`,[]);list.push(value);localSet(`messages.${roomId}`,list.slice(-200));
    const rooms=localGet("rooms",{}),gamePreview=message.type!=="game"||message.game?.kind==="game-invite";if(gamePreview){rooms[roomId]={...(rooms[roomId]||{id:roomId,title:roomId}),lastMessage:preview,lastMessageEmoticon:message.emoticon||null,lastMessageAt:Date.now(),lastMessageUserId:user.user_id,lastMessageNickname:user.nickname,updatedAt:Date.now()};localSet("rooms",rooms)}broadcast("message",value);if(gamePreview)broadcast("rooms",rooms);return value;
  }
  async function updateMessage(roomId,messageId,patch){
    await awaitTransport();requireWritableUser();
    const room=String(roomId||""),id=String(messageId||"");if(!room||!id)throw new Error("수정할 메시지가 없습니다.");
    const allowed={};for(const key of ["text","fileUrl","fileName","uploadState"]){if(Object.prototype.hasOwnProperty.call(patch||{},key))allowed[key]=patch[key]??null}
    if(mode==="firebase"){await db.ref(`${messagesPath(room)}/${id}`).update(allowed);return{id,...allowed}}
    const key=`messages.${room}`,list=localGet(key,[]),index=list.findIndex(message=>String(message?.id||"")===id);if(index<0)throw new Error("수정할 메시지를 찾지 못했습니다.");list[index]={...list[index],...allowed};localSet(key,list);broadcast("message",list[index]);return list[index];
  }
  async function getRoom(roomId){
    await awaitTransport();
    if(mode==="firebase"){const snap=await db.ref(`${MiniTalkConfig.paths.rooms}/${roomId}`).once("value");return snap.exists()?normalizeRoom(roomId,snap.val()||{}):null}
    return localGet("rooms",{})[roomId]||null
  }
  async function saveRoom(room,{syncMemberships=true,passwordMode="preserve"}={}){
    await awaitTransport();
    if(mode==="firebase"){
      const detailRef=db.ref(`${MiniTalkConfig.paths.rooms}/${room.id}`),incoming=firebaseRoomValue(room);
      const tx=await detailRef.transaction(current=>{
        if(!current)return incoming;
        const next={...current,...incoming};
        if(passwordMode==="preserve"){
          for(const key of ["hasPassword","password","passwordSalt","passwordHash","passwordRevision","passwordUpdatedAt"]){if(Object.prototype.hasOwnProperty.call(current,key))next[key]=current[key];else delete next[key]}
        }else if(passwordMode==="clear"){
          next.hasPassword=false;delete next.password;delete next.passwordSalt;delete next.passwordHash;
        }
        return next
      });
      const saved=normalizeRoom(room.id,tx.snapshot?.val?.()||incoming),updates={[`${roomSummariesPath()}/${room.id}`]:roomSummaryValue(saved)};
      if(syncMemberships)Object.entries(roomMembers(saved)).forEach(([memberId,member])=>{if(memberId&&!memberId.startsWith("legacy-")&&isAcceptedMemberRecord(member))updates[`${userRoomsPath(memberId)}/${room.id}`]=membershipValue(member)});
      await db.ref().update(updates);MiniTalk.Chat.ServerBackup?.room("UPSERT",saved);
      if(isRoomMember(saved)){const membership=roomMembers(saved)[user.user_id]||{nickname:user.nickname,role:saved.creator===user.user_id?"owner":"member",status:"member",acceptedAt:Date.now()};memberRoomMemberships[saved.id]=membershipValue(membership);roomsCache[saved.id]=normalizeRoomSummary(saved.id,roomSummaryValue(saved),memberRoomMemberships[saved.id]);if(roomListRequested)roomDirectoryCache[saved.id]=roomsCache[saved.id];publishRooms()}
      return saved
    }
    const rooms=localGet("rooms",{});rooms[room.id]=room;localSet("rooms",rooms);broadcast("rooms",rooms);return room
  }
  async function createRoom(title,password=""){
    requireWritableUser();
    const clean=String(title||"").trim().slice(0,40);if(!clean)throw new Error("대화방 이름을 입력하세요.");
    const secret=String(password||"").trim();if(secret&&secret.length<4)throw new Error("비밀번호는 4자 이상 입력하세요.");if(secret.length>32)throw new Error("비밀번호는 32자 이하로 입력하세요.");
    const id=`room-${crypto.randomUUID().slice(0,8)}`,now=Date.now();
    const room={id,title:clean,type:"group",creator:user.user_id,createdAt:now,updatedAt:now,lastMessage:"",members:{[user.user_id]:memberValue("owner")},hasPassword:Boolean(secret)};
    if(secret){room.passwordSalt=passwordSalt();room.passwordHash=await passwordHash(secret,room.passwordSalt);room.passwordRevision=1;room.passwordUpdatedAt=now}
    return saveRoom(room,{syncMemberships:true,passwordMode:"replace"});
  }
  async function joinRoom(roomId,password=""){
    requireWritableUser();
    const room=await getRoom(roomId);if(!room)throw new Error("대화방을 찾을 수 없습니다.");if(room.id==="global"||isRoomMember(room))return room;
    if(room.hasPassword){const secret=String(password||"");if(room.password){if(secret!==String(room.password))throw new Error("대화방 비밀번호가 올바르지 않습니다.")}else{const attempt=await passwordHash(secret,room.passwordSalt||"");if(attempt!==room.passwordHash)throw new Error("대화방 비밀번호가 올바르지 않습니다.")}}
    const members={...roomMembers(room)};if(room.creator&&!members[room.creator])members[room.creator]={user_id:room.creator,nickname:room.creator,role:"owner",joinedAt:room.createdAt||Date.now()};
    room.members={...members,[user.user_id]:memberValue(room.creator===user.user_id?"owner":"member")};room.updatedAt=Date.now();return saveRoom(room,{syncMemberships:true})
  }
  async function updateRoomPassword(roomId,password=""){
    requireWritableUser();
    const room=await getRoom(roomId);if(!room)throw new Error("대화방을 찾을 수 없습니다.");if(room.id==="global")throw new Error("전체 대화에는 비밀번호를 설정할 수 없습니다.");if(room.creator!==user.user_id)throw new Error("방장만 비밀번호를 변경할 수 있습니다.");
    const secret=String(password||"").trim();if(!secret)throw new Error("비밀번호를 입력하세요.");if(secret.length<4)throw new Error("비밀번호는 4자 이상 입력하세요.");if(secret.length>32)throw new Error("비밀번호는 32자 이하로 입력하세요.");
    room.hasPassword=true;delete room.password;room.passwordSalt=passwordSalt();room.passwordHash=await passwordHash(secret,room.passwordSalt);room.passwordRevision=Math.max(0,Number(room.passwordRevision||0))+1;room.passwordUpdatedAt=Date.now();room.updatedAt=Date.now();return saveRoom(room,{syncMemberships:false,passwordMode:"replace"})
  }
  async function clearRoomPassword(roomId){
    requireWritableUser();
    const room=await getRoom(roomId);if(!room)throw new Error("대화방을 찾을 수 없습니다.");if(room.id==="global")throw new Error("전체 대화에는 비밀번호를 설정할 수 없습니다.");if(room.creator!==user.user_id)throw new Error("방장만 비밀번호를 변경할 수 있습니다.");
    room.hasPassword=false;delete room.password;delete room.passwordSalt;delete room.passwordHash;room.passwordRevision=Math.max(0,Number(room.passwordRevision||0))+1;room.passwordUpdatedAt=Date.now();room.updatedAt=Date.now();return saveRoom(room,{syncMemberships:false,passwordMode:"clear"})
  }
  async function removeRoomMember(roomId,memberId){
    requireWritableUser();
    const room=await getRoom(roomId);if(!room)throw new Error("대화방을 찾을 수 없습니다.");if(room.creator!==user.user_id)throw new Error("방장만 멤버를 내보낼 수 있습니다.");if(memberId===user.user_id)throw new Error("방장은 방 나가기를 이용하세요.");
    const members={...roomMembers(room)};if(!members[memberId])return room;delete members[memberId];room.members=members;room.updatedAt=Date.now();await saveRoom(room,{syncMemberships:false});if(mode==="firebase")await db.ref(`${userRoomsPath(memberId)}/${roomId}`).remove();return room
  }
  async function inviteRoomMembers(roomId,targets=[]){
    requireWritableUser();
    const room=await getRoom(roomId);if(!room)throw new Error("대화방을 찾을 수 없습니다.");if(room.id==="global")throw new Error("전체 대화에는 초대가 필요하지 않습니다.");
    if(!isRoomMember(room)&&!MiniTalk.AdminSession?.authorized?.())throw new Error("대화방 멤버만 초대할 수 있습니다.");
    const members=roomMembers(room),updates={};let added=0;
    targets.forEach(target=>{const userId=String(target?.user_id||"").trim(),nickname=String(target?.nickname||userId).trim();if(!userId||MiniTalk.UserDirectory?.isGuest?.(target)||target?.isGuest||/^guest-/i.test(userId)||isAcceptedMemberRecord(members[userId])||userId===user.user_id)return;const now=Date.now(),invite={user_id:userId,nickname,role:"invite",status:"invited",joinedAt:0,acceptedAt:0,invitedAt:now,invitedBy:user.user_id};if(mode==="firebase")updates[`${userRoomsPath(userId)}/${roomId}`]=membershipValue(invite);added++});
    if(!added)throw new Error("초대할 사용자를 선택하세요.");if(mode==="firebase"){if(Object.keys(updates).length)await db.ref().update(updates)}else{const rooms=localGet("rooms",{});localSet("rooms",rooms)}return added
  }
  async function leaveRoom(roomId){
    requireWritableUser();
    const room=await getRoom(roomId);if(!room)throw new Error("대화방을 찾을 수 없습니다.");if(room.id==="global")throw new Error("전체 대화에서는 나갈 수 없습니다.");
    const members={...roomMembers(room)};delete members[user.user_id];const remaining=Object.values(members).filter(isAcceptedMemberRecord);let deleted=false,newCreator=null;
    if(room.creator===user.user_id){if(remaining.length){remaining.sort((a,b)=>(a.joinedAt||0)-(b.joinedAt||0));newCreator=remaining[0].user_id;members[newCreator]={...members[newCreator],role:"owner"};room.creator=newCreator}else deleted=true}
    if(deleted){if(mode==="firebase"){const updates={[`${MiniTalkConfig.paths.rooms}/${roomId}`]:null,[messagesPath(roomId)]:null,[`${roomSummariesPath()}/${roomId}`]:null};Object.keys(roomMembers(room)).forEach(memberId=>{if(memberId&&!memberId.startsWith("legacy-"))updates[`${userRoomsPath(memberId)}/${roomId}`]=null});await db.ref().update(updates);MiniTalk.Chat.ServerBackup?.room("DELETE",room)}else{const rooms=localGet("rooms",{});delete rooms[roomId];localSet("rooms",rooms);localRemove(`messages.${roomId}`);broadcast("rooms",rooms)}MiniTalk.DataCache?.removeMessageRoom?.(`${user.user_id}|${roomId}`).catch(()=>{})}
    else{room.members=members;room.updatedAt=Date.now();await saveRoom(room,{syncMemberships:false});if(mode==="firebase"){const updates={[`${userRoomsPath(user.user_id)}/${roomId}`]:null};if(newCreator&&members[newCreator])updates[`${userRoomsPath(newCreator)}/${roomId}`]=membershipValue(members[newCreator]);await db.ref().update(updates)}}
    return{deleted,newCreator}
  }

  async function saveProfile(profile){
    await awaitTransport();
    if(!user?.user_id||user.isGuest)throw new Error("프로필 수정은 로그인 후 이용할 수 있습니다.");
    const statusMsg=String(profile?.statusMsg||"").trim().slice(0,100);
    const avatar=String(profile?.avatar||"");
    if(avatar&&(!avatar.startsWith("data:image/")||avatar.length>15*1024))throw new Error("프로필 이미지는 Firebase 저장 기준 15KB 이하여야 합니다.");
    const value={user_id:user.user_id,nickname:user.nickname,statusMsg,avatar,updatedAt:Date.now()};
    if(mode==="firebase"){
      const saved={...value,updatedAt:firebase.database.ServerValue.TIMESTAMP};
      const legacyKey=String(user.nickname||user.user_id).replace(/[.#$\[\]\/]/g,"_").slice(0,30);
      /* Apps Script 로그인 성공 사용자를 기준으로 기존 호환 경로와 v3 프로필 경로를 함께 갱신합니다. */
      await db.ref(`${MiniTalkConfig.paths.legacyProfiles}/${legacyKey}`).set(saved);
      legacyProfiles={...legacyProfiles,[legacyKey]:saved};publishProfiles();
      try{await db.ref(`${MiniTalkConfig.paths.profiles}/${user.user_id}`).set(saved)}
      catch(error){console.warn("새 프로필 경로 동기화 실패",error)}
    }
    else{const profiles=localGet("profiles",{});profiles[user.user_id]=value;localSet("profiles",profiles);broadcast("profiles",profiles)}
    return value;
  }
  async function sendCommand(target,type,payload){return sendCommands([target],type,payload)}
  async function assignTask(target,task){const token=MiniTalk.AdminSession.requireToken("ADMIN");const id=crypto.randomUUID(),value={...task,id,status:"open",createdAt:Date.now(),issuedBy:user.user_id};if(MiniTalk.AuthApi?.adminDispatch){await MiniTalk.AuthApi.adminDispatch({userId:user.user_id,adminToken:token,targets:[target],type:"TASK",payload:{task:value}});notifyCommandTargets([target])}else{const all=localGet(`tasks.${target}`,{});all[id]=value;localSet(`tasks.${target}`,all);broadcast("task",{target})}return id}
  async function sendCommands(targets,type,payload){
    const token=MiniTalk.AdminSession.requireToken("ADMIN"),ids=[...new Set((targets||[]).map(String).map(v=>v.trim()).filter(Boolean))];if(!ids.length)throw new Error("대상 사용자를 선택하세요.");const createdAt=Date.now();
    if(MiniTalk.AuthApi?.adminDispatch){const signature=JSON.stringify([user.user_id,ids,type,payload||{}]),requestId=pendingAdminDispatches.get(signature)||crypto.randomUUID();pendingAdminDispatches.set(signature,requestId);const result=await MiniTalk.AuthApi.adminDispatch({userId:user.user_id,adminToken:token,targets:ids,type,payload,requestId});pendingAdminDispatches.delete(signature);notifyCommandTargets(ids);return Number(result.count)||ids.length}
    ids.forEach(target=>broadcast("command",{target,command:{id:crypto.randomUUID(),type,payload,createdAt,issuedBy:user.user_id,status:"pending"}}));return ids.length
  }
  function notifyCommandTargets(targets){const ids=[...new Set((targets||[]).map(String).map(value=>value.trim()).filter(Boolean))];if(mode!=="firebase"||!db||!ids.length)return Promise.resolve(false);const updates={};ids.forEach(target=>{updates[`signals/${commandSignalRoom(target)}/wakeup`]={ts:firebase.database.ServerValue.TIMESTAMP}});return Promise.race([db.ref().update(updates).then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),1800))]).catch(error=>{console.warn("관리자 즉시 알림 신호 전송 실패, 서버 폴링으로 대체",error);return false})}
  async function assignTasks(targets,task){
    const token=MiniTalk.AdminSession.requireToken("ADMIN"),ids=[...new Set((targets||[]).map(String).map(v=>v.trim()).filter(Boolean))];if(!ids.length)throw new Error("대상 사용자를 선택하세요.");const createdAt=Date.now();
    if(MiniTalk.AuthApi?.adminDispatch){const result=await MiniTalk.AuthApi.adminDispatch({userId:user.user_id,adminToken:token,targets:ids,type:"TASK",payload:{task:{...task,status:"open",createdAt,issuedBy:user.user_id}}});notifyCommandTargets(ids);return Number(result.count)||ids.length}
    ids.forEach(target=>{const id=crypto.randomUUID(),all=localGet(`tasks.${target}`,{});all[id]={...task,id,status:"open",createdAt,issuedBy:user.user_id};localSet(`tasks.${target}`,all);broadcast("task",{target})});return ids.length
  }
  async function submitTask(id,answer){requireWritableUser();const server=localGet(`server.tasks.${user.user_id}`,{});if(server[id]){server[id]={...server[id],answer,status:"submitted",submittedAt:Date.now()};localSet(`server.tasks.${user.user_id}`,server);emit("tasks",server);return}const all=localGet(`tasks.${user.user_id}`,{});all[id]={...all[id],answer,status:"submitted",submittedAt:Date.now()};localSet(`tasks.${user.user_id}`,all);broadcast("task",{target:user.user_id})}
  function localShopInventory(ownerId){const stored=localGet(`shop.inventory.${ownerId}`,{}),visible=ownerId===user?.user_id?(MiniTalk.Store.get("shopInventory")||{}):{};return{...visible,...stored}}
  function saveLocalShopInventory(ownerId,value){const inventory=localShopInventory(ownerId);inventory[value.id]={...value,pendingSync:true};localSet(`shop.inventory.${ownerId}`,inventory);emit("shop-inventory",inventory);return inventory[value.id]}
  function enableShopInventoryFallback(){if(shopInventoryFallback)return;shopInventoryFallback=true;shopInventoryUnsub?.();shopInventoryUnsub=null;const inventory=localShopInventory(user.user_id);localSet(`shop.inventory.${user.user_id}`,inventory);emit("shop-inventory",inventory)}
  async function syncPendingShopInventory(){if(mode!=="firebase"||!firebaseAuthenticated)return;const inventory=localGet(`shop.inventory.${user.user_id}`,{}),pending=Object.values(inventory).filter(item=>item?.id&&item.pendingSync);for(const item of pending){const value={...item};delete value.pendingSync;await db.ref(`${MiniTalkConfig.paths.shopInventory}/${user.user_id}/${item.id}`).set(value);delete inventory[item.id]}if(pending.length)localSet(`shop.inventory.${user.user_id}`,inventory)}
  async function addShopInventory(ownerId,item){
    await awaitTransport();
    if(String(user?.user_id||"")!==String(ownerId||""))return null;
    requireWritableUser();
    const id=String(item.id||crypto.randomUUID()),value={...item,id,ownerId,createdAt:Number(item.createdAt)||Date.now()};
    if(mode==="firebase"&&firebaseAuthenticated&&!shopInventoryFallback){try{await db.ref(`${MiniTalkConfig.paths.shopInventory}/${ownerId}/${id}`).set(value);return value}catch(error){console.warn("보관함 서버 저장 실패, 동기화 대기열에 보존",error);enableShopInventoryFallback()}}
    saveLocalShopInventory(ownerId,value);
    return value;
  }
  async function useShopInventory(id, appliedAt=Date.now()){
    await awaitTransport();
    if(user?.isGuest)throw new Error("로그인이 필요합니다.");
    const usedAt=Number(appliedAt)||Date.now();
    if(mode==="firebase"&&firebaseAuthenticated&&!shopInventoryFallback){try{await db.ref(`${MiniTalkConfig.paths.shopInventory}/${user.user_id}/${id}`).update({usedAt});return usedAt}catch(error){console.warn("보관함 사용 처리 실패, 로컬로 전환",error);enableShopInventoryFallback()}}
    const inventory=localShopInventory(user.user_id);if(!inventory[id])throw new Error("보관함 상품을 찾을 수 없습니다.");inventory[id]={...inventory[id],usedAt,pendingSync:true};localSet(`shop.inventory.${user.user_id}`,inventory);emit("shop-inventory",inventory);
    return usedAt;
  }
  function pruneShopInventoryMirror(ownerId,purchaseKeys){
    const expectedOwner=String(ownerId||"");if(!expectedOwner||String(user?.user_id||"")!==expectedOwner)return 0;
    const keys=new Set((purchaseKeys||[]).map(value=>String(value||"")).filter(Boolean));if(!keys.size)return 0;
    const stored=localGet(`shop.inventory.${expectedOwner}`,{});let removed=0;
    Object.keys(stored).forEach(id=>{if(keys.has(String(stored[id]?.purchaseKey||""))){delete stored[id];removed++}});
    if(removed)localSet(`shop.inventory.${expectedOwner}`,stored);
    return removed
  }
  async function removeShopInventory(id,ownerId){
    await awaitTransport();
    const explicitOwner=String(ownerId||""),expectedOwner=explicitOwner||String(user?.user_id||"");
    if(!expectedOwner||String(user?.user_id||"")!==expectedOwner)return false;
    if(user?.isGuest)throw new Error("로그인이 필요합니다.");
    if(mode==="firebase"&&firebaseAuthenticated&&!shopInventoryFallback){try{await db.ref(`${MiniTalkConfig.paths.shopInventory}/${expectedOwner}/${id}`).remove();return true}catch(error){console.warn("Firebase 보관함 항목 제거 실패",error);enableShopInventoryFallback()}}
    // 명시적 ownerId는 Apps Script 선물 성공 후의 '구형 로컬 mirror 청소' 용도입니다.
    // 현재 화면의 authoritative 보관함과 합치지 않고 로컬 mirror에서 해당 항목만 제거해야 오래된 항목이 재유입되지 않습니다.
    if(explicitOwner){const stored=localGet(`shop.inventory.${expectedOwner}`,{});if(Object.prototype.hasOwnProperty.call(stored,id)){delete stored[id];localSet(`shop.inventory.${expectedOwner}`,stored)}return true}
    const inventory=localShopInventory(expectedOwner);delete inventory[id];localSet(`shop.inventory.${expectedOwner}`,inventory);emit("shop-inventory",inventory);return true
  }
  async function giftShopInventory(id,targetId,targetNickname){
    await awaitTransport();
    if(user?.isGuest)throw new Error("로그인이 필요합니다.");
    if(!targetId||targetId===user.user_id)throw new Error("선물할 사용자를 선택하세요.");
    if(mode==="firebase"&&firebaseAuthenticated&&!shopInventoryFallback){
      const sourceRef=db.ref(`${MiniTalkConfig.paths.shopInventory}/${user.user_id}/${id}`),snap=await sourceRef.once("value"),item=snap.val();
      if(!item||item.usedAt)throw new Error("선물할 수 없는 상품입니다.");
      const giftId=crypto.randomUUID(),updates={};
      updates[`${MiniTalkConfig.paths.shopInventory}/${user.user_id}/${id}`]=null;
      updates[`${MiniTalkConfig.paths.shopInventory}/${targetId}/${giftId}`]={...item,id:giftId,ownerId:targetId,giftedBy:user.user_id,giftedByNickname:user.nickname,giftedAt:firebase.database.ServerValue.TIMESTAMP};
      await db.ref().update(updates);
    }else throw new Error("실시간 서버 연결 후 선물할 수 있습니다.");
    return{targetId,targetNickname};
  }

  function safeCloudPath(path){const clean=String(path||"").replace(/^\/+|\/+$/g,"");if(!clean||clean.includes(".."))throw new Error("올바르지 않은 데이터 경로입니다.");return clean}
  async function cloudGet(path,fallback=null){await awaitTransport();const clean=safeCloudPath(path);if(mode==="firebase"&&db){const snap=await db.ref(clean).once("value");return snap.exists()?snap.val():fallback}return localGet(`cloud.${clean}`,fallback)}
  async function cloudKeys(path){await awaitTransport();const clean=safeCloudPath(path);if(mode==="firebase"&&db)return shallowChildKeys(clean);const value=localGet(`cloud.${clean}`,{});return value&&typeof value==="object"&&!Array.isArray(value)?Object.keys(value):[]}
  const serverTimestamp=()=>mode==="firebase"&&window.firebase?.database?firebase.database.ServerValue.TIMESTAMP:Date.now();
  async function cloudSet(path,value){requireWritableUser();await awaitTransport();const clean=safeCloudPath(path);if(mode==="firebase"&&db){await db.ref(clean).set(value);return value}localSet(`cloud.${clean}`,value);return value}
  async function cloudUpdate(path,value){requireWritableUser();await awaitTransport();const clean=safeCloudPath(path);if(mode==="firebase"&&db){await db.ref(clean).update(value);return value}const current=localGet(`cloud.${clean}`,{});const next={...current,...value};for(const key of Object.keys(next))if(next[key]===null)delete next[key];localSet(`cloud.${clean}`,next);return value}
  async function cloudRemove(path){requireWritableUser();await awaitTransport();const clean=safeCloudPath(path);if(mode==="firebase"&&db){await db.ref(clean).remove();return true}localRemove(`cloud.${clean}`);return true}
  async function cloudPush(path,value){requireWritableUser();await awaitTransport();const clean=safeCloudPath(path),id=crypto.randomUUID();if(mode==="firebase"&&db){const ref=db.ref(clean).push(),payload={...value,createdAt:value?.createdAt??firebase.database.ServerValue.TIMESTAMP};await ref.set(payload);const snap=await ref.once("value");return{id:ref.key,...(snap.val()||value)}}const payload={id,...value,createdAt:Number(value?.createdAt)||Date.now()},current=localGet(`cloud.${clean}`,{});current[id]=payload;localSet(`cloud.${clean}`,current);return payload}
  async function commitFeedHeart({postId,ownerKey,userKey,on,operationId,version}){
    requireWritableUser();await awaitTransport();
    for(const key of [postId,ownerKey,userKey,operationId])if(!key||/[.#$\[\]\/]/.test(String(key)))throw new Error("하트 저장 키가 올바르지 않습니다.");
    const feedPath="moaru/v3/feedState",accountPath="moaru/v3/receivedHearts/"+ownerKey,delta=on?1:-1;
    if(!Number.isSafeInteger(version)||version<1)throw new Error("하트 요청 순서가 올바르지 않습니다.");
    const op={id:operationId,postId,userKey,on,version},postPrefix="feedState/posts/"+postId;
    if(mode==="firebase"&&db){
      // Exactly one normal write. Rules see the merged new tree and validate both sides.
      await db.ref("moaru/v3").update({
        [postPrefix+"/hearts/"+userKey]:on?true:null,
        [postPrefix+"/heartCount"]:firebase.database.ServerValue.increment(delta),
        [postPrefix+"/heartVersions/"+userKey]:version,
        [postPrefix+"/updatedAt"]:firebase.database.ServerValue.TIMESTAMP,
        [postPrefix+"/heartOp"]:op,
        ["receivedHearts/"+ownerKey+"/total"]:firebase.database.ServerValue.increment(delta),
        ["receivedHearts/"+ownerKey+"/lastOp"]:op
      });return;
    }
    // Local demo mode retains the same intent semantics and does not contact Firebase.
    const apply=()=>{
      const feed=localGet("cloud."+feedPath,{}),account=localGet("cloud."+accountPath,null),post=feed.posts?.[postId];
      if(!post||!account||String(post.user_id).replace(/[.#$\[\]\/]/g,"_")!==ownerKey)throw new Error("이미 정리된 게시물입니다.");
      if((post.hearts?.[userKey]===true)===on)return;
      if(version!==(Number(post.heartVersions?.[userKey])||0)+1)throw new Error("하트 상태가 바뀌었습니다. 다시 확인해주세요.");
      const hearts={...(post.hearts||{})};if(on)hearts[userKey]=true;else delete hearts[userKey];
      feed.posts[postId]={...post,hearts,heartVersions:{...(post.heartVersions||{}),[userKey]:version},heartCount:Object.values(hearts).filter(v=>v===true).length,updatedAt:Date.now(),heartOp:op};
      localSet("cloud."+accountPath,{...account,total:Math.max(0,(Number(account.total)||0)+delta),lastOp:op});localSet("cloud."+feedPath,feed);
    };
    if(navigator.locks?.request)return navigator.locks.request("moaru.feed.heart",apply);return apply();
  }
  async function cloudTransaction(path,updater,options={}){requireWritableUser();await awaitTransport();const clean=safeCloudPath(path);if(mode==="firebase"&&db){const result=await db.ref(clean).transaction(current=>updater(current),undefined,options.applyLocally!==false);if(options.requireCommit&&!result.committed)throw new Error("서버 저장이 취소되었습니다. 다시 확인해주세요.");return result.snapshot?.val?.()}const current=localGet(`cloud.${clean}`,null),next=updater(current);if(next===undefined){if(options.requireCommit)throw new Error("서버 저장이 취소되었습니다.");return current}localSet(`cloud.${clean}`,next);return next}
  async function cloudQueryChildren(path,options={}){
    await awaitTransport();const clean=safeCloudPath(path),orderBy=String(options.orderByChild||""),limitFirst=Math.max(0,Number(options.limitToFirst)||0),limitLast=Math.max(0,Number(options.limitToLast)||0);
    if(mode==="firebase"&&db){let query=db.ref(clean);if(orderBy)query=query.orderByChild(orderBy);if(options.startAt!==undefined)query=options.startKey!==undefined?query.startAt(options.startAt,String(options.startKey)):query.startAt(options.startAt);if(options.endAt!==undefined)query=options.endKey!==undefined?query.endAt(options.endAt,String(options.endKey)):query.endAt(options.endAt);if(limitFirst)query=query.limitToFirst(limitFirst);if(limitLast)query=query.limitToLast(limitLast);const snap=await query.once("value"),rows=[];snap.forEach(child=>{rows.push({key:child.key,value:child.val()})});return rows}
    const source=localGet(`cloud.${clean}`,{}),rows=Object.entries(source&&typeof source==="object"&&!Array.isArray(source)?source:{}).map(([key,value])=>({key,value}));
    const valueOf=row=>orderBy?(row.value?.[orderBy]??null):row.key;
    const rank=v=>v==null?0:v===false?1:v===true?2:typeof v==="number"?3:typeof v==="string"?4:5;
    const cmp=(a,b)=>rank(a)!==rank(b)?rank(a)-rank(b):(a===b||rank(a)===5?0:a<b?-1:1);
    rows.sort((a,b)=>cmp(valueOf(a),valueOf(b))||cmp(String(a.key),String(b.key)));let filtered=rows;
    if(options.startAt!==undefined)filtered=filtered.filter(row=>cmp(valueOf(row),options.startAt)>0||(cmp(valueOf(row),options.startAt)===0&&(!options.startKey||String(row.key)>=String(options.startKey))));
    if(options.endAt!==undefined)filtered=filtered.filter(row=>cmp(valueOf(row),options.endAt)<0||(cmp(valueOf(row),options.endAt)===0&&(!options.endKey||String(row.key)<=String(options.endKey))));
    if(limitFirst)filtered=filtered.slice(0,limitFirst);if(limitLast)filtered=filtered.slice(-limitLast);return filtered

  }
  function cloudSubscribe(path,listener,options={}){
    const clean=safeCloudPath(path);
    return deferSubscription(()=>{
      if(mode==="firebase"&&db){
        let ref=db.ref(clean);if(options.orderByChild)ref=ref.orderByChild(String(options.orderByChild));
        if(options.startAt!==undefined)ref=ref.startAt(options.startAt);if(options.endAt!==undefined)ref=ref.endAt(options.endAt);
        if(Number(options.limitToLast)>0)ref=ref.limitToLast(Number(options.limitToLast));
        const fn=s=>listener(s.val()),onError=error=>{console.warn("실시간 자료 구독 실패",clean,error);options.onError?.(error)};
        ref.on("value",fn,onError);return()=>ref.off("value",fn);
      }
      if(options.orderByChild||options.startAt!==undefined||options.endAt!==undefined||options.limitToLast){let stopped=false;cloudQueryChildren(clean,options).then(rows=>{if(!stopped)listener(Object.fromEntries(rows.map(row=>[row.key,row.value])))}).catch(error=>options.onError?.(error));return()=>{stopped=true};}
      listener(localGet(`cloud.${clean}`,null));return()=>{};
    })
  }
  function cloudSubscribeChildren(path,{added,changed,removed}={}){
    const clean=safeCloudPath(path);
    return deferSubscription(()=>{
      if(mode==="firebase"&&db){const ref=db.ref(clean),onAdded=s=>added?.(s.key,s.val()),onChanged=s=>changed?.(s.key,s.val()),onRemoved=s=>removed?.(s.key,s.val());if(added)ref.on("child_added",onAdded);if(changed)ref.on("child_changed",onChanged);if(removed)ref.on("child_removed",onRemoved);return()=>{if(added)ref.off("child_added",onAdded);if(changed)ref.off("child_changed",onChanged);if(removed)ref.off("child_removed",onRemoved)}}
      const value=localGet(`cloud.${clean}`,{});Object.entries(value&&typeof value==="object"&&!Array.isArray(value)?value:{}).forEach(([key,row])=>added?.(key,row));return()=>{}
    })
  }
  function cloudSubscribeDelta(path,{added,changed,removed}={},options={}){
    const clean=safeCloudPath(path);
    return deferSubscription(()=>{
      if(mode!=="firebase"||!db){const value=localGet(`cloud.${clean}`,{});Object.entries(value&&typeof value==="object"&&!Array.isArray(value)?value:{}).forEach(([key,row])=>added?.(key,row));return()=>{}}
      const base=db.ref(clean),orderBy=String(options.orderByChild||"");let addRef=base;
      if(orderBy)addRef=base.orderByChild(orderBy);
      if(Number.isFinite(Number(options.startAt)))addRef=addRef.startAt(Number(options.startAt));
      if(Number.isFinite(Number(options.limitToLast))&&Number(options.limitToLast)>0)addRef=addRef.limitToLast(Number(options.limitToLast));
      const onAdded=s=>added?.(s.key,s.val()),onChanged=s=>changed?.(s.key,s.val()),onRemoved=s=>removed?.(s.key,s.val());
      if(added)addRef.on("child_added",onAdded);if(changed)addRef.on("child_changed",onChanged);if(removed)addRef.on("child_removed",onRemoved);
      return()=>{if(added)addRef.off("child_added",onAdded);if(changed)addRef.off("child_changed",onChanged);if(removed)addRef.off("child_removed",onRemoved)}
    })
  }

  return{init,cleanup,startRoomListSubscription,stopRoomListSubscription,getMode:()=>mode,isFirebaseAuthenticated:()=>firebaseAuthenticated,getConnectionError:()=>connectionError,subscribeMessages,unsubscribeMessages,loadOlderMessages,sendMessage,updateMessage,removeGameMessages,createRoom,getRoom,joinRoom,isRoomMember,updateRoomPassword,clearRoomPassword,removeRoomMember,inviteRoomMembers,leaveRoom,saveProfile,sendCommand,sendCommands,notifyCommandTargets,assignTask,assignTasks,submitTask,addShopInventory,useShopInventory,removeShopInventory,pruneShopInventoryMirror,giftShopInventory,cloudGet,cloudKeys,cloudSet,cloudUpdate,cloudRemove,cloudPush,commitFeedHeart,cloudTransaction,cloudQueryChildren,cloudSubscribe,cloudSubscribeChildren,cloudSubscribeDelta,serverTimestamp};
})();
