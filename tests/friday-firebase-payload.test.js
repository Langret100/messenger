const fs=require('fs'),vm=require('vm'),assert=require('assert'),path=require('path');
const src=fs.readFileSync(path.join(__dirname,'../js/tasks/friday-grade6-mission.js'),'utf8');
function validate(value,key='record'){
 assert.notEqual(value,undefined,'Firebase rejects undefined: '+key);
 if(typeof value==='number')assert(Number.isFinite(value),key);
 if(value&&typeof value==='object')for(const k of Object.keys(value))validate(value[k],key+'.'+k);
}
let cases=0;
for(const iso of ['2026-10-30T12:00:00','2026-11-06T12:00:00']){
 class Fixed extends Date{constructor(...args){super(...(args.length?args:[iso]))}static now(){return new Date(iso).getTime()}}
 const c={Date:Fixed,console,setTimeout,clearTimeout,setInterval,clearInterval,MiniTalk:{Tasks:{},Store:{get:()=>({user_id:'save-user'})}}};vm.createContext(c);vm.runInContext(src,c);const a=c.MiniTalk.Tasks.FridayGrade6Mission;
 for(const version of ['v4','v5','v6','v7','v8','v9','v10'])for(let score=0;score<=20;score++){
  const q=a.makeQuestions(version),selections=Object.fromEntries(q.map((x,i)=>[x.id,i<score?x.answer:x.choices.find(v=>v!==x.answer)])),answers=a.serializeAnswers(q,selections),report=a.buildReport(answers,version);
  const record={week:a.weekKey(),subject:a.missionSubject(),questionSetVersion:version,index:20,answers,completed:true,report,completedAt:Fixed.now(),updatedAt:Fixed.now()};
  validate(record);assert.equal(report.score,score);assert.equal(report.total,20);assert.equal(a.rewardEligible(record),score>=16);
  const saved=JSON.parse(JSON.stringify(record));validate(saved);assert.equal(saved.report.wrong.length,20-score);cases++;
 }
}
assert(src.includes('requireCommit:true,applyLocally:false'),'completion must require an acknowledged server commit');
assert(src.includes('if(!savedFinal?.completed)throw'),'an aborted save must not show completion');
console.log('FRIDAY_FIREBASE_PAYLOAD_OK '+cases+' submissions including mixed wrong answers, legacy reports, and 80-point boundary');
