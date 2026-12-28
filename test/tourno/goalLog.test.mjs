import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {setImmediate} from 'node:timers/promises'
import {createTournoAccounts} from '../../src/tourno/accounts.mjs'
import {createGoalLogs,verifiedGoals} from '../../src/tourno/goalLog.mjs'
import {matchUrl} from '../../src/tourno/worldJuniors.mjs'
import {schedule} from '../../src/tourno/tournament.mjs'
import {auctionSchedule} from '../../src/tourno/rules.mjs'
import {roster} from '../../src/tourno/rosters.mjs'

const game=schedule[0]
const url=matchUrl(game)
const page=`<title>CZE 1:0 NOR | Czech Republic - Norway (World Junior Championship)</title>
<meta property="og:url" content="${url}" />
<table class="match-log nols"><tr class="period"><td colspan="5">2nd period</td></tr>
<tr class="goal team1"><td class="icon"></td><td class="time">25:31</td><td class="team">CZE</td>
<td class="value">1:0</td><td class="player"><span>Benák</span> (Dravecký)</td></tr></table>`
const scorer='wjc27-CZE-adam-benak',helper='wjc27-CZE-vladimir-dravecky'
const report={gameId:'G01',home:'CZE',away:'NOR',status:'final',homeScore:1,awayScore:0,
  stats:[{playerId:scorer,goals:1,assists:0},{playerId:helper,goals:0,assists:1}]}
const expected=[{team:'CZE',period:2,seconds:331,scorer:'Adam Benák',assists:['Vladimír Dravecký'],homeScore:1,awayScore:0}]

test('full names, orientation and every credited role must match the saved report',()=>{
  assert.deepEqual(verifiedGoals(page,game,report,roster),expected)
  assert.deepEqual(verifiedGoals(page,{...game,home:'NOR',away:'CZE'},
    {...report,homeScore:0,awayScore:1},roster),[{...expected[0],homeScore:0,awayScore:1}])
  assert.throws(()=>verifiedGoals(page.replace('Dravecký','Tomek'),game,report,roster))
  assert.throws(()=>verifiedGoals(page.replace(' (Dravecký)',''),game,report,roster))
  assert.throws(()=>verifiedGoals(page,game,{...report,homeScore:2},roster))
  const goaliePage=page.replace('Dravecký','Oršulák')+'<span data-field="report1">Štěbeták (Oršulák) – Mrtka, Benák</span>'
  const withoutHelper={...report,stats:[report.stats[0]]}
  assert.deepEqual(verifiedGoals(goaliePage,game,withoutHelper,roster)[0].assists,['Oršulák'])
  assert.throws(()=>verifiedGoals(goaliePage.replace('report1','report2'),game,withoutHelper,roster))
  const pending={...report,stats:[report.stats[0]],unmatched:[{team:'CZE',name:'Newplayer',role:'assist'}]}
  assert.deepEqual(verifiedGoals(page.replace('Dravecký','Newplayer'),game,pending,roster)[0].assists,['Newplayer'])
  assert.deepEqual(verifiedGoals(page.replace('Benák','Goalie'),game,
    {...report,stats:[report.stats[1]],goalieGoals:{home:1,away:0}},roster)[0].scorer,'Goalie')
})

test('pending summaries retry, cached ones do not refetch and corrections never show stale goals',async()=>{
  const logs=createGoalLogs(),result={...report,status:'live',revision:1}
  const snapshot={games:[game],results:{G01:result},players:roster}
  let requests=0
  const refresh=now=>logs.refresh(snapshot,async()=>++requests===1?'truncated':page,now,()=>{})
  await refresh(0)
  await refresh(30000)
  assert.equal(requests,1)
  assert.equal(logs.read('G01',result),undefined)
  await refresh(90000)
  await refresh(180000)
  assert.equal(requests,2)
  assert.deepEqual(logs.read('G01',result),expected)
  const correction={...result,revision:2,stats:[report.stats[0]]}
  assert.equal(logs.read('G01',correction),undefined)
  snapshot.results.G01=correction
  await logs.refresh(snapshot,async()=>page.replace(' (Dravecký)',''),181000,()=>{})
  assert.deepEqual(logs.read('G01',correction)[0].assists,[])
})

test('historical goals reach both authenticated schedules without changing signed rosters, report revisions or standings',async t=>{
  const db=new DatabaseSync(':memory:')
  const migration=readFileSync(new URL('../../database/migrations/0100_add_hundo_tourno.sql',import.meta.url),'utf8')
  db.exec("CREATE TABLE users(id TEXT PRIMARY KEY,display_name TEXT); INSERT INTO users VALUES('a','Alice'),('b','Bob');"+
    'CREATE TABLE application_metadata(metadata_key TEXT PRIMARY KEY,metadata_value TEXT,updated_at_ms INTEGER);'+migration)
  const calls=[],a={id:'a',name:'Alice',isAdmin:true},b={id:'b',name:'Bob'}
  let now=auctionSchedule[0].opensAt-60000
  const api=createTournoAccounts({database:db,clock:()=>now,daily:{profile:()=>({profile:{appearance:{}}})},
    notificationWriter:{insert(){}},scoreFetch:async u=>{
      calls.push(u)
      return new Response(page,{headers:{'Content-Type':'text/html'}})
    }})
  t.after(()=>{api.close();db.close()})
  const {code}=api.command(a,{action:'create',mode:'local',title:'Test'}).room
  api.command(b,{action:'join',code})
  now=auctionSchedule[0].opensAt
  api.command(a,{action:'bid',code,playerId:scorer,amount:5})
  api.command(b,{action:'bid',code,playerId:helper,amount:2})
  now=Date.parse(game.startsAt)+3*3600000
  api.publish(a,{...report,expectedRevision:0})
  now=Date.parse('2027-01-10T00:00:00Z')
  const snapshot=()=>db.prepare('SELECT total_changes() AS changes,(SELECT data FROM tourno_rooms) AS room,'+
    '(SELECT data FROM tourno_reports) AS report').get()
  const before=snapshot()
  const read=()=>api.room(b,code).room
  const ranks=read().ranked
  assert.deepEqual(ranks.map(m=>m.points),[1.25,1])
  assert.equal(read().games[0].result.goals,undefined)
  assert.equal(calls.length,0)
  api.startScoring()
  await setImmediate()
  const room=read()
  assert.deepEqual(room.games[0].result.goals,expected)
  const lobby=api.event(b).schedule
  assert.deepEqual(JSON.parse(JSON.stringify(lobby[0].result)),{homeScore:1,awayScore:0,status:'final',goals:expected})
  assert.equal(lobby[1].result,undefined)
  assert.deepEqual(room.ranked,ranks)
  assert.deepEqual(calls,[url])
  assert.deepEqual(snapshot(),before)
  assert.equal(api.reports(a).feed.results.G01.goals,undefined)
  assert.throws(()=>api.event(null))
  assert.throws(()=>api.room({id:'outsider',name:'Other'},code))
})
