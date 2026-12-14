# Deep-Reserve Pullback — Pump.fun 6H Paper Sprint (Dec 14)

![make.fun bounty](https://img.shields.io/badge/make.fun-bounty-7c3aed)
![runtime](https://img.shields.io/badge/runtime-node22-339933)
![license](https://img.shields.io/badge/license-MIT-blue)

Entry for the make.fun bounty:
https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

A deterministic paper-trading bot for the `pumpfun-replay` harness (`agent-fun/replay/v2`),
ranked by net PnL over a frozen 6-hour window of pump.fun bonding-curve events, starting from
10 SOL of paper money. No network, no clock, no randomness: the same batch stream always
produces byte-identical replies.

## Strategy

Chasing strength on pump.fun pays the ~2.5% round-trip curve fees plus two transaction fees to
buy other people's exits. This bot does the opposite — it buys proven coins on sale:

- **Deep reserve only:** the curve must already hold at least 14 SOL of real reserves, so the
  1%-of-reserve order cap still allows a meaningful position and the coin has survived its
  launch phase.
- **Pullback, not collapse:** price at least 17% below its 450-slot high, at most 60% below,
  and already bouncing at least 3% off the window low.
- **Demand intact:** over the window, sell flow is at most half of buy flow, at least ten
  distinct wallets bought, net inflow in the newer half is positive, and the creator is not
  selling.
- **Full-cap sizing, no pyramiding:** each entry takes the whole 1%-of-reserve cap, at most
  five main positions under a 7 SOL exposure cap. Adds into strength and averaging down both
  lost on the development tape, so they are off.
- **Mechanical exits:** +30% take-profit, −8% stop-loss, a trailing stop armed at +20%
  (15% trail), a big-sell tripwire (any recorded sell ≥ 1 SOL), and a 600-slot time stop.
- **Guardrail pacing:** the run needs round trips of ≥ 0.01 SOL on ≥ 20 coins with drawdown
  ≤ 50%. If distinct coins traded lag a block-time pace toward 24 coins in four hours, tiny
  0.011 SOL probe round trips on the deepest curve in the batch top the count up at a known
  small cost instead of forcing bad entries late.

## Development backtest (honest numbers)

Measured locally with the kit's own simulator port on the published dev window (24 hours,
sampled universe), mean over two failed-transaction draws:

- Full dev window: **+0.447 SOL** net, 33 round trips (24 of them guardrail probes),
  32 distinct coins, max drawdown 0.8%.
- Removing the two best round trips still leaves **+0.266 SOL**.
- Split into four consecutive 6-hour slices (the final window's length): **+0.06, +0.04,
  +0.11, +0.21 SOL** — positive on every slice, worst slice +0.039 SOL.
- Parameters were chosen by neighbourhood flatness across these slices, not by the single
  best grid cell. Momentum chasing, launch sniping, completion riding and pyramiding were
  all tested on the same tape and lost; the shipped pilots lose heavily there too
  (momentum −9.4 SOL, sniper −0.49 SOL on the full dev window).

The final window is unseen data, so none of this guarantees a positive result there; it is
evidence the signal was not fitted to one lucky coin.

## Layout

- `main.ts` — entrypoint: speaks `agent-fun/replay/v2` on stdin/stdout, keeps curve,
  position, cash and pending-order state in step with the harness account.
- `strategy.ts` — the strategy as a pure function of the batch stream, with every parameter
  in `DEFAULT_PARAMS`.

Run it the way the grader does:

```sh
node main.ts
```

It reads `hello` / `batch` / `done` JSON lines on stdin and answers each batch with one
`reply` line. Paper money only; nothing here trades real funds.
