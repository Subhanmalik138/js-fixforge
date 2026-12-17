'use strict';

/**
 * Order-entry application layer: validates NewOrderSingle (35=D), tracks
 * the order lifecycle, and produces ExecutionReports (35=8) and
 * OrderCancelRejects (35=9).
 *
 * OrdStatus (39): 0 New, 1 Partially filled, 2 Filled, 4 Canceled,
 * 8 Rejected. ExecType (150) mirrors it, with F for a trade.
 * Quantities and prices are plain numbers; AvgPx is volume-weighted and
 * rounded to 6dp so reports are stable to compare in tests.
 */

const TERMINAL = new Set(['2', '4', '8']);
const SIDES = { 1: 'Buy', 2: 'Sell' };
const ORD_TYPES = { 1: 'Market', 2: 'Limit' };

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

class OrderManager {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.orders = new Map(); // ClOrdID -> order
    this.orderSeq = 0;
    this.execSeq = 0;
    this.fills = []; // {symbol, side, qty, price, clOrdId}
  }

  _nextExecId() {
    this.execSeq += 1;
    return `E${this.execSeq}`;
  }

  /** Build an ExecutionReport field list for an order's current state. */
  _report(order, execType, extra = []) {
    const { fixTimestamp } = require('./fix');
    return [
      [37, order.orderId],
      [11, order.clOrdId],
      ...(order.origClOrdId ? [[41, order.origClOrdId]] : []),
      [17, this._nextExecId()],
      [150, execType],
      [39, order.status],
      [55, order.symbol],
      [54, order.side],
      [38, order.qty],
      ...(order.price !== null ? [[44, order.price]] : []),
      [14, order.cumQty],
      [151, order.leavesQty],
      [6, round6(order.avgPx)],
      ...extra,
      [60, fixTimestamp(this.now())],
    ];
  }

  _rejectedReport(clOrdId, symbol, side, qty, text) {
    const { fixTimestamp } = require('./fix');
    this.orderSeq += 1;
    return [
      [37, `O${this.orderSeq}`],
      [11, clOrdId ?? 'UNKNOWN'],
      [17, this._nextExecId()],
      [150, '8'],
      [39, '8'],
      [55, symbol ?? 'UNKNOWN'],
      [54, side ?? '1'],
      [38, qty ?? 0],
      [14, 0],
      [151, 0],
      [6, 0],
      [58, text],
      [60, fixTimestamp(this.now())],
    ];
  }

  /**
   * Validate and accept a NewOrderSingle. `get(tag)` reads the message.
   * Always returns ExecutionReport fields — a validation failure is a
   * business reject (39=8), not an exception, exactly as on a real venue.
   */
  submit(get) {
    const clOrdId = get(11);
    const symbol = get(55);
    const side = get(54);
    const qty = Number(get(38));
    const ordType = get(40);
    const price = get(44) === undefined ? null : Number(get(44));

    const reject = (text) => this._rejectedReport(clOrdId, symbol, side, qty, text);
    if (!clOrdId) return reject('missing ClOrdID (11)');
    if (this.orders.has(clOrdId)) return reject(`duplicate ClOrdID ${clOrdId}`);
    if (!symbol) return reject('missing Symbol (55)');
    if (!SIDES[side]) return reject(`invalid Side (54): ${side}`);
    if (!Number.isFinite(qty) || qty <= 0) return reject(`invalid OrderQty (38): ${get(38)}`);
    if (!ORD_TYPES[ordType]) return reject(`unsupported OrdType (40): ${ordType}`);
    if (ordType === '2' && (!Number.isFinite(price) || price <= 0)) {
      return reject('limit order requires a positive Price (44)');
    }
    if (ordType === '1' && price !== null) return reject('market order must not carry Price (44)');

    this.orderSeq += 1;
    const order = {
      orderId: `O${this.orderSeq}`,
      clOrdId,
      origClOrdId: null,
      symbol,
      side,
      qty,
      ordType,
      price: ordType === '2' ? price : null,
      tif: get(59) ?? '0',
      status: '0',
      cumQty: 0,
      leavesQty: qty,
      avgPx: 0,
    };
    this.orders.set(clOrdId, order);
    return this._report(order, '0');
  }

  /**
   * Apply a fill. Returns ExecutionReport fields, or null when the fill
   * cannot apply (unknown/terminal order, overfill) so the caller can log
   * it instead of corrupting state.
   */
  fill(clOrdId, qty, price) {
    const order = this.orders.get(clOrdId);
    if (!order || TERMINAL.has(order.status)) return null;
    if (!(qty > 0) || !(price > 0) || qty > order.leavesQty) return null;

    const newCum = order.cumQty + qty;
    order.avgPx = (order.avgPx * order.cumQty + price * qty) / newCum;
    order.cumQty = newCum;
    order.leavesQty = order.qty - newCum;
    order.status = order.leavesQty === 0 ? '2' : '1';
    this.fills.push({ symbol: order.symbol, side: order.side, qty, price, clOrdId });
    return this._report(order, 'F', [[32, qty], [31, price]]);
  }

  /** OrderCancelRequest (35=F): 41=OrigClOrdID, 11=new ClOrdID. */
  cancel(get) {
    const origClOrdId = get(41);
    const clOrdId = get(11);
    const order = this.orders.get(origClOrdId);
    const reject = (reason, text) => [
      [37, order ? order.orderId : 'NONE'],
      [11, clOrdId ?? 'UNKNOWN'],
      [41, origClOrdId ?? 'UNKNOWN'],
      [39, order ? order.status : '8'],
      [434, '1'], // CxlRejResponseTo: Order Cancel Request
      [102, reason],
      [58, text],
    ];
    if (!order) return { type: '9', fields: reject('1', `unknown OrigClOrdID ${origClOrdId}`) };
    if (TERMINAL.has(order.status)) {
      return { type: '9', fields: reject('0', `order already ${order.status === '2' ? 'filled' : 'terminal'}`) };
    }
    order.status = '4';
    order.leavesQty = 0;
    order.origClOrdId = origClOrdId;
    // The cancel's own ClOrdID becomes the live identifier for the order.
    this.orders.delete(origClOrdId);
    order.clOrdId = clOrdId ?? origClOrdId;
    this.orders.set(order.clOrdId, order);
    return { type: '8', fields: this._report(order, '4') };
  }

  /** OrderCancelReplaceRequest (35=G): amend qty and/or limit price. */
  replace(get) {
    const origClOrdId = get(41);
    const clOrdId = get(11);
    const order = this.orders.get(origClOrdId);
    const reject = (text) => ({
      type: '9',
      fields: [
        [37, order ? order.orderId : 'NONE'],
        [11, clOrdId ?? 'UNKNOWN'],
        [41, origClOrdId ?? 'UNKNOWN'],
        [39, order ? order.status : '8'],
        [434, '2'], // Order Cancel/Replace Request
        [102, order ? '0' : '1'],
        [58, text],
      ],
    });
    if (!order) return reject(`unknown OrigClOrdID ${origClOrdId}`);
    if (TERMINAL.has(order.status)) return reject('order is terminal');

    const newQty = get(38) === undefined ? order.qty : Number(get(38));
    const newPrice = get(44) === undefined ? order.price : Number(get(44));
    if (!Number.isFinite(newQty) || newQty < order.cumQty) {
      return reject(`OrderQty ${get(38)} is below CumQty ${order.cumQty}`);
    }
    if (order.ordType === '2' && (!Number.isFinite(newPrice) || newPrice <= 0)) {
      return reject('limit order requires a positive Price (44)');
    }
    order.qty = newQty;
    order.price = newPrice;
    order.leavesQty = newQty - order.cumQty;
    order.status = order.leavesQty === 0 ? '2' : (order.cumQty > 0 ? '1' : '0');
    order.origClOrdId = origClOrdId;
    this.orders.delete(origClOrdId);
    order.clOrdId = clOrdId ?? origClOrdId;
    this.orders.set(order.clOrdId, order);
    return { type: '8', fields: this._report(order, '5') }; // ExecType 5 = Replaced
  }

  getOrder(clOrdId) {
    return this.orders.get(clOrdId);
  }

  /** Net signed position per symbol from all fills (buy +, sell -). */
  positions() {
    const net = {};
    for (const f of this.fills) {
      net[f.symbol] = (net[f.symbol] ?? 0) + (f.side === '1' ? f.qty : -f.qty);
    }
    return net;
  }
}

module.exports = { OrderManager, TERMINAL };
