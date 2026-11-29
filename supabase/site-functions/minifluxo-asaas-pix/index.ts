function matches(actual: string | null, expected: string | undefined): boolean {
  if (!actual || !expected || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (request) => {
  if (request.method !== 'POST') return new Response(null, {status:405});
  if (!matches(request.headers.get('x-payment-secret'), Deno.env.get('WHATSENTREGAVEL_PAYMENT_SECRET')) ||
      !matches(request.headers.get('x-integration-key'), Deno.env.get('WHATSENTREGAVEL_INTEGRATION_KEY'))) {
    return new Response(null, {status:401});
  }
  // Nunca emite um QR que o webhook do site não esteja configurado para autenticar.
  const apiKey = Deno.env.get('ASAAS_API_KEY');
  const addressKey = Deno.env.get('ASAAS_PIX_ADDRESS_KEY');
  if (!apiKey || !addressKey || !Deno.env.get('ASAAS_WEBHOOK_TOKEN')) return Response.json({error:'asaas_not_configured'}, {status:503});
  const body = await request.json().catch(() => null);
  if (!body || typeof body.reference !== 'string' || !/^mfpx:[a-f0-9-]{36}:[a-f0-9-]{36}$/i.test(body.reference) ||
      !Number.isInteger(body.amount_cents) || body.amount_cents < 1 || body.amount_cents > 99999999 ||
      !Number.isInteger(body.expiration) || body.expiration < 300 || body.expiration > 3600) {
    return Response.json({error:'invalid_charge'}, {status:422});
  }
  const origin = (Deno.env.get('ASAAS_API_URL') || 'https://api.asaas.com/v3').replace(/\/$/, '');
  try {
    const result = await fetch(`${origin}/pix/qrCodes/static`, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{access_token:apiKey,'content-type':'application/json','user-agent':'MiniFluxo Pix/1.0'},
      body:JSON.stringify({
        addressKey, externalReference:body.reference, description:String(body.description || 'Pagamento do pedido').slice(0,80),
        value:body.amount_cents/100, format:'PAYLOAD', expirationSeconds:body.expiration, allowsMultiplePayments:false,
      }),
    });
    if (!result.ok) {
      console.error('[minifluxo asaas pix] provider rejected request',result.status);
      return Response.json({error:'asaas_rejected_pix'}, {status:502});
    }
    const qr = await result.json();
    if (!qr?.id || !qr?.payload) return Response.json({error:'asaas_invalid_qr'}, {status:502});
    return Response.json({qr_id:qr.id,payload:qr.payload});
  } catch (error) {
    console.error('[minifluxo asaas pix] request failed',error instanceof Error ? error.name : 'unknown');
    return Response.json({error:'asaas_unavailable'}, {status:502});
  }
});
