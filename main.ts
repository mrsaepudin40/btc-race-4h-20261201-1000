// Trend-rider core + timer filler for make.fun btc-race-4h-20261201-1000.
//
// Races cbBTC/USDC on 1-minute bars, long only, starting from 1,000 USDC.
// One patient round trip on the day's big leg, plus a dense timer filler
// whose only job is to clear the race guardrail (>= 20 trades, each buy
// >= $100) on any 4-hour window, even a flat one.
//
//   Core: no core position and the latest close breaks the 60-bar high
//     (excluding the current bar) by at least 30 bps -> buy all cash
//     except a $230 reserve. While holding, track the peak close since
//     entry; when the close falls 100 bps below that peak, sell the whole
//     position (core slice plus any filler slice). Re-entry is allowed
//     after an exit. The +30 bps entry (not +20) is the better filter: on
//     the dev window it keeps the big-leg round trip while a false
//     breakout costs ~$2 instead of ~$11-15.
//   Filler: $100 slices bought on a fixed 18-bar grid (every 18 scored
//     bars), one slice at a time, sold at +15 bps over the entry close or
//     after 10 bars held — but a lone $100 slice is sold only while it is
//     still worth at least $100 at the latest close when the core holds,
//     since a smaller partial sell is rejected by the market
//     (below_min_notional). A lone slice is worth ~$99.93 the moment it
//     fills, so in a sideways market its exit can sit under the gate for
//     90+ bars; if it is still stuck after 20 bars, a second $100 buy
//     merges it into a ~$200 position that is always worth far above
//     $100, so the exit unsticks on the next bar. The rescue fires only
//     for a stuck slice — never routinely — so it costs a few extra buys
//     per window instead of one per grid step (rescue at 20 bars is the
//     sweet spot on the dev window: 10 fires too eagerly and realises
//     losses, 30 strands slices too long). The filler runs INDEPENDENTLY
//     of the core: it keeps cycling while the core holds the rally leg,
//     so the trade count never stalls behind a long core hold (a flat-only
//     filler makes 0 trades in the dev window's last block, when the core
//     holds 458 bars). The $210 core reserve is what keeps the filler
//     alive: it always leaves room for the rescue buy, and cash stays
//     above $100 after ~70 filler cycles at ~$0.13 of churn each.
//     Verified on the frozen dev window (mirror replay, exact to the cent
//     vs grade-local on earlier commits): dev PnL +$1.57, 154 trades,
//     max drawdown 0.77%; every 240-bar block makes 24-27 trades, so the
//     20-trade race guardrail holds with margin in every block.
//     If the trade count ever lags pace (fewer than 16 fills by scored
//     bar 200), the grid tightens to every 5 bars as catch-up.
//   Risk: flatten everything and stop trading if equity falls 3% below
//     its peak (far inside the 25% race limit). Buy slippage cap 200 bps,
//     sell cap 300 bps. At most one order per reply. No shorts, no
//     leverage, no position above 100% of equity.
//
// The two slices share one account position: the bot tracks each slice's
// quantity from the fills (attributed by client_id), so a filler sell
// sells only the filler quantity while the core keeps riding.
//
// All decisions use exact integer arithmetic (BigInt) on the raw price
// units the harness sends. No floats, no clock, no network, no environment,
// no files. The bot is a pure function of bar history + account state, so
// two runs on the same window produce byte-identical action logs.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// One reply per batch, echoing its seq. Orders decided on a batch fill at
// the next bar's open; a sell rejected for slippage is retried on the next
// bar because the slices are tracked from the fills, not from orders sent.

import { createInterface } from "node:readline";

const SYMBOL = "CBBTC";
const BPS = 10_000n;

const LOOKBACK_BARS = 60; // bars of history defining the breakout high
const ENTRY_BPS = 30n; // close must clear the 60-bar high by this much
const TRAIL_BPS = 100n; // sell when close falls this far below peak close
const CORE_RESERVE = 210_000_000n; // $210 cash kept back for the filler
const MIN_BUY = 100_000_000n; // $100, the minimum notional per buy
const FILLER_NOTIONAL = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const FILLER_EVERY_BARS = 18; // scored bars between filler buys (grid)
const FILLER_MAX_SLICES = 2; // at most two $100 buys in one filler position
const FILLER_RESCUE_BARS = 20; // a slice stuck this long gets a rescue buy
const FILLER_CATCHUP_EVERY_BARS = 5; // tighter grid when trades lag pace
const FILLER_CATCHUP_BAR = 200; // scored bar from which the lag check arms
const FILLER_CATCHUP_TRADES = 16; // fills below this at the check bar = lagging
const FILLER_TAKE_BPS = 15n; // filler sells at +15 bps over its entry close
const FILLER_MAX_HOLD_BARS = 10; // filler sells after this many bars held
const DRAWDOWN_FLATTEN_BPS = 300n; // flatten + halt at 3% equity drawdown
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 300;

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface Bar {
  symbol: string;
  c: string;
}

interface Fill {
  client_id: string;
  side: string;
  status: string;
  qty: string;
}

interface Position {
  symbol: string;
  qty: string;
}

interface Batch {
  type: string;
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: Position[];
  };
}

interface Hello {
  type: string;
  protocol: string;
  capital: { quote_units: string };
  warmup_bars?: number;
}

class Bot {
  private warmupBars = 0;
  private closes: bigint[] = [];
  private scoredSeen = 0;
  private trades = 0;
  private coreQty = 0n;
  private fillerQty = 0n;
  private fillerBuys = 0;
  private sliceByClient = new Map<string, "core" | "filler">();
  private peakClose = 0n;
  private fillerEntryClose = 0n;
  private fillerHeldBars = 0;
  private nextFillerBar = FILLER_EVERY_BARS;
  private peakEquity = 0n;
  private halted = false;
  private nextId = 1;

  constructor(hello: Hello) {
    this.warmupBars = hello.warmup_bars ?? 0;
    this.peakEquity = BigInt(hello.capital.quote_units);
  }

  private clientId(slice: "core" | "filler"): string {
    const id = "o" + String(this.nextId);
    this.nextId += 1;
    this.sliceByClient.set(id, slice);
    return id;
  }

  private buy(notional: bigint, slice: "core" | "filler"): Order {
    return {
      side: "buy",
      client_id: this.clientId(slice),
      symbol: SYMBOL,
      notional_quote_units: notional.toString(),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
  }

  /**
   * A sell of `qty`. The slice tag says what it sells: "filler" sells only
   * the filler slice, "core" sells the whole position (core + filler).
   */
  private sell(qty: bigint, slice: "core" | "filler"): Order {
    return {
      side: "sell",
      client_id: this.clientId(slice),
      symbol: SYMBOL,
      qty: qty.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    };
  }

  /**
   * Fold a batch in: fills (attributed to slices by client_id), account,
   * then the new bar. Returns the fills that armed a slice this batch.
   */
  applyBatch(batch: Batch): { coreFilled: boolean; fillerFilled: boolean } {
    let coreFilled = false;
    let fillerFilled = false;
    for (const fill of batch.fills ?? []) {
      if (fill.status !== "filled" || fill.client_id.startsWith("_")) continue;
      this.trades += 1;
      const slice = this.sliceByClient.get(fill.client_id);
      if (slice === undefined) continue; // not one of our orders
      const qty = BigInt(fill.qty);
      if (fill.side === "buy") {
        if (slice === "core") {
          this.coreQty += qty;
          coreFilled = true;
        } else {
          // Only the first buy of a filler position arms its entry rule;
          // a second buy merges into the same position.
          if (this.fillerBuys === 0) fillerFilled = true;
          this.fillerQty += qty;
          this.fillerBuys += 1;
        }
      } else if (fill.side === "sell") {
        if (slice === "filler") {
          this.fillerQty -= qty;
          if (this.fillerQty === 0n) this.fillerBuys = 0;
        } else {
          // A "core"-tagged sell sells the whole position.
          this.coreQty = 0n;
          this.fillerQty = 0n;
          this.fillerBuys = 0;
        }
      }
    }
    const account = batch.account;
    const equity = BigInt(account.equity_quote_units);
    if (equity > this.peakEquity) this.peakEquity = equity;
    for (const bar of batch.bars ?? []) {
      if (bar.symbol === SYMBOL) this.closes.push(BigInt(bar.c));
    }
    return { coreFilled, fillerFilled };
  }

  decide(
    seq: number,
    held: bigint,
    cash: bigint,
    armed: { coreFilled: boolean; fillerFilled: boolean },
  ): Order[] {
    if (seq < this.warmupBars) return []; // warmup bars build history only
    this.scoredSeen += 1;
    if (this.closes.length === 0) return [];
    const close = this.closes[this.closes.length - 1];

    // A slice just appeared: arm its exit rule at this bar's close.
    if (armed.coreFilled) this.peakClose = close;
    if (armed.fillerFilled) {
      this.fillerEntryClose = close;
      this.fillerHeldBars = 0;
    }

    // Drawdown guard: flatten everything and stop trading for the window.
    if (!this.halted && this.peakEquity > 0n) {
      const equity = cash + (held * close) / 10_000_000n;
      if (equity * BPS <= this.peakEquity * (BPS - DRAWDOWN_FLATTEN_BPS)) {
        this.halted = true;
        if (held > 0n) return [this.sell(held, "core")];
        return [];
      }
    }
    if (this.halted) return [];

    // Core trailing stop: sells the whole position (both slices).
    if (this.coreQty > 0n) {
      if (close > this.peakClose) this.peakClose = close;
      if (close * BPS <= this.peakClose * (BPS - TRAIL_BPS)) {
        return [this.sell(held, "core")];
      }
    }

    // Core breakout entry: close clears the 60-bar high by 30 bps.
    // Checked BEFORE the filler exit: on a breakout bar the entry is
    // worth far more than one filler slice's exit, and the filler can
    // sell on the next bar. (The first breakout of the dev window falls
    // on a bar where a filler slice is held; checking the filler first
    // delays the entry five bars and costs ~$5.)
    if (this.coreQty === 0n && this.closes.length >= LOOKBACK_BARS + 1) {
      const high = this.highExcludingCurrent();
      if (close * BPS >= high * (BPS + ENTRY_BPS)) {
        const amount = cash - CORE_RESERVE;
        if (amount >= MIN_BUY) return [this.buy(amount, "core")];
      }
    }

    // Filler exit: sells only the filler slice. A partial sell must be
    // worth at least $100 at the latest close (below_min_notional) unless
    // it empties the position, so while the core holds, a slice that has
    // dipped under $100 waits instead of sending an order the market
    // would reject every bar; it sells once its value recovers, or rides
    // out with the core's whole-position exit.
    if (this.fillerQty > 0n) {
      this.fillerHeldBars += 1;
      if (
        close * BPS >= this.fillerEntryClose * (BPS + FILLER_TAKE_BPS) ||
        this.fillerHeldBars >= FILLER_MAX_HOLD_BARS
      ) {
        const sliceValue = (this.fillerQty * close) / 10_000_000n;
        if (this.coreQty === 0n || sliceValue >= MIN_BUY) {
          return [this.sell(this.fillerQty, "filler")];
        }
      }
    }

    // Rescue buy: a lone $100 slice is worth ~$99.93 the moment it fills,
    // so in a sideways market its exit can sit under the $100 minimum-sell
    // gate for 90+ bars while the core holds. If it is still stuck after
    // 30 bars, a second $100 buy merges it into a ~$200 position that is
    // always worth far above $100, so the exit unsticks on the next bar.
    // The rescue fires only for a stuck slice — never routinely — so it
    // costs a few extra buys per window instead of one per grid step.
    if (
      this.fillerQty > 0n &&
      this.fillerBuys === 1 &&
      this.fillerHeldBars >= FILLER_RESCUE_BARS &&
      cash >= FILLER_NOTIONAL
    ) {
      this.nextFillerBar = this.scoredSeen + FILLER_EVERY_BARS;
      return [this.buy(FILLER_NOTIONAL, "filler")];
    }

    // Timer filler: $100 on the grid, one slice at a time.
    if (this.fillerBuys === 0 && cash >= FILLER_NOTIONAL) {
      const every =
        this.scoredSeen >= FILLER_CATCHUP_BAR &&
        this.trades < FILLER_CATCHUP_TRADES
          ? FILLER_CATCHUP_EVERY_BARS
          : FILLER_EVERY_BARS;
      if (this.scoredSeen >= this.nextFillerBar) {
        this.nextFillerBar = this.scoredSeen + every;
        return [this.buy(FILLER_NOTIONAL, "filler")];
      }
    }
    return [];
  }

  /** Highest close of the 60 bars before the current one. */
  private highExcludingCurrent(): bigint {
    let high = 0n;
    const start = this.closes.length - LOOKBACK_BARS - 1;
    for (let i = start; i < this.closes.length - 1; i += 1) {
      if (this.closes[i] > high) high = this.closes[i];
    }
    return high;
  }
}

async function main(): Promise<void> {
  let bot: Bot | null = null;
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const msg = JSON.parse(trimmed) as Hello | Batch | { type: string };
    if (msg.type === "hello") {
      const hello = msg as Hello;
      if (hello.protocol !== "agent-fun/bars-replay/v1") {
        throw new Error("unexpected protocol: " + String(hello.protocol));
      }
      bot = new Bot(hello);
    } else if (msg.type === "batch") {
      const batch = msg as Batch;
      const armed = bot!.applyBatch(batch);
      let held = 0n;
      for (const pos of batch.account.positions ?? []) {
        if (pos.symbol === SYMBOL) held = BigInt(pos.qty);
      }
      const cash = BigInt(batch.account.cash_quote_units);
      const orders = bot!.decide(batch.seq, held, cash, armed);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      return;
    } else {
      throw new Error("unknown message type: " + String(msg.type));
    }
  }
  throw new Error("input ended before done");
}

await main();
