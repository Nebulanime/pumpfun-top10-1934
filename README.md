# Pump.fun 6h Free Paper Replay: Top 10

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Nebulanime/pumpfun-top10-1934/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Nebulanime/pumpfun-top10-1934/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A disciplined early-momentum paper-trading bot for the make.fun "Pump.fun 6h Free Paper Replay" bounty. It reads the replay NDJSON protocol from stdin, answers each batch with exactly one JSON reply, and trades a 10 SOL paper account across fresh, unseen 6h windows.

## Strategy

- Enters only young mints (<=300 slots) with +4%..+45% price growth, >=3 distinct buyers, >=0.8 SOL buy volume, sell volume <=45% of buy volume, and >=1.5 SOL real reserve.
- Position size: min(0.30 SOL, 0.8% of real reserve, cash above the 1.5 SOL floor); skips anything under 0.012 SOL.
- Exits on -6% stop-loss, +20% take-profit, 7% trailing stop after +10% peak, or 450-slot time stop.
- Completion lottery stub: holds up to 3500 slots when real reserve reaches 35 SOL, selling half at +70% and the rest at +160% or a 12% trailing stop.
- Never re-enters an exited mint; one order per mint per batch; caps at 5 open positions.

## Usage

```sh
node main.ts < replay.ndjson
```

Reads NDJSON batches from stdin (`hello`, then `batch` records, then `done`) and writes one `{"type":"reply","seq":...}` line per batch to stdout. No external dependencies beyond Node builtins.
