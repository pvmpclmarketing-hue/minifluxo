import {test} from 'node:test';
import assert from 'node:assert/strict';
import {firstContactCandidate,firstContactOrderKey,firstContactPhoneVariants,inboundFlowFilter,isFirstCustomerMessage} from './inbound-first-contact.mjs';
import {createClient} from '@supabase/supabase-js';

const chatid='5521999991234@s.whatsapp.net';
const candidate=firstContactCandidate({message:{id:'instance:ID',chatid}});
const inbound={id:'instance:ID',chatid,fromMe:false,messageTimestamp:1000};

test('sends valid JSONB to PostgREST, not a PostgreSQL array literal',async()=>{
  const db=createClient('https://test.example.org','example-key',{global:{fetch:async request=>{
    const raw=new URL(request).searchParams.get('nodes');
    assert.equal(raw.slice(0,3),'cs.');
    assert.deepEqual(JSON.parse(raw.slice(3)),[{data:{kind:'start',config:{inboundConnectionId:'connection'}}}]);
    return Response.json([]);
  }}});
  const {error}=await db.from('flows').select('id').contains('nodes',inboundFlowFilter('connection'));
  assert.equal(error,null);
});

test('starts only on the provider-verified first direct inbound message',()=>{
  assert.equal(isFirstCustomerMessage({messages:[inbound]},candidate),true);
  assert.equal(isFirstCustomerMessage({messages:[{...inbound,id:'second',messageTimestamp:1000},inbound]},candidate),true);
  assert.equal(isFirstCustomerMessage({messages:[]},candidate),false);
  assert.equal(isFirstCustomerMessage({messages:[{...inbound,chatid:'other'}]},candidate),false);
  assert.equal(isFirstCustomerMessage({messages:[inbound],pagination:{hasMore:true}},candidate),false);
});

test('replies to purchases, manual messages, or existing inbound chats are not starts',()=>{
  const cases=[
    [inbound,{...inbound,id:'payment',fromMe:true,messageTimestamp:999}],
    [inbound,{...inbound,id:'manual',fromMe:true,messageTimestamp:1001}],
    [inbound,{...inbound,id:'older-inbound',messageTimestamp:999}],
    [{...inbound,quoted:'reply'}],
    [{...inbound,fromMe:true}],
  ];
  for(const messages of cases)assert.equal(isFirstCustomerMessage({messages},candidate),false);
});

test('ignores groups, broadcasts and LID contacts without an actual phone',()=>{
  for(const chatid of ['status@broadcast','1200000000@g.us','12345678@lid']){
    assert.equal(firstContactCandidate({message:{id:'ID',chatid}}),null);
  }
  assert.equal(firstContactCandidate({message:{id:'ID',chatid:'12345678@lid',sender_pn:chatid}}).phone,'5521999991234');
});

test('Brazilian phone variants share the same unique start key and include local lead formats',()=>{
  const mobile='5521999991234';
  const withoutNinth='552199991234';
  assert.equal(firstContactOrderKey('same',mobile),firstContactOrderKey('same',withoutNinth));
  assert.ok(firstContactPhoneVariants(mobile).includes(mobile.slice(2)));
  assert.notEqual(firstContactOrderKey('one',mobile),firstContactOrderKey('two',mobile));
});
