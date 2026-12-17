'use strict';

/**
 * TCP transport: a FIX acceptor ("venue") and a small initiator client,
 * both built on the session layer. The venue routes application messages
 * to an OrderManager and can auto-fill accepted orders, which makes the
 * demo and the integration tests a full logon -> order -> fill -> logout
 * round trip over a real socket.
 */

const net = require('node:net');
const { FixStreamParser } = require('./fix');
const { FixSession } = require('./session');
const { OrderManager } = require('./orders');

function createFixServer({
  senderCompId = 'EXCHANGE',
  heartbeatSec = 30,
  autoFillPrice = null, // number: fill every accepted order in full
  onEvent = () => {},
} = {}) {
  const orders = new OrderManager();
  const sessions = new Set();

  const server = net.createServer((socket) => {
    const parser = new FixStreamParser();
    let session = null;

    const ensureSession = (firstMsg) => {
      if (session) return session;
      session = new FixSession({
        senderCompId,
        targetCompId: firstMsg.get(49) || 'CLIENT',
        heartbeatSec,
        isAcceptor: true,
        send: (buf) => socket.write(buf),
        onEvent,
        onApplication: (msg) => route(session, msg),
      });
      sessions.add(session);
      const timer = setInterval(() => session.tick(), 250);
      timer.unref();
      socket.on('close', () => {
        clearInterval(timer);
        sessions.delete(session);
      });
      return session;
    };

    const route = (sess, msg) => {
      const get = (tag) => msg.get(tag);
      if (msg.msgType === 'D') {
        const report = orders.submit(get);
        sess.sendApplication('8', report);
        const status = report.find(([t]) => t === 39)?.[1];
        if (autoFillPrice !== null && status === '0') {
          const order = orders.getOrder(get(11));
          const fillPrice = order.price ?? autoFillPrice;
          const fillReport = orders.fill(get(11), order.leavesQty, fillPrice);
          if (fillReport) sess.sendApplication('8', fillReport);
        }
      } else if (msg.msgType === 'F') {
        const { type, fields } = orders.cancel(get);
        sess.sendApplication(type, fields);
      } else if (msg.msgType === 'G') {
        const { type, fields } = orders.replace(get);
        sess.sendApplication(type, fields);
      } else {
        onEvent({ type: 'unsupportedAppMessage', msgType: msg.msgType });
      }
    };

    socket.on('data', (chunk) => {
      let messages;
      try {
        messages = parser.push(chunk);
      } catch (err) {
        onEvent({ type: 'codecError', error: err.message });
        socket.destroy();
        return;
      }
      for (const msg of messages) {
        ensureSession(msg).handleMessage(msg);
        if (session && session.state === 'closed') socket.end();
      }
    });
    socket.on('error', () => {});
  });

  return {
    server,
    orders,
    sessions,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve) => {
        server.listen(port, host, () => resolve(server.address().port));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Connect as an initiator. Resolves once Logon is acknowledged.
 * `messages` collects every application message received, in order.
 */
function connectFixClient({
  port,
  host = '127.0.0.1',
  senderCompId = 'CLIENT',
  targetCompId = 'EXCHANGE',
  heartbeatSec = 30,
  onMessage = () => {},
  onEvent = () => {},
} = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    const parser = new FixStreamParser();
    const messages = [];
    const waiters = [];

    const session = new FixSession({
      senderCompId,
      targetCompId,
      heartbeatSec,
      send: (buf) => socket.write(buf),
      onEvent: (event) => {
        onEvent(event);
        if (event.type === 'logon') resolve(api);
      },
      onApplication: (msg) => {
        messages.push(msg);
        onMessage(msg);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i].predicate(msg)) {
            waiters[i].resolve(msg);
            waiters.splice(i, 1);
          }
        }
      },
    });

    const timer = setInterval(() => session.tick(), 250);
    timer.unref();

    const api = {
      session,
      socket,
      messages,
      sendOrder({ clOrdId, symbol, side = '1', qty, ordType = '2', price, tif }) {
        const { fixTimestamp } = require('./fix');
        return session.sendApplication('D', [
          [11, clOrdId], [55, symbol], [54, side], [38, qty], [40, ordType],
          ...(price !== undefined ? [[44, price]] : []),
          ...(tif !== undefined ? [[59, tif]] : []),
          [60, fixTimestamp()],
        ]);
      },
      cancelOrder({ clOrdId, origClOrdId, symbol, side = '1' }) {
        const { fixTimestamp } = require('./fix');
        return session.sendApplication('F', [
          [11, clOrdId], [41, origClOrdId], [55, symbol], [54, side],
          [60, fixTimestamp()],
        ]);
      },
      waitFor(predicate, timeoutMs = 5000) {
        const existing = messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const waiter = { predicate, resolve: res };
          waiters.push(waiter);
          setTimeout(() => {
            const i = waiters.indexOf(waiter);
            if (i >= 0) {
              waiters.splice(i, 1);
              rej(new Error('timed out waiting for FIX message'));
            }
          }, timeoutMs).unref();
        });
      },
      async close() {
        clearInterval(timer);
        try { session.logout(); } catch { /* already closed */ }
        socket.end();
      },
    };

    socket.on('connect', () => session.logon({ resetSeqNum: true }));
    socket.on('data', (chunk) => {
      for (const msg of parser.push(chunk)) session.handleMessage(msg);
    });
    socket.on('error', reject);
  });
}

module.exports = { createFixServer, connectFixClient };
