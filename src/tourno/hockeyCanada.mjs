import {fullNameMatches} from './skaterNames.mjs'
import {deferCredit,validLabel} from './unmatched.mjs'
import {check,countries,schedule} from './tournament.mjs'

const base='https://video.hockeycanada.ca/en-ca/team-canada/men/junior/2026-27/world-championship/stats/game-summary?gameid='
export function hockeyCanadaUrl(game){
  check(/^G(?:0[1-9]|1\d|2\d)$/.test(game?.id),'Unknown World Juniors game.')
  return base+(5802+Number(game.id.slice(1)))
}

const norm=name=>name.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  .replaceAll('ø','o').replaceAll('ł','l').replace(/[^a-z0-9]/g,'')
const text=html=>html.replace(/<[^>]*>/g,' ').replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)))
  .replaceAll('&nbsp;',' ').replaceAll('&amp;','&').replace(/\s+/g,' ').trim()
const teamId=html=>html.match(/href=["']team-rosters\?teamid=(\d+)["']/)?.[1]

// Only inspect named fields. Balance nested divs so an incomplete goal row cannot
// borrow a clock or an assist from the next row. No scripts or resources run.
function fields(html,classes){
  const stack=[],out=[]
  for(const m of html.matchAll(/<(\/?)(div|span|table)\b[^>]*>/gi)){
    if(!m[1]){
      const names=m[0].match(/\sclass=["']([^"']+)["']/i)?.[1].split(/\s+/)??[]
      const key=classes.find(k=>names.includes(k))
      stack.push({tag:m[2],key,start:m.index+m[0].length})
    }else{
      const open=stack.pop()
      if(!open?.key)continue
      check(open.tag===m[2],'Incomplete Hockey Canada field.')
      out.push({key:open.key,html:html.slice(open.start,m.index)})
    }
  }
  check(!stack.some(x=>x.key),'Truncated Hockey Canada field.')
  return out
}
function only(rows,key){
  const matches=rows.filter(row=>row.key===key)
  check(matches.length===1,'Missing or duplicate Hockey Canada '+key+'.')
  return matches[0].html
}

function readCredits(rows,teams,players,shootout,report,allowUnmatched){
  const goalies=new Set(),stats=new Map(),seen=new Set()
  for(const table of rows.filter(r=>r.key==='goalieStats')){
    for(const row of table.html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)){
      const cells=Array.from(row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi),m=>text(m[1]))
      if(cells[0]&&teams.get(teamId(row[1]))===cells[1])goalies.add(cells[1]+':'+norm(cells[0]))
    }
  }
  const goals={},goaliesScored={}
  let period
  for(const row of rows){
    if(row.key==='contentRowHeader'){period=text(row.html);continue}
    if(row.key!=='goalRow')continue
    // A shootout winner counts on the scoreboard only.
    if(shootout&&/^(?:shoot[ -]?out|SO)$/i.test(period))continue
    const team=teams.get(teamId(row.html))
    const parts=fields(row.html,['playDetails']).map(p=>text(p.html))
    const time=parts.at(-1)
    const name=parts[0]?.match(/^Goal:\s*(.+)$/i)?.[1]
    const assists=parts[1]?.match(/^Assists?:\s*(.*)$/i)?.[1]
    check(team&&name&&/^(?:(?:1st|2nd|3rd) period|(?:\d+(?:st|nd|rd|th) )?overtime|OT)$/i.test(period)&&
      /^\d{1,2}:[0-5]\d$/.test(time)&&(parts.length===2||(parts.length===3&&assists!==undefined)),
      'Incomplete Hockey Canada goal.')
    const stamp=period+':'+time
    check(!seen.has(stamp),'Duplicate Hockey Canada goal.')
    seen.add(stamp)
    goals[team]=(goals[team]??0)+1
    const helpers=!assists||/^(?:unassisted|none|-)$/i.test(assists)?[]:assists.split(',')
    check(helpers.length<=2,'Too many assists.')
    const credited=new Set()
    for(const [index,player] of [name,...helpers].entries()){
      const key=norm(player),matches=fullNameMatches(players,team,player.trim())
      check(validLabel(player.trim()),'Invalid Hockey Canada name.')
      const identity=matches.length===1?matches[0].id:key
      check(!credited.has(identity),'Duplicate or blank scoring credit.')
      credited.add(identity)
      if(goalies.has(team+':'+key)&&matches.length===0){
        if(!index)goaliesScored[team]=(goaliesScored[team]??0)+1
        continue
      }
      if(matches.length!==1||goalies.has(team+':'+key)){
        check(allowUnmatched,'Unresolved Hockey Canada scorer or assist.')
        deferCredit(report,team,player,index>0)
        continue
      }
      const playerId=matches[0].id
      if(!stats.has(playerId))stats.set(playerId,{playerId,goals:0,assists:0})
      stats.get(playerId)[index?'assists':'goals']++
    }
  }
  return {goals,goaliesScored,stats:[...stats.values()]}
}

// Hockey Canada lists the visiting side first. Tourno uses the first listed
// country as "home". Preserve any assignment already saved for a knockout game.
export function parseHockeyCanada(html,game,players,{allowUnmatched=false}={}){
  const source=hockeyCanadaUrl(game),n=Number(game.id.slice(1)),fixture=schedule[n-1]
  check(typeof html==='string'&&html.length<=2_000_000,'Unexpected Hockey Canada response.')
  const events=[]
  const body=html.replace(/<!--[\s\S]*?-->/g,'').replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi,(_,attrs,data)=>{
    if(/type=["']application\/ld\+json["']/i.test(attrs)){
      const event=JSON.parse(data)
      if(event?.['@type']==='BroadcastEvent')events.push(event)
    }
    return ''
  })
  const event=events[0]
  check(events.length===1&&event.name==='IIHF World Junior Championship 2027'&&
    event.startDate?.slice(0,10)===fixture.date&&event.broadcastOfEvent?.description==='Game # '+n&&
    html.includes("AbsoluteUri = '"+source+"'"),'Wrong Hockey Canada event, date or fixture.')
  const rows=fields(body,['gameRound','gameTeamName','gameScore','gameTime','gameStatusFinal',
    'gameStatusInProgress','contentRowHeader','goalRow','goalieStats'])
  check(text(only(rows,'gameRound'))==='Game # '+n+' '+fixture.stage,'Wrong Hockey Canada round.')
  const columns=rows.filter(r=>r.key==='gameTeamName')
  check(columns.length===2,'Incomplete Hockey Canada teams.')
  const labels=columns.map(r=>text(only(fields(r.html,['normal']),'normal')))
  const codes=labels.map(label=>Object.keys(countries).find(key=>label===countries[key]+' ('+key+')'))
  const scores=rows.filter(r=>r.key==='gameScore').map(r=>text(r.html))
  const final=rows.some(r=>r.key==='gameStatusFinal'),live=rows.some(r=>r.key==='gameStatusInProgress')
  const waiting=!final&&!live&&!scores.length&&rows.some(r=>r.key==='gameTime')&&!rows.some(r=>r.key==='goalRow')
  if(waiting&&n>20&&codes.includes(undefined))return null
  const home=fixture.home??game.home??codes[0],away=fixture.away??game.away??codes[1]
  const ids=columns.map(r=>teamId(r.html))
  check(home&&away&&home!==away&&codes.includes(home)&&codes.includes(away)&&
    ids.every(Boolean)&&ids[0]!==ids[1],'Unexpected Hockey Canada teams.')
  const report={gameId:game.id,expectedRevision:game.revision??0,home,away,source}
  if(waiting)return n>20&&!game.home?{...report,status:'scheduled'}:null
  check(final!==live&&scores.length===2&&scores.every(s=>/^\d{1,2}$/.test(s)),
    'Incomplete Hockey Canada scoreboard.')
  const official=body.match(/href=["'](https:\/\/lscluster\.hockeytech\.com\/game_reports\/official-game-report\.php\?[^"']+)["']/)?.[1]
  const params=official&&new URL(official.replaceAll('&amp;','&')).searchParams
  check(params?.get('game_id')===String(5802+n)&&params.get('client_code')==='hockeycanada','Wrong official report ID.')
  const homeScore=Number(scores[codes.indexOf(home)]),awayScore=Number(scores[codes.indexOf(away)])
  const label=final?text(only(rows,'gameStatusFinal')):''
  check(!final||(/^Final(?: \((?:SO|OT)\))?$/i.test(label)&&homeScore!==awayScore),'Unconfirmed final result.')
  const shootout=/\(SO\)/i.test(label)
  if(shootout){
    check(Math.abs(homeScore-awayScore)===1,'Invalid shootout margin.')
    report.shootoutWinner=homeScore>awayScore?home:away
  }
  const teams=new Map(ids.map((id,i)=>[id,codes[i]]))
  const {stats,goals,goaliesScored}=readCredits(rows,teams,players,shootout,report,allowUnmatched)
  for(const [team,score] of [[home,homeScore],[away,awayScore]]){
    check((goals[team]??0)===score-Number(report.shootoutWinner===team),'Goal log does not match the scoreboard.')
  }
  if(goaliesScored[home]||goaliesScored[away])report.goalieGoals={home:goaliesScored[home]??0,away:goaliesScored[away]??0}
  return {...report,status:final?'final':'live',homeScore,awayScore,stats}
}
