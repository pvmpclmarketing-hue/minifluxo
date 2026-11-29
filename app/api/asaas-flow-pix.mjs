import { createHmac, timingSafeEqual } from 'node:crypto';

export const ASAAS_SITE_PROJECT = 'mywafaatlssiphxecuej';
export const ASAAS_FLOW_PREFIX = 'mfpx:';
const id = /^[a-zA-Z0-9_-]{1,100}$/;

export function parsePixCents(value) {
  const raw = String(value ?? '').trim();
  const normalized = raw.includes(',') ? raw.replace(/\./g, '').replace(',', '.') : raw;
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(normalized)) return null;
  const [whole,fraction=''] = normalized.split('.');
  const cents = Number(whole)*100 + Number(fraction.padEnd(2,'0'));
  return cents > 0 ? cents : null;
}

export function asaasPixReference(leadId, attemptId) {
  return `${ASAAS_FLOW_PREFIX}${leadId}:${attemptId}`;
}

export function leadIdFromAsaasReference(reference) {
  const match = /^mfpx:([a-f0-9-]{36}):[a-f0-9-]{36}$/i.exec(String(reference || ''));
  return match?.[1] || null;
}

export function asaasPixReceiptMatches(charge, payment) {
  return !!charge && ['pending','paid'].includes(charge.state)
    && payment?.billingType === 'PIX'
    && ['RECEIVED','CONFIRMED'].includes(payment.status)
    && id.test(String(payment.id || ''))
    && charge.qr_id === payment.pixQrCodeId
    && (!payment.externalReference || charge.reference === payment.externalReference)
    && parsePixCents(payment.value) === charge.amount_cents;
}

export function asaasReceiptProof(lead,charge,secret=process.env.PAYMENT_WEBHOOK_SECRET) {
  return createHmac('sha256',secret||'')
    .update(JSON.stringify(['asaas-flow-paid-v1',lead.id,lead.owner_id,charge.flow_id,charge.node_id,charge.reference,charge.qr_id,charge.amount_cents,charge.payment_id]))
    .digest('hex');
}

export function hasVerifiedAsaasPayment(lead,flowId,secret=process.env.PAYMENT_WEBHOOK_SECRET) {
  const context=lead?.order_context;
  const charge=context?.asaas_flow_pix;
  if(!secret||context?.paid!==true||charge?.state!=='paid'||!flowId||charge.flow_id!==flowId||
    !/^[a-f0-9]{64}$/.test(charge.receipt_proof||''))return false;
  return timingSafeEqual(Buffer.from(charge.receipt_proof,'hex'),Buffer.from(asaasReceiptProof(lead,charge,secret),'hex'));
}

export async function createSiteAsaasPix({secret,integrationKey,charge,fetcher=fetch}) {
  if (!secret || !integrationKey) throw new Error('Pix Asaas: conecte a integração do site nesta conta.');
  const response = await fetcher(`https://${ASAAS_SITE_PROJECT}.supabase.co/functions/v1/minifluxo-asaas-pix`, {
    method:'POST',
    redirect:'error',
    signal:AbortSignal.timeout(22000),
    headers:{'content-type':'application/json','x-payment-secret':secret,'x-integration-key':integrationKey},
    body:JSON.stringify({reference:charge.reference,amount_cents:charge.amount_cents,expiration:charge.expiration,description:charge.description}),
  });
  if (!response.ok) throw new Error(`Pix Asaas: serviço do site respondeu HTTP ${response.status}.`);
  const data = await response.json();
  if (!id.test(String(data.qr_id || '')) || typeof data.payload !== 'string' || !/^000201\d/.test(data.payload) || data.payload.length > 1500) {
    throw new Error('Pix Asaas: o serviço não retornou um código Pix válido.');
  }
  return data;
}
