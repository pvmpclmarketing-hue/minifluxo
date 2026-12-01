export const PAYMENT_START_GRACE_MS = 120_000;

export function isPaidSiteMusic(lead) {
  const c = lead?.order_context;
  return Boolean(c?.paid === true && c.fulfillment_mode === 'generate_music_in_miniflux'
    && lead.external_order_id && c.sourceOrderId === lead.external_order_id);
}

export function paymentStartInProgress(lead, now = Date.now()) {
  return lead.status === 'in_progress' && lead.order_context?.paid === true
    && Date.parse(lead.updated_at) > now - PAYMENT_START_GRACE_MS;
}

// Compare the version read before doing work; a stale writer must not replace
// order_context (including the Kie checkpoint) after a different worker wins.
export async function updateLeadSnapshot(db, lead, values) {
  const updated_at = new Date(Math.max(Date.now(), Date.parse(lead.updated_at) + 1)).toISOString();
  const {data, error} = await db.from('leads').update({...values, updated_at})
    .eq('id', lead.id).eq('owner_id', lead.owner_id)
    .eq('status', lead.status)
    .eq('updated_at', lead.updated_at).select().maybeSingle();
  if (error) throw error;
  return data;
}

export function uniqueOriginalKieNode(flow) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const candidates = nodes.filter(node => node.data?.kind === 'kie');
  return candidates.length === 1 ? candidates[0].id : null;
}

export async function claimPaidMessage(db, lead, flowId, nodeId) {
  if (!isPaidSiteMusic(lead)) return {lead, send: true};
  const key = JSON.stringify([flowId, nodeId]);
  let current = lead;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (!current || current.external_order_id !== lead.external_order_id
      || current.connection_id !== lead.connection_id || current.status !== lead.status) {
      return {lead: current, send: false, stop: true};
    }
    const context = current.order_context;
    const claims = context.paid_message_claims || {};
    if (Object.hasOwn(claims, key)) return {lead: current, send: false};
    const at = new Date().toISOString();
    const claimed = await updateLeadSnapshot(db, current, {updated_at: at, order_context: {
      ...context, paid_message_claims: {...claims, [key]: at},
    }});
    if (claimed) return {lead: claimed, send: true};
    const {data, error} = await db.from('leads').select('*')
      .eq('id', lead.id).eq('owner_id', lead.owner_id).maybeSingle();
    if (error) throw error;
    current = data;
  }
  throw new Error('Não foi possível reservar o card de mensagem.');
}
