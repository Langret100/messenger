/* 로그인 시트 가입자 명단과 Firebase 프로필을 합치는 공통 사용자 디렉터리입니다. */
MiniTalk.UserDirectory=(()=>{
  let loaded=false,inFlight=null,loadedAt=0,ownerId="",requestVersion=0;
  const CACHE_KEY="userDirectory.snapshot.v1",FRESH_MS=60000,STALE_MAX_MS=10*60*1000;
  const object=value=>value&&typeof value==="object"&&!Array.isArray(value)?value:{};
  const normalize=value=>{const id=String(value?.user_id||value?.userId||value?.uid||"").trim(),nickname=String(value?.nickname||value?.name||value?.username||id).trim();return id&&nickname?{...value,user_id:id,nickname}:null};
  const isGuest=value=>{const id=String(value?.user_id||value?.userId||value?.uid||"").trim(),username=String(value?.username||"").trim(),nickname=String(value?.nickname||value?.name||"").trim();return Boolean(value?.isGuest)||/^guest-/i.test(id)||/^guest$/i.test(username)||/^(?:게스트|guest)\s*\d*$/i.test(nickname)};
  function all(options={}){const current=MiniTalk.Store.get("user")||{},includeSelf=options?.includeSelf===true,map=new Map(),registered=Object.values(object(MiniTalk.Store.get("userDirectory")));registered.forEach(value=>{const item=normalize(value);if(!item||(!includeSelf&&item.user_id===current.user_id)||isGuest(item))return;map.set(item.user_id,item)});const enrich=value=>{const item=normalize(value),previous=item&&map.get(item.user_id);if(!previous||isGuest(item))return;map.set(item.user_id,{...previous,...item,nickname:previous.nickname,avatar:item.avatar||previous.avatar||""})};Object.values(object(MiniTalk.Store.get("profiles"))).forEach(enrich);Object.values(object(MiniTalk.Store.get("presence"))).forEach(enrich);return[...map.values()].sort((a,b)=>a.nickname.localeCompare(b.nickname,"ko"))}
  function restoreCache(nextOwner){try{const cached=MiniTalk.Persistence.get(CACHE_KEY,null);if(!cached||String(cached.userId||"")!==nextOwner||!cached.directory||Date.now()-Number(cached.fetchedAt||0)>STALE_MAX_MS)return false;MiniTalk.Store.set("userDirectory",object(cached.directory));loaded=true;loadedAt=Number(cached.fetchedAt)||0;return true}catch{return false}}
  function saveCache(directory){try{MiniTalk.Persistence.set(CACHE_KEY,{userId:ownerId,directory,fetchedAt:Date.now()})}catch{}}
  async function refresh(force=false){const user=MiniTalk.Store.get("user")||{},nextOwner=!user.user_id||user.isGuest?"":String(user.user_id);if(ownerId!==nextOwner){ownerId=nextOwner;requestVersion++;loaded=false;loadedAt=0;inFlight=null;MiniTalk.Store.set("userDirectory",{});if(ownerId)restoreCache(ownerId)}if(!ownerId){loaded=true;return[]}if(!force&&loaded&&Date.now()-loadedAt<FRESH_MS)return all();if(inFlight)return inFlight;const version=requestVersion,request=MiniTalk.AuthApi.userDirectory(ownerId).then(rows=>{if(version!==requestVersion||ownerId!==String(MiniTalk.Store.get("user")?.user_id||""))return[];const directory={};rows.map(normalize).filter(Boolean).forEach(item=>directory[item.user_id]=item);loaded=true;loadedAt=Date.now();MiniTalk.Store.set("userDirectory",directory);saveCache(directory);return all()});inFlight=request.finally(()=>{if(version===requestVersion)inFlight=null});return inFlight}
  function warm(){const user=MiniTalk.Store.get("user")||{},nextOwner=!user.user_id||user.isGuest?"":String(user.user_id);if(!nextOwner)return[];if(ownerId!==nextOwner){ownerId=nextOwner;requestVersion++;loaded=false;loadedAt=0;inFlight=null;MiniTalk.Store.set("userDirectory",{});restoreCache(ownerId)}const ready=all();refresh(false).catch(error=>console.warn("가입자 명단 백그라운드 갱신 실패",error));return ready}
  function seedVerified(userId,rows){
    const user=MiniTalk.Store.get("user");
    if(!user||user.isGuest||String(user.user_id)!==String(userId)||!Array.isArray(rows))return;
    ownerId=String(userId);requestVersion++;inFlight=null;
    const directory={};rows.map(normalize).filter(Boolean).forEach(item=>directory[item.user_id]=item);
    loaded=true;loadedAt=Date.now();MiniTalk.Store.set("userDirectory",directory);saveCache(directory);
  }
  function reset(){requestVersion++;ownerId="";loaded=false;loadedAt=0;inFlight=null;MiniTalk.Store.set("userDirectory",{})}
  return{all,refresh,warm,reset,seedVerified,isGuest,loaded:()=>loaded&&ownerId===String(MiniTalk.Store.get("user")?.user_id||"")};
})();
