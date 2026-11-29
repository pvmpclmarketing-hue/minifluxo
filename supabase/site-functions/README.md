# Pix Asaas do MiniFluxo

Estas duas funções usam os segredos já configurados no projeto Supabase
`sitemusica`: `ASAAS_API_KEY`, `ASAAS_PIX_ADDRESS_KEY`, `ASAAS_WEBHOOK_TOKEN`,
`WHATSENTREGAVEL_URL`, `WHATSENTREGAVEL_INTEGRATION_KEY` e
`WHATSENTREGAVEL_PAYMENT_SECRET`. Não copie a chave Asaas para a Vercel.

- Publique o MiniFluxo com `POST /api/webhooks/asaas-flow`.
- Preserve a versão ativa de `asaas-webhook` e seus arquivos compartilhados.
  Adicione `asaas-flow-relay.ts` em `_shared`. Depois de validar o token e
  gravar o evento, encaminhe pagamentos com referência `mfpx:` para
  `forwardMiniFluxoAsaasPix` e retorne, sem processá-los como pedidos do site.
  Se não houver referência, procure primeiro um pedido do site pelo
  `pixQrCodeId`; só encaminhe se não houver pedido e o token for válido.
- Publique `minifluxo-asaas-pix/index.ts` como função `minifluxo-asaas-pix`.
  A autenticação é feita pela função com as duas credenciais internas;
  não há JWT de navegador.

O card guarda o QR antes de enviar a mensagem. A confirmação exige o mesmo
QR, valor e, quando presente, referência. O registro do pagamento é gravado
antes de qualquer ação no WhatsApp. Se a mesma conexão estiver indisponível,
o cron tenta retomar o card quando ela voltar.
