import assert from 'node:assert/strict';
import test from 'node:test';
import { hashCode, minutesOf, newCode, normaliseCode } from './credits.js';

test('a code is twelve characters that cannot be mistaken for one another, and typing it loosely still finds it', () => {
  const codes = new Set(Array.from({ length: 200 }, newCode));
  assert.equal(codes.size, 200);
  for (const code of codes) assert.match(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  const code = newCode();
  assert.equal(hashCode(` ${code.toLowerCase().replace(/-/g, ' ')} `), hashCode(code));
  assert.equal(normaliseCode(undefined), '');
  assert.equal(normaliseCode(['ABCD']), '');
});

test('a video costs its length in minutes, a started minute counting as a whole one', () => {
  assert.equal(minutesOf(0.5), 1);
  assert.equal(minutesOf(60), 1);
  assert.equal(minutesOf(60.01), 2);
  assert.equal(minutesOf(420), 7);
});
