import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtimeMode } from '../../src/runtime/client.js';
import { CAPACITY, invalidLine } from '../../src/runtime/input-mailbox.js';

test('runtime mode follows isolation, then JSPI, then compatibility mode (#56)', () => {
  const jspi = { Suspending: class {} };
  assert.equal(runtimeMode({ crossOriginIsolated: true, SharedArrayBuffer, WebAssembly: jspi }), 'isolated');
  assert.equal(runtimeMode({ crossOriginIsolated: true, SharedArrayBuffer, WebAssembly: {} }), 'isolated');
  assert.equal(runtimeMode({ crossOriginIsolated: false, SharedArrayBuffer, WebAssembly: jspi }), 'jspi');
  assert.equal(runtimeMode({ crossOriginIsolated: true, WebAssembly: jspi }), 'jspi');
  assert.equal(runtimeMode({ crossOriginIsolated: false, WebAssembly: {} }), 'prompt');
  assert.equal(runtimeMode({ crossOriginIsolated: false }), 'prompt');
});

test('every input channel accepts one line within capacity', () => {
  for (const line of ['', '你好 🙂 café', 'a'.repeat(CAPACITY)]) assert.equal(invalidLine(line), null);
  assert.match(invalidLine('a\nb'), /single line/);
  assert.match(invalidLine('a\rb'), /single line/);
  assert.match(invalidLine('🙂'.repeat(CAPACITY / 4 + 1)), /65536/);
});
