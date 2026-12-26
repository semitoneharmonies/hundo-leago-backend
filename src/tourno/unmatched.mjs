import {check} from './tournament.mjs'
import {normalize} from './skaterNames.mjs'

export const scorerId='tourno:wjc27:scoring'

// A structurally complete goal can have an unfamiliar or ambiguous name.
// Keep the label for review, never generate an auction ID from provider text.
export function validLabel(name){
  return typeof name==='string'&&/^[\p{L}][\p{L}\p{M} .'’\-]{0,74}$/u.test(name)&&
    normalize(name).length>=2
}

export function deferCredit(report,team,label,assist){
  const name=label.trim()
  check(validLabel(name),'Invalid scoring name.')
  report.unmatched??=[]
  report.unmatched.push({team,name,role:assist?'assist':'goal'})
}
