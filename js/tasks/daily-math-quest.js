/*
 * 일일 수학 퀘스트
 * 5개 수학 미션을 매일 사용자별로 고정 생성하고, 각 5문제 완료 시 도장을 저장합니다.
 */
MiniTalk.Tasks = MiniTalk.Tasks || {};
MiniTalk.Tasks.DailyMathQuest = (() => {
  const STORAGE_KEY = "tasks.dailyMathQuest";
  const SEEN_STORAGE_KEY = "tasks.dailyMathQuestSeen";
  const QUESTIONS_PER_MISSION = 5;
  const MISSIONS = [
    { id: "addition", icon: "+", title: "덧셈", description: "세 자리 수까지 더하기" },
    { id: "subtraction", icon: "−", title: "뺄셈", description: "큰 수에서 작은 수 빼기" },
    { id: "multiplication", icon: "×", title: "곱셈", description: "2~9단 곱셈" },
    { id: "division", icon: "÷", title: "나눗셈", description: "나머지 없는 나눗셈" },
    { id: "fraction", icon: "½", title: "분수", description: "약분과 분수의 덧셈·뺄셈" }
  ];

  function dateKey(date) {
    const current=date||new Date();
    return MiniTalk.Tasks.DailyQuestClock.dateKey(current);
  }

  function userId() {
    return MiniTalk.Store.get("user")?.user_id || "guest";
  }

  function loadDailySeen() {
    const base={date:dateKey(),week:MiniTalk.Tasks.DailyQuestClock.weekKey(),userId:userId(),missions:{},recent:[]};
    const saved=MiniTalk.Persistence.get(SEEN_STORAGE_KEY,null);
    if(!saved||(saved.week||MiniTalk.Tasks.DailyQuestClock.weekKey(saved.date))!==base.week||saved.userId!==base.userId)return base;
    const missions={};
    MISSIONS.forEach(mission=>{missions[mission.id]=Array.isArray(saved.missions?.[mission.id])?saved.missions[mission.id].map(String).filter(Boolean):[]});
    return {...base,missions,recent:Array.isArray(saved.recent)?saved.recent.map(String).filter(Boolean):[]};
  }

  function saveDailySeen(state){MiniTalk.Persistence.set(SEEN_STORAGE_KEY,state)}

  function remainingQuestionsAreFresh(items,startIndex,seenKeys){
    const local=new Set();
    for(let index=startIndex;index<QUESTIONS_PER_MISSION;index+=1){const key=visibleProblemKey(items[index]);if(!key||seenKeys.has(key)||local.has(key))return false;local.add(key)}
    return true;
  }

  function firstFreshVariant(missionId,seenKeys,startIndex=0,startVariant=0){
    let candidate=Math.max(0,Number(startVariant)||0);
    for(let guard=0;guard<512;guard+=1,candidate+=1){const items=generate(missionId,candidate);if(items[startIndex]&&!seenKeys.has(visibleProblemKey(items[startIndex])))return candidate}
    return -1;
  }

  function emptyProgress() {
    return {
      date: dateKey(),
      userId: userId(),
      correct: Object.fromEntries(MISSIONS.map(mission => [mission.id, 0])),
      wrongCounts: {}, completed: {},
      updatedAt: 0
    };
  }

  function loadProgress() {
    const saved = MiniTalk.Persistence.get(STORAGE_KEY, null);
    if (!saved || saved.date !== dateKey() || saved.userId !== userId()) return emptyProgress();
    const progress = emptyProgress();
    MISSIONS.forEach(mission => {
      progress.wrongCounts[mission.id]=Math.min(3,Math.max(0,Number(saved.wrongCounts?.[mission.id])||0));
      progress.completed[mission.id] = saved.completed?.[mission.id] === true;
      progress.correct[mission.id] = progress.completed[mission.id] ? QUESTIONS_PER_MISSION : 0;
    });
    progress.updatedAt = Number(saved.updatedAt) || 0;
    return progress;
  }

  function cloudPath(progress=loadProgress()){const key=String(progress.userId||userId()).replace(/[.#$\[\]\/]/g,"_");return `moaru/v3/questProgress/${key}/math/${progress.date}`}
  function mergeProgress(base,incoming){
    const next={...base,date:base.date,userId:base.userId,correct:{...(base.correct||{})},wrongCounts:{...(base.wrongCounts||{})},completed:{...(base.completed||{})}};
    MISSIONS.forEach(m=>{next.wrongCounts[m.id]=Math.min(3,Math.max(Number(base.wrongCounts?.[m.id])||0,Number(incoming?.wrongCounts?.[m.id])||0));next.completed[m.id]=base.completed?.[m.id]===true||incoming?.completed?.[m.id]===true;next.correct[m.id]=next.completed[m.id]?QUESTIONS_PER_MISSION:0});
    next.updatedAt=Math.max(Number(base.updatedAt)||0,Number(incoming?.updatedAt)||0);return next
  }
  function saveProgress(progress, options = {}) {
    progress.updatedAt=Date.now();MiniTalk.Persistence.set(STORAGE_KEY, progress);MiniTalk.Store.set("dailyQuest", progress);
    if(progress.userId!=="guest")MiniTalk.Realtime?.cloudTransaction?.(cloudPath(progress),remote=>{
      if(options.replaceCloud===true)return progress;
      if(!remote||remote.date!==progress.date||remote.userId!==progress.userId)return progress;
      return mergeProgress(progress,remote);
    }).catch(error=>console.warn("수학 퀘스트 서버 동기화 실패",error));
  }
  let lastSyncKey="",lastSyncAt=0;
  async function syncProgress(onProgress){const local=loadProgress(),key=cloudPath(local);if(local.userId==="guest"||key===lastSyncKey&&Date.now()-lastSyncAt<30000)return;lastSyncKey=key;lastSyncAt=Date.now();try{const remote=await MiniTalk.Realtime?.cloudGet?.(key,null);if(!remote||remote.date!==local.date||remote.userId!==local.userId)return;if(dateKey()!==local.date||userId()!==local.userId)return;const merged=mergeProgress(loadProgress(),remote);const changed=JSON.stringify({correct:merged.correct,completed:merged.completed,wrongCounts:merged.wrongCounts})!==JSON.stringify({correct:local.correct,completed:local.completed,wrongCounts:local.wrongCounts});if(changed){MiniTalk.Persistence.set(STORAGE_KEY,merged);MiniTalk.Store.set("dailyQuest",merged);onProgress?.()}}catch(error){console.warn("수학 퀘스트 진행 불러오기 실패",error)}}

  function hash(text) {
    let value = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      value ^= text.charCodeAt(index);
      value = Math.imul(value, 16777619);
    }
    return value >>> 0;
  }

  function random(seed) {
    let state = seed >>> 0;
    return () => {
      state += 0x6D2B79F5;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function between(rng, minimum, maximum) {
    return minimum + Math.floor(rng() * (maximum - minimum + 1));
  }

  function shiftDateKey(key,offset){const [year,month,day]=String(key).split("-").map(Number),date=new Date(Date.UTC(year,month-1,day+offset));return `${date.getUTCFullYear()}-${String(date.getUTCMonth()+1).padStart(2,"0")}-${String(date.getUTCDate()).padStart(2,"0")}`}

  function daySerial(key){const [year,month,day]=String(key||dateKey()).split("-").map(Number);return Math.floor(Date.UTC(year,month-1,day)/86400000)}

  const poolCache=new Map();
  function stableProblemPool(missionId,target=420){
    const cacheKey=`${userId()}|${missionId}|${target}`;if(poolCache.has(cacheKey))return poolCache.get(cacheKey);
    const rng=random(hash(`${userId()}|${missionId}|stable-large-pool-v3`)),items=[],seen=new Set();let guard=0;
    while(items.length<target&&guard<30000){guard+=1;const item=problem(missionId,rng),key=problemKey(item);if(seen.has(key))continue;seen.add(key);items.push(item)}
    poolCache.set(cacheKey,items);return items;
  }

  /* 식의 순서/소재만 바꾸는 문제는 같은 개념으로 판정하고,
   * 곱·몫 계산과 빈칸 추론처럼 풀이 목표가 다른 문제를 추가합니다. */
  function finiteArithmeticPool(missionId){
    if(missionId!=="multiplication"&&missionId!=="division")return null;
    const cacheKey=`${userId()}|${missionId}|finite`;if(poolCache.has(cacheKey))return poolCache.get(cacheKey);
    const rows=[];
    // 한 계산 사실은 한 문제로만 취급합니다. 단어만 바꾼 복제 문제는 생성하지 않습니다.
    if(missionId==="multiplication"){
      const frames=[(a,b)=>`${a} × ${b} = ?`,(a,b)=>`한 묶음에 ${a}개씩 ${b}묶음이 있습니다. 모두 몇 개인가요?`,(a,b)=>`${a}개씩 놓인 줄이 ${b}줄입니다. 모두 몇 개인가요?`];
      for(let a=2;a<=9;a++)for(let b=1;b<=9;b++){
        // 3×4 and 4×3 are one mathematical fact; vary actual learning target without duplicating that fact.
        if(b>=2&&b<a)continue;
        const missing=(a+b)%3===0;
        rows.push(missing
          ? {question:`${a} × □ = ${a*b}입니다. □에 들어갈 수는?`,answer:String(b),inputMode:"numeric",factKey:`mul:missing:${a}:${b}`,familyKey:`mul:family:${Math.min(a,b)}:${Math.max(a,b)}`}
          : {question:frames[(a+b)%frames.length](a,b),answer:String(a*b),inputMode:"numeric",factKey:`mul:product:${Math.min(a,b)}:${Math.max(a,b)}`,familyKey:`mul:family:${Math.min(a,b)}:${Math.max(a,b)}`});
      }
    }else{
      const frames=[(n,d)=>`${n} ÷ ${d} = ?`,(n,d)=>`${n}개를 ${d}명에게 똑같이 나누면 한 명이 몇 개씩 받나요?`,(n,d)=>`${n}개를 한 묶음에 ${d}개씩 담으면 몇 묶음인가요?`];
      for(let d=2;d<=9;d++)for(let q=1;q<=9;q++){
        const n=d*q,missing=(d+q)%4===0;
        rows.push(missing
          ? {question:`${n} ÷ □ = ${q}입니다. □에 들어갈 수는?`,answer:String(d),inputMode:"numeric",factKey:`div:divisor:${n}:${q}`,familyKey:`div:family:${n}:${d}`}
          : {question:frames[(d+q)%frames.length](n,d),answer:String(q),inputMode:"numeric",factKey:`div:quotient:${n}:${d}`,familyKey:`div:family:${n}:${d}`});
      }
    }
    const rng=random(hash(`${userId()}|${missionId}|finite-order-v6-audited`));for(let i=rows.length-1;i>0;i-=1){const j=Math.floor(rng()*(i+1));[rows[i],rows[j]]=[rows[j],rows[i]]}if(missionId==="multiplication")for(let a=2;a<=9;a++)rows.push({question:`${a} × 0 = ?`,answer:"0",inputMode:"numeric",factKey:`mul:product:0:${a}`,familyKey:`mul:family:0:${a}`,retryOnly:true});poolCache.set(cacheKey,rows);return rows;
  }

  function generate(missionId,variant=0,forcedDate=""){
    const key=forcedDate||dateKey(),facts=finiteArithmeticPool(missionId),items=facts?facts.filter(item=>!item.retryOnly):stableProblemPool(missionId,1400),pool=MiniTalk.Tasks.DailyQuestClock.dayPool(items,key);if(facts){const extras=facts.filter(item=>item.retryOnly),week=MiniTalk.Tasks.DailyQuestClock.weekKey(key),day=daySerial(key)-daySerial(week),offset=((Math.floor(daySerial(week)/7)%Math.max(1,extras.length))+Math.max(1,extras.length))%Math.max(1,extras.length);for(let i=day;i<extras.length;i+=7)pool.push(extras[(offset+i)%extras.length]);}const v=Math.max(0,Number(variant)||0),start=v%pool.length,out=[];
    for(let i=0;i<QUESTIONS_PER_MISSION;i+=1)out.push(pool[(start+i)%pool.length]);
    return out;
  }

  function gcd(left, right) {
    let a = Math.abs(left), b = Math.abs(right);
    while (b) [a, b] = [b, a % b];
    return a || 1;
  }

  function reducedFraction(numerator, denominator) {
    const divisor = gcd(numerator, denominator);
    return `${numerator / divisor}/${denominator / divisor}`;
  }

  function problem(missionId, rng) {
    if (missionId === "addition") {
      const left = between(rng, 10, 700);
      const right = between(rng, 10, 999 - left);
      return { question: `${left} + ${right} = ?`, answer: String(left + right), inputMode: "numeric" };
    }
    if (missionId === "subtraction") {
      const left = between(rng, 20, 999);
      const right = between(rng, 1, left);
      return { question: `${left} − ${right} = ?`, answer: String(left - right), inputMode: "numeric" };
    }
    if (missionId === "multiplication") {
      const left = between(rng, 2, 9);
      const right = between(rng, 1, 9);
      return { question: `${left} × ${right} = ?`, answer: String(left * right), inputMode: "numeric" };
    }
    if (missionId === "division") {
      const divisor = between(rng, 2, 9);
      const quotient = between(rng, 1, 9);
      return { question: `${divisor * quotient} ÷ ${divisor} = ?`, answer: String(quotient), inputMode: "numeric" };
    }
    const mode = between(rng, 0, 3);
    if (mode === 0) {
      const denominator = between(rng, 4, 12);
      const numerator = between(rng, 1, denominator - 1);
      const factor = between(rng, 2, 5);
      return {
        question: `전체 ${denominator * factor}칸 중 ${numerator * factor}칸을 색칠했습니다. 색칠한 부분을 기약분수로 나타내세요.`,
        answer: reducedFraction(numerator, denominator),
        inputMode: "text"
      };
    }
    if (mode === 1) {
      const denominator = between(rng, 6, 12);
      const left = between(rng, 1, denominator - 3);
      const right = between(rng, 1, denominator - left - 1);
      return {
        question: `${left}/${denominator} + ${right}/${denominator}을 계산해 기약분수로 나타내세요.`,
        answer: reducedFraction(left + right, denominator),
        inputMode: "text"
      };
    }
    if (mode === 2) {
      const denominator = between(rng, 6, 12);
      const left = between(rng, 3, denominator - 1);
      const right = between(rng, 1, left - 1);
      return {
        question: `${left}/${denominator} − ${right}/${denominator}을 계산해 기약분수로 나타내세요.`,
        answer: reducedFraction(left - right, denominator),
        inputMode: "text"
      };
    }
    const denominator = between(rng, 4, 12);
    const numerator = between(rng, 1, denominator - 1);
    const factor = between(rng, 2, 6);
    return {
      question: `구슬 ${denominator * factor}개 중 ${numerator * factor}개가 파란색입니다. 파란 구슬이 전체의 얼마인지 기약분수로 나타내세요.`,
      answer: reducedFraction(numerator, denominator),
      inputMode: "text"
    };
  }

  function correctPosition(missionId, questionIndex = 0, variant = 0) {
    /* 각 문제를 독립적으로 배치합니다. "첫 4문제에 0~3을 한 번씩" 같은 순환 규칙은
       답을 몰라도 다음 정답 칸을 좁힐 수 있으므로 사용하지 않습니다. */
    const rng = random(hash(`${dateKey()}|${userId()}|${missionId}|${questionIndex}|${variant}|answer-position-independent-v2`));
    return Math.floor(rng() * 4);
  }

  /* 정답 하나와 겹치지 않는 오답 세 개를 만들고, 정답 칸은 문제마다 바뀌도록 배치합니다. */
  function choices(problemItem, missionId, questionIndex = 0, variant = 0) {
    const rng = random(hash(`${dateKey()}|${userId()}|${missionId}|${questionIndex}|${variant}|choices`));
    const values = new Set([problemItem.answer]);
    if (missionId === "fraction") {
      const [numerator, denominator] = problemItem.answer.split("/").map(Number);
      const candidates = [
        `${Math.max(1, numerator - 1)}/${denominator}`,
        `${Math.min(denominator, numerator + 1)}/${denominator}`,
        `${denominator}/${numerator}`,
        `${numerator}/${denominator + 1}`,
        `${numerator + 1}/${denominator + 1}`
      ];
      candidates.forEach(value => {
        if (values.size < 4 && value !== problemItem.answer) values.add(value);
      });
      while (values.size < 4) values.add(`${numerator}/${denominator + values.size}`);
    } else {
      const answer = Number(problemItem.answer);
      const step = answer >= 100 ? 10 : answer >= 20 ? 5 : 1;
      const candidates = [answer - step, answer + step, answer - 1, answer + 1, answer + step * 2, answer - step * 2];
      candidates.forEach(value => {
        if (values.size < 4 && value >= 0 && value !== answer) values.add(String(value));
      });
      while (values.size < 4) values.add(String(answer + values.size + 1));
    }
    const distractors = [...values].filter(value => value !== problemItem.answer);
    for (let index = distractors.length - 1; index > 0; index -= 1) {
      const target = Math.floor(rng() * (index + 1));
      [distractors[index], distractors[target]] = [distractors[target], distractors[index]];
    }
    const positioned = distractors.slice(0, 3);
    positioned.splice(correctPosition(missionId, questionIndex, variant), 0, problemItem.answer);
    return positioned;
  }

  function problemKey(item) {
    return `${item?.question || ""}|${item?.answer || ""}`;
  }

  function visibleProblemKey(item) {
    return item?.familyKey || item?.factKey || String(item?.question || "").replace(/\s+/g, " ").trim();
  }

  function nextVariant(missionId, questionIndex, currentItem, currentVariant, seenKeys = new Set()) {
    const currentPosition = correctPosition(missionId, questionIndex, currentVariant);
    let candidate = Math.max(0, Number(currentVariant) || 0) + 1;
    for (let guard = 0; guard < 512; guard += 1, candidate += 1) {
      const items = generate(missionId, candidate);
      const nextItem = items[questionIndex];
      if (nextItem && !seenKeys.has(visibleProblemKey(nextItem)) && visibleProblemKey(nextItem) !== visibleProblemKey(currentItem) && correctPosition(missionId, questionIndex, candidate) !== currentPosition) return candidate;
    }
    return -1;
  }

  function render(onProgress) {
    const D = MiniTalk.UI.Dom;
    const guest = Boolean(MiniTalk.Store.get("user")?.isGuest);
    const progress = loadProgress();
    syncProgress(onProgress);
    const completedCount = MISSIONS.filter(mission => progress.completed[mission.id]).length;
    const grid = D.el("div", { class: "daily-quest-grid" });

    if (!guest && completedCount === MISSIONS.length) {
      MiniTalk.Economy.QuestReward?.ensure("math", progress.date);
    }

    MISSIONS.forEach(mission => {
      const count = progress.correct[mission.id] || 0;
      const done = progress.completed[mission.id] === true, locked=(progress.wrongCounts[mission.id]||0)>=3;
      const card = D.el("button", {
        class: `daily-quest-card ${done ? "completed" : ""}`,
        type: "button",
        "aria-disabled": done || guest || locked ? "true" : "false",
        ...(done || guest || locked ? { disabled: true } : {}),
        onclick: done || guest || locked ? null : () => openMission(mission.id, onProgress)
      }, [
        D.el("span", { class: "quest-operation", text: mission.icon }),
        D.el("span", { class: "quest-card-copy" }, [
          D.el("strong", { text: mission.title }),
          D.el("small", { class: "muted", text: done ? "완료됨" : locked ? "오답 3회 · 다음 초기화 후 도전" : guest ? "로그인 후 참여할 수 있어요" : mission.description }),
          D.el("span", { class: "quest-card-progress" }, [
            D.el("i", { style: `--quest-progress:${count / QUESTIONS_PER_MISSION * 100}%` }),
            D.el("b", { text: `${count}/${QUESTIONS_PER_MISSION}` })
          ])
        ])
      ]);
      if (done) card.append(D.el("img", { class: "quest-stamp", src: "assets/ui/quest-stamp.png", alt: "완료 도장" }));
      grid.append(card);
    });

    return MiniTalk.Tasks.QuestAccordion.wrap({
      subject: "math",
      icon: "123",
      title: "오늘의 수학 퀘스트",
      subtitle: "계산과 분수, 미션마다 5문제",
      completed: completedCount,
      total: MISSIONS.length,
      rewardCoin: 1,
      content: D.el("div", { class: "quest-daily-content" }, [MiniTalk.Tasks.DailyQuestClock.banner("수학"), grid])
    });
  }

  function openMission(missionId, onProgress) {
    if (MiniTalk.Store.get("user")?.isGuest) { MiniTalk.UI.Shell.toast("게스트는 과제를 볼 수만 있어요.");return; }
    const mission = MISSIONS.find(item => item.id === missionId);
    if (!mission) return;
    const D = MiniTalk.UI.Dom;
    const body = D.el("div", { class: "quest-solver modal-stack" });
    const progress = loadProgress();
    if((progress.wrongCounts[missionId]||0)>=3){MiniTalk.UI.Shell.toast("오늘 이 미션은 오답 3회로 종료됐어요. 다음 초기화 후 다시 도전해 주세요.");return;}
    let dailySeen=loadDailySeen();
    const seenProblems = new Set();
    (dailySeen.recent||[]).forEach(key=>seenProblems.add(key));
    (dailySeen.missions?.[missionId]||[]).forEach(key=>seenProblems.add(key));
    let variant = 0;
    const freshStart=firstFreshVariant(missionId,seenProblems,0,0);
    if(freshStart<0){MiniTalk.UI.Shell.toast("오늘의 새 문제를 모두 사용했어요. 다음 초기화 후 다시 도전해 주세요.");return;}variant=freshStart;
    let questions = generate(missionId, variant);
    let wrongCount = progress.wrongCounts[missionId]||0;
    let sessionCorrect = 0;

    function renderQuestion() {
      if(dateKey()!==progress.date){MiniTalk.UI.Shell.closeModal();MiniTalk.UI.Shell.toast("문제 초기화 시간이 지났어요. 미션을 다시 열어 주세요.");onProgress?.();return;}
      const index = sessionCorrect;
      body.replaceChildren();
      if (index >= QUESTIONS_PER_MISSION || progress.completed[missionId]) {
        renderComplete(body, mission);
        return;
      }

      // Another open quest/tab may have displayed a reserved question meanwhile.
      // Refresh immediately before display, and retain the latest ledger on save.
      dailySeen=loadDailySeen();
      (dailySeen.recent||[]).forEach(key=>seenProblems.add(key));
      (dailySeen.missions?.[missionId]||[]).forEach(key=>seenProblems.add(key));
      if(seenProblems.has(visibleProblemKey(questions[index]))){
        const fresh=firstFreshVariant(missionId,seenProblems,index,variant+1);
        if(fresh<0){MiniTalk.UI.Shell.closeModal();MiniTalk.UI.Shell.toast("오늘의 새 문제를 모두 사용했어요. 다음 초기화 후 다시 도전해 주세요.");return;}
        variant=fresh;questions=generate(missionId,variant);
      }
      const current = questions[index];
      seenProblems.add(visibleProblemKey(current));
      dailySeen.missions[missionId]=[...seenProblems];dailySeen.recent=[...(dailySeen.recent||[]),visibleProblemKey(current)].filter((value,index,array)=>array.lastIndexOf(value)===index);saveDailySeen(dailySeen);
      const feedback = D.el("p", { class: "quest-feedback muted", "aria-live": "polite" });
      const choiceGrid = D.el("div", { class: "quest-choice-grid", role: "group", "aria-label": "정답 보기" });
      let answerLocked = false;

      async function submit(answer, selected) {
        if (answerLocked) return;
        answerLocked = true;
        D.all(".quest-choice", choiceGrid).forEach(button => { button.disabled = true; });

        if (answer !== current.answer) {
          selected.classList.add("wrong");
          wrongCount=Math.max(wrongCount,loadProgress().wrongCounts[missionId]||0);wrongCount += 1;progress.wrongCounts[missionId]=wrongCount;if(wrongCount<3)saveProgress(progress);
          if (wrongCount >= 3) {
            progress.correct[missionId] = 0;
            progress.completed[missionId] = false;
            saveProgress(progress);
            feedback.textContent = "오답이 3개가 되어 오늘 이 미션은 종료됐어요. 다음 초기화 후 다시 도전해 주세요.";
            feedback.className = "quest-feedback wrong";
            setTimeout(() => {
              MiniTalk.UI.Shell.closeModal();
              onProgress?.();
              MiniTalk.UI.Shell.toast(`${mission.title} 미션은 오늘 종료됐어요.`);
            }, 520);
            return;
          }
          feedback.textContent = `아쉬워요. 새 문제로 바꿀게요. 오늘 오답은 ${wrongCount}/3회예요. 세 번째 오답이면 이 미션은 종료돼요.`;
          feedback.className = "quest-feedback wrong";
          const next = nextVariant(missionId, index, current, variant, seenProblems);
          if(next<0){MiniTalk.UI.Shell.closeModal();MiniTalk.UI.Shell.toast("오늘의 새 문제를 모두 사용했어요. 다음 초기화 후 다시 도전해 주세요.");return;}
          variant = next;
          questions = generate(missionId, variant);
          setTimeout(renderQuestion, 520);
          return;
        }

        selected.classList.add("correct");
        sessionCorrect = index + 1;
        if (sessionCorrect >= QUESTIONS_PER_MISSION) {
          progress.correct[missionId] = QUESTIONS_PER_MISSION;
          progress.completed[missionId] = true;
          saveProgress(progress);
        }
        if (progress.completed[missionId] === true) onProgress?.();
        if (MISSIONS.every(item => progress.completed[item.id])) MiniTalk.Events.emit("quest:subject-complete", { subject: "math", date: progress.date, userId: progress.userId });
        const missionFinished = progress.completed[missionId] === true;
        MiniTalk.Tasks.QuestAccordion.celebrate(body, () => {
          if (!missionFinished) return renderQuestion();
          MiniTalk.UI.Shell.closeModal();
          MiniTalk.UI.Shell.toast("도장을 받았어요!");
        });
      }

      choices(current, missionId, index, variant).forEach(answer => {
        const choice = D.el("button", { class: "quest-choice", type: "button", text: answer });
        choice.onclick = () => submit(answer, choice);
        choiceGrid.append(choice);
      });
      body.append(
        D.el("div", { class: "quest-solver-progress" }, [
          D.el("span", { text: `${mission.icon} ${mission.title}` }),
          D.el("strong", { text: `${index + 1} / ${QUESTIONS_PER_MISSION}` })
        ]),
        D.el("div", { class: "quest-question", text: current.question }),
        D.el("small", { class: "muted", text: `아래 보기에서 정답을 골라보세요. · 오답 ${wrongCount}/3` }),
        choiceGrid,
        feedback
      );
      setTimeout(() => choiceGrid.querySelector(".quest-choice")?.focus(), 30);
    }

    MiniTalk.UI.Shell.modal(`${mission.title} 미션`, body);
    renderQuestion();
  }

  function renderComplete(body, mission) {
    const D = MiniTalk.UI.Dom;
    body.append(
      D.el("img", { class: "quest-complete-stamp", src: "assets/ui/quest-stamp.png", alt: "퀘스트 완료 도장" }),
      D.el("h3", { text: `${mission.title} 미션 완료!` }),
      D.el("p", { class: "muted", text: "문제 5개를 모두 맞혀 오늘의 도장을 받았습니다." }),
      D.el("button", { class: "button primary", type: "button", text: "확인", onclick: () => MiniTalk.UI.Shell.closeModal() })
    );
  }

  function resetForTests() {
    MiniTalk.Persistence.remove(STORAGE_KEY);
    MiniTalk.Persistence.remove(SEEN_STORAGE_KEY);
  }

  return { render, generate, choices, loadProgress, dateKey, missions: () => MISSIONS.slice(), resetForTests };
})();
