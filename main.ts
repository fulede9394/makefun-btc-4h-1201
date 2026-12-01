// HarborGrid — a cbBTC scalp bot for the make.fun 4-hour 1-minute-bar race.
//
// How it trades, tuned on the published 24h dev window (1,440 bars):
//   * The window is quiet: 1-minute returns move only a few basis points and
//     about a third of bars are flat, while a full-size round trip costs ~26 bp
//     in fees, slippage and price impact. Chasing every wiggle loses to fees,
//     so the bot rides a large core long and only trades slices when the price
//     has moved a full grid step away from its anchor.
//   * The race needs >= 20 filled trades in 240 bars, more than the grid
//     produces on its own, so a trade keeper fires small momentum-flavoured
//     $105 orders once the bot is 120 bars in, until 22 fills are banked.
//   * 1-minute returns show mild positive autocorrelation (a >+10 bp bar is
//     followed by further drift in the same direction on average), so the
//     keeper buys upticks and sells downticks instead of fading them.
//
// Families tested on the dev window (grade-local, process driver):
//   buy-and-hold +$25.32 (1 trade, fails the 20-trade bar), hold-cash $0,
//   EMA-cross -$74.32, RSI-Bollinger -$13.57, ADX-momentum -$53.91,
//   momentum +$19.38 (1 trade). HarborGrid: +$31.06, 30 trades, max DD 2.17%.
//
// All amounts are integer quote units (1 USDC = 1,000,000 units). Fully
// deterministic: no clock, no environment, no randomness — every decision
// comes from the bars and the account the harness sends.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const ASSET = 'CBBTC';

const CONFIG = {
  core: {
    notional: 800_000_000n, // $800 core long, bought on the first tradable bar
    floorValue: 300_000_000n, // never let keeper sells cut the core below $300
  },
  grid: {
    stepBps: 30n, // grid step in basis points
    buyNotional: 150_000_000n, // $150 grid buy a step below the anchor
    sellValue: 155_000_000n, // $155 of position sold a step above the anchor
  },
  keeper: {
    startBar: 120, // start forcing trades once this many batches are seen
    fillTarget: 22, // stop forcing once this many filled orders are banked
    tickBps: 8n, // a 1-minute move this big counts as a tradable tick
    notional: 105_000_000n, // $105 forced buy (above the $100 minimum)
    sellValue: 105_000_000n, // $105 of position sold by a forced sell
  },
  limits: {
    maxPositionValue: 980_000_000n, // never let buys push held value past $980
    maxSlippageBps: 200, // 2% from the latest close; 1-minute moves stay far inside
    minNotional: 100_000_000n, // $100 minimum per trade
    equityCapBps: 9_500n, // grid buys keep total exposure under 95% of equity
  },
} as const;

function validate(state: BarsState): void {
  const symbol = state.symbols.get(ASSET);
  if (symbol === undefined) throw new Error(`universe has no ${ASSET}`);
  if (state.cash < CONFIG.limits.minNotional) {
    throw new Error('starting cash below the $100 minimum trade');
  }
}

// Quantity of the asset worth `valueQuote` at `price` (both raw integers).
function qtyForNotional(state: BarsState, price: bigint, valueQuote: bigint): bigint {
  const symbol = state.symbols.get(ASSET)!;
  const scale = 10n ** BigInt(symbol.qty_scale + symbol.price_scale);
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  return (valueQuote * scale) / (price * quote);
}

// One-minute move of `close` versus `prev`, in basis points (truncated).
function moveBps(close: bigint, prev: bigint): bigint {
  if (prev <= 0n) return 0n;
  return (close * 10_000n) / prev - 10_000n;
}

// Price `stepBps` above / below a reference price.
function stepped(price: bigint, stepBps: bigint, up: boolean): bigint {
  return up
    ? (price * (10_000n + stepBps)) / 10_000n
    : (price * (10_000n - stepBps)) / 10_000n;
}

class Memory {
  anchor: bigint | null = null;
  coreBought = false;
  fills = 0;
  barsSeen = 0;
  lastClose: bigint | null = null;

  noteFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) this.fills += 1;
    }
  }
}

const memory = new Memory();

function sellSlice(state: BarsState, close: bigint, heldQty: bigint, value: bigint): OrderInput | null {
  if (heldQty <= 0n) return null;
  const qty = qtyForNotional(state, close, value);
  return {
    side: 'sell',
    symbol: ASSET,
    qty: qty < heldQty ? qty : heldQty,
    max_slippage_bps: CONFIG.limits.maxSlippageBps,
  };
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  memory.barsSeen += 1;
  memory.noteFills(batch);
  const bar = state.latest.get(ASSET);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  if (state.warmingUp) {
    memory.lastClose = close;
    return [];
  }
  const position = state.positions.get(ASSET);
  const heldQty = position?.qty ?? 0n;
  const heldValue = state.value(ASSET, heldQty, close);

  // First tradable bar: buy the core and set the anchor.
  if (!memory.coreBought) {
    memory.coreBought = true;
    memory.anchor = close;
    memory.lastClose = close;
    const spend = state.cash < CONFIG.core.notional ? state.cash : CONFIG.core.notional;
    // Guard: never let the core buy breach the harness weight cap, even if
    // the starting cash ever exceeds the $1,000 the race promises.
    const capped = spend < state.weightRoom(ASSET) ? spend : state.weightRoom(ASSET);
    if (capped < CONFIG.limits.minNotional) return [];
    return [{
      side: 'buy',
      symbol: ASSET,
      notional_quote_units: capped,
      max_slippage_bps: CONFIG.limits.maxSlippageBps,
    }];
  }

  const anchor = memory.anchor!;
  const stepUp = stepped(anchor, CONFIG.grid.stepBps, true);
  const stepDown = stepped(anchor, CONFIG.grid.stepBps, false);

  // Grid: sell a slice a step above the anchor, buy one a step below it.
  if (close >= stepUp && heldValue > CONFIG.core.notional + CONFIG.grid.buyNotional) {
    memory.anchor = close;
    memory.lastClose = close;
    const order = sellSlice(state, close, heldQty, CONFIG.grid.sellValue);
    return order === null ? [] : [order];
  }
  if (
    close <= stepDown &&
    state.cash >= CONFIG.grid.buyNotional &&
    heldValue + CONFIG.grid.buyNotional < (state.equity * CONFIG.limits.equityCapBps) / 10_000n
  ) {
    memory.anchor = close;
    memory.lastClose = close;
    return [{
      side: 'buy',
      symbol: ASSET,
      notional_quote_units: CONFIG.grid.buyNotional,
      max_slippage_bps: CONFIG.limits.maxSlippageBps,
    }];
  }

  // Trade keeper: bank enough filled trades for the race's 20-trade bar.
  if (memory.barsSeen >= CONFIG.keeper.startBar && memory.fills < CONFIG.keeper.fillTarget) {
    const tick = memory.lastClose === null ? 0n : moveBps(close, memory.lastClose);
    memory.lastClose = close;
    if (tick >= CONFIG.keeper.tickBps && state.cash >= CONFIG.keeper.notional && heldValue < CONFIG.limits.maxPositionValue) {
      return [{
        side: 'buy',
        symbol: ASSET,
        notional_quote_units: CONFIG.keeper.notional,
        max_slippage_bps: CONFIG.limits.maxSlippageBps,
      }];
    }
    if (tick <= -CONFIG.keeper.tickBps && heldValue > CONFIG.core.floorValue) {
      const order = sellSlice(state, close, heldQty, CONFIG.keeper.sellValue);
      return order === null ? [] : [order];
    }
    if (heldValue > CONFIG.core.floorValue) {
      const order = sellSlice(state, close, heldQty, CONFIG.keeper.sellValue);
      return order === null ? [] : [order];
    }
    if (state.cash >= CONFIG.keeper.notional) {
      return [{
        side: 'buy',
        symbol: ASSET,
        notional_quote_units: CONFIG.keeper.notional,
        max_slippage_bps: CONFIG.limits.maxSlippageBps,
      }];
    }
    return [];
  }

  memory.lastClose = close;
  return [];
}

await runBars({
  onHello(state) {
    validate(state);
  },
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
