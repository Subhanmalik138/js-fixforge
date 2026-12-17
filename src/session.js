'use strict';

/**
 * FIX 4.4 session layer.
 *
 * The session owns sequence numbers in both directions, the Logon/Logout
 * handshake, heartbeats and TestRequests, and recovery: when an inbound
 * sequence gap appears it asks for a resend, buffers out-of-order messages,
 * and replays its own stored messages on request — substituting
 * SequenceReset-GapFill for admin messages, which must never be resent.
 *
 * Transport is injected: `send(buffer)` writes bytes, `onApplication(msg)`
 * receives validated application messages in sequence order, and `onEvent`
 * observes lifecycle events. Time is injected too, so heartbeat behaviour
 * is testable without sleeping.
 */

const { encodeMessage, decodeMessage, fixTimestamp, FixError } = require('./fix');

class FixSession {
  constructor({
    senderCompId,
    targetCompId,
    heartbeatSec = 30,
    isAcceptor = false,
    send = () => {},
    onApplication = () => {},
    onEvent = () => {},
    now = () => new Date(),
  } = {}) {
    if (!senderCompId || !targetCompId) {
      throw new FixError('senderCompId and targetCompId are required');
    }
    this.senderCompId = senderCompId;
    this.targetCompId = targetCompId;
    this.heartbeatSec = heartbeatSec;
    this.isAcceptor = isAcceptor;
    this.send = send;
    this.onApplication = onApplication;
    this.onEvent = onEvent;
    this.now = now;

    this.state = 'disconnected'; // disconnected|logonSent|active|logoutSent|closed
    this.nextOutSeq = 1;
    this.expectedInSeq = 1;
    this.store = new Map(); // out seq -> fields, for resends
    this.pending = new Map(); // in seq -> message held behind a gap
    this.lastSentAt = null;
    this.lastReceivedAt = null;
    this.testRequestSentAt = null;
    this.testRequestId = 0;
  }

  // ---- outbound ---------------------------------------------------------

  _send(msgType, extraFields = [], { seqOverride = null, possDup = false } = {}) {
    const seq = seqOverride ?? this.nextOutSeq;
    const fields = [
      [35, msgType],
      [49, this.senderCompId],
      [56, this.targetCompId],
      [34, seq],
      ...(possDup ? [[43, 'Y']] : []),
      [52, fixTimestamp(this.now())],
      ...extraFields,
    ];
    if (seqOverride === null) {
      this.store.set(seq, fields);
      this.nextOutSeq += 1;
    }
    this.lastSentAt = this.now();
    const raw = encodeMessage(fields);
    this.send(raw);
    return raw;
  }

  /** Send an application message (e.g. 35=D). Only valid while active. */
  sendApplication(msgType, fields = []) {
    if (this.state !== 'active') {
      throw new FixError(`cannot send ${msgType} while session is ${this.state}`);
    }
    return this._send(msgType, fields);
  }

  logon({ resetSeqNum = false } = {}) {
    if (this.isAcceptor) throw new FixError('acceptor waits for Logon, it does not send first');
    if (resetSeqNum) this._resetSequences();
    this.state = 'logonSent';
    return this._send('A', [
      [98, 0],
      [108, this.heartbeatSec],
      ...(resetSeqNum ? [[141, 'Y']] : []),
    ]);
  }

  logout(text) {
    if (this.state === 'closed' || this.state === 'disconnected') return null;
    const raw = this._send('5', text ? [[58, text]] : []);
    this.state = this.state === 'active' ? 'logoutSent' : 'closed';
    return raw;
  }

  heartbeat(testReqId) {
    return this._send('0', testReqId ? [[112, testReqId]] : []);
  }

  testRequest() {
    this.testRequestId += 1;
    this.testRequestSentAt = this.now();
    return this._send('1', [[112, `TR-${this.testRequestId}`]]);
  }

  _resetSequences() {
    this.nextOutSeq = 1;
    this.expectedInSeq = 1;
    this.store.clear();
    this.pending.clear();
  }

  // ---- inbound ----------------------------------------------------------

  /** Feed raw bytes for exactly one message. */
  handleRaw(raw) {
    return this.handleMessage(decodeMessage(raw));
  }

  handleMessage(msg) {
    this.lastReceivedAt = this.now();
    if (msg.get(49) !== this.targetCompId || msg.get(56) !== this.senderCompId) {
      this.onEvent({ type: 'compIdMismatch', msg });
      this.logout('CompID mismatch');
      this.state = 'closed';
      return;
    }

    const seq = msg.seqNum;
    if (!Number.isInteger(seq) || seq < 1) {
      this._reject(msg, 'missing or invalid MsgSeqNum');
      return;
    }

    // SequenceReset is allowed to jump the expected number forward.
    if (msg.msgType === '4') {
      const newSeq = Number(msg.get(36));
      if (Number.isInteger(newSeq) && newSeq > this.expectedInSeq) {
        this.expectedInSeq = newSeq;
        this.onEvent({ type: 'sequenceReset', newSeq });
        this._drainPending();
      }
      return;
    }

    if (seq < this.expectedInSeq) {
      if (msg.get(43) === 'Y') {
        this.onEvent({ type: 'possDupIgnored', seq });
        return;
      }
      // A lower-than-expected sequence without PossDupFlag is fatal in FIX:
      // the counterparty has lost state and the session must be torn down.
      this.onEvent({ type: 'seqTooLow', seq, expected: this.expectedInSeq });
      this.logout(`MsgSeqNum too low, expecting ${this.expectedInSeq} but received ${seq}`);
      this.state = 'closed';
      return;
    }

    if (seq > this.expectedInSeq) {
      this.pending.set(seq, msg);
      this.onEvent({ type: 'gap', expected: this.expectedInSeq, received: seq });
      this._send('2', [[7, this.expectedInSeq], [16, 0]]); // 16=0 means "to infinity"
      return;
    }

    this.expectedInSeq += 1;
    this._dispatch(msg);
    this._drainPending();
  }

  _drainPending() {
    while (this.pending.has(this.expectedInSeq)) {
      const msg = this.pending.get(this.expectedInSeq);
      this.pending.delete(this.expectedInSeq);
      this.expectedInSeq += 1;
      this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    switch (msg.msgType) {
      case 'A': return this._onLogon(msg);
      case '5': return this._onLogout(msg);
      case '0': // Heartbeat: proof of life, clears any outstanding test.
        this.testRequestSentAt = null;
        this.onEvent({ type: 'heartbeat', testReqId: msg.get(112) });
        return undefined;
      case '1': // TestRequest must be answered with a Heartbeat echoing 112.
        return this.heartbeat(msg.get(112));
      case '2': return this._onResendRequest(msg);
      case '3':
        this.onEvent({ type: 'reject', refSeqNum: msg.get(45), text: msg.get(58) });
        return undefined;
      default:
        if (this.state !== 'active') {
          this._reject(msg, `application message before Logon (state=${this.state})`);
          return undefined;
        }
        this.onApplication(msg);
        return undefined;
    }
  }

  _onLogon(msg) {
    if (msg.get(98) !== '0') {
      this.logout('only EncryptMethod 0 (none) is supported');
      this.state = 'closed';
      return;
    }
    const theirHeartbeat = Number(msg.get(108));
    if (Number.isInteger(theirHeartbeat) && theirHeartbeat > 0) {
      this.heartbeatSec = theirHeartbeat;
    }
    if (msg.get(141) === 'Y' && this.isAcceptor) {
      // Counterparty asked to reset: our outbound numbering restarts too.
      this.nextOutSeq = 1;
      this.store.clear();
    }
    const wasActive = this.state === 'active';
    this.state = 'active';
    this.onEvent({ type: 'logon', seq: msg.seqNum });
    if (this.isAcceptor && !wasActive) {
      this._send('A', [[98, 0], [108, this.heartbeatSec]]);
    }
  }

  _onLogout(msg) {
    this.onEvent({ type: 'logout', text: msg.get(58) });
    if (this.state === 'active') this._send('5', []);
    this.state = 'closed';
  }

  _onResendRequest(msg) {
    const begin = Number(msg.get(7));
    let end = Number(msg.get(16));
    if (!Number.isInteger(begin) || begin < 1) {
      this._reject(msg, 'ResendRequest needs a valid BeginSeqNo');
      return;
    }
    const lastSent = this.nextOutSeq - 1;
    if (!Number.isInteger(end) || end === 0 || end > lastSent) end = lastSent;

    let seq = begin;
    while (seq <= end) {
      const stored = this.store.get(seq);
      const type = stored?.find(([t]) => t === 35)?.[1];
      if (stored && !['0', '1', '2', '3', '4', '5', 'A'].includes(type)) {
        // Resend the application message verbatim, flagged PossDup, keeping
        // its original sequence number (and original SendingTime in 52;
        // a production engine would add 122=OrigSendingTime).
        const fields = stored.filter(([t]) => t !== 43);
        const withDup = [...fields.slice(0, 4), [43, 'Y'], ...fields.slice(4)];
        this.send(encodeMessage(withDup));
        this.lastSentAt = this.now();
        seq += 1;
      } else {
        // Admin messages (and holes) are skipped with one GapFill covering
        // the whole run, pointing at the next sequence to expect.
        let next = seq + 1;
        while (next <= end) {
          const f = this.store.get(next);
          const t = f?.find(([tag]) => tag === 35)?.[1];
          if (f && !['0', '1', '2', '3', '4', '5', 'A'].includes(t)) break;
          next += 1;
        }
        this._send('4', [[123, 'Y'], [36, next]], { seqOverride: seq });
        seq = next;
      }
    }
    this.onEvent({ type: 'resendServed', begin, end });
  }

  _reject(msg, text) {
    this.onEvent({ type: 'rejectSent', refSeqNum: msg.seqNum, text });
    if (this.state !== 'closed') {
      this._send('3', [[45, msg.seqNum], [58, text]]);
    }
  }

  // ---- timers -----------------------------------------------------------

  /**
   * Drive heartbeat timers. Call periodically (the TCP layer does this on
   * an interval). Returns the action taken, for observability in tests.
   */
  tick() {
    if (this.state !== 'active') return 'idle';
    const nowMs = this.now().getTime();
    const hbMs = this.heartbeatSec * 1000;

    if (this.lastReceivedAt && nowMs - this.lastReceivedAt.getTime() >= hbMs * 2.5
        && this.testRequestSentAt) {
      this.onEvent({ type: 'heartbeatTimeout' });
      this.logout('heartbeat timeout');
      this.state = 'closed';
      return 'timeout';
    }
    if (this.lastReceivedAt && nowMs - this.lastReceivedAt.getTime() >= hbMs * 1.5
        && !this.testRequestSentAt) {
      this.testRequest();
      return 'testRequest';
    }
    if (!this.lastSentAt || nowMs - this.lastSentAt.getTime() >= hbMs) {
      this.heartbeat();
      return 'heartbeat';
    }
    return 'idle';
  }
}

module.exports = { FixSession };
