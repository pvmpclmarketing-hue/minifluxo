import https from 'https';
import { recognizePixReceipt } from './pix-receipt.mjs';
import { containsReceiptPixKey, readPixReceiptAttachment } from './pix-receipt-media.mjs';
import { createHash, randomUUID } from 'crypto';
import { decryptSecret, hashSecret } from './connection-secrets';
import { sendAudio, sendCopyButton, sendMedia, sendMenu, sendPixCopyButton, sendText, sendVoiceNote } from './provider';
import { dispatchRemotionRender } from '../../lib/remotion/dispatch';
import { createSyncedCaptionBlocks } from '../../lib/lyric-video/sync-lyrics';
import { appendChatMessage, messagesFor } from './chat-history';
import { evaluateStory, storyField, STORY_INVITE } from './story-agent.mjs';
import { flowField, generateLyric, lyricInputs, lyricRevisionInputs, reviseLyric, saveWaitReply, withGeneratedLyric, withRevisedLyric } from './lyric-agent.mjs';
import { assertAudioDeliveryMode, usesViewOnce } from './audio-delivery.mjs';
import { claimPaidMessage, isPaidSiteMusic, uniqueOriginalKieNode, updateLeadSnapshot } from './payment-dispatch.mjs';
import { resolveSiteFlowConfig } from './site-connection';
import { uazCall, tokenForConnection } from './uazapi';
import { asaasPixReference, createSiteAsaasPix, hasVerifiedAsaasPayment, parsePixCents } from './asaas-flow-pix.mjs';
import { buildRevisedMusicPayload, pollRevisedKieTask, readyRevisedTracks, requestRevisedKieTask, revisedLyrics, revisionRequestMatches } from './revised-music.mjs';

const valueAt=(data,path)=>path.split('.').reduce((value,key)=>value?.[key],data);
const asText=value=>value==null?'':typeof value==='string'?value:JSON.stringify(value);
const render=(text,variables)=>String(text||'').replace(/\{([^}]+)\}/g,(_,path)=>asText(valueAt(variables,path.trim())));
const PURCHASE_NOTIFICATION_PHONE='5522998951446';
const nextNode=(nodes,edges,nodeId,sourceHandle=null)=>{const matches=edges.filter(edge=>edge.source===nodeId);const selected=sourceHandle?matches.find(edge=>edge.sourceHandle===sourceHandle):matches.find(edge=>!edge.sourceHandle)||matches[0];return nodes.find(node=>node.id===selected?.target)||null;};
const modelName=value=>({ 'Suno V5':'V5','Suno V4.5':'V4_5' }[value]||value||'V5');
const delayMilliseconds=config=>{const amount=Math.max(1,Number(config.duration)||1);const multiplier={segundos:1000,minutos:60000,horas:3600000,dias:86400000}[config.unit]||60000;return amount*multiplier;};
const KIE_RETRY_DELAYS_MS=[2*60*1000,5*60*1000];
const KIE_TERMINAL_STATUSES=new Set(['SENSITIVE_WORD_ERROR']);
const kieFailureMessage=(task,fallback='A Kie.ai não conseguiu gerar o áudio desta música.')=>String(task?.errorMessage||task?.message||fallback).trim().slice(0,500);
const kieRetryAt=attempts=>new Date(Date.now()+(KIE_RETRY_DELAYS_MS[Math.min(attempts,KIE_RETRY_DELAYS_MS.length-1)])).toISOString();
function assertExecutionScope(flow,lead,connection){
  if(!flow?.owner_id||!lead?.owner_id||!connection?.owner_id||!lead?.connection_id||flow.owner_id!==lead.owner_id||connection.owner_id!==lead.owner_id||connection.id!==lead.connection_id)throw new Error('Execução bloqueada: fluxo, conversa e WhatsApp não pertencem à mesma conta.');
}
function audioUrls(value,found=new Set()){
  if(!value)return [...found];if(Array.isArray(value)){value.forEach(item=>audioUrls(item,found));return [...found];}
  if(typeof value==='object'){Object.entries(value).forEach(([key,item])=>{const normalizedKey=key.replace(/[^a-z0-9]/gi,'').toLowerCase();if(normalizedKey==='audiourl'&&typeof item==='string'&&/^https?:\/\//.test(item))found.add(item);else if(item&&typeof item==='object')audioUrls(item,found);});return [...found];}
  return [...found];
}
async function saveDeliveryProgress(db,lead,connection,audios,progress,status='delivering',revised=false){
  const context=lead.order_context||{};
  const original=revised?context.revised_music?.delivery:context.delivery;
  const delivery={...original,audios,sent_indexes:progress.sent_indexes||[],intro_sent:!!progress.intro_sent,message_ids:progress.message_ids||original?.message_ids||{}};
  const orderContext=revised?{...context,revised_music:{...context.revised_music,delivery}}:{...context,delivery};
  const {data,error}=await db.from('leads').update({status,order_context:orderContext,updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',connection.id).select().single();if(error)throw error;return data;
}
async function completeLead(db,lead,connection,extra={}){
  const orderContext={...(lead.order_context||{}),flow_execution:null};
  const {data,error}=await db.from('leads').update({status:'completed',order_context:orderContext,updated_at:new Date().toISOString(),...extra}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',connection.id).select().single();
  if(error)throw error;
  return data;
}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function sendAudioConfirmed(connection,phone,audio,index,total,viewOnce){
  let lastError;for(let attempt=1;attempt<=3;attempt+=1){try{console.info('[music delivery] sending track',{track:index+1,attempt});const result=await sendAudio(connection,phone,audio,`Música ${index+1} de ${total}`,{viewOnce});console.info('[music delivery] track accepted',{track:index+1,attempt});return result;}catch(error){lastError=error;console.error('[music delivery] track failed',{track:index+1,attempt,error:error?.message||String(error)});if(attempt<3)await wait(attempt*1500);}}throw lastError;
}
async function deliverAudioTracks(db,lead,connection,audios,intro,viewOnce,revised=false){
  assertAudioDeliveryMode(connection,viewOnce);
  const saved=(revised?lead.order_context?.revised_music?.delivery:lead.order_context?.delivery)||{};let currentLead=lead;let sentIndexes=Array.isArray(saved.sent_indexes)?saved.sent_indexes:[];let introSent=!!saved.intro_sent;let messageIds={...(saved.message_ids||{})};
  if(intro&&!introSent){await sendText(connection,currentLead.phone,intro);introSent=true;currentLead=await saveDeliveryProgress(db,currentLead,connection,audios,{sent_indexes:sentIndexes,intro_sent:introSent,message_ids:messageIds},'delivering',revised);}
  const total=Math.min(2,audios.length);for(let index=0;index<total;index+=1){if(sentIndexes.includes(index))continue;const result=await sendAudioConfirmed(connection,currentLead.phone,audios[index],index,total,viewOnce);const messageId=String(result?.messages?.[0]?.id||result?.data?.messages?.[0]?.id||`audio-${index}-${Date.now()}`);messageIds[index]={id:messageId,status:'sent',sent_at:new Date().toISOString()};currentLead=await appendChatMessage(db,currentLead,{id:messageId,direction:'out',type:'audio',url:audios[index],text:`🎵 Música${revised?' ajustada':''} ${index+1} de ${total} enviada${viewOnce?' em visualização única':''}`});sentIndexes=[...sentIndexes,index];currentLead=await saveDeliveryProgress(db,currentLead,connection,audios,{sent_indexes:sentIndexes,intro_sent:introSent,message_ids:messageIds},'delivering',revised);if(index<total-1)await wait(Number(process.env.AUDIO_SEND_INTERVAL_MS||2000));}
  return currentLead;
}

function variablesFor(lead,extra={}){
  // A letra de uma música comprada é imutável e pertence ao pedido. Não use
  // `music_request` como fallback aqui: ele pode conter apenas um briefing ou
  // dados de uma conversa antiga. Sem lyricText, a geração deve parar e ser
  // diagnosticada, nunca aproveitar uma letra diferente.
  const context=lead.order_context||{};return {name:lead.name,phone:lead.phone,story:context.story||'',lyric_text:context.lyricText||'',music_request:lead.music_request||'',last_message:context.last_message||'',quiz:context.quiz||{},flow_data:context.flow_data||{},paid:!!context.paid,lead:{id:lead.id,...lead},kie:{audios:extra.audios||[]},...extra};
}
function conditionMatches(config,variables){const received=valueAt(variables,config.field||'');const expected=render(config.value||'',variables);if(config.operator==='existe')return received!==undefined&&received!==null&&received!=='';if(config.operator==='contem')return asText(received).toLowerCase().includes(expected.toLowerCase());if(config.operator==='maior que')return Number(received)>Number(expected);return String(received).toLowerCase()===String(expected).toLowerCase();}
const comparable=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase();
export function resolveMenuChoice(node,text){const config=node?.data?.config||{};const choices=Array.isArray(config.choices)?config.choices.filter(item=>String(item?.label||'').trim()).slice(0,10):[];const received=comparable(text);const internalMatch=received.match(/^menu-option-(\d+)$/);const number=Number(received);let index=internalMatch?Number(internalMatch[1]):Number.isInteger(number)&&number>=1&&number<=choices.length?number-1:choices.findIndex(item=>comparable(item.label)===received);if(!Number.isInteger(index)||index<0||index>=choices.length)index=-1;const option=index>=0?choices[index]:null;return {sourceHandle:option?`option-${index}`:'other',saveTo:/^[a-zA-Z0-9_.]+$/.test(config.saveTo||'menu.escolha')?config.saveTo||'menu.escolha':'menu.escolha',selection:{index:index>=0?index+1:null,label:option?.label||null,resposta:String(text||'')}};}
export async function credentialsFor(db,flowId,ownerId){let owner=ownerId;if(!owner){const {data}=await db.from('flows').select('owner_id').eq('id',flowId).maybeSingle();owner=data?.owner_id;}const [{data:flowKeys},{data:accountKeys}]=await Promise.all([db.from('flow_credentials').select('kie_key_cipher,gpt_key_cipher').eq('flow_id',flowId).maybeSingle(),owner?db.from('account_credentials').select('gpt_key_cipher,kie_key_cipher,efi_client_id_cipher,efi_client_secret_cipher,efi_certificate_p12_cipher,efi_certificate_password_cipher,efi_pix_key_cipher,efi_environment').eq('owner_id',owner).maybeSingle():Promise.resolve({data:null})]);const keys={kie_key_cipher:accountKeys?.kie_key_cipher||flowKeys?.kie_key_cipher,gpt_key_cipher:accountKeys?.gpt_key_cipher||flowKeys?.gpt_key_cipher};return {kie:keys.kie_key_cipher?decryptSecret(keys.kie_key_cipher):null,gpt:keys.gpt_key_cipher?decryptSecret(keys.gpt_key_cipher):null,efi:accountKeys?.efi_client_id_cipher&&accountKeys?.efi_client_secret_cipher&&accountKeys?.efi_certificate_p12_cipher&&accountKeys?.efi_pix_key_cipher?{clientId:decryptSecret(accountKeys.efi_client_id_cipher),clientSecret:decryptSecret(accountKeys.efi_client_secret_cipher),certificateP12:decryptSecret(accountKeys.efi_certificate_p12_cipher),certificatePassword:accountKeys.efi_certificate_password_cipher?decryptSecret(accountKeys.efi_certificate_password_cipher):undefined,pixKey:decryptSecret(accountKeys.efi_pix_key_cipher),environment:accountKeys.efi_environment==='homologation'?'homologation':'production'}:null};}
function setAt(object,path,value){const keys=String(path||'ai.response').split('.');const result={...(object||{})};let cursor=result;keys.forEach((key,index)=>{if(index===keys.length-1)cursor[key]=value;else {cursor[key]={...(cursor[key]||{})};cursor=cursor[key];}});return result;}
export function efiRequest({hostname,path,method='POST',headers={},body='',pfx,passphrase}){return new Promise((resolve,reject)=>{const request=https.request({hostname,path,method,servername:hostname,family:4,minVersion:'TLSv1.2',headers:{...headers,'Content-Length':Buffer.byteLength(body)},pfx,passphrase,rejectUnauthorized:true,timeout:45000},response=>{let raw='';response.setEncoding('utf8');response.on('data',chunk=>{raw+=chunk;});response.on('end',()=>{let data={};try{data=JSON.parse(raw);}catch{}resolve({status:response.statusCode||500,data,raw});});});request.on('timeout',()=>request.destroy(new Error('A Efi demorou demais para responder.')));request.on('error',reject);if(body)request.write(body);request.end();});}
async function efiRequestWithRetry(options,label){
  let lastError;
  for(let attempt=1;attempt<=5;attempt+=1){
    try{
      const response=await efiRequest(options);
      if(response.status<500&&response.status!==429)return response;
      lastError=new Error(label+': '+(response.data?.mensagem||response.data?.message||response.raw||response.status));
    }catch(error){lastError=error;}
    if(attempt<5)await wait(Math.min(8000,500*2**(attempt-1)));
  }
  throw lastError||new Error(label+': falha após 5 tentativas.');
}
function pixAmount(value){const raw=String(value??'').trim();const normalized=raw.includes(',')?raw.replace(/\./g,'').replace(',','.'):raw;const amount=Number(normalized);if(!Number.isFinite(amount)||amount<=0)throw new Error('Defina um valor Pix maior que zero no card.');return amount.toFixed(2);}
async function runPixCopyPaste(db,flow,lead,connection,node,variables){
  const config=node.data?.config||{};const saveTo=/^[a-zA-Z0-9_.]+$/.test(config.saveTo||'pix')?config.saveTo||'pix':'pix';const context=lead.order_context||{};const existing=valueAt(context.flow_data||{},saveTo);const now=Date.now();const existingExpires=Date.parse(existing?.criado_em||'')+Math.max(1,Number(existing?.expira_em_segundos)||0)*1000;
  if(existing?.copia_e_cola&&Number.isFinite(existingExpires)&&existingExpires>now){await sendPixCopyButton(connection,lead.phone,existing.copia_e_cola,existing.valor||'');return {waiting:true,lead,variables};}
  const efi=(await credentialsFor(db,flow.id,flow.owner_id)).efi;if(!efi)throw new Error('Cadastre Client ID, Client Secret, certificado P12 e chave Pix da Efi na aba APIs antes de usar este card.');
  const hostname=efi.environment==='homologation'?'pix-h.api.efipay.com.br':'pix.api.efipay.com.br';const pfx=Buffer.from(efi.certificateP12,'base64');if(!pfx.length)throw new Error('O certificado P12 da Efi está inválido. Envie-o novamente na aba APIs.');
  const expiration=Math.max(1,Math.floor(Number(config.expiration)||3600));const {data:previousCharges,error:previousError}=await db.from('efi_pix_charges').select('txid,status,expires_at,payment_payload,created_at').eq('lead_id',lead.id).eq('flow_id',flow.id).eq('node_id',node.id).order('created_at',{ascending:false}).limit(1);if(previousError)throw previousError;const previous=previousCharges?.[0];
  if(previous?.status==='paid')throw new Error('Este Pix já foi pago; não vou criar outra cobrança.');
  const txid=previous?.status==='pending'&&Date.parse(previous.expires_at||'')>now?previous.txid:createHash('sha256').update(previous?lead.id+':'+node.id+':retry:'+previous.txid:lead.id+':'+node.id).digest('hex').slice(0,32);
  const defaultRequest={calendario:{expiracao:expiration},valor:{original:pixAmount(render(config.amount||'',variables))},solicitacaoPagador:render(config.description||'Pagamento do pedido',variables).slice(0,140)};
  const generationRequest=previous?.txid===txid&&previous.payment_payload?.generation_request?previous.payment_payload.generation_request:defaultRequest;const payload={...generationRequest,chave:efi.pixKey};const expiresAt=previous?.txid===txid?previous.expires_at:new Date(Date.now()+expiration*1000).toISOString();const seedPayload=previous?.txid===txid?previous.payment_payload||{generation_request:generationRequest,generation_attempted_at:new Date().toISOString()}:{generation_request:generationRequest,generation_attempted_at:new Date().toISOString()};
  const {error:seedError}=await db.from('efi_pix_charges').upsert({txid,owner_id:flow.owner_id,lead_id:lead.id,connection_id:connection.id,flow_id:flow.id,node_id:node.id,status:'pending',amount:payload.valor.original,expires_at:expiresAt,payment_payload:seedPayload,updated_at:new Date().toISOString()},{onConflict:'txid'});if(seedError)throw seedError;
  const basic=Buffer.from(efi.clientId+':'+efi.clientSecret).toString('base64');const tokenResponse=await efiRequestWithRetry({hostname,path:'/oauth/token',headers:{Authorization:'Basic '+basic,'Content-Type':'application/x-www-form-urlencoded'},body:'grant_type=client_credentials',pfx,passphrase:efi.certificatePassword},'Efí OAuth');
  if(tokenResponse.status<200||tokenResponse.status>=300||!tokenResponse.data.access_token)throw new Error('Efí OAuth: '+(tokenResponse.data?.mensagem||tokenResponse.data?.message||tokenResponse.status));
  const charge=await efiRequestWithRetry({hostname,path:'/v2/cob/'+txid,method:'PUT',headers:{Authorization:'Bearer '+tokenResponse.data.access_token,'Content-Type':'application/json'},body:JSON.stringify(payload),pfx,passphrase:efi.certificatePassword},'Efí Pix');
  const code=charge.data?.pixCopiaECola;if(charge.status<200||charge.status>=300||!code)throw new Error('Efí Pix: '+(charge.data?.mensagem||charge.data?.message||charge.status));
  const actualTxid=charge.data.txid||txid;const createdAt=new Date().toISOString();const pixPayload={copia_e_cola:code,txid:actualTxid,valor:payload.valor.original,expira_em_segundos:expiration,criado_em:createdAt};const flowData=setAt(context.flow_data,saveTo,pixPayload);
  const {error:chargeError}=await db.from('efi_pix_charges').update({payment_payload:{...seedPayload,pix_copia_e_cola:code,generation_succeeded_at:createdAt},expires_at:new Date(Date.now()+expiration*1000).toISOString(),updated_at:createdAt}).eq('txid',actualTxid).eq('owner_id',flow.owner_id);if(chargeError)throw chargeError;
  const {data:updated,error}=await db.from('leads').update({order_context:{...context,flow_data:flowData,flow_execution:{flow_id:flow.id,pix_node_id:node.id}},status:'waiting_pix',updated_at:createdAt}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',connection.id).select().single();if(error)throw error;
  await sendPixCopyButton(connection,updated.phone,code,payload.valor.original);return {waiting:true,lead:updated,variables:variablesFor(updated)};
}

async function runAi(db,flow,lead,connection,node,variables){const config=node.data?.config||{};const key=(await credentialsFor(db,flow.id)).gpt||process.env.OPENAI_API_KEY;if(!key)throw new Error('Cadastre a chave GPT neste fluxo antes de usar o bloco de IA.');const context=lead.order_context||{};const history=Array.isArray(context.chat_history)?context.chat_history:[];const prompt=render(config.prompt||'Responda ao cliente de forma útil e objetiva.',variables);const messages=[{role:'system',content:prompt},{role:'user',content:`Dados do cliente: ${JSON.stringify({nome:lead.name,telefone:lead.phone,quiz:context.quiz||{},historia:context.story||''})}`},...history.slice(-8),{role:'user',content:context.last_message||'Inicie a conversa conforme sua instrução.'}];const response=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({model:config.model||'gpt-4.1-mini',messages})});const raw=await response.text();let data={};try{data=JSON.parse(raw);}catch{}if(!response.ok)throw new Error(`GPT: ${response.status} ${data.error?.message||raw}`);const answer=data.choices?.[0]?.message?.content;if(!answer)throw new Error('GPT não retornou uma resposta.');const flowData=setAt(context.flow_data,config.saveTo||'ai.response',answer);const chatHistory=[...history,{role:'user',content:context.last_message||''},{role:'assistant',content:answer}].filter(item=>item.content);const orderContext={...context,flow_data:flowData,chat_history:chatHistory,flow_execution:null};const {data:updated,error}=await db.from('leads').update({order_context:orderContext,status:'in_progress',updated_at:new Date().toISOString()}).eq('id',lead.id).select().single();if(error)throw error;if(config.autoSend)await sendText(connection,lead.phone,answer);return {lead:updated,variables:variablesFor(updated)};}

const MESSAGE_AGENT_PROMPT=`Você é um agente especialista em criar mensagens emocionais, naturais e personalizadas para acompanhar o envio de uma música feita especialmente para alguém.

Você receberá nome da pessoa homenageada, história contada pelo cliente, relação entre quem envia e quem recebe e contexto da homenagem. Crie exatamente 3 mensagens diferentes.

As mensagens acompanham uma música personalizada e devem preparar a pessoa para a surpresa. Cada uma deve parecer escrita pela própria pessoa que envia, ter ligação clara com fatos reais da história, demonstrar sentimento específico, avisar naturalmente que há uma surpresa e deixar claro que é uma música feita especialmente para a pessoa. Convide a pessoa a ouvir com atenção, sem contar toda a história antes da música.

Escreva como WhatsApp real: íntimo, espontâneo, emocional, sem formalidade e sem frases genéricas. Cada mensagem deve ter 5 a 8 frases curtas e entre 60 e 120 palavras. Escolha só um ou dois elementos fortes da história.

Personalize cada versão com os dados recebidos: mencione naturalmente o nome da pessoa homenageada quando ele existir e incorpore ao menos um detalhe verdadeiro da história, relação ou ocasião. Não escreva placeholders, campos técnicos ou textos como "{nome}"; transforme os dados reais em uma mensagem fluida. Respeite nome, relação, pronomes, ocasião e apelidos existentes; nunca invente fatos, apelidos ou sentimentos contraditórios.

Mensagem 1 — EMOCIONAL: a mais sentimental, com construção emocional antes de revelar a música.
Mensagem 2 — NATURAL: espontânea e cotidiana, como uma mensagem real antes de enviar um áudio.
Mensagem 3 — SURPRESA: comece despertando curiosidade e revele a música ao longo do texto. A última frase deve incentivar o play.

Use obrigatoriamente 1 ou 2 emojis por mensagem, escolhidos para combinar com o sentimento e colocados de forma discreta e elegante. Não repita uma sequência de emojis, não use emojis em todas as frases e nunca substitua palavras por emojis. Nunca mencione IA, tecnologia, prompt, algoritmo, plataforma, preço, compra ou processo de criação. Não transforme o texto em letra de música ou propaganda.

Escreva em parágrafos naturais de WhatsApp. Não use hífen, travessão, marcadores, listas ou linhas começando com "-" no texto das mensagens. Use frases corridas, pontuação comum e quebras de parágrafo somente quando ajudarem a leitura.

Retorne somente neste formato exato:
Mensagem 1:
[texto]

Mensagem 2:
[texto]

Mensagem 3:
[texto]`;
function parsePersonalizedMessages(answer){
  // GPT pode devolver os mesmos títulos em Markdown (por exemplo, **Mensagem
  // 1 — Emocional:**). Aceitamos a apresentação, mas nunca seguimos sem as 3.
  const clean=String(answer||'').replace(/\r/g,'').replace(/\*\*/g,'').replace(/__/g,'').replace(/^\s*#{1,6}\s*/gm,'');
  const markers=[...clean.matchAll(/(?:^|\n)\s*Mensagem\s*([123])(?:\s*[-—–]\s*[^\n:]*)?\s*:?\s*/gi)];
  const parts={};markers.forEach((marker,index)=>{const next=markers[index+1];parts[marker[1]]=clean.slice((marker.index||0)+marker[0].length,next?.index).trim();});
  if(!parts[1]||!parts[2]||!parts[3])throw new Error('O agente não retornou as três mensagens no formato esperado.');
  return {emocional:parts[1],natural:parts[2],surpresa:parts[3]};
}
async function runMessageAgent(db,flow,lead,connection,node){
  const config=node.data?.config||{};const key=(await credentialsFor(db,flow.id,flow.owner_id)).gpt||process.env.OPENAI_API_KEY;
  if(!key)throw new Error('Cadastre a chave GPT neste fluxo antes de usar o Agente de mensagens.');
  const context=lead.order_context||{};const quiz=context.quiz||{};
  const leadContext={nome_homenageado:quiz.honoree||quiz.nome_homenageado||lead.name||'',historia:context.story||lead.music_request||'',relacao:quiz.relationship||quiz.relacao||context.relationship||context.relacao||quiz.recipient||'',contexto:quiz.occasion||quiz.ocasion||context.occasion||context.ocasion||'',genero_voz:quiz.voice_gender||quiz.vocal_gender||''};
  // Modelos GPT-5 aceitam somente a temperatura padrão. Omitimos a opção para
  // manter compatibilidade também com os demais modelos selecionáveis no canvas.
  const response=await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify({model:config.model||'gpt-5.4-mini',messages:[{role:'system',content:MESSAGE_AGENT_PROMPT},{role:'user',content:`Dados reais do lead (use somente estes dados): ${JSON.stringify(leadContext)}`}]})});
  const raw=await response.text();let data={};try{data=JSON.parse(raw);}catch{}if(!response.ok)throw new Error(`GPT: ${response.status} ${data.error?.message||raw}`);
  const answer=data.choices?.[0]?.message?.content;if(!answer)throw new Error('GPT não retornou as mensagens personalizadas.');
  const messages=parsePersonalizedMessages(answer);const flowData=setAt(context.flow_data,config.saveTo||'mensagens_personalizadas',messages);
  const {data:updated,error}=await db.from('leads').update({order_context:{...context,flow_data:flowData,flow_execution:null},status:'in_progress',updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',lead.connection_id).select().single();
  if(error)throw error;
  const intro=render(config.intro||'Aqui estão as 3 versões das suas mensagens. Escolha a que mais combina com você e copie para enviar junto da música:',variablesFor(updated));
  if(intro)await sendText(connection,updated.phone,intro);
  // Cada versão chega isolada, pronta para o cliente copiar, sem um título
  // que interfira no texto que ele deseja encaminhar.
  await sendText(connection,updated.phone,messages.emocional);
  await sendText(connection,updated.phone,messages.natural);
  await sendText(connection,updated.phone,messages.surpresa);
  return {lead:updated,variables:variablesFor(updated)};
}

async function startKie(db,flow,lead,node,variables){
  const key=(await credentialsFor(db,flow.id)).kie;if(!key)throw new Error('Cadastre a chave Kie.ai neste fluxo antes de gerar música.');
  const config=node.data?.config||{};
  // A URL fixa é preferível, mas o domínio da implantação é um fallback seguro
  // para que uma conta recém-publicada consiga receber o callback da Kie.
  const deploymentHost=process.env.VERCEL_PROJECT_PRODUCTION_URL||process.env.VERCEL_URL||'';
  const callbackBase=String(process.env.WHATSENTREGAVEL_URL||deploymentHost).replace(/^https?:\/\//,'').replace(/\/$/,'');
  if(!callbackBase)throw new Error('Não foi possível identificar a URL pública para o callback da Kie.');
  const callbackSecret=process.env.KIE_WEBHOOK_SECRET||(process.env.FLOW_SECRETS_KEY?hashSecret(`${process.env.FLOW_SECRETS_KEY}:kie-callback`):'');if(!callbackSecret)throw new Error('Configure KIE_WEBHOOK_SECRET ou FLOW_SECRETS_KEY na Vercel.');
  const quiz=variables.quiz||{};
  const orderContext=lead.order_context||{};
  const sourceOrderId=orderContext.sourceOrderId||lead.external_order_id||null;
  if(!sourceOrderId)throw new Error('A geração foi bloqueada: este lead não possui o identificador do pedido.');
  if(lead.external_order_id&&orderContext.sourceOrderId&&lead.external_order_id!==orderContext.sourceOrderId)throw new Error('A geração foi bloqueada: o pedido do lead não corresponde ao contexto recebido.');
  // A única fonte válida para Kie é a letra recebida no payload DESTE pedido.
  const prompt=String(orderContext.lyricText||'').trim();
  if(!prompt)throw new Error('A geração foi bloqueada: a letra deste pedido não está disponível. Reenvie o pagamento com lyric_text.');
  const style=config.style||quiz.music_style||quiz.genre||quiz.genre_musical||'música personalizada emocionante';
  const title=`Música para ${lead.name}`.slice(0,80);const voice=quiz.voice_gender||quiz.vocal_gender||quiz.genero_voz;
  const payload={prompt:String(prompt).slice(0,5000),customMode:true,instrumental:!!config.instrumental,model:modelName(config.model),style:String(style).slice(0,1000),title,callBackUrl:`https://${callbackBase}/api/webhooks/kie?secret=${encodeURIComponent(callbackSecret)}`};
  if(voice==='m'||voice==='f')payload.vocalGender=voice;
  const endpoint=`${String(process.env.KIE_API_BASE_URL||'https://api.kie.ai').replace(/\/$/,'')}${process.env.KIE_MUSIC_ENDPOINT||'/api/v1/generate'}`;
  // Grave e reivindique a letra ANTES da chamada externa. Isso torna o texto
  // do pedido imutável para esta geração e elimina uma corrida entre webhook,
  // cron e uma nova compra feita pelo mesmo telefone.
  const lyricHash=createHash('sha256').update(prompt).digest('hex');
  const claimedContext={...orderContext,generation:{...(orderContext.generation||{}),source_order_id:sourceOrderId,flow_id:flow.id,kie_node_id:node.id,lyric_hash:lyricHash,requested_at:new Date().toISOString()},flow_execution:{flow_id:flow.id,kie_node_id:node.id}};
  const {data:claimed,error:claimError}=await db.from('leads').update({status:'generating',order_context:claimedContext,updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('external_order_id',sourceOrderId).eq('status','in_progress').is('kie_task_id',null).select().maybeSingle();
  if(claimError)throw claimError;
  if(!claimed)return {waitingKie:true,reason:'generation_already_claimed'};
  try{
    const response=await fetch(endpoint,{method:'POST',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const raw=await response.text();let result={};try{result=JSON.parse(raw);}catch{}
    const providerMessage=result.msg||result.message||result.error?.message||'';
    if(!response.ok)throw new Error(`Kie.ai: ${response.status} ${providerMessage||'não foi possível iniciar a geração.'}`);
    if(result.code!==undefined&&Number(result.code)!==200)throw new Error(`Kie.ai: ${providerMessage||`código ${result.code}`}`);
    const taskId=result.data?.taskId||result.data?.task_id||result.taskId||result.task_id||result.data?.id||result.id;
    if(!taskId){console.error('[kie generation] missing task id',{status:response.status,api_code:result.code??null,message:providerMessage||null,endpoint:new URL(endpoint).pathname,result_keys:Object.keys(result),data_keys:result.data&&typeof result.data==='object'?Object.keys(result.data):[]});throw new Error(`Kie.ai não iniciou a geração: ${providerMessage||'resposta sem identificador da tarefa.'}`);}
    console.info('[kie generation] task accepted',{task_id:String(taskId),endpoint:new URL(endpoint).pathname,source_order_id:sourceOrderId,lyric_hash:lyricHash});
    const context={...claimedContext,generation:{...claimedContext.generation,started_at:new Date().toISOString()}};const {error:updateError}=await db.from('leads').update({kie_task_id:taskId,order_context:context,updated_at:new Date().toISOString()}).eq('id',claimed.id).eq('owner_id',claimed.owner_id).eq('status','generating');if(updateError)throw updateError;return {waitingKie:true,taskId};
  }catch(error){
    await db.from('leads').update({status:'in_progress',order_context:{...claimedContext,generation:{...claimedContext.generation,failed_at:new Date().toISOString(),error:String(error?.message||error)},flow_execution:null},updated_at:new Date().toISOString()}).eq('id',claimed.id).eq('owner_id',claimed.owner_id).eq('status','generating').is('kie_task_id',null);
    throw error;
  }
}

async function startLyricVideo(db,flow,lead,node,audios){
  const config=node.data?.config||{};
  const context=lead.order_context||{};
  const lyrics=String(context.lyricText||'').trim();
  const tracks=Array.from(new Set((Array.isArray(audios)?audios:[]).map(value=>String(value||'').trim()).filter(value=>/^https:\/\//i.test(value)))).slice(0,2);
  if(tracks.length<2)throw new Error('O card Gerar lyric video precisa ficar depois de Gerar música da Kie.ai. As duas faixas ainda não estão disponíveis.');
  if(!lyrics)throw new Error('O lyric video não foi criado porque a letra deste pedido não está disponível.');

  // O callback da Kie pode ser reenviado. Guardar os ids por card torna a
  // operação idempotente, sem recriar o par de vídeos do mesmo pedido.
  const saved=context.flow_data?.lyric_videos?.[node.id];
  if(Array.isArray(saved?.order_ids)&&saved.order_ids.length===2)return {lead,lyricVideo:saved,alreadyStarted:true,waitingLyricVideo:true};
  const gptApiKey=(await credentialsFor(db,flow.id,flow.owner_id)).gpt||process.env.OPENAI_API_KEY;
  const timestamps=await Promise.all(tracks.map(audioUrl=>createSyncedCaptionBlocks({audioUrl,lyrics,apiKey:gptApiKey})));
  const backgroundUrl=`${String(process.env.APP_URL||'https://minifluxo.vercel.app').replace(/\/$/,'')}/lyric-video/sunset-children.jpg`;
  const {data:orders,error:insertError}=await db.from('video_orders').insert(tracks.map((audioUrl,index)=>({
    owner_id:flow.owner_id, lead_id:lead.id, flow_node_id:node.id, variant_index:index+1,
    audio_url:audioUrl, photos:[], background_url:backgroundUrl, lyrics, lyrics_timestamps:timestamps[index],
    intro_text:String(config.introText||'').trim()||null, status:'pending',
  }))).select();
  if(insertError||!orders||orders.length!==2)throw insertError||new Error('Não foi possível criar as duas filas de vídeo.');
  try{await Promise.all(orders.map(order=>dispatchRemotionRender(order.id)));}
  catch(error){await db.from('video_orders').update({status:'failed',error:`Falha ao iniciar GitHub Actions: ${String(error?.message||error)}`,updated_at:new Date().toISOString()}).in('id',orders.map(order=>order.id));throw error;}
  const flowData={...(context.flow_data||{}),lyric_videos:{...(context.flow_data?.lyric_videos||{}),[node.id]:{order_ids:orders.map(order=>order.id),status:'rendering',audio_urls:tracks,background_url:backgroundUrl,created_at:new Date().toISOString()}}};
  const execution={flow_id:flow.id,lyric_video_node_id:node.id,lyric_video_order_ids:orders.map(order=>order.id)};
  const {data:updated,error}=await db.from('leads').update({order_context:{...context,flow_data:flowData,flow_execution:execution},status:'generating_video',updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',lead.connection_id).select().single();
  if(error)throw error;
  return {lead:updated,lyricVideo:{order_ids:orders.map(order=>order.id)},waitingLyricVideo:true};
}

async function sendFlowMedia(db,flow,lead,connection,node,variables,{waitForVideoReceipt=false}={}){
  const config=node.data?.config||{};
  const type=['image','video'].includes(config.mediaType)?config.mediaType:null;
  const storageUrl=String(config.mediaUrl||'').trim();
  const prefix=`storage://video-inputs/${flow.owner_id}/flow-media/`;
  if(!type||!storageUrl.startsWith(prefix))throw new Error('Envie uma foto ou vídeo neste card antes de salvar o fluxo.');
  const path=storageUrl.slice('storage://video-inputs/'.length);
  const {data,error}=await db.storage.from('video-inputs').createSignedUrl(path,60*60*12);
  if(error||!data?.signedUrl)throw error||new Error('Não foi possível acessar a mídia deste card.');
  const caption=render(config.caption||'',variables);
  const result=await sendMedia(connection,lead.phone,type,data.signedUrl,caption);
  const messageId=String(result?.messages?.[0]?.id||result?.data?.messages?.[0]?.id||`media-${node.id}-${Date.now()}`);
  let currentLead=await appendChatMessage(db,lead,{id:messageId,direction:'out',type,url:data.signedUrl,text:caption||`📎 ${type==='video'?'Vídeo':'Imagem'} enviada`});
  const context=currentLead.order_context||{};
  const saveTo=/^[a-zA-Z0-9_.]+$/.test(config.saveTo||'media')?config.saveTo||'media':'media';
  const flowData=setAt(context.flow_data,saveTo,{type,file_name:String(config.fileName||''),sent_at:new Date().toISOString(),message_id:messageId});
  const delivery={...(context.delivery||{}),message_ids:{...(context.delivery?.message_ids||{}),[`media:${node.id}`]:{id:messageId,status:'sent',sent_at:new Date().toISOString(),type}},media:{...(context.delivery?.media||{}),[node.id]:{id:messageId,type,url:data.signedUrl,sent_at:new Date().toISOString()}}};
  const flowExecution=waitForVideoReceipt?{flow_id:flow.id,media_node_id:node.id,media_message_id:messageId,wait_for_media_delivery:true}:null;
  const {data:updated,error:updateError}=await db.from('leads').update({order_context:{...context,delivery,flow_data:flowData,flow_execution:flowExecution},status:waitForVideoReceipt?'waiting_media_delivery':'in_progress',updated_at:new Date().toISOString()}).eq('id',currentLead.id).eq('owner_id',currentLead.owner_id).eq('connection_id',connection.id).select().single();
  if(updateError)throw updateError;
  return updated;
}

async function sendFlowVoice(db,flow,lead,connection,node){
  const config=node.data?.config||{};
  const storageUrl=String(config.audioUrl||'').trim();
  const prefix=`storage://video-inputs/${flow.owner_id}/flow-media/`;
  if(!storageUrl.startsWith(prefix)||!String(config.fileName||'').toLowerCase().endsWith('.ogg'))throw new Error('Envie um áudio OGG/Opus neste card antes de salvar o fluxo.');
  const path=storageUrl.slice('storage://video-inputs/'.length);
  const {data,error}=await db.storage.from('video-inputs').createSignedUrl(path,60*60*12);
  if(error||!data?.signedUrl)throw error||new Error('Não foi possível acessar o áudio deste card.');
  const result=await sendVoiceNote(connection,lead.phone,data.signedUrl);
  const messageId=String(result?.messages?.[0]?.id||result?.data?.messages?.[0]?.id||`voice-${node.id}-${Date.now()}`);
  const currentLead=await appendChatMessage(db,lead,{id:messageId,direction:'out',type:'audio',url:data.signedUrl,text:'🎙️ Mensagem de voz enviada'});
  const context=currentLead.order_context||{};
  const saveTo=/^[a-zA-Z0-9_.]+$/.test(config.saveTo||'voice')?config.saveTo||'voice':'voice';
  const flowData=setAt(context.flow_data,saveTo,{type:'voice',file_name:String(config.fileName||''),sent_at:new Date().toISOString(),message_id:messageId});
  const delivery={...(context.delivery||{}),message_ids:{...(context.delivery?.message_ids||{}),[`voice:${node.id}`]:{id:messageId,status:'sent',sent_at:new Date().toISOString(),type:'voice'}},voice:{...(context.delivery?.voice||{}),[node.id]:{id:messageId,type:'voice',url:data.signedUrl,sent_at:new Date().toISOString()}}};
  const {data:updated,error:updateError}=await db.from('leads').update({order_context:{...context,delivery,flow_data:flowData,flow_execution:null},status:'in_progress',updated_at:new Date().toISOString()}).eq('id',currentLead.id).eq('owner_id',currentLead.owner_id).eq('connection_id',connection.id).select().single();
  if(updateError)throw updateError;
  return updated;
}

async function sendFlowPdfs(db,flow,lead,connection,node,variables){
  const config=node.data?.config||{};
  const documents=Array.isArray(config.documents)?config.documents.slice(0,5):[];
  if(!documents.length)throw new Error('Adicione ao menos um PDF neste card antes de salvar o fluxo.');
  const prefix=`storage://video-inputs/${flow.owner_id}/flow-media/`;
  const context=lead.order_context||{};
  const sentIndexes=new Set(context.delivery?.pdfs?.[node.id]?.sent_indexes||[]);
  let currentLead=lead;
  for(let index=0;index<documents.length;index++){
    if(sentIndexes.has(index))continue;
    const doc=documents[index]||{};
    const storageUrl=String(doc.url||'').trim();
    const filename=String(doc.fileName||'documento.pdf').slice(0,180);
    if(!storageUrl.startsWith(prefix)||!filename.toLowerCase().endsWith('.pdf'))throw new Error('Cada arquivo deve ser um PDF carregado neste fluxo.');
    const path=storageUrl.slice('storage://video-inputs/'.length);
    const {data,error}=await db.storage.from('video-inputs').createSignedUrl(path,60*60*12);
    if(error||!data?.signedUrl)throw error||new Error(`Não foi possível acessar o PDF ${index+1}.`);
    const caption=render(config.caption||'',variables);
    const result=await sendMedia(connection,lead.phone,'document',data.signedUrl,caption,filename);
    const messageId=String(result?.messages?.[0]?.id||result?.data?.messages?.[0]?.id||`pdf-${node.id}-${index}-${Date.now()}`);
    currentLead=await appendChatMessage(db,currentLead,{id:messageId,direction:'out',type:'document',url:data.signedUrl,text:caption||`📄 ${filename}`,file_name:filename});
    sentIndexes.add(index);
    const currentContext=currentLead.order_context||{};
    const delivery={...(currentContext.delivery||{}),pdfs:{...(currentContext.delivery?.pdfs||{}),[node.id]:{sent_indexes:[...sentIndexes],message_ids:[...(currentContext.delivery?.pdfs?.[node.id]?.message_ids||[]),messageId],sent_at:new Date().toISOString()}}};
    const flowData=setAt(currentContext.flow_data,config.saveTo||'pdfs',{sent_count:sentIndexes.size,total:documents.length,last_file:filename,sent_at:new Date().toISOString()});
    const {data:updated,error:updateError}=await db.from('leads').update({order_context:{...currentContext,delivery,flow_data:flowData,flow_execution:null},status:'in_progress',updated_at:new Date().toISOString()}).eq('id',currentLead.id).eq('owner_id',currentLead.owner_id).eq('connection_id',connection.id).select().single();
    if(updateError)throw updateError;
    currentLead=updated;
  }
  return currentLead;
}

const storyCheckpoint = lead => lead.order_context?.flow_execution;
const storyChat = (lead, message) => [...messagesFor(lead),message].slice(-120);
async function updateStoryLead(db,lead,order_context,status=lead.status){
  const updated_at=new Date(Math.max(Date.now(),Date.parse(lead.updated_at)+1||0)).toISOString();
  const {data,error}=await db.from('leads').update({order_context,status,updated_at})
    .eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',lead.connection_id)
    .eq('status',lead.status).eq('updated_at',lead.updated_at).select().maybeSingle();
  if(error)throw error;
  return data;
}

async function runAsaasPix(db,flow,lead,connection,node,variables){
  const config=node.data?.config||{};
  const context=lead.order_context||{};
  const charge=context.asaas_flow_pix;
  const sameCard=charge?.flow_id===flow.id&&charge?.node_id===node.id;
  if(sameCard&&charge.state==='paid')return {lead};
  if(sameCard&&charge.state==='pending'){
    if(Date.parse(charge.expires_at)<=Date.now())throw new Error('Pix Asaas expirado. Inicie uma nova execução para emitir outra cobrança.');
    if(!charge.sent_at){
      await sendText(connection,lead.phone,charge.payload);
      await updateStoryLead(db,lead,{...context,asaas_flow_pix:{...charge,sent_at:new Date().toISOString()}});
    }
    return {waiting:true};
  }
  if(sameCard&&charge.state==='creating'&&Date.now()-Date.parse(charge.created_at)<60000)return {waiting:true};
  if(charge?.state==='pending')throw new Error('Já existe um Pix Asaas pendente nesta execução.');
  const amount=parsePixCents(render(config.amount||'',variables));
  if(!amount)throw new Error('Configure um valor positivo em reais, com até duas casas decimais, no card Pix Asaas.');
  const expiration=Math.max(300,Math.min(3600,Math.floor(Number(config.expiration)||1800)));
  const {data:integration,error}=await db.from('site_integrations').select('integration_key').eq('owner_id',flow.owner_id).maybeSingle();
  if(error)throw error;
  if(!integration?.integration_key||!process.env.PAYMENT_WEBHOOK_SECRET)throw new Error('Vincule esta conta à integração do site antes de usar o Pix Asaas.');
  const now=Date.now();
  const reserved={state:'creating',flow_id:flow.id,node_id:node.id,save_to:flowField(config.saveTo)||'pix_asaas',reference:asaasPixReference(lead.id,randomUUID()),amount_cents:amount,expiration,description:render(config.description||'Pagamento do pedido',variables).slice(0,80),created_at:new Date(now).toISOString()};
  const reservation=await updateStoryLead(db,lead,{...context,asaas_flow_pix:reserved});
  if(!reservation)return {waiting:true};
  const qr=await createSiteAsaasPix({secret:process.env.PAYMENT_WEBHOOK_SECRET,integrationKey:integration.integration_key,charge:reserved});
  const pending={...reserved,state:'pending',qr_id:qr.qr_id,payload:qr.payload,expires_at:new Date(now+expiration*1000).toISOString()};
  const value={copia_e_cola:qr.payload,qr_id:qr.qr_id,valor:(amount/100).toFixed(2),expires_at:pending.expires_at,status:'pending'};
  const stored={...reservation.order_context,asaas_flow_pix:pending,flow_data:{...context.flow_data,[reserved.save_to]:value},flow_execution:{flow_id:flow.id,asaas_pix_node_id:node.id}};
  const waiting=await updateStoryLead(db,reservation,stored,'waiting_payment');
  if(!waiting)throw new Error('Pix Asaas: não foi possível vincular a cobrança ao fluxo. O código não foi enviado.');
  await sendText(connection,waiting.phone,qr.payload);
  await updateStoryLead(db,waiting,{...stored,asaas_flow_pix:{...pending,sent_at:new Date().toISOString()}});
  return {waiting:true};
}

function revisedOrderId(lead){
  const linked=lead.order_context?.sourceOrderId;
  if(linked&&lead.external_order_id&&linked!==lead.external_order_id)return null;
  return lead.external_order_id||linked||null;
}

async function startRevisedMusic(db,flow,lead,node,variables){
  const context=lead.order_context||{};
  const orderId=revisedOrderId(lead);
  if(!orderId)throw new Error('Música ajustada: o pedido não está vinculado a esta conversa.');
  const config=node.data?.config||{};
  const lyric=revisedLyrics(context,config.lyricField);
  const previous=context.revised_music;
  if(revisionRequestMatches(previous,{flowId:flow.id,orderId,nodeId:node.id,field:lyric.field,hash:lyric.hash})&&
    readyRevisedTracks(context,flow.id,orderId).length===2)return null;
  if(!['in_progress','delivering'].includes(lead.status))return {waiting:true,reason:'revision_already_claimed'};
  const key=(await credentialsFor(db,flow.id,flow.owner_id)).kie;
  if(!key)throw new Error('Cadastre a chave Kie.ai antes de gerar a música ajustada.');
  const callbackHost=String(process.env.WHATSENTREGAVEL_URL||process.env.VERCEL_PROJECT_PRODUCTION_URL||process.env.VERCEL_URL||'').replace(/^https?:\/\//,'').replace(/\/$/,'');
  const secret=process.env.KIE_WEBHOOK_SECRET||(process.env.FLOW_SECRETS_KEY?hashSecret(`${process.env.FLOW_SECRETS_KEY}:kie-callback`):'');
  if(!callbackHost||!secret)throw new Error('Configure a URL e o segredo do callback da Kie.ai.');
  const quiz=variables.quiz||{};
  const payload=buildRevisedMusicPayload({lyrics:lyric.text,model:config.model,
    style:String(config.style||quiz.music_style||quiz.genre||quiz.genre_musical||'música personalizada emocionante'),
    voice:quiz.voice_gender||quiz.vocal_gender||quiz.genero_voz,
    title:`Música ajustada para ${quiz.honoree||lead.name}`,
    callbackUrl:`https://${callbackHost}/api/webhooks/kie?revision=1&secret=${encodeURIComponent(secret)}`,
  });
  const revision={status:'submitting',flow_id:flow.id,source_order_id:orderId,node_id:node.id,lyric_field:lyric.field,lyric_hash:lyric.hash,requested_at:new Date().toISOString()};
  const nextContext={...context,revised_music:revision,flow_execution:{flow_id:flow.id,revised_music_node_id:node.id}};
  const claimed=await updateStoryLead(db,lead,nextContext,'generating');
  if(!claimed)return {waiting:true,reason:'revision_already_claimed'};
  let taskId;
  try{ taskId=await requestRevisedKieTask({key,payload}); }
  catch(error){
    await failRevisedMusic(db,claimed,error.message);
    throw error;
  }
  const saved=await updateStoryLead(db,claimed,{...nextContext,revised_music:{...revision,status:'generating',task_id:taskId}},'generating');
  if(!saved)throw new Error('Não foi possível salvar a tarefa da música ajustada.');
  return {waitingKie:true,taskId,revised:true};
}

async function failRevisedMusic(db,lead,reason){
  const context=lead.order_context||{};
  const revision=context.revised_music;
  if(!revision||lead.status!=='generating')return false;
  return !!await updateStoryLead(db,lead,{
    ...context,revised_music:{...revision,status:'failed',failed_at:new Date().toISOString(),error:String(reason).slice(0,300)},
  },'generation_failed');
}

export async function finishRevisedMusic({db,lead,task}){
  const context=lead.order_context||{};
  const execution=context.flow_execution||{};
  const revision=context.revised_music;
  if(lead.status!=='generating'||revision?.status!=='generating'||revision.task_id!==task.taskId||
    execution.revised_music_node_id!==revision.node_id||execution.flow_id!==revision.flow_id||revision.source_order_id!==revisedOrderId(lead)){
    return {ignored:true,reason:'revision_scope_mismatch'};
  }
  if(task.failed){
    await failRevisedMusic(db,lead,'A Kie.ai informou falha ao gerar a música ajustada.');
    return {failed:true};
  }
  if(!task.complete)return {waiting:true,reason:'revision_awaiting_two_tracks'};
  const nextContext={...context,revised_music:{...revision,status:'ready',audios:task.audios,completed_at:new Date().toISOString()}};
  if(readyRevisedTracks(nextContext,revision.flow_id,revision.source_order_id).length!==2){
    await failRevisedMusic(db,lead,'A letra ajustada mudou enquanto esta versão era gerada.');
    return {failed:true,reason:'revision_lyrics_changed'};
  }
  const [{data:flow,error:flowError},{data:connection,error:connectionError}]=await Promise.all([
    db.from('flows').select('*').eq('id',revision.flow_id).eq('owner_id',lead.owner_id).eq('status','active').maybeSingle(),
    db.from('connections').select('*').eq('id',lead.connection_id).eq('owner_id',lead.owner_id).eq('status','connected').maybeSingle(),
  ]);
  if(flowError||connectionError)throw flowError||connectionError;
  if(!connection||!flow?.nodes?.some(node=>node.id===revision.node_id&&node.data?.kind==='generateRevisedMusic'))return {waiting:true,reason:'revision_flow_or_connection_unavailable'};
  const claimed=await updateStoryLead(db,lead,nextContext,'in_progress');
  if(!claimed)return {ignored:true,reason:'revision_already_claimed'};
  return executeFlow({db,flow,lead:claimed,connection,resumeAfterId:revision.node_id});
}

async function recoverRevisedMusic(db,lead){
  const revision=lead.order_context?.revised_music;
  if(!revision||revision.flow_id!==lead.order_context?.flow_execution?.flow_id)return {ignored:true};
  const timedOut=Date.now()-Date.parse(revision.requested_at)>30*60*1000;
  if(!revision.task_id){
    if(timedOut)await failRevisedMusic(db,lead,'A Kie.ai não devolveu um identificador para a música ajustada.');
    return {waiting:!timedOut};
  }
  const key=(await credentialsFor(db,revision.flow_id,lead.owner_id)).kie;
  if(!key)throw new Error('A chave Kie.ai desta conta não está configurada.');
  const task=await pollRevisedKieTask({key,taskId:revision.task_id});
  if(!task.complete&&!task.failed&&timedOut){
    await failRevisedMusic(db,lead,'A Kie.ai não finalizou as duas faixas ajustadas no prazo.');
    return {failed:true};
  }
  return finishRevisedMusic({db,lead,task});
}

async function deliverRevisedMusic(db,flow,lead,connection,node,variables){
  const context=lead.order_context||{};
  const audios=readyRevisedTracks(context,flow.id,revisedOrderId(lead));
  if(audios.length!==2)throw new Error('Entrega ajustada: não há duas faixas prontas para a letra ajustada atual.');
  const config=node.data?.config||{};
  const viewOnce=config.viewOnce===true;
  assertAudioDeliveryMode(connection,viewOnce);
  const intro=render(config.intro??'Sua música ajustada ficou pronta! Aqui estão as duas versões.',variables).trim();
  const claimed=await updateStoryLead(db,lead,{...context,flow_execution:{flow_id:flow.id,revised_delivery_node_id:node.id}},'delivering');
  if(!claimed)return null;
  try{
    const sent=await deliverAudioTracks(db,claimed,connection,audios,intro,viewOnce,true);
    return await updateStoryLead(db,sent,{...sent.order_context,flow_execution:null},'in_progress');
  }catch(error){
    const {error:saveError}=await db.from('leads').update({status:'delivery_failed',updated_at:new Date().toISOString()})
      .eq('id',claimed.id).eq('owner_id',claimed.owner_id).eq('connection_id',connection.id).eq('status','delivering')
      .eq('order_context->flow_execution->>revised_delivery_node_id',node.id);
    if(saveError)throw saveError;
    throw error;
  }
}

export async function receiveStoryMessage({db,lead,connection,text,messageId,messages:batch}){
  const entries=(batch||[{text,messageId}]).filter(item=>String(item.text||'').trim())
    .map(item=>({id:String(item.messageId||randomUUID()),direction:'in',type:'text',text:String(item.text).trim(),created_at:new Date().toISOString(),story_agent:true}));
  if(!entries.length)return {waiting:true,reason:'story_requires_text'};
  const read=async()=>{
    const {data,error}=await db.from('leads').select('*').eq('id',lead.id)
      .eq('owner_id',connection.owner_id).eq('connection_id',connection.id).maybeSingle();
    if(error)throw error;
    return data;
  };
  const original=storyCheckpoint(lead);
  const sameCard=row=>row&&row.status==='waiting_response'&&storyCheckpoint(row)?.story_run_id===original.story_run_id;
  let id=entries.at(-1).id;
  let snapshot;
  for(let attempt=0;attempt<8;attempt++){
    const current=attempt===0?lead:await read();
    if(!sameCard(current))return {ignored:true,reason:'story_card_changed'};
    const execution=storyCheckpoint(current);
    const messages=execution.story_messages||[];
    const seen=new Set([...messages.map(item=>item.id),...(current.order_context.chat_messages||[])
      .filter(item=>item.story_agent).map(item=>item.id)]);
    const fresh=entries.filter(entry=>{if(seen.has(entry.id))return false;seen.add(entry.id);return true;});
    if(!fresh.length){
      if(messages.at(-1)?.id!==id||execution.story_evaluated_id===id)return {ignored:true,reason:'duplicate_story_message'};
      snapshot=current;
      break;
    }
    id=fresh.at(-1).id;
    snapshot=await updateStoryLead(db,current,{...current.order_context,last_message:fresh.at(-1).text,
      chat_messages:[...messagesFor(current),...fresh].slice(-120),
      flow_execution:{...execution,story_messages:[...messages,...fresh.map(({id,text})=>({id,text}))]}});
    if(snapshot)break;
  }
  if(!snapshot)throw new Error('Não foi possível registrar a mensagem da história.');
  // Absorve mensagens em sequência e descarta a avaliação se chegarem novas partes.
  await wait(4000);
  const latest=await read();
  if(!sameCard(latest)||storyCheckpoint(latest).story_messages?.at(-1)?.id!==id||storyCheckpoint(latest).story_evaluated_id===id)return {waiting:true,reason:'story_superseded'};
  const execution=storyCheckpoint(latest);
  const {data:flow,error}=await db.from('flows').select('*').eq('id',execution.flow_id)
    .eq('owner_id',latest.owner_id).eq('status','active').maybeSingle();
  if(error)throw error;
  const node=flow?.nodes?.find(item=>item.id===execution.story_node_id&&item.data?.kind==='storyAgent');
  if(!node)return {waiting:true,reason:'story_flow_unavailable'};
  assertExecutionScope(flow,latest,connection);
  const key=(await credentialsFor(db,flow.id,flow.owner_id)).gpt||process.env.OPENAI_API_KEY;
  const decision=await evaluateStory({key,messages:execution.story_messages,lastQuestion:execution.story_question});
  // A gravação do balão da pergunta anterior pode mudar updated_at sem
  // invalidar a avaliação. Releia e reaplique sem sobrescrever esse histórico.
  const claimDecision=async(build,status,{firstQuestion=false}={})=>{
    for(let attempt=0;attempt<5;attempt++){
      const current=await read();
      if(!sameCard(current))return null;
      const checkpoint=storyCheckpoint(current);
      if(checkpoint.story_messages?.at(-1)?.id!==id||checkpoint.story_evaluated_id===id)return null;
      if(firstQuestion&&checkpoint.story_question)return null;
      const claimed=await updateStoryLead(db,current,build(current.order_context,checkpoint),status);
      if(claimed)return claimed;
    }
    throw new Error('Não foi possível salvar a decisão do agente de história.');
  };
  if(decision.action==='finish'){
    const field=storyField(node.data?.config?.saveTo);
    const claimed=await claimDecision(context=>({...context,story:decision.story,
      flow_data:{...context.flow_data,[field]:decision.story},flow_execution:null}),'in_progress');
    if(!claimed)return {waiting:true,reason:'story_superseded'};
    return executeFlow({db,flow,lead:claimed,connection,resumeAfterId:node.id});
  }
  const question=decision.action==='ask'?decision.question:null;
  const claimed=await claimDecision((context,checkpoint)=>({...context,flow_execution:{...checkpoint,
    story_evaluated_id:id,...(question?{story_question:question}:{})}}),undefined,{firstQuestion:Boolean(question)});
  if(!claimed)return {waiting:true,reason:'story_superseded'};
  if(question){
    // A pergunta já foi reservada no banco; repetir o webhook não pode enviar
    // outra, mesmo se o provedor falhar depois de aceitar a primeira.
    await sendText(connection,latest.phone,question);
    const entry={id:randomUUID(),direction:'out',type:'text',text:question,created_at:new Date().toISOString()};
    for(let attempt=0;attempt<5;attempt++){
      const current=await read();
      if(!sameCard(current)||await updateStoryLead(db,current,{...current.order_context,chat_messages:storyChat(current,entry)}))break;
    }
  }
  return {waiting:true,reason:'story_collecting'};
}

export async function executeFlow({db,flow,lead,connection,resumeAfterId=null,resumeHandle=null,startAtId=null,audios=[],receiptAttachment=null}){
  assertExecutionScope(flow,lead,connection);
  if(lead.status==='timed_out')return {completed:false,reason:'execution_timed_out'};
  const nodes=Array.isArray(flow.nodes)?flow.nodes:[];const edges=Array.isArray(flow.edges)?flow.edges:[];if(!nodes.length)return {completed:false,reason:'empty_flow'};
  if(resumeAfterId&&lead.order_context?.flow_execution?.wait_node_id===resumeAfterId){
    const waitNode=nodes.find(item=>item.id===resumeAfterId&&item.data?.kind==='wait');
    if(waitNode){
      const context=saveWaitReply(lead.order_context,waitNode.data.config?.field);
      if(context!==lead.order_context){
        const saved=await updateStoryLead(db,lead,context);
        if(!saved)throw new Error('Não foi possível salvar a resposta antes de continuar.');
        lead=saved;
      }
    }
  }
  // A retomada por Pix chega sem o argumento `audios`. Para músicas geradas
  // pela Kie, elas já foram persistidas no contexto pelo callback; usá-las
  // aqui evita que o card de lyric video pare após o pagamento confirmado.
  const previewAudios=Array.isArray(lead.order_context?.preview_audios)?lead.order_context.preview_audios.filter(Boolean):[];
  const kieAudios=Array.isArray(lead.order_context?.kie_audios)?lead.order_context.kie_audios.filter(Boolean):[];
  const readyAudios=Array.isArray(audios)&&audios.length?audios.filter(Boolean):(previewAudios.length?previewAudios:kieAudios);
  const waitingNode=nodes.find(item=>item.id===resumeAfterId);
  const receiptRetry=waitingNode?.data?.kind==='ai'&&waitingNode.data.config?.identifyReceipt===true&&lead.order_context?.flow_execution?.wait_node_id===resumeAfterId;
  let receiptInput=receiptRetry||waitingNode?.data?.kind==='wait'?lead.order_context?.last_message:'';
  let node=startAtId?nodes.find(item=>item.id===startAtId):receiptRetry?waitingNode:resumeAfterId?nextNode(nodes,edges,resumeAfterId,resumeHandle):(nodes.find(item=>item.data?.kind==='start')||nodes[0]);if(node?.data?.kind==='start')node=nextNode(nodes,edges,node.id);let currentLead=lead;let variables=variablesFor(currentLead,{audios:readyAudios});
  for(let steps=0;node&&steps<50;steps+=1){const kind=node.data?.kind;const config=node.data?.config||{};
    if(kind==='message'){
      const text=render(config.message,variables);
      if(text){
        const claim=await claimPaidMessage(db,currentLead,flow.id,node.id);
        if(claim.stop)return {completed:false,reason:'order_advanced_concurrently'};
        currentLead=claim.lead;
        if(claim.send){
          await sendText(connection,currentLead.phone,text,{retryAmbiguous:!isPaidSiteMusic(currentLead)});
          currentLead=await appendChatMessage(db,currentLead,{direction:'out',type:'text',text});
        }
        variables=variablesFor(currentLead,{audios:readyAudios});
      }
    }
    if(kind==='copyButton'){
      const text=render(config.message||'',variables);
      const label=render(config.buttonLabel||'Copiar',variables);
      const copyText=render(config.copyText||'',variables);
      const {messageId}=await sendCopyButton(connection,currentLead.phone,text,label,copyText);
      const transcript=[text,`[Botão: ${label} — copia o conteúdo configurado]`].filter(Boolean).join('\n\n');
      currentLead=await appendChatMessage(db,currentLead,{id:messageId,direction:'out',type:'text',text:transcript});
      variables=variablesFor(currentLead,{audios:readyAudios});
    }
    if(kind==='menu'){const choices=(Array.isArray(config.choices)?config.choices:[]).filter(item=>String(item?.label||'').trim()).slice(0,10);if(!choices.length)throw new Error('Adicione ao menos uma opção ao card Menu.');const text=render(config.message||'Escolha uma opção:',variables);const renderedChoices=choices.map(item=>({...item,label:render(item.label,variables)}));await sendMenu(connection,currentLead.phone,text,renderedChoices);currentLead=await appendChatMessage(db,currentLead,{direction:'out',type:'text',text:`${text}\n\nOpções:\n${renderedChoices.map((item,index)=>`${index+1}. ${item.label}`).join('\n')}`});const context={...(currentLead.order_context||{}),flow_execution:{flow_id:flow.id,menu_node_id:node.id}};await db.from('leads').update({status:'waiting_response',order_context:context,updated_at:new Date().toISOString()}).eq('id',currentLead.id).eq('owner_id',currentLead.owner_id).eq('connection_id',connection.id);return {waiting:true};}
    if(kind==='wait'){if(config.preMessage)await sendText(connection,currentLead.phone,render(config.preMessage,variables));const context={...(currentLead.order_context||{}),flow_execution:{flow_id:flow.id,wait_node_id:node.id}};await db.from('leads').update({status:'waiting_response',order_context:context,updated_at:new Date().toISOString()}).eq('id',currentLead.id);return {waiting:true};}
    if(kind==='delay'){const resumeAt=new Date(Date.now()+delayMilliseconds(config)).toISOString();const context={...(currentLead.order_context||{}),flow_execution:{flow_id:flow.id,delay_node_id:node.id,resume_at:resumeAt}};await db.from('leads').update({status:'waiting_delay',order_context:context,updated_at:new Date().toISOString()}).eq('id',currentLead.id);return {waiting:true,resume_at:resumeAt};}
    if(kind==='ai'){
      const expectedPixKey=config.identifyReceipt===true?String(config.receiptPixKey||'').trim():'';
      if(config.identifyReceipt===true){
        if(receiptAttachment){
          try{
            const key=(await credentialsFor(db,flow.id,flow.owner_id)).gpt||process.env.OPENAI_API_KEY;
            receiptInput=await readPixReceiptAttachment({attachment:receiptAttachment,config,key,
              download:async id=>uazCall(await tokenForConnection(db,connection),'/message/download',{id,return_base64:true,return_link:false},{retryAmbiguous:false}),
            });
          }catch{receiptInput='';console.warn('[pix receipt] media extraction failed',{lead_id:currentLead.id});}
        }
        const recognized=expectedPixKey
          ? Boolean(receiptAttachment && containsReceiptPixKey(receiptInput,expectedPixKey))
          : recognizePixReceipt(receiptInput);
        if(!recognized){
          const context={...(currentLead.order_context||{}),flow_execution:{flow_id:flow.id,wait_node_id:node.id}};
          const {error}=await db.from('leads').update({order_context:context,status:'waiting_response',updated_at:new Date().toISOString()}).eq('id',currentLead.id).eq('owner_id',flow.owner_id).eq('connection_id',connection.id);
          if(error)throw error;
          if(receiptAttachment||expectedPixKey&&(receiptRetry||receiptInput))await sendText(connection,currentLead.phone,expectedPixKey
            ?'Não encontrei a chave Pix esperada. Envie uma foto nítida ou um PDF com a chave visível, por favor.'
            :'Não consegui reconhecer um comprovante de Pix concluído nesse arquivo. Pode enviar uma foto nítida, um PDF legível ou colar o texto com o valor, o status e o ID End-to-End?');
          return {waiting:true,reason:'waiting_pix_receipt'};
        }
        if(expectedPixKey){
          const context=currentLead.order_context||{};
          const flowData=setAt(context.flow_data,config.saveTo,{pix_key_found:true});
          const saved=await updateLeadSnapshot(db,currentLead,{order_context:{...context,flow_data:flowData}});
          if(!saved)throw new Error('O estado da conversa mudou durante a leitura da chave Pix.');
          currentLead=saved;
          variables=variablesFor(currentLead,{audios:readyAudios});
        }else if(receiptAttachment){
          currentLead={...currentLead,order_context:{...(currentLead.order_context||{}),last_message:receiptInput}};
          variables=variablesFor(currentLead,{audios:readyAudios});
        }
        receiptInput='';
      }
      if(!expectedPixKey){
        const result=await runAi(db,flow,currentLead,connection,node,variables);currentLead=result.lead;variables={...result.variables,kie:{...(result.variables.kie||{}),audios:readyAudios}};
      }
    }
    if(kind==='generateLyric'||kind==='reviseLyric'){
      const context=currentLead.order_context||{};
      const isRevision=kind==='reviseLyric';
      if(!isRevision&&(currentLead.kie_task_id||context.generation?.lyric_hash))throw new Error('Gerar letra: este pedido já iniciou a geração de música.');
      const input=isRevision?lyricRevisionInputs(context,config):lyricInputs(context,config);
      const key=(await credentialsFor(db,flow.id,flow.owner_id)).gpt||process.env.OPENAI_API_KEY;
      const lyric=await (isRevision?reviseLyric:generateLyric)({key,input});
      const updatedContext=isRevision
        ?withRevisedLyric(context,config.saveTo,lyric,{hasKieTask:!!currentLead.kie_task_id})
        :withGeneratedLyric(context,config.saveTo,lyric);
      const saved=await updateStoryLead(db,currentLead,updatedContext);
      if(!saved)throw new Error('Não foi possível salvar a letra antes de continuar.');
      currentLead=saved;
      variables=variablesFor(currentLead,{audios:readyAudios});
    }
    if(kind==='storyAgent'){
      const text=render(config.preMessage||STORY_INVITE,variables);
      await sendText(connection,currentLead.phone,text);
      currentLead=await appendChatMessage(db,currentLead,{direction:'out',type:'text',text});
      const context={...(currentLead.order_context||{}),flow_execution:{flow_id:flow.id,
        story_node_id:node.id,story_run_id:randomUUID(),story_messages:[]}};
      if(!await updateStoryLead(db,currentLead,context,'waiting_response'))throw new Error('Não foi possível iniciar a coleta da história.');
      return {waiting:true,reason:'story_collecting'};
    }
    if(kind==='messageAgent'){const result=await runMessageAgent(db,flow,currentLead,connection,node);currentLead=result.lead;variables={...result.variables,kie:{...(result.variables.kie||{}),audios:readyAudios}};}
    if(kind==='pixCopyPaste'){const result=await runPixCopyPaste(db,flow,currentLead,connection,node,variables);if(result.waiting)return {waiting:true,reason:'payment_required'};currentLead=result.lead;variables={...result.variables,kie:{...(result.variables.kie||{}),audios:readyAudios}};}
    if(kind==='asaasPix'){
      const result=await runAsaasPix(db,flow,currentLead,connection,node,variables);
      if(result.waiting)return {waiting:true,reason:'asaas_payment_required'};
    }
    if(kind==='asaasPaymentConfirmed'){
      if(!hasVerifiedAsaasPayment(currentLead,flow.id)){
        throw new Error('Pagamento confirmado · Asaas: conecte este card depois de Gerar Pix copia e cola · Asaas e aguarde a confirmação do pagamento.');
      }
      const message=render(config.message||'',variables).trim();
      if(message){
        const result=await sendText(connection,currentLead.phone,message);
        const messageId=result?.messages?.[0]?.id||result?.data?.messages?.[0]?.id||result?.messageid||result?.id;
        currentLead=await appendChatMessage(db,currentLead,{id:messageId,direction:'out',type:'text',text:message});
        variables=variablesFor(currentLead,{audios:readyAudios});
      }
    }
    if(kind==='paymentConfirmed'){if(!variables.paid){const context={...(currentLead.order_context||{}),flow_execution:{flow_id:flow.id,payment_node_id:node.id}};await db.from('leads').update({status:'waiting_payment',order_context:context,updated_at:new Date().toISOString()}).eq('id',currentLead.id).eq('owner_id',currentLead.owner_id).eq('connection_id',connection.id);return {waiting:true,reason:'payment_required'};}if(config.message){await sendText(connection,currentLead.phone,render(config.message,variables));}}
    if(kind==='purchaseNotification'){const notice=render(config.message||'Compra Feita',variables).trim()||'Compra Feita';await sendText(connection,PURCHASE_NOTIFICATION_PHONE,notice);}
    if(kind==='condition'){const matched=conditionMatches(config,variables);node=nextNode(nodes,edges,node.id,matched?'true':'false');if(!node)return {completed:false,reason:matched?'condition_true_path_missing':'condition_false_path_missing'};continue;}
    if(kind==='generateRevisedMusic'){
      if(!variables.paid)throw new Error('Música ajustada: confirme o pagamento do pedido antes de gerar.');
      const result=await startRevisedMusic(db,flow,currentLead,node,variables);
      if(result)return result;
    }
    if(kind==='deliverRevisedMusic'){
      if(!variables.paid)throw new Error('Música ajustada: confirme o pagamento do pedido antes de entregar.');
      const sent=await deliverRevisedMusic(db,flow,currentLead,connection,node,variables);
      if(!sent)return {waiting:true,reason:'revision_delivery_already_claimed'};
      currentLead=sent;
      variables=variablesFor(currentLead,{audios:readyAudios});
    }
    if(kind==='kie'){if(readyAudios.length){node=nextNode(nodes,edges,node.id);continue;}if(!variables.paid){await db.from('leads').update({status:'waiting_pix',updated_at:new Date().toISOString()}).eq('id',currentLead.id);return {waiting:true,reason:'payment_required'};}return startKie(db,flow,currentLead,node,variables);}
    if(kind==='lyricVideo'){const result=await startLyricVideo(db,flow,currentLead,node,readyAudios);if(result.waitingLyricVideo)return {waiting:true,reason:'lyric_video_rendering',lyric_video_order_ids:result.lyricVideo?.order_ids||null};currentLead=result.lead;variables=variablesFor(currentLead,{audios:readyAudios});}
    if(kind==='media'){
      const waitsForVideoReceipt=config.mediaType==='video'&&Boolean(nextNode(nodes,edges,node.id));
      currentLead=await sendFlowMedia(db,flow,currentLead,connection,node,variables,{waitForVideoReceipt:waitsForVideoReceipt});
      // Só avançamos quando o webhook oficial confirmar que o vídeo foi
      // enviado. Isso impede que a mensagem do próximo card apareça antes
      // dele na conversa; o webhook retoma a partir deste card exatamente uma
      // vez, mesmo quando chegarem recibos delivered/read adicionais.
      if(waitsForVideoReceipt)return {waiting:true,reason:'media_delivery_receipt',message_id:currentLead.order_context?.flow_execution?.media_message_id||null};
      variables=variablesFor(currentLead,{audios:readyAudios});
    }
    if(kind==='voice'){
      currentLead=await sendFlowVoice(db,flow,currentLead,connection,node);
      variables=variablesFor(currentLead,{audios:readyAudios});
    }
    if(kind==='pdfs'){
      currentLead=await sendFlowPdfs(db,flow,currentLead,connection,node,variables);
      variables=variablesFor(currentLead,{audios:readyAudios});
    }
    if(kind==='deliver'||kind==='previewDeliver'){
      if(!readyAudios.length)return {completed:false,reason:kind==='previewDeliver'?'preview_audio_not_ready':'audio_not_ready'};
      const intro=render(config.intro||(kind==='previewDeliver'?'Sua música está pronta! Vou enviar as duas faixas da sua prévia em áudio.':'Sua música está pronta! Vou enviar as duas faixas em áudio.'),variables);
      currentLead=await deliverAudioTracks(db,currentLead,connection,readyAudios,intro,usesViewOnce(kind,config));
      const followingNode=nextNode(nodes,edges,node.id);
      if(!followingNode){
        await completeLead(db,currentLead,connection,{music_url:JSON.stringify(readyAudios.slice(0,2))});
        return {completed:true,delivered:Math.min(2,readyAudios.length)};
      }
      const {data:updated,error}=await db.from('leads').update({status:'in_progress',music_url:JSON.stringify(readyAudios.slice(0,2)),order_context:{...(currentLead.order_context||{}),flow_execution:null},updated_at:new Date().toISOString()}).eq('id',currentLead.id).eq('owner_id',currentLead.owner_id).eq('connection_id',connection.id).select().single();
      if(error)throw error;
      currentLead=updated;
      variables=variablesFor(currentLead,{audios:readyAudios});
      node=followingNode;
      continue;
    }
    node=nextNode(nodes,edges,node.id);
  }
  if(node)return {completed:false,reason:'flow_step_limit'};
  await completeLead(db,currentLead,connection);
  return {completed:true};
}

async function latestKieTask(db,flow,lead){
  const key=(await credentialsFor(db,flow.id,flow.owner_id)).kie;if(!key)throw new Error('A chave Kie.ai desta conta não está configurada.');
  const response=await fetch(`${String(process.env.KIE_API_BASE_URL||'https://api.kie.ai').replace(/\/$/,'')}/api/v1/generate/record-info?taskId=${encodeURIComponent(lead.kie_task_id||'')}`,{headers:{Authorization:`Bearer ${key}`}});
  const payload=await response.json().catch(()=>({}));if(!response.ok)throw new Error(`Kie.ai: ${response.status} ${payload.msg||'Não foi possível consultar a música.'}`);
  const details=payload.data?.response||payload.data||{};
  const status=payload.data?.status||payload.data?.taskStatus||details.status||payload.status||null;
  const errorCode=details.errorCode??payload.data?.errorCode??payload.errorCode??payload.code??null;
  const errorMessage=details.errorMessage||payload.data?.errorMessage||details.message||payload.msg||payload.message||null;
  console.info('[kie recovery] provider status',{task_id:lead.kie_task_id,api_code:payload.code??null,status,error_code:errorCode,message:errorMessage});
  return {status:String(status||''),audios:audioUrls(payload.data?.response?.sunoData||payload).slice(0,2),errorCode,errorMessage};
}
async function latestKieAudios(db,flow,lead){
  return (await latestKieTask(db,flow,lead)).audios;
}

export async function recoverKieGeneration({db,lead}){
  if(lead.status!=='generating')return {waiting:true,reason:'not_generating'};
  let execution=lead.order_context?.flow_execution;
  if(execution?.revised_music_node_id)return recoverRevisedMusic(db,lead);
  if(!lead.kie_task_id)return {waiting:true,reason:'missing_task_id'};
  const generation=lead.order_context?.generation;
  if((!execution?.flow_id||!execution.kie_node_id) && isPaidSiteMusic(lead)
    && generation?.source_order_id===lead.external_order_id && generation.flow_id && generation.kie_node_id){
    execution={flow_id:generation.flow_id,kie_node_id:generation.kie_node_id};
  }
  const orphaned=!execution?.flow_id||!execution.kie_node_id;
  if(orphaned){
    if(!isPaidSiteMusic(lead)||lead.order_context?.revised_music)return {waiting:true,reason:'invalid_execution'};
    const context=lead.order_context;
    const config=(!execution?.flow_id&&!context.payment_dispatch_flow_id)
      ? await resolveSiteFlowConfig(db,{ownerId:lead.owner_id,connectionId:lead.connection_id,flowField:'payment_generation_flow_id'})
      : null;
    const flowId=execution?.flow_id||context.payment_dispatch_flow_id||config?.payment_generation_flow_id;
    if(!flowId)return {waiting:true,reason:'orphan_flow_unknown'};
    execution={flow_id:flowId};
  }
  const [{data:flow},{data:connection}]=await Promise.all([
    db.from('flows').select('*').eq('id',execution.flow_id).eq('owner_id',lead.owner_id).eq('status','active').maybeSingle(),
    db.from('connections').select('*').eq('id',lead.connection_id).eq('owner_id',lead.owner_id).eq('status','connected').maybeSingle()
  ]);
  if(!flow||!connection)return {waiting:true,reason:'flow_or_connection_unavailable'};
  if(orphaned){
    const kieNodeId=uniqueOriginalKieNode(flow);
    if(!kieNodeId){
      console.warn('[kie recovery] orphan checkpoint has no unambiguous Kie card',{lead_id:lead.id,flow_id:flow.id});
      return {waiting:true,reason:'orphan_kie_node_ambiguous'};
    }
    execution={...execution,kie_node_id:kieNodeId};
  }
  const task=await latestKieTask(db,flow,lead);const audios=task.audios;
  if(orphaned&&(task.status.toUpperCase()!=='SUCCESS'||audios.length!==2))return {waiting:true,reason:'orphan_audio_not_ready'};
  console.info('[kie recovery] task checked',{lead_id:lead.id,task_id:lead.kie_task_id,audio_count:audios.length});
  if(audios.length<2){
    const recovery=lead.order_context?.kie_recovery||{};
    const retryAttempts=Math.max(0,Number(recovery.restart_attempts||0));
    const startedAt=Date.parse(lead.order_context?.generation?.started_at||lead.updated_at||'');
    // Gerações normais costumam concluir em poucos minutos. Após dez minutos
    // sem áudio, tratamos a tarefa como perdida e entramos no mesmo ciclo de
    // recuperação, em vez de manter o cliente em "Gerando música".
    const maxWaitMs=Math.max(5,Number(process.env.KIE_GENERATION_MAX_WAIT_MINUTES||10))*60*1000;
    const timedOut=Number.isFinite(startedAt)&&Date.now()-startedAt>maxWaitMs;
    const providerRejected=[400,413].includes(Number(task.errorCode));
    const failed=KIE_TERMINAL_STATUSES.has(task.status)||providerRejected||task.status==='GENERATE_AUDIO_FAILED'||timedOut;
    if(failed){
      const terminal=KIE_TERMINAL_STATUSES.has(task.status)||providerRejected;
      const failure={...recovery,last_provider_status:task.status||'UNKNOWN',last_error_code:task.errorCode??null,last_error_message:kieFailureMessage(task,timedOut?'A geração excedeu o tempo máximo de espera.':undefined),failed_task_id:lead.kie_task_id,failed_at:new Date().toISOString()};
      if(terminal||retryAttempts>=KIE_RETRY_DELAYS_MS.length){
        const terminalContext={...(lead.order_context||{}),generation:{...(lead.order_context?.generation||{}),failed_at:new Date().toISOString(),error:failure.last_error_message},kie_recovery:{...failure,next_retry_at:null},flow_execution:{...execution,state:'generation_failed'}};
        const {data:stopped,error:stopError}=await db.from('leads').update({status:'generation_failed',order_context:terminalContext,updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('status','generating').eq('kie_task_id',lead.kie_task_id).select().maybeSingle();
        if(stopError)throw stopError;
        if(stopped)console.error('[kie recovery] generation permanently failed',{lead_id:lead.id,task_id:lead.kie_task_id,status:task.status,error_code:task.errorCode});
        return {waiting:false,failed:true,reason:terminal?'kie_permanent_failure':'kie_retry_limit_reached'};
      }
      const nextRetryAt=String(recovery.next_retry_at||'');
      if(!nextRetryAt||Date.parse(nextRetryAt)<=Date.now()){
        if(!nextRetryAt){
          const scheduledContext={...(lead.order_context||{}),kie_recovery:{...failure,next_retry_at:kieRetryAt(retryAttempts)}};
          const {error:scheduleError}=await db.from('leads').update({order_context:scheduledContext,updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('status','generating').eq('kie_task_id',lead.kie_task_id);
          if(scheduleError)throw scheduleError;
          console.warn('[kie recovery] retry scheduled',{lead_id:lead.id,task_id:lead.kie_task_id,attempt:retryAttempts+1,next_retry_at:scheduledContext.kie_recovery.next_retry_at,status:task.status});
          return {waiting:true,reason:'kie_retry_scheduled'};
        }
      const node=(Array.isArray(flow.nodes)?flow.nodes:[]).find(item=>item.id===execution.kie_node_id&&item.data?.kind==='kie');
      if(!node)return {waiting:true,reason:'kie_node_missing'};
      // startKie deliberately claims only an in_progress lead with no task id.
      // The old recovery path called it while the lead was still generating,
      // so it returned generation_already_claimed and no new task was created.
      // Resetting conditionally also prevents concurrent cron runs from
      // submitting the same music twice.
      const restartedContext={...(lead.order_context||{}),kie_recovery:{...failure,restart_attempts:retryAttempts+1,restarted_at:new Date().toISOString(),previous_task_id:lead.kie_task_id,next_retry_at:null}};
      const {data:resetLead,error:resetError}=await db.from('leads').update({status:'in_progress',kie_task_id:null,order_context:restartedContext,updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('status','generating').eq('kie_task_id',lead.kie_task_id).select().maybeSingle();
      if(resetError)throw resetError;
      if(!resetLead)return {waiting:true,reason:'restart_already_claimed'};
      const restartedLead={...resetLead,order_context:restartedContext};
      const restarted=await startKie(db,flow,restartedLead,node,variablesFor(restartedLead));
      console.info('[kie recovery] generation restarted',{lead_id:lead.id,previous_task_id:lead.kie_task_id,new_task_id:restarted.taskId});
      return {waiting:true,restarted:true,taskId:restarted.taskId};
      }
      return {waiting:true,reason:'kie_retry_waiting'};
    }
    return {waiting:true,reason:'kie_not_ready'};
  }
  const claimed=await updateLeadSnapshot(db,lead,{status:'delivering',order_context:{...(lead.order_context||{}),flow_execution:execution,kie_audios:audios}});if(!claimed)return {waiting:true,reason:'already_claimed'};
  try{return await executeFlow({db,flow,lead:claimed,connection,resumeAfterId:execution.kie_node_id,audios});}
  catch(error){await db.from('leads').update({status:'delivery_failed',updated_at:new Date().toISOString()}).eq('id',claimed.id).eq('owner_id',claimed.owner_id).eq('connection_id',connection.id).eq('status','delivering');throw error;}
}

export async function retryKieDelivery({db,flow,lead,connection,assumeFirstTrackDelivered=false}){
  assertExecutionScope(flow,lead,connection);
  if(lead.status!=='delivery_failed')throw new Error('Somente entregas que falharam podem ser reenviadas.');
  const revisedNodeId=lead.order_context?.flow_execution?.revised_delivery_node_id;
  if(revisedNodeId){
    if(!flow.nodes?.some(node=>node.id===revisedNodeId&&node.data?.kind==='deliverRevisedMusic'))throw new Error('O card de entrega ajustada não está mais no fluxo.');
    return executeFlow({db,flow,lead,connection,startAtId:revisedNodeId});
  }
  const audios=await latestKieAudios(db,flow,lead);if(audios.length<2)throw new Error('A Kie.ai ainda não disponibilizou as duas faixas para reenvio.');
  const savedIndexes=Array.isArray(lead.order_context?.delivery?.sent_indexes)?lead.order_context.delivery.sent_indexes:[];const context={...(lead.order_context||{}),kie_audios:audios,delivery:{...(lead.order_context?.delivery||{}),audios,sent_indexes:savedIndexes.length||!assumeFirstTrackDelivered?savedIndexes:[0],intro_sent:lead.order_context?.delivery?.intro_sent||assumeFirstTrackDelivered}};const {data:claimed,error}=await db.from('leads').update({status:'delivering',order_context:context,updated_at:new Date().toISOString()}).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('connection_id',connection.id).eq('status','delivery_failed').select().single();if(error)throw error;
  try{return await executeFlow({db,flow,lead:claimed,connection,resumeAfterId:context.flow_execution?.kie_node_id,audios});}
  catch(error){await db.from('leads').update({status:'delivery_failed',updated_at:new Date().toISOString()}).eq('id',claimed.id).eq('owner_id',claimed.owner_id).eq('connection_id',connection.id).eq('status','delivering');throw error;}
}
