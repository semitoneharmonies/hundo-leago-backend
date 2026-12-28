import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {auctionView,bid,finishPractice,startAuction,seedBankBots,finishBankPractice} from './auction.mjs'
import {bankView,createWindow,checkWindow,verifyBankHistory} from './bank.mjs'
import {check,standings} from './tournament.mjs'
import {auctionSchedule,capacity,poolCounts,roomTitle,rulesFor,usesAuctionCalendar,validateRules,waitingRules} from './rules.mjs'
import {advance,sampleGames,roomPool,rosterId} from './practice.mjs'

const random=()=>randomBytes(24).toString('hex')
const hash=value=>createHash('sha256').update(value).digest('hex')
const code=()=>randomBytes(4).toString('hex').toUpperCase()
const rivals=['North Stars','Ice Breakers','Polar Express','Rink Rats','Puck Luck',
  'Northern Lights','Hat Tricks','Snow Owls','Golden Blades']
function roomRules(room,players){
  const rules=rulesFor(room)
  // Legacy rooms predate snapshots and used a pool-dependent seat limit.
  if(!room.rules)rules.managers=Math.min(rules.managers,capacity(poolCounts(players),rules))
  return rules
}
const {opensAt}=auctionSchedule[0]
const pauseReplay=bank=>bank.current||bank.rounds.some(row=>row.status==='scheduled')
function checkRegistration(now){
  check(now<opensAt,'Join before the opening auction starts.')
}
function prepare(room,feed,now){
  if(room.practice||room.startedAt!==null||room.lots.length||room.windows?.length||Object.keys(room.results??{}).length)return
  room.rules=waitingRules(room.rules,poolCounts(feed.players),room.members.length)
  if(now<opensAt)return
  // Project the scheduled start on the parsed copy. Reads never write or
  // move the deadline. Only a successful command persists the transition.
  if(room.members.length>=2&&room.members.length<=room.rules.managers){
    startAuction(room,feed.players,opensAt)
  }
}
function manager(name,token){
  check(typeof name==='string' && name.trim().length>0 && name.trim().length<=23 &&
    !/[\p{Cc}\p{Cf}]/u.test(name),'Choose a manager name between 1 and 23 characters.')
  return {name:name.trim(),id:code(),bot:false,credential:hash(token)}
}
function identify(room,token){
  const person=room.members.find(m=>!m.bot && m.credential===hash(token||''))
  check(person,'Reopen this room in the browser that joined it.')
  return person.id
}

export function openRooms(file,readFeed=()=>null,clock=Date.now){
  const db=new DatabaseSync(file)
  db.exec('CREATE TABLE IF NOT EXISTS rooms(code TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT')
  return {...createRoomService({db,readFeed,clock}),close:()=>db.close()}
}

// Only the standalone server accepts browser credentials. The Hundo runtime
// injects its own database and an account adapter, never a client-supplied seat.
export function createRoomService({db,readFeed,clock,accounts}){
  const table=accounts?'tourno_rooms':'rooms'
  const get=db.prepare('SELECT data FROM '+table+' WHERE code=?')
  // Lobby reads never load a member record, credential, bid or result into a summary.
  const waiting=db.prepare(`SELECT r.code, json_extract(r.data,'$.title') AS title,
      json_array_length(r.data,'$.members') AS managers,
      json_extract(r.data,'$.source') AS source, json_extract(r.data,'$.poolId') AS poolId,
      json_extract(r.data,'$.format') AS format, json_extract(r.data,'$.rules') AS rules
    FROM ${table} r
    WHERE json_valid(r.data) AND json_extract(r.data,'$.practice')=0
      AND json_type(r.data,'$.startedAt')='null'
      ${accounts?'AND NOT EXISTS (SELECT 1 FROM tourno_seats s WHERE s.user_id=? AND s.code=r.code)':''}
    ORDER BY r.rowid DESC`)
  const insert=db.prepare('INSERT INTO '+table+'(code,data) VALUES (?,?)')
  const save=db.prepare('UPDATE '+table+' SET data=? WHERE code=?')
  const seatId=accounts?.identify??identify
  function load(id){
    check(typeof id==='string' && /^[0-9A-F]{8}$/.test(id),'Enter an eight-character room code.')
    const row=get.get(id)
    if(!row&&accounts)accounts.missing()
    check(row,'That room does not exist on this computer.')
    return JSON.parse(row.data)
  }
  function listOpenRooms({actor,verified,now=clock()}={}){
    if(now>=opensAt)return []
    const rows=accounts?waiting.all(actor.id):waiting.all()
    const available=[]
    const providerReady=verified?.poolId && !Object.keys(verified.results).length
    for(const row of rows){
      const {code,title,managers,source,poolId}=row
      if(source!=='sample' && !(source==='provider' && providerReady && poolId===verified.poolId))continue
      const players=source==='sample'?roomPool(poolId):verified.players
      // An open room shows the roster this visitor would get by joining.
      const rules=waitingRules(row.rules&&JSON.parse(row.rules),poolCounts(players),managers+1)
      const {managers:capacity,forwards,defence,flex,minBid,openingMinutes}=rules
      if(managers>=capacity)continue
      available.push({code,title:roomTitle(title??undefined),managers,capacity,forwards,defence,flex,minBid,openingMinutes})
    }
    return available
  }
  function source(room){
    if(room.source==='sample')return {players:roomPool(room.poolId),games:sampleGames,results:room.results,updatedAt:null}
    const feed=readFeed()
    check(feed && feed.poolId===room.poolId,'The verified roster is unavailable or has changed.')
    verifyBankHistory(room,feed)
    return feed
  }
  function project(room,me,now,feed){
    const {games,players,results,updatedAt}=feed
    const view=auctionView(room,players,me,now)
    if(!room.practice && room.startedAt===null && now>=opensAt)view.phase='void'
    const locked=view.phase==='locked'||Boolean(room.windows?.length)
    const rules=roomRules(room,players)
    const board=standings(locked?view.members:[],players,games,results,rules)
    const bank=bankView(room,feed,view,board,now)
    // Like the opening auction, a scheduled window is derived on the parsed
    // room only. A successful command saves it. Reads and rejected bids don't.
    if(usesAuctionCalendar(room)&&bank.current?.status==='ready'){
      createWindow(room,{bank,phase:view.phase,done:board.done},bank.current.after,now)
      return project(room,me,now,feed)
    }
    return {...view,...board,bank,me,now,opensAt:room.startedAt??opensAt,capacity:rules.managers,rules,title:roomTitle(room.title),
      commissioner:room.members[0].name,code:room.code,format:room.format,source:room.source,
      practice:room.practice,host:room.members[0].id===me,players,updatedAt,
      games:games.map(g=>{
        const showPair=room.source!=='sample' || g.stage==='Preliminary' ||
          (g.date==='2027-01-02'?board.finals>=20:g.date==='2027-01-04'?board.finals>=25:board.finals>=27)
        return {id:g.id,date:g.date,time:g.time,stage:g.stage,home:showPair?g.home:null,away:showPair?g.away:null,
          result:locked?results[g.id]??null:null}
      })}
  }
  function view(id,token){
    const room=load(id)
    const now=clock(),feed=source(room)
    prepare(room,feed,now)
    const result=project(room,seatId(room,token),now,feed)
    return accounts?accounts.decorate(room,result):result
  }
  // Only the account service can select the single public tournament. Never
  // borrow a manager's identity or include their pending bids in a public read.
  function spectate(id){
    const room=load(id)
    const now=clock(),feed=source(room)
    prepare(room,feed,now)
    const result=accounts.decorate(room,project(room,null,now,feed))
    if(!['locked','auction'].includes(result.phase)||result.ranked.length<2)return null
    const {phase,title,commissioner,rules,members,ranked,form,players,bank,finals,provisional,
      complete,updatedAt,games,endsAt}=result
    const schedule=games.map(({result,...game})=>{
      if(!result)return {...game,result:null}
      const {status,homeScore,awayScore,shootoutWinner,goals}=result
      return {...game,result:{status,homeScore,awayScore,shootoutWinner,goals}}
    })
    return {spectator:true,me:null,phase,title,commissioner,rules,members,ranked,form,players,bank,
      finals,provisional,complete,updatedAt,games:schedule,now,endsAt,source:'provider'}
  }
  function execute(input,token){
    check(input && typeof input==='object' && !Array.isArray(input),'Missing command.')
    const {action,name,mode,playerId,amount,step}=input
    db.exec('BEGIN IMMEDIATE')
    try{
      const now=clock()
      let room,feed,newToken,firstBid=false,previousWindows=0
      if(action==='create'){
        check(['practice','local','provider'].includes(mode),'Choose a room type.')
        if(!accounts)newToken=random()
        const owner=accounts?accounts.manager(token,code()):manager(name,newToken)
        const practice=mode==='practice'
        const members=[owner]
        room={code:code(),members,practice,format:'tourno',title:roomTitle(input.title),source:mode==='provider'?'provider':'sample',
          lots:[],windows:[],results:{},startedAt:null,endsAt:null}
        if(accounts)room.notificationId=randomUUID()
        if(mode==='provider'){
          feed=readFeed()
          check(feed?.poolId && !Object.keys(feed.results).length,'No eligible verified player pool.')
          room.poolId=feed.poolId
        }else{
          room.poolId=rosterId
          feed=source(room)
        }
        room.rules=validateRules(input.rules,input.format,mode,poolCounts(feed.players))
        if(!practice)checkRegistration(now)
        if(practice){
          for(const rival of rivals.slice(0,room.rules.managers-1)){
            const taken=owner.name.toLowerCase()===rival.toLowerCase()
            members.push({id:code(),name:taken?rival+' II':rival,bot:true})
          }
          startAuction(room,feed.players,now)
        }
      }else{
        check(!['rules','title','format','mode'].some(key=>Object.hasOwn(input,key)),
          'Tournament settings are locked after creation.')
        room=load(input.code)
        previousWindows=room.windows?.length??0
        feed=source(room)
        prepare(room,feed,now)
        const {players}=feed
        if(action==='join'){
          checkRegistration(now)
          check(!room.practice && room.startedAt===null && room.members.length<roomRules(room,players).managers,'That room is closed to new managers.')
          if(room.source==='provider')check(!Object.keys(feed.results).length,'The tournament has already started.')
          if(!accounts)newToken=random()
          const m=accounts?accounts.manager(token,code()):manager(name,newToken)
          if(accounts)check(!room.members.some(p=>p.accountId===m.accountId),'You already joined this room.')
          else check(!room.members.some(p=>p.name.toLowerCase()===m.name.toLowerCase()),'That manager name is taken.')
          room.members.push(m)
          room.rules=waitingRules(room.rules,poolCounts(players),room.members.length)
        }else{
          const me=seatId(room,token)
          if(action==='bid'){
            if(input.after&&usesAuctionCalendar(room))project(room,me,now,feed)
            firstBid=room.lots.length===0
            if(room.windows?.length||input.after)checkWindow(room,feed,input.after,now)
            else if(room.source==='provider')check(!Object.keys(feed.results).length,'The tournament has already started.')
            bid(room,players,me,playerId,amount,now)
          }
          else{
            check(me===room.members[0].id,'Only the host can do this.')
            if(action==='start'){
              throw new Error('The opening auction starts automatically on Dec 22 at 8 pm Vancouver time.')
            }else if(action==='fill'){
              check(!room.windows?.length,'The opening auction has ended.')
              finishPractice(room,players,now,input.leaveOpen===true)
            }else if(action==='openBank'||action==='passBank'){
              check(action!=='passBank'||room.practice,'Only practice rooms can skip a replacement auction.')
              createWindow(room,project(room,me,now,feed),input.after,now)
              if(room.practice){
                seedBankBots(room,players,now)
                if(action==='passBank')finishBankPractice(room,players,now)
              }
            }else if(action==='settleBank'){
              checkWindow(room,feed,input.after,now)
              finishBankPractice(room,players,now)
            }else if(action==='advance'){
              const state=project(room,me,now,feed)
              check(room.source==='sample' && state.phase==='locked','Only a locked sample room can replay games.')
              check(!pauseReplay(state.bank),'Complete the replacement auction first.')
              check(input.cursor===cursor(room.results),'The replay already advanced. Refresh to see the latest results.')
              if(step==='finish'){
                // Fast-forward is bounded by the next actionable bank decision.
                do{
                  advance(room.results,'day',players)
                  const next=project(room,me,now,feed)
                  if(next.complete||pauseReplay(next.bank))break
                }while(true)
              }else advance(room.results,step,players)
            }else throw new Error('Unsupported action.')
          }
        }
      }
      const result=project(room,seatId(room,newToken||token),now,feed)
      if(action==='create')insert.run(room.code,JSON.stringify(room))
      if(accounts)accounts.record({room,result,action,actor:token,now,firstBid,
        openedReplacement:(room.windows?.length??0)>previousWindows})
      if(action!=='create')save.run(JSON.stringify(room),room.code)
      const response=accounts?{room:accounts.decorate(room,result)}:{room:result,token:newToken}
      db.exec('COMMIT')
      return response
    }catch(error){db.exec('ROLLBACK');throw error}
  }
  return {view,execute,listOpenRooms,...(accounts?{spectate}:{})}
}

function cursor(results){
  return Object.values(results).reduce((n,g)=>n+(g.status==='live'?1:2),0)
}
