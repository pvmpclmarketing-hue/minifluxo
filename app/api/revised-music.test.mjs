import test from 'node:test';
import assert from 'node:assert/strict';
import { withRevisedLyric } from './lyric-agent.mjs';
import { buildRevisedMusicPayload, pollRevisedKieTask, readyRevisedTracks, requestRevisedKieTask, revisedKieResult, revisedLyrics, revisionRequestMatches } from './revised-music.mjs';

const lyrics='[Verso]\nLúcia, este é o seu lugar';
const audios=['https://example.test/revisao-1.mp3','https://example.test/revisao-2.mp3'];
const clips=audios.map(audio_url=>({audio_url,stream_audio_url:'https://example.test/stream'}));

test('lê o campo salvo pelo card de ajuste e jamais usa a letra original por fallback',()=>{
  const original={lyricText:'Letra original',flow_data:{letra_musica:'Letra original'}};
  assert.throws(()=>revisedLyrics(original),/letra_ajustada/);
  const revised=withRevisedLyric(original,'letra_nova',lyrics,{hasKieTask:true});
  assert.equal(revised.lyricText,original.lyricText);
  const result=revisedLyrics(revised);
  assert.equal(result.field,'letra_nova');
  assert.equal(result.text,lyrics);
  assert.throws(()=>revisedLyrics(revised,'campo_incorreto'),/campo_incorreto/);
  assert.throws(()=>revisedLyrics({flow_data:{letra_ajustada:'a'.repeat(5001)}}),/5000/);
});

test('só disponibiliza as faixas da tarefa, pedido, fluxo e letra ajustada vigentes',()=>{
  const old={kie_audios:['https://example.test/original.mp3'],preview_audios:['https://example.test/previa.mp3'],
    delivery:{sent_indexes:[0,1]},flow_data:{letra_ajustada:lyrics}};
  const lyric=revisedLyrics(old);
  const revision={status:'ready',task_id:'rev-123',flow_id:'fluxo',source_order_id:'pedido',node_id:'gerar',
    lyric_field:lyric.field,lyric_hash:lyric.hash,audios};
  const context={...old,revised_music:revision};
  assert.deepEqual(readyRevisedTracks(old,'fluxo','pedido'),[]);
  assert.deepEqual(readyRevisedTracks(context,'fluxo','pedido'),audios);
  assert.deepEqual(readyRevisedTracks(context,'fluxo','outro-pedido'),[]);
  assert.deepEqual(readyRevisedTracks(context,'outro-fluxo','pedido'),[]);
  assert.deepEqual(readyRevisedTracks({...context,flow_data:{letra_ajustada:'Mudou de novo'}},'fluxo','pedido'),[]);
  assert.deepEqual(readyRevisedTracks({...context,revised_music:{...revision,status:'generating'}},'fluxo','pedido'),[]);
  assert.equal(revisionRequestMatches(revision,{flowId:'fluxo',orderId:'pedido',nodeId:'gerar',field:lyric.field,hash:lyric.hash}),true);
});

test('só aceita conclusão com duas URLs distintas de arquivo; respeita etapas parciais',()=>{
  const notification={code:200,data:{task_id:'rev-123',callbackType:'complete',data:clips}};
  assert.deepEqual(revisedKieResult(notification),{taskId:'rev-123',audios,failed:false,complete:true});
  assert.equal(revisedKieResult({code:200,data:{...notification.data,callbackType:'first'}}).complete,false);
  assert.equal(revisedKieResult({code:200,data:{...notification.data,data:[clips[0],clips[0]]}}).complete,false);
  assert.equal(revisedKieResult({code:500,data:notification.data}).failed,true);
  const polled={code:200,data:{taskId:'rev-123',state:'success',resultJson:JSON.stringify({resultUrls:[...audios,'https://example.test/capa.jpg']})}};
  assert.deepEqual(revisedKieResult(polled).audios,audios);
  assert.equal(revisedKieResult(polled).complete,true);
});

test('envia a revisão à API Kie atual e recupera somente o identificador solicitado',async()=>{
  const payload=buildRevisedMusicPayload({lyrics,model:'V6',style:'MPB',title:'Teste',voice:'f',callbackUrl:'https://example.test/retorno'});
  assert.deepEqual(payload.input,{lyrics,model:'V6',style:'MPB',title:'Teste',vocal_gender:'f',custom_mode:true,instrumental:false});
  const taskId=await requestRevisedKieTask({key:'fake',payload,fetcher:async(url,req)=>{
    assert.match(url,/\/api\/v1\/jobs\/createTask$/);
    assert.deepEqual(JSON.parse(req.body),payload);
    return Response.json({code:200,data:{taskId:'revisao'}});
  }});
  assert.equal(taskId,'revisao');
  await assert.rejects(requestRevisedKieTask({key:'fake',payload,fetcher:async()=>Response.json({code:402})}),/402/);
  const info=await pollRevisedKieTask({key:'fake',taskId,fetcher:async url=>{
    assert.match(url,/\/api\/v1\/jobs\/recordInfo\?taskId=revisao$/);
    return Response.json({code:200,data:{taskId,state:'success',response:{data:clips}}});
  }});
  assert.equal(info.complete,true);
  await assert.rejects(pollRevisedKieTask({key:'fake',taskId,fetcher:async()=>Response.json({code:200,data:{taskId:'original'}})}),/tarefa diferente/);
});
