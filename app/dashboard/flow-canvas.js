'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { addEdge, Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, useEdgesState, useNodesState } from '@xyflow/react';
import { createBrowserClient } from '@supabase/ssr';
import '@xyflow/react/dist/style.css';
import styles from './flow-canvas.module.css';

const blocks = {
  start: { label:'Entrada', icon:'1', tone:'violet', description:'Inicio do fluxo', config:{ trigger:'manual' } },
  message: { label:'Mensagem', icon:'M', tone:'blue', description:'Envia texto no WhatsApp', config:{ message:'Ola, recebi seu pedido. Envie o comprovante do Pix para continuar.' } },
  wait: { label:'Aguardar resposta', icon:'W', tone:'orange', description:'So continua quando o cliente responder', config:{ field:'comprovante', preMessage:'' } },
  storyAgent: { label:'Agente de história', icon:'✎', tone:'purple', description:'Reúne a história do lead e só avança quando ela estiver completa', config:{ saveTo:'historia_musica', preMessage:'' } },
  generateLyric: { label:'Gerar letra da música', icon:'♫', tone:'purple', description:'Combina o nome e a história e salva a letra sem enviá-la ao lead', config:{ honoreeField:'nome_homenageado', storyField:'historia_musica', saveTo:'letra_musica', style:'' } },
  reviseLyric: { label:'Ajustar letra da música', icon:'♫', tone:'purple', description:'Aplica o pedido de alteração à letra e salva sem mandar mensagem', config:{ lyricField:'', changeField:'alteracao', saveTo:'letra_ajustada' } },
  delay: { label:'Delay estrategico', icon:'T', tone:'orange', description:'Espera um tempo e segue automaticamente', config:{ duration:5, unit:'minutos' } },
  ai: { label:'Bloco de IA', icon:'IA', tone:'green', description:'Analisa dados e comprovantes', config:{ model:'gpt-4.1-mini', prompt:'Responda ao cliente com clareza e cordialidade.', saveTo:'ai.response', autoSend:true, understandImage:true, understandPdf:true, identifyReceipt:true } },
  menu: { label:'Menu', icon:'≡', tone:'purple', description:'Mostra opções e segue conforme a escolha', config:{ message:'Escolha uma opção:', choices:[{label:'Opção 1'},{label:'Opção 2'}], saveTo:'menu.escolha', otherPath:true } },
  messageAgent: { label:'Agente de mensagens', icon:'3x', tone:'purple', description:'Cria e envia 3 mensagens personalizadas', config:{ model:'gpt-5.4-mini', saveTo:'mensagens_personalizadas', intro:'Aqui estão as 3 versões das suas mensagens. Escolha a que mais combina com você e copie para enviar junto da música:' } },
  pixCopyPaste: { label:'Gerar PIX copia e cola', icon:'PIX', tone:'emerald', description:'Gera uma cobrança Efi e envia o código Pix', config:{ amount:'49.90', expiration:3600, description:'Pagamento do pedido', saveTo:'pix' } },
  asaasPix: { label:'Gerar Pix copia e cola · Asaas', icon:'PIX', tone:'emerald', description:'Usa o Asaas do site e espera o pagamento para continuar', config:{ amount:'', expiration:1800, description:'Pagamento do pedido', saveTo:'pix_asaas' } },
  asaasPaymentConfirmed: { label:'Pagamento confirmado · Asaas', icon:'✓', tone:'emerald', description:'Confere o Pix Asaas do fluxo e envia uma confirmação opcional', config:{ message:'' } },
  paymentConfirmed: { label:'Pagamento confirmado', icon:'✓', tone:'emerald', description:'Só continua depois da confirmação do pagamento', config:{ message:'Pagamento confirmado. Vou continuar seu pedido.' } },
  purchaseNotification: { label:'Avisar compra feita', icon:'!', tone:'yellow', description:'Envia um aviso para o seu WhatsApp', config:{ message:'Compra Feita' } },
  kie: { label:'Gerar musica', icon:'K', tone:'pink', description:'Envia pedido para Kie.ai', config:{ model:'Suno V5', style:'', instrumental:false, credential:'Chave do fluxo' } },
  generateRevisedMusic: { label:'Gerar música com letra ajustada', icon:'K', tone:'pink', description:'Cria duas novas faixas na Kie com a letra revisada', config:{ model:'V6', style:'', lyricField:'' } },
  lyricVideo: { label:'Gerar 2 lyric videos', icon:'▶', tone:'pink', description:'Cria e entrega as duas versões completas da música', config:{ introText:'' } },
  media: { label:'Enviar foto ou vídeo', icon:'▣', tone:'yellow', description:'Envia uma mídia pelo WhatsApp', config:{ mediaUrl:'', mediaType:'', fileName:'', caption:'', saveTo:'media' } },
  voice: { label:'Enviar áudio como voz', icon:'♫', tone:'teal', description:'Envia um áudio como mensagem de voz gravada', config:{ audioUrl:'', fileName:'', saveTo:'voice' } },
  pdfs: { label:'Enviar PDFs', icon:'PDF', tone:'yellow', description:'Envia até 5 documentos PDF em sequência', config:{ documents:[], caption:'', saveTo:'pdfs' } },
  copyButton: { label:'Texto com botão de copiar', icon:'⧉', tone:'teal', description:'Mostra um texto e um botão que copia o conteúdo', config:{ message:'', buttonLabel:'Copiar', copyText:'' } },
  condition: { label:'Condicional', icon:'?', tone:'cyan', description:'Direciona conforme uma regra', config:{ field:'pix.validado', operator:'igual a', value:'true', match:'all' } },
  deliver: { label:'Entrega gerada', icon:'OK', tone:'teal', description:'Envia as 2 musicas geradas no fluxo', config:{ intro:'Sua musica esta pronta! Vou enviar as duas faixas em audio.', tracks:2, viewOnce:false } },
  deliverRevisedMusic: { label:'Entregar música ajustada', icon:'OK', tone:'teal', description:'Envia somente as duas faixas da revisão', config:{ intro:'Sua música ajustada ficou pronta! Aqui estão as duas versões.', viewOnce:false } },
  previewDeliver: { label:'Enviar musica da previa', icon:'PV', tone:'teal', description:'Entrega a musica que o cliente ouviu no site', config:{ intro:'Sua musica esta pronta! Vou enviar as duas faixas da sua previa em audio.', tracks:2 } }
};

const initialNodes = [
  ['entry','start',40,170], ['message','message',320,170], ['check','ai',610,170], ['music','kie',900,170], ['deliver','deliver',1190,170]
].map(([id,kind,x,y]) => makeNode(kind,{x,y},id));
const initialEdges = [['entry','message'],['message','check'],['check','music'],['music','deliver']].map(([source,target]) => edge(source,target));

function edge(source,target) { return { id:`${source}-${target}-${Date.now()}`, source, target, type:'smoothstep', animated:true, markerEnd:{type:MarkerType.ArrowClosed}, style:{stroke:'#8470d9',strokeWidth:2} }; }
function makeNode(kind, position, id=`${kind}-${Date.now()}-${Math.random().toString(36).slice(2,6)}`) {
  const block=blocks[kind] || blocks.message;
  return { id, type:'builderNode', position, data:{ kind, title:block.label, icon:block.icon, tone:block.tone, description:block.description, config:{...block.config} } };
}

function FlowNode({ data }) {
  return <div className={`${styles.node} ${styles[data.tone] || ''}`}>
    <Handle type="target" position={Position.Left}/>
    <div className={styles.nodeTop}>
      <span>{data.icon}</span><em>{data.kind === 'start' ? 'INICIO' : 'ETAPA'}</em>
      <div className={styles.actions}>
        <button className="nodrag" title="Editar" onClick={(e)=>{e.stopPropagation();data.onEdit?.();}}>Edit</button>
        <button className="nodrag" title="Clonar" onClick={(e)=>{e.stopPropagation();data.onClone?.();}}>Clone</button>
        <button className="nodrag" title="Excluir" onClick={(e)=>{e.stopPropagation();data.onDelete?.();}}>X</button>
      </div>
    </div>
    <b>{data.title}</b><small>{summary(data)}</small>
    {data.kind==='menu'?<div className={styles.menuOptions}>{(data.config?.choices||[]).map((choice,index)=><div key={`${choice.label}-${index}`}><span>{index+1}. {choice.label||`Opção ${index+1}`}</span><Handle id={`option-${index}`} type="source" position={Position.Right}/></div>)}{data.config?.otherPath!==false&&<div className={styles.menuOther}><span>Outra resposta</span><Handle id="other" type="source" position={Position.Right}/></div>}</div>:data.kind==='condition'?<><label className={`${styles.branch} ${styles.branchYes}`}>SIM</label><Handle id="true" type="source" position={Position.Right} style={{top:'42%'}}/><label className={`${styles.branch} ${styles.branchNo}`}>NAO</label><Handle id="false" type="source" position={Position.Right} style={{top:'72%'}}/></>:<Handle type="source" position={Position.Right}/>}
  </div>;
}
function summary(data) {
  const c=data.config || {};
  if(data.kind==='message') return c.message || data.description;
  if(data.kind==='deliver') return c.viewOnce===true?'2 faixas · visualização única':`Entrega ${c.tracks || 2} faixas MP3 como audio`;
  if(data.kind==='previewDeliver') return 'Envia as duas faixas da previa do site';
  if(data.kind==='ai') return `Modelo: ${c.model || 'GPT'}${c.identifyReceipt ? ' | confere Pix' : ''}`;
  if(data.kind==='messageAgent') return 'Envia 3 versões: emocional, natural e surpresa';
  if(data.kind==='menu') return `${(c.choices||[]).length} opções para o cliente escolher`;
  if(data.kind==='pixCopyPaste') return `PIX de R$ ${c.amount || '0,00'} | copia e cola`;
  if(data.kind==='asaasPix') return c.amount?`Asaas · R$ ${c.amount} · aguarda pagamento`:'Asaas · configure o valor';
  if(data.kind==='asaasPaymentConfirmed') return String(c.message||'').trim()?'Valida o Pix Asaas e envia confirmação':'Só prossegue com Pix Asaas confirmado';
  if(data.kind==='paymentConfirmed') return 'Aguarda webhook de pagamento aprovado';
  if(data.kind==='purchaseNotification') return `Envia “${c.message || 'Compra Feita'}” para +55 22 99895-1446`;
  if(data.kind==='kie') return `Modelo: ${c.model || 'Suno'} | briefing do site`;
  if(data.kind==='generateRevisedMusic') return `Suno ${c.model||'V6'} · letra ajustada`;
  if(data.kind==='deliverRevisedMusic') return c.viewOnce===true?'2 faixas ajustadas · visualização única':'Entrega 2 faixas ajustadas';
  if(data.kind==='lyricVideo') return '2 faixas Kie completas | fundo romântico | letra sincronizada';
  if(data.kind==='media') return c.fileName ? `${c.mediaType==='video'?'Vídeo':'Foto'}: ${c.fileName}` : 'Carregue uma foto ou vídeo para enviar';
  if(data.kind==='voice') return c.fileName ? `Áudio de voz: ${c.fileName}` : 'Carregue um áudio OGG/Opus para enviar como voz';
  if(data.kind==='pdfs') return `${(c.documents||[]).length}/5 PDFs configurados`;
  if(data.kind==='copyButton') return c.buttonLabel ? `Botão “${c.buttonLabel}”` : 'Configure o conteúdo do botão';
  if(data.kind==='wait') return `Espera resposta | salva: ${c.field || '-'}`;
  if(data.kind==='storyAgent') return `GPT-6 Luna | salva: ${c.saveTo || 'historia_musica'}`;
  if(data.kind==='generateLyric') return `GPT-6 Luna | salva: ${c.saveTo || 'letra_musica'}`;
  if(data.kind==='reviseLyric') return `GPT-6 Luna | salva: ${c.saveTo || 'letra_ajustada'}`;
  if(data.kind==='delay') {
    const duration=Number(c.duration)||5;
    const unit=c.unit||'minutos';
    const unitLabel=unit==='segundos'?(duration===1?'segundo':'segundos'):unit==='minutos'?(duration===1?'minuto':'minutos'):unit==='horas'?(duration===1?'hora':'horas'):(duration===1?'dia':'dias');
    return `Segue apos ${duration} ${unitLabel}`;
  }
  if(data.kind==='condition') return `${c.field || 'campo'} ${c.operator || '='} ${c.value || ''}`;
  return c.message || data.description;
}
const nodeTypes = { builderNode: FlowNode };

function Toggle({label, checked, onChange, hint}) { return <label className={styles.toggle}><span><b>{label}</b>{hint && <small>{hint}</small>}</span><input type="checkbox" checked={!!checked} onChange={e=>onChange(e.target.checked)}/><i/></label>; }
function Field({label, children}) { return <label className={styles.field}><b>{label}</b>{children}</label>; }

function ConfigModal({ node, credentials, onClose, onSave }) {
  const [config,setConfig]=useState(node.data.config || {}); const [apiKey,setApiKey]=useState(''); const [uploading,setUploading]=useState(false); const [uploadError,setUploadError]=useState(''); const kind=node.data.kind;
  const set=(key,value)=>setConfig(old=>({...old,[key]:value}));
  const browserClient=()=>createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,{auth:{persistSession:true,autoRefreshToken:true}});
  async function uploadMedia(file){
    if(!file?.size)return;
    if(!['image/jpeg','image/png','video/mp4'].includes(file.type))return setUploadError('Use JPG, PNG ou vídeo MP4.');
    const maxBytes=file.type==='video/mp4'?70*1024*1024:5*1024*1024;
    if(file.size>maxBytes)return setUploadError(file.type==='video/mp4'?'O vídeo deve ter no máximo 70 MB para envio pelo WhatsApp.':'A imagem deve ter no máximo 5 MB para envio pelo WhatsApp.');
    setUploading(true);setUploadError('');
    try{
      const response=await fetch('/api/flow-assets',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({contentType:file.type,size:file.size})});
      const prepared=await response.json();if(!response.ok)throw new Error(prepared.error||'Não foi possível preparar o upload.');
      const {error}=await browserClient().storage.from('video-inputs').uploadToSignedUrl(prepared.path,prepared.token,file);if(error)throw error;
      setConfig(old=>({...old,mediaUrl:`storage://video-inputs/${prepared.path}`,mediaType:prepared.mediaType,fileName:file.name}));
    }catch(error){setUploadError(error instanceof Error?error.message:'Não foi possível enviar o arquivo.');}
    finally{setUploading(false);}
  }
  async function uploadVoice(file){
    if(!file?.size)return;
    if(file.type!=='audio/ogg'||!file.name.toLowerCase().endsWith('.ogg'))return setUploadError('Use um arquivo .ogg com codec Opus para enviar como mensagem de voz.');
    if(file.size>16*1024*1024)return setUploadError('O áudio deve ter no máximo 16 MB.');
    setUploading(true);setUploadError('');
    try{
      const response=await fetch('/api/flow-assets',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({contentType:file.type,size:file.size})});
      const prepared=await response.json();if(!response.ok)throw new Error(prepared.error||'Não foi possível preparar o upload.');
      const {error}=await browserClient().storage.from('video-inputs').uploadToSignedUrl(prepared.path,prepared.token,file);if(error)throw error;
      setConfig(old=>({...old,audioUrl:`storage://video-inputs/${prepared.path}`,fileName:file.name}));
    }catch(error){setUploadError(error instanceof Error?error.message:'Não foi possível enviar o arquivo.');}
    finally{setUploading(false);}
  }
  async function uploadPdfFiles(files){
    const selected=Array.from(files||[]);
    if(!selected.length)return;
    if((config.documents||[]).length+selected.length>5)return setUploadError('Este card aceita no máximo 5 PDFs.');
    if(selected.some(file=>file.type!=='application/pdf'||!file.name.toLowerCase().endsWith('.pdf')))return setUploadError('Selecione somente arquivos PDF.');
    if(selected.some(file=>file.size>25*1024*1024))return setUploadError('Cada PDF deve ter no máximo 25 MB.');
    setUploading(true);setUploadError('');
    try{
      const uploaded=[];
      for(const file of selected){
        const response=await fetch('/api/flow-assets',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({contentType:file.type,size:file.size})});
        const prepared=await response.json();if(!response.ok)throw new Error(prepared.error||'Não foi possível preparar o upload.');
        const {error}=await browserClient().storage.from('video-inputs').uploadToSignedUrl(prepared.path,prepared.token,file);if(error)throw error;
        uploaded.push({url:`storage://video-inputs/${prepared.path}`,fileName:file.name});
      }
      setConfig(old=>({...old,documents:[...(old.documents||[]),...uploaded]}));
    }catch(error){setUploadError(error instanceof Error?error.message:'Não foi possível enviar os PDFs.');}
    finally{setUploading(false);}
  }
  return <div className={styles.backdrop} onMouseDown={onClose}><section className={styles.modal} onMouseDown={e=>e.stopPropagation()}><header><span className={styles[node.data.tone]}>{node.data.icon}</span><div><h3>Editar {node.data.title}</h3><p>Configure esta etapa do fluxo.</p></div><button onClick={onClose}>X</button></header><div className={styles.modalBody}>
    {kind==='message' && <Field label="Conteudo da mensagem"><textarea value={config.message||''} onChange={e=>set('message',e.target.value)} placeholder="Use variaveis como {nome} ou {kie.audio_url}"/></Field>}
    {kind==='copyButton' && <><p className={styles.note}>O botão de copiar conteúdo personalizado funciona na conexão UazAPI. A API Oficial da Meta não oferece esse botão em mensagens comuns; nesse caso o fluxo informará o erro em vez de enviar algo diferente do configurado.</p><Field label="Texto acima do botão"><textarea value={config.message||''} onChange={e=>set('message',e.target.value)} placeholder="Ex.: Aqui está seu código. Toque no botão para copiar:"/></Field><Field label="Texto do botão"><input value={config.buttonLabel||''} maxLength="20" onChange={e=>set('buttonLabel',e.target.value)} placeholder="Copiar código"/></Field><Field label="Conteúdo que o botão copia"><textarea value={config.copyText||''} onChange={e=>set('copyText',e.target.value)} placeholder="O texto que será copiado para a área de transferência"/></Field><p className={styles.note}>Você pode usar variáveis do fluxo, por exemplo <code>{'{nome}'}</code> ou <code>{'{flow_data.pix.copia_e_cola}'}</code>.</p></>}
    {kind==='deliver' && <><p className={styles.note}>A Kie.ai gera duas faixas. Esta etapa envia cada arquivo MP3 separadamente como áudio do WhatsApp.</p><Field label="Mensagem antes dos áudios"><textarea value={config.intro||''} onChange={e=>set('intro',e.target.value)} placeholder="Sua música está pronta!"/></Field><Field label="Quantidade de faixas"><input value="2 faixas (fixo - retorno da Kie.ai)" disabled/></Field><label><input type="checkbox" checked={config.viewOnce===true} onChange={e=>set('viewOnce',e.target.checked)}/> Enviar como visualização única</label><p className={styles.note}>Somente com a UazAPI. Cada faixa poderá ser aberta uma vez. Se o fluxo usar a API oficial, desative a opção para entregar os áudios normalmente.</p></>}
    {kind==='previewDeliver' && <><p className={styles.note}>Este bloco nao gera musica. Ele entrega exatamente as duas faixas que o cliente ouviu na previa do site, recebidas no webhook de pagamento em <code>preview.audios</code>.</p><Field label="Mensagem antes dos audios"><textarea value={config.intro||''} onChange={e=>set('intro',e.target.value)} placeholder="Sua musica esta pronta!"/></Field><Field label="Quantidade de faixas"><input value="2 faixas da previa (fixo)" disabled/></Field></>}
    {kind==='wait' && <><p className={styles.note}>O fluxo fica parado nesta etapa e so segue quando o cliente enviar uma nova resposta pelo WhatsApp.</p><Field label="Campo para salvar a resposta"><input value={config.field||''} onChange={e=>set('field',e.target.value)} placeholder="comprovante"/></Field><Field label="Mensagem antes de aguardar"><textarea value={config.preMessage||''} onChange={e=>set('preMessage',e.target.value)}/></Field></>}
    {kind==='delay' && <><p className={styles.note}>O fluxo prossegue sozinho depois do período escolhido. A execução pode ocorrer com até cerca de 1 minuto adicional.</p><div className={styles.two}><Field label="Tempo"><input type="number" min="1" value={config.duration||5} onChange={e=>set('duration',Number(e.target.value))}/></Field><Field label="Unidade"><select value={config.unit||'minutos'} onChange={e=>set('unit',e.target.value)}><option value="segundos">Segundos</option><option value="minutos">Minutos</option><option value="horas">Horas</option><option value="dias">Dias</option></select></Field></div></>}
    {kind==='storyAgent' && <><p className={styles.note}>O GPT-6 Luna reúne as mensagens de texto, decide quando já tem material suficiente e faz no máximo uma pergunta de complemento. Não exige que o lead confirme que terminou. Não compõe a letra.</p><Field label="Convite inicial (opcional)"><textarea value={config.preMessage||''} onChange={e=>set('preMessage',e.target.value)} placeholder="Me conta a história que você quer transformar em música?"/></Field><Field label="Campo para salvar a história"><input value={config.saveTo??'historia_musica'} maxLength={64} onChange={e=>set('saveTo',e.target.value)} placeholder="historia_musica"/></Field><p className={styles.note}>Use letras sem acento, números e sublinhado. A história também fica disponível em <code>{'{story}'}</code>.</p><Field label={credentials.gptConfigured?'Nova chave GPT (opcional)':'Chave GPT (se ainda não cadastrada)'}><input type="password" value={apiKey} onChange={e=>setApiKey(e.target.value)} autoComplete="new-password"/></Field></>}
    {kind==='ai' && <><div className={styles.two}><Field label="Modelo"><select value={config.model||'gpt-4.1-mini'} onChange={e=>set('model',e.target.value)}><option>gpt-4.1-mini</option><option>gpt-4.1</option><option>gpt-5-mini</option></select></Field><Field label="Credencial"><select value={config.credential||'Chave do fluxo'} onChange={e=>set('credential',e.target.value)}><option>Chave do fluxo</option><option>OPENAI_API_KEY global</option></select></Field></div><Field label={`Chave API GPT ${credentials.gptConfigured ? '(ja cadastrada - digite somente para trocar)' : ''}`}><input type="password" value={apiKey} onChange={e=>setApiKey(e.target.value)} placeholder={credentials.gptConfigured?'Nova chave opcional':'sk-...'} autoComplete="new-password"/></Field><p className={styles.note}>A chave e enviada criptografada para o servidor e nao aparece novamente no canvas.</p><Field label="Prompt / instrucao"><textarea value={config.prompt||''} onChange={e=>set('prompt',e.target.value)} placeholder="Explique o que a IA deve analisar"/></Field><Field label="Campo para salvar a resposta"><input value={config.saveTo||''} onChange={e=>set('saveTo',e.target.value)} placeholder="ai.response"/></Field><Toggle label="Enviar resposta automaticamente" checked={config.autoSend} onChange={v=>set('autoSend',v)}/><Toggle label="Entender imagem" checked={config.understandImage} onChange={v=>set('understandImage',v)} hint="Necessario para analisar comprovantes."/><Toggle label="Entender PDF" checked={config.understandPdf} onChange={v=>set('understandPdf',v)}/><Toggle label="Identificar comprovante Pix" checked={config.identifyReceipt} onChange={v=>set('identifyReceipt',v)} hint="Extrai dados do comprovante recebido."/></>}
    {kind==='menu' && <><p className={styles.note}>Na API Oficial, até 3 opções aparecem como botões; de 4 a 10, o WhatsApp mostra uma lista nativa. A escolha segue pela saída correspondente no canvas.</p><Field label="Texto do menu"><textarea value={config.message||''} onChange={e=>set('message',e.target.value)} placeholder="Escolha uma opção:"/></Field><Field label="Opções (até 10)"><div className={styles.menuEditor}>{(config.choices||[]).map((choice,index)=><div key={index}><input value={choice.label||''} maxLength="24" onChange={e=>set('choices',(config.choices||[]).map((item,itemIndex)=>itemIndex===index?{...item,label:e.target.value}:item))} placeholder={`Opção ${index+1}`}/><button type="button" className={styles.removeOption} onClick={()=>set('choices',(config.choices||[]).filter((_,itemIndex)=>itemIndex!==index))} disabled={(config.choices||[]).length<=1}>Remover</button></div>)}{(config.choices||[]).length<10&&<button type="button" className={styles.addOption} onClick={()=>set('choices',[...(config.choices||[]),{label:`Opção ${(config.choices||[]).length+1}`}])}>+ Adicionar opção</button>}</div></Field><Field label="Campo para salvar a escolha"><input value={config.saveTo||''} onChange={e=>set('saveTo',e.target.value)} placeholder="menu.escolha"/></Field><Toggle label="Criar saída para outra resposta" checked={config.otherPath!==false} onChange={v=>set('otherPath',v)} hint="Use a saída Outra resposta para tratar texto fora das opções."/></>}
    {kind==='messageAgent' && <><p className={styles.note}>Usa automaticamente o nome, a história, a relação e o contexto que chegaram do site. O agente cria três versões e envia cada uma em uma mensagem separada no WhatsApp, facilitando a cópia.</p><Field label={`Chave API GPT ${credentials.gptConfigured ? '(ja cadastrada - digite somente para trocar)' : ''}`}><input type="password" value={apiKey} onChange={e=>setApiKey(e.target.value)} placeholder={credentials.gptConfigured?'Nova chave opcional':'sk-...'} autoComplete="new-password"/></Field><Field label="Mensagem antes das 3 versões"><textarea value={config.intro||''} onChange={e=>set('intro',e.target.value)} placeholder="Aqui estão as 3 versões das suas mensagens..."/></Field><p className={styles.note}>O prompt é fixo. As versões também ficam salvas em <code>{'{flow_data.mensagens_personalizadas.emocional}'}</code>, <code>{'{flow_data.mensagens_personalizadas.natural}'}</code> e <code>{'{flow_data.mensagens_personalizadas.surpresa}'}</code>.</p><Field label="Campo-base para salvar as 3 mensagens"><input value={config.saveTo||''} onChange={e=>set('saveTo',e.target.value)} placeholder="mensagens_personalizadas"/></Field></>}
    {kind==='pixCopyPaste' && <><p className={styles.note}>Cria uma cobrança Pix dinâmica na Efí. Na API Oficial, o código copia e cola é enviado sozinho em uma mensagem, facilitando a cópia no WhatsApp. Configure suas credenciais, certificado P12 e chave Pix na aba <b>APIs</b>.</p><Field label="Valor da cobrança (R$)"><input inputMode="decimal" value={config.amount||''} onChange={e=>set('amount',e.target.value)} placeholder="49.90"/></Field><Field label="Expira em (segundos)"><input type="number" min="1" value={config.expiration||3600} onChange={e=>set('expiration',Number(e.target.value))}/></Field><Field label="Descrição para o pagador"><textarea value={config.description||''} onChange={e=>set('description',e.target.value)} placeholder="Pagamento do pedido"/></Field><Field label="Campo para salvar a cobrança"><input value={config.saveTo||'pix'} onChange={e=>set('saveTo',e.target.value)} placeholder="pix"/></Field><p className={styles.note}>O código fica disponível nos próximos blocos em <code>{'{flow_data.pix.copia_e_cola}'}</code>.</p></>}
    {kind==='paymentConfirmed' && <><p className={styles.note}>Este bloco funciona como uma barreira: o fluxo fica aguardando o webhook de pagamento aprovado da sua plataforma. Quando a confirmação chegar para este mesmo pedido e conta, a próxima etapa será executada automaticamente.</p><Field label="Mensagem após confirmar (opcional)"><textarea value={config.message||''} onChange={e=>set('message',e.target.value)} placeholder="Pagamento confirmado. Vou continuar seu pedido."/></Field></>}
    {kind==='purchaseNotification' && <><p className={styles.note}>Este aviso é enviado pela conexão de WhatsApp deste fluxo para <b>+55 22 99895-1446</b>. O número é fixo para manter a notificação operacional protegida.</p><Field label="Mensagem do aviso"><textarea value={config.message||'Compra Feita'} onChange={e=>set('message',e.target.value)} placeholder="Compra Feita"/></Field><p className={styles.note}>Você pode usar variáveis do pedido, como <code>{'{nome}'}</code>, caso queira personalizar o aviso.</p></>}
    {kind==='kie' && <><Field label={`Chave API Kie.ai ${credentials.kieConfigured ? '(ja cadastrada - digite somente para trocar)' : ''}`}><input type="password" value={apiKey} onChange={e=>setApiKey(e.target.value)} placeholder={credentials.kieConfigured?'Nova chave opcional':'Cole sua chave da Kie.ai'} autoComplete="new-password"/></Field><p className={styles.note}>A chave e protegida no servidor. O prompt desta etapa e padrao: o sistema usa automaticamente o briefing recebido pelo site, por exemplo <code>{'{briefing_musica}'}</code>.</p><Field label="Modelo"><select value={config.model||'Suno V5'} onChange={e=>set('model',e.target.value)}><option>Suno V5</option><option>Suno V4.5</option></select></Field><Field label="Estilo padrao (opcional)"><input value={config.style||''} onChange={e=>set('style',e.target.value)} placeholder="Ex.: sertanejo romantico"/></Field><Toggle label="Modo instrumental" checked={config.instrumental} onChange={v=>set('instrumental',v)}/></>}
    {kind==='lyricVideo' && <><p className={styles.note}>Conecte este card depois de <b>Gerar música</b>. Ele cria e entrega os <b>dois vídeos completos</b> das duas faixas da Kie, usando a letra original do pedido. O fundo é o pôr do sol romântico e as palavras entram em sequência, com fonte pesada, contorno preto sutil e sincronia pelo áudio.</p><Field label="Frase de abertura (opcional)"><input value={config.introText||''} maxLength="90" onChange={e=>set('introText',e.target.value)} placeholder="Uma música feita para você"/></Field><p className={styles.note}>Os dois arquivos são renderizados no GitHub Actions e só são enviados quando ambos estiverem prontos. Um novo callback da Kie não cria outro par.</p></>}
    {kind==='media' && <><p className={styles.note}>Carregue uma imagem ou um vídeo MP4 para enviar ao lead neste ponto do fluxo. O arquivo fica protegido na sua conta e recebe uma URL temporária somente na hora do envio.</p><Field label="Foto ou vídeo"><input type="file" accept="image/jpeg,image/png,video/mp4,.jpg,.jpeg,.png,.mp4" onChange={e=>uploadMedia(e.target.files?.[0])} disabled={uploading}/></Field><p className={styles.note}>{uploading?'Enviando arquivo...':config.fileName?`Arquivo selecionado: ${config.fileName}`:'Formatos: JPG, PNG (até 5 MB) ou MP4 (até 70 MB).'}</p>{uploadError&&<p className={styles.error}>{uploadError}</p>}<Field label="Legenda opcional"><textarea value={config.caption||''} onChange={e=>set('caption',e.target.value)} placeholder="Ex.: Olha esse presente que preparei para você 💖"/></Field><Field label="Campo para registrar o envio"><input value={config.saveTo||'media'} onChange={e=>set('saveTo',e.target.value)} placeholder="media"/></Field></>}
    {kind==='voice' && <><p className={styles.note}>Este card envia o arquivo como balão de mensagem de voz (PTT), com aparência de áudio gravado na hora — não como anexo comum. Para compatibilidade com WhatsApp, use OGG codificado em Opus, mono, de até 16 MB. Arquivos MP3 não são convertidos automaticamente.</p><Field label="Áudio de voz"><input type="file" accept="audio/ogg,.ogg" onChange={e=>uploadVoice(e.target.files?.[0])} disabled={uploading}/></Field><p className={styles.note}>{uploading?'Enviando arquivo...':config.fileName?`Arquivo selecionado: ${config.fileName}`:'Formato: OGG/Opus (mono), até 16 MB.'}</p>{uploadError&&<p className={styles.error}>{uploadError}</p>}<Field label="Campo para registrar o envio"><input value={config.saveTo||'voice'} onChange={e=>set('saveTo',e.target.value)} placeholder="voice"/></Field></>}
    {kind==='pdfs' && <><p className={styles.note}>Adicione até 5 PDFs. O fluxo envia um por vez nesta etapa e registra cada envio para evitar duplicação em uma retomada. Limite de 25 MB por arquivo.</p><Field label="Arquivos PDF"><input type="file" accept="application/pdf,.pdf" multiple onChange={e=>uploadPdfFiles(e.target.files)} disabled={uploading||(config.documents||[]).length>=5}/></Field><p className={styles.note}>{uploading?'Enviando PDFs...':`${(config.documents||[]).length}/5 arquivos adicionados.`}</p>{(config.documents||[]).map((doc,index)=><div key={`${doc.url}-${index}`} className={styles.menuEditor}><span>{doc.fileName}</span><button type="button" className={styles.removeOption} onClick={()=>set('documents',(config.documents||[]).filter((_,i)=>i!==index))} disabled={uploading}>Remover</button></div>)}{uploadError&&<p className={styles.error}>{uploadError}</p>}<Field label="Legenda opcional"><textarea value={config.caption||''} onChange={e=>set('caption',e.target.value)} placeholder="Mensagem que acompanha cada PDF"/></Field><Field label="Campo para registrar o envio"><input value={config.saveTo||'pdfs'} onChange={e=>set('saveTo',e.target.value)} placeholder="pdfs"/></Field></>}
    {kind==='condition' && <><Field label="Regra logica"><select value={config.match||'all'} onChange={e=>set('match',e.target.value)}><option value="all">Todas as condicoes (E)</option><option value="any">Qualquer condicao (OU)</option></select></Field><Field label="Campo / variavel"><input value={config.field||''} onChange={e=>set('field',e.target.value)} placeholder="pix.validado"/></Field><div className={styles.two}><Field label="Operador"><select value={config.operator||'igual a'} onChange={e=>set('operator',e.target.value)}><option>igual a</option><option>contem</option><option>existe</option><option>maior que</option></select></Field><Field label="Valor"><input value={config.value||''} onChange={e=>set('value',e.target.value)} placeholder="true"/></Field></div></>}
    {kind==='start' && <Field label="Gatilho"><select value={config.trigger||'manual'} onChange={e=>set('trigger',e.target.value)}><option value="manual">Manual</option><option value="site">Pedido vindo do site</option><option value="payment">Pagamento aprovado</option></select></Field>}
    {kind==='asaasPix' && <>
      <p className={styles.note}>Usa a integração Asaas do site. Envia apenas o código Pix em uma mensagem e só segue após a confirmação da cobrança.</p>
      <Field label="Valor da cobrança (R$)"><input inputMode="decimal" value={config.amount||''} onChange={e=>set('amount',e.target.value)} placeholder="Ex.: 19,90"/></Field>
      <Field label="Validade do Pix (segundos)"><input type="number" min="300" max="3600" value={config.expiration??1800} onChange={e=>set('expiration',Number(e.target.value))}/></Field>
      <Field label="Descrição da cobrança"><input maxLength={80} value={config.description??'Pagamento do pedido'} onChange={e=>set('description',e.target.value)}/></Field>
      <Field label="Campo para salvar o Pix"><input maxLength={64} value={config.saveTo??'pix_asaas'} onChange={e=>set('saveTo',e.target.value)} placeholder="pix_asaas"/></Field>
      <p className={styles.note}>O código fica disponível em <code>{'{flow_data.'+(config.saveTo||'pix_asaas')+'.copia_e_cola}'}</code>.</p>
    </>}
    {kind==='asaasPaymentConfirmed' && <>
      <p className={styles.note}>Conecte este card após <b>Gerar Pix copia e cola · Asaas</b>. O card de Pix já aguarda o webhook; este só deixa o fluxo continuar se aquele pagamento tiver sido confirmado. Não cria outra cobrança.</p>
      <Field label="Mensagem de confirmação (opcional)"><textarea value={config.message||''} onChange={e=>set('message',e.target.value)} placeholder="Pagamento confirmado! Vou continuar seu pedido."/></Field>
      <p className={styles.note}>Em branco, segue sem enviar mensagem.</p>
    </>}
    {kind==='generateLyric' && <>
      <p className={styles.note}>Gera a letra em português brasileiro, salva para os próximos cards (incluindo a Kie) e não envia mensagem ao lead.</p>
      {[
        ['honoreeField','Campo do nome do homenageado','nome_homenageado'],
        ['storyField','Campo da história','historia_musica'],
        ['saveTo','Campo para salvar a letra','letra_musica'],
      ].map(([key,label,fallback])=><Field key={key} label={label}><input value={config[key]??fallback} placeholder={fallback} maxLength={64} pattern="[a-zA-Z_][a-zA-Z0-9_]{0,63}" onChange={e=>set(key,e.target.value)}/></Field>)}
      <p className={styles.note}>Use letras sem acento, números e sublinhado. A letra pode ser usada como <code>{'{flow_data.'+(config.saveTo||'letra_musica')+'}'}</code>.</p>
      <Field label="Estilo musical (opcional)"><input value={config.style||''} maxLength={100} onChange={e=>set('style',e.target.value)} placeholder="Ex.: sertanejo romântico"/></Field>
      <Field label={credentials.gptConfigured?'Nova chave GPT (opcional)':'Chave GPT (se ainda não cadastrada)'}><input type="password" value={apiKey} onChange={e=>setApiKey(e.target.value)} autoComplete="new-password"/></Field>
    </>}
    {kind==='reviseLyric' && <>
      <p className={styles.note}>Use Aguardar resposta para gravar o pedido em <code>alteracao</code>. O card aplica a mudança à letra inteira e salva a versão revisada sem mandar mensagem.</p>
      <Field label="Campo da letra (opcional)"><input value={config.lyricField||''} placeholder="Automático: usa a última versão disponível" maxLength={64} onChange={e=>set('lyricField',e.target.value)}/></Field>
      <Field label="Campo do pedido de alteração"><input value={config.changeField??'alteracao'} placeholder="alteracao" maxLength={64} onChange={e=>set('changeField',e.target.value)}/></Field>
      <Field label="Campo para salvar a letra ajustada"><input value={config.saveTo??'letra_ajustada'} placeholder="letra_ajustada" maxLength={64} onChange={e=>set('saveTo',e.target.value)}/></Field>
      <p className={styles.note}>Resultado: <code>{'{flow_data.'+(config.saveTo||'letra_ajustada')+'}'}</code>. Use nomes de campo sem espaços ou acentos. Se o áudio ainda não foi gerado, a Kie recebe a letra ajustada; o card não recria áudio que já existe.</p>
      <Field label={credentials.gptConfigured?'Nova chave GPT (opcional)':'Chave GPT (se ainda não cadastrada)'}><input type="password" value={apiKey} onChange={e=>setApiKey(e.target.value)} autoComplete="new-password"/></Field>
    </>}
    {kind==='generateRevisedMusic' && <>
      <p className={styles.note}>Use depois de Ajustar letra da música e confirmar o pagamento. Consome a letra revisada, gera duas faixas novas e aguarda a Kie.ai. Não reaproveita o áudio original.</p>
      <Field label="Campo da letra ajustada (opcional)"><input value={config.lyricField||''} maxLength={64} onChange={e=>set('lyricField',e.target.value)} placeholder="Automático: letra_ajustada ou o campo salvo pelo card de ajuste"/></Field>
      <Field label="Modelo"><select value={config.model||'V6'} onChange={e=>set('model',e.target.value)}><option value="V6">Suno V6</option><option value="V6_MINI">Suno V6 Mini</option><option value="V6_WILD">Suno V6 Wild</option></select></Field>
      <Field label="Estilo musical (opcional)"><input value={config.style||''} onChange={e=>set('style',e.target.value)} placeholder="Se vazio, usa o estilo do pedido"/></Field>
      <Field label={credentials.kieConfigured?'Nova chave Kie.ai (opcional)':'Chave Kie.ai (se ainda não cadastrada)'}><input type="password" value={apiKey} onChange={e=>setApiKey(e.target.value)} autoComplete="new-password"/></Field>
    </>}
    {kind==='deliverRevisedMusic' && <>
      <p className={styles.note}>Use depois de Gerar música com letra ajustada. Envia somente as duas novas faixas desta revisão, sem reenviar a música original.</p>
      <Field label="Mensagem antes dos áudios (opcional)"><textarea value={config.intro??''} onChange={e=>set('intro',e.target.value)}/></Field>
      <label><input type="checkbox" checked={config.viewOnce===true} onChange={e=>set('viewOnce',e.target.checked)}/> Enviar como visualização única (somente UazAPI)</label>
    </>}
  </div><div className={styles.modalFooter}><button className={styles.secondary} onClick={onClose}>Fechar</button><button className={styles.primary} onClick={()=>onSave(config,['ai','messageAgent','storyAgent','generateLyric','reviseLyric'].includes(kind)?{gptKey:apiKey}:['kie','generateRevisedMusic'].includes(kind)?{kieKey:apiKey}:{})}>Salvar configuracao</button></div></section></div>;
}

export default function FlowCanvas({ flow }) {
  const savedNodes=Array.isArray(flow.nodes) && flow.nodes.length ? flow.nodes : initialNodes;
  const savedEdges=Array.isArray(flow.edges) && flow.edges.length ? flow.edges : initialEdges;
  const [nodes,setNodes,onNodesChange]=useNodesState(savedNodes);
  const [edges,setEdges,onEdgesChange]=useEdgesState(savedEdges);
  const [editing,setEditing]=useState(null); const [status,setStatus]=useState(''); const [paletteOpen,setPaletteOpen]=useState(true); const [credentials,setCredentials]=useState({gptConfigured:false,kieConfigured:false});
  useEffect(()=>{ setNodes(Array.isArray(flow.nodes)&&flow.nodes.length ? flow.nodes : initialNodes); setEdges(Array.isArray(flow.edges)&&flow.edges.length ? flow.edges : initialEdges); },[flow.id]);
  useEffect(()=>{fetch(`/api/flows/${flow.id}/credentials`).then(res=>res.ok?res.json():null).then(data=>data&&setCredentials(data)).catch(()=>{});},[flow.id]);
  const removeNode=useCallback((id)=>{setNodes(ns=>ns.filter(n=>n.id!==id));setEdges(es=>es.filter(e=>e.source!==id&&e.target!==id));},[setEdges,setNodes]);
  const cloneNode=useCallback((id)=>setNodes(ns=>{const old=ns.find(n=>n.id===id);return old?[...ns,{...old,id:`${old.data.kind}-${Date.now()}`,position:{x:old.position.x+45,y:old.position.y+45},data:{...old.data,config:{...old.data.config}}}]:ns;}),[setNodes]);
  const runtimeNodes=useMemo(()=>nodes.map(node=>({...node,data:{...node.data,onEdit:()=>setEditing(node.id),onClone:()=>cloneNode(node.id),onDelete:()=>removeNode(node.id)}})),[nodes,cloneNode,removeNode]);
  const addBlock=(kind)=>setNodes(ns=>[...ns,makeNode(kind,{x:250+(ns.length%4)*70,y:80+(ns.length%5)*85})]);
  const onConnect=useCallback(params=>setEdges(es=>addEdge({...params,...edge(params.source,params.target)},es)),[setEdges]);
  const saveConfig=async(config,secrets)=>{setNodes(ns=>ns.map(n=>n.id===editing?{...n,data:{...n.data,config}}:n));setEditing(null);if(secrets.gptKey||secrets.kieKey){setStatus('Protegendo chave...');try{const res=await fetch(`/api/flows/${flow.id}/credentials`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(secrets)});if(!res.ok)throw new Error();setCredentials(old=>({...old,gptConfigured:old.gptConfigured||!!secrets.gptKey,kieConfigured:old.kieConfigured||!!secrets.kieKey}));setStatus('Chave protegida e salva');setTimeout(()=>setStatus(''),2500);}catch{setStatus('Nao foi possivel salvar a chave');}}};
  const save=async()=>{setStatus('Salvando...');try{const cleanNodes=nodes.map(({data,...node})=>({...node,data:{kind:data.kind,title:data.title,icon:data.icon,tone:data.tone,description:data.description,config:data.config}}));const res=await fetch(`/api/flows/${flow.id}`,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({nodes:cleanNodes,edges})});if(!res.ok)throw new Error();setStatus('Fluxo salvo');setTimeout(()=>setStatus(''),2500);}catch{setStatus('Nao foi possivel salvar');}};
  const copyShareCode=async()=>{if(!flow.share_code)return setStatus('Código disponível após executar a atualização do Supabase.');try{await navigator.clipboard.writeText(flow.share_code);setStatus('Código do fluxo copiado');setTimeout(()=>setStatus(''),2500);}catch{setStatus(`Código: ${flow.share_code}`);}};
  const active=editing ? runtimeNodes.find(n=>n.id===editing) : null;
  return <section className={styles.canvasCard}><div className={styles.header}><div><h2>{flow.name}</h2><p>{flow.description || 'Monte o fluxo arrastando, conectando e configurando os blocos.'}</p></div><div><span className={styles.pill}>{flow.status === 'paused' ? 'PAUSADO' : 'ATIVO'}</span>{status&&<small className={styles.status}>{status}</small>}<button onClick={copyShareCode}>{flow.share_code?'Copiar código':'Código indisponível'}</button><button onClick={()=>setPaletteOpen(v=>!v)}>{paletteOpen?'Ocultar funcoes':'Adicionar funcao'}</button><button className={styles.save} onClick={save}>Salvar fluxo</button></div></div><div className={styles.canvas}>
    {paletteOpen&&<aside className={styles.palette}><div><b>Funcoes</b><button onClick={()=>setPaletteOpen(false)}>X</button></div><p>Escolha uma funcao para adicionar ao canvas.</p>{Object.entries(blocks).filter(([kind])=>kind!=='start').map(([kind,block])=><button key={kind} onClick={()=>addBlock(kind)}><i className={styles[block.tone]}>{block.icon}</i><span><b>{block.label}</b><small>{block.description}</small></span><strong>+</strong></button>)}</aside>}
    <ReactFlow nodes={runtimeNodes} edges={edges} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} nodeTypes={nodeTypes} fitView fitViewOptions={{padding:0.16}} minZoom={0.3} maxZoom={1.7} proOptions={{hideAttribution:true}}><Background gap={22} size={1} color="#37415a"/><MiniMap nodeColor={node=>({violet:'#8b5cf6',blue:'#54a8f5',orange:'#f0a94a',pink:'#ec6ba8',green:'#4bd59b',emerald:'#34d399',cyan:'#22c5de',purple:'#a78bfa',yellow:'#f7c948',teal:'#2dd4bf'}[node.data.tone]||'#888')} maskColor="rgba(7,10,18,.68)"/><Controls showInteractive={false}/></ReactFlow>
  </div>{active&&<ConfigModal node={active} credentials={credentials} onClose={()=>setEditing(null)} onSave={saveConfig}/>}</section>;
}
