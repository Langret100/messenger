const assert=require('assert'),{build,all}=require('./daily-quest-live-ledger-regression.test.js');
function fixDate(ctx,iso='2026-11-03T12:00:00'){ctx.Date=class extends Date{constructor(...a){super(...(a.length?a:[iso]))}static now(){return new Date(iso).getTime()}}}
const progressKey=s=>s==='math'?'tasks.dailyMathQuest':'tasks.dailyKoreanQuest';
async function wrong(c){const b=all('.quest-choice',c.body).find(n=>n.textContent!==c.displayed.answer);assert(b);await b.onclick();c.flush()}
async function correct(c){const b=all('.quest-choice',c.body).find(n=>n.textContent===c.displayed.answer);assert(b);await b.onclick()}
(async()=>{
 for(const s of ['math','korean'])for(const mission of build(s,new Map()).quest.missions()){
  const memory=new Map(),c=build(s,memory);fixDate(c);c.quest.openMission(mission.id);await wrong(c);assert(!c.closed,'first wrong answer closed '+s+'/'+mission.id);assert.equal(memory.get(progressKey(s)).wrongCounts[mission.id],1);
  c.closed=true;c.quest.openMission(mission.id);assert(!c.closed);await wrong(c);assert(!c.closed,'second wrong answer must be forgiven');assert.equal(memory.get(progressKey(s)).wrongCounts[mission.id],2);c.closed=true;c.quest.openMission(mission.id);assert(!c.closed,'two errors must remain playable after reopen');await wrong(c);assert(c.closed);assert.equal(memory.get(progressKey(s)).wrongCounts[mission.id],3);
  const oldBody=c.body;c.quest.openMission(mission.id);assert.equal(c.body,oldBody);assert(c.closed,'reopening bypassed the daily lock');
  const other=c.quest.missions().find(m=>m.id!==mission.id);c.quest.openMission(other.id);assert(!c.closed,'one mission locked another mission');
  fixDate(c,'2026-11-04T12:00:00');c.quest.openMission(mission.id);assert(!c.closed,'next day did not reset the lock');assert.equal(c.quest.loadProgress().wrongCounts[mission.id]||0,0);
  const clean=new Map(),p=build(s,clean);fixDate(p);p.quest.openMission(mission.id);await wrong(p);await wrong(p);for(let i=0;i<5;i++){assert(!p.closed);await correct(p)}assert(clean.get(progressKey(s)).completed[mission.id],'two wrong then five correct must still finish');
 }
 // Leave five contiguous initial questions and one separated retry question unseen.
 // The old all-suffix freshness check closes immediately on the first wrong answer.
 const memory=new Map(),c=build('math',memory);fixDate(c);const mission='addition',seenKey='tasks.dailyMathQuestSeen',identity=q=>q.familyKey||q.factKey||q.question.replace(/\s+/g,' ').trim();
 const pool=new Map();for(let v=0;v<512;v++)for(const q of c.quest.generate(mission,v))pool.set(identity(q),q);
 const keep=new Set(c.quest.generate(mission,0).map(identity));keep.add(identity(c.quest.generate(mission,15)[0]));const seen=[...pool.keys()].filter(k=>!keep.has(k)),date=c.quest.dateKey();
 memory.set(seenKey,{date,week:c.MiniTalk.Tasks.DailyQuestClock.weekKey(date),userId:'shared-ledger-user',missions:{addition:seen},recent:seen});
 c.quest.openMission(mission);assert(!c.closed);await wrong(c);assert(!c.closed,'fragmented retry bank closed after one mistake');for(let i=0;i<5;i++){assert(!c.closed,'available retry question was discarded');await correct(c)}assert(memory.get(progressKey('math')).completed.addition);
 for(const s of ['math','korean']){
  const mem=new Map(),p=build(s,mem);fixDate(p);let resolve;
  p.MiniTalk.Realtime={cloudGet:()=>new Promise(r=>resolve=r),cloudTransaction:async(_key,fn)=>fn(null)};
  const [m,other]=p.quest.missions(),sync=p.quest.syncProgress();p.quest.openMission(m.id);await wrong(p);
  resolve({date:p.quest.dateKey(),userId:'shared-ledger-user',correct:{},wrongCounts:{},completed:{[other.id]:true}});await sync;
  assert.equal(p.quest.loadProgress().wrongCounts[m.id],1,'late sync erased a newly recorded mistake');assert(p.quest.loadProgress().completed[other.id]);
 }
 console.log('DAILY_QUEST_DAILY_LOCK_OK all 10 missions: two errors continue, third locks, reopen/day reset, other missions, fragmented retry bank, late cloud response');
})().catch(e=>{console.error(e);process.exitCode=1});
