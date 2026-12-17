'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { OrderManager } = require('../src/orders');

const getter = (obj) => (tag) => obj[tag];
const field = (fields, tag) => fields.find(([t]) => t === tag)?.[1];

const limitBuy = (over = {}) => getter({
  11: 'ORD-1', 55: 'ACME', 54: '1', 38: '100', 40: '2', 44: '10.5', ...over,
});

test('valid limit order is accepted as New with full LeavesQty', () => {
  const om = new OrderManager();
  const report = om.submit(limitBuy());
  assert.equal(field(report, 39), '0');
  assert.equal(field(report, 150), '0');
  assert.equal(field(report, 151), 100);
  assert.equal(field(report, 14), 0);
  assert.ok(field(report, 37));
  assert.ok(field(report, 17));
});

test('duplicate ClOrdID is a business reject, not a crash', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  const report = om.submit(limitBuy());
  assert.equal(field(report, 39), '8');
  assert.match(field(report, 58), /duplicate ClOrdID/);
});

test('validation rejects bad side, qty, type and price combinations', () => {
  const om = new OrderManager();
  const cases = [
    [{ 54: '9' }, /Side/],
    [{ 38: '0' }, /OrderQty/],
    [{ 38: '-5' }, /OrderQty/],
    [{ 40: '3' }, /OrdType/],
    [{ 44: undefined }, /Price/],
    [{ 40: '1' }, /market order must not carry Price/],
    [{ 55: undefined }, /Symbol/],
  ];
  cases.forEach(([over, pattern], i) => {
    const report = om.submit(limitBuy({ 11: `BAD-${i}`, ...over }));
    assert.equal(field(report, 39), '8', JSON.stringify(over));
    assert.match(field(report, 58), pattern);
  });
});

test('market order without price is accepted', () => {
  const om = new OrderManager();
  const report = om.submit(limitBuy({ 40: '1', 44: undefined }));
  assert.equal(field(report, 39), '0');
  assert.equal(field(report, 44), undefined);
});

test('partial then full fill tracks CumQty, LeavesQty and weighted AvgPx', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  const p1 = om.fill('ORD-1', 40, 10);
  assert.equal(field(p1, 39), '1');
  assert.equal(field(p1, 150), 'F');
  assert.equal(field(p1, 14), 40);
  assert.equal(field(p1, 151), 60);
  assert.equal(field(p1, 6), 10);

  const p2 = om.fill('ORD-1', 60, 11);
  assert.equal(field(p2, 39), '2');
  assert.equal(field(p2, 151), 0);
  assert.equal(field(p2, 6), 10.6); // (40*10 + 60*11) / 100
});

test('overfill and fills on terminal orders are refused', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  assert.equal(om.fill('ORD-1', 101, 10), null);
  assert.equal(om.fill('NOPE', 1, 10), null);
  om.fill('ORD-1', 100, 10);
  assert.equal(om.fill('ORD-1', 1, 10), null);
});

test('cancel of a working order reports Canceled and zeroes LeavesQty', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  om.fill('ORD-1', 25, 10);
  const { type, fields } = om.cancel(getter({ 11: 'CXL-1', 41: 'ORD-1' }));
  assert.equal(type, '8');
  assert.equal(field(fields, 39), '4');
  assert.equal(field(fields, 14), 25);
  assert.equal(field(fields, 151), 0);
  assert.equal(field(fields, 41), 'ORD-1');
});

test('cancel of filled or unknown order is an OrderCancelReject', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  om.fill('ORD-1', 100, 10);
  const filled = om.cancel(getter({ 11: 'CXL-1', 41: 'ORD-1' }));
  assert.equal(filled.type, '9');
  assert.equal(field(filled.fields, 434), '1');
  const unknown = om.cancel(getter({ 11: 'CXL-2', 41: 'GHOST' }));
  assert.equal(unknown.type, '9');
  assert.equal(field(unknown.fields, 102), '1');
});

test('replace amends qty/price and re-keys the order to the new ClOrdID', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  om.fill('ORD-1', 30, 10);
  const { type, fields } = om.replace(getter({
    11: 'ORD-1B', 41: 'ORD-1', 38: '150', 44: '10.75',
  }));
  assert.equal(type, '8');
  assert.equal(field(fields, 150), '5'); // Replaced
  assert.equal(field(fields, 38), 150);
  assert.equal(field(fields, 151), 120);
  assert.equal(om.getOrder('ORD-1'), undefined);
  assert.ok(om.getOrder('ORD-1B'));
});

test('replace below CumQty is rejected', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  om.fill('ORD-1', 30, 10);
  const { type, fields } = om.replace(getter({ 11: 'X', 41: 'ORD-1', 38: '20' }));
  assert.equal(type, '9');
  assert.match(field(fields, 58), /below CumQty/);
});

test('positions net buys against sells per symbol', () => {
  const om = new OrderManager();
  om.submit(limitBuy());
  om.fill('ORD-1', 100, 10);
  om.submit(limitBuy({ 11: 'ORD-2', 54: '2', 38: '30' }));
  om.fill('ORD-2', 30, 10);
  om.submit(limitBuy({ 11: 'ORD-3', 55: 'XYZ', 38: '5' }));
  om.fill('ORD-3', 5, 20);
  assert.deepEqual(om.positions(), { ACME: 70, XYZ: 5 });
});
