import {randomUUID} from 'node:crypto'
import {createRoomService} from './rooms.mjs'
import {countries,puckDrop} from './tournament.mjs'
import {poolCounts} from './rules.mjs'
import {createFeed} from './feed.mjs'
import {createGoalLogs} from './goalLog.mjs'
import {createAutoScoring,scorerId} from './autoScoring.mjs'
import {auctionPaused,auctionSchedule} from './rules.mjs'
import {verifyBankHistory} from './bank.mjs'

function reject(status,code,message){
  throw Object.assign(new Error(message),{status,code:'TOURNO_'+code})
}
const missing=()=>reject(404,'ROOM_MISSING','This room is unavailable to your account. Join with a room code first.')
const fields={
  create:['mode','title'],join:['code'],bid:['code','after','playerId','amount'],
}

function validate(input){
  const action=input?.action
  if(typeof action!=='string'||!Object.hasOwn(fields,action)||
     Object.keys(input).some(k=>k!=='action'&&!fields[action].includes(k))||
     (action==='create'&&input.mode!=='local')||
     (action!=='create'&&(typeof input.code!=='string'||!/^[0-9A-F]{8}$/.test(input.code)))){
    reject(400,'INPUT_INVALID','Check the room code and tournament settings.')
  }
}

// All room and inbox writes share the same transaction. Room projections expose
// opaque, per-room seat IDs only. Neither appearance nor login credentials are copied.
export function createTournoAccounts({database:db,daily,notificationWriter,clock,scoreFetch}){
  const nameFor=db.prepare('SELECT display_name AS name FROM users WHERE id=?')
  const join=db.prepare('INSERT INTO tourno_seats(user_id,code,joined_at_ms) VALUES (?,?,?)')
  const seat=db.prepare('SELECT 1 FROM tourno_seats WHERE user_id=? AND code=?')
  const recent=db.prepare(`SELECT r.code, json_extract(r.data,'$.title') AS title,
    json_extract(r.data,'$.practice') AS practice FROM tourno_seats s
    JOIN tourno_rooms r ON s.code=r.code WHERE s.user_id=? ORDER BY s.joined_at_ms DESC,s.code LIMIT 100`)
  // Read only the visible rooms in one batch. Member order keeps the commissioner
  // first even when multiple seats share a timestamp. Resolve names at read time.
  const lobbyManagers=db.prepare(`SELECT r.code, u.display_name AS name
    FROM json_each(?) visible CROSS JOIN tourno_rooms r ON r.code=visible.value
    CROSS JOIN json_each(r.data,'$.members') m
    LEFT JOIN tourno_seats s ON s.code=r.code AND s.user_id=json_extract(m.value,'$.accountId')
    LEFT JOIN users u ON u.id=s.user_id ORDER BY visible.key,m.key`)
  function authenticate(actor){
    if(!actor?.id||!actor.name)reject(401,'SIGN_IN_REQUIRED','Sign in to Hundo to play Tourno.')
  }
  const goalLogs=createGoalLogs()
  const accounts={
    missing,
    manager(actor,id){return {id,accountId:actor.id,name:actor.name,bot:false}},
    identify(room,actor){
      const self=room.members.find(m=>!m.bot&&m.accountId===actor.id)
      if(!self)missing()
      return self.id
    },
    decorate(room,result){
      const players=new Map()
      for(const m of room.members){
        if(m.bot)continue
        const name=nameFor.get(m.accountId)?.name||'Former manager'
        const profile=daily.profile({actor:{id:m.accountId,name}}).profile
        players.set(m.id,{name,dailyAppearance:profile.appearance})
      }
      for(const m of [...result.members,...result.ranked])Object.assign(m,players.get(m.id))
      if(room.source==='provider'){
        for(const game of result.games){
          const goals=goalLogs.read(game.id,game.result)
          if(goals)game.result={...game.result,goals}
        }
      }
      return {...result,accountRoom:true,commissioner:result.members[0].name}
    },
    record({room,result,action,actor,now,firstBid,openedReplacement}){
      if(action==='create'||action==='join')join.run(actor.id,room.code,now)
      if(room.practice)return
      // Only explicit transitions notify. Viewing or polling a room is read-only.
      let type,text,key=action
      if(action==='join'){
        type='tourno_joined'
        key+=':'+result.me
        text=actor.name+' joined your room.'
      }else if(firstBid){
        key='start'
        type='tourno_auction_open'
        text='The opening auction is live.'
      }else if(openedReplacement){
        type='tourno_bank_open'
        key='openBank:'+result.bank.current.after
        text=result.bank.current.name+' bidding is open.'
      }else if(action==='complete'){
        type='tourno_complete'
        text='Final standings are ready.'
      }else return
      if(action!=='join'){
        room.alerts??={}
        if(room.alerts[key])return
        room.alerts[key]=now
      }
      for(const member of room.members){
        if(member.bot||(action==='join'&&member.accountId===actor.id))continue
        notificationWriter.insert({
          id:randomUUID(),userId:member.accountId,leagueId:null,eventType:type,
          messageDataJson:JSON.stringify({roomCode:room.code,message:result.title+' · '+text}),
          relatedFeature:'tourno',relatedRecordId:room.notificationId,deliveryStatus:'delivered',
          createdAtMs:now,deliveredAtMs:now,deduplicationKey:'tourno:'+room.code+':'+key+':'+member.id,
        })
      }
    },
  }
  const feed=createFeed({db,clock})
  const service=createRoomService({db,accounts,clock,readFeed:feed.readFeed})
  const roomsByCode=db.prepare('SELECT code,data FROM tourno_rooms')
  const update=db.prepare('UPDATE tourno_rooms SET data=? WHERE code=?')
  function admin(actor){
    authenticate(actor)
    if(actor.isAdmin!==true)reject(403,'ADMIN_REQUIRED','Only platform administrators can manage game reports.')
  }
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE')
    try{
      const value=fn()
      db.exec('COMMIT')
      return value
    }catch(error){db.exec('ROLLBACK');throw error}
  }
  // Clock notifications are independent of room requests. The transaction makes
  // the notification and per-room receipt atomic across retries and restarts.
  function tick(){
    const now=clock()
    const slot=Object.entries(auctionSchedule).find(([,s])=>now>=s.opensAt&&now<s.endsAt&&!auctionPaused(s,now))
    if(!slot)return
    const after=Number(slot[0])
    const key=after?'openBank:'+after:'start'
    const pending=roomsByCode.all().some(row=>{
      const room=JSON.parse(row.data)
      return room.members.length>=2&&!room.alerts?.[key]
    })
    if(!pending)return
    transaction(()=>{
      for(const row of roomsByCode.all()){
        const room=JSON.parse(row.data)
        if(room.members.length<2||room.alerts?.[key])continue
        const result=service.view(row.code,{id:room.members[0].accountId})
        if(after?result.bank.current?.after!==after:result.phase!=='auction')continue
        accounts.record({room,result,action:'timer',now,firstBid:after===0,openedReplacement:after!==0})
        update.run(JSON.stringify(room),room.code)
      }
    })
  }
  function publishReport(input,actorId,promoteSource=false){
    return transaction(()=>{
      const next=feed.publish(input,actorId,promoteSource)
      const complete=next.games.every(g=>next.results[g.id]?.status==='final')
      for(const row of roomsByCode.all()){
        const room=JSON.parse(row.data)
        // Never accept a corrected bracket that strands existing bids.
        verifyBankHistory(room,next)
        if(!complete||room.alerts?.complete)continue
        const result=service.view(row.code,{id:room.members[0].accountId})
        if(result.phase==='void')continue
        accounts.record({room,result,action:'complete',now:clock()})
        update.run(JSON.stringify(room),room.code)
      }
      return {feed:next}
    })
  }
  const latest=db.prepare(`SELECT json_extract(data,'$.actorId') actorId,
    json_extract(data,'$.source') source, recorded_at_ms AS at FROM tourno_reports
    WHERE game_id=? ORDER BY revision DESC LIMIT 1`)
  const scoring=createAutoScoring({clock,goalLogs,readFeed:feed.readFeed,fetchPage:scoreFetch,
    latest:id=>latest.get(id),publish:(input,promote)=>publishReport(input,scorerId,promote)})
  const timer=setInterval(()=>{
    try{tick()}catch{console.error('Tourno auction alert delayed. Retrying on next tick.')}
  },30000)
  timer.unref()
  return {
    tick,
    startScoring:scoring.start,
    close(){clearInterval(timer);scoring.close()},
    reports(actor){
      admin(actor)
      return {feed:feed.readFeed()}
    },
    publish(actor,input){
      admin(actor)
      try{
        return publishReport(input,actor.id)
      }catch(error){
        if(error.constructor!==Error||error.code)throw error
        reject(400,'REPORT_REJECTED',error.message)
      }
    },
    event(actor){
      authenticate(actor)
      const rooms=recent.all(actor.id).map(r=>({code:r.code,title:r.title,mode:r.practice?'practice':'local'}))
      const now=clock()
      const verified=feed.readFeed()
      const openRooms=service.listOpenRooms({actor,verified,now})
      const visible=new Map([...rooms,...openRooms].map(room=>[room.code,room]))
      if(visible.size){
        for(const room of visible.values())room.managerNames=[]
        for(const {code,name} of lobbyManagers.all(JSON.stringify([...visible.keys()]))){
          visible.get(code).managerNames.push(name||'Former manager')
        }
        for(const room of visible.values())room.managers=room.managerNames.length
      }
      const schedule=verified.games.map(game=>{
        const r=verified.results[game.id]
        if(!r)return game
        const {status,homeScore,awayScore,shootoutWinner}=r
        return {...game,result:{status,homeScore,awayScore,shootoutWinner,goals:goalLogs.read(game.id,r)}}
      })
      return {rooms,openRooms,feed:'configured',canScore:actor.isAdmin===true,pools:{provider:poolCounts(verified.players)},countries,puckDrop,schedule,now}
    },
    room(actor,code){
      authenticate(actor)
      if(typeof code!=='string'||!/^[0-9A-F]{8}$/.test(code)||!seat.get(actor.id,code))missing()
      return {room:service.view(code,actor)}
    },
    command(actor,input){
      authenticate(actor)
      validate(input)
      if(input.action!=='create'&&input.action!=='join'&&!seat.get(actor.id,input.code))missing()
      try{return service.execute(input.action==='create'?{...input,mode:'provider'}:input,actor)}
      catch(error){
        if(error.constructor!==Error||error.code)throw error
        if(error.message==='Only the host can do this.')reject(403,'HOST_ONLY','Only the commissioner can do this.')
        reject(400,'COMMAND_REJECTED',error.message)
      }
    },
  }
}
