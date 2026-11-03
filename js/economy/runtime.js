/* Firebase-first economy runtime. Sheets/Apps Script are backup/log only. */
MiniTalk.Economy=MiniTalk.Economy||{};
MiniTalk.Economy.Runtime=(()=>{
  const ROOT=MiniTalkConfig.paths.economyRuntime||"moaru/v3/economyRuntime", RETRY_TTL=7*86400000;
  let ownerId="",balanceOff=null,inventoryOff=null,transportOff=null,balanceLiveReady=false,inventoryLiveReady=false,inventoryTimer=null,inventoryGeneration=0;const flushPromises=new Map();
  const obj=v=>v&&typeof v==="object"&&!Array.isArray(v)?v:{};
  const int=v=>(typeof v==="number"||typeof v==="string")&&String(v).trim()!==""&&Number.isSafeInteger(Number(v));
  const now=()=>Date.now();
  function keyOf(v){const s=unescape(encodeURIComponent(String(v||"")));return btoa(s).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/g,"")}
  const userPath=id=>`${ROOT}/users/${keyOf(id)}`, balancePath=id=>`${ROOT}/balances/${keyOf(id)}`, activePath=id=>`${ROOT}/active/${keyOf(id)}`, stockPath=id=>`${ROOT}/stock/${keyOf(id)}`, inventoryPath=id=>`${ROOT}/inventory/${keyOf(id)}`;
  const opKey=v=>keyOf(String(v||"").slice(0,240)), itemKey=v=>keyOf(String(v||""));
  function assertFirebase(){if(MiniTalk.Realtime?.getMode?.()!=="firebase"){const e=new Error("실시간 서버 연결 후 이용할 수 있습니다.");e.code="ECONOMY_FIREBASE_UNAVAILABLE";throw e}}
  async function active(id){return (await MiniTalk.Realtime.cloudGet(activePath(id),false))===true}
  async function readUser(id){assertFirebase();return obj(await MiniTalk.Realtime.cloudGet(userPath(id),null))}
  const bootstrapPromises=new Map();
  async function ensureRegisteredRewardAccount(id){
    if(!MiniTalk.AuthApi?.economyEnsureUser){const e=new Error("ECONOMY_ENSURE_API_MISSING");e.code="ECONOMY_ENSURE_API_MISSING";throw e}
    const prepared=await MiniTalk.AuthApi.economyEnsureUser(id);
    if(!prepared||!int(prepared.coin)){const e=new Error("NO_REWARD_USER");e.code="NO_REWARD_USER";throw e}
    return prepared;
  }
  async function ensureUserState(id){
    assertFirebase();id=String(id||"").trim();if(!id)return null;
    if(bootstrapPromises.has(id))return bootstrapPromises.get(id);
    const task=(async()=>{
      const current=await readUser(id);
      if(current.active&&int(current.balance))return current;

      // 기존 메신저의 코인 계정이 기준이다. Firebase 초기 이전 누락만으로
      // 정상 사용자를 NO_REWARD_USER 처리하지 않는다. 먼저 미러 잔액을 보고,
      // 미러도 없다면 기존 coin_status를 딱 한 번 조회해 지연 생성한다.
      let mirror=await MiniTalk.Realtime.cloudGet(balancePath(id),null);
      if(!mirror||!int(mirror.balance)){
        try{
          const legacy=await MiniTalk.AuthApi.coinStatus(id);
          if(!int(legacy))return null;
          mirror={userId:id,balance:Number(legacy),revision:1,updatedAt:now()};
        }catch(error){
          // 기존 보상 시트에도 실제 계정이 없는 경우만 예전과 동일하게 실패한다.
          if(error?.code==="NO_REWARD_USER"){
            const prepared=await ensureRegisteredRewardAccount(id);
            mirror={userId:id,balance:Number(prepared.coin)||0,revision:1,updatedAt:now()};
          }else throw error;
        }
      }
      const created=await MiniTalk.Realtime.cloudTransaction(userPath(id),value=>{
        const state=obj(value);if(state.active&&int(state.balance))return state;
        return{userId:id,active:true,balance:Number(mirror.balance),revision:Math.max(1,Number(mirror.revision)||1),updatedAt:Number(mirror.updatedAt)||now(),recentOps:obj(state.recentOps),pending:obj(state.pending)}
      });
      if(created&&created.active&&int(created.balance)){
        await Promise.all([
          MiniTalk.Realtime.cloudSet(activePath(id),true).catch(()=>{}),
          mirrorBalance(id,created).catch(()=>{})
        ]);
        return created;
      }
      return null;
    })();
    bootstrapPromises.set(id,task);
    try{return await task}finally{if(bootstrapPromises.get(id)===task)bootstrapPromises.delete(id)}
  }
  async function bootstrap(id){if(!id||MiniTalk.Realtime?.getMode?.()!=="firebase")return null;return ensureUserState(id)}
  async function mirrorBalance(id,state){if(!id||!state||!int(state.balance))return;await MiniTalk.Realtime.cloudTransaction(balancePath(id),current=>{const c=obj(current),cr=Number(c.revision)||0,nr=Number(state.revision)||0;if(cr>nr)return c;return{userId:String(id),balance:Number(state.balance),revision:nr,updatedAt:Number(state.updatedAt)||now()}})}
  async function balance(id){if(!id||MiniTalk.Realtime?.getMode?.()!=="firebase")return null;const row=await MiniTalk.Realtime.cloudGet(balancePath(id),null);if(row&&int(row.balance))return Number(row.balance);const u=await ensureUserState(id);if(!u||!u.active||!int(u.balance))return null;await mirrorBalance(id,u).catch(()=>{});return Number(u.balance)}
  async function allBalances(){assertFirebase();const src=obj(await MiniTalk.Realtime.cloudGet(`${ROOT}/balances`,{})),out={};Object.values(src).forEach(r=>{if(r?.userId&&int(r.balance))out[String(r.userId)]=Number(r.balance)});return out}
  function pruneOps(source){const cutoff=now()-RETRY_TTL;const out={};Object.entries(obj(source)).forEach(([k,v])=>{if(v?.persistent||Number(v?.ts||0)>=cutoff)out[k]=v});return out}
  function appendPending(state,event){const pending={...obj(state.pending)},txn=String(event.txnId||crypto.randomUUID()).slice(0,240);pending[opKey(txn)]={...event,txnId:txn,createdAt:Number(event.createdAt)||now()};return pending}
  async function applyDelta({userId,amount,operationId,type="reward",reason="",meta={},allowNegative=false}){
    assertFirebase();userId=String(userId||"");const delta=Math.floor(Number(amount)),operation=String(operationId||crypto.randomUUID()).slice(0,240),encoded=opKey(operation);if(!userId||!Number.isSafeInteger(delta)||delta===0)throw new Error("INVALID_COIN_AMOUNT");
    const seed=await ensureUserState(userId);
    if(!seed||!seed.active||!int(seed.balance)){const e=new Error("NO_REWARD_USER");e.code="NO_REWARD_USER";throw e}
    let status="applied",after=null;const value=await MiniTalk.Realtime.cloudTransaction(userPath(userId),current=>{
      // Firebase transaction은 첫 호출에서 로컬 캐시가 비어 null을 줄 수 있다.
      // 이때 undefined를 반환하면 서버값 확인 전에 거래가 취소되므로, 방금 검증한 seed를 사용한다.
      let s=obj(current);if(!s.active||!int(s.balance))s={...obj(seed),userId:String(userId),active:true,recentOps:obj(seed.recentOps),pending:obj(seed.pending)};
      status="applied";after=null;
      const ops=pruneOps(s.recentOps);if(ops[encoded]){status="duplicate";after=s;return s}const before=Number(s.balance),next=before+delta;if(!allowNegative&&delta<0&&next<0){status="insufficient";after=s;return s}const revision=(Number(s.revision)||0)+1,ts=now();const persistent=String(type).includes("QUEST")||String(type).includes("WEEK")||String(type).includes("TASK")||String(type).includes("REWARD")||String(type).includes("ADMIN");ops[encoded]={type,amount:delta,ts,balanceAfter:next,reason:String(reason||"").slice(0,80),persistent,...meta};const n={...s,balance:next,revision,updatedAt:ts,lastTxnId:operation,recentOps:ops};n.pending=appendPending(n,{type:"coin",txnId:operation,eventType:type,amount:delta,reason:String(reason||"").slice(0,80),balance:next,revision,...meta});after=n;return n},{requireCommit:true});
    if(status==="insufficient"){const e=new Error("코인이 부족합니다.");e.code="INSUFFICIENT_COIN";throw e}const state=after||obj(value);if(!state.active||!int(state.balance))throw new Error("ECONOMY_TRANSACTION_FAILED");await Promise.all([MiniTalk.Realtime.cloudSet(activePath(userId),true).catch(()=>{}),mirrorBalance(userId,state)]);if(status==="applied")flushPending(userId).catch(()=>{});return{applied:status==="applied",duplicate:status==="duplicate",newCoin:Number(state.balance),revision:Number(state.revision)||0}
  }
  const reward=args=>applyDelta({userId:args.userId,amount:args.amount,operationId:`reward:${args.rewardType}:${args.rewardKey}:${args.userId}`,type:String(args.rewardType||"REWARD"),reason:args.reason,meta:{rewardKey:String(args.rewardKey||"").slice(0,120)}});
  async function adminAdjust({targets,amount,requestId,reason="관리자 코인 변경"}){
    assertFirebase();
    const ids=[...new Set((targets||[]).map(String).filter(Boolean))],delta=Math.floor(Number(amount)),issuer=String(MiniTalk.Store.get("user")?.user_id||"");
    if(!ids.length)throw new Error("NO_TARGETS");
    if(!Number.isSafeInteger(delta)||delta===0)throw new Error("INVALID_COIN_AMOUNT");
    // 관리자 권한은 대상 계정에 부여되는 것이 아니라, Apps Script 인증을 통과한 관리자 페이지 세션에 있다.
    // 따라서 대상별 '코인 계정 준비 권한' API를 호출하지 않는다. 페이지에 표시된 등록 사용자의 현재 잔액만 seed로 사용한다.
    MiniTalk.AdminSession?.requireToken?.("ADMIN");

    const existingById=new Map();
    await Promise.all(ids.map(async id=>{existingById.set(id,await readUser(id))}));
    const missingIds=ids.filter(id=>{const row=existingById.get(id)||{};return !(row.active&&int(row.balance))});
    const seedById=new Map();

    // 이미 Firebase 상태가 있는 사용자도 transaction 첫 콜백이 null일 수 있으므로
    // 기존 잔액 자체를 반드시 seed로 보관한다. 이것이 없으면 정상 사용자도 BOOTSTRAP_FAILED로 오판된다.
    ids.forEach(id=>{const row=existingById.get(id)||{};if(row.active&&int(row.balance))seedById.set(String(id),Number(row.balance))});

    if(missingIds.length){
      const token=MiniTalk.AdminSession.requireToken("ADMIN");
      const legacyRows=await MiniTalk.AuthApi.adminUserBalances(issuer,token);
      const legacyMap=new Map((legacyRows||[]).map(row=>[String(row.user_id||row.userId||""),Number(row.coin??row.balance)]));
      missingIds.forEach(id=>{
        const value=legacyMap.get(String(id));
        if(Number.isSafeInteger(value))seedById.set(String(id),value);
      });
      const unresolved=missingIds.filter(id=>!seedById.has(String(id)));
      if(unresolved.length){const e=new Error(`관리자 페이지 사용자 목록에서 ${unresolved.length}명의 잔액 기준값을 찾지 못했습니다.`);e.code="ADMIN_TARGET_NOT_REGISTERED";e.targets=unresolved;throw e}
    }

    const adjustOne=async id=>{
      const seedCoin=seedById.get(String(id));
      if(!Number.isSafeInteger(seedCoin)){const e=new Error("관리자 대상 잔액을 확인하지 못했습니다.");e.code="ADMIN_TARGET_BALANCE_MISSING";throw e}
      const operation=`admin:${requestId}:${id}`,encoded=opKey(operation);
      let status="applied",after=null;
      const value=await MiniTalk.Realtime.cloudTransaction(userPath(id),current=>{
        // Firebase transaction은 첫 호출에서 null/빈 로컬 캐시를 줄 수 있다.
        // 관리자 페이지에서 이미 확보한 seed 잔액으로 상태를 구성한 뒤 서버값과 재시도하게 한다.
        let s=obj(current);
        if(!s.active||!int(s.balance))s={...s,userId:String(id),active:true,balance:seedCoin,revision:Math.max(1,Number(s.revision)||1),updatedAt:now(),recentOps:obj(s.recentOps),pending:obj(s.pending)};
        const ops=pruneOps(s.recentOps);
        if(ops[encoded]){status="duplicate";after=s;return s}
        const before=Number(s.balance),next=before+delta,revision=(Number(s.revision)||0)+1,ts=now();
        ops[encoded]={type:"ADMIN_COIN",amount:delta,ts,balanceAfter:next,reason:String(reason||"").slice(0,80),persistent:true,issuedBy:issuer,requestId:String(requestId||"")};
        const n={...s,userId:String(id),active:true,balance:next,revision,updatedAt:ts,lastTxnId:operation,recentOps:ops};
        n.pending=appendPending(n,{type:"coin",txnId:operation,eventType:"ADMIN_COIN",amount:delta,reason:String(reason||"").slice(0,80),balance:next,revision,issuedBy:issuer,requestId:String(requestId||"")});
        after=n;return n;
      },{requireCommit:true});
      const state=after||obj(value);
      if(!state.active||!int(state.balance)){const e=new Error("관리자 코인 변경 결과를 확인하지 못했습니다.");e.code="ECONOMY_TRANSACTION_FAILED";throw e}
      await Promise.all([MiniTalk.Realtime.cloudSet(activePath(id),true).catch(()=>{}),mirrorBalance(id,state)]);
      if(status==="applied")flushPending(id).catch(()=>{});
      return{user_id:id,newCoin:Number(state.balance),applied:status==="applied"};
    };

    const rows=[];
    for(let i=0;i<ids.length;i+=16)rows.push(...await Promise.all(ids.slice(i,i+16).map(adjustOne)));
    return{ok:true,count:rows.length,rewarded:rows};
  }
  function stockValue(p){return p.quantity==null?{unlimited:true,qty:null}:{unlimited:false,qty:Math.max(0,Math.floor(Number(p.quantity)||0))}}
  async function seedProduct(p,force=false){if(!p?.id||MiniTalk.Realtime?.getMode?.()!=="firebase")return null;const sv=stockValue(p),cat=Number(p.updatedAt)||0;return MiniTalk.Realtime.cloudTransaction(stockPath(p.id),cur=>{const s=obj(cur);if(!force&&Object.keys(s).length)return s;return{...s,productId:String(p.id),qty:sv.qty,unlimited:sv.unlimited,catalogUpdatedAt:cat,revision:(Number(s.revision)||0)+1,updatedAt:now()}})}
  async function seedCatalog(){return true}
  const setProductStock=p=>seedProduct(p,true);async function deleteProductStock(id){if(MiniTalk.Realtime?.getMode?.()==="firebase")await MiniTalk.Realtime.cloudRemove(stockPath(id))}
  async function reserveStock(product,purchaseKey){if(product.quantity==null)return{changed:false,remaining:null,revision:0};const rk=opKey(`purchase:${purchaseKey}`);let reason="",out=null;await MiniTalk.Realtime.cloudTransaction(stockPath(product.id),cur=>{let s=obj(cur);
    // 기존 상품의 Firebase 재고 노드가 setup에서 빠졌더라도 구매를 막지 않습니다.
    // 현재 카탈로그 재고를 transaction 내부의 최초값으로 사용하므로 동시 첫 구매도 직렬화됩니다.
    if(!Object.keys(s).length){const initialQty=Math.max(0,Math.floor(Number(product.quantity)||0));s={productId:String(product.id),qty:initialQty,unlimited:false,catalogUpdatedAt:Number(product.updatedAt)||0,revision:0,updatedAt:now(),reservations:{}}}
    if(s.unlimited){out=s;return s}const reservations=obj(s.reservations);if(reservations[rk]){out=s;return s}const qty=Math.floor(Number(s.qty)||0);if(qty<=0){reason="soldout";return undefined}out={...s,productId:String(product.id),qty:qty-1,unlimited:false,catalogUpdatedAt:Math.max(Number(s.catalogUpdatedAt)||0,Number(product.updatedAt)||0),revision:(Number(s.revision)||0)+1,updatedAt:now(),reservations:{...reservations,[rk]:{ts:now()}}};return out});if(reason==="soldout"){const e=new Error("품절된 상품입니다.");e.code="PRODUCT_SOLD_OUT";throw e}if(!out){const e=new Error("상품 재고 처리에 실패했습니다.");e.code="STOCK_TRANSACTION_FAILED";throw e}return{changed:true,remaining:Number(out.qty),revision:Number(out.revision)||0,reservationKey:rk}}
  async function finishReservation(productId,rk,rollback=false){if(!rk)return;await MiniTalk.Realtime.cloudTransaction(stockPath(productId),cur=>{const s=obj(cur),r=obj(s.reservations);if(!r[rk])return s;delete r[rk];return{...s,qty:rollback&&!s.unlimited?Math.max(0,Number(s.qty)||0)+1:s.qty,reservations:r,revision:(Number(s.revision)||0)+(rollback?1:0),updatedAt:now()}}).catch(()=>{})}
  const inventoryIdForPurchase=k=>`fb-${keyOf(String(k))}`;
  async function existingPurchase(uid,key){const row=await MiniTalk.Realtime.cloudGet(`${userPath(uid)}/recentOps/${opKey(`purchase:${key}`)}`,null);return row?.type==="purchase"?row:null}
  async function markInventoryReady(uid,key){if(!uid||!key)return;await MiniTalk.Realtime.cloudUpdate(`${userPath(uid)}/recentOps/${opKey(`purchase:${key}`)}`,{inventoryReady:true})}
  async function settlePurchaseItem(uid,item){const purchaseKey=String(item?.purchaseKey||"").trim();if(!uid||!purchaseKey)return;await markInventoryReady(uid,purchaseKey).catch(()=>{})}
  async function purchase({userId,product,purchaseKey,chargePrice,originalPrice=null,randomPurchase=false}){
    assertFirebase();const seed=await ensureUserState(userId);if(!seed||!seed.active||!int(seed.balance)){const e=new Error("코인 계정을 준비하지 못했습니다. 잠시 후 다시 시도해주세요.");e.code="ECONOMY_ACCOUNT_BOOTSTRAP_FAILED";throw e}const prior=await existingPurchase(userId,purchaseKey);if(prior?.result){if(!prior.inventoryReady){const path=`${inventoryPath(userId)}/${itemKey(prior.item.id)}`,exists=await MiniTalk.Realtime.cloudGet(path,null);if(!exists)await MiniTalk.Realtime.cloudSet(path,prior.item);await markInventoryReady(userId,purchaseKey).catch(()=>{})}return{...prior.result,item:prior.item,applied:false,duplicate:true}}
    const stock=await reserveStock(product,purchaseKey),encoded=opKey(`purchase:${purchaseKey}`),inventoryId=inventoryIdForPurchase(purchaseKey);let status="applied",after=null,result=null;
    try{await MiniTalk.Realtime.cloudTransaction(userPath(userId),cur=>{
      // transaction 첫 호출이 null이어도 서버 상태 오류로 취급하지 않는다.
      let s=obj(cur);if(!s.active||!int(s.balance))s={...obj(seed),userId:String(userId),active:true,recentOps:obj(seed.recentOps),pending:obj(seed.pending)};
      status="applied";after=null;result=null;
      const ops=pruneOps(s.recentOps);if(ops[encoded]){status="duplicate";after=s;result=ops[encoded].result;return s}const before=Number(s.balance),price=Math.max(0,Math.floor(Number(chargePrice)||0));if(before<price){status="insufficient";after=s;return s}const revision=(Number(s.revision)||0)+1,ts=now(),item={id:inventoryId,ownerId:String(userId),productId:String(product.id),name:String(product.name||"상품"),description:String(product.description||""),imageUrl:String(product.imageUrl||""),price,originalPrice:Number(originalPrice??product.price)||price,purchaseKey:String(purchaseKey),purchasedAt:ts,createdAt:ts,deliveryStatus:"owned"};result={ok:true,applied:true,random_purchase:Boolean(randomPurchase),remaining_quantity:stock.remaining,stock_revision:stock.revision,product_id:String(product.id),product_name:item.name,product_description:item.description,product_image_url:item.imageUrl,product_updated_at:Number(product.updatedAt)||0,original_price:item.originalPrice,price,newCoin:before-price,item};ops[encoded]={type:"purchase",ts,productId:String(product.id),amount:-price,balanceAfter:result.newCoin,item,result,inventoryReady:false};const n={...s,balance:result.newCoin,revision,updatedAt:ts,lastTxnId:`purchase:${purchaseKey}`,recentOps:ops};n.pending=appendPending(n,{type:"purchase",txnId:`purchase:${purchaseKey}`,purchaseKey:String(purchaseKey),balance:result.newCoin,revision,coinBefore:before,item,productId:String(product.id),remainingQuantity:stock.remaining,stockRevision:stock.revision});after=n;return n},{requireCommit:true})}catch(error){const committed=await existingPurchase(userId,purchaseKey).catch(()=>null);if(!committed)await finishReservation(product.id,stock.reservationKey,true);throw error}
    if(status==="duplicate"){await finishReservation(product.id,stock.reservationKey,true);const p=await existingPurchase(userId,purchaseKey);return{...(p?.result||result),item:p?.item||result?.item,applied:false,duplicate:true}}
    if(status==="insufficient"){await finishReservation(product.id,stock.reservationKey,true);const e=new Error("코인이 부족합니다.");e.code="INSUFFICIENT_COIN";throw e}
    if(!result||!after){await finishReservation(product.id,stock.reservationKey,true);const e=new Error("구매 거래 상태를 확인하지 못했습니다. 다시 시도해주세요.");e.code="ECONOMY_TRANSACTION_FAILED";throw e}
    try{await MiniTalk.Realtime.cloudSet(`${inventoryPath(userId)}/${itemKey(result.item.id)}`,result.item);await markInventoryReady(userId,purchaseKey)}catch(e){console.warn("Firebase 보관함 기록 지연",e)}await finishReservation(product.id,stock.reservationKey,false);await Promise.all([MiniTalk.Realtime.cloudSet(activePath(userId),true).catch(()=>{}),mirrorBalance(userId,after)]);flushPending(userId).catch(()=>{});return result
  }
  function weightedPick(ps){const rows=ps.filter(p=>p?.id&&Number(p.price)>0&&!(p.quantity!=null&&Number(p.quantity)<=0));if(!rows.length)return null;const low=rows.filter(p=>Number(p.price)<=2),high=rows.filter(p=>Number(p.price)>2),group=low.length&&high.length?(Math.random()<.7?low:high):(low.length?low:high),w=p=>1/Math.max(1,Number(p.price)||1);let c=Math.random()*group.reduce((a,p)=>a+w(p),0);for(const p of group){c-=w(p);if(c<=0)return p}return group[group.length-1]}
  async function randomPurchase({userId,products,purchaseKey,price=3}){const prior=await existingPurchase(userId,purchaseKey);if(prior?.result)return{...prior.result,item:prior.item,applied:false,duplicate:true};const pool=[...(products||[])];while(pool.length){const p=weightedPick(pool);if(!p)break;try{return await purchase({userId,product:p,purchaseKey,chargePrice:price,originalPrice:p.price,randomPurchase:true})}catch(e){if(e?.code!=="PRODUCT_SOLD_OUT"&&e?.code!=="PRODUCT_NOT_AVAILABLE")throw e;const i=pool.findIndex(x=>x.id===p.id);if(i>=0)pool.splice(i,1)}}const e=new Error("추첨할 상품이 아직 없습니다.");e.code="NO_RANDOM_PRODUCTS";throw e}
  const INVENTORY_VISIBLE_MS=7*86400000;
  const inventoryVisible=item=>item?.id&&(!item.usedAt||now()-Number(item.usedAt)<INVENTORY_VISIBLE_MS);
  const inventoryQueries=()=>[{orderByChild:"usedAt",endAt:0},{orderByChild:"usedAt",startAt:now()-INVENTORY_VISIBLE_MS}];
  const inventoryReads=new Map();
  async function inventory(id,{force=false}={}){
    if(!id||MiniTalk.Realtime?.getMode?.()!=="firebase")return[];
    id=String(id);if(!force&&inventoryReads.has(id))return inventoryReads.get(id);
    const request=(async()=>{const groups=await Promise.all(inventoryQueries().map(options=>MiniTalk.Realtime.cloudQueryChildren(inventoryPath(id),options)));return Object.values(Object.fromEntries(groups.flat().map(row=>[row.key,row.value]))).filter(inventoryVisible)})();
    inventoryReads.set(id,request);try{return await request}finally{if(inventoryReads.get(id)===request)inventoryReads.delete(id)}
  }
  const cleanupPromises=new Map(),cleanupMemory=new Map();
  function expiredInventory(item,cutoff){return !!item?.id&&Number(item.usedAt)>0&&Math.max(Number(item.usedAt)||0,Number(item.deliveryCompletedAt)||0)<=cutoff&&String(item.deliveryStatus||"completed").toLowerCase()==="completed"}
  async function pruneExpiredInventory(id,{locked=false}={}){
    id=String(id||"");const currentOwner=()=>id&&String(MiniTalk.Store.get("user")?.user_id||"")===id&&MiniTalk.Realtime?.getMode?.()==="firebase";
    if(!currentOwner())return{deleted:0};if(cleanupPromises.has(id))return cleanupPromises.get(id);
    if(!locked&&typeof navigator!=="undefined"&&navigator.locks?.request)return navigator.locks.request(`moaru.inventoryCleanup.${keyOf(id)}`,{ifAvailable:true},lock=>lock?pruneExpiredInventory(id,{locked:true}):{deleted:0});
    const cacheKey=`economy.inventoryCleanup.v1.${keyOf(id)}`,day=Math.floor(now()/86400000),saved=MiniTalk.Persistence?.get?.(cacheKey,null)||cleanupMemory.get(id)||{};
    if(saved.day===day&&(saved.done||now()-Number(saved.lastRun||0)<60000))return{deleted:0};
    const run=(async()=>{
      // Firebase's server offset keeps an incorrect device clock from deleting recent goods.
      const offset=await MiniTalk.Realtime.cloudGet(".info/serverTimeOffset",null);if(typeof offset!=="number"||!Number.isFinite(offset)||!currentOwner())return{deleted:0};
      const cutoff=now()+offset-INVENTORY_VISIBLE_MS,state={day,lastRun:now(),done:false,cursor:saved.done?null:saved.cursor||null};
      const save=()=>{cleanupMemory.set(id,{...state});MiniTalk.Persistence?.set?.(cacheKey,{...state})};save();let deleted=0,scanned=0;
      // At most four small pages per pass. A later visit continues a large backlog.
      for(let page=0;page<4;page++){
        if(!currentOwner())return{deleted,scanned};const cursor=state.cursor,options={orderByChild:"usedAt",startAt:cursor?cursor.value:1,endAt:cutoff,limitToFirst:26,...(cursor?{startKey:cursor.key}:{})};
        const pageRows=await MiniTalk.Realtime.cloudQueryChildren(inventoryPath(id),options),rows=pageRows.filter(row=>!cursor||row.key!==cursor.key||Number(row.value?.usedAt)!==cursor.value),batch=rows.slice(0,25);
        for(const row of batch){
          if(!currentOwner())return{deleted,scanned};const item=row.value;scanned++;
          if(expiredInventory(item,cutoff)){
            if(item.purchaseKey){const prior=await existingPurchase(id,item.purchaseKey);if(prior&&prior.inventoryReady!==true)await markInventoryReady(id,item.purchaseKey)}
            if(!currentOwner())return{deleted,scanned};
            const result=await MiniTalk.Realtime.cloudTransaction(`${inventoryPath(id)}/${row.key}`,current=>{
              // null is proposed, not an early abort: Firebase then checks the server hash
              // and retries against the current record before accepting the deletion.
              if(current==null)return null;return expiredInventory(current,cutoff)&&String(current.id)===String(item.id)?null:undefined;
            },{applyLocally:false});if(result===null)deleted++;
          }
          state.cursor={key:String(row.key),value:Number(item?.usedAt)||1};
        }
        state.done=pageRows.length<26;if(state.done)state.cursor=null;save();if(state.done)break;
      }
      return{deleted,scanned,remaining:!state.done};
    })();cleanupPromises.set(id,run);try{return await run}finally{if(cleanupPromises.get(id)===run)cleanupPromises.delete(id)}
  }
  function watchInventory(id){
    const generation=++inventoryGeneration;inventoryLiveReady=false;let parts=[null,null],stopped=false;
    const publish=()=>{if(stopped||generation!==inventoryGeneration||ownerId!==id||String(MiniTalk.Store.get("user")?.user_id||"")!==id||parts.some(part=>part===null))return;inventoryLiveReady=true;const merged={...parts[0],...parts[1]};MiniTalk.Events.emit("economy:inventory",Object.fromEntries(Object.entries(merged).filter(([,item])=>inventoryVisible(item))))};
    const offs=inventoryQueries().map((options,index)=>MiniTalk.Realtime.cloudSubscribe(inventoryPath(id),value=>{parts[index]=obj(value);publish()},{...options,onError:()=>{if(generation===inventoryGeneration){parts[index]=null;inventoryLiveReady=false}}}));
    if(typeof setTimeout==="function")inventoryTimer=setTimeout(()=>{if(stopped||generation!==inventoryGeneration||ownerId!==id)return;offs.forEach(off=>off?.());inventoryOff=watchInventory(id)},86400000);
    return()=>{stopped=true;offs.forEach(off=>off?.())};
  }
  async function patchInventory(uid,iid,patch){if(!uid||!iid||MiniTalk.Realtime?.getMode?.()!=="firebase")return;const path=`${inventoryPath(uid)}/${itemKey(iid)}`;const exists=await MiniTalk.Realtime.cloudGet(path,null);if(!exists){const e=new Error("INVENTORY_ITEM_NOT_FOUND");e.code="INVENTORY_ITEM_NOT_FOUND";throw e}await MiniTalk.Realtime.cloudUpdate(path,patch)}
  async function removeInventory(uid,iid){if(uid&&iid&&MiniTalk.Realtime?.getMode?.()==="firebase"){const path=`${inventoryPath(uid)}/${itemKey(iid)}`,item=await MiniTalk.Realtime.cloudGet(path,null);if(item)await settlePurchaseItem(uid,item);await MiniTalk.Realtime.cloudRemove(path)}}
  async function syncInventoryFromSheet(){return false}

  async function queueInventoryBackup(uid,event){
    if(!uid)return;await MiniTalk.Realtime.cloudTransaction(userPath(uid),cur=>{const st=obj(cur);if(!st.active)return st;st.pending=appendPending(st,{...event,type:"inventory",txnId:String(event.txnId||`inventory:${crypto.randomUUID()}`)});return st}).catch(()=>{});flushPending(uid).catch(()=>{})
  }
  async function useItem({userId,inventoryId,requestId}){
    assertFirebase();let out=null,reason="";await MiniTalk.Realtime.cloudTransaction(`${inventoryPath(userId)}/${itemKey(inventoryId)}`,cur=>{const item=obj(cur);if(!item.id){reason="missing";return undefined}if(item.usedAt){out=item;return item}const ts=now();out={...item,usedAt:ts,deliveryStatus:"completed",deliveryCompletedAt:ts};return out});if(reason){const e=new Error("사용할 수 없는 상품입니다.");e.code="INVENTORY_ITEM_NOT_FOUND";throw e}await queueInventoryBackup(userId,{txnId:`use:${requestId||inventoryId}`,action:"upsert",item:out});return{ok:true,usedAt:Number(out.usedAt),item:out}
  }
  async function requestDelivery({userId,inventoryId,requestId,ownerNickname=""}){
    assertFirebase();let out=null,reason="";await MiniTalk.Realtime.cloudTransaction(`${inventoryPath(userId)}/${itemKey(inventoryId)}`,cur=>{const item=obj(cur);if(!item.id){reason="missing";return undefined}if(item.usedAt||item.deliveryStatus==="completed"){reason="completed";return undefined}if(item.deliveryStatus==="requested"||item.deliveryStatus==="shipping"){out=item;return item}const ts=now(),nick=String(ownerNickname||item.ownerNickname||"").trim();out={...item,deliveryStatus:"requested",deliveryRequestedAt:ts,...(nick?{ownerNickname:nick}:{})};return out});if(reason){const e=new Error(reason==="completed"?"이미 배송이 완료된 상품입니다.":"배송 요청할 상품을 찾을 수 없습니다.");e.code=reason==="completed"?"DELIVERY_ALREADY_COMPLETED":"INVENTORY_ITEM_NOT_FOUND";throw e}await queueInventoryBackup(userId,{txnId:`delivery:${requestId||inventoryId}`,action:"upsert",item:out});return{ok:true,deliveryStatus:out.deliveryStatus,deliveryRequestedAt:out.deliveryRequestedAt,item:out}
  }
  async function requestDeliveryBulk({userId,inventoryIds,requestId,ownerNickname=""}){const ids=[...new Set((inventoryIds||[]).map(String).filter(Boolean))].slice(0,20),items=[];for(const id of ids){const r=await requestDelivery({userId,inventoryId:id,requestId:`${requestId||"bulk"}:${id}`,ownerNickname});items.push(r.item)}return{ok:true,count:items.length,items}}
  async function gift({userId,targetId,inventoryId,nickname,requestId}){
    assertFirebase();if(!await ensureUserState(targetId)){const e=new Error("선물할 사용자를 찾을 수 없습니다.");e.code="INVALID_GIFT_TARGET";throw e}const targetPath=`${inventoryPath(targetId)}/${itemKey(inventoryId)}`,sourcePath=`${inventoryPath(userId)}/${itemKey(inventoryId)}`,priorTarget=await MiniTalk.Realtime.cloudGet(targetPath,null);if(priorTarget?.giftRequestId===requestId)return{ok:true,item:priorTarget,duplicate:true};
    let marked=null,reason="";await MiniTalk.Realtime.cloudTransaction(sourcePath,cur=>{const item=obj(cur);if(!item.id){reason="missing";return undefined}if(item.usedAt||["completed","requested","shipping"].includes(item.deliveryStatus)){reason="blocked";return undefined}if(item.transferRequestId&&item.transferRequestId!==requestId){reason="conflict";return undefined}marked={...item,transferRequestId:String(requestId),transferTargetId:String(targetId)};return marked});if(reason){const e=new Error(reason==="missing"?"선물할 상품을 찾을 수 없습니다.":"선물할 수 없는 상품입니다.");e.code=reason==="conflict"?"GIFT_REQUEST_CONFLICT":"GIFT_ITEM_NOT_AVAILABLE";throw e}
    const ts=now(),gifted={...marked,ownerId:String(targetId),giftedBy:String(userId),giftedByNickname:String(nickname||""),giftedAt:ts,createdAt:ts,giftRequestId:String(requestId)};delete gifted.transferRequestId;delete gifted.transferTargetId;await MiniTalk.Realtime.cloudSet(targetPath,gifted);await settlePurchaseItem(userId,marked);await MiniTalk.Realtime.cloudRemove(sourcePath);await queueInventoryBackup(userId,{txnId:`gift:${requestId}`,action:"gift",item:gifted,sourceUserId:String(userId),targetUserId:String(targetId)});return{ok:true,item:gifted,targetId:String(targetId)}
  }
  async function deliveryList(){
    assertFirebase();const keys=await MiniTalk.Realtime.cloudKeys(`${ROOT}/inventory`),rows=[];
    // Owner keys are shallow; historical item payloads are never read for the delivery queue.
    for(let i=0;i<keys.length;i+=8){const batch=await Promise.all(keys.slice(i,i+8).map(async key=>{const groups=await Promise.all(["requested","shipping"].map(status=>MiniTalk.Realtime.cloudQueryChildren(`${ROOT}/inventory/${key}`,{orderByChild:"deliveryStatus",startAt:status,endAt:status})));return groups.flat().map(row=>row.value).filter(item=>item?.id&&["requested","shipping"].includes(item.deliveryStatus))}));rows.push(...batch.flat())}return rows;
  }
  async function adminDelivery({targets,status,requestId,handledBy=""}){
    assertFirebase();
    status=String(status||"").toLowerCase();
    if(!["shipping","completed","cancelled"].includes(status)){const e=new Error("올바르지 않은 배송 상태입니다.");e.code="INVALID_DELIVERY_STATUS";throw e}
    const items=[];
    for(const t of targets||[]){
      const uid=String(t.ownerId||t.owner_id||""),iid=String(t.inventoryId||t.inventory_id||t.id||"");
      if(!uid||!iid)continue;
      const path=`${inventoryPath(uid)}/${itemKey(iid)}`,current=obj(await MiniTalk.Realtime.cloudGet(path,null));
      if(!current.id){const e=new Error("배송 요청 상품을 찾을 수 없습니다. 새로고침 후 다시 확인해주세요.");e.code="INVENTORY_ITEM_NOT_FOUND";throw e}
      const currentStatus=String(current.deliveryStatus||"owned").toLowerCase();
      if(currentStatus!==status&&! ["requested","shipping"].includes(currentStatus)){const e=new Error("이미 처리된 상품이라 배송 상태를 다시 변경할 수 없습니다.");e.code="DELIVERY_STATE_CONFLICT";throw e}
      const ts=now(),patch={deliveryStatus:status,deliveryHandledBy:String(handledBy||"")};
      if(status==="shipping"){patch.deliveryShippingAt=ts;patch.deliveryCancelledAt=null}
      else if(status==="completed"){patch.deliveryCompletedAt=ts;patch.usedAt=ts;patch.deliveryCancelledAt=null}
      else{patch.deliveryCancelledAt=ts;patch.deliveryShippingAt=null;patch.deliveryCompletedAt=null;patch.usedAt=null}
      await MiniTalk.Realtime.cloudUpdate(path,patch);
      const saved=obj(await MiniTalk.Realtime.cloudGet(path,null));
      if(!saved.id||String(saved.deliveryStatus||"").toLowerCase()!==status){const e=new Error("Firebase 배송 상태 저장을 확인하지 못했습니다. 새로고침 후 다시 시도해주세요.");e.code="DELIVERY_PERSISTENCE_FAILED";throw e}
      items.push(saved);
      // Sheets는 장기 백업일 뿐 권위 저장소가 아닙니다. 관리자 버튼 응답을 Apps Script 동기화가 막지 않게 백그라운드 처리합니다.
      queueInventoryBackup(uid,{txnId:`admin-delivery:${requestId||crypto.randomUUID()}:${iid}`,action:"upsert",item:saved}).catch(error=>console.warn("배송 상태 시트 백업 지연",error));
    }
    return{ok:true,count:items.length,items,deliveryStatus:items.length===1?String(items[0].deliveryStatus||""):""}
  }
  const pendingRetryAt=new Map();
  async function flushPending(uid){
    if(!uid||MiniTalk.Realtime?.getMode?.()!=="firebase")return;uid=String(uid);if(flushPromises.has(uid))return flushPromises.get(uid);if(now()<(pendingRetryAt.get(uid)||0))return;
    const p=(async()=>{for(;;){const rows=await MiniTalk.Realtime.cloudQueryChildren(`${userPath(uid)}/pending`,{orderByChild:"createdAt",limitToFirst:25});
      for(const {key:k,value:event} of rows){try{await MiniTalk.AuthApi.economySheetSync({userId:uid,event});await MiniTalk.Realtime.cloudRemove(`${userPath(uid)}/pending/${k}`);pendingRetryAt.delete(uid)}catch(e){pendingRetryAt.set(uid,now()+30000);console.warn("경제 시트 pending 유지",event?.type,e);return;}}
      if(rows.length<25)return;
    }})();flushPromises.set(uid,p);try{await p}finally{if(flushPromises.get(uid)===p)flushPromises.delete(uid)}
  }
  function start(user=MiniTalk.Store.get("user")){stop();if(!user?.user_id||user.isGuest)return;ownerId=String(user.user_id);balanceLiveReady=false;const attach=()=>{if(MiniTalk.Realtime?.getMode?.()!=="firebase"||!ownerId)return;balanceOff=MiniTalk.Realtime.cloudSubscribe(balancePath(ownerId),async r=>{
      if(!r||!int(r.balance)||String(MiniTalk.Store.get("user")?.user_id||"")!==ownerId)return;
      const before=MiniTalk.Economy.CoinWallet?.value?.()??Number(r.balance),next=Number(r.balance),shouldInspect=balanceLiveReady&&next>before;
      MiniTalk.Economy.CoinWallet?.setLocal?.(next,"firebase-live",ownerId);
      if(shouldInspect){
        try{
          const inspectedOwner=ownerId;
          const lastId=String(await MiniTalk.Realtime.cloudGet(userPath(inspectedOwner)+"/lastTxnId","")||"");
          const op=lastId?obj(await MiniTalk.Realtime.cloudGet(userPath(inspectedOwner)+"/recentOps/"+opKey(lastId),null)):null;
          if(ownerId!==inspectedOwner||String(MiniTalk.Store.get("user")?.user_id||"")!==inspectedOwner)return;
          if(op&&String(op.type||"")==="ADMIN_TASK"&&Number(op.balanceAfter)===next){
            MiniTalk.Events.emit("coins:task-reward",{amount:Math.max(1,Number(op.amount)||next-before),reason:String(op.reason||"과제 완료 보상"),newCoin:next,operationId:lastId});
          }
        }catch(error){console.warn("과제 보상 연출 정보 확인 지연",error)}
      }
      balanceLiveReady=true;
    });inventoryOff=watchInventory(ownerId);flushPending(ownerId).catch(()=>{});pruneExpiredInventory(ownerId).catch(error=>console.warn("만료 보관함 정리 지연",error))};if(MiniTalk.Realtime?.getMode?.()==="firebase")attach();else{transportOff=MiniTalk.Events.on("state:transport",()=>{if(MiniTalk.Realtime?.getMode?.()==="firebase"){transportOff?.();transportOff=null;attach()}})}}
  function stop(){inventoryGeneration++;inventoryLiveReady=false;if(inventoryTimer!==null&&typeof clearTimeout==="function")clearTimeout(inventoryTimer);inventoryTimer=null;try{balanceOff?.()}catch{}try{inventoryOff?.()}catch{}try{transportOff?.()}catch{}transportOff=null;balanceOff=inventoryOff=null;ownerId="";balanceLiveReady=false}
  return{ROOT,keyOf,bootstrap,balance,allBalances,reward,adminAdjust,seedCatalog,setProductStock,deleteProductStock,purchase,randomPurchase,inventory,pruneExpiredInventory,isInventoryLive:()=>inventoryLiveReady,patchInventory,removeInventory,syncInventoryFromSheet,useItem,requestDelivery,requestDeliveryBulk,gift,deliveryList,adminDelivery,flushPending,start,stop,_ensureUserState:ensureUserState};
})();
