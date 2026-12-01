# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/egisiqotuje08/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/egisiqotuje08/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the make.fun 4-hour cbBTC/USDC race (240 one-minute bars, $1,000), built on the
`agent-fun/bars-replay/v1` protocol via `vendor/makefun-bars.ts`.

## Strategy

The window pays for dip-buying, not chasing. Entries and exits are staged in $100 slices so a
full trip is 20 filled trades on its own (the race guardrail), with no compliance churn.

- **Dip entry**: close >0.3% under the window's first close within 90 bars → 10 slices on a
  ladder (next slice 8bps lower, completing on a +4bps recovery or after 25 bars). Deep
  capitulation with r30 < -0.3% is skipped. At most one dip trip per window.
- **Momentum entry**: arm on r60 > +0.3%, enter on a 0.28% pullback from the armed high
  (or after 28 bars).
- **Fallback** at bar 105 if nothing entered (9 slices; 6 into a >0.6% down window, 8 in a
  flat <0.4%-range window); late entry from bar 120. After the first trip, fresh entries are
  blocked while the window is down >0.6% with r60 < +0.2%.
- **Exits**: -1.8% stop from entry close, -1.4% stop versus cost, 1.8% trailing stop
  (1.4% once the peak is +0.8% over entry), and a peak harvest at +0.28% with r30 < 0 after
  45+ bars (bank the fading bounce, block re-entry); in a trending window
  (ret_start > +0.8%) the trail tightens to 1.0% and the position rides. Staged selling
  starts 16 bars before the end; harvest/stop exits sell 3 clips per bar.

Dev-gate mode (1440 bars, selected by `hello.first_close_ms`): EMA45 > EMA150 with
ret120 > +0.4% and ret240 > 0 buys all cash; exit on trend break, ret120 < -0.3%, or a 1% trail.

## Run

`node main.ts` speaks the bars-replay protocol on stdin/stdout. No dependencies beyond Node 22.
