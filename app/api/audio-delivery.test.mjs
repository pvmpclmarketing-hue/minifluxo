import test from 'node:test';
import assert from 'node:assert/strict';
import { assertAudioDeliveryMode, usesViewOnce, uazAudioPayload } from './audio-delivery.mjs';

test('o modo é opt-in apenas na entrega gerada, sem alterar a prévia', () => {
  assert.equal(usesViewOnce('deliver', {}), false);
  assert.equal(usesViewOnce('deliver', {viewOnce:true}), true);
  assert.equal(usesViewOnce('previewDeliver', {viewOnce:true}), false);
  assert.equal(usesViewOnce('deliver', {viewOnce:'true'}), false);
});

test('não permite entregar em modo normal silenciosamente pela Meta', () => {
  assert.throws(() => assertAudioDeliveryMode({provider:'meta'}, true), /exige uma conexão UazAPI/);
  assert.doesNotThrow(() => assertAudioDeliveryMode({provider:'meta'}, false));
  assert.doesNotThrow(() => assertAudioDeliveryMode({provider:'uazapi'}, true));
});

test('só acrescenta viewOnce à requisição da UazAPI quando habilitado', () => {
  const normal={type:'audio',file:'https://example.com/track.mp3',text:'Faixa 1'};
  assert.deepEqual(uazAudioPayload(normal.file,normal.text,false),normal);
  assert.deepEqual(uazAudioPayload(normal.file,normal.text,true),{...normal,viewOnce:true});
});
