'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  SOH, encodeMessage, decodeMessage, FixStreamParser, FixError, fixTimestamp,
} = require('../src/fix');

const sample = () => encodeMessage([
  [35, 'D'], [49, 'CLIENT'], [56, 'EXCHANGE'], [34, 2],
  [11, 'ORD-1'], [55, 'ACME'], [54, '1'], [38, 100], [40, '2'], [44, '10.5'],
]);

test('encode/decode round trip preserves fields and order', () => {
  const msg = decodeMessage(sample());
  assert.equal(msg.msgType, 'D');
  assert.equal(msg.get(11), 'ORD-1');
  assert.equal(msg.get(44), '10.5');
  assert.deepEqual(msg.fields.slice(0, 3).map(([t]) => t), [8, 9, 35]);
  assert.equal(msg.fields.at(-1)[0], 10);
});

test('BodyLength and CheckSum are correct on the wire', () => {
  const raw = sample();
  const text = raw.toString('utf8');
  const declared = Number(/9=(\d+)/.exec(text)[1]);
  const headerEnd = text.indexOf(SOH, text.indexOf(SOH) + 1);
  assert.equal(declared, raw.length - 7 - (headerEnd + 1));
  assert.match(text.slice(-7), /^10=\d{3}\x01$/);
});

test('tampered body fails checksum validation', () => {
  const raw = Buffer.from(sample());
  const i = raw.indexOf('ACME');
  raw[i] = 'X'.charCodeAt(0);
  assert.throws(() => decodeMessage(raw), /CheckSum mismatch/);
});

test('wrong BodyLength is rejected even with a fixed checksum', () => {
  const fields = [[35, '0'], [49, 'A'], [56, 'B'], [34, 1]];
  const good = encodeMessage(fields).toString('utf8');
  const bad = good.replace(/9=\d+/, '9=999');
  assert.throws(() => decodeMessage(bad), FixError);
});

test('codec refuses caller-supplied 8/9/10 and delimiter values', () => {
  assert.throws(() => encodeMessage([[8, 'FIX.4.4'], [35, '0']]), /managed by the codec/);
  assert.throws(() => encodeMessage([[35, 'D'], [58, `a${SOH}b`]]), /delimiter/);
  // '=' inside a value is legal: parsing splits on the first '=' only.
  assert.equal(decodeMessage(encodeMessage([[35, 'D'], [58, 'a=b']])).get(58), 'a=b');
});

test('decode rejects missing MsgType and wrong BeginString', () => {
  assert.throws(() => decodeMessage(encodeMessage([[49, 'A'], [56, 'B']])), /MsgType/);
  const raw = sample().toString('utf8').replace('FIX.4.4', 'FIX.4.2');
  assert.throws(() => decodeMessage(raw), FixError);
});

test('stream parser frames two messages delivered in one chunk', () => {
  const parser = new FixStreamParser();
  const msgs = parser.push(Buffer.concat([sample(), sample()]));
  assert.equal(msgs.length, 2);
  assert.equal(parser.bufferedBytes, 0);
});

test('stream parser reassembles a message split byte by byte', () => {
  const parser = new FixStreamParser();
  const raw = sample();
  let out = [];
  for (const byte of raw) out = out.concat(parser.push(Buffer.from([byte])));
  assert.equal(out.length, 1);
  assert.equal(out[0].get(11), 'ORD-1');
});

test('stream parser discards leading garbage and resynchronises', () => {
  const parser = new FixStreamParser();
  const msgs = parser.push(Buffer.concat([Buffer.from('garbage!!'), sample()]));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].msgType, 'D');
});

test('repeated tags are preserved and readable via getAll', () => {
  const msg = decodeMessage(encodeMessage([[35, 'D'], [58, 'one'], [58, 'two']]));
  assert.deepEqual(msg.getAll(58), ['one', 'two']);
  assert.equal(msg.get(58), 'one');
});

test('fixTimestamp renders FIX UTCTimestamp format', () => {
  assert.equal(
    fixTimestamp(new Date(Date.UTC(2026, 11, 17, 15, 0, 5, 123))),
    '20261217-15:00:05.123',
  );
});
