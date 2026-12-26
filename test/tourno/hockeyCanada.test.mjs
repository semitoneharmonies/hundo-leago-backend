import {test} from 'node:test'
import assert from 'node:assert/strict'
import {parseHockeyCanada,hockeyCanadaUrl} from '../../src/tourno/hockeyCanada.mjs'
import {schedule} from '../../src/tourno/tournament.mjs'
import {roster} from '../../src/tourno/rosters.mjs'

const first={...schedule[0],revision:4}
const title='IIHF World Junior Championship 2027'
const teams=['Czechia (CZE)','Norway (NOR)']
function goal(id,name,when,assists){
  return '<div class="contentRow goalRow"><div><a href="team-rosters?teamid='+id+'">logo</a></div>'+
    '<div class="playType goalOrPenalty">GOAL<div><div class="playDetails">Goal: '+name+'</div>'+
    (assists?'<div class="playDetails">Assists: '+assists+'</div>':'')+
    '</div></div><div><div class="playDetails">'+when+'</div></div></div>'
}
const log='<div class="contentRow contentRowHeader"><div>1st Period</div></div>'+
  goal(170,'Vit Zahejsky','01:45','Matous Kucharcik')+goal(326,'Tinus Luc Koblar','02:40')+
  goal(170,'Adam Ben&#225;k','05:31','Vladimir Dravecky, Petr Tomek')+
  goal(170,'Jakub Vanecek','14:17','Dominik Ripa')

// Abbreviated Hockey Canada game-summary markup. Provider labels its first
// column as the visiting team and the second as the home team.
function page({game=first,labels=teams,status='live',scores=[3,1],plays=log}={}){
  const n=Number(game.id.slice(1))
  const event={'@type':'BroadcastEvent',name:title,startDate:game.date+'T11:00:00',broadcastOfEvent:{description:'Game # '+n}}
  const pending=status==='scheduled'
  const state=pending?'<div class="gameTime">12:00 pm ABT</div>':status==='live'?
    '<span class="gameStatusInProgress">In Progress</span>':'<span class="gameStatusFinal">'+status+'</span>'
  return '<script type="application/ld+json">'+JSON.stringify(event)+'</script>'+
    '<script>AbsoluteUri = \''+hockeyCanadaUrl(game)+'\'</script>'+
    '<div class="dateLocation"><div class="gameRound"><span>Game #</span>'+n+' <br/><span>'+game.stage+'</span></div>'+state+
    (pending?'':'<a href="https://lscluster.hockeytech.com/game_reports/official-game-report.php?client_code=hockeycanada&amp;game_id='+(5802+n)+'&amp;lang_id=1">Print</a>')+
    '</div>'+labels.map((label,i)=>'<div class="gameTeamName"><a href="team-rosters?teamid='+[170,326][i]+'">'+
      '<span class="normal">'+label+'</span></a></div>'+
      (pending?'':'<div class="gameScore"><span>'+scores[i]+'</span></div>')).join('')+(pending?'':plays)
}
const read=(html,game=first)=>parseHockeyCanada(html,game,roster)
const credit=(result,suffix)=>result.stats.find(s=>s.playerId.endsWith(suffix))

test('championship URLs, pregame and unassigned playoff slots cannot create scores',()=>{
  assert.match(hockeyCanadaUrl(first),/gameid=5803$/)
  assert.match(hockeyCanadaUrl(schedule.at(-1)),/gameid=5831$/)
  assert.throws(()=>hockeyCanadaUrl({id:'G30'}))
  assert.equal(read(page({status:'scheduled'})),null)
  const game=schedule[20]
  assert.equal(read(page({game,status:'scheduled',labels:['5A (5A)','5B (5B)']}),game),null)
  assert.deepEqual(read(page({game,status:'scheduled',labels:['Czechia (CZE)','Sweden (SWE)']}),game),{
    gameId:'G21',expectedRevision:0,status:'scheduled',home:'CZE',away:'SWE',source:hockeyCanadaUrl(game)
  })
})

test('live goal log includes unassisted goals, accents, two assists and Czech alias',()=>{
  const r=read(page())
  assert.equal(r.status,'live')
  assert.equal(r.source,hockeyCanadaUrl(first))
  assert.equal(r.expectedRevision,4)
  assert.deepEqual([r.home,r.homeScore,r.away,r.awayScore],['CZE',3,'NOR',1])
  assert.equal(r.stats.length,8)
  assert.equal(credit(r,'adam-benak').goals,1)
  assert.equal(credit(r,'vladimir-dravecky').assists,1)
  assert.equal(credit(r,'jan-matous-kucharcik').assists,1)
  assert.equal(credit(r,'tinus-luc-koblar').goals,1)
  const corrected=read(page({status:'Final',plays:log.replace('Petr Tomek','Adam Novotny')}))
  assert.equal(corrected.status,'final')
  assert.equal(credit(corrected,'petr-tomek'),undefined)
  assert.equal(credit(corrected,'adam-novotny').assists,1)
})

test('reject a different tournament, exhibition, wrong date, game or country, partial and conflicting credits',()=>{
  const s=page()
  for(const invalid of [s.replace(title,'2026 IIHF World Junior Championship'),s.replace('5803','5891&amp;pretournament=true'),
    s.replace(first.date,'2026-12-18'),s.replace('game_id=5803','game_id=5804'),s.replace('Game # 1','Game # 2'),
    s.replace('Preliminary','Pre-Tournament'),s.replace(teams[1],'Finland (FIN)'),s.replace('01:45','05:31'),
    s.replace('Petr Tomek','Adam Benak'),s.replace('Vit Zahejsky','Unknown Player'),s.replace('Tinus Luc Koblar','Adam Benak'),
    s.replace('Matous Kucharcik','Dominik Ripa, Matous Kucharcik, Adam Benak'),
    page({status:'Final',plays:''}),page({scores:[4,1]}),s.slice(0,-30)]){
    assert.throws(()=>read(invalid))
  }
})

test('only verified goaltenders may be omitted from skater credits',()=>{
  const credited=log.replace('Petr Tomek','Test Goalie')
  assert.throws(()=>read(page({plays:credited})))
  const keeper='<table class="displayTable goalieStats"><tr><td>Test Goalie</td><td><a href="team-rosters?teamid=170">CZE</a></td></tr></table>'
  const r=read(page({plays:credited+keeper}))
  assert.equal(r.stats.length,7)
  assert.equal(credit(r,'vladimir-dravecky').assists,1)
  assert.deepEqual(read(page({plays:log.replace('Vit Zahejsky','Test Goalie')+keeper})).goalieGoals,{home:1,away:0})
})

test('shootout winner is not credited as an additional skater goal',()=>{
  const plays=log.slice(0,log.indexOf(goal(170,'Adam Ben&#225;k','05:31','Vladimir Dravecky, Petr Tomek')))+
    '<div class="contentRow contentRowHeader"><div>Shootout</div></div>'+goal(170,'Adam Benak','00:00')
  const r=read(page({status:'Final (SO)',scores:[2,1],plays}))
  assert.equal(r.shootoutWinner,'CZE')
  assert.equal(credit(r,'adam-benak'),undefined)
  assert.equal(r.stats.reduce((n,p)=>n+p.goals,0),2)
  assert.throws(()=>read(page({status:'Final (SO)',scores:[3,1],plays})))
})
