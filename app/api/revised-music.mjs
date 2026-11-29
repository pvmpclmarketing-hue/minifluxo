import { createHash } from 'node:crypto';
import { flowField, REVISED_LYRIC_FIELD } from './lyric-agent.mjs';

const models = new Set(['V6','V6_MINI','V6_WILD']);
const tidy = value => typeof value === 'string' ? value.trim() : '';
export const revisedLyricsHash = lyric => createHash('sha256').update(lyric).digest('hex');

export function revisedLyrics(context, field) {
  const fieldName=flowField(field)||flowField(context?.revised_lyric_field)||REVISED_LYRIC_FIELD;
  const text=tidy(context?.flow_data?.[fieldName]);
  if(!text)throw new Error(`Música ajustada: salve a letra revisada no campo ${fieldName} antes de gerar.`);
  if(text.length>5000)throw new Error('Música ajustada: a letra excede o limite de 5000 caracteres.');
  return {field:fieldName,text,hash:revisedLyricsHash(text)};
}

export function buildRevisedMusicPayload({lyrics, model, style, voice, title, callbackUrl}) {
  return {
    model:'ai-music-api/generate', callBackUrl:callbackUrl,
    input:{custom_mode:true,instrumental:false,model:models.has(model)?model:'V6',lyrics,
      style:style.slice(0,1000),title:title.slice(0,80),...(['m','f'].includes(voice)?{vocal_gender:voice}:{})},
  };
}

function audioLinks(clips) {
  return [...new Set((Array.isArray(clips)?clips:[]).map(clip=>clip?.audio_url||clip?.audioUrl)
    .filter(link=>typeof link==='string'&&/^https:\/\//i.test(link)))].slice(0,2);
}

export function revisedKieResult(payload) {
  const data=payload?.data||{};
  let result=typeof data.resultJson==='object'&&data.resultJson?data.resultJson:{};
  if(typeof data.resultJson==='string'){
    try{result=JSON.parse(data.resultJson)||{};}catch{}
  }
  const stage=String(data.callbackType||payload?.callbackType||data.state||data.status||payload?.status||'').toLowerCase();
  const failed=['fail','failed','error','generate_audio_failed','sensitive_word_error'].includes(stage)||Number(payload?.code)>=400;
  const audios=[data.data,data.response?.data,data.response?.sunoData,result.data,result.response?.data,result.sunoData]
    .map(audioLinks).find(links=>links.length===2)
    ||audioLinks((Array.isArray(result.resultUrls)?result.resultUrls:[])
      .filter(link=>typeof link==='string'&&/\.(mp3|wav|ogg|m4a|aac)(?:[?#]|$)/i.test(link)).map(audio_url=>({audio_url})));
  return {
    taskId:tidy(data.taskId||data.task_id||payload?.taskId||payload?.task_id),audios,failed,
    complete:!failed&&['complete','success','completed'].includes(stage)&&audios.length===2,
  };
}

export function readyRevisedTracks(context, flowId, orderId) {
  const revision=context?.revised_music;
  if(!revision||revision.status!=='ready'||revision.flow_id!==flowId||revision.source_order_id!==orderId||!revision.task_id)return [];
  const current=tidy(context?.flow_data?.[revision.lyric_field]);
  if(!current||revisedLyricsHash(current)!==revision.lyric_hash)return [];
  return audioLinks((revision.audios||[]).map(audio_url=>({audio_url})));
}

export function revisionRequestMatches(revision,{flowId,orderId,nodeId,field,hash}) {
  return !!revision&&revision.flow_id===flowId&&revision.source_order_id===orderId&&revision.node_id===nodeId&&revision.lyric_field===field&&revision.lyric_hash===hash;
}

const kieUrl=()=>String(process.env.KIE_API_BASE_URL||'https://api.kie.ai').replace(/\/$/,'');

export async function requestRevisedKieTask({key,payload,fetcher=fetch}) {
  const response=await fetcher(`${kieUrl()}/api/v1/jobs/createTask`,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{Authorization:`Bearer ${key}`,'content-type':'application/json'},body:JSON.stringify(payload),
  });
  const result=await response.json().catch(()=>({}));
  const taskId=tidy(result.data?.taskId);
  if(!response.ok||Number(result.code)!==200||!taskId)throw new Error(`Kie.ai não iniciou a música ajustada (código ${Number(result.code)||response.status}).`);
  return taskId;
}

export async function pollRevisedKieTask({key,taskId,fetcher=fetch}) {
  const response=await fetcher(`${kieUrl()}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,{
    headers:{Authorization:`Bearer ${key}`},redirect:'error',signal:AbortSignal.timeout(10000),
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok||Number(result.code)!==200)throw new Error(`Não foi possível consultar a música ajustada na Kie.ai (código ${Number(result.code)||response.status}).`);
  const parsed=revisedKieResult(result);
  if(parsed.taskId!==taskId)throw new Error('A Kie.ai retornou uma tarefa diferente da revisão solicitada.');
  return parsed;
}
