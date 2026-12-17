#!/usr/bin/env node
'use strict';

/**
 * fixforge CLI
 *   fixforge demo                     logon -> order -> fill -> logout over TCP
 *   fixforge serve [--port 5001]      run the venue (auto-fills orders)
 *   fixforge decode '<35=D|11=...|>'  validate + pretty-print a message
 *   fixforge encode --type D --field 11=ORD1 --field 55=ACME ...
 */

const { encodeMessage, decodeMessage, prettyPrint, SOH } = require('./fix');
const { createFixServer, connectFixClient } = require('./server');

function usage() {
  console.log([
    'fixforge — FIX 4.4 session & order-entry engine',
    '',
    '  demo                      full logon/order/fill/logout round trip',
    '  serve [--port 5001]       run the venue (auto-fills accepted orders)',
    "  decode '<35=D|11=X|...>' validate and pretty-print a pipe-form message",
    '  encode --type D --field 11=ORD1 --field 55=ACME --field 54=1 --field 38=100 --field 40=2 --field 44=10.5',
  ].join('\n'));
}

async function demo() {
  const venue = createFixServer({ autoFillPrice: 100 });
  const port = await venue.listen(0);
  console.log(`venue listening on 127.0.0.1:${port}`);

  const client = await connectFixClient({
    port,
    onMessage: (msg) => {
      console.log(`\n<-- ${msg.get(35) === '8' ? 'ExecutionReport' : msg.msgType}`);
      console.log(prettyPrint(msg));
    },
  });
  console.log('logon acknowledged');

  client.sendOrder({ clOrdId: 'ORD-1', symbol: 'ACME', side: '1', qty: 100, price: 10.5 });
  const filled = await client.waitFor(
    (m) => m.msgType === '8' && m.get(11) === 'ORD-1' && m.get(39) === '2',
  );
  console.log(`\norder filled: cumQty=${filled.get(14)} avgPx=${filled.get(6)}`);
  console.log('positions:', JSON.stringify(venue.orders.positions()));

  await client.close();
  await venue.close();
  console.log('logout complete');
}

async function serve(args) {
  const portIdx = args.indexOf('--port');
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 5001;
  const venue = createFixServer({
    autoFillPrice: 100,
    onEvent: (e) => console.log('event:', e.type),
  });
  const actual = await venue.listen(port);
  console.log(`fixforge venue on 127.0.0.1:${actual} (SenderCompID=EXCHANGE, auto-fill on)`);
}

function decode(args) {
  const input = args[0];
  if (!input) throw new Error('decode needs a pipe-form message');
  const raw = input.replace(/\|/g, SOH);
  const msg = decodeMessage(raw.endsWith(SOH) ? raw : raw + SOH);
  console.log(prettyPrint(msg));
  console.log('\nvalid: BodyLength and CheckSum verified');
}

function encode(args) {
  const typeIdx = args.indexOf('--type');
  if (typeIdx < 0) throw new Error('encode needs --type <MsgType>');
  const fields = [[35, args[typeIdx + 1]]];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--field') {
      const [tag, ...rest] = args[i + 1].split('=');
      fields.push([Number(tag), rest.join('=')]);
    }
  }
  const raw = encodeMessage(fields);
  console.log(raw.toString('utf8').replaceAll(SOH, '|'));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'demo': return demo();
    case 'serve': return serve(args);
    case 'decode': return decode(args);
    case 'encode': return encode(args);
    default: usage(); return undefined;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  });
}
