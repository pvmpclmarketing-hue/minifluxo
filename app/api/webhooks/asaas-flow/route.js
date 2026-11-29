import { after, NextResponse } from 'next/server';
import { adminClient } from '../../supabase';
import { asaasPixReceiptMatches, asaasReceiptProof, leadIdFromAsaasReference } from '../../asaas-flow-pix.mjs';
import { relaySecretMatches, resumeAsaasFlowPayment } from '../../asaas-flow-resume';

export async function POST(request) {
  if(!relaySecretMatches(request.headers.get('x-payment-secret')))return new NextResponse(null,{status:401});
  let body;
  try { body=await request.json(); } catch { return NextResponse.json({error:'JSON inválido'},{status:400}); }
  const payment=body?.payment;
  const leadId=leadIdFromAsaasReference(payment?.externalReference);
  if(!['PAYMENT_RECEIVED','PAYMENT_CONFIRMED'].includes(body?.event)||
     !/^[a-zA-Z0-9_-]{1,100}$/.test(payment?.pixQrCodeId||'')||
     (payment.externalReference&&!leadId))return NextResponse.json({received:true,ignored:true});
  const db=adminClient();
  try {
    const {data:integration,error:integrationError}=await db.from('site_integrations').select('owner_id')
      .eq('integration_key',body.integration_key).maybeSingle();
    if(integrationError)throw integrationError;
    if(!integration)return new NextResponse(null,{status:403});
    let lookup=db.from('leads').select('*').eq('owner_id',integration.owner_id).eq('order_context->asaas_flow_pix->>qr_id',payment.pixQrCodeId);
    if(leadId)lookup=lookup.eq('id',leadId);
    const {data:lead,error}=await lookup.maybeSingle();
    if(error)throw error;
    const context=lead?.order_context||{};
    const charge=context.asaas_flow_pix;
    if(!asaasPixReceiptMatches(charge,payment))return NextResponse.json({received:true,ignored:true});
    if(charge.state==='paid')return NextResponse.json({received:true,duplicate:true});
    const execution=context.flow_execution||{};
    if(!['waiting_payment','timed_out'].includes(lead.status)||execution.asaas_pix_node_id!==charge.node_id||execution.flow_id!==charge.flow_id){
      return NextResponse.json({received:true,ignored:true});
    }
    const now=new Date().toISOString();
    const paid={...charge,state:'paid',paid_at:now,payment_id:payment.id};
    paid.receipt_proof=asaasReceiptProof(lead,paid);
    const orderId=lead.external_order_id||charge.reference;
    const flowData={...context.flow_data,[charge.save_to]:{...context.flow_data?.[charge.save_to],status:'paid',paid_at:now,payment_id:payment.id}};
    const {data:confirmed,error:saveError}=await db.from('leads').update({
      external_order_id:orderId,status:'waiting_payment',updated_at:now,
      order_context:{...context,paid:true,sourceOrderId:orderId,asaas_flow_pix:paid,flow_data:flowData},
    }).eq('id',lead.id).eq('owner_id',lead.owner_id).eq('status',lead.status).eq('updated_at',lead.updated_at).select().maybeSingle();
    if(saveError)throw saveError;
    if(!confirmed)return NextResponse.json({received:false,retry:true},{status:503});
    after(async()=>{
      try { await resumeAsaasFlowPayment(db,confirmed); }
      catch(error) { console.error('[asaas flow] paid; resume failed',{leadId:confirmed.id,error:error.message}); }
    });
    return NextResponse.json({received:true,paid:true,queued:true});
  } catch(error) {
    console.error('[asaas flow webhook]',error.message);
    return NextResponse.json({received:false},{status:500});
  }
}
