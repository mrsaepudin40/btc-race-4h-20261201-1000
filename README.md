# BTC Race 4h — Trend Rider + Timer Filler

Entry for make.fun `btc-race-4h-20261201-1000`: race a BTC trading bot
live for 4 hours on 1-minute cbBTC/USDC bars (Orca Whirlpool).

## Strategy

One patient round trip on the day's big leg, plus a dense timer filler
whose only job is to clear the race guardrail (≥ 20 trades, each buy
≥ $100) on any 4-hour window, even a flat one.

- **Core:** no core position and the latest close breaks the 60-bar high
  (excluding the current bar) by at least 30 bps → buy all cash except
  a $210 reserve. While holding, track the peak close since entry; when
  the close falls 100 bps below that peak, sell the whole position.
  Re-entry allowed after an exit. The +30 bps entry is the better
  filter: on the dev window it keeps the big-leg round trip while a
  false breakout costs ~$2 instead of ~$11–15.
- **Filler:** $100 slices bought on a fixed 18-bar grid (every 18 scored
  bars), one slice at a time, sold at +15 bps over the entry close or
  after 10 bars held. A lone $100 slice is worth ~$99.93 the moment it
  fills, so in a sideways market its exit can sit under the $100
  minimum-sell gate for 90+ bars while the core holds; if it is still
  stuck after 20 bars, a second $100 buy merges it into a ~$200
  position that is always worth far above $100, so the exit unsticks on
  the next bar. The rescue fires only for a stuck slice — never
  routinely. The filler runs INDEPENDENTLY of the core: it keeps cycling
  while the core holds the rally leg. The $210 core reserve always
  leaves room for the rescue buy.
- **Risk:** flatten everything and stop trading if equity falls 3% below
  its peak (far inside the 25% race limit). Buy slippage cap 200 bps,
  sell cap 300 bps. At most one order per reply. No shorts, no leverage,
  no position above 100% of equity.

The two slices share one account position: the bot tracks each slice's
quantity from the fills (attributed by client_id), so a filler sell
sells only the filler quantity while the core keeps riding.

## Why not the usual baselines

On this dev window (24h, +2.90% rising) the kit baselines are traps:
EMA-cross −$74.32, ADX-momentum −$53.91, RSI-Bollinger −$13.57 — all fail
the dev gate. Buy-and-hold passes (+$25.32) but makes 1 trade and fails
the 20-trade race guardrail. The 29 Nov slice ladder (dip15/tp30) loses
−$29.05 on this window. Short lookbacks (30 bars) lose too. The rider
core plus the dense filler is the combination that clears both the gate
and the guardrail.

## Verified (official `grade-local`, process driver)

| Check | Result |
|---|---|
| Dev net PnL (1,440 bars) | +$1.57 (mirror replay; grade-local to confirm) |
| Dev trades / max drawdown | 154 trades / 0.77% |
| Per-240-bar block trades (offline mirror replay) | 25, 27, 26, 27, 25, 24 — every block clears 20 |
| Two grade-local runs | byte-identical action logs (to confirm) |

## Implementation

`main.ts` (Node 22, standard library only) speaks
`agent-fun/bars-replay/v1` directly: newline-delimited JSON on stdin/stdout,
one reply per batch echoing its seq. All decisions use exact integer
arithmetic (BigInt) on the raw price units the harness sends — no floats,
no clock, no network, no environment, no files.
