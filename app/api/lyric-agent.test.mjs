import test from 'node:test';
import assert from 'node:assert/strict';
import { generateLyric, lyricInputs, saveWaitReply, withGeneratedLyric } from './lyric-agent.mjs';

test('usa nome coletado no chat e história revisada, preservando os outros campos',()=>{
  const context=saveWaitReply({last_message:'  Ana Luísa  ',story:'A viagem em família',flow_data:{outro:'valor'}},'nome_homenageado');
  assert.deepEqual(lyricInputs(context),{nome_homenageado:'Ana Luísa',historia:'A viagem em família',estilo:null});
  const saved=withGeneratedLyric(context,undefined,'[Refrão]\nAna Luísa');
  assert.equal(saved.flow_data.letra_musica,saved.lyricText);
  assert.equal(saved.flow_data.outro,'valor');
  assert.equal(context.flow_data.letra_musica,undefined);
});

test('aceita campos configuráveis e dados do quiz sem confundir comprador e homenageado',()=>{
  const context={quiz:{honoree:'Bia',story:'História do quiz',style:'MPB'},flow_data:{nome:'Rita',relato:'História do chat'}};
  assert.equal(lyricInputs(context).nome_homenageado,'Bia');
  assert.deepEqual(lyricInputs(context,{honoreeField:'nome',storyField:'relato',style:'Samba'}),{nome_homenageado:'Rita',historia:'História do chat',estilo:'Samba'});
  assert.throws(()=>lyricInputs({buyerName:'Bia',story:'História'}),/nome do homenageado/);
  assert.throws(()=>lyricInputs({quiz:{honoree:'Bia'}}),/história/);
  assert.equal(saveWaitReply(context,'__proto__'),context);
  assert.equal(withGeneratedLyric(context,'letra_final','letra').flow_data.letra_final,'letra');
});

test('envia o briefing à OpenAI e aceita somente uma letra completa',async()=>{
  const input={nome_homenageado:'Bia',historia:'Se conheceram em Recife',estilo:null};
  const result=text=>({ok:true,json:async()=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]})});
  const lyric=await generateLyric({key:'fake',input,fetcher:async(url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    const body=JSON.parse(init.body);
    assert.equal(body.store,false);
    assert.deepEqual(JSON.parse(body.input),input);
    return result('  [Refrão]\nBia  ');
  }});
  assert.equal(lyric,'[Refrão]\nBia');
  await assert.rejects(generateLyric({key:'fake',input,fetcher:async()=>result('')}),/vazia/);
  await assert.rejects(generateLyric({key:'fake',input,fetcher:async()=>result('a'.repeat(5001))}),/5000/);
  await assert.rejects(generateLyric({key:'fake',input,fetcher:async()=>({ok:true,json:async()=>({status:'incomplete'})})}),/incompleta/);
});
