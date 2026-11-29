export async function forwardMiniFluxoAsaasPix(event: {id?: string; event?: string; payment?: {externalReference?: string}}, options: {unmatchedSiteOrder?: boolean} = {}) {
  const baseUrl = Deno.env.get('WHATSENTREGAVEL_URL');
  const secret = Deno.env.get('WHATSENTREGAVEL_PAYMENT_SECRET');
  const integrationKey = Deno.env.get('WHATSENTREGAVEL_INTEGRATION_KEY');
  if (!baseUrl || !secret || !integrationKey) {
    if (options.unmatchedSiteOrder) return;
    throw new Error('MiniFluxo: integração de Pix Asaas indisponível.');
  }
  const result = await fetch(`${baseUrl.replace(/\/$/, '')}/api/webhooks/asaas-flow`, {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
    headers:{'content-type':'application/json','x-payment-secret':secret},
    body:JSON.stringify({...event,integration_key:integrationKey}),
  });
  if (result.status === 404 && options.unmatchedSiteOrder) return;
  if (!result.ok) throw new Error(`MiniFluxo recusou confirmação Asaas do card: HTTP ${result.status}.`);
}
