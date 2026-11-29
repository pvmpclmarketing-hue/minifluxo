import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateStory, storyField, STORY_INVITE } from './story-agent.mjs';

const mock = (decision, status = 'completed') => async () => ({
  ok: true,
  json: async () => ({status, output:[{type:'message', content:[{type:'output_text', text:JSON.stringify(decision)}]}]}),
});

test('envia todos os trechos e a última pergunta ao Luna com saída estruturada', async () => {
  const messages=[{text:'A gente se conheceu no colegio.'},{text:'A Vanessa é minha esposa. Pode seguir!'}];
  const lastQuestion='Quer acrescentar algo?';
  const story='Conheci Vanessa no colégio e hoje ela é minha esposa.';
  const result=await evaluateStory({key:'fake',messages,lastQuestion,fetcher:async (url,options)=>{
    assert.equal(url,'https://api.openai.com/v1/responses');
    const body=JSON.parse(options.body);
    assert.equal(body.model,'gpt-6-luna');
    assert.equal(body.store,false);
    assert.equal(body.text.format.strict,true);
    assert.deepEqual(body.text.format.schema.properties.action.enum,['finish']);
    assert.deepEqual(JSON.parse(body.input),{mensagens:messages.map(item=>item.text),ultima_pergunta:lastQuestion});
    return mock({action:'finish',story,question:''})();
  }});
  assert.deepEqual(result,{action:'finish',story});
});

test('aguarda continuação explícita e só aceita uma pergunta concreta', async () => {
  const run=decision=>evaluateStory({ key:'fake',messages:[{text:'Vou mandar mais.'}],fetcher:mock(decision) });
  assert.deepEqual(await run({action:'wait'}),{action:'wait'});
  assert.deepEqual(await run({action:'ask',question:'Como vocês se conheceram?'}),{action:'ask',question:'Como vocês se conheceram?'});
  for(const question of ['Posso seguir com a sua história?','Já terminou?', 'Onde? Quando?']){
    assert.equal((await run({action:'ask',question})).question,'Qual história ou lembrança você mais quer destacar na música?');
  }
});

test('salva uma história suficiente sem pedir confirmação',async()=>{
  const story='Conheci Mariana em um show e dançamos juntos a noite toda.';
  const result=await evaluateStory({key:'fake',messages:[{text:story}],fetcher:async(_,options)=>{
    const body=JSON.parse(options.body);
    assert.match(body.instructions,/assim que houver/);
    assert.doesNotMatch(STORY_INVITE,/terminar|terminou|acabou/);
    return mock({action:'finish',question:'',story})();
  }});
  assert.deepEqual(result,{action:'finish',story});
});

test('após a única pergunta, aproveita a história mesmo se a resposta não acrescentar nada',async()=>{
  const story='Conheci Mariana em um show.';
  const args={key:'fake',lastQuestion:'Que lembrança marcou vocês?',messages:[{text:story},{text:'Não sei.'}]};
  assert.deepEqual(await evaluateStory({...args,fetcher:mock({action:'ask',question:'Pode seguir?',story})}),{action:'finish',story});
  assert.deepEqual(await evaluateStory({...args,fetcher:mock({action:'ask',question:'Outra pergunta?',story:''})}),{action:'wait'});
});

test('não finaliza com história vazia ou resposta truncada', async () => {
  const decision={action:'finish',story:'   ',question:''};
  const input={key:'fake',messages:[{text:'Oi'}]};
  assert.equal((await evaluateStory({...input,fetcher:mock(decision)})).action,'ask');
  await assert.rejects(evaluateStory({...input,fetcher:mock(decision,'incomplete')}),/incompleta/);
});

test('valida o nome do campo de saída', () => {
  assert.equal(storyField('briefing_1'),'briefing_1');
  for(const value of ['__proto__','constructor','quiz.historia','','história'])assert.equal(storyField(value),'historia_musica');
});
