import { createHmac, timingSafeEqual } from 'node:crypto';
import { executeFlow } from './flow-engine';
import { sendTemplate } from './provider';
import { messagesFor } from './chat-history';
import { paymentTemplate } from './whatsapp-templates';

export function relaySecretMatches(value) {
  const key=process.env.PAYMENT_WEBHOOK_SECRET;
  const actual=Buffer.from(value||'');
  const expected=Buffer.from(key||'');
  return expected.length>0&&actual.length===expected.length&&timingSafeEqual(actual,expected);
}

export function asaasReceiptProof(lead,charge) {
  return createHmac('sha256',process.env.PAYMENT_WEBHOOK_SECRET||'')
    .update(JSON.stringify(['asaas-flow-paid-v1',lead.id,lead.owner_id,charge.flow_id,charge.node_id,charge.reference,charge.qr_id,charge.amount_cents,charge.payment_id]))
    .digest('hex');
}

export async function resumeAsaasFlowPayment(db,lead) {
  const context=lead.order_context||{};
  const charge=context.asaas_flow_pix;
  const execution=context.flow_execution||{};
  if(!['waiting_payment','timed_out'].includes(lead.status)||!context.paid||charge?.state!=='paid'||execution.asaas_pix_node_id!==charge.node_id||execution.flow_id!==charge.flow_id)return false;
  if(!process.env.PAYMENT_WEBHOOK_SECRET||!/^[a-f0-9]{64}$/.test(charge.receipt_proof||'')||
    !timingSafeEqual(Buffer.from(charge.receipt_proof,'hex'),Buffer.from(asaasReceiptProof(lead,charge),'hex')))return false;
  const [{data:flow,error:flowError},{data:connection,error:connectionError}]=await Promise.all([
    db.from('flows').select('*').eq('id',charge.flow_id).eq('owner_id',lead.owner_id).eq('status','active').maybeSingle(),
    db.from('connections').select('*').eq('id',lead.connection_id).eq('owner_id',lead.owner_id).eq('status','connected').maybeSingle(),
  ]);
  if(flowError||connectionError)throw flowError||connectionError;
  if(!flow?.nodes?.some(node=>node.id===charge.node_id&&node.data?.kind==='asaasPix')||!connection)return false;
  const lastInbound=(Array.isArray(context.chat_messages)?context.chat_messages:[]).reduce((latest,item)=>
    item.direction==='in'?Math.max(latest,Date.parse(item.created_at)||0):latest,0);
  const needsTemplate=connection.provider==='meta'&&Date.now()-lastInbound>=24*60*60*1000;
  const checkpoint={flow_id:flow.id,payment_node_id:charge.node_id,...(needsTemplate?{reengagement_template:true}:{})};
  const {data:claimed,error}=await db.from('leads').update({
    status:'in_progress',order_context:{...context,flow_execution:checkpoint},updated_at:new Date().toISOString(),
  }).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',connection.id)
    .eq('status',lead.status).eq('updated_at',lead.updated_at).select().maybeSingle();
  if(error)throw error;
  if(!claimed)return false;
  if(!needsTemplate){
    await executeFlow({db,flow,lead:claimed,connection,resumeAfterId:charge.node_id});
    return true;
  }
  const template=paymentTemplate();
  let result;
  try { result=await sendTemplate(connection,claimed.phone,template.name,template.language); }
  catch(error){
    const {error:resetError}=await db.from('leads').update({status:'waiting_payment',order_context:context,updated_at:new Date().toISOString()})
      .eq('id',claimed.id).eq('owner_id',claimed.owner_id).eq('status','in_progress').eq('updated_at',claimed.updated_at);
    if(resetError)throw resetError;
    throw error;
  }
  const messageId=result?.messages?.[0]?.id||result?.data?.messages?.[0]?.id||null;
  const sentAt=new Date().toISOString();
  const chatMessage={id:messageId||`asaas-template-${sentAt}`,direction:'out',type:'text',text:`Template ${template.name} enviado após a confirmação do Pix Asaas.`,created_at:sentAt};
  const {error:waitingError}=await db.from('leads').update({
    status:'waiting_response',order_context:{...claimed.order_context,chat_messages:[...messagesFor(claimed),chatMessage].slice(-120),flow_execution:{...checkpoint,template_message_id:messageId}},updated_at:sentAt,
  }).eq('id',claimed.id).eq('owner_id',claimed.owner_id).eq('status','in_progress').eq('updated_at',claimed.updated_at);
  if(waitingError)throw waitingError;
  return true;
}
