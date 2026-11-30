import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recognizePixReceipt} from './pix-receipt.mjs';

const receipt='Pix concluído\nValor: R$ 49,90\nID: E12345678202611301230ABCDEFGHIJK';
test('recognizes copied text with completion, value and End-to-End ID',()=>{
  assert.equal(recognizePixReceipt(receipt),true);
});
test('does not accept claims, attachments without text, or incomplete transactions',()=>{
  for(const input of ['oi','já paguei','[image recebido]','[document recebido]',receipt.replace('concluído','agendado'),receipt.replace('concluído','não foi concluído'),receipt.replace('49,90','49'),receipt.replace('ABCDEFGHIJK','ABC')]){
    assert.equal(recognizePixReceipt(input),false,input);
  }
});
