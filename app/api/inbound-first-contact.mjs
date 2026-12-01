const PN=/^([1-9]\d{9,14})@s\.whatsapp\.net$/i;
const LID=/^[1-9]\d{5,19}@lid$/i;
const ID=/^[\w:-]{1,180}$/;

// An array passed directly to PostgREST .contains() is serialized as a
// PostgreSQL array literal. The flows.nodes column is JSONB, not an array.
export function inboundFlowFilter(connectionId) {
  return JSON.stringify([{data:{kind:'start',config:{inboundConnectionId:connectionId}}}]);
}

export function firstContactCandidate(body) {
  const data=body.data||body;
  const message=data.message||data.data?.message||{};
  const chat=data.chat||data.data?.chat||{};
  if(message.isGroup===true||data.isGroup===true||chat.isGroup===true)return null;
  const chatid=String(message.chatid||message.key?.remoteJid||chat.wa_chatid||data.chatid||'');
  const id=String(message.id||message.messageid||message.key?.id||'');
  if(!ID.test(id))return null;
  const phone=chatid.match(PN)?.[1] || (LID.test(chatid)
    ? String(message.sender_pn||message.key?.remoteJidAlt||'').match(PN)?.[1]
    : null);
  if(!phone)return null;
  return {chatid,id,phone,quoted:Boolean(message.quoted||message.quotedMessage||message.message?.extendedTextMessage?.contextInfo?.stanzaId)};
}

export function firstContactPhoneVariants(phone) {
  if(!/^55\d{10,11}$/.test(phone))return [phone];
  const prefix=phone.slice(0,4), local=phone.slice(4);
  const alternate=local.length===8?prefix+'9'+local:local.startsWith('9')?prefix+local.slice(1):null;
  const intl=[phone,...(alternate?[alternate]:[])];
  return [...intl,...intl.map(value=>value.slice(2))];
}

export function firstContactOrderKey(connectionId,phone) {
  const canonical=firstContactPhoneVariants(phone).filter(v=>/^55\d{10,11}$/.test(v))
    .sort((a,b)=>b.length-a.length)[0]||phone;
  return `inbound-first:${connectionId}:${canonical}`;
}

export function isFirstCustomerMessage(history,event) {
  const entries=history?.messages;
  if(event.quoted||!Array.isArray(entries)||history.pagination?.hasMore||entries.length===0)return false;
  const original=entries.find(m=>m.id===event.id||m.messageid===event.id);
  // Require a provider-side copy of this exact inbound message. Fail closed on
  // unknown direction, responses to a prior message, or incomplete history.
  if(!original||original.chatid!==event.chatid||original.fromMe!==false||original.isGroup===true||original.quoted)return false;
  const receivedAt=Number(original.messageTimestamp);
  if(!Number.isFinite(receivedAt)||receivedAt<=0)return false;
  // UazAPI can assign the same timestamp to successive inbound messages.
  // The unique database key still lets only one of them start the flow.
  return entries.every(m=>m===original || (m.fromMe===false && Number(m.messageTimestamp)>=receivedAt));
}
