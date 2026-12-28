import {goalieNames,matchUrl} from './worldJuniors.mjs'
import {check,countries} from './tournament.mjs'
import {validLabel} from './unmatched.mjs'
import {normalize} from './skaterNames.mjs'

const text=s=>s.replace(/<\/?span>/g,'').replace(/&nbsp;/gi,' ')
  .replace(/&#(\d{1,6});/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/\s+/g,' ').trim()

// Verified goalie helpers are shown but do not receive fantasy credits.
export function goalieAssist(html,team,label){
  const title=html.match(/<title>([A-Z]{3}) [():0-9]+ ([A-Z]{3}) \|/)
  const side=title?.slice(1).indexOf(team)
  if(side!==0&&side!==1)return false
  const field='data-field="report'+(side+1)+'">'
  const parts=html.split(field)
  return parts.length===2&&goalieNames(text(parts[1].split('<',1)[0])).has(normalize(label))
}

// Only the static match log has every play in order. The live blog above
// duplicates some goals in reverse and may include just the last 20 plays.
export function parseMatchGoals(html,game){
  check(typeof html==='string'&&html.length<=900000,'Invalid WJC match page.')
  const urls=[...html.matchAll(/<meta property="og:url" content="([^"]+)"/g)]
  const title=html.match(/<title>([A-Z]{3}) (\d{1,2}:\d{1,2}|\(\d{1,2}:\d{1,2}\)) ([A-Z]{3}) \| [^<]{1,120}\(World Junior Championship\)/)
  check(urls.length===1&&urls[0][1]===matchUrl(game)&&title,'Wrong WJC match page.')
  const teams=[title[1],title[3]],score=[0,0],goals=[]
  check(teams[0]!==teams[1]&&teams.every(t=>Object.hasOwn(countries,t)&&[game.home,game.away].includes(t)),
    'Wrong WJC teams.')
  const tables=html.split('<table class="match-log nols">')
  const [log,end]=tables[1]?.split('</table>',2)??[]
  check(tables.length===2&&end!==undefined&&!log.includes('<table')&&log.includes('class="period"'),'Incomplete WJC match table.')
  let period=0,previous=-1,shootout=false,decided=false
  for(const row of log.split('<tr ').slice(1)){
    if(row.startsWith('class="period"')){
      const label=row.match(/<td colspan="5">([^<]+)<\/td>\s*<\/tr>/)?.[1]
      check(label,'Incomplete WJC period.')
      shootout=/^shootout$/i.test(label)
      if(/^(1st|2nd|3rd) period$/i.test(label))period=Number(label[0])
      else if(/^(?:\d+(?:st|nd|rd|th) )?overtime$/i.test(label))period=3+(parseInt(label,10)||1)
      else period=0
      continue
    }
    if(!row.startsWith('class="goal'))continue
    const side=Number(row.match(/^class="goal team([12])">/)?.[1])-1
    const cells=[...row.matchAll(/<td class="(\w+)"[^>]*>([\s\S]*?)<\/td>/g)]
    check(!decided&&row.includes('</tr>')&&cells.map(m=>m[1]).join()==='icon,time,team,value,player','Invalid WJC goal row.')
    const [,clock,team,value,credit]=cells.map(m=>text(m[2]))
    check(teams[side]===team,'Invalid WJC scoring team.')
    score[side]++
    check(value===score.join(':'),'Invalid WJC running score.')
    if(shootout){
      check(!clock&&credit.endsWith(' (dec. goal)')&&score[side]===score[1-side]+1,'Invalid shootout decision.')
      decided=true
      continue
    }
    const time=clock.match(/^(\d{1,3}):([0-5]\d)$/)
    check(time&&period,'Missing WJC goal time.')
    // The clock is elapsed since the opening faceoff, including in overtime.
    const elapsed=Number(time[1])*60+Number(time[2]),seconds=elapsed-1200*(period-1)
    check(seconds>=0&&seconds<=1200&&elapsed>previous,'Invalid WJC goal time.')
    previous=elapsed
    const names=credit.match(/^([^()]+?)(?: \(([^()]+)\))?$/)
    check(names,'Invalid WJC credits.')
    const scorer=names[1],assists=names[2]?.split(/,\s*/)??[],all=[scorer,...assists]
    check(assists.length<=2&&all.every(validLabel)&&new Set(all.map(normalize)).size===all.length,'Invalid WJC credits.')
    goals.push({team,period,seconds,scorer,assists})
  }
  check(score.join(':')===title[2].replace(/[()]/g,''),'Incomplete WJC goal sequence.')
  return goals
}
