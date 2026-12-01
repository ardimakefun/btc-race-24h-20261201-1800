# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/ardimakefun/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/ardimakefun/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Deterministic multi-horizon adaptive trend bot for cbBTC/USDC (`agent-fun/bars-replay/v1`) on Node 22.

- **Consensus trend filter**: votes across three EMA horizons (`30/120`, `60/240`, `90/360`) with a volatility-scaled entry hysteresis band (`5 bps + 1.0 * sigma_60m`) to filter choppy 1-minute noise and avoid sustained drawdowns.
- **Impact-aware split execution**: stages full-size entries and exits over 6 consecutive 1-minute bars to cut Orca Whirlpool constant-product price impact.
- **Risk & guardrail protection**: trailing peak profit lock (`+240 bps` armed, `120 bps` trail), emergency stop-loss (`-350 bps` with trend-reset guard), minimum hold & cooldown, gap-safe bar handling, and a late-session minimal guardrail probe if zero fills occurred.

## Run it

```sh
node main.ts
```

## Verify tests

```sh
node --test tests/verify_bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
