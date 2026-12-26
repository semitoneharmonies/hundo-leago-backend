import {defaultRules,vacancies} from './rules.mjs'

// Top division only. Game days are fixed Vancouver civil times for this event.
// Explicit offset also works on older Windows and ICU time-zone databases.
export const countries = {CAN:'Canada', CZE:'Czechia', FIN:'Finland', GER:'Germany',
  LAT:'Latvia', NOR:'Norway', SUI:'Switzerland', SVK:'Slovakia', SWE:'Sweden', USA:'United States'}
const four = ['11:00','13:30','16:00','18:30']
export const schedule = []
function day(date, times, pairs, stage='Preliminary') {
  times.forEach((time,i)=>{
    const [home,away] = pairs[i]?.split('-') || [null,null]
    schedule.push({id:'G'+String(schedule.length+1).padStart(2,'0'), date,time,home,away,
      stage:Array.isArray(stage)?stage[i]:stage, startsAt:new Date(date+'T'+time+':00-07:00').toISOString()})
  })
}
day('2026-12-26',four,['CZE-NOR','SWE-FIN','CAN-SUI','USA-GER'])
day('2026-12-27',four,['LAT-CZE','SVK-SWE','SUI-NOR','GER-FIN'])
day('2026-12-28',four.slice(1,3),['SVK-USA','CAN-LAT'])
day('2026-12-29',four,['SUI-CZE','FIN-USA','NOR-CAN','SWE-GER'])
day('2026-12-30',['12:00','15:30'],['NOR-LAT','GER-SVK'])
day('2026-12-31',four,['LAT-SUI','FIN-SVK','CZE-CAN','USA-SWE'])
day('2027-01-02',['09:00'],[],'Relegation')
day('2027-01-02',four,[],'Quarterfinal')
day('2027-01-04',['14:30','18:30'],[],'Semifinal')
day('2027-01-05',['14:30','18:30'],[],['Bronze','Gold'])
export const puckDrop = Date.parse(schedule[0].startsAt)

export function check(ok,message) {
  if (!ok) throw new Error(message)
}
const count = value => Number.isSafeInteger(value) && value>=0 && value<=99
export function replaceGame(results, games, players, snapshot, revision) {
  const {gameId,status,stats,homeScore,awayScore} = snapshot
  const game=games.find(g=>g.id===gameId)
  check(game && Object.hasOwn(countries,game.home) && Object.hasOwn(countries,game.away) &&
    game.home!==game.away,'Unknown or unassigned game.')
  const previous=results[gameId]
  check(['live','final'].includes(status) && !(previous?.status==='final' && status!=='final'),'Invalid game status.')
  check(Number.isSafeInteger(revision) && revision>(previous?.revision??0),'Stale revision.')
  check(count(homeScore) && count(awayScore) && (status==='live'||homeScore!==awayScore),'Invalid score.')
  const totals=new Map([[game.home,[0,0]],[game.away,[0,0]]])
  const seen=new Set()
  check(Array.isArray(stats),'Missing player stats.')
  const clean=stats.map(({playerId,goals,assists})=>{
    const player=players.find(p=>p.id===playerId)
    check(player && totals.has(player.team) && !seen.has(playerId),'Unknown or duplicate skater.')
    const side=player.team===game.home?homeScore:awayScore
    check(count(goals)&&count(assists)&&goals+assists<=side,'Invalid player totals.')
    seen.add(playerId)
    const team=totals.get(player.team)
    team[0]+=goals
    team[1]+=assists
    return {playerId,goals,assists}
  })
  for(const [team,[g,a]] of totals){
    check(g===(team===game.home?homeScore:awayScore) && a<=2*g,'Player credits do not reconcile with the score.')
  }
  const value={gameId,status,homeScore,awayScore,stats:clean.sort((a,b)=>a.playerId.localeCompare(b.playerId))}
  if(previous && JSON.stringify({...previous,revision:undefined})===JSON.stringify(value)) return false
  results[gameId]={...value,revision}
  return true
}

export function standings(members, players, games, results, rules=defaultRules()){
  const done=new Set(), pool=new Map(players.map(p=>[p.id,p]))
  // When all pools finish, the two relegation sides leave fantasy play.
  const relegation=games.find(g=>g.stage==='Relegation')
  if(relegation?.home&&relegation.away&&games.slice(0,20).every(g=>results[g.id]?.status==='final')){
    done.add(relegation.home)
    done.add(relegation.away)
  }
  const credits=new Map(players.map(p=>[p.id,[]]))
  const appearances=new Map(players.map(p=>[p.id,{gp:0,gpIncomplete:false}]))
  let finals=0, provisional=0
  for(const [index,game] of games.entries()){
    const result=results[game.id]
    if(!result) continue
    if(result.status==='final'){
      finals++
      if(['Relegation','Bronze','Gold'].includes(game.stage)){done.add(game.home);done.add(game.away)}
      if(game.stage==='Quarterfinal')done.add(result.homeScore>result.awayScore?game.away:game.home)
    }else provisional++
    if(game.stage==='Relegation')continue
    const played=new Set(Object.values(result.appearances??{}).flat())
    for(const row of result.stats)if(row.goals||row.assists)played.add(row.playerId)
    for(const {id,team} of players){
      if(team!==game.home&&team!==game.away)continue
      const totals=appearances.get(id)
      if(played.has(id))totals.gp++
      else if(!result.appearances?.[team])totals.gpIncomplete=true
    }
    const multiplier=['Quarterfinal','Semifinal'].includes(game.stage)?rules.playoffMultiplier:
      ['Bronze','Gold'].includes(game.stage)?rules.medalMultiplier:1
    for(const {playerId,goals,assists} of result.stats){
      const bonus=pool.get(playerId).position==='D'?rules.defenceBonus:0
      // Round the value of one credit before counting goals and assists.
      const goal=Math.round((rules.goal+bonus)*multiplier*100)
      const assist=Math.round((rules.assist+bonus)*multiplier*100)
      credits.get(playerId).push({index,goals,assists,hundredths:goal*goals+assist*assists})
    }
  }
  // Corrections belong to the original schedule slot, even if received after a signing.
  function totals(id,after){
    let goals=0,assists=0,hundredths=0
    for(const row of credits.get(id)){
      if(row.index<after)continue
      goals+=row.goals
      assists+=row.assists
      hundredths+=row.hundredths
    }
    return {goals,assists,hundredths}
  }
  const form=players.map(({id})=>{
    const {goals,assists,hundredths}=totals(id,0)
    return {id,goals,assists,points:hundredths/100,...appearances.get(id)}
  })
  const ranked=members.filter(m=>m.roster.length).map(m=>{
    let teamTotal=0
    const roster=m.roster.map(({playerId,price,after=0})=>{
      check([0,20,25,27].includes(after),'Invalid signing window.')
      const p=pool.get(playerId)
      const {goals,assists,hundredths}=totals(playerId,after)
      teamTotal+=hundredths
      return {...p,goals,assists,points:hundredths/100,price,after,remaining:!done.has(p.team)}
    })
    const active=roster.filter(p=>p.remaining)
    const spent=m.spent??roster.reduce((sum,p)=>sum+p.price,0)
    return {id:m.id,name:m.name,bot:Boolean(m.bot),spent,bank:rules.budget-spent,roster,remaining:active.length,
      ...vacancies(rules,active.filter(p=>p.position==='F').length,active.filter(p=>p.position==='D').length),
      points:teamTotal/100}
  }).sort((a,b)=>b.points-a.points || a.name.localeCompare(b.name))
  ranked.forEach((m,i)=>{m.rank=i && m.points===ranked[i-1].points?ranked[i-1].rank:i+1})
  return {ranked,form,finals,provisional,complete:finals===29,done:[...done]}
}
