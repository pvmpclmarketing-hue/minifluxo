import test from 'node:test';
import assert from 'node:assert/strict';
import { asaasPixReceiptMatches, asaasPixReference, asaasReceiptProof, createSiteAsaasPix, hasVerifiedAsaasPayment, leadIdFromAsaasReference, parsePixCents } from './asaas-flow-pix.mjs';

const lead='8b722980-ae56-4fe8-95bf-520daa783be0';
const reference=asaasPixReference(lead,'97b72b50-eb51-41dc-98a4-27e7e93f6a58');
const charge={state:'pending',qr_id:'qr_1',amount_cents:1990,reference,expiration:1800,description:'Teste'};
const payment={id:'pay_1',billingType:'PIX',status:'RECEIVED',pixQrCodeId:charge.qr_id,value:19.9,externalReference:reference};

test('interpreta o valor em centavos, sem arredondar preços inválidos',()=>{
  assert.equal(parsePixCents('19,90'),1990);
  assert.equal(parsePixCents('1.299,90'),129990);
  for(const invalid of ['19.999','1e2','0','-1','Infinity',''])assert.equal(parsePixCents(invalid),null);
});

test('só aplica uma confirmação Asaas que corresponde ao QR, referência, valor e status',()=>{
  assert.equal(leadIdFromAsaasReference(reference),lead);
  assert.equal(leadIdFromAsaasReference(lead),null);
  assert.equal(asaasPixReceiptMatches(charge,payment),true);
  assert.equal(asaasPixReceiptMatches(charge,{...payment,externalReference:null}),true);
  for(const patch of [{pixQrCodeId:'outro'}, {externalReference:'outra'}, {value:19}, {status:'PENDING'}, {billingType:'BOLETO'}, {id:null}]){
    assert.equal(asaasPixReceiptMatches(charge,{...payment,...patch}),false);
  }
  assert.equal(asaasPixReceiptMatches({...charge,state:'creating'},payment),false);
});

test('emite Pix usando a função do site com autorização interna e valida o retorno',async()=>{
  const base={charge,secret:'dummy',integrationKey:'dummy-account'};
  const payload='00020126580014BR.GOV.BCB.PIX';
  const result=await createSiteAsaasPix({...base,fetcher:async(url,request)=>{
    assert.match(url,/supabase\.co\/functions\/v1\/minifluxo-asaas-pix$/);
    assert.equal(request.redirect,'error');
    assert.equal(request.headers['x-payment-secret'],'dummy');
    assert.equal(request.headers['x-integration-key'],'dummy-account');
    assert.deepEqual(JSON.parse(request.body),{reference,amount_cents:1990,expiration:1800,description:'Teste'});
    return Response.json({qr_id:'qr_1',payload});
  }});
  assert.equal(result.payload,payload);
  await assert.rejects(createSiteAsaasPix({...base,fetcher:async()=>Response.json({qr_id:'qr_1',payload:'inválido'})}),/código Pix válido/);
  await assert.rejects(createSiteAsaasPix({...base,fetcher:async()=>new Response(null,{status:503})}),/HTTP 503/);
});

test('o card de confirmação só libera um comprovante assinado deste lead, conta e fluxo',()=>{
  const identity={id:lead,owner_id:'conta'};
  const paid={...charge,state:'paid',flow_id:'fluxo-a',node_id:'gerar-pix',payment_id:payment.id};
  const secret='teste-local';
  paid.receipt_proof=asaasReceiptProof(identity,paid,secret);
  const item={...identity,order_context:{paid:true,asaas_flow_pix:paid}};
  assert.equal(hasVerifiedAsaasPayment(item,'fluxo-a',secret),true);
  assert.equal(hasVerifiedAsaasPayment(item,'fluxo-b',secret),false);
  assert.equal(hasVerifiedAsaasPayment(item,'fluxo-a',''),false);
  assert.equal(hasVerifiedAsaasPayment(item,'fluxo-a','outra-chave'),false);
  assert.equal(hasVerifiedAsaasPayment({...item,id:'outro-lead'},'fluxo-a',secret),false);
  assert.equal(hasVerifiedAsaasPayment({...item,owner_id:'outra-conta'},'fluxo-a',secret),false);
  assert.equal(hasVerifiedAsaasPayment({...item,order_context:{paid:true,payment_provider:'efi'}},'fluxo-a',secret),false);
  assert.equal(hasVerifiedAsaasPayment({...item,order_context:{paid:true,asaas_flow_pix:{...paid,state:'pending'}}},'fluxo-a',secret),false);
  assert.equal(hasVerifiedAsaasPayment({...item,order_context:{paid:true,asaas_flow_pix:{...paid,amount_cents:100}}},'fluxo-a',secret),false);
});
