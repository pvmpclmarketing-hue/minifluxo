import { adminClient } from './supabase';
import { tokenForConnection, uazCall } from './uazapi';
import { assertAudioDeliveryMode, uazAudioPayload } from './audio-delivery.mjs';

async function uazMediaFile(mediaUrl,expectedType,label,maxBytes=16*1024*1024){
  const response=await fetch(mediaUrl);if(!response.ok)throw new Error(`Não foi possível baixar a ${label}: ${response.status}`);
  const contentType=response.headers.get('content-type')?.split(';')[0]||'';const bytes=Buffer.from(await response.arrayBuffer());
  if(!bytes.length)throw new Error(`A ${label} está vazia.`);
  if(!contentType.startsWith(`${expectedType}/`))throw new Error(`O arquivo enviado não é uma ${label} válida (${contentType||'tipo desconhecido'}).`);
  if(bytes.length>maxBytes)throw new Error(`A ${label} excede o limite seguro de envio.`);
  return { file:`data:${contentType};base64,${bytes.toString('base64')}`, contentType };
}

function uazPhoneCandidates(phone){
  const normalized=String(phone||'').replace(/\D/g,'');
  // Alguns sites ainda enviam celular brasileiro sem o nono dígito. Mantemos
  // primeiro o número informado e só tentamos a forma móvel quando ela se
  // aplica, sem alterar números internacionais ou telefones fixos longos.
  if(/^55\d{10}$/.test(normalized))return [normalized,`${normalized.slice(0,4)}9${normalized.slice(4)}`];
  return [normalized];
}
async function uazSendWithPhoneFallback(connection,phone,path,payload,options){
  const token=await tokenForConnection(adminClient(),connection);let lastError;
  for(const candidate of uazPhoneCandidates(phone)){
    try{return await uazCall(token,path,{...payload,number:candidate},options);}
    catch(error){
      lastError=error;
      const unavailable=/not on whatsapp|nao esta no whatsapp|não está no whatsapp/i.test(String(error?.message||''));
      if(!unavailable||candidate===uazPhoneCandidates(phone).at(-1))throw error;
      console.warn('[uazapi] retrying Brazilian phone with ninth digit',{original:phone,candidate});
    }
  }
  throw lastError;
}

// A Datafy é um proxy oficial da Meta Cloud API. Ela preserva o mesmo payload
// de mensagens, mas autentica com seu próprio token e usa outra URL base.
// Mantemos o fallback nativo da Meta para instalações que não usam a Datafy.
function officialWhatsAppConfig(){
  const datafyToken=String(process.env.DATAFY_API_TOKEN||'').trim();
  if(datafyToken)return {
    name:'Datafy',
    baseUrl:String(process.env.DATAFY_API_BASE_URL||'https://cloud.datafyapi.com.br/v1').replace(/\/$/,''),
    token:datafyToken,
    phoneNumberId:String(process.env.DATAFY_PHONE_NUMBER_ID||process.env.META_PHONE_NUMBER_ID||'').trim(),
  };
  return {
    name:'Meta',
    baseUrl:`https://graph.facebook.com/${process.env.META_API_VERSION||'v22.0'}`,
    token:String(process.env.META_ACCESS_TOKEN||'').trim(),
    phoneNumberId:String(process.env.META_PHONE_NUMBER_ID||'').trim(),
  };
}
async function sendOfficialWhatsApp(payload){
  const config=officialWhatsAppConfig();
  if(!config.token||!config.phoneNumberId)throw new Error(`Configure o token e o Phone Number ID da ${config.name}.`);
  const response=await fetch(`${config.baseUrl}/${encodeURIComponent(config.phoneNumberId)}/messages`,{method:'POST',headers:{Authorization:`Bearer ${config.token}`,'Content-Type':'application/json'},body:JSON.stringify(payload)});
  if(!response.ok)throw new Error(`${config.name}: ${response.status} ${await response.text()}`);
  return response.json();
}

export async function sendText(connection,phone,text,options){
  if(!connection)throw new Error('Conecte um WhatsApp antes de iniciar atendimentos.');
  if(connection.provider==='meta')return sendOfficialWhatsApp({messaging_product:'whatsapp',to:phone,type:'text',text:{body:text}});
  return uazSendWithPhoneFallback(connection,phone,'/send/text',{text},options);
}
export async function sendTemplate(connection,phone,name='flow',languageCode='en',bodyParameters=[]){
  if(!connection)throw new Error('Conecte um WhatsApp antes de enviar o template.');
  if(connection.provider!=='meta')throw new Error('Templates aprovados só estão disponíveis na API oficial.');
  const parameters=(Array.isArray(bodyParameters)?bodyParameters:[]).map(value=>({type:'text',text:String(value??'')}));
  return sendOfficialWhatsApp({messaging_product:'whatsapp',to:phone,type:'template',template:{name:String(name),language:{code:String(languageCode)},...(parameters.length?{components:[{type:'body',parameters}]}:{})}});
}
export async function sendMenu(connection,phone,text,choices){
  if(!connection)throw new Error('Conecte um WhatsApp antes de enviar o menu.');
  // A API oficial permite até três botões de resposta rápida. Para menus
  // maiores, usamos a lista nativa (até dez linhas), preservando o mesmo ID
  // estável que o webhook usa para seguir a saída correta do canvas.
  const options=(Array.isArray(choices)?choices:[]).slice(0,10).map((choice,index)=>({label:String(choice?.label||'').trim(),id:`menu-option-${index}`})).filter(choice=>choice.label);
  if(!options.length)throw new Error('Adicione ao menos uma opção ao card Menu.');
  if(connection.provider==='meta'){
    if(options.length<=3){
      return sendOfficialWhatsApp({messaging_product:'whatsapp',to:phone,type:'interactive',interactive:{type:'button',body:{text},action:{buttons:options.map(option=>({type:'reply',reply:{id:option.id,title:option.label.slice(0,20)}}))}}});
    }
    return sendOfficialWhatsApp({messaging_product:'whatsapp',to:phone,type:'interactive',interactive:{type:'list',body:{text},action:{button:'Ver opções',sections:[{title:'Opções',rows:options.map(option=>({id:option.id,title:option.label.slice(0,24)}))}]}}});
  }
  if(options.length<=3)return uazSendWithPhoneFallback(connection,phone,'/send/menu',{type:'button',text,choices:options.map(option=>`${option.label}|${option.id}`)});
  return uazSendWithPhoneFallback(connection,phone,'/send/menu',{type:'list',text,listButton:'Ver opções',choices:['[Opções]',...options.map(option=>`${option.label.slice(0,24)}|${option.id}`)]});
}
export async function sendPixCopyButton(connection,phone,code,amount){
  if(!connection)throw new Error('Conecte um WhatsApp antes de enviar o Pix.');
  const text=`Seu Pix de R$ ${amount} está pronto. Toque em *Copiar código Pix* e cole no aplicativo do seu banco para pagar.`;
  // A API oficial não expõe botão nativo de cópia. Enviamos somente o payload
  // EMV em uma mensagem isolada para o WhatsApp exibir a ação de copiar e
  // evitar que o cliente copie qualquer texto explicativo por engano.
  if(connection.provider==='meta')return sendText(connection,phone,String(code||''));
  // A UazAPI transforma copy: em ação nativa de copiar no WhatsApp.
  return uazSendWithPhoneFallback(connection,phone,'/send/menu',{type:'button',text,choices:[`Copiar código Pix|copy:${code}`],footerText:'Pagamento seguro via Pix'});
}
export async function sendCopyButton(connection,phone,text,label,copyText){
  if(!connection)throw new Error('Conecte um WhatsApp antes de enviar o botão de cópia.');
  const buttonLabel=String(label||'Copiar').trim().slice(0,20);
  const value=String(copyText||'');
  if(!buttonLabel||!value.trim())throw new Error('Preencha o texto do botão e o conteúdo a copiar.');
  if(connection.provider==='meta')throw new Error('O botão nativo de copiar conteúdo personalizado está disponível somente pela conexão UazAPI. A API Oficial da Meta limita o botão de cópia a modelos específicos de autenticação/oferta.');
  const body=String(text||'').trim();
  if(!body)throw new Error('Preencha o texto que aparece acima do botão de copiar.');
  if(/[|\r\n]/.test(buttonLabel)||/[|\r\n]/.test(value))throw new Error('O botão de cópia da UazAPI aceita conteúdo em uma linha, sem o separador |.');
  const result=await uazSendWithPhoneFallback(connection,phone,'/send/menu',{type:'button',text:body,choices:[`${buttonLabel}|copy:${value}`],async:false});
  const message=[result?.data?.message,result?.message,result?.data,result].find(item=>item&&typeof item==='object');
  const status=String(message?.status||result?.status||'').trim().toLowerCase();
  const messageId=message?.messageid||message?.messageId||message?.key?.id||result?.messageid||result?.messageId;
  if(result?.success===false||result?.error||message?.error||!messageId||['failed','error','canceled','cancelled','queued','pending'].includes(status)){
    throw new Error('A UazAPI não confirmou o envio do menu de cópia. O fluxo não avançou para o próximo card.');
  }
  return {messageId};
}
export async function sendAudio(connection,phone,audioUrl,caption='',{viewOnce=false}={}){
  if(!connection)throw new Error('Conecte um WhatsApp antes de enviar o áudio.');
  assertAudioDeliveryMode(connection,viewOnce);
  if(connection.provider==='meta')return sendOfficialWhatsApp({messaging_product:'whatsapp',to:phone,type:'audio',audio:{link:audioUrl}});
  // A UazAPI aceita URL HTTPS. Repassar a URL assinada evita transformar
  // vídeos e áudios grandes em JSON base64, que pode ser recusado pelo
  // provedor como payload inválido.
  if(!/^https:\/\//i.test(String(audioUrl)))throw new Error('A URL do áudio precisa ser HTTPS.');
  return uazSendWithPhoneFallback(connection,phone,'/send/media',uazAudioPayload(audioUrl,caption,viewOnce));
}

export async function sendVoiceNote(connection,phone,audioUrl){
  if(!connection)throw new Error('Conecte um WhatsApp antes de enviar a mensagem de voz.');
  if(!/^https:\/\//i.test(String(audioUrl)))throw new Error('A URL do áudio precisa ser HTTPS.');
  if(connection.provider==='meta')return sendOfficialWhatsApp({messaging_product:'whatsapp',to:phone,type:'audio',audio:{link:audioUrl}});
  return uazSendWithPhoneFallback(connection,phone,'/send/media',{type:'ptt',file:audioUrl});
}

export async function sendMedia(connection,phone,type,mediaUrl,caption='',filename=''){
  if(!connection)throw new Error('Conecte um WhatsApp antes de enviar a mídia.');
  if(!['image','video','document'].includes(type))throw new Error('Tipo de mídia inválido.');
  if(connection.provider==='meta'){
    return sendOfficialWhatsApp({messaging_product:'whatsapp',to:phone,type,[type]:{link:mediaUrl,...(caption?{caption}:{}),...(type==='document'&&filename?{filename}:{})}});
  }
  if(!/^https:\/\//i.test(String(mediaUrl)))throw new Error('A URL da mídia precisa ser HTTPS.');
  return uazSendWithPhoneFallback(connection,phone,'/send/media',{type,file:mediaUrl,text:caption,...(type==='document'&&filename?{docName:filename}:{})});
}
