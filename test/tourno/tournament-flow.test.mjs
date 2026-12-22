import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'

const root=new URL('../../',import.meta.url)
const {createTournoAccounts}=await import(new URL('src/tourno/accounts.mjs',root))
const {auctionSchedule}=await import(new URL('src/tourno/rules.mjs',root))
const migration=readFileSync(new URL('database/migrations/0100_add_hundo_tourno.sql',root),'utf8')
const first=auctionSchedule[0], quarter=auctionSchedule[20], semi=auctionSchedule[25]
const hour=3600000
const host={id:'a',name:'Home'}
const guest={id:'b',name:'Away'}
const outsider={id:'c',name:'Other'}
const admin={id:'d',name:'Scorer',isAdmin:true}

function setup(t){
  const db=new DatabaseSync(':memory:')
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY,display_name TEXT NOT NULL) STRICT;
    CREATE TABLE application_metadata(metadata_key TEXT PRIMARY KEY,metadata_value TEXT,updated_at_ms INTEGER) STRICT;
    INSERT INTO application_metadata VALUES('data_model_version','99',99);
    CREATE TABLE inbox(message_key TEXT PRIMARY KEY,recipient TEXT REFERENCES users(id),event_type TEXT,data TEXT) STRICT;
  `)
  db.exec(migration)
  assert.equal(db.prepare('SELECT metadata_value AS version FROM application_metadata').get().version,'100')
  const add=db.prepare('INSERT INTO users VALUES(?,?)')
  for(const user of [host,guest,outsider,admin])add.run(user.id,user.name)
  const insert=db.prepare('INSERT INTO inbox VALUES(?,?,?,?)')
  let now=first.opensAt-hour,failRecipient=null
  const deps={database:db,clock:()=>now,
    daily:{profile:({actor})=>({profile:{appearance:{stripe:actor.id==='a'?'green':'purple'}}})},
    notificationWriter:{insert(n){
      assert.equal(n.relatedFeature,'tourno')
      assert.equal(n.createdAtMs,now)
      if(failRecipient===n.userId)throw new Error('Test notification failure')
      insert.run(n.deduplicationKey,n.userId,n.eventType,n.messageDataJson)
    }}}
  let api=createTournoAccounts(deps)
  t.after(()=>{api.close();db.close()})
  const counts=type=>db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE event_type=?').get(type).n
  const revisions=()=>db.prepare('SELECT count(*) AS n FROM tourno_reports').get().n
  const create=actor=>api.command(actor,{action:'create',mode:'local',title:'Winter Cup'}).room
  const join=(actor,code)=>api.command(actor,{action:'join',code}).room
  const read=(actor,code)=>api.room(actor,code).room
  const feed=()=>api.reports(admin).feed
  const player=(team,n=0)=>feed().players.filter(p=>p.team===team&&p.position==='F')[n].id
  const post=input=>api.publish(admin,input).feed
  const pair=(id,home,away)=>post({gameId:id,home,away,status:'scheduled',expectedRevision:0})
  function result(id,overrides={}){
    const game=feed().games.find(g=>g.id===id)
    return post({gameId:id,expectedRevision:game.revision,home:game.home,away:game.away,status:'final',
      homeScore:1,awayScore:0,stats:[credit(player(game.home,3))],...overrides})
  }
  const bid=(who,code,playerId,amount,after)=>api.command(who,{action:'bid',code,playerId,amount,after}).room
  return {get api(){return api},db,create,join,read,counts,revisions,feed,player,post,pair,result,bid,
    tick:()=>api.tick(),restart:()=>{api.close();api=createTournoAccounts(deps)},
    fail:id=>{failRecipient=id},time:when=>{now=when}}
}
const credit=(playerId,goals=1,assists=0)=>({playerId,goals,assists})
const owner=room=>room.ranked.find(m=>m.id===room.me)
const eligibleTeams=room=>new Set(room.players.filter(p=>room.bank.eligible.includes(p.id)).map(p=>p.team))
const gameId=n=>'G'+String(n).padStart(2,'0')

test('authenticated registration and public discovery, operator-only scoring, no simulator, read-only views',t=>{
  const x=setup(t)
  for(const operation of [()=>x.api.event(null),()=>x.create(null),()=>x.api.reports(null),
    ()=>x.api.publish(null,{}),()=>x.read(null,'00000000')])assert.throws(operation,{status:401})
  for(const who of [host,guest,outsider,{...host,isAdmin:1}]){
    assert.throws(()=>x.api.reports(who),{status:403})
    assert.throws(()=>x.api.publish(who,{}),{status:403})
  }
  for(const mode of ['practice','provider','sample'])assert.throws(()=>x.api.command(host,{action:'create',mode}),{status:400})
  assert.throws(()=>x.api.command(host,{action:'create',mode:'local',rules:{budget:500}}),{status:400})
  assert.equal(x.api.event(admin).canScore,true)
  assert.equal(x.api.event(host).canScore,false)
  assert.equal(x.api.event(host).feed,'configured')
  assert.equal(x.feed().games.length,29)
  assert.deepEqual(x.feed().results,{})
  assert.equal(new Set(x.feed().players.map(p=>p.team)).size,10)
  assert.ok(x.feed().players.every(p=>!p.id.startsWith('sample-')))
  const {code,source,practice,phase}=x.create(host)
  assert.equal(source,'provider')
  assert.equal(practice,false)
  assert.equal(phase,'waiting')
  const publicRoom=x.api.event(guest).openRooms[0]
  assert.equal(publicRoom.code,code)
  assert.equal(publicRoom.managers,1)
  assert.equal(Object.hasOwn(publicRoom,'members'),false)
  assert.throws(()=>x.read(outsider,code),{status:404})
  assert.throws(()=>x.bid(outsider,code,x.player('CZE'),4),{status:404})
  for(const action of ['advance','start','openBank','settleBank','passBank','fill','trade','buyout']){
    assert.throws(()=>x.api.command(host,{action,code}),{status:400})
  }
  const room=x.join(guest,code)
  assert.deepEqual(x.api.event(guest).openRooms,[])
  assert.equal(x.counts('tourno_joined'),1)
  assert.equal(room.members[0].dailyAppearance.stripe,'green')
  assert.equal(room.members[1].dailyAppearance.stripe,'purple')
  assert.equal(room.members.some(m=>Object.hasOwn(m,'accountId')),false)
  assert.throws(()=>x.join(guest,code),{status:400})
  assert.throws(()=>x.bid(guest,code,x.player('CAN'),1),{status:400})
  assert.throws(()=>x.result('G01'),{status:400})
  assert.throws(()=>x.post({gameId:'EX5891',expectedRevision:0,status:'scheduled',home:'CAN',away:'FIN'}),{status:400})
  assert.equal(x.revisions(),0)
  const changes=()=>x.db.prepare('SELECT total_changes() AS writes').get().writes
  const state=changes()
  x.time(first.opensAt)
  assert.equal(x.read(host,code).phase,'auction')
  assert.deepEqual(x.api.event(outsider).openRooms,[])
  assert.throws(()=>x.join(outsider,code),{status:400})
  assert.equal(x.counts('tourno_auction_open'),0)
  assert.equal(changes(),state)
})

test('clock alerts are durable and atomic before the first bid, without notifying void rooms',t=>{
  const x=setup(t)
  const {code}=x.create(host)
  x.join(guest,code)
  const solo=x.create(outsider).code
  x.time(first.opensAt-1)
  x.tick()
  assert.equal(x.counts('tourno_auction_open'),0)
  x.time(first.opensAt)
  x.fail(guest.id)
  assert.throws(()=>x.tick(),/Test notification/)
  assert.equal(x.counts('tourno_auction_open'),0)
  x.fail(null)
  x.tick()
  assert.equal(x.counts('tourno_auction_open'),2)
  assert.equal(x.read(outsider,solo).phase,'void')
  x.restart()
  x.tick()
  assert.equal(x.counts('tourno_auction_open'),2)
  x.bid(host,code,x.player('CAN'),6)
  x.tick()
  assert.equal(x.counts('tourno_auction_open'),2)
  x.time(first.endsAt)
  assert.equal(x.read(host,code).phase,'void')
})

test('first valid offer before the timer also notifies once, with 3-hour lots and a 9 pm nomination cutoff',t=>{
  const x=setup(t)
  const {code}=x.create(host)
  x.join(guest,code)
  x.time(first.opensAt)
  const player=x.player('CAN')
  const room=x.bid(host,code,player,3)
  assert.equal(room.lots[0].endsAt,first.opensAt+3*hour)
  assert.equal(x.read(guest,code).lots[0].ownBid,null)
  assert.equal(x.read(host,code).lots[0].ownBid,3)
  x.tick()
  assert.equal(x.counts('tourno_auction_open'),2)
  x.time(first.opensAt+3*hour)
  assert.throws(()=>x.bid(host,code,player,4),/already signed/)
  x.time(first.endsAt-3*hour)
  assert.equal(x.bid(guest,code,x.player('USA'),7).lots[0].endsAt,first.endsAt)
  x.time(first.endsAt-3*hour+1)
  assert.throws(()=>x.bid(guest,code,x.player('CAN',1),2),/3 hours/)
})

test('registered seats and bids survive scoring corrections, both replacement auctions and all 29 official slots',t=>{
  const x=setup(t)
  const {code}=x.create(host)
  x.join(guest,code)
  const cz=x.player('CZE'),nor=x.player('NOR'),ger=x.player('GER'),can=x.player('CAN'),swe=x.player('SWE')
  x.time(first.opensAt)
  x.tick()
  const start=x.read(host,code)
  assert.deepEqual([start.rules.forwards,start.rules.defence,start.rules.flex,start.rules.budget],[18,10,2,100])
  x.bid(host,code,cz,2)
  for(let i=1;i<=6;i++)x.bid(host,code,cz,i+2)
  x.bid(host,code,nor,2)
  x.bid(guest,code,ger,10)
  x.time(first.endsAt)
  x.restart()
  const locked=x.read(host,code)
  assert.equal(locked.phase,'locked')
  assert.equal(locked.mine.editsLeft,4)
  assert.equal(owner(locked).spent,10)
  assert.deepEqual(owner(locked).roster.map(p=>p.id),[cz,nor])
  assert.equal(locked.finals,0)
  assert.throws(()=>x.bid(host,code,cz,9),{status:400})
  x.time(Date.parse(x.feed().games[0].startsAt)+hour)
  x.result('G01',{status:'live',stats:[credit(cz)]})
  assert.equal(owner(x.read(host,code)).points,1.25)
  assert.equal(x.read(host,code).provisional,1)
  x.result('G01',{stats:[credit(x.player('CZE',2)),credit(cz,0,1)]})
  assert.equal(owner(x.read(host,code)).points,1)
  assert.equal(x.read(host,code).finals,1)
  assert.equal(x.read(host,code).provisional,0)
  x.result('G01',{stats:[credit(cz)]})
  assert.equal(owner(x.read(host,code)).points,1.25)
  assert.throws(()=>x.result('G01',{expectedRevision:1}),/newer report/)
  x.time(quarter.opensAt-1)
  for(let i=2;i<=19;i++)x.result(gameId(i),i===3?{stats:[credit(can)]}:{})
  for(const [index,pair] of ['GER-NOR','SWE-LAT','CZE-FIN','USA-SUI','CAN-SVK'].entries()){
    x.pair(gameId(index+21),...pair.split('-'))
  }
  assert.equal(x.read(host,code).done.length,0)
  assert.equal(x.read(host,code).bank.current,null)
  x.result('G20')
  const before=x.read(host,code)
  assert.deepEqual(new Set(before.done),new Set(['NOR','GER']))
  assert.equal(before.bank.current,null)
  assert.equal(owner(before).remaining,1)
  assert.equal(x.counts('tourno_bank_open'),0)
  x.time(quarter.opensAt)
  x.tick()
  const qf=x.read(host,code)
  assert.equal(qf.bank.current.after,20)
  assert.equal(x.counts('tourno_bank_open'),2)
  assert.deepEqual(eligibleTeams(qf),new Set(['CAN','CZE','FIN','LAT','SUI','SVK','SWE','USA']))
  assert.throws(()=>x.bid(host,code,x.player('NOR',1),3,20),/eligible/)
  assert.throws(()=>x.bid(host,code,can,91,20),/cap space/)
  x.bid(host,code,can,10,20)
  for(let i=1;i<=3;i++)x.bid(host,code,can,i+10,20)
  assert.equal(x.read(host,code).mine.editsLeft,1)
  assert.throws(()=>x.post({gameId:'G21',home:null,away:null,status:'scheduled',expectedRevision:1}),/bracket changed/i)
  assert.equal(x.feed().games[20].home,'GER')
  x.restart()
  x.tick()
  assert.equal(x.counts('tourno_bank_open'),2)
  x.time(quarter.endsAt)
  assert.equal(owner(x.read(host,code)).roster.find(p=>p.id===can).points,0)
  x.time(semi.opensAt-1)
  x.result('G21',{stats:[credit(ger)]})
  assert.equal(owner(x.read(guest,code)).points,0)
  for(let i=22;i<=24;i++)x.result(gameId(i),i===22?{stats:[credit(swe)]}:{})
  assert.equal(x.read(host,code).bank.current,null)
  x.result('G25',{stats:[credit(can)]})
  assert.equal(owner(x.read(host,code)).points,2.5)
  x.pair('G26','CAN','CZE')
  x.pair('G27','SWE','USA')
  x.time(semi.opensAt)
  x.tick()
  const sf=x.read(host,code)
  assert.equal(sf.bank.current.after,25)
  assert.deepEqual(eligibleTeams(sf),new Set(['CAN','SWE','USA','CZE']))
  assert.equal(x.counts('tourno_bank_open'),4)
  assert.throws(()=>x.bid(host,code,x.player('LAT',1),3,25),/eligible/)
  x.bid(host,code,swe,6,25)
  x.bid(host,code,swe,7,25)
  assert.equal(x.read(host,code).mine.editsLeft,0)
  assert.throws(()=>x.bid(host,code,swe,8,25),/10 bid edits/)
  x.time(semi.endsAt)
  assert.equal(owner(x.read(host,code)).roster.find(p=>p.id===swe).points,0)
  x.time(Date.parse('2027-01-06T10:00:00Z'))
  x.result('G26',{stats:[credit(can)]})
  x.result('G27',{stats:[credit(swe)]})
  assert.equal(x.read(host,code).bank.current,null)
  assert.equal(x.read(host,code).bank.rounds.length,2)
  x.pair('G28','CZE','USA')
  x.pair('G29','CAN','SWE')
  x.result('G28',{stats:[credit(cz)]})
  const beforeGold=x.revisions()
  assert.equal(x.counts('tourno_complete'),0)
  x.fail(guest.id)
  assert.throws(()=>x.result('G29',{stats:[credit(can)]}),/Test notification/)
  assert.equal(x.revisions(),beforeGold)
  assert.equal(x.counts('tourno_complete'),0)
  assert.equal(x.read(host,code).complete,false)
  x.fail(null)
  x.result('G29',{stats:[credit(can)]})
  const finished=x.read(host,code)
  assert.equal(finished.finals,29)
  assert.equal(finished.complete,true)
  assert.equal(finished.done.length,10)
  assert.equal(owner(finished).spent,30)
  assert.equal(owner(finished).points,7.5)
  assert.equal(owner(finished).rank,1)
  assert.equal(x.counts('tourno_complete'),2)
  x.result('G29',{stats:[credit(x.player('CAN',2)),credit(can,0,1)]})
  x.restart()
  const corrected=x.read(host,code)
  assert.equal(owner(corrected).points,7.25)
  assert.equal(corrected.ranked.length,2)
  assert.equal(x.counts('tourno_complete'),2)
  assert.deepEqual(x.db.prepare('PRAGMA foreign_key_check').all(),[])
})
