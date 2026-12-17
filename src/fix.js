'use strict';

/**
 * FIX 4.4 wire codec.
 *
 * A FIX message is a sequence of `tag=value` fields separated by SOH (0x01):
 *   8=FIX.4.4 | 9=<body length> | 35=<msg type> | ... | 10=<checksum>
 * BodyLength counts every byte after the 9= field up to and including the
 * SOH before 10=. CheckSum is the sum of every byte before 10=, mod 256,
 * rendered as three digits. Both are byte counts, not character counts, so
 * everything here works on Buffers internally.
 */

const SOH = '\x01';
const BEGIN_STRING = 'FIX.4.4';

const TAG_NAMES = {
  6: 'AvgPx', 7: 'BeginSeqNo', 8: 'BeginString', 9: 'BodyLength',
  10: 'CheckSum', 11: 'ClOrdID', 14: 'CumQty', 16: 'EndSeqNo',
  17: 'ExecID', 20: 'ExecTransType', 31: 'LastPx', 32: 'LastQty',
  34: 'MsgSeqNum', 35: 'MsgType', 36: 'NewSeqNo', 37: 'OrderID',
  38: 'OrderQty', 39: 'OrdStatus', 40: 'OrdType', 41: 'OrigClOrdID',
  43: 'PossDupFlag', 44: 'Price', 45: 'RefSeqNum', 49: 'SenderCompID',
  52: 'SendingTime', 54: 'Side', 55: 'Symbol', 56: 'TargetCompID',
  58: 'Text', 59: 'TimeInForce', 60: 'TransactTime', 98: 'EncryptMethod',
  108: 'HeartBtInt', 112: 'TestReqID', 123: 'GapFillFlag',
  141: 'ResetSeqNumFlag', 150: 'ExecType', 151: 'LeavesQty',
  434: 'CxlRejResponseTo', 102: 'CxlRejReason',
};

const MSG_TYPE_NAMES = {
  0: 'Heartbeat', 1: 'TestRequest', 2: 'ResendRequest', 3: 'Reject',
  4: 'SequenceReset', 5: 'Logout', 8: 'ExecutionReport', 9: 'OrderCancelReject',
  A: 'Logon', D: 'NewOrderSingle', F: 'OrderCancelRequest',
  G: 'OrderCancelReplaceRequest',
};

const ADMIN_TYPES = new Set(['0', '1', '2', '3', '4', '5', 'A']);

class FixError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FixError';
  }
}

function checksum(buffer) {
  let sum = 0;
  for (const byte of buffer) sum = (sum + byte) % 256;
  return String(sum).padStart(3, '0');
}

/**
 * Encode an ordered list of [tag, value] pairs. Tags 8, 9 and 10 are added
 * here and must not be supplied by the caller.
 */
function encodeMessage(fields) {
  for (const [tag, value] of fields) {
    if ([8, 9, 10].includes(Number(tag))) {
      throw new FixError(`tag ${tag} is managed by the codec`);
    }
    const text = String(value);
    if (text.includes(SOH)) {
      throw new FixError(`value for tag ${tag} contains a delimiter`);
    }
  }
  const body = fields.map(([t, v]) => `${t}=${v}`).join(SOH) + SOH;
  const header = `8=${BEGIN_STRING}${SOH}9=${Buffer.byteLength(body)}${SOH}`;
  const headAndBody = Buffer.from(header + body, 'utf8');
  return Buffer.concat([
    headAndBody,
    Buffer.from(`10=${checksum(headAndBody)}${SOH}`, 'utf8'),
  ]);
}

class FixMessage {
  constructor(fields) {
    this.fields = fields; // [[tagNumber, valueString], ...] in wire order
  }

  get(tag) {
    const hit = this.fields.find(([t]) => t === Number(tag));
    return hit ? hit[1] : undefined;
  }

  getAll(tag) {
    return this.fields.filter(([t]) => t === Number(tag)).map(([, v]) => v);
  }

  get msgType() { return this.get(35); }
  get seqNum() { return Number(this.get(34)); }
  get isAdmin() { return ADMIN_TYPES.has(this.msgType); }

  toPipeString() {
    return this.fields.map(([t, v]) => `${t}=${v}`).join('|') + '|';
  }
}

/** Parse and fully validate exactly one message. Throws FixError. */
function decodeMessage(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  const text = buf.toString('utf8');
  if (!text.endsWith(SOH)) throw new FixError('message does not end with SOH');

  const parts = text.slice(0, -1).split(SOH);
  const fields = parts.map((part) => {
    const eq = part.indexOf('=');
    if (eq <= 0) throw new FixError(`malformed field: ${JSON.stringify(part)}`);
    const tag = Number(part.slice(0, eq));
    if (!Number.isInteger(tag) || tag <= 0) throw new FixError(`bad tag in: ${part}`);
    return [tag, part.slice(eq + 1)];
  });

  if (fields.length < 4) throw new FixError('message too short');
  if (fields[0][0] !== 8 || fields[0][1] !== BEGIN_STRING) {
    throw new FixError(`expected 8=${BEGIN_STRING} first`);
  }
  if (fields[1][0] !== 9) throw new FixError('expected 9=BodyLength second');
  const last = fields[fields.length - 1];
  if (last[0] !== 10) throw new FixError('expected 10=CheckSum last');

  // BodyLength: bytes after the 9= field's SOH, up to and including the
  // SOH that precedes 10=.
  const headerEnd = text.indexOf(SOH, text.indexOf(SOH) + 1); // SOH after 9=
  const trailerStart = buf.length - 7; // "10=nnn<SOH>"
  const actualBody = trailerStart - (Buffer.byteLength(text.slice(0, headerEnd + 1)));
  const declaredBody = Number(fields[1][1]);
  if (!Number.isInteger(declaredBody) || declaredBody !== actualBody) {
    throw new FixError(`BodyLength mismatch: declared ${fields[1][1]}, actual ${actualBody}`);
  }

  const expected = checksum(buf.subarray(0, trailerStart));
  if (last[1] !== expected) {
    throw new FixError(`CheckSum mismatch: declared ${last[1]}, computed ${expected}`);
  }
  if (!fields.some(([t]) => t === 35)) throw new FixError('missing 35=MsgType');
  return new FixMessage(fields);
}

/**
 * Incremental stream parser for TCP: FIX has no length prefix on the whole
 * message, so framing comes from BodyLength. Feed arbitrary chunks; get
 * back every complete, validated message. Leading garbage before the next
 * 8=FIX.4.4 is discarded so a desynchronised stream can recover.
 */
class FixStreamParser {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)]);
    const messages = [];
    for (;;) {
      const msg = this._tryParseOne();
      if (!msg) break;
      messages.push(msg);
    }
    return messages;
  }

  _tryParseOne() {
    const marker = Buffer.from(`8=${BEGIN_STRING}${SOH}`, 'utf8');
    const start = this.buffer.indexOf(marker);
    if (start === -1) {
      // Keep a tail that could be the start of the marker split across chunks.
      const keep = Math.min(this.buffer.length, marker.length - 1);
      this.buffer = this.buffer.subarray(this.buffer.length - keep);
      return null;
    }
    if (start > 0) this.buffer = this.buffer.subarray(start);

    const firstSoh = this.buffer.indexOf(1);
    const secondSoh = this.buffer.indexOf(1, firstSoh + 1);
    if (secondSoh === -1) return null; // 9= field not complete yet
    const lengthField = this.buffer.subarray(firstSoh + 1, secondSoh).toString('utf8');
    const match = /^9=(\d+)$/.exec(lengthField);
    if (!match) throw new FixError(`expected 9=BodyLength, got ${JSON.stringify(lengthField)}`);

    const total = secondSoh + 1 + Number(match[1]) + 7; // + "10=nnn<SOH>"
    if (this.buffer.length < total) return null; // wait for the rest
    const raw = this.buffer.subarray(0, total);
    this.buffer = this.buffer.subarray(total);
    return decodeMessage(raw);
  }

  get bufferedBytes() { return this.buffer.length; }
}

/** Human-readable rendering: `35=MsgType(D NewOrderSingle)`. */
function prettyPrint(message) {
  const msg = message instanceof FixMessage ? message : decodeMessage(message);
  return msg.fields.map(([tag, value]) => {
    const name = TAG_NAMES[tag] || `Tag${tag}`;
    const gloss = tag === 35 && MSG_TYPE_NAMES[value] ? ` ${MSG_TYPE_NAMES[value]}` : '';
    return `${tag}=${name}(${value}${gloss})`;
  }).join('\n');
}

/** FIX UTCTimestamp: YYYYMMDD-HH:MM:SS.sss */
function fixTimestamp(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `-${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())}` +
    `.${p(date.getUTCMilliseconds(), 3)}`;
}

module.exports = {
  SOH, BEGIN_STRING, TAG_NAMES, MSG_TYPE_NAMES, ADMIN_TYPES,
  FixError, FixMessage, FixStreamParser,
  encodeMessage, decodeMessage, prettyPrint, fixTimestamp, checksum,
};
