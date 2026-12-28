import {parseMatchGoals,goalieAssist} from './matchGoals.mjs'
import {matchUrl} from './worldJuniors.mjs'
import {candidates,normalize} from './skaterNames.mjs'
import {check} from './tournament.mjs'

// This presentation-only data cannot create a player, award a point or publish
// a revision. Require the full goal sequence to agree with the saved report.
export function verifiedGoals(html,game,result,players){
  const goals=parseMatchGoals(html,game)
  const totals=new Map(result.stats.map(p=>[p.playerId,{goals:p.goals,assists:p.assists}]))
  const pending=[...result.unmatched??[]]
  const goalie={...result.goalieGoals}
  let home=0,away=0
  const rows=goals.map(({team,period,seconds,scorer,assists})=>{
    const side=team===game.home?'home':'away'
    if(side==='home')home++
    else away++
    const seen=new Set()
    function name(label,role){
      const hits=candidates(players,team,label)
      if(hits.length===1){
        const player=hits[0],counts=totals.get(player.id)
        check(!seen.has(player.id)&&counts?.[role+'s']>0,'Goal credits differ from the saved report.')
        counts[role+'s']--
        seen.add(player.id)
        return player.name
      }
      // Preserve the source spelling for a pending identity or a goalie.
      const i=pending.findIndex(p=>p.team===team&&p.role===role&&normalize(p.name)===normalize(label))
      if(i>=0)pending.splice(i,1)
      else if(!hits.length&&role==='goal'&&goalie[side]>0)goalie[side]--
      else check(!hits.length&&role==='assist'&&goalieAssist(html,team,label),'Unverified goal credit.')
      return label
    }
    return {team,period,seconds,scorer:name(scorer,'goal'),assists:assists.map(a=>name(a,'assist')),
      homeScore:home,awayScore:away}
  })
  check(home+Number(result.shootoutWinner===game.home)===result.homeScore&&
    away+Number(result.shootoutWinner===game.away)===result.awayScore&&
    !pending.length&&!goalie.home&&!goalie.away&&[...totals.values()].every(p=>!p.goals&&!p.assists),
    'Incomplete goal summary.')
  return rows
}

// One entry per fixture. A new revision invalidates its previous log immediately.
// History is rebuilt on restart, including games past the score correction window.
export function createGoalLogs(){
  const cache=new Map()
  function read(id,result){
    const entry=cache.get(id)
    return entry&&entry.revision===result?.revision?entry.goals:undefined
  }
  async function refresh({games,results,players},page,now,log){
    const due=games.filter(({id})=>{
      const r=results[id],entry=cache.get(id)
      return r&&(r.homeScore||r.awayScore)&&
        (entry?.revision!==r.revision||!entry.goals&&now>=entry.retry)
    })
    const game=due.find(g=>results[g.id].status==='live')??due[0]
    if(!game)return
    const {id}=game,result=results[id],revision=result.revision
    try{
      const html=await page(matchUrl(game))
      cache.set(id,{revision,goals:verifiedGoals(html,game,result,players)})
    }catch{
      // An upstream log can lag the scoreboard. Do not interrupt scoring.
      const retry=now+(result.status==='live'?90000:15*60000)
      cache.set(id,{revision,retry})
      log('Tourno '+id+' goal details unavailable for revision '+revision+'. Will retry.')
    }
  }
  return {read,refresh}
}
