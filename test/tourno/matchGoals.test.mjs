import {test} from 'node:test'
import assert from 'node:assert/strict'
import {parseMatchGoals} from '../../src/tourno/matchGoals.mjs'
import {schedule} from '../../src/tourno/tournament.mjs'
import {matchUrl} from '../../src/tourno/worldJuniors.mjs'

const game=schedule[0]
const period=label=>'<tr class="period"><td colspan="5">'+label+'</td></tr>'
function goal(side,time,value,player,helpers=''){
  return '<tr class="goal team'+side+'"><td class="icon" rowspan="1"> </td>'+
    '<td class="time" rowspan="1">'+time+'</td><td class="team">'+(side===1?'CZE':'NOR')+
    '</td><td class="value">'+value+'</td><td class="player"><span>'+player+'</span>'+
    (helpers?' ('+helpers+')':'')+'</td></tr>'
}
function page(score,log){
  return '<title>CZE '+score+' NOR | Czech Republic - Norway (World Junior Championship) | Eurolivescores.com</title>'+
    '<meta property="og:url" content="https://www.eurolivescores.com/match/index/date/2026-12-26/id/558979" />'+
    '<table><tr class="goal team1"><td>Duplicate live blog</td></tr></table>'+
    '<table class="match-log nols">'+log+'</table><table class="match-log"></table>'
}
const tie=period('1st period')+goal(1,'01:45','1:0','Záhejský','Kucharčík')+goal(2,'02:40','1:1','Koblar')
const live=page('(2:1)',tie+goal(1,'02:54','2:1','Ben&#225;k','Dravecký, Tomek'))

test('live goals preserve assist order, unassisted goals and opposing scores in the same minute',()=>{
  assert.deepEqual(parseMatchGoals(live,game),[
    {team:'CZE',period:1,seconds:105,scorer:'Záhejský',assists:['Kucharčík']},
    {team:'NOR',period:1,seconds:160,scorer:'Koblar',assists:[]},
    {team:'CZE',period:1,seconds:174,scorer:'Benák',assists:['Dravecký','Tomek']}
  ])
  assert.equal(matchUrl(schedule[6]),'https://www.eurolivescores.com/match/index/date/2026-12-28/id/558976')
  assert.deepEqual(parseMatchGoals(page('(0:0)',period('1st period')),game),[])
})

test('elapsed clock converts to period time, including overtime, without scoring shootout decisions',()=>{
  const late=period('2nd period')+goal(1,'21:52','1:0','Benák')+period('3rd period')+goal(2,'55:59','1:1','Koblar')+
    period('After 3rd period')+period('Overtime')
  const ot=parseMatchGoals(page('2:1',late+goal(1,'61:00','2:1','Tomek')),game)
  assert.deepEqual(ot.map(g=>[g.period,g.seconds]),[[2,112],[3,959],[4,60]])
  const so=late+period('before shootout')+period('Shootout')+goal(1,'','2:1','Tomek','dec. goal')+period('after shootout')
  assert.deepEqual(parseMatchGoals(page('2:1',so),game),ot.slice(0,2))
})

test('reject wrong matches, partial tables, invalid clocks, scores and helpers',()=>{
  for(const [from,to] of [
    ['558979','558981'],['2026-12-26','2026-12-27'],[' NOR |',' FIN |'],['(2:1)','(3:1)'],
    ['match-log nols','inactive'],['</table><table class="match-log">','<table class="match-log">'],['1:1','0:2'],
    ['<td class="team">NOR','<td class="team">CZE'],['02:54','02:38'],['02:54','02:61'],
    ['02:54','22:54'],['1st period','break'],['Dravecký, Tomek','Tomek, Tomek'],
    ['Dravecký, Tomek','Dravecký, Tomek, Čihař'],['Koblar','']
  ])assert.throws(()=>parseMatchGoals(live.replace(from,to),game),undefined,from)
})
