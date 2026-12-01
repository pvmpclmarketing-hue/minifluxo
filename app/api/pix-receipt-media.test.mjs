import {test} from 'node:test';
import assert from 'node:assert/strict';
import {containsReceiptPixKey,readPixReceiptAttachment,receiptNodeForAttachment,uazReceiptAttachment} from './pix-receipt-media.mjs';
import {recognizePixReceipt} from './pix-receipt.mjs';

const pix='Pix concluído\nR$ 10,00\nEnd-to-End: E12345678202612011000AbC12345678';
const pdf=Buffer.from('%PDF-1.7\n').toString('base64');
const jpg=Buffer.from([0xff,0xd8,0xff,0xe0]).toString('base64');
const response=text=>Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]});
const config={understandPdf:true,understandImage:true,model:'gpt-4.1-mini'};
test('matches only the exact email without requiring payment status or amount',()=>{
  const key='loja@example.com';
  assert.equal(containsReceiptPixKey('LOJA@example.com',key),true);
  assert.equal(containsReceiptPixKey('outro.loja@example.com',key),false);
  assert.equal(containsReceiptPixKey('loja@example.com.br',key),false);
  assert.equal(containsReceiptPixKey('',key),false);
});
test('does not tell the model which email is expected',async()=>{
  const receiptPixKey='loja@example.com';
  const text=await readPixReceiptAttachment({attachment:{kind:'document',id:'ABC'},config:{...config,receiptPixKey},key:'test',
    download:async()=>({base64Data:pdf}),request:async(_,options)=>{
      assert.equal(options.body.includes(receiptPixKey),false);
      return response(receiptPixKey);
    }});
  assert.equal(containsReceiptPixKey(text,receiptPixKey),true);
});
test('routes attachments from both the preceding wait and the receipt card in Skincare',()=>{
  const wait={id:'wait',data:{kind:'wait'}};
  const ai={id:'receipt',data:{kind:'ai',config:{identifyReceipt:true}}};
  const other={id:'other',data:{kind:'wait'}};
  const flow={nodes:[wait,ai,other],edges:[{source:'wait',target:'receipt'},{source:'receipt',target:'other'}]};
  assert.equal(receiptNodeForAttachment(flow,'wait'),ai);
  assert.equal(receiptNodeForAttachment(flow,'receipt'),ai);
  assert.equal(receiptNodeForAttachment(flow,'other'),null);
  assert.equal(receiptNodeForAttachment(flow,'missing'),null);
});
test('detects canonical UazAPI documents and photos, not text or user-supplied URLs',()=>{
  assert.deepEqual(uazReceiptAttachment({message:{id:'5511:ABC',messageType:'DocumentMessage'}}),{kind:'document',id:'5511:ABC'});
  assert.deepEqual(uazReceiptAttachment({data:{message:{key:{id:'ABC'},message:{imageMessage:{}}}}}),{kind:'image',id:'ABC'});
  assert.equal(uazReceiptAttachment({message:{text:'https://example.org/a.pdf'}}),null);
  assert.equal(uazReceiptAttachment({message:{id:'https://example.org/a.pdf',messageType:'DocumentMessage'}}).id,null);
});
for(const spec of [{kind:'document',base64Data:pdf,type:'input_file'},{kind:'image',base64Data:jpg,type:'input_image'}]){
  test(`reads ${spec.kind} and still requires the Pix receipt checks`,async()=>{
    const text=await readPixReceiptAttachment({attachment:{kind:spec.kind,id:'ABC'},config,key:'test',download:async id=>{
      assert.equal(id,'ABC');return {base64Data:spec.base64Data};
    },request:async(url,options)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');
      const body=JSON.parse(options.body);
      assert.equal(body.input[0].content[0].type,spec.type);
      assert.equal(body.store,false);
      return response(pix);
    }});
    assert.equal(recognizePixReceipt(text),true);
    assert.equal(recognizePixReceipt(text.replace('concluído','agendado')),false);
  });
}
test('does not send disabled or unsupported media to the model',async()=>{
  const unexpected=()=>assert.fail('should not call the model');
  const attachment={kind:'document',id:'ABC'};
  assert.equal(await readPixReceiptAttachment({attachment,config:{...config,understandPdf:false},key:'test',download:async()=>({base64Data:pdf}),request:unexpected}),'');
  assert.equal(await readPixReceiptAttachment({attachment,config,key:'test',download:async()=>({base64Data:'PGh0bWw+'}),request:unexpected}),'');
});
