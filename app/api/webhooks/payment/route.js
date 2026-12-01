import { NextResponse } from 'next/server';
import { adminClient } from '../../supabase';
import { sendTemplate, sendText } from '../../provider';
import { executeFlow } from '../../flow-engine';
import { resolveSiteDispatchConnection, resolveSiteFlowConfig } from '../../site-connection';
import { appendChatMessage } from '../../chat-history';
import { paymentTemplate } from '../../whatsapp-templates';
import { paymentStartInProgress, updateLeadSnapshot } from '../../payment-dispatch.mjs';

function urlsFrom(value, result = new Set()) {
  if (!value) return result;
  if (Array.isArray(value)) {
    value.forEach((item) => urlsFrom(item, result));
    return result;
  }
  if (typeof value === 'string') {
    value.split(/[\s,]+/).filter((item) => /^https?:\/\//i.test(item)).forEach((item) => result.add(item));
    return result;
  }
  if (typeof value === 'object') Object.values(value).forEach((item) => urlsFrom(item, result));
  return result;
}

function previewAudios(body) {
  const candidates = [
    body.preview_audios, body.previewAudios, body.preview_audio_urls, body.previewAudioUrls,
    body.audio_urls, body.audioUrls, body.tracks,
    body.preview?.audios, body.preview?.audio_urls, body.preview?.audioUrls,
    body.quiz?.preview_audio_urls, body.quiz?.previewAudios,
    body.music?.audios, body.music?.audio_urls, body.music?.audioUrls,
    body.kie?.audios, body.kie?.audio_urls, body.kie?.audioUrls,
  ];
  return [...urlsFrom(candidates)].slice(0, 2);
}

function fulfillmentMode(body) {
  return body.fulfillment?.mode || body.quiz?.fulfillment_mode || null;
}

export async function POST(request) {
  let stage = 'authorization';
  try {
    if (!process.env.PAYMENT_WEBHOOK_SECRET || request.headers.get('x-payment-secret') !== process.env.PAYMENT_WEBHOOK_SECRET) return new NextResponse(null, { status: 401 });
    stage = 'payload_validation';
    const body = await request.json();
    if (body.event !== 'PAYMENT_APPROVED') return NextResponse.json({ received: true, ignored: true });
    const orderId = body.order_id || body.orderId || null;
    if (!body.customer?.name || !body.customer?.phone) {
      console.warn('[payment webhook] rejected missing customer', { order_id: orderId, has_name: Boolean(body.customer?.name), has_phone: Boolean(body.customer?.phone) });
      return NextResponse.json({ error: 'customer.name e customer.phone sao obrigatorios.' }, { status: 400 });
    }
    const mode = fulfillmentMode(body);
    if (!['deliver_existing_preview_audio', 'generate_music_in_miniflux'].includes(mode)) {
      console.warn('[payment webhook] rejected invalid fulfillment mode', { order_id: orderId, mode: mode || null });
      return NextResponse.json({ error: 'fulfillment.mode deve ser deliver_existing_preview_audio ou generate_music_in_miniflux.' }, { status: 400 });
    }
    if (!orderId) {
      console.warn('[payment webhook] rejected missing order id', { mode });
      return NextResponse.json({ error: 'order_id e obrigatorio para evitar disparos duplicados.' }, { status: 400 });
    }

    stage = 'connection_resolution';
    const db = adminClient();
    const connection = await resolveSiteDispatchConnection(db, { integrationKey: body.integration_key, connectionId: body.connection_id });
    if (!connection) {
      console.warn('[payment webhook] rejected invalid integration', { order_id: orderId, has_integration_key: Boolean(body.integration_key), has_connection_id: Boolean(body.connection_id) });
      return NextResponse.json({ error: 'Informe uma integration_key valida.' }, { status: 400 });
    }
    stage = 'flow_configuration';
    const flowField = mode === 'deliver_existing_preview_audio' ? 'payment_preview_flow_id' : 'payment_generation_flow_id';
    const config = await resolveSiteFlowConfig(db, { ownerId: connection.owner_id, connectionId: connection.id, flowField });
    if (config && config.owner_id !== connection.owner_id) return NextResponse.json({ error: 'A configuração não pertence à conta desta conexão.' }, { status: 403 });
    const flowId = config?.[flowField];
    if (!flowId) return NextResponse.json({ error: mode === 'deliver_existing_preview_audio' ? 'Nenhum fluxo de pagamento com prévia pronta está configurado para esta conexão.' : 'Nenhum fluxo de pagamento sem prévia está configurado para esta conexão.' }, { status: 404 });
    const { data: flow, error: flowError } = await db.from('flows').select('id,owner_id').eq('id', flowId).eq('owner_id', config.owner_id).single();
    if (flowError || !flow) return NextResponse.json({ error: 'Fluxo configurado nao encontrado.' }, { status: 404 });

    const phone = String(body.customer.phone).replace(/\D/g, '');
    const previewTracks = previewAudios(body);
    if (mode === 'deliver_existing_preview_audio' && previewTracks.length !== 2) return NextResponse.json({ error: 'A entrega da previa exige exatamente duas URLs em preview.audios.' }, { status: 422 });
    const audios = mode === 'deliver_existing_preview_audio' ? previewTracks : [];
    const lyricText = body.lyric_text || body.lyricText || body.quiz?.lyric_text || body.quiz?.lyricText || body.quiz?.lyrics || body.custom_fields?.lyric_text || body.custom_fields?.lyricText || null;
    const musicRequest = body.music_request || body.custom_fields?.story || body.custom_fields?.music_style || body.story || lyricText || null;
    if (mode === 'generate_music_in_miniflux' && !lyricText) {
      console.warn('[payment webhook] rejected missing lyric text', { order_id: orderId, has_quiz: Boolean(body.quiz), quiz_keys: body.quiz && typeof body.quiz === 'object' ? Object.keys(body.quiz) : [] });
      return NextResponse.json({ error: 'lyric_text e obrigatorio para gerar a musica no WhatsEntregavel.' }, { status: 400 });
    }
    const orderContext = {
      quiz: body.quiz || body.custom_fields?.quiz || {},
      story: body.story || '',
      lyricText: lyricText || '',
      paid: true,
      sourceOrderId: orderId,
      idempotency_key: body.idempotency_key || `payment:${orderId}`,
      fulfillment_mode: mode,
      payment_dispatch_flow_id: flowId,
      preview_audios: audios,
      preview_task_id: body.preview?.task_id || body.preview?.taskId || body.kie_task_id || null,
    };
    // A geração só passa a ser "generating" depois que a Kie devolve um taskId.
    // Antes disso o pedido pode ser reenviado com segurança caso uma etapa falhe.
    const leadValues = { name: body.customer.name, phone, music_request: musicRequest, status: 'in_progress', connection_id: connection.id, provider: connection.provider, order_context: orderContext, updated_at: new Date().toISOString() };
    let lead;
    let resumeAfterId = null;
    let promotedFromRemarketing = false;
    stage = 'idempotency_check';
    if (orderContext.sourceOrderId) {
      const { data: existing, error: lookupError } = await db.from('leads').select('*').eq('owner_id', flow.owner_id).eq('external_order_id', orderContext.sourceOrderId).maybeSingle();
      if (lookupError) throw lookupError;
      if (existing) {
        const execution = existing.order_context?.flow_execution || {};
        // Remarketing representa somente um Pix ainda não pago. Assim que o
        // pagamento original é confirmado, este mesmo pedido é promovido para
        // a execução normal: cancela a agenda de remarketing, remove qualquer
        // checkpoint daquele fluxo e inicia a entrega desde o primeiro card.
        // `source` cobre leads antigos, e `origin` cobre os registros atuais.
        const isRemarketingLead = existing.source === 'site_remarketing' || existing.order_context?.remarketing?.origin === 'site_unpaid_pix';
        const pendingRemarketing = isRemarketingLead && !existing.order_context?.paid && !existing.kie_task_id && !existing.music_url;
        if (pendingRemarketing) {
          promotedFromRemarketing = true;
          leadValues.order_context = {
            ...(existing.order_context || {}),
            ...orderContext,
            paid: true,
            remarketing: { ...(existing.order_context?.remarketing || {}), state: 'cancelled_by_payment', cancelled_by_original_payment_at: new Date().toISOString() },
            flow_execution: null,
          };
        } else if ((execution.payment_node_id && existing.status === 'waiting_payment') || (execution.kie_node_id && existing.status === 'waiting_pix')) {
          resumeAfterId = execution.payment_node_id || execution.kie_node_id;
          leadValues.order_context = { ...(existing.order_context || {}), ...orderContext, paid: true, flow_execution: { flow_id: flow.id, ...(execution.payment_node_id ? { payment_node_id: execution.payment_node_id } : { kie_node_id: execution.kie_node_id }) } };
        }
        const isWaiting = Boolean(execution.wait_node_id || execution.delay_node_id || execution.kie_node_id || (execution.payment_node_id && !resumeAfterId));
        const retryable = !existing.kie_task_id && !isWaiting && !paymentStartInProgress(existing) && ['new', 'in_progress', 'failed', 'error'].includes(existing.status);
        // Um lead de remarketing existe antes da compra. O pagamento original
        // precisa convertê-lo para o fluxo de entrega, mesmo que ele esteja
        // aguardando uma resposta no menu de remarketing; tratá-lo como
        // duplicado deixa uma venda confirmada sem música e sem disparo.
        if (!pendingRemarketing && !resumeAfterId && !retryable) return NextResponse.json({ received: true, duplicate: true, execution_id: existing.id, status: existing.status });
        const values = { ...leadValues, order_context: { ...(existing.order_context || {}), ...leadValues.order_context }, ...(pendingRemarketing ? { source: 'payment' } : {}) };
        lead = await updateLeadSnapshot(db, existing, values);
        if (!lead) {
          // Return a retryable response: a concurrent remarketing/chat update
          // may have won without processing the paid event.
          return NextResponse.json({ error: 'Estado do pedido mudou; tente novamente.' }, { status: 409 });
        }
      }
    }
    stage = 'create_lead';
    if (!lead) {
      const { data, error } = await db.from('leads').insert({ owner_id: flow.owner_id, source: 'payment', external_order_id: orderContext.sourceOrderId, ...leadValues }).select().single();
      // Dois webhooks iguais podem chegar no mesmo milissegundo. A restrição
      // única do banco é a autoridade; em conflito, reutilizamos a execução
      // que venceu a corrida em vez de criar uma segunda música para o pedido.
      if (error?.code === '23505' && orderContext.sourceOrderId) {
        const { data: concurrent, error: concurrentError } = await db.from('leads').select('*').eq('owner_id', flow.owner_id).eq('external_order_id', orderContext.sourceOrderId).maybeSingle();
        if (concurrentError || !concurrent) throw concurrentError || error;
        return NextResponse.json({ received: true, duplicate: true, execution_id: concurrent.id, status: concurrent.status });
      }
      if (error) throw error;
      lead = data;
    }
    stage = 'execute_flow';
    if (connection.status === 'connected') {
      const { data: executionFlow } = await db.from('flows').select('*').eq('id', flowId).eq('owner_id', config.owner_id).maybeSingle();
      if (executionFlow?.status === 'active') {
        // A API oficial só permite mídia livre dentro da janela de 24 horas.
        // O template aprovado reabre a conversa e o webhook retoma o fluxo
        // após a primeira resposta do cliente.
        if (connection.provider === 'meta') {
          const template = paymentTemplate();
          const templateResult = await sendTemplate(connection, phone, template.name, template.language);
          const templateMessageId = String(templateResult?.messages?.[0]?.id || templateResult?.data?.messages?.[0]?.id || `template-${Date.now()}`);
          const templateLead = await appendChatMessage(db, lead, { id: templateMessageId, direction: 'out', type: 'text', text: 'Olá! Tudo bem? 😊\n\nPosso enviar sua música? Me responda que já inicio o processo!' });
          const { error: gateError } = await db.from('leads').update({
            status: 'waiting_response',
            order_context: {
              ...(templateLead.order_context || {}),
              // Se o cliente não responder ao primeiro template, o cron envia
              // o template de recuperação aprovado após o intervalo definido.
              // Guardar este instante evita qualquer envio duplicado.
              reengagement: { ...(templateLead.order_context?.reengagement || {}), initial_template_sent_at: new Date().toISOString() },
              // Quando este pagamento está retomando um card já existente,
              // preserve o checkpoint. A resposta ao template da Meta deve
              // avançar dali, sem voltar ao início e duplicar música/cartões.
              flow_execution: {
                flow_id: flowId,
                reengagement_template: true,
                template_message_id: templateMessageId,
                ...(resumeAfterId ? { payment_node_id: resumeAfterId } : {}),
              },
            },
            updated_at: new Date().toISOString(),
          }).eq('id', templateLead.id).eq('owner_id', templateLead.owner_id).eq('connection_id', connection.id);
          if (gateError) throw gateError;
          return NextResponse.json({ received: true, execution_id: lead.id, flow_id: flowId, waiting_for_template_reply: true });
        }
        const result = await executeFlow({ db, flow: executionFlow, lead, connection, audios, resumeAfterId });
        console.info('[payment webhook] flow execution finished', { lead_id: lead.id, result });
      }
      else await sendText(connection, phone, `Pagamento confirmado, ${body.customer.name}! Sua musica entrou na fila de criacao.`);
    }
    return NextResponse.json({ received: true, execution_id: lead.id, flow_id: flowId, fulfillment_mode: mode, preview_tracks: audios.length, promoted_from_remarketing: promotedFromRemarketing });
  } catch (error) {
    console.error('[payment webhook] failed', { stage, error: error?.message || String(error) });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
