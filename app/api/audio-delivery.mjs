export function usesViewOnce(kind, config) {
  return kind === 'deliver' && config?.viewOnce === true;
}

export function assertAudioDeliveryMode(connection, viewOnce) {
  if (viewOnce && connection?.provider !== 'uazapi') {
    throw new Error('A visualização única de áudio exige uma conexão UazAPI. Troque a conexão ou desative a opção no card Entrega gerada.');
  }
}

export function uazAudioPayload(audioUrl, caption, viewOnce) {
  return {type:'audio',file:audioUrl,text:caption,...(viewOnce ? {viewOnce:true} : {})};
}
