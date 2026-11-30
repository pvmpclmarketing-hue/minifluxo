// Recognizes the structure of copied receipt text. It does not verify payment.
export function recognizePixReceipt(value) {
  const text=String(value||'').normalize('NFD').replace(/\p{M}/gu,'');
  return /\bpix\b/i.test(text)
    && /\bE\d{8}\d{12}[a-z0-9]{11}\b/i.test(text)
    && /R\$\s*\d[\d.]*,\d{2}\b/i.test(text)
    && /\b(?:concluid[oa]|realizad[oa]|efetivad[oa]|confirmad[oa]|com sucesso)\b/i.test(text)
    && !/\b(?:agendad[oa]|agendamento|pendente|cancelad[oa]|estornad[oa]|nao\s+(?:foi\s+)?(?:realizad[oa]|concluid[oa]|efetivad[oa]|confirmad[oa])|em processamento)\b/i.test(text);
}
