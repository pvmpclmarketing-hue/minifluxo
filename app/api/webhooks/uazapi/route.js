import { NextResponse } from 'next/server';
import { adminClient } from '../../supabase';
import { hashSecret } from '../../connection-secrets';
import { executeFlow, receiveStoryMessage, resolveMenuChoice } from '../../flow-engine';
import { uazCall, uazConnectionState } from '../../uazapi';
import { receiptNodeForAttachment, uazReceiptAttachment } from '../../pix-receipt-media.mjs';
import { updateLeadSnapshot } from '../../payment-dispatch.mjs';
import { firstContactCandidate, firstContactOrderKey, firstContactPhoneVariants, isFirstCustomerMessage } from '../../inbound-first-contact.mjs';

const digits=value=>String(value||'').replace(/\D/g,'');
const sameWhatsApp=(left,right)=>{const a=digits(left),b=digits(right);return Boolean(a&&b&&(a===b||(a.length>=8&&b.length>=8&&a.slice(-8)===b.slice(-8))));};
// O site pode salvar um celular brasileiro com ou sem o nono dígito, enquanto
// o WhatsApp/UazAPI costuma devolvê-lo sempre no formato que está na conta.
// Consultamos as duas formas para que um clique em botão nunca se perca por
// essa diferença de formatação.
function phoneVariants(value){
  const phone=digits(value);const variants=new Set(phone?[phone]:[]);
  if(/^55\d{10,11}$/.test(phone)){
    const localStart=4;const local=phone.slice(localStart);
    if(local.length===9&&local.startsWith('9'))variants.add(`${phone.slice(0,localStart)}${local.slice(1)}`);
    if(local.length===8)variants.add(`${phone.slice(0,localStart)}9${local}`);
  }
  return [...variants];
}
const eventName=body=>String(body.EventType||body.event||body.type||body.data?.EventType||body.data?.event||'').toLowerCase();
const replyIdKeys=new Set(['id','buttonid','buttonorlistid','selectedid','selectedbuttonid','selectedrowid','responseid']);
const explicitReplyKeys=new Set(['buttonid','buttonorlistid','selectedid','selectedbuttonid','selectedrowid','responseid']);
function nestedMenuOption(value,seen=new Set(),depth=0){if(depth>7||value===null||value===undefined||typeof value!=='object'||seen.has(value))return '';seen.add(value);for(const [key,item] of Object.entries(value)){if(typeof item==='string'&&/^menu-option-\d+$/i.test(item.trim()))return item.trim();if(replyIdKeys.has(String(key).toLowerCase())&&typeof item==='string'&&/^menu-option-\d+$/i.test(item.trim()))return item.trim();const found=nestedMenuOption(item,seen,depth+1);if(found)return found;}return '';}
function buttonReplyValue(value,seen=new Set(),depth=0){if(depth>7||value===null||value===undefined||typeof value!=='object'||seen.has(value))return '';seen.add(value);for(const [key,item] of Object.entries(value)){if(explicitReplyKeys.has(String(key).toLowerCase())&&typeof item==='string'&&item.trim())return item.trim();const found=buttonReplyValue(item,seen,depth+1);if(found)return found;}return '';}
function messageText(body){const data=body.data||body;const message=data.message||data.data?.message||{};const content=message.message||message;const interactive=content.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson;let interactiveId='';try{const params=interactive?JSON.parse(interactive):{};interactiveId=params.id||params.selectedButtonId||params.selectedRowId||'';}catch{}return nestedMenuOption(body)||buttonReplyValue(body)||data.text||data.body||message.text||content.buttonsResponseMessage?.selectedButtonId||content.buttonsResponseMessage?.selectedDisplayText||content.buttonResponseMessage?.selectedButtonId||content.buttonResponseMessage?.selectedDisplayText||content.listResponseMessage?.singleSelectReply?.selectedRowId||content.listResponseMessage?.singleSelectReply?.title||interactiveId||content.conversation||content.extendedTextMessage?.text||content.imageMessage?.caption||content.videoMessage?.caption||'';}
function isInteractiveReply(body){const data=body.data||body;const message=data.message||data.data?.message||{};const content=message.message||message;return Boolean(nestedMenuOption(body)||buttonReplyValue(body)||content.buttonsResponseMessage||content.buttonResponseMessage||content.listResponseMessage?.singleSelectReply||content.interactiveResponseMessage?.nativeFlowResponseMessage);}
function phoneFrom(body){const data=body.data||body;const message=data.message||data.data?.message||{};const chat=data.chat||data.data?.chat||{};const jid=data.phone||message.key?.remoteJidAlt||data.key?.remoteJidAlt||chat.phone||chat.remoteJidAlt||data.key?.remoteJid||message.key?.remoteJid||data.remoteJid||chat.remoteJid||chat.id||chat.jid||data.from||data.sender||'';return digits(String(jid).replace(/@.+$/,''));}
function eventToken(body){return body.token||body.instanceToken||body.data?.token||body.data?.instanceToken||'';}
function eventInstanceName(body){const data=body.data||body;return body.instanceName||body.instance?.name||data.instanceName||data.instance?.name||data.instance||body.instance||'';}
function contactName(body){const data=body.data||body;const chat=data.chat||data.data?.chat||{};const message=data.message||data.data?.message||{};const value=chat.lead_fullName||chat.lead_name||chat.name||chat.pushName||message.pushName||message.key?.pushName||data.pushName||'';return String(value).trim().slice(0,120);}
function fromMe(body){const data=body.data||body;const message=data.message||data.data?.message||{};return !!(data.key?.fromMe||message.key?.fromMe||data.fromMe||message.fromMe||data.wasSentByApi);}

export async function POST(request){
  try{
    const body=await request.json();const event=eventName(body);const token=eventToken(body);const instanceName=String(eventInstanceName(body)||'');const phone=phoneFrom(body);const name=contactName(body);const ownMessage=fromMe(body);const interactiveReply=isInteractiveReply(body);const db=adminClient();let connection=null;
    if(token){const result=await db.from('connections').select('*').eq('uazapi_token_hash',hashSecret(token)).maybeSingle();connection=result.data;}
    const verifiedInstance=Boolean(connection);
    if(!connection&&instanceName){const result=await db.from('connections').select('*').eq('instance_name',instanceName).maybeSingle();connection=result.data;}
    console.info('[uazapi webhook]',{event,hasToken:Boolean(token),instanceName:instanceName||null,connectionMatched:Boolean(connection),hasPhone:Boolean(phone),hasName:Boolean(name),ownMessage,interactiveReply,textPreview:String(messageText(body)||'').slice(0,60),rootKeys:Object.keys(body).slice(0,12),dataKeys:Object.keys(body.data||{}).slice(0,12),chatKeys:Object.keys(body.chat||{}).slice(0,16),messageKeyKeys:Object.keys(body.message?.key||{}).slice(0,16)});
    if(!connection)return NextResponse.json({received:true,ignored:true});
    if(event==='connection'){const connected=uazConnectionState(body);if(connected===null)return NextResponse.json({received:true,ignored:true,reason:'connection_state_unrecognized'});const status=connected?'connected':'disconnected';await db.from('connections').update({status}).eq('id',connection.id);return NextResponse.json({received:true,connection:status});}
    if(!['messages','messages_update'].includes(event)||(ownMessage&&!interactiveReply))return NextResponse.json({received:true,ignored:true});
    const text=messageText(body);if(!phone)return NextResponse.json({received:true,ignored:true});
    const variants=phoneVariants(phone);
    const [{data:contacts=[]},{data:waitingContacts=[]}]=await Promise.all([
      db.from('leads').select('*').eq('connection_id',connection.id).in('phone',variants).order('updated_at',{ascending:false}),
      db.from('leads').select('*').eq('connection_id',connection.id).eq('status','waiting_response').order('updated_at',{ascending:false}).limit(100),
    ]);
    const ownedContacts=(contacts||[]).filter(item=>item.owner_id===connection.owner_id);
    const data=body.data||body;
    const incoming=data.message||data.data?.message||{};
    const storyMessageId=incoming.messageid||incoming.key?.id||data.key?.id||incoming.id||data.messageid;
    if(storyMessageId&&ownedContacts.some(item=>item.order_context?.chat_messages?.some(entry=>entry.id===String(storyMessageId)&&entry.story_agent)&&!item.order_context?.flow_execution?.story_node_id))return NextResponse.json({received:true,ignored:true,reason:'duplicate_story_message'});
    const storyLead=ownedContacts.find(item=>item.status==='waiting_response'&&item.order_context?.flow_execution?.story_node_id);
    if(storyLead){
      if(!verifiedInstance||event!=='messages'||ownMessage||interactiveReply)return NextResponse.json({received:true,ignored:true});
      const result=await receiveStoryMessage({db,lead:storyLead,connection,text,messageId:storyMessageId});
      return NextResponse.json({received:true,result});
    }
    const exactWaiting=ownedContacts.find(item=>item.status==='waiting_response'&&(item.order_context?.flow_execution?.wait_node_id||item.order_context?.flow_execution?.menu_node_id));
    // A UazAPI pode devolver o mesmo celular com o DDI que não estava presente
    // no disparo. Só usamos os últimos oito dígitos como fallback quando há uma
    // execução ativa inequivocamente correspondente a esta conexão.
    const fallbackWaiting=waitingContacts.filter(item=>item.owner_id===connection.owner_id&&sameWhatsApp(item.phone,phone)&&(item.order_context?.flow_execution?.wait_node_id||item.order_context?.flow_execution?.menu_node_id));
    const existing=exactWaiting|| (fallbackWaiting.length===1?fallbackWaiting[0]:null);
    const attachment=uazReceiptAttachment(body);
    if(attachment&&ownedContacts.some(item=>attachment.id&&item.order_context?.receipt_attachment_id===attachment.id)){
      return NextResponse.json({received:true,ignored:true,reason:'duplicate_receipt_attachment'});
    }
    if(attachment&&exactWaiting){
      const execution=exactWaiting.order_context?.flow_execution||{};
      const {data:flow,error:flowError}=await db.from('flows').select('*').eq('id',execution.flow_id)
        .eq('owner_id',exactWaiting.owner_id).eq('status','active').maybeSingle();
      if(flowError)throw flowError;
      const receiptNode=receiptNodeForAttachment(flow,execution.wait_node_id);
      if(receiptNode){
        if(!verifiedInstance||event!=='messages'||ownMessage||interactiveReply){
          return NextResponse.json({received:true,ignored:true,reason:'unverified_receipt_attachment'});
        }
        const context={...(exactWaiting.order_context||{}),last_message:'',receipt_attachment_id:attachment.id};
        const lead=await updateLeadSnapshot(db,exactWaiting,{status:'in_progress',order_context:context});
        if(!lead)return NextResponse.json({received:true,ignored:true,reason:'response_already_claimed'});
        try{
          const result=await executeFlow({db,flow,lead,connection,resumeAfterId:execution.wait_node_id,receiptAttachment:attachment});
          console.info('[pix receipt] attachment handled',{lead_id:lead.id,result:result.reason||'advanced'});
          return NextResponse.json({received:true,resumed:true,result});
        }catch(error){
          // If extraction or the AI failed before changing this snapshot,
          // restore the wait. Never rewind a flow that already advanced.
          await updateLeadSnapshot(db,lead,{status:'waiting_response'});
          throw error;
        }
      }
    }
    if(existing){const context={...(existing.order_context||{}),last_message:text};const execution=context.flow_execution||{};const {data:flow}=await db.from('flows').select('*').eq('id',execution.flow_id).eq('owner_id',existing.owner_id).maybeSingle();let resumeAfterId=execution.wait_node_id;let resumeHandle=null;if(execution.menu_node_id&&flow){const menuNode=(Array.isArray(flow.nodes)?flow.nodes:[]).find(node=>node.id===execution.menu_node_id);const choice=resolveMenuChoice(menuNode,text);if(choice.sourceHandle==='other'){console.info('[uazapi webhook] menu not recognized',{lead_id:existing.id,received:text.slice(0,60)});return NextResponse.json({received:true,ignored:true,reason:'menu_choice_not_recognized'});}const keys=choice.saveTo.split('.');const flowData={...(context.flow_data||{})};let cursor=flowData;keys.forEach((key,index)=>{if(index===keys.length-1)cursor[key]=choice.selection;else {cursor[key]={...(cursor[key]||{})};cursor=cursor[key];}});context.flow_data=flowData;resumeAfterId=execution.menu_node_id;resumeHandle=choice.sourceHandle;}const values={order_context:context,status:'in_progress',updated_at:new Date().toISOString()};if(name)values.name=name;const {data:lead,error:updateError}=await db.from('leads').update(values).eq('id',existing.id).eq('owner_id',existing.owner_id).eq('connection_id',connection.id).eq('status','waiting_response').select().maybeSingle();if(updateError)throw updateError;if(!lead)return NextResponse.json({received:true,ignored:true,reason:'response_already_claimed'});if(flow?.status==='active'){const result=await executeFlow({db,flow,lead,connection,resumeAfterId,resumeHandle});console.info('[uazapi webhook] flow resumed',{lead_id:lead.id,menu:!!execution.menu_node_id,handle:resumeHandle,result});return NextResponse.json({received:true,resumed:true,menu:!!execution.menu_node_id,result});}console.warn('[uazapi webhook] flow unavailable',{lead_id:lead.id,flow_id:execution.flow_id||null});return NextResponse.json({received:true,ignored:true,reason:'flow_unavailable'});}
    if(ownedContacts.length){if(name)await db.from('leads').update({name,updated_at:new Date().toISOString()}).eq('id',ownedContacts[0].id).eq('owner_id',connection.owner_id);return NextResponse.json({received:true,ignored:true,reason:'contact_already_in_history'});}
    // All existing conversations and pending flow replies take priority.
    if(!verifiedInstance||event!=='messages'||ownMessage||interactiveReply||connection.status!=='connected'){
      return NextResponse.json({received:true,ignored:true,reason:'not_new_inbound'});
    }
    const candidate=firstContactCandidate(body);
    if(!candidate||candidate.quoted)return NextResponse.json({received:true,ignored:true,reason:'not_new_inbound'});
    const {data:configured,error:flowError}=await db.from('flows').select('*').eq('owner_id',connection.owner_id)
      .eq('status','active').contains('nodes',[{data:{kind:'start',config:{inboundConnectionId:connection.id}}}]).limit(2);
    if(flowError)throw flowError;
    if(configured?.length!==1)return NextResponse.json({received:true,ignored:true,reason:'inbound_flow_not_configured'});
    const flow=configured[0];
    const history=await uazCall(token,'/message/find',{chatid:candidate.chatid,limit:25},{retryAmbiguous:false});
    if(!isFirstCustomerMessage(history,candidate)){
      return NextResponse.json({received:true,ignored:true,reason:'not_first_customer_message'});
    }
    // Look across this account, including purchases sent on a different
    // connection or stored before a number rotation.
    const {data:known,error:knownError}=await db.from('leads').select('id').eq('owner_id',connection.owner_id)
      .in('phone',firstContactPhoneVariants(candidate.phone)).limit(1);
    if(knownError)throw knownError;
    if(known?.length)return NextResponse.json({received:true,ignored:true,reason:'known_contact'});
    const at=new Date().toISOString();
    const order_context={last_message:String(text||'').slice(0,4000),
      inbound_entry:{flow_id:flow.id,received_at:at},
      chat_messages:[{id:candidate.id,direction:'in',type:'text',text:String(text||'').slice(0,4000)||'[Mensagem recebida]',created_at:at}]};
    const {data:started,error:startError}=await db.from('leads').insert({
      owner_id:connection.owner_id,connection_id:connection.id,provider:'uazapi',source:'manual',
      phone:candidate.phone,name:name||'Cliente',status:'in_progress',
      external_order_id:firstContactOrderKey(connection.id,candidate.phone),order_context,
    }).select().single();
    if(startError?.code==='23505')return NextResponse.json({received:true,ignored:true,reason:'inbound_already_started'});
    if(startError)throw startError;
    const result=await executeFlow({db,flow,lead:started,connection});
    console.info('[inbound entry] flow started',{lead_id:started.id,flow_id:flow.id,completed:result.completed??false});
    return NextResponse.json({received:true,started:true,result});
  }catch(error){console.error('[uazapi webhook] failed',{error:error?.message||JSON.stringify(error)});return NextResponse.json({error:error.message||'Falha ao processar a mensagem.'},{status:500});}
}
