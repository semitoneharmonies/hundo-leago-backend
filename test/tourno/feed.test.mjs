import assert from 'node:assert/strict'
import {test} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {createFeed} from '../../src/tourno/feed.mjs'
import {schedule,standings} from '../../src/tourno/tournament.mjs'
import {roster,rosterId} from '../../src/tourno/rosters.mjs'

const schema=`CREATE TABLE tourno_reports (
  game_id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
  recorded_at_ms INTEGER NOT NULL, PRIMARY KEY(game_id,revision)) STRICT`
const afterTournament=Date.parse('2027-01-06T08:00:00Z')
const actor='test-operator'
const player=(team,n=0)=>roster.filter(p=>p.team===team)[n].id
const credit=(team,n=0,goals=1,assists=0)=>({playerId:player(team,n),goals,assists})
const game1={gameId:'G01',home:'CZE',away:'NOR',expectedRevision:0,status:'live',homeScore:1,awayScore:0,stats:[credit('CZE')]}
function fixture(t){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(schema)
  let now=afterTournament
  const clock=()=>now
  const {readFeed,publish}=createFeed({db,clock})
  return {db,readFeed,publish,post:input=>publish(input,actor),setTime:time=>now=time}
}
const pairing=(gameId,home,away,expectedRevision=0)=>({gameId,home,away,expectedRevision,status:'scheduled'})
function win(game,away=false){
  return {gameId:game.id,home:game.home,away:game.away,expectedRevision:game.revision??0,
    status:'final',homeScore:away?0:1,awayScore:away?1:0,stats:[credit(away?game.away:game.home)]}
}

test('zero-write reading starts with 29 official fixtures and the current roster',t=>{
  const {db,readFeed}=fixture(t)
  const feed=readFeed()
  assert.equal(feed.games.length,29)
  assert.equal(feed.games.filter(g=>g.home).length,20)
  assert.equal(feed.poolId,rosterId)
  assert.deepEqual(feed.players,roster)
  assert.deepEqual(feed.results,{})
  assert.equal(feed.updatedAt,null)
  readFeed()
  assert.equal(db.prepare('SELECT total_changes() AS writes').get().writes,0)
})

test('a scheduled game can receive live, final and subsequent corrections without adding credits',t=>{
  const {db,readFeed,post}=fixture(t)
  const start=Date.parse(schedule[0].startsAt)
  assert.throws(()=>post({...game1,gameId:'EX5891'}),/G01/)
  assert.throws(()=>post({...game1,home:'CAN',away:'FIN'}),/fixed/)
  const live=post(game1)
  assert.deepEqual(readFeed(),live)
  assert.equal(live.results.G01.revision,1)
  assert.throws(()=>post(game1),/newer report/)
  assert.deepEqual(post({...game1,expectedRevision:1}),live)
  const final={...game1,expectedRevision:1,status:'final',stats:[credit('CZE'),credit('CZE',1,0,1)]}
  const end=post(final)
  assert.equal(end.games[0].revision,2)
  assert.throws(()=>post({...game1,expectedRevision:2}),/return to live/)
  assert.throws(()=>post(pairing('G01','CZE','NOR',2)),/cannot have/)
  const corrected=post({...final,expectedRevision:2,stats:[credit('CZE',1)],source:'game report'})
  assert.deepEqual(corrected,createFeed({db}).readFeed())
  const stats=standings([],roster,corrected.games,corrected.results).form
  assert.equal(stats.find(p=>p.id===player('CZE')).points,0)
  assert.equal(stats.find(p=>p.id===player('CZE',1)).points,1.25)
  assert.equal(db.prepare('SELECT count(*) n FROM tourno_reports').get().n,3)
  assert.equal(JSON.parse(db.prepare('SELECT data FROM tourno_reports WHERE revision=3').get().data).actorId,actor)
  assert.ok(corrected.updatedAt>=start)
  assert.ok(!JSON.stringify(corrected).includes(actor))
})

test('reject invalid publication before any write, including stale, wrong-team and incomplete credits',t=>{
  const {db,post,publish,setTime}=fixture(t)
  setTime(Date.parse(schedule[0].startsAt)-1)
  assert.throws(()=>post(game1),/before the scheduled start/)
  setTime(afterTournament)
  assert.throws(()=>publish(game1),/operator identity/)
  for(const changes of [
    {gameId:'G30'},{expectedRevision:'0'},{status:'simulation'},{stats:null},{stats:[null]},
    {status:'final',awayScore:1,stats:[credit('CZE'),credit('NOR')]},{stats:[credit('FIN')]},
    {stats:[credit('CZE'),credit('CZE')]},{stats:[credit('CZE',0,1,1)]},{stats:[{playerId:'missing',goals:1,assists:0}]},
    {stats:[credit('CZE'),credit('CZE',1,0,1),credit('CZE',2,0,1),credit('CZE',3,0,1)]},
    {stats:[credit('CZE',0,1,-1)]},{stats:[credit('CZE',0,1,0.1)]},{stats:[]},
    {source:'invalid\ntext'},{actorId:'injected'},{homeScore:'1'},{status:'scheduled'},
    {shootoutWinner:'CZE'},{status:'final',shootoutWinner:'NOR'},{status:'final',shootoutWinner:'CZE'},
    {status:'final',shootoutWinner:'CZE',homeScore:2},{goalieGoals:{home:1}}
  ])assert.throws(()=>post({...game1,...changes}))
  assert.equal(db.prepare('SELECT total_changes() AS writes').get().writes,0)
})

test('shootout affects the official result and not individual totals, including 0–0 games',t=>{
  const {readFeed,post}=fixture(t)
  const final=post({...game1,status:'final',stats:[],shootoutWinner:'CZE'})
  assert.equal(final.results.G01.homeScore,1)
  assert.deepEqual(final.results.G01.stats,[])
  const corrected=post({...game1,expectedRevision:1,status:'final',homeScore:1,awayScore:2,
    stats:[credit('CZE'),credit('NOR')],shootoutWinner:'NOR'})
  assert.deepEqual(readFeed(),corrected)
  assert.equal(corrected.results.G01.awayScore,2)
  assert.equal(corrected.results.G01.stats.reduce((sum,p)=>sum+p.goals,0),2)
})

test('goalie goal counts in scoreboard but never enters the skater pool',t=>{
  const {post}=fixture(t)
  const feed=post({...game1,status:'final',stats:[credit('CZE',1,0,1)],goalieGoals:{home:1}})
  assert.deepEqual(feed.results.G01.stats,[credit('CZE',1,0,1)])
  assert.equal(feed.players.length,roster.length)
})

test('scheduled knockout slots are reversible until a game is scored',t=>{
  const {post}=fixture(t)
  assert.throws(()=>post(pairing('G21','CZE','NOR')),/preliminary group/)
  post(pairing('G21','GER','NOR'))
  assert.throws(()=>post(pairing('G22','GER','CZE')),/twice/)
  assert.throws(()=>post({...game1,gameId:'G21',expectedRevision:1,home:'GER',stats:[credit('GER')]}),/prior rounds/)
  assert.throws(()=>post(pairing('G26','GER','CAN')),/confirmed winners/)
  const clear=post(pairing('G21',null,null,1))
  assert.equal(clear.games[20].home,null)
  assert.equal(clear.games[20].revision,2)
  assert.deepEqual(clear.results,{})
})

test('full 29-game event verifies duplicate pairings, knockout winners and both medal games',t=>{
  const {post,readFeed}=fixture(t)
  for(const g of schedule.slice(0,20))post(win(g))
  for(const [i,pair] of ['GER-NOR','SWE-LAT','CZE-FIN','USA-SUI','CAN-SVK'].entries()){
    post(pairing('G'+(21+i),...pair.split('-')))
  }
  let feed=readFeed()
  for(const g of feed.games.slice(20,25))post(win(g))
  assert.throws(()=>post(pairing('G26','SVK','CAN')),/confirmed winners/)
  post(pairing('G26','CAN','CZE'))
  post(pairing('G27','SWE','USA'))
  assert.throws(()=>post(win(readFeed().games[21],true)),/confirmed winners/)
  for(const g of readFeed().games.slice(25,27))post(win(g))
  assert.throws(()=>post(pairing('G28','CAN','SWE')),/confirmed winners/)
  post(pairing('G28','CZE','USA'))
  post(pairing('G29','CAN','SWE'))
  for(const g of readFeed().games.slice(27,29))post(win(g))
  feed=readFeed()
  assert.equal(Object.keys(feed.results).length,29)
  assert.ok(standings([],roster,feed.games,feed.results).complete)
  assert.throws(()=>post(win(feed.games[25],true)),/confirmed winners/)
})

test('caller can atomically roll back the report together with downstream effects',t=>{
  const {db,post,readFeed}=fixture(t)
  db.exec('BEGIN IMMEDIATE')
  post(game1)
  assert.equal(readFeed().games[0].revision,1)
  db.exec('ROLLBACK')
  assert.equal(readFeed().games[0].revision,0)
})
