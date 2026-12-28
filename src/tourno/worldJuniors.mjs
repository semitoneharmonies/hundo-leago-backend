import {candidates,normalize} from './skaterNames.mjs'
import {deferCredit,validLabel} from './unmatched.mjs'
import {check,countries} from './tournament.mjs'

// Use the public WJC daily scoreboard. One page covers simultaneous games.
// Its startDate is Central European civil time, UTC+1 throughout this event.
export const scoreboardUrl=game=>'https://www.eurolivescores.com/league/index/id/39?date='+game.date
// Public WJC match links in G01–G29 order. A delayed opening faceoff can
// change the posted time, but must never select another game in the round.
const matchIds=[
  558979,558969,558975,558972,558981,558965,558976,558970,558966,558984,
  558977,558971,558988,558973,558986,558967,558978,558968,558983,558974,
  558993,558994,558995,558996,558997,558998,558999,559000,559001
]
export function matchUrl(game){
  check(/^G(?:0[1-9]|1\d|2\d)$/.test(game.id),'Unknown WJC fixture.')
  const date=new Date(Date.parse(game.startsAt)+3600000).toISOString().slice(0,10)
  return 'https://www.eurolivescores.com/match/index/date/'+date+'/id/'+matchIds[Number(game.id.slice(1))-1]
}
function matchesFixture(row,game){
  const link=row.match(/href="https:\/\/www\.eurolivescores\.com\/match\/index\/date\/(\d{4}-\d\d-\d\d)\/id\/(\d+)"\s+itemprop="url"/)
  const stamp=row.match(/itemprop="startDate" content="(\d{4}-\d\d-\d\dT\d\d:\d\d)"/)?.[1]
  if(!link||!stamp||!/^G\d\d$/.test(game.id)||Number(link[2])!==matchIds[Number(game.id.slice(1))-1])return false
  const start=Date.parse(game.startsAt),scheduled=new Date(start+3600000).toISOString().slice(0,10)
  return (link[1]===scheduled||link[1]===stamp.slice(0,10))&&
    Math.abs(Date.parse(stamp+'+01:00')-start)<=2*3600000
}
const names=new Map(Object.entries(countries).map(([id,name])=>[name,id]))
names.set('Czech Republic','CZE')
names.set('USA','USA')
const text=s=>s.replace(/&nbsp;|&#160;/gi,' ').replace(/&ndash;|&#8211;/gi,'–')
  .replace(/&#(\d{1,6});/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/\s+/g,' ').trim()

export function goalieNames(line){
  // The first group is the starting goalie and backup. Never treat the
  // adjacent substitutes, team roster or unrecognized names as dressed.
  const [first,...groups]=line.split(/\s+–\s+/)
  const pair=first.match(/^([^(),]+) \(([^(),]+)\)$/)
  const goalies=new Set()
  if(pair&&groups.length&&pair.slice(1).every(name=>normalize(name).length>=2)){
    for(const name of pair.slice(1))goalies.add(normalize(name))
  }
  return goalies
}

function lineup(line,team,players){
  const goalies=goalieNames(line),skaters=new Set()
  for(const group of line.split(/\s+–\s+/).slice(1)){
    for(const label of group.split(',')){
      const hits=candidates(players,team,label.replace(/\s*\([AC]\)\.?$/i,''))
      if(hits.length===1)skaters.add(hits[0].id)
    }
  }
  return {goalies,dressed:skaters.size>=14?skaters:null}
}

function scoring(line,teams,scores,players,report,lineups,allowUnmatched){
  const rows=new Map(),appearances={}
  function add(playerId,key){
    if(!rows.has(playerId))rows.set(playerId,{playerId,goals:0,assists:0})
    rows.get(playerId)[key]++
  }
  let sides=line.split(/\s*–\s*/)
  if(sides.length===1&&scores.includes(0))sides=scores[0]?[line,'']:['',line]
  check(sides.length===2,'Incomplete WJC goal log.')
  for(const [side,team] of teams.entries()){
    const {dressed,goalies}=lineups[side]
    const entries=sides[side]?sides[side].split(/,\s*(?=\d{1,3}\. |dec\. goal )/i):[]
    check(entries.length===scores[side],'WJC score and goal count disagree.')
    if(team===report.shootoutWinner){
      check(/^dec\. goal .+/i.test(entries.pop()),'Unconfirmed shootout decision.')
    }
    for(const entry of entries){
      const m=/^(\d{1,3})\. ([\p{L}\p{M} .'’\-]{1,75}?)(?: \(([^()]{1,165})\))?$/u.exec(entry)
      check(m&&Number(m[1])>0,'Invalid WJC goal.')
      const labels=[m[2],...(m[3]?.split(/,\s*/)??[])]
      const seen=new Set()
      check(labels.length<=3,'Invalid WJC helpers.')
      labels.forEach((label,i)=>{
        check(validLabel(label.trim()),'Invalid scoring name.')
        const hits=candidates(players,team,label)
        const goalie=goalies.has(normalize(label))
        const id=!goalie&&hits.length===1?hits[0].id:null
        const key=id??normalize(label)
        check(!seen.has(key),'Invalid WJC helpers.')
        seen.add(key)
        if(id){
          add(id,i?'assists':'goals')
          dressed?.add(id)
        }else if(!goalie||hits.length){
          check(allowUnmatched,'Check WJC skater '+team+' '+label.slice(0,55))
          deferCredit(report,team,label,i>0)
        }else if(!i){
          report.goalieGoals??={home:0,away:0}
          report.goalieGoals[team===report.home?'home':'away']++
        }
      })
    }
    if(dressed)appearances[team]=[...dressed].sort()
  }
  if(Object.keys(appearances).length)report.appearances=appearances
  return [...rows.values()].sort((a,b)=>a.playerId.localeCompare(b.playerId))
}

export function parseScoreboard(html,game,players,{allowUnmatched=false}={}){
  check(/<title>Eurolivescores\.com \| World Junior Championship<\/title>/i.test(html),'Unexpected WJC page.')
  const items=html.split(/<div class="zapasyPolozka hockey\b/).slice(1)
    .filter(row=>matchesFixture(row,game))
  check(items.length===1,'Missing or ambiguous WJC fixture.')
  const row=items[0]
  const teams=text(row.match(/itemprop="name">\s*([^<]{1,135})</)?.[1]??'').split(' – ').map(t=>names.get(t))
  check(teams.length===2&&teams.every(Boolean)&&teams[0]!==teams[1],'Unknown WJC teams.')
  const [home,away]=game.home?[game.home,game.away]:teams
  check(teams.includes(home)&&teams.includes(away),'Incorrect WJC pairing.')
  const field=(key,optional=false)=>{
    const parts=row.split('data-field="'+key+'">')
    if(optional&&parts.length===1)return ''
    check(parts.length===2,'Missing or duplicate WJC field.')
    return text(parts[1].split('<',1)[0])
  }
  const report={gameId:game.id,home,away,expectedRevision:game.revision,source:scoreboardUrl(game)}
  const state=field('status')
  if(state==='before game')return game.home?null:{...report,status:'scheduled'}
  const shootout=/^after shootout \(\d+:\d+\)$/i.test(state)
  const final=shootout||/^final(?:\/OT)?$/i.test(state)
  check(final||/^(?:1st period|2nd period|3rd period|intermission|break|overtime|shootout|1st intermission|2nd intermission)$/i.test(state),'Unknown WJC status.')
  const total=field('total')
  check(/^\d{1,2}:\d{1,2}$/.test(total),'Missing WJC score.')
  const scores=total.split(':').map(Number)
  check(!final||scores[0]!==scores[1],'Tied WJC final.')
  if(shootout){
    check(Math.abs(scores[0]-scores[1])===1,'Invalid WJC shootout.')
    report.shootoutWinner=teams[scores[0]>scores[1]?0:1]
  }
  const line=field('#scorersCards')
  const lineups=teams.map((team,i)=>lineup(field('report'+(i+1),true),team,players))
  const stats=scoring(line,teams,scores,players,report,lineups,allowUnmatched)
  return {...report,status:final?'final':'live',homeScore:scores[teams.indexOf(home)],
    awayScore:scores[teams.indexOf(away)],stats}
}
