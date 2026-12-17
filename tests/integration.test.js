'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFixServer, connectFixClient } = require('../src/server');

test('full round trip over TCP: logon, order, auto-fill, logout', async () => {
  const venue = createFixServer({ autoFillPrice: 100 });
  const port = await venue.listen(0);
  const client = await connectFixClient({ port });
  try {
    client.sendOrder({ clOrdId: 'ORD-1', symbol: 'ACME', qty: 50, price: 10.5 });
    const ack = await client.waitFor((m) => m.msgType === '8' && m.get(39) === '0');
    assert.equal(ack.get(11), 'ORD-1');
    const filled = await client.waitFor((m) => m.msgType === '8' && m.get(39) === '2');
    assert.equal(filled.get(14), '50');
    assert.equal(filled.get(6), '10.5'); // filled at the limit price
    assert.deepEqual(venue.orders.positions(), { ACME: 50 });
  } finally {
    await client.close();
    await venue.close();
  }
});

test('invalid order over the wire comes back as a rejected ExecutionReport', async () => {
  const venue = createFixServer({});
  const port = await venue.listen(0);
  const client = await connectFixClient({ port });
  try {
    client.sendOrder({ clOrdId: 'BAD-1', symbol: 'ACME', qty: -1, price: 10 });
    const rejected = await client.waitFor((m) => m.msgType === '8' && m.get(39) === '8');
    assert.match(rejected.get(58), /OrderQty/);
  } finally {
    await client.close();
    await venue.close();
  }
});

test('cancel over the wire cancels a working order', async () => {
  const venue = createFixServer({}); // no auto-fill: order stays working
  const port = await venue.listen(0);
  const client = await connectFixClient({ port });
  try {
    client.sendOrder({ clOrdId: 'ORD-9', symbol: 'ACME', qty: 10, price: 10 });
    await client.waitFor((m) => m.msgType === '8' && m.get(39) === '0');
    client.cancelOrder({ clOrdId: 'CXL-9', origClOrdId: 'ORD-9', symbol: 'ACME' });
    const canceled = await client.waitFor((m) => m.msgType === '8' && m.get(39) === '4');
    assert.equal(canceled.get(41), 'ORD-9');
  } finally {
    await client.close();
    await venue.close();
  }
});
