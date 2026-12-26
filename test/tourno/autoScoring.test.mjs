import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {setImmediate} from 'node:timers/promises'
import {createAutoScoring,scorerId} from '../../src/tourno/autoScoring.mjs'
import {createTournoAccounts} from '../../src/tourno/accounts.mjs'
import {createFeed} from '../../src/tourno/feed.mjs'
import {hockeyCanadaUrl} from '../../src/tourno/hockeyCanada.mjs'
import {scoreboardUrl} from '../../src/tourno/worldJuniors.mjs'
import {schedule,standings} from '../../src/tourno/tournament.mjs'
import {auctionSchedule} from '../../src/tourno/rules.mjs'

const minute=60_000,first=schedule[0],puckDrop=Date.parse(first.startsAt)
const scoreboard=scoreboardUrl(first),official=hockeyCanadaUrl(first)
const migration=readFileSync(new URL('../../database/migrations/0100_add_hundo_tourno.sql',import.meta.url),'utf8')
const html=body=>new Response(body,{headers:{'Content-Type':'text/html; charset=utf-8'}})
const player='wjc27-CZE-adam-benak',helper='wjc27-CZE-vladimir-dravecky'
function page(status='2nd period',assist='Dravecký'){
  return '<title>Eurolivescores.com | World Junior Championship</title>'+
    '<div class="zapasyPolozka hockey match-status-2"><span itemprop="startDate" content="2026-12-26T19:00"></span>'+
    '<a class="tymy" href="https://www.eurolivescores.com/match/index/date/2026-12-26/id/558979" itemprop="url">'+
    '<span itemprop="name">Czech Republic – Norway</span></a><div data-field="total">1:0</div>'+
    '<span data-field="status">'+status+'</span><div data-field="#scorersCards">6. Benák ('+assist+')<br /></div></div>'
}
function officialFinal(assist){
  return '<script type="application/ld+json">{"@type":"BroadcastEvent","name":"IIHF World Junior Championship 2027",'+
    '"startDate":"2026-12-26T11:00:00","broadcastOfEvent":{"description":"Game # 1"}}</script>'+
    '<script>AbsoluteUri = \''+official+'\'</script>'+
    '<div class="gameRound">Game # 1 Preliminary</div><span class="gameStatusFinal">Final</span>'+
    '<a href="https://lscluster.hockeytech.com/game_reports/official-game-report.php?client_code=hockeycanada&amp;game_id=5803">Print</a>'+
    '<div class="gameTeamName"><a href="team-rosters?teamid=170"><span class="normal">Czechia (CZE)</span></a></div>'+
    '<div class="gameScore">1</div><div class="gameTeamName"><a href="team-rosters?teamid=326">'+
    '<span class="normal">Norway (NOR)</span></a></div><div class="gameScore">0</div>'+
    '<div class="contentRowHeader">1st Period</div><div class="goalRow"><a href="team-rosters?teamid=170">CZE</a>'+
    '<div class="playDetails">Goal: Adam Benak</div><div class="playDetails">Assists: '+assist+
    '</div><div class="playDetails">05:31</div></div>'
}

function setup(t){
  const db=new DatabaseSync(':memory:')
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id TEXT PRIMARY KEY,display_name TEXT);"+
    "INSERT INTO users VALUES('a','Alice'),('b','Bob');"+
    "CREATE TABLE application_metadata(metadata_key TEXT PRIMARY KEY,metadata_value TEXT,updated_at_ms INTEGER);"+migration)
  const metadata=db.prepare("SELECT json_extract(data,'$.actorId') actorId,json_extract(data,'$.source') source,"+
    'recorded_at_ms AS at FROM tourno_reports WHERE game_id=? ORDER BY revision DESC LIMIT 1')
  const x={db,now:puckDrop+minute,calls:[],logs:[],primary:()=>html(page()),secondary:()=>html('unavailable')}
  x.clock=()=>x.now
  x.fetchPage=async(url,options)=>{
    x.calls.push({url,...options})
    return url===scoreboard?x.primary(options):x.secondary(options)
  }
  const latest=id=>metadata.get(id)
  x.restart=()=>{
    x.worker?.close()
    x.feed=createFeed({db,clock:x.clock})
    x.worker=createAutoScoring({clock:x.clock,fetchPage:x.fetchPage,log:s=>x.logs.push(s),
      readFeed:x.feed.readFeed,latest,publish:(r,promote)=>x.feed.publish(r,scorerId,promote)})
  }
  x.result=()=>x.feed.readFeed().results.G01
  x.meta=()=>latest('G01')
  x.run=(ms=90_000)=>{x.now+=ms;return x.worker.run()}
  x.restart()
  t.after(()=>{x.worker.close();x.accounts?.close();db.close()})
  return x
}

test('snapshot replacement survives restart, skips unchanged results and rejects incomplete goal logs',async t=>{
  const x=setup(t)
  x.now=puckDrop-1
  await x.run(0)
  assert.equal(x.calls.length,0)
  await x.run(10*minute)
  assert.equal(x.result().revision,1)
  assert.equal(x.meta().actorId,scorerId)
  x.restart()
  await x.run()
  assert.equal(x.result().revision,1)
  x.primary=()=>html(page('2nd period','Tomek'))
  await x.run()
  assert.equal(x.result().revision,2)
  assert.deepEqual(x.result().stats,[{playerId:player,goals:1,assists:0},{playerId:'wjc27-CZE-petr-tomek',goals:0,assists:1}])
  x.primary=()=>html(page().replace('1:0','2:0'))
  await x.run()
  assert.equal(x.result().revision,2)
  assert.equal(x.db.prepare('SELECT count(*) n FROM tourno_reports').get().n,2)
})

test('denied and throttled origins stay independent and respect Retry-After',async t=>{
  const x=setup(t)
  x.primary=()=>new Response('',{status:403})
  x.secondary=()=>new Response('',{status:429,headers:{'Retry-After':'1200'}})
  await x.run(0)
  await x.run(12*minute)
  assert.deepEqual(x.calls.map(c=>c.url),[scoreboard,official])
  assert.equal(x.result(),undefined)
  x.secondary=()=>html(officialFinal('Petr Tomek'))
  await x.run(9*minute)
  assert.equal(x.result(),undefined)
  await x.run()
  assert.equal(x.meta().source,official)
  assert.equal(x.result().status,'final')
  assert.deepEqual(x.calls.map(c=>c.url),[scoreboard,official,official,official])
  assert.ok(x.calls.every(c=>c.redirect==='error'))
})

test('a pending request cannot overlap another pass or publish after close',async t=>{
  const x=setup(t)
  const request=Promise.withResolvers()
  x.primary=()=>request.promise
  const pass=x.run()
  await x.run(2*minute)
  assert.equal(x.calls.length,1)
  x.worker.close()
  assert.equal(x.calls[0].signal.aborted,true)
  request.resolve(html(page()))
  await pass
  await x.run()
  assert.equal(x.result(),undefined)
  assert.equal(x.calls.length,1)
})

test('a manual score submitted during a request wins the revision race and stays protected on restart',async t=>{
  const x=setup(t),request=Promise.withResolvers()
  x.primary=()=>request.promise
  const pass=x.run()
  assert.equal(x.calls.length,1)
  x.feed.publish({gameId:'G01',expectedRevision:0,status:'live',home:'CZE',away:'NOR',
    homeScore:1,awayScore:0,stats:[{playerId:helper,goals:1,assists:0}]},'operator')
  request.resolve(html(page()))
  await pass
  x.restart()
  await x.run()
  assert.equal(x.calls.length,1)
  assert.equal(x.meta().actorId,'operator')
  assert.equal(x.result().revision,1)
  assert.equal(x.result().stats[0].playerId,helper)
})

test('a final and a later correction each need two observations, and an official final takes priority',async t=>{
  const x=setup(t)
  await x.run()
  x.primary=()=>html(page('final'))
  await x.run()
  assert.equal(x.result().status,'live')
  await x.run()
  assert.equal(x.result().status,'final')
  assert.equal(x.result().revision,2)
  x.secondary=()=>html(officialFinal('Petr Tomek'))
  await x.run(20*minute)
  assert.equal(x.result().revision,2)
  await x.run()
  assert.equal(x.result().revision,3)
  assert.equal(x.meta().source,official)
  assert.equal(x.result().stats.find(s=>s.assists===1).playerId,'wjc27-CZE-petr-tomek')
  x.calls.length=0
  await x.run(20*minute)
  assert.deepEqual(x.calls.map(c=>c.url),[official])
  assert.equal(x.result().revision,3)
})

test('a single daily scoreboard request covers simultaneous games',async t=>{
  const x=setup(t)
  x.now=Date.parse(schedule[1].startsAt)
  await x.run()
  assert.equal(x.calls.filter(c=>c.url===scoreboard).length,1)
  assert.equal(x.result().status,'live')
  assert.equal(x.feed.readFeed().results.G02,undefined)
})

test('the accounts worker scores signed players, keeps room state intact and leaves GETs read-only',async t=>{
  const x=setup(t),a={id:'a',name:'Alice'},b={id:'b',name:'Bob'}
  const api=x.accounts=createTournoAccounts({database:x.db,clock:x.clock,scoreFetch:x.fetchPage,
    notificationWriter:{insert(){}},daily:{profile:()=>({profile:{appearance:{}}})}})
  x.now=auctionSchedule[0].opensAt-minute
  const {code}=api.command(a,{action:'create',mode:'local',title:'Test'}).room
  api.command(b,{action:'join',code})
  x.now=auctionSchedule[0].opensAt
  api.command(a,{action:'bid',code,playerId:player,amount:2})
  api.command(b,{action:'bid',code,playerId:helper,amount:2})
  x.now=puckDrop+minute
  const saved=()=>x.db.prepare('SELECT data FROM tourno_rooms WHERE code=?').get(code).data
  const before=saved()
  const scores=()=>api.room(a,code).room.ranked.map(m=>[m.name,m.points])
  assert.deepEqual(scores(),[['Alice',0],['Bob',0]])
  assert.equal(x.calls.length,0)
  api.startScoring()
  await setImmediate()
  assert.equal(x.meta().actorId,scorerId)
  const changes=()=>x.db.prepare('SELECT total_changes() AS n').get().n
  const n=changes()
  assert.deepEqual(scores(),[['Alice',1.25],['Bob',1]])
  assert.equal(changes(),n)
  assert.equal(saved(),before)
  assert.equal(x.calls.length,1)
})

test('a late lineup records non-scorers once, protects scratches, and survives an official confirmation',async t=>{
  const x=setup(t)
  const gp=()=>{
    const {players,games,results}=x.feed.readFeed()
    const form=standings([],players,games,results).form
    return name=>form.find(p=>p.id==='wjc27-CZE-'+name)
  }
  await x.run()
  assert.equal(gp()('adam-benak').gp,1)
  assert.equal(gp()('radim-mrtka').gpIncomplete,true)
  const roster='<span data-field="report1">Štěbeták (Oršulák) – Mrtka, Vaněček, Dravecký, Ruml, Kachlíř, Vápeník, Michálek – Nestrašil, Poletín, Čihař – Lev, Benák, Novotný – Záhejský, Tomek.</span>'
  x.primary=()=>html(page()+roster)
  await x.run()
  assert.equal(x.result().revision,2)
  assert.equal(gp()('radim-mrtka').gp,1)
  assert.equal(gp()('radim-mrtka').gpIncomplete,false)
  assert.equal(gp()('jakub-frolo').gp,0)
  await x.run()
  assert.equal(x.result().revision,2)
  x.primary=()=>html(page('final')+roster)
  await x.run()
  await x.run()
  assert.equal(x.result().status,'final')
  x.secondary=()=>html(officialFinal('Vladimir Dravecky'))
  await x.run(20*minute)
  await x.run()
  assert.equal(x.meta().source,official)
  assert.equal(gp()('radim-mrtka').gp,1)
  x.restart()
  x.secondary=()=>html('missing')
  x.primary=()=>html(page('final','Tomek'))
  await x.run()
  await x.run(20*minute)
  assert.equal(gp()('vladimir-dravecky').points,1)
  assert.equal(gp()('petr-tomek').points,0)
})
