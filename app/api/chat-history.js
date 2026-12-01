import { updateLeadSnapshot } from './payment-dispatch.mjs';

const MAX_MESSAGES=120;

export function messagesFor(lead){
  const saved=Array.isArray(lead?.order_context?.chat_messages)?lead.order_context.chat_messages:[];
  const legacy=lead?.order_context?.last_message;
  const delivery=lead?.order_context?.delivery||{};const ids=delivery.message_ids||{};const statuses=delivery.message_statuses||{};const audioUrls=Object.fromEntries(Object.entries(ids).map(([index,item])=>[String(item?.id||''),Array.isArray(delivery.audios)?delivery.audios[index]||null:null]).filter(([id,url])=>id&&url));
  const audio=(Array.isArray(delivery.sent_indexes)?delivery.sent_indexes:[]).map(index=>{const item=ids[index]||{};const id=String(item.id||`delivery-audio-${index}`);return {id,direction:'out',type:'audio',url:Array.isArray(delivery.audios)?delivery.audios[index]||null:null,text:`🎵 Música ${Number(index)+1} de 2 enviada${statuses[id]?.status?` · ${statuses[id].status}`:''}`,created_at:item.sent_at||lead.updated_at||lead.created_at};}).filter(item=>!saved.some(message=>message.id===item.id));
  const base=saved.length?saved:(legacy?[{id:'legacy-last-message',direction:'in',type:'text',text:String(legacy),created_at:lead.updated_at||lead.created_at}]:[]);
  return [...base,...audio].map(item=>{const normalized=item.type==='menu'?{...item,type:'text'}:item;const withAudioUrl=normalized.type==='audio'&&!normalized.url&&audioUrls[normalized.id]?{...normalized,url:audioUrls[normalized.id]}:normalized;const deliveryStatus=statuses[withAudioUrl.id]?.status;return deliveryStatus?{...withAudioUrl,delivery_status:deliveryStatus}:withAudioUrl;}).sort((a,b)=>String(a.created_at).localeCompare(String(b.created_at)));
}

export async function appendChatMessage(db,lead,message){
  const entry={id:message.id||`${Date.now()}-${Math.random().toString(36).slice(2,8)}`,direction:message.direction==='in'?'in':'out',type:message.type||'text',text:String(message.text||''),...(message.url?{url:String(message.url)}:{}),created_at:message.created_at||new Date().toISOString()};
  let snapshot=lead;
  for(let attempt=0;attempt<6;attempt++){
    const current=messagesFor(snapshot);
    if(current.some(item=>item.id===entry.id))return snapshot;
    const order_context={...(snapshot.order_context||{}),chat_messages:[...current,entry].slice(-MAX_MESSAGES),...(entry.direction==='in'?{last_message:entry.text}:{})};
    const updated=await updateLeadSnapshot(db,snapshot,{order_context});
    if(updated)return updated;
    const {data,error}=await db.from('leads').select('*').eq('id',lead.id).eq('owner_id',lead.owner_id).single();
    if(error)throw error;
    snapshot=data;
  }
  throw new Error('Não foi possível registrar a mensagem sem sobrescrever o estado do pedido.');
}
