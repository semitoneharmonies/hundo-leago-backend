export const normalize=s=>s.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  .replaceAll('ø','o').replaceAll('ł','l').replaceAll('ß','ss').replace(/[^a-z]/g,'')

// IIHF 2027 team sheets use shorter given names and alternate transliterations.
// Scope every alternate full name to one country and one roster spelling.
// https://www.iihf.com/tournaments/2027/iihf-world-junior-championship-2027/teams/nor
const aliases=new Map([
  ['NOR:Alexander Moltu Kiønig',['Alexander Kionig']],
  ['NOR:Noah Sandø Gagnås',['Noah Gagnaas']],
  ['NOR:Fredrik Tunge Lunde',['Fredrik Lunde']],
  ['NOR:Birk Hjelmås',['Birk Hjelmaas']],
  ['NOR:Tor Elis Viking Hansson',['Tor Elis Hansson']],
  ['NOR:Niclas Kylevik Ekeland',['Niclas Ekeland']],
  ['NOR:Axel Eker Christoffersen',['Axel Christoffersen']],
  ['NOR:Romeo Edvardsen Sørensen',['Romeo Sorensen']],
  ['NOR:Benjamin Ask Haglund',['Benjamin Haglund']],
  ['NOR:Jonas Frostestad Gulbrandsen',['Jonas Gulbrandsen']],
  ['NOR:Tobias Aase Stensland',['Tobias Stensland']],
  ['NOR:Mathias Wetlesen Lierhagen',['Mathias Lierhagen']],
  ['SWE:Casper Juustovaara Karlsson',['Casper Juustovaara']],
  ['CZE:Jan Matouš Kucharčík',['Matous Kucharcik','Matous Jan Kucharcik']],
  ['SUI:Simon Bär',['Simon Baer']],
  ['SUI:Jan Kneubühler',['Jan Kneubuehler']],
  ['LAT:Roberts Jānis Polis',['Roberts Polis']],
  ['LAT:Leonards Aleksandrs Grundmanis',['Leonards Grundmanis']],
])

// Collect all matches, even when one is literal and another is an alias.
// Callers can only credit a skater if exactly one player matched.
function matching(pool,team,label,abbreviated){
  if(typeof label!=='string'||!/^[\p{L}\p{M}\s.'’-]+$/u.test(label))return []
  const parts=label.trim().split(/\s+/)
  const initial=abbreviated&&/^\p{L}\.$/u.test(parts[0])?normalize(parts.shift()):null
  const key=normalize(parts.join(' '))
  if(!key)return []
  return pool.filter(p=>{
    if(p.team!==team)return false
    const variants=aliases.get(team+':'+p.name)??[]
    return [p.name,...variants].some(name=>{
      if(!abbreviated)return normalize(name)===key
      if(initial&&!normalize(name).startsWith(initial))return false
      const tokens=name.split(' ')
      return tokens.some((_,i)=>normalize(tokens.slice(i).join(' '))===key)
    })
  })
}

export function candidates(pool,team,label){
  return matching(pool,team,label,true)
}

export function fullNameMatches(pool,team,label){
  return matching(pool,team,label,false)
}
