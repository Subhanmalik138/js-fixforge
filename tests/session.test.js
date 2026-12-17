'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { encodeMessage, decodeMessage } = require('../src/fix');
const { FixSession } = require('../src/session');

/** Two sessions wired back to back, with a controllable clock. */
function pair() {
  let nowMs = Date.UTC(2026, 11, 17, 15, 0, 0);
  const now = () => new Date(nowMs);
  const wire = { toServer: [], toClient: [] };
  const clientEvents = [];
  const serverEvents = [];
  const serverApp = [];
  const clientApp = [];

  const server = new FixSession({
    senderCompId: 'EXCHANGE', targetCompId: 'CLIENT', isAcceptor: true,
    heartbeatSec: 30, now,
    send: (buf) => wire.toClient.push(decodeMessage(buf)),
    onApplication: (m) => serverApp.push(m),
    onEvent: (e) => serverEvents.push(e),
  });
  const client = new FixSession({
    senderCompId: 'CLIENT', targetCompId: 'EXCHANGE',
    heartbeatSec: 30, now,
    send: (buf) => wire.toServer.push(decodeMessage(buf)),
    onApplication: (m) => clientApp.push(m),
    onEvent: (e) => clientEvents.push(e),
  });

  const pump = () => {
    while (wire.toServer.length || wire.toClient.length) {
      while (wire.toServer.length) server.handleMessage(wire.toServer.shift());
      while (wire.toClient.length) client.handleMessage(wire.toClient.shift());
    }
  };
  const logon = () => { client.logon({ resetSeqNum: true }); pump(); };
  return {
    client, server, wire, pump, logon, clientEvents, serverEvents, serverApp, clientApp,
    advance: (ms) => { nowMs += ms; },
  };
}

test('logon handshake activates both sides with sequence numbers flowing', () => {
  const { client, server, logon } = pair();
  logon();
  assert.equal(client.state, 'active');
  assert.equal(server.state, 'active');
  assert.equal(client.expectedInSeq, 2); // server Logon was seq 1
  assert.equal(server.expectedInSeq, 2);
});

test('application messages before logon are rejected, not delivered', () => {
  const { server, serverApp, wire } = pair();
  server.handleMessage(decodeMessage(encodeMessage([
    [35, 'D'], [49, 'CLIENT'], [56, 'EXCHANGE'], [34, 1], [11, 'X'],
  ])));
  assert.equal(serverApp.length, 0);
  assert.equal(wire.toClient.at(-1).msgType, '3'); // Reject
});

test('compID mismatch tears the session down', () => {
  const { server, serverEvents } = pair();
  server.handleMessage(decodeMessage(encodeMessage([
    [35, 'A'], [49, 'INTRUDER'], [56, 'EXCHANGE'], [34, 1], [98, 0], [108, 30],
  ])));
  assert.equal(server.state, 'closed');
  assert.equal(serverEvents[0].type, 'compIdMismatch');
});

test('sequence gap triggers ResendRequest and buffers until filled', () => {
  const { client, server, logon, wire, serverApp, pump } = pair();
  logon();
  // Hand-craft seq 3 arriving before seq 2.
  const mk = (seq, id) => decodeMessage(encodeMessage([
    [35, 'D'], [49, 'CLIENT'], [56, 'EXCHANGE'], [34, seq], [11, id],
  ]));
  server.handleMessage(mk(3, 'ORD-3'));
  assert.equal(serverApp.length, 0);
  const resend = wire.toClient.find((m) => m.msgType === '2');
  assert.ok(resend, 'server asked for a resend');
  assert.equal(resend.get(7), '2');
  assert.equal(resend.get(16), '0');

  server.handleMessage(mk(2, 'ORD-2'));
  assert.deepEqual(serverApp.map((m) => m.get(11)), ['ORD-2', 'ORD-3']);
  pump();
  assert.equal(client.state, 'active');
});

test('resend replays application messages with PossDup and gap-fills admin', () => {
  const { client, server, logon, wire, pump } = pair();
  logon();
  client.sendApplication('D', [[11, 'ORD-1']]); // client seq 2
  client.heartbeat(); // client seq 3 (admin)
  client.sendApplication('D', [[11, 'ORD-2']]); // client seq 4
  wire.toServer.length = 0; // pretend all three were lost

  client.handleMessage(decodeMessage(encodeMessage([
    [35, '2'], [49, 'EXCHANGE'], [56, 'CLIENT'], [34, 2], [7, 2], [16, 0],
  ])));
  const replay = wire.toServer;
  assert.deepEqual(replay.map((m) => m.msgType), ['D', '4', 'D']);
  assert.equal(replay[0].get(43), 'Y');
  assert.equal(replay[0].seqNum, 2);
  assert.equal(replay[1].get(123), 'Y'); // GapFillFlag
  assert.equal(replay[1].get(36), '4'); // next expected
  assert.equal(replay[1].seqNum, 3);
  assert.equal(replay[2].seqNum, 4);
  pump();
});

test('seq too low without PossDupFlag is fatal; with it, ignored', () => {
  const { server, logon, serverEvents } = pair();
  logon();
  const dup = (possDup) => decodeMessage(encodeMessage([
    [35, '0'], [49, 'CLIENT'], [56, 'EXCHANGE'], [34, 1],
    ...(possDup ? [[43, 'Y']] : []),
  ]));
  server.handleMessage(dup(true));
  assert.equal(server.state, 'active');
  assert.ok(serverEvents.some((e) => e.type === 'possDupIgnored'));
  server.handleMessage(dup(false));
  assert.equal(server.state, 'closed');
  assert.ok(serverEvents.some((e) => e.type === 'seqTooLow'));
});

test('TestRequest is answered with a Heartbeat echoing 112', () => {
  const { client, logon, wire } = pair();
  logon();
  client.handleMessage(decodeMessage(encodeMessage([
    [35, '1'], [49, 'EXCHANGE'], [56, 'CLIENT'], [34, 2], [112, 'HELLO'],
  ])));
  const hb = wire.toServer.at(-1);
  assert.equal(hb.msgType, '0');
  assert.equal(hb.get(112), 'HELLO');
});

test('tick sends heartbeat, then TestRequest, then times out', () => {
  const { client, logon, advance, wire } = pair();
  logon();
  advance(31_000);
  assert.equal(client.tick(), 'heartbeat');
  advance(20_000); // 51s since last received > 1.5 * 30s
  assert.equal(client.tick(), 'testRequest');
  advance(30_000); // 81s > 2.5 * 30s with a test outstanding
  assert.equal(client.tick(), 'timeout');
  assert.equal(client.state, 'closed');
  assert.ok(wire.toServer.some((m) => m.msgType === '5'));
});

test('logout handshake closes both sides', () => {
  const { client, server, logon, pump } = pair();
  logon();
  client.logout('done for the day');
  pump();
  assert.equal(server.state, 'closed');
  assert.equal(client.state, 'closed');
});

test('sendApplication refuses to run before logon', () => {
  const { client } = pair();
  assert.throws(() => client.sendApplication('D', [[11, 'X']]), /disconnected/);
});
