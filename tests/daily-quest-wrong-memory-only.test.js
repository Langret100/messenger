const fs=require('fs'),assert=require('assert');
for(const file of ['js/tasks/daily-math-quest.js','js/tasks/daily-korean-quest.js']){
 const s=fs.readFileSync(file,'utf8');
 assert(!/\battempts\b/.test(s),`${file}: legacy attempts field must not be stored or cloud-synced`);
 const open=s.slice(s.indexOf('function openMission'));
 assert(/wrongCount\s*=\s*progress\.wrongCounts\[missionId\]/.test(open),`${file}: daily wrong count must survive reopening`);
 assert(!/progress\.attempts\[missionId\]\s*=/.test(open),`${file}: wrong answers must not be persisted as attempts`);
 assert(/let variant\s*=\s*0/.test(open),`${file}: retry variant must reset when modal reopens`);
 const firstWrong=open.slice(open.indexOf('if (answer !== current.answer)'),open.indexOf('selected.classList.add("correct")'));
 const marker=firstWrong.search(/if\s*\(\s*wrongCount\s*>=\s*3\s*\)/);
 assert(marker>=0,`${file}: missing third-error branch`);
 const beforeSecond=firstWrong.slice(0,marker);
 assert(/if\(wrongCount<3\)saveProgress\(progress\)/.test(beforeSecond),`${file}: first wrong must persist one error without locking`);
 assert(/saveProgress\(progress\)/.test(firstWrong),`${file}: third error must persist the daily lock`);
}
console.log('DAILY_QUEST_DAILY_ERROR_PERSISTENCE_OK');
