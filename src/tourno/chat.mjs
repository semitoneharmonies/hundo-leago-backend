import {randomUUID} from 'node:crypto'
import {chatText} from '../daily/dailyChat.js'

function reject(status,code,message){
  throw Object.assign(new Error(message),{status,code:'TOURNO_CHAT_'+code})
}

// The room's opaque seat ID is the only identifier used in chat. Display
// names and stripes come from the same current projection as the standings.
export function chatView(room,view){
  const members=new Map(view.members.map(m=>[m.id,m]))
  const name=id=>members.get(id)?.name||'Former manager'
  const messages=(room.chat??[]).map(({id,userId,text,createdAtMs,usernameColour,reactions=[]})=>({
    id,userId,text,createdAtMs,username:name(userId),usernameColour,
    reactions:reactions.map(({userId,reaction})=>({userId,reaction,username:name(userId)}))
  }))
  return {messages,readOnly:view.complete||view.phase==='void'}
}

// Validate on the server and save the parsed copy inside the same transaction
// as other room commands. Chat must never start or settle an auction.
export function changeChat(room,view,input,requestId,now){
  if(view.complete||view.phase==='void')reject(409,'READ_ONLY','Chat is read-only now.')
  const userId=view.me
  const messages=room.chat??[]
  const keys=Object.keys(input)
  if(keys.length===2&&Object.hasOwn(input,'text')){
    let text
    try{text=chatText(input.text)}
    catch{reject(400,'TEXT','Enter a message from 1 to 280 characters.')}
    if(typeof requestId!=='string'||requestId.length>128||!/^(?:recovery:[a-f0-9-]{36}:)?[a-zA-Z0-9-]+$/.test(requestId))
      reject(400,'REQUEST','A message identifier is required.')
    const prior=messages.findLast(m=>m.userId===userId&&m.requestId===requestId)
    if(prior){
      if(prior.text!==text)reject(409,'CONFLICT','That message identifier is already in use.')
      return false
    }
    const previous=messages.findLast(m=>m.userId===userId)
    if(previous&&now-previous.createdAtMs<1000)reject(429,'RATE_LIMIT','Wait a moment before sending another message.')
    // Keep a bounded chat history in this new optional field. The room is
    // also read by the scoring and auction workers, so it cannot grow forever.
    const usernameColour=view.members.find(m=>m.id===userId)?.dailyAppearance?.primaryColour??null
    room.chat=[...messages.slice(-199),{id:randomUUID(),userId,text,createdAtMs:now,requestId,usernameColour}]
    return true
  }
  const {messageId,reaction}=input
  if(keys.length!==3||typeof messageId!=='string'||!['like','dislike',null].includes(reaction))
    reject(400,'REACTION','Choose like or dislike, or remove a reaction.')
  const message=messages.find(m=>m.id===messageId)
  if(!message)reject(404,'MISSING','Message not found.')
  if(message.userId===userId)reject(400,'SELF','You can only react to other managers’ messages.')
  const reactions=message.reactions??[]
  if((reactions.find(r=>r.userId===userId)?.reaction??null)===reaction)return false
  message.reactions=reactions.filter(r=>r.userId!==userId)
  if(reaction)message.reactions.push({userId,reaction})
  return true
}
