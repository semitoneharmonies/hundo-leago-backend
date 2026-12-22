import {countries, schedule, replaceGame, check} from './tournament.mjs'
import {roster as samplePool,rosterId} from './rosters.mjs'
export {samplePool,rosterId}

// Unversioned rooms retain their original fictional players and replay IDs.
const names = [
  ['Evan','Milan','Nico','Lukas','Andris','Lars','Luca','Filip','Olle','Cole'],
  ['Owen','Jakub','Joni','Max','Janis','Jonas','Elias','Tomas','Axel','Finn'],
  ['Gavin','David','Mika','Ben','Karlis','Erik','Noah','Adam','Max','Drew'],
  ['Eli','Petr','Aleksi','Linus','Artis','Mats','Marc','Matej','Hugo','Reid'],
  ['Theo','Jan','Teemu','Leon','Rihards','Ole','Nino','Lukas','Albin','Jack'],
  ['Will','Adam','Aaro','Tim','Edgars','Henrik','Yann','Peter','Oscar','Sam'],
  ['Beau','Anton','Onni','Florian','Gatis','Knut','Joel','Jozef','Carl','Ryan'],
  ['Cal','Jiri','Jere','Emil','Valdis','Sander','Jonas','Simon','Erik','Matt'],
  ['Alex','Tomas','Sami','Moritz','Arvis','Isak','Dario','Marek','Ivar','Ari'],
  ['Jay','Radek','Eero','Karl','Agris','Hans','Sven','David','Elias','Dean']
]
const last = [
  'Mercer Nash Reeves Sinclair Porter Blair Dawson Reid Park Owen',
  'Vesely Hora Malik Tomek Vlcek Sima Kubik Kral Urban Rada',
  'Salmi Koski Aalto Kivi Ranta Kari Laine Harju Keto Niemi',
  'Wolf Koch Braun Stahl Berg Sturm Beck Kraft Haas Vogt',
  'Ozols Viks Egle Silins Krasts Sils Liepa Kalns Mednis Vetra',
  'Fosse Holm Berg Moen Lund Sund Dahl Strand Hansen Lien',
  'Keller Baumann Furrer Marti Senn Bieri Frei Hauser Baur Schmid',
  'Varga Kollar Kovac Novak Toth Hudak Hornak Kral Halas Liska',
  'Lind Westin Dahl Sand Nordin Nyberg Vik Strand Blom Ek',
  'Ford Miller Archer Hayes Hunter Dean Hart Webb Lane Cooper'
].map(line=>line.split(' '))
const legacyPool=names.flatMap((row,i)=>Object.keys(countries).map((team,j)=>({
  id:'sample-'+team+'-'+i,name:row[j]+' '+last[j][i],team,position:i%3===2||i===9?'D':'F'
})))
export function roomPool(poolId){
  if(poolId==null)return legacyPool
  check(poolId===rosterId,'The roster for this room is unavailable.')
  return samplePool
}
// A fictional, internally consistent bracket. Group winners are undefeated.
const order=['CAN','SWE','USA','CZE','FIN','SUI','SVK','LAT','GER','NOR']
const bracket=['GER-NOR','SWE-LAT','CZE-FIN','USA-SUI','CAN-SVK','SWE-USA','CAN-CZE','CZE-USA','SWE-CAN']
export const sampleGames=schedule.map((slot,i)=>{
  if(i<20)return slot
  const [home,away]=bracket[i-20].split('-')
  return {...slot,home,away}
})
function box(game, partial, players) {
  const n=Number(game.id.slice(1)), rows=new Map()
  const winning=order.indexOf(game.home)<order.indexOf(game.away)?game.home:game.away
  function score(team){
    const skaters=players.filter(p=>p.team===team)
    const total=(n%3)+(winning===team?1+n%4:0)
    const goals=partial?Math.ceil(total/2):total
    const credit=(index,key)=>{
      const playerId=skaters[index%skaters.length].id
      if(!rows.has(playerId))rows.set(playerId,{playerId,goals:0,assists:0})
      rows.get(playerId)[key]++
    }
    for(let i=0;i<goals;i++){
      const start=n*3+order.indexOf(team)+i*7
      credit(start,'goals')
      if((n+i)%5)credit(start+1,'assists')
      if((n+i)%5>1)credit(start+4,'assists')
    }
    return goals
  }
  return {gameId:game.id,status:partial?'live':'final',homeScore:score(game.home),
    awayScore:score(game.away),stats:[...rows.values()]}
}

export function advance(results, step, players=samplePool){
  const next=sampleGames.find(g=>results[g.id]?.status!=='final')
  check(next,'The replay is complete.')
  check(['update','day','finish'].includes(step),'Choose a replay step.')
  for(const game of sampleGames){
    if(results[game.id]?.status==='final')continue
    if(step==='day' && game.date!==next.date)break
    const partial=step==='update' && !results[game.id]
    replaceGame(results,sampleGames,players,box(game,partial,players),partial?1:2)
    if(step==='update')break
  }
}
