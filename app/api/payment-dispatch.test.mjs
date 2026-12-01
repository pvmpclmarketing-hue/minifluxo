import {test} from 'node:test';
import assert from 'node:assert/strict';
import {claimPaidMessage, isPaidSiteMusic, paymentStartInProgress, uniqueOriginalKieNode, updateLeadSnapshot} from './payment-dispatch.mjs';
import {appendChatMessage} from './chat-history.js';
import {recoverKieGeneration} from './flow-engine.js';
import {encryptSecret} from './connection-secrets.js';

const lead = {
  id:'lead', owner_id:'owner', connection_id:'connection', external_order_id:'order',
  status:'in_progress', updated_at:'2026-11-30T21:00:00.000Z',
  order_context:{paid:true,fulfillment_mode:'generate_music_in_miniflux',sourceOrderId:'order'},
};

function fakeDb(initial=lead){
  let row=structuredClone(initial);
  return {get row(){return structuredClone(row);}, from(table){
    assert.equal(table,'leads');
    const filters=[];
    let patch;
    const read=async()=>({data:filters.every(([k,v])=>row[k]===v)
      ? structuredClone(patch ? (row={...row,...patch}) : row) : null,error:null});
    return {select(){return this;},update(values){patch=values;return this;},
      eq(k,v){filters.push([k,v]);return this;},maybeSingle:read,single:read};
  }};
}

test('10 workers with the same order and card can authorize only one opening',async()=>{
  const db=fakeDb();
  const claims=await Promise.all(Array.from({length:10},()=>claimPaidMessage(db,lead,'flow','opening')));
  assert.equal(claims.filter(c=>c.send).length,1);
  assert.equal((await claimPaidMessage(db,db.row,'flow','opening')).send,false);
  assert.equal((await claimPaidMessage(db,db.row,'flow','following')).send,true);
});

test('a stale payment claim cannot reset a generation that another worker started',async()=>{
  const db=fakeDb();
  assert.ok(await updateLeadSnapshot(db,lead,{status:'generating',kie_task_id:'task'}));
  assert.equal(await updateLeadSnapshot(db,lead,{status:'in_progress',order_context:lead.order_context}),null);
  assert.equal(db.row.kie_task_id,'task');
});

test('a delayed chat write preserves the generation checkpoint and task ID',async()=>{
  const db=fakeDb();
  await updateLeadSnapshot(db,lead,{status:'generating',kie_task_id:'task',
    order_context:{...lead.order_context,flow_execution:{flow_id:'flow',kie_node_id:'kie'}}});
  await appendChatMessage(db,lead,{id:'opening',type:'text',text:'Abertura',direction:'out'});
  assert.deepEqual(db.row.order_context.flow_execution,{flow_id:'flow',kie_node_id:'kie'});
  assert.equal(db.row.kie_task_id,'task');
  assert.equal(db.row.order_context.chat_messages[0].id,'opening');
});

test('legacy recovery requires exact paid order scope and an unambiguous Kie card',()=>{
  const kie={id:'kie',data:{kind:'kie'}};
  const revised={id:'revision',data:{kind:'kieRevised'}};
  assert.equal(isPaidSiteMusic(lead),true);
  assert.equal(isPaidSiteMusic({...lead,external_order_id:'other'}),false);
  assert.equal(uniqueOriginalKieNode({nodes:[kie,revised]}),'kie');
  assert.equal(uniqueOriginalKieNode({nodes:[kie,{...kie,id:'second'}]}),null);
  assert.equal(uniqueOriginalKieNode({nodes:[revised]}),null);
});

test('a freshly started payment is not immediately eligible for a webhook replay',()=>{
  const at=Date.parse(lead.updated_at);
  assert.equal(paymentStartInProgress(lead,at+500),true);
  assert.equal(paymentStartInProgress(lead,at+120_001),false);
});

test('the recovery engine resumes an orphan after Kie and never reaches the opening',async(t)=>{
  t.mock.method(console,'info',()=>{});
  const env={FLOW_SECRETS_KEY:'test-secret-for-payment-recovery',NEXT_PUBLIC_SUPABASE_URL:'https://database.example.test',SUPABASE_SERVICE_ROLE_KEY:'test-service-key',UAZAPI_URL:'https://whatsapp.example.test',AUDIO_SEND_INTERVAL_MS:'1'};
  const originalEnv=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [key,value] of Object.entries(originalEnv)){
      if(value===undefined)delete process.env[key];
      else process.env[key]=value;
    }
  });
  const snapshot={...lead,phone:'5500000000000',status:'generating',kie_task_id:'original-task',
    order_context:{...lead.order_context,delivery:{intro_sent:true}}};
  const state=fakeDb(snapshot);
  const flow={id:'flow',owner_id:'owner',nodes:[
    {id:'start',data:{kind:'start'}},
    {id:'opening',data:{kind:'message',config:{message:'Não reenviar'}}},
    {id:'kie',data:{kind:'kie'}},
    {id:'delivery',data:{kind:'deliver'}},
  ],edges:[{source:'start',target:'opening'},{source:'opening',target:'kie'},{source:'kie',target:'delivery'}]};
  const fixtures={
    connection_flow_configs:{payment_generation_flow_id:'flow'},
    flows:flow,connections:{id:'connection',owner_id:'owner',provider:'uazapi',uazapi_token_cipher:encryptSecret('test-instance')},
    account_credentials:{kie_key_cipher:encryptSecret('test-kie-key')},flow_credentials:null,
  };
  const db={from(table){
    if(table==='leads')return state.from(table);
    assert.ok(Object.hasOwn(fixtures,table));
    return {select(){return this;},eq(){return this;},async maybeSingle(){return {data:fixtures[table],error:null};}};
  }};
  const tracks=['https://example.test/a.mp3','https://example.test/b.mp3'];
  const sent=[];
  const provider=t.mock.method(globalThis,'fetch',async(url,options)=>{
    const request=new URL(url);
    if(request.pathname==='/send/media'){
      const payload=JSON.parse(options.body);
      assert.equal(payload.number,snapshot.phone);
      sent.push(payload.file);
      return Response.json({messages:[{id:`audio-${sent.length}`}]});
    }
    assert.equal(request.pathname,'/api/v1/generate/record-info');
    assert.equal(request.searchParams.get('taskId'),'original-task');
    return Response.json({code:200,data:{status:'SUCCESS',response:{sunoData:tracks.map(audioUrl=>({audioUrl}))}}});
  });
  assert.equal((await recoverKieGeneration({db,lead:snapshot})).completed,true);
  assert.equal(provider.mock.callCount(),3);
  assert.deepEqual(sent,tracks);
  assert.deepEqual(state.row.order_context.delivery.sent_indexes,[0,1]);
  assert.equal(state.row.status,'completed');
  assert.deepEqual(state.row.order_context.kie_audios,tracks);
});
