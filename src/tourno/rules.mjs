// The browser shows the same roster tiers as the server. Registration is
// provisional. The opening auction fixes one rules snapshot for all rounds.
export const defaultTitle='World Juniors 2027'
const salaryCap=100
export const bidEditLimit=10
export const rounds=[
  {after:20,name:'Quarterfinals',until:25},
  {after:25,name:'Semifinals',until:27}
]
// World Juniors 2027 uses Vancouver civil time (UTC−7). Store the absolute
// instants so signup, timers and the bracket agree in every time zone.
const auctionMinutes=14*60
function auctionDay(date){
  const opensAt=Date.parse(date+'T10:00:00-07:00')
  return {opensAt,endsAt:opensAt+auctionMinutes*60_000}
}
const secondDay=auctionDay('2026-12-23')
const opening={
  opensAt:Date.parse('2026-12-22T20:00:00-07:00'),
  pauseAt:Date.parse('2026-12-23T00:00:00-07:00'),
  resumesAt:secondDay.opensAt,
  endsAt:secondDay.endsAt
}
export const auctionSchedule={
  0:opening,
  20:auctionDay('2027-01-01'),
  25:auctionDay('2027-01-03')
}
export function auctionPaused(slot,now){
  return slot?.pauseAt<=now && now<slot.resumesAt
}
// Only the part of the overnight break between now and this deadline is idle.
export function biddingTimeLeft(slot,until,now){
  const idle=slot?.pauseAt==null?0:Math.max(0,Math.min(until,slot.resumesAt)-Math.max(now,slot.pauseAt))
  return Math.max(0,until-now-idle)
}
const openingMinutes=biddingTimeLeft(opening,opening.endsAt,opening.opensAt)/60_000
const tournoClock={openingMinutes,lotSeconds:3*3600,bankMinutes:auctionMinutes,bankLotSeconds:3*3600}
export function usesAuctionCalendar(room){
  // Previously started rooms retain their original rules snapshot.
  return !room.practice && [openingMinutes,auctionMinutes].includes(room.rules?.openingMinutes)
}
export const rosterTiers=[
  {min:2,max:2,forwards:18,defence:10,flex:2},
  {min:3,max:3,forwards:12,defence:6,flex:2},
  {min:4,max:5,forwards:9,defence:5,flex:2},
  {min:6,max:7,forwards:6,defence:3,flex:2},
  {min:8,max:10,forwards:4,defence:2,flex:2},
  {min:11,max:Infinity,forwards:3,defence:2,flex:2}
]
// Fixed defaults are still needed to read historical games without snapshots
// and to accept older creation requests. They don't set shared room capacity.
const roster={forwards:6,defence:3,flex:2}
export const clocks={
  tourno:tournoClock,
  rapid:{openingMinutes:10,lotSeconds:60,bankMinutes:3,bankLotSeconds:30},
  classic:{openingMinutes:30,lotSeconds:120,bankMinutes:5,bankLotSeconds:45}
}
// Minimum, maximum, increment, display label
const fixed=(value,label)=>[value,value,1,label]
export const fields={
  managers:[2,10,1,'Managers'],budget:fixed(salaryCap,'Salary cap'),minBid:[1,5,1,'Minimum bid'],
  forwards:fixed(roster.forwards,'Forwards'),defence:fixed(roster.defence,'Defence'),flex:fixed(roster.flex,'Flex'),
  openingMinutes:fixed(tournoClock.openingMinutes,'Opening minutes'),lotSeconds:fixed(tournoClock.lotSeconds,'Opening player seconds'),
  bankMinutes:fixed(tournoClock.bankMinutes,'Replacement minutes'),bankLotSeconds:fixed(tournoClock.bankLotSeconds,'Replacement player seconds'),
  goal:[0,5,.25,'Goal'],assist:[0,5,.25,'Assist'],defenceBonus:[0,2,.25,'Defence bonus'],
  playoffMultiplier:[1,3,.25,'Quarterfinals and semifinals'],medalMultiplier:[1,3,.25,'Medal games']
}
export function defaultRules(format='tourno',mode){
  if(typeof format!=='string'||!Object.hasOwn(clocks,format))throw new Error('Unsupported tournament format.')
  return {managers:mode==='practice'?3:6,budget:salaryCap,minBid:1,...roster,
    ...tournoClock,openingMinutes:mode==='practice'?auctionMinutes:openingMinutes,bankRounds:rounds.map(r=>r.after),
    goal:1.25,assist:1,defenceBonus:0,playoffMultiplier:1,medalMultiplier:1}
}
export function rulesFor(room){
  // Retain a medal window only if bidding already opened in a saved room.
  // Project earlier snapshots without changing the stored rules on a read.
  const savedMedals=room.windows?.some(window=>window.after===27)
  if(room.rules){
    if(!savedMedals&&room.rules.bankRounds?.includes(27)){
      return {...room.rules,bankRounds:room.rules.bankRounds.filter(after=>after!==27)}
    }
    return room.rules
  }
  const rules=defaultRules(room.format,room.practice?'practice':'local')
  if(savedMedals)rules.bankRounds.push(27)
  // Only historical rooms without a rules snapshot rely on these old presets.
  if(room.format==='rapid'||room.format==='classic'){
    delete rules.flex
    Object.assign(rules,{forwards:8,defence:4},clocks[room.format])
  }
  return rules
}
export function rosterSize(rules){
  return rules.forwards+rules.defence+(rules.flex??0)
}
// Active players and open offers take their natural slots first. Either
// position can use the remaining flex slots, including after an elimination.
export function vacancies(rules,F,D){
  const excess=Math.max(0,F-rules.forwards)+Math.max(0,D-rules.defence)
  return {openF:Math.max(0,rules.forwards-F),openD:Math.max(0,rules.defence-D),
    openFlex:Math.max(0,(rules.flex??0)-excess)}
}
export function poolCounts(players){
  return {F:players.filter(p=>p.position==='F').length,D:players.filter(p=>p.position==='D').length}
}
export function capacity(pool,rules=rosterTiers.at(-1)){
  return Math.min(Math.floor(pool.F/rules.forwards),Math.floor(pool.D/rules.defence),
    Math.floor((pool.F+pool.D)/rosterSize(rules)))
}
export function waitingRules(saved,pool,joined){
  const rules=defaultRules()
  for(const key of ['minBid','goal','assist','defenceBonus','playoffMultiplier','medalMultiplier']){
    if(saved?.[key]!=null)rules[key]=saved[key]
  }
  // Registration must be able to cross a tier boundary even when the larger
  // provisional roster would leave no room for another manager.
  rules.managers=capacity(pool)
  const count=Math.max(2,joined)
  // Smaller historical/provider pools and older minimum bids can require
  // stepping down a tier to keep every roster affordable and fillable.
  const tier=rosterTiers.find(t=>count<=t.max && count<=capacity(pool,t) &&
    rosterSize(t)*rules.minBid<=rules.budget)??rosterTiers.at(-1)
  return {...rules,forwards:tier.forwards,defence:tier.defence,flex:tier.flex}
}
export function roomTitle(value=''){
  if(typeof value!=='string'||value.trim().length>40||/[\p{Cc}\p{Cf}]/u.test(value)){
    throw new Error('Choose a tournament name up to 40 characters.')
  }
  return value.trim()||defaultTitle
}
export function validateRules(input={},format,mode,pool){
  if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).some(k=>k!=='bankRounds'&&!Object.hasOwn(fields,k))){
    throw new Error('Unknown tournament setting.')
  }
  const defaults=defaultRules(format,mode)
  const rules={...defaults,...input}
  const selected=rules.bankRounds
  if(!Array.isArray(selected)||selected.length!==defaults.bankRounds.length||
    !defaults.bankRounds.every(after=>selected.includes(after))){
    throw new Error('All replacement rounds are required in every Tourno room.')
  }
  rules.bankRounds=defaults.bankRounds
  for(const [key,[min,max,step,label]] of Object.entries(fields)){
    const n=rules[key]
    // Preserve continuous practice clocks and accept the old shared-room request.
    if(key==='openingMinutes' && n===auctionMinutes)continue
    // The old 2–10 range describes the simulator's human and nine rivals.
    // A shared client can send its old seat preference but cannot set a cap.
    if(key==='managers'&&mode!=='practice'){
      if(!Number.isSafeInteger(n)||n<2)throw new Error('Managers must be a whole number of at least two.')
      continue
    }
    if(!Number.isFinite(n)||n<min||n>max||!Number.isInteger(n/step)){
      if(key==='budget')throw new Error('The salary cap must be $'+salaryCap+' in every Tourno room.')
      if(min===max)throw new Error(label+' must be '+min+' in every Tourno room.')
      throw new Error(label+' must be '+min+'–'+max+(step===1?' in whole numbers.':' in steps of 0.25.'))
    }
  }
  const max=capacity(pool,mode==='practice'?rules:undefined)
  if(max<2)throw new Error('This player pool is too small for two managers.')
  if(Object.hasOwn(input,'managers')&&rules.managers>max)throw new Error('This player pool fits up to '+max+' managers.')
  if(!rules.goal&&!rules.assist)throw new Error('Give goals or assists a positive value.')
  if(mode!=='practice')return waitingRules(rules,pool,1)
  rules.managers=Math.min(max,rules.managers)
  return rules
}
