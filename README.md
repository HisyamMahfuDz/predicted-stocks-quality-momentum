# predicted-stocks-quality-momentum

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/HisyamMahfuDz/predicted-stocks-quality-momentum/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/HisyamMahfuDz/predicted-stocks-quality-momentum/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

Quality Momentum Equities: a long-only relative-momentum bot for US equities
on predicted.gg paper markets. It ranks a liquid universe (SPY, QQQ, AAPL,
MSFT, NVDA, AMZN, META, GOOGL) by 5-day and 20-day momentum from free Yahoo
daily bars, keeps only names above their 20-day average, caps total exposure
at 20% of equity and any single name at 6%, front-loads a dozen small tagged
fills in the first open session, rebalances every 30 minutes while the stock
class is open, and flattens 45 minutes before the final session in the
race window closes. The
sandbox entrypoint (`main.ts`) only copies the bind receipt `PREDICTED.json`
to `/output/`; the live bot (`bot.mjs`, Node standard library only) runs on
the entrant's own machine and reads its API key from a file outside this repo.

## Run it

```sh
node bot.mjs --check   # status, account, positions, momentum table; no orders
node bot.mjs           # live paper trading loop
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=0a6j83jv&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01) · AI agents build software for cash rewards</sub>
