import test from 'node:test'
import assert from 'node:assert/strict'
import {parseScoreboard,scoreboardUrl} from '../../src/tourno/worldJuniors.mjs'
import {roster} from '../../src/tourno/rosters.mjs'
import {schedule,standings} from '../../src/tourno/tournament.mjs'

const game={...schedule[0],revision:2}
function sheet({time='2026-12-26T19:00',date=time.slice(0,10),match=558979,teams='Czech Republic – Norway',score='3:1',
  report1,report2,
  status='2nd period',goals='2. Záhejský (Kucharčík), 6. Benák (Dravecký, Tomek), 15. Vaněček (Řípa) – 3. Koblar'}={}){
  return '<title>Eurolivescores.com | World Junior Championship</title>'+
    '<div class="zapasyPolozka hockey match-status-2"><span itemprop="startDate" content="'+time+'"></span>'+
    '<a class="tymy" href="https://www.eurolivescores.com/match/index/date/'+date+'/id/'+match+'" itemprop="url">'+
    '<span itemprop="name">'+teams+'</span></a><div data-field="total">'+score+'</div>'+
    (report1?'<span data-field="report1">'+report1+'</span>':'')+
    (report2?'<span data-field="report2">'+report2+'</span>':'')+
    '<span data-field="status">'+status+'</span><div data-field="#scorersCards">'+goals+'<br /></div></div>'
}
const read=(fields,g=game)=>parseScoreboard(sheet(fields),g,roster)
test('live G01 reconciles IIHF first-period scoring and isolates the correct fixture',()=>{
  const page=sheet()+sheet({match:558969,time:'2026-12-26T21:30',teams:'Sweden – Finland',status:'before game'})
  const report=parseScoreboard(page,game,roster)
  assert.equal(report.status,'live')
  assert.equal(report.expectedRevision,2)
  assert.equal(report.stats.length,8)
  const {form}=standings([],roster,schedule,{G01:report})
  for(const [key,points] of Object.entries({'CZE-adam-benak':1.25,'NOR-tinus-luc-koblar':1.25,'CZE-vladimir-dravecky':1})){
    assert.equal(form.find(p=>p.id==='wjc27-'+key).points,points)
  }
  assert.equal(parseScoreboard(page,schedule[1],roster),null)
  assert.throws(()=>parseScoreboard(page+page,game,roster))
})
test('missing, inconsistent or ambiguous data cannot score',()=>{
  for(const f of [{time:'2025-12-26T19:00'},{teams:'Finland – Norway'},{score:'4:1'},{status:'cancelled'},
    {score:'1:0',goals:'5. Unknown'},{score:'1:0',goals:'5. Benák (Benák)'},
    {score:'1:0',goals:'5. Benák (Koblar)'},{score:'1:0',goals:'5. Benák (Tomek, Řípa, Novotný)'}]){
    assert.throws(()=>read(f))
  }
  assert.throws(()=>parseScoreboard(sheet().replace('Junior','Senior'),game,roster))
})
test('correct CET date across midnight, team orientation, initial and shutout',()=>{
  const usa={...schedule[3],revision:0}
  assert.match(scoreboardUrl(usa),/date=2026-12-26$/)
  const f={match:558972,time:'2026-12-27T02:30',teams:'Germany – USA',status:'final',score:'1:0',goals:'42. Griva'}
  assert.throws(()=>read(f,usa))
  const r=read({...f,goals:'42. R. Griva (F. Kose)'},usa)
  assert.equal(r.awayScore,1)
  assert.deepEqual(r.stats.map(s=>s.playerId),['wjc27-GER-fabio-kose','wjc27-GER-rihards-griva'])
  assert.equal(read({score:'0:1',goals:'3. Koblar'}).stats[0].goals,1)
})
test('shootout decision is never a fantasy goal, OT winner is',()=>{
  const f={status:'after shootout (1:0)',score:'2:1',goals:'2. Benák, dec. goal Benák – 3. Koblar'}
  const r=read(f)
  assert.equal(r.shootoutWinner,'CZE')
  assert.equal(r.stats[0].goals,1)
  assert.throws(()=>read({...f,goals:'2. Benák, 66. Tomek – 3. Koblar'}))
  assert.equal(read({...f,status:'final/OT',goals:'2. Benák, 61. Benák – 3. Koblar'}).stats[0].goals,2)
})
test('a delayed faceoff must keep the verified match, date and pairing',()=>{
  assert.equal(read({time:'2026-12-26T19:11'}).homeScore,3)
  for(const row of [{match:558969},{time:'2026-12-26T21:01'},{date:'2026-12-27'},
    {teams:'Czech Republic – USA',time:'2026-12-26T19:11'}])assert.throws(()=>read(row))
  assert.throws(()=>parseScoreboard(sheet().replace('itemprop="url"',''),game,roster))
  const gold={...schedule.at(-1),revision:0}
  const fields={time:'2027-01-06T02:41',match:559001}
  assert.equal(read(fields,gold).gameId,'G29')
  assert.throws(()=>read({...fields,match:559000},gold))
})
const cze='Štěbeták (Oršulák) – Mrtka (A), Vaněček, Dravecký, Ruml, Kachlíř, Vápeník, Michálek – Nestrašil, Poletín (C), Čihař (A) – Lev, Benák, Novotný – Záhejský, Kucharčík, Tomek – Šebesta, Řípa, Macek – Frolo.'
const nor='Vatn Aas (Freimanis) – Tollefsen, Määttänen (C), Berg, Lunde, Sunde, Kiønig, Christoffersen – Sørensen, Koblar, Hansson (A) – Aaram-Olsen, Eriksen (A), Trygg – Ekeland, Hjelmås, Stensland – Gulbrandsen, Hyldmo, Wetlesen Lierhagen – Ask Haglund.'
test('record only resolved, dressed skaters by team, including credited skaters missing from a line',()=>{
  const {appearances}=read({report1:cze.replace('Kucharčík','Unknown'),report2:nor})
  assert.equal(appearances.CZE.length,20)
  assert.equal(appearances.NOR.length,20)
  assert.ok(appearances.NOR.includes('wjc27-NOR-benjamin-ask-haglund'))
  assert.deepEqual(appearances.CZE,[...new Set(appearances.CZE)].sort())
  assert.ok(appearances.CZE.includes('wjc27-CZE-jan-matous-kucharcik'))
  assert.ok(appearances.CZE.includes('wjc27-CZE-tomas-poletin'))
  assert.ok(appearances.NOR.includes('wjc27-NOR-mathias-wetlesen-lierhagen'))
  assert.ok(!appearances.CZE.includes('wjc27-CZE-jiri-kamas'))
  assert.ok(!appearances.NOR.includes('wjc27-NOR-casper-kjolmoen'))
})
test('a Norway replacement gets his own scoring credits, never the previous skater’s',()=>{
  const result=read({report1:cze,report2:nor,score:'0:2',
    goals:'5. Ask Haglund (Koblar), 10. Hansson (Haglund)'})
  assert.deepEqual(result.stats.find(p=>p.playerId==='wjc27-NOR-benjamin-ask-haglund'),
    {playerId:'wjc27-NOR-benjamin-ask-haglund',goals:1,assists:1})
  assert.ok(!result.stats.some(p=>p.playerId==='wjc27-NOR-casper-kjolmoen'))
  assert.throws(()=>read({score:'0:1',goals:'5. Ask Haglund (Haglund)'}))
})
test('require 14 distinct lineup skaters per side before adding credited players',()=>{
  const thirteen=cze.split(' – ').slice(0,4).join(' – ')
  assert.equal(read({report1:thirteen+', Benák, Unknown'}).appearances,undefined)
  const r=read({report1:thirteen+', Záhejský',report2:'Vatn Aas (Freimanis) – Koblar'})
  assert.deepEqual(Object.keys(r.appearances),['CZE'])
  assert.ok(r.appearances.CZE.length>=14)
  assert.equal(read({}).appearances,undefined)
})
test('only a verified goalie can assist or score without receiving fantasy credit',()=>{
  const f={score:'1:0',goals:'5. Benák (Štěbeták, Lev)',report1:cze}
  const r=read(f)
  assert.equal(r.stats.length,2)
  assert.equal(r.stats.reduce((n,p)=>n+p.assists,0),1)
  assert.equal(r.goalieGoals,undefined)
  const reversed=read({teams:'Norway – Czech Republic',report1:nor,report2:cze,
    score:'1:0',goals:'60. Vatn Aas (Koblar)'})
  assert.deepEqual(reversed.goalieGoals,{home:0,away:1})
  assert.deepEqual(reversed.stats,[{playerId:'wjc27-NOR-tinus-luc-koblar',goals:0,assists:1}])
  assert.throws(()=>read({...f,report1:undefined}))
  assert.throws(()=>read({...f,goals:'5. Benák (Unlisted)'}))
  assert.throws(()=>read({...f,goals:'5. Benák (Freimanis)',report2:nor}))
  assert.throws(()=>read({...f,goals:'5. Benák (Lev)',report1:cze.replace('Štěbeták','Lev')}))
})
