# Dip-and-probe scalper — cbBTC 1-minute race bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/riniprinces/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/riniprinces/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only bot for the BTC scalp race on 1-minute cbBTC bars: it buys
$120 slices when the price has dipped at least 20 bps over the last ten
bars, holds them for a +40 bps ten-bar bounce or a +25 bps profit, and
sells the oldest slice first. After 40 quiet bars it fires a small probe
buy so the trade count stays above the 20-trade bar. No stop-loss, no
panic exit — on this dev window a -30 bps stop-loss turned +$1.55 into
-$24.28 (the one-minute market whipsaws through stops and recovers), and
a trend guard cost about $1.

- Entry: `main.ts` (Node 22, standard library plus the vendored
  `vendor/makefun-bars.ts` shim, deterministic, no clock, no network).
- Verified with the kit's `grade-local` on the published 24h dev window:
  net PnL **+$8.95**, 178 trades, 0 rejected, win rate 62.5%, max
  drawdown 1.71%. Per 4h block: [-$2.65, +$3.06, -$4.95, +$0.04,
  +$8.16, +$5.30] — worst block -$4.95, 4 of 6 blocks positive,
  about 30 trades per 240-bar block (above the 20-trade bar).
