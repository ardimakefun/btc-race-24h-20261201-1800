import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_TS = path.resolve(__dirname, '..', 'main.ts');

function makeHello(warmupBars = 0) {
  return {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: [{ symbol: 'CBBTC', mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', price_scale: 5, qty_scale: 8 }],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
    bar_interval: '1m',
    first_close_ms: 1796061660000,
    caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10000, shorts: false, leverage: false },
    fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '1000000' },
    latency_bars: 1,
    ...(warmupBars > 0 ? { warmup_bars: warmupBars } : {}),
  };
}

function runBot(messages) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
  const res = spawnSync(process.execPath, [MAIN_TS], { input, encoding: 'utf8' });
  assert.equal(res.status, 0, `bot exited ${res.status}: ${res.stderr}`);
  return res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function makeSequence(prices, { warmupBars = 0, gapIndices = new Set() } = {}) {
  const hello = makeHello(warmupBars);
  const msgs = [hello];
  let cash = 1_000_000_000n;
  let qty = 0n;
  let cost = 0n;
  let pendingFill = null;

  for (let seq = 0; seq < prices.length; seq++) {
    const t = hello.first_close_ms + seq * 60_000;
    const p = BigInt(prices[seq]);
    const fills = [];
    if (pendingFill && !gapIndices.has(seq)) {
      if (pendingFill.side === 'buy') {
        const amt = BigInt(pendingFill.notional_quote_units);
        const spend = (amt * 9996n) / 10000n;
        const fillQty = (spend * 10n ** 13n) / (p * 10n ** 6n);
        cash -= amt;
        qty += fillQty;
        cost += amt;
        fills.push({ client_id: pendingFill.client_id, symbol: 'CBBTC', side: 'buy', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: t, price: String(p), qty: String(fillQty), notional_quote_units: String(amt), fee_quote_units: String(amt - spend) });
      } else {
        const sellQty = BigInt(pendingFill.qty);
        const gross = (sellQty * p * 10n ** 6n) / 10n ** 13n;
        const proceeds = (gross * 9996n) / 10000n;
        cash += proceeds;
        cost = qty === sellQty ? 0n : (cost * (qty - sellQty)) / qty;
        qty -= sellQty;
        fills.push({ client_id: pendingFill.client_id, symbol: 'CBBTC', side: 'sell', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: t, price: String(p), qty: String(sellQty), notional_quote_units: String(proceeds), fee_quote_units: String(gross - proceeds) });
      }
      pendingFill = null;
    }

    const equity = cash + (qty * p * 10n ** 6n) / 10n ** 13n;
    const bars = gapIndices.has(seq)
      ? []
      : [{ symbol: 'CBBTC', t, o: String(p), h: String(p), l: String(p), c: String(p), v: null, o_depth: ['900000000000'], c_depth: ['900000000000'] }];
    msgs.push({
      type: 'batch',
      seq,
      t,
      bars,
      fills,
      account: {
        cash_quote_units: String(cash),
        positions: qty > 0n ? [{ symbol: 'CBBTC', qty: String(qty), cost_quote_units: String(cost) }] : [],
        equity_quote_units: String(equity),
      },
    });
  }
  msgs.push({ type: 'done', seq: prices.length, reason: 'end_of_data', account: msgs[msgs.length - 1].account });
  return msgs;
}

test('deterministic output across repeated runs with warmup and gaps', () => {
  const prices = [];
  for (let i = 0; i < 160; i++) {
    prices.push(i < 50 ? 6000000000 : 6000000000 + (i - 50) * 1500000);
  }
  const msgs = makeSequence(prices, { warmupBars: 10, gapIndices: new Set([25, 70]) });
  const r1 = runBot(msgs);
  const r2 = runBot(msgs);
  assert.deepEqual(r1, r2);
  assert.equal(r1.length, prices.length);
  // Warmup bars 0..9 must emit zero orders; gap bars 25 and 70 must emit zero orders.
  for (let i = 0; i < 10; i++) assert.equal(r1[i].orders.length, 0);
  assert.equal(r1[25].orders.length, 0);
  assert.equal(r1[70].orders.length, 0);
});

test('triggers minimal guardrail probe after 23h in pure bear market without crashing', () => {
  const prices = [];
  for (let i = 0; i < 1410; i++) {
    prices.push(6000000000 - i * 100000);
  }
  const msgs = makeSequence(prices);
  const replies = runBot(msgs);
  const nonEmpty = replies.filter((r) => r.orders.length > 0);
  assert.ok(nonEmpty.length >= 1, 'expected late-session probe order in pure downtrend');
  assert.equal(nonEmpty[0].orders[0].side, 'buy');
  assert.equal(nonEmpty[0].orders[0].notional_quote_units, '2000000');
});

async function runLockstep(prices) {
  const hello = makeHello(0);
  const child = spawn(process.execPath, [MAIN_TS], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iter = lines[Symbol.asyncIterator]();

  let cash = 1_000_000_000n;
  let qty = 0n;
  let cost = 0n;
  let pendingOrders = [];
  const history = [];

  child.stdin.write(JSON.stringify(hello) + '\n');
  for (let seq = 0; seq < prices.length; seq++) {
    const t = hello.first_close_ms + seq * 60_000;
    const p = BigInt(prices[seq]);
    const fills = [];
    for (const o of pendingOrders) {
      if (o.side === 'buy') {
        const amt = BigInt(o.notional_quote_units);
        const spend = (amt * 9996n) / 10000n;
        const fillQty = (spend * 10n ** 13n) / (p * 10n ** 6n);
        cash -= amt;
        qty += fillQty;
        cost += amt;
        fills.push({ client_id: o.client_id, symbol: 'CBBTC', side: 'buy', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: t, price: String(p), qty: String(fillQty), notional_quote_units: String(amt), fee_quote_units: String(amt - spend) });
      } else {
        const sellQty = BigInt(o.qty);
        const gross = (sellQty * p * 10n ** 6n) / 10n ** 13n;
        const proceeds = (gross * 9996n) / 10000n;
        cash += proceeds;
        cost = qty === sellQty ? 0n : (cost * (qty - sellQty)) / qty;
        qty -= sellQty;
        fills.push({ client_id: o.client_id, symbol: 'CBBTC', side: 'sell', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: t, price: String(p), qty: String(sellQty), notional_quote_units: String(proceeds), fee_quote_units: String(gross - proceeds) });
      }
    }
    const equity = cash + (qty * p * 10n ** 6n) / 10n ** 13n;
    const batch = {
      type: 'batch',
      seq,
      t,
      bars: [{ symbol: 'CBBTC', t, o: String(p), h: String(p), l: String(p), c: String(p), v: null, o_depth: ['900000000000'], c_depth: ['900000000000'] }],
      fills,
      account: { cash_quote_units: String(cash), positions: qty > 0n ? [{ symbol: 'CBBTC', qty: String(qty), cost_quote_units: String(cost) }] : [], equity_quote_units: String(equity) },
    };
    child.stdin.write(JSON.stringify(batch) + '\n');
    const next = await iter.next();
    assert.equal(next.done, false);
    const reply = JSON.parse(next.value);
    pendingOrders = reply.orders;
    history.push({ seq, heldQty: qty, orders: reply.orders });
  }
  child.stdin.write(JSON.stringify({ type: 'done', seq: prices.length, reason: 'end_of_data', account: { cash_quote_units: String(cash), positions: [], equity_quote_units: String(cash) } }) + '\n');
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  return history;
}

test('emergency stop-loss cancels staged entry and holds reset until trend cools', async () => {
  const prices = [];
  // Flat 0..44, climb 45..60 so entry starts around seq 55..60, then plunge -6% at seq 62 (inside staging & min-hold).
  for (let i = 0; i < 120; i++) {
    if (i < 45) prices.push(6000000000);
    else if (i <= 61) prices.push(6000000000 + (i - 44) * 3500000);
    else prices.push(Math.round((6000000000 + 17 * 3500000) * 0.94));
  }
  const hist = await runLockstep(prices);
  const firstBuy = hist.find((h) => h.orders.some((o) => o.side === 'buy'));
  assert.ok(firstBuy, 'expected initial entry buy');
  const stopSell = hist.find((h) => h.seq > firstBuy.seq && h.orders.some((o) => o.side === 'sell' && o.max_slippage_bps === 500));
  assert.ok(stopSell, 'expected emergency stop-loss sell within min-hold window');
  assert.ok(stopSell.seq - firstBuy.seq < 30, `emergency stop at ${stopSell.seq} after buy ${firstBuy.seq} must trigger before MIN_HOLD_BARS=30`);
  // Verify no buys are placed right after emergency stop while EMAs are still cooling down.
  const buysAfterStop = hist.filter((h) => h.seq > stopSell.seq && h.orders.some((o) => o.side === 'buy'));
  assert.equal(buysAfterStop.length, 0);
});
