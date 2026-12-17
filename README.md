# FixForge

A zero-dependency **FIX 4.4 session and order-entry engine** in Node.js:
the wire codec, the session state machine with sequence-number recovery,
an order lifecycle manager, and a TCP venue + client you can run against
each other. No npm install — everything is hand-rolled on `node:net`.

FIX (Financial Information eXchange) is how brokers, exchanges and
buy-side systems talk to each other. The interesting part is not sending
an order; it is what happens when a message is lost, duplicated, or the
counterparty goes silent. FixForge implements that machinery for real.

## Quick start

```bash
node src/cli.js demo     # logon -> NewOrderSingle -> fill -> logout over TCP
npm test                 # 35 tests, node:test, no dependencies
```

The demo starts a venue on an ephemeral port, logs on as `CLIENT`, sends
a limit buy for 100 ACME @ 10.5, and prints both ExecutionReports
(acknowledged, then filled) field by field with tag names.

Other commands:

```bash
node src/cli.js serve --port 5001
node src/cli.js encode --type D --field 11=ORD1 --field 55=ACME --field 54=1 --field 38=100 --field 40=2 --field 44=10.5
node src/cli.js decode '8=FIX.4.4|9=...|35=D|...|10=...|'
```

## How it is built

| Module | Responsibility |
| --- | --- |
| `src/fix.js` | Wire codec: `BodyLength`/`CheckSum` computed on bytes, strict decode validation, an incremental stream parser that frames messages out of arbitrary TCP chunks and resynchronises after garbage. |
| `src/session.js` | Session layer: Logon/Logout handshake, heartbeat + TestRequest timers, inbound gap detection with ResendRequest, out-of-order buffering, resend replay with `PossDupFlag`, and `SequenceReset-GapFill` substitution for admin messages. |
| `src/orders.js` | Order entry: NewOrderSingle validation (business rejects, not exceptions), partial/full fills with volume-weighted `AvgPx`, cancel and cancel/replace with `OrderCancelReject`, net positions. |
| `src/server.js` | TCP acceptor ("venue", optional auto-fill) and an initiator client with `sendOrder` / `waitFor` helpers. |
| `src/cli.js` | `demo`, `serve`, `encode`, `decode`. |

## Design decisions

- **Bytes, not strings.** `BodyLength` and `CheckSum` are byte counts, so
  the codec encodes to `Buffer` and validates on `Buffer`. Framing a TCP
  stream comes from `BodyLength` — FIX has no whole-message length prefix.
- **Recovery is the point.** An inbound sequence gap triggers a
  `ResendRequest (35=2)` and later messages are buffered, not dropped,
  until the gap fills. On the sending side, application messages are
  replayed verbatim with `43=PossDupFlag=Y` and their original sequence
  numbers, while admin messages are skipped with a single
  `SequenceReset-GapFill` covering the run — resending a Heartbeat would
  corrupt the counterparty's numbering.
- **Too-low sequence is fatal, duplicates are not.** A sequence number
  below expected without `PossDupFlag` means the counterparty lost state,
  so the session logs out; with the flag it is a harmless replay and is
  ignored. That distinction is the core of FIX session semantics.
- **Injected transport and clock.** `FixSession` takes `send`, callbacks
  and a `now()` function, so heartbeat escalation (heartbeat →
  TestRequest at 1.5× interval → timeout at 2.5×) is tested by advancing
  a fake clock, not by sleeping.
- **Business rejects are messages, not exceptions.** An invalid order
  gets an `ExecutionReport` with `39=8` and a reason in `58=Text`, the
  way a real venue answers; only wire/session violations throw.

## Example

```js
const { createFixServer, connectFixClient } = require('./src/server');

const venue = createFixServer({ autoFillPrice: 100 });
const port = await venue.listen(0);

const client = await connectFixClient({ port });
client.sendOrder({ clOrdId: 'ORD-1', symbol: 'ACME', qty: 100, price: 10.5 });
const filled = await client.waitFor(m => m.msgType === '8' && m.get(39) === '2');
console.log(filled.get(14), filled.get(6)); // CumQty, AvgPx
await client.close();
await venue.close();
```

## Scope

FIX 4.4 subset: session messages (Logon, Logout, Heartbeat, TestRequest,
ResendRequest, SequenceReset, Reject) and order entry (NewOrderSingle,
OrderCancelRequest, OrderCancelReplaceRequest, ExecutionReport,
OrderCancelReject) for market/limit orders. No TLS, no repeating-group
schema validation, no persistence of the message store across restarts —
those are the natural next steps and the seams are where they would go.

## Tests

```bash
npm test
```

35 tests across codec framing/checksum validation, session recovery and
timers, order lifecycle, and full TCP round trips.

## License

MIT
