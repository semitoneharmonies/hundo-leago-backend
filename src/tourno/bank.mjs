import {check,standings} from './tournament.mjs'

import {auctionSchedule,clocks,rounds,rulesFor,usesAuctionCalendar} from './rules.mjs'

// Old saved windows still need settlement and bracket correction checks.
// The active schedule never creates this window.
const historicalRounds=[...rounds,{after:27,name:'Medal games',until:29}]

// Complete only when the exact preceding games have finalized. A postponed game
// or an early score in the next round must never create a late buying opportunity.
function readyTeams(feed,round,board){
  const next=feed.games.slice(round.after,round.until).filter(g=>g.stage!=='Relegation')
  const teams=next.flatMap(g=>[g.home,g.away])
  if(teams.includes(null)||teams.includes(undefined)||new Set(teams).size!==teams.length)return []
  if(round.after===27){
    const semis=feed.games.slice(25,27)
    const winners=semis.map(g=>feed.results[g.id].homeScore>feed.results[g.id].awayScore?g.home:g.away)
    if(!winners.every(t=>[next[1].home,next[1].away].includes(t)))return []
  }
  return teams.length+board.done.length!==10||teams.some(t=>board.done.includes(t))?[]:teams
}

export function bankView(room,feed,view,board,now){
  const {bankMinutes,bankLotSeconds:lotSeconds,bankRounds,minBid,flex}=rulesFor(room)
  const calendar=usesAuctionCalendar(room)
  const owned=new Set(view.members.flatMap(m=>m.roster.map(s=>s.playerId)))
  const amounts=(after)=>view.members.map(m=>({
    id:m.id,
    spent:m.roster.filter(s=>(s.after??0)===after).reduce((sum,s)=>sum+s.price,0)
  }))
  let eligible=[]
  const history=historicalRounds.filter(r=>bankRounds.includes(r.after)).map(round=>{
    const {after,name}=round
    const nextGame=Date.parse(feed.games[after].startsAt)
    const entry=room.windows?.find(w=>w.after===after)
    const slot=auctionSchedule[after]??entry
    const deadline=calendar?Math.min(slot.endsAt,nextGame):nextGame
    const opensAt=calendar?slot.opensAt??null:null
    let minutes=bankMinutes
    if(entry)minutes=(entry.endsAt-entry.startedAt)/60_000
    else if(calendar)minutes=Math.max(0,deadline-opensAt)/60_000
    else if(flex!=null){
      // Practice runs on a relative clock. Preserve older rooms' replay clocks.
      if(room.source==='provider')minutes=Math.max(0,deadline-now)/60_000
      else if(bankMinutes!==clocks.tourno.bankMinutes)minutes=after===20?36*60:41.5*60
    }
    const row={after,name,opensAt,deadline,minutes,charges:amounts(after)}
    if(entry){
      const open=entry.endsAt>now
      if(open)eligible=entry.eligible.filter(id=>!owned.has(id))
      return {...row,status:open?'auction':'closed'}
    }
    // At 9 pm only nominations close. The window itself runs to midnight
    // even in a quiet room with no saved bids.
    const pastDeadline=calendar?now>=deadline:
      room.source==='provider'&&deadline-now<(flex==null?bankMinutes*60_000:lotSeconds*1000)
    const ended=pastDeadline||feed.games.slice(after).some(g=>feed.results[g.id])
    if(ended)return {...row,status:'past'}
    if(view.phase!=='locked'||!feed.games.slice(0,after).every(g=>feed.results[g.id]?.status==='final')){
      return {...row,status:'upcoming'}
    }
    const teams=readyTeams(feed,round,board)
    if(!teams.length)return {...row,status:'unconfirmed'}
    const pool=feed.players.filter(p=>teams.includes(p.team)&&!owned.has(p.id))
    const possible=board.ranked.some(m=>m.bank>=minBid && pool.some(p=>m.openFlex||(p.position==='F'?m.openF:m.openD)))
    if(!possible)return {...row,status:'no openings'}
    if(calendar&&now<opensAt)return {...row,status:'scheduled'}
    eligible=pool.map(p=>p.id)
    return {...row,status:'ready'}
  })
  const current=history.find(row=>row.status==='auction'||row.status==='ready')
  return {minutes:current?.minutes??bankMinutes,lotSeconds,rounds:history,opening:amounts(0),eligible,current:current??null}
}

export function createWindow(room,projection,after,now){
  const {bank,phase,done}=projection
  check(phase==='locked' && bank.current?.status==='ready' && bank.current.after===after,
    'That replacement auction is not available.')
  room.windows??=[]
  const calendar=usesAuctionCalendar(room)
  const startedAt=calendar?(bank.current.opensAt??now):now
  const endsAt=calendar||(room.source==='provider'&&rulesFor(room).flex!=null)
    ?bank.current.deadline:now+bank.minutes*60_000
  room.windows.push({after,startedAt,endsAt,done,eligible:bank.eligible})
}

// Evaluate each break against its own schedule prefix. Later elimination is
// expected, but a change to the preceding winners invalidates that auction.
export function verifyBankHistory(room,feed){
  for(const window of room.windows??[]){
    const prefix=Object.fromEntries(feed.games.slice(0,window.after).map(g=>[g.id,feed.results[g.id]]))
    const board=standings([],feed.players,feed.games,prefix,rulesFor(room))
    const round=historicalRounds.find(r=>r.after===window.after)
    const same=board.finals===window.after && board.done.length===window.done.length &&
      board.done.every(t=>window.done.includes(t))
    check(same && readyTeams(feed,round,board).length,
      'Replacement auction paused. The bracket changed after bidding opened. Review the game results before settlement.')
  }
}

export function checkWindow(room,feed,after,now){
  const w=room.windows?.at(-1)
  check(w && w.after===after && now>=w.startedAt && now<w.endsAt,'That auction has closed.')
  check(!feed.games.slice(w.after).some(g=>feed.results[g.id]),'The next round has already started.')
}
