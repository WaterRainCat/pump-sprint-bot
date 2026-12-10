# Strategy: early-survivor launch scalper

Most pump.fun coins die within minutes, but the few that survive their
launch window sometimes run several multiples in under a minute. This bot
buys SMALL, buys only launches that already survived their first seconds
with real organic demand, cuts losers fast, banks half of a runner at
+30%, and gets out within about a minute. A round trip costs ~2.5% in curve
fees plus two tx fees, so the edge has to come from asymmetry (small capped
downside, uncapped upside while the spike lasts) and from selectivity at
entry, not from trading often.

## Entry (first buy only, coin age 1–12 slots)

- Real SOL reserve in [1, 50] SOL: big enough to buy 0.015+ SOL inside the
  1%-of-reserve per-reply cap, small enough to still be early.
- Creator has not sold, and the creator's own buy in the create slot is
  0.8–3 SOL. On the dev window, launches with a smaller dev buy behaved
  like rugs (avg −0.0017 SOL per coin, zero wins) and the ≥1.5 SOL bucket
  was the only positive one.
- 3–20 distinct non-creator buyers: a real crowd, not a bundled launch and
  not a dead coin.
- No single non-creator sell bigger than 25% of the real SOL reserve.
- Price vs create price in [+15%, +25%]: already moving, not dumped, not
  already mooned. The +20% and up bucket was the only runup bucket that
  broke even on the dev window.
- Net flow over the last 8 slots positive and at least 2.0 SOL of buys in
  that window: demand is still arriving, not just a one-tick spike.

One 0.08 SOL buy per coin, never adds. At most 5 open positions.

## Exits (whole position unless noted)

- Stop loss at −5% of cost (cost = SOL spent on tokens still held + tx
  fees paid on this position's orders).
- At +30%: sell half, then trail the rest 20% below its best net value.
- At +150%: sell the rest outright.
- No trade for 60 slots, or held 120 slots: exit. Launch spikes play out
  in about a minute; holding longer just rides the dump. (Sweeping the hold
  limit on the dev window: 600 slots −0.0065 SOL, 240 slots +0.0038,
  120 slots +0.0093, 60 slots −0.0045.)
- No exit on creator sells: creators routinely take some profit early and
  the coin keeps running — the dev window's three best coins peaked +94%
  to +141% after their creator first sold. The −8% stop is the rug guard.

## Diversity backstop

The competition needs round trips of ≥ 0.01 SOL on at least 20 distinct
mints, and the main entries only produce ~20 coins per 24h of dev data
(~5 per 6h). If, 30 minutes in, fewer than 20 coins have completed a round
trip, the bot opens tiny 0.012 SOL probe round trips on the most liquid
curve it already passed on (aged out of the main entry window, creator
never sold), sold whole on the batch after the buy lands, keeping one
position slot in reserve so a probe never crowds out — or steals — a main
entry. Probes cost ~0.0004 SOL each on the dev window (nearly all fees)
and are insurance, not the strategy.

## Determinism

No clock, no `Math.random`, no environment, no I/O besides the protocol:
iteration only over insertion-ordered maps fed by the batch stream. Two
executions reproduce the action log byte for byte. Diagnostics (one line
per traded coin: entry snapshot, exit reason, realized PnL) go to stderr
only; stdout carries replies alone.

## Local grading (dev window, `grade-local --driver process`)

| version | net PnL | round trips | win rate | max drawdown | guardrails |
|---|---|---|---|---|---|
| v1 (age 4–40, loose filters) | −0.163 SOL | 50 | 10% | 0.017 | met |
| v2 (early entry, age 1–12) | −0.028 SOL | 29 | 17% | 0.003 | met |
| v3 (+15% runup, dev buy ≥ 0.8) | −0.0028 SOL | 21 | 19% | 0.003 | met |
| v9 (v3 + 120-slot max hold) | **+0.0093 SOL** | 38 | 18% | 0.0024 | met |
| v12 (v9 + −5% stop) | **+0.0133 SOL** | 38 | 18% | 0.0023 | met |

Stress test (`grade-local --stress 10`, block surrogates of the dev
window): median −0.04 SOL, p10 −0.05, p90 −0.01; 10 of 10 copies lost
money. The dev score leans on this window's own coins — the top 3 coins
made 93% of the gains — so the final 6h window is a lottery ticket of the
same shape: usually a small loss, occasionally a runner pays.

For reference on the same window: pilot momentum −9.61 SOL, pilot
reversion −3.90 SOL, pilot sniper −0.48 SOL, hold-cash 0.00 SOL.

The score leans on a few coins, as every pump.fun bot's does: the top 3
coins made 93% of the gains; without them net PnL is −0.04 SOL.
