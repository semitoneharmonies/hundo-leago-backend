import {check,countries,replaceGame,schedule} from './tournament.mjs'
import {scorerId,validLabel} from './unmatched.mjs'
import {roster,rosterId} from './rosters.mjs'

const team=value=>typeof value==='string'&&Object.hasOwn(countries,value)
const count=value=>Number.isSafeInteger(value)&&value>=0&&value<=99
const fields=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).every(k=>keys.includes(k))
const reportFields=['gameId','expectedRevision','home','away','status','homeScore','awayScore',
  'stats','shootoutWinner','goalieGoals','source','appearances']

function checkBracket({games,results}){
  const played=new Set()
  function finalists(first,last,winner){
    return games.slice(first,last).map(g=>{
      const result=results[g.id]
      if(result?.status!=='final')return null
      return (result.homeScore>result.awayScore)===winner?g.home:g.away
    })
  }
  for(const g of games.slice(20)){
    if(!g.home)continue
    for(const country of [g.home,g.away]){
      const entry=g.date+country
      check(!played.has(entry),'A country cannot play twice on the same day. Clear the old pairing first.')
      played.add(entry)
    }
    const firstRound=g.stage==='Relegation'||g.stage==='Quarterfinal'
    if(firstRound){
      check(!games.slice(0,20).some(p=>[p.home,p.away].includes(g.home)&&[p.home,p.away].includes(g.away)),
        'This round requires one team from each preliminary group.')
    }else{
      const choices=g.stage==='Semifinal'?finalists(21,25,true):finalists(25,27,g.stage==='Gold')
      check(choices.includes(g.home)&&choices.includes(g.away),
        'The pairing does not match confirmed winners and losers. Review the bracket before publishing.')
    }
    if(!results[g.id])continue
    const cutoff=firstRound?20:g.stage==='Semifinal'?25:27
    check(games.slice(0,cutoff).every(p=>results[p.id]?.status==='final'),
      'Confirm all prior rounds before reporting a knockout game.')
  }
}

// The scoreboard includes the shootout decision. Skaters never receive a point
// for the tiebreaking marker. A goalie goal counts towards the team score only.
function validatedResult(input,game,revision){
  const {gameId,status,homeScore,awayScore,stats,shootoutWinner}=input
  check(['live','final'].includes(status)&&count(homeScore)&&count(awayScore)&&
    (status==='live'||homeScore!==awayScore),'Invalid game status or score.')
  check(Array.isArray(stats)&&stats.length<=roster.length&&stats.every(row=>
    fields(row,['playerId','goals','assists'])&&typeof row.playerId==='string'&&
    count(row.goals)&&count(row.assists)),'Expected a complete list of skater totals.')
  let home=homeScore,away=awayScore
  if(shootoutWinner!=null){
    check(status==='final'&&Math.abs(home-away)===1&&shootoutWinner===(home>away?game.home:game.away),
      'Confirm the shootout winner and the official one-goal margin.')
    if(home>away)home--
    else away--
  }
  const players=[...roster], credits=[...stats]
  if(input.goalieGoals!=null){
    check(fields(input.goalieGoals,['home','away']),'Invalid goalie goal totals.')
    for(const side of ['home','away']){
      const goals=input.goalieGoals[side]??0
      check(count(goals),'Invalid goalie goal totals.')
      if(!goals)continue
      // Temporary reconciliation entries are never added to the fantasy pool.
      const id='goalie-'+side
      check(!stats.some(p=>p.playerId===id),'Log goalie goals separately.')
      players.push({id,team:game[side]})
      credits.push({playerId:id,goals,assists:0})
    }
  }
  // Only the server importer can supply pending identities. Include them
  // in the score checks without creating draftable players or awarding FP.
  if(input.unmatched!==undefined){
    check(Array.isArray(input.unmatched)&&input.unmatched.length>0&&
      input.unmatched.length<=3*(home+away),'Invalid unresolved credit count.')
    for(const [i,row] of input.unmatched.entries()){
      check(fields(row,['team','name','role'])&&[game.home,game.away].includes(row.team)&&
        validLabel(row.name)&&['goal','assist'].includes(row.role),'Invalid unresolved credit.')
      const id='unmatched-'+i
      players.push({id,team:row.team})
      credits.push({playerId:id,goals:Number(row.role==='goal'),assists:Number(row.role==='assist')})
    }
  }
  const checked={}
  replaceGame(checked,[game],players,{gameId,homeScore:home,awayScore:away,status:shootoutWinner?'live':status,stats:credits},revision)
  const result={...checked[gameId],homeScore,awayScore,status}
  result.stats=result.stats.filter(p=>!p.playerId.startsWith('goalie-')&&!p.playerId.startsWith('unmatched-')&&(p.goals||p.assists))
  if(shootoutWinner)result.shootoutWinner=shootoutWinner
  if(input.goalieGoals)result.goalieGoals=input.goalieGoals
  if(input.unmatched)result.unmatched=input.unmatched
  return result
}

// The caller authenticates operators and wraps publication and notifications in
// a single transaction. Reading a room never fetches, advances or saves a score.
export function createFeed({db,clock=Date.now}){
  const latest=db.prepare(`SELECT game_id,revision,data,recorded_at_ms FROM tourno_reports
    WHERE (game_id,revision) IN (SELECT game_id,MAX(revision) FROM tourno_reports GROUP BY game_id)`)
  const append=db.prepare('INSERT INTO tourno_reports(game_id,revision,data,recorded_at_ms) VALUES(?,?,?,?)')
  function readFeed(){
    const games=schedule.map(game=>({...game,revision:0}))
    const feed={poolId:rosterId,players:roster,games,results:{},updatedAt:null}
    for(const row of latest.all()){
      const game=games.find(g=>g.id===row.game_id)
      const {home,away,result,poolId}=JSON.parse(row.data)
      check(game&&poolId===rosterId,'The saved tournament or roster does not match this build.')
      Object.assign(game,{home,away,revision:row.revision})
      if(result)feed.results[game.id]=result
      feed.updatedAt=Math.max(feed.updatedAt??0,row.recorded_at_ms)
    }
    return feed
  }

  function publish(input,actorId,promoteSource=false){
    check((typeof actorId==='string'&&actorId.trim()&&actorId.length<=160)||
      (Number.isSafeInteger(actorId)&&actorId>0),'An operator identity is required.')
    check(fields(input,actorId===scorerId?[...reportFields,'unmatched']:reportFields),'Invalid tournament report fields.')
    const {gameId,status,home,away,expectedRevision,source=''}=input
    check(typeof source==='string'&&source.length<=400&&!/[\p{Cc}\p{Cf}]/u.test(source),'Invalid report source.')
    const feed=readFeed()
    const game=feed.games.find(g=>g.id===gameId)
    check(game,'Expected a 2027 World Juniors game identifier G01–G29.')
    check(expectedRevision===game.revision,'A newer report exists. Reload this game before submitting.')
    const revision=game.revision+1
    const previous=feed.results[gameId]
    const samePair=home===game.home&&away===game.away
    const clear=status==='scheduled'&&home===null&&away===null
    check(clear||(team(home)&&team(away)&&home!==away),'Choose the two countries for this game.')
    check(samePair||(!previous&&game.stage!=='Preliminary'),'This game’s teams are already fixed.')
    const now=clock()
    Object.assign(game,{home,away,revision})
    let result=null
    if(status==='scheduled'){
      check(input.unmatched===undefined&&input.appearances==null&&!previous&&input.homeScore==null&&input.awayScore==null&&input.shootoutWinner==null&&
        input.goalieGoals==null&&(input.stats==null||(Array.isArray(input.stats)&&input.stats.length===0)),
        'Scheduled games cannot have results.')
      if(samePair){game.revision=expectedRevision;return feed}
    }else{
      check(now>=Date.parse(game.startsAt),'Cannot record results before the scheduled start.')
      check(previous?.status!=='final'||status==='final','A confirmed game cannot return to live status.')
      result=validatedResult(input,game,revision)
      // A scoring-only correction (including the manual desk) does not erase
      // a lineup. Never interpret a whole national roster as having played.
      if(input.appearances!=null){
        check(fields(input.appearances,[home,away]),'Unknown lineup team.')
        for(const [country,ids] of Object.entries(input.appearances)){
          check(Array.isArray(ids)&&ids.length<=25&&new Set(ids).size===ids.length&&
            ids.every(id=>roster.some(p=>p.team===country&&p.id===id)),'Invalid game lineup.')
        }
      }
      if(previous?.appearances||input.appearances){
        result.appearances={...previous?.appearances,...input.appearances}
      }
      if(previous&&!promoteSource&&JSON.stringify({...previous,revision})===JSON.stringify(result)){
        game.revision=expectedRevision
        return feed
      }
      feed.results[gameId]=result
    }
    checkBracket(feed)
    const data={poolId:rosterId,home,away,result,source:source.trim(),actorId}
    append.run(gameId,revision,JSON.stringify(data),now)
    feed.updatedAt=Math.max(feed.updatedAt??0,now)
    return feed
  }
  return {readFeed,publish}
}
