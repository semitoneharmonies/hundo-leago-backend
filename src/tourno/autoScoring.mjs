import {setTimeout as wait} from 'node:timers/promises'
import {scoreboardUrl,parseScoreboard} from './worldJuniors.mjs'
import {hockeyCanadaUrl,parseHockeyCanada} from './hockeyCanada.mjs'
import {schedule,check} from './tournament.mjs'
import {scorerId} from './unmatched.mjs'
export {scorerId}

const minute=60_000,hour=60*minute
const first=Date.parse(schedule[0].startsAt),end=Date.parse(schedule.at(-1).startsAt)+36*hour
const automatic={allowUnmatched:true}

async function readPage(url,signal,fetchPage,blocked,clock,denied=blocked){
  const origin=new URL(url).origin
  if(blocked.get(origin)>clock())return null
  const response=await fetchPage(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),redirect:'error'})
  if(!response.ok){
    const retry=response.headers.get('retry-after')
    const now=clock()
    const backoff=Number.isFinite(Number(retry))?now+Number(retry)*1000:Date.parse(retry)
    if([401,403].includes(response.status))denied.set(origin,Infinity)
    else if([429,503].includes(response.status))blocked.set(origin,Math.max(now+10*minute,backoff||0))
    await response.body?.cancel()
    throw new Error('HTTP '+response.status)
  }
  check(response.headers.get('content-type')?.includes('text/html'),'Unexpected scoring format.')
  const chunks=[]
  let size=0
  for await(const chunk of response.body){
    size+=chunk.length
    check(size<=900000,'Scoring response too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function retainsCredits(candidate,previous){
  if(!previous?.stats)return true
  const next=new Map(candidate.stats.map(s=>[s.playerId,s]))
  return previous.stats.every(s=>s.goals<=(next.get(s.playerId)?.goals??0)&&
    s.assists<=(next.get(s.playerId)?.assists??0))
}

function preferOfficial(report,primary){
  if(!report)return false
  if(!primary)return true
  if(report.status==='scheduled'||primary.status==='scheduled')return false
  if(primary.status==='final'&&report.status!=='final')return false
  if(report.homeScore<primary.homeScore||report.awayScore<primary.awayScore)return false
  const newer=report.homeScore>primary.homeScore||report.awayScore>primary.awayScore
  if(report.unmatched){
    if(!retainsCredits(report,primary))return false
    if(!newer&&(!primary.unmatched||report.unmatched.length>=primary.unmatched.length))return false
  }
  return newer||report.status==='final'||Boolean(primary.unmatched)
}

function signature(r){
  return JSON.stringify([r.home,r.away,r.status,r.homeScore,r.awayScore,r.shootoutWinner,
    r.unmatched,r.goalieGoals?.home??0,r.goalieGoals?.away??0,r.appearances?.[r.home],r.appearances?.[r.away],
    r.stats?.map(p=>[p.playerId,p.goals,p.assists]).sort(([a],[b])=>a.localeCompare(b))])
}

// One in-process worker on the existing scheduled-jobs host. Durable report
// revisions arbitrate races with admins, restarts or another server instance.
export function createAutoScoring({clock=Date.now,readFeed,latest,publish,goalLogs,fetchPage=fetch,
  log=message=>console.info(message)}){
  const stop=new AbortController(),blocked=new Map(),state=new Map()
  // A late server restart can refill the read-only goal log even after
  // scoring has closed. Leave the scoring deadline itself unchanged.
  const detailsDenied=new Map()
  let displayEnd=end
  let running=false,timer,scoreboardAfter=0
  async function run(){
    const now=clock()
    if(running||stop.signal.aborted||now<first||now>displayEnd)return
    running=true
    try{
      const {games,results,players}=readFeed()
      const pages=new Map()
      // Never call the same scoreboard more than once per pass.
      async function page(url,denied=blocked){
        if(!pages.has(url)){
          if(url.startsWith('https://www.eurolivescores.com/')){
            const delay=scoreboardAfter-clock()
            if(delay>0)await wait(delay,undefined,{signal:stop.signal})
            scoreboardAfter=clock()+12000
          }
          pages.set(url,readPage(url,stop.signal,fetchPage,blocked,clock,denied))
        }
        return pages.get(url)
      }
      async function refreshDetails(){
        // Give the normal score polls priority and share their rate limits.
        if(!goalLogs||detailsDenied.size||stop.signal.aborted||scoreboardAfter>clock()||
          blocked.get('https://www.eurolivescores.com')>clock())return
        // A denied match path must not disable polling the permitted league page.
        await goalLogs.refresh({games,results,players},url=>page(url,detailsDenied),now,log)
      }
      if(now>end){await refreshDetails();return}
      for(const [i,game] of games.entries()){
        if(stop.signal.aborted)return
        const id=game.id,start=Date.parse(game.startsAt),old=results[id]
        const early=now<start
        if(early){
          // Confirm the next round in time for the replacement auctions.
          const cutoff=i<25?20:i<27?25:27
          if(i<20||game.home||now<start-48*hour||
            !games.slice(0,cutoff).every(g=>results[g.id]?.status==='final'))continue
        }
        const c=state.get(id)??{}
        if(c.due>now)continue
        state.set(id,c)
        const meta=game.revision?latest(id):null
        if((old||!game.home&&game.revision)&&meta?.actorId!==scorerId)continue
        const final=old?.status==='final'
        if(final&&!old.unmatched&&now-meta.at>12*hour)continue
        c.due=now+(early?15*minute:final?20*minute:now-start>6*hour?15*minute:90000)
        const warn=detail=>{
          if(c.warned===detail&&c.warnAt>now)return
          c.warned=detail
          c.warnAt=now+15*minute
          log('Tourno '+id+' pending: '+detail)
        }
        try{
          let candidate
          const official=hockeyCanadaUrl(game)
          const confirmed=final&&!old.unmatched&&meta.source===official
          if(!confirmed){
            try{
              const html=await page(scoreboardUrl(game))
              if(html){
                try{candidate=parseScoreboard(html,game,players,automatic)}
                catch(error){
                  // After midnight CET a previous day can lose the late games.
                  const date=new Date(start+3600000).toISOString().slice(0,10)
                  if(date===game.date||error.message!=='Missing or ambiguous WJC fixture.')throw error
                  const late=await page(scoreboardUrl({...game,date}))
                  if(late)candidate=parseScoreboard(late,game,players,automatic)
                }
              }
            }catch(error){if(!early)warn('scoreboard '+error.message)}
          }
          if(stop.signal.aborted)return
          // Some Hockey Canada summaries supply only a score. Require the
          // entire goal log. A complete official final supersedes live credits.
          const lateLive=candidate?.status==='live'&&now-start>=90*minute
          if(confirmed||!candidate||candidate.unmatched||lateLive||candidate.status==='final'||game.home==='CAN'||game.away==='CAN'){
            if(!(c.officialDue>now)||confirmed){
              c.officialDue=now+5*minute
              try{
                const html=await page(official)
                const report=html&&parseHockeyCanada(html,game,players,automatic)
                if(preferOfficial(report,candidate)){
                  if(candidate?.appearances)report.appearances=candidate.appearances
                  candidate=report
                }
              }catch(error){if(!candidate&&!early)warn('official report '+error.message)}
            }
          }
          if(stop.signal.aborted)return
          if(!candidate||early&&candidate.status!=='scheduled'||!early&&candidate.status==='scheduled'){
            delete c.pending
            if(!early&&!final&&now-start>15*minute)warn('no complete report')
            continue
          }
          if(candidate.unmatched){
            warn('unresolved scoring credits: '+candidate.unmatched.map(x=>x.team+' '+x.name).join(', ').slice(0,150))
            // A changed spelling must never erase previously attributed points.
            if(!retainsCredits(candidate,old))continue
          }
          if(old){
            if(final&&candidate.status!=='final')continue
            if(final&&(candidate.homeScore!==old.homeScore||candidate.awayScore!==old.awayScore||
                candidate.shootoutWinner!==old.shootoutWinner)){
              warn('changed final score requires review')
              continue
            }
            if(candidate.homeScore<old.homeScore||candidate.awayScore<old.awayScore){
              warn('live score decreased')
              continue
            }
          }
          if(old?.appearances)candidate.appearances={...old.appearances,...candidate.appearances}
          const promote=final&&!confirmed&&!candidate.unmatched&&candidate.source===official
          const key=signature(candidate)
          if(old&&!promote&&signature({...old,home:game.home,away:game.away})===key){
            delete c.pending
            continue
          }
          // Require a second observation before closing a game, revising
          // confirmed totals, or assigning a knockout pairing.
          if(candidate.status!=='live'&&c.pending!==key){
            c.pending=key
            c.due=now+90000
            c.officialDue=c.due
            continue
          }
          publish(candidate,promote)
          delete c.pending
          c.warned=null
          log('Tourno '+id+' '+candidate.status+' revision '+(game.revision+1))
        }catch(error){if(!stop.signal.aborted)warn(error.message)}
      }
      await refreshDetails()
    }finally{running=false}
  }
  function start(){
    if(timer||stop.signal.aborted)return
    if(goalLogs)displayEnd=Math.max(end,clock()+30*minute)
    if(clock()>displayEnd)return
    const tick=()=>{
      if(clock()>displayEnd){close();return}
      run().catch(()=>log('Tourno scoring pass failed. Retrying.'))
    }
    timer=setInterval(tick,30000)
    timer.unref()
    tick()
  }
  function close(){
    clearInterval(timer)
    stop.abort()
  }
  return {start,run,close}
}
