import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIds } from '../dist/chat.controller.js';

const A = 'b2ebe150-39f4-4ff3-982e-37b44fee6391';
const B = 'e3b9102d-8c11-497b-b3c4-009eab5d7b6a';

test('parseIds: multipart string, JSON array and absent all work', () => {
  assert.deepEqual(parseIds(`${A}, ${B}`), [A, B]);
  assert.deepEqual(parseIds([A, B]), [A, B]);
  assert.deepEqual(parseIds(undefined), []);
  assert.deepEqual(parseIds(''), []);
});

test('parseIds rejects anything that is not a UUID', () => {
  assert.throws(() => parseIds(`${A},x`), /UUIDs/);
  assert.throws(() => parseIds("1' OR 1=1"), /UUIDs/);
});
