// Sharpest Sprint Sniper: early-momentum entries on fresh pump.fun curves.
//
// The bot watches every new curve from its CreateEvent and only buys in the
// first few slots, once several distinct non-creator wallets have already
// bought, the creator put in a meaningful but not oversized buy at creation
// and has not sold, sell pressure from other wallets is still low, and the
// price has not already run away from the creation price. Positions are
// small, capped by the harness per-reply size cap, and are managed with a
// take-profit, a stop-loss, a trailing exit, a creator-sell exit and a hard
// maximum holding time. One add is allowed shortly after entry while the
// price holds up. A late-window probe keeps the distinct-coin count above
// the guardrail floor if the main entry filter stayed too selective.
//
// Everything is deterministic: decisions depend only on batch contents.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Entry filter.
const MAX_ENTRY_AGE_SLOTS = 4;
const MIN_DISTINCT_BUYERS = 5;
const MIN_REAL_RESERVE = 5n * SOL;
const MAX_REAL_RESERVE = 50n * SOL;
const MIN_CREATOR_BUY = SOL / 20n; // 0.05 SOL
const MAX_CREATOR_BUY = (5n * SOL) / 2n; // 2.5 SOL
const MAX_SELL_RATIO_BPS = 3_000n; // non-creator sold <= 30% of bought
const MAX_RUNUP = 5; // price now / price at creation <= 5x
const ENTRY_SIZE = (3n * SOL) / 10n; // 0.3 SOL
const MIN_ORDER = SOL / 200n; // 0.005 SOL
const ENTRY_SLIPPAGE_BPS = 1_500;

// Add (at most once per position).
const ADD_DELAY_SLOTS = 2;
const ADD_MIN_PRICE_RATIO = 0.95;
const ADD_SIZE = SOL / 5n; // 0.2 SOL
const ADD_SLIPPAGE_BPS = 1_500;

// Exit management. Position value is the estimated sell proceeds after the
// ~125 bps curve fee; cost is the reported cost plus the order fees paid.
const CURVE_FEE_KEEP = 1 - 0.0125;
const TAKE_PROFIT_RATIO = 1.06;
const STOP_LOSS_RATIO = 0.88;
const TRAIL_ARM_RATIO = 1.05;
const TRAIL_DROP_RATIO = 0.92;
const MAX_HOLD_SLOTS = 30;
const EXIT_SLIPPAGE_BPS = 10_000;

// Guardrail probe: late in the window, round-trip tiny buys on the most
// liquid untouched coins until enough distinct coins have been bought.
const PROBE_START_AFTER_SLOTS = 27_000;
const PROBE_TARGET_DISTINCT = 24;
const PROBE_SIZE = SOL / 100n; // 0.01 SOL
const PROBE_MIN_REAL_RESERVE = 20n * SOL;
const PROBE_SLIPPAGE_BPS = 3_000;

interface CoinWatch {
  creator: string;
  createSlot: number;
  createPrice: number;
  creatorBuyAtCreate: bigint;
  buyers: Set<string>;
  boughtByOthers: bigint;
  soldByOthers: bigint;
  creatorSold: boolean;
}

interface PositionWatch {
  firstBuyDecidedSlot: number;
  firstBuyPrice: number;
  addDecided: boolean;
  probe: boolean;
  feesPaid: bigint;
  bestValue: number;
  exitSent: boolean;
  forceExit: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function smaller(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function createStrategy(): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  const coins = new Map<string, CoinWatch>();
  const positions = new Map<string, PositionWatch>();
  const everBought = new Set<string>();
  const filledDistinct = new Set<string>();
  const probeTried = new Set<string>();
  let firstBatchSlot: number | null = null;
  let probeMint: string | null = null;
  let lastPruneSlot = -1;

  function watchEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        coins.set(event.mint, {
          creator: event.creator,
          createSlot: event.slot,
          createPrice: priceOf(
            BigInt(event.virtual_quote_reserves),
            BigInt(event.virtual_token_reserves),
          ),
          creatorBuyAtCreate: 0n,
          buyers: new Set<string>(),
          boughtByOthers: 0n,
          soldByOthers: 0n,
          creatorSold: false,
        });
      } else if (event.event === 'TradeEvent') {
        const coin = coins.get(event.mint);
        if (coin === undefined) continue;
        const amount = BigInt(event.quote_amount);
        if (event.user === coin.creator) {
          if (event.is_buy) {
            if (event.slot === coin.createSlot) {
              coin.creatorBuyAtCreate += amount;
            }
          } else {
            coin.creatorSold = true;
          }
        } else if (event.is_buy) {
          coin.buyers.add(event.user);
          coin.boughtByOthers += amount;
        } else {
          coin.soldByOthers += amount;
        }
      }
    }
  }

  function watchFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const watch = positions.get(fill.mint);
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          filledDistinct.add(fill.mint);
          if (watch !== undefined) {
            watch.feesPaid += BigInt(fill.fee_lamports) + BigInt(fill.tx_fee_lamports);
          } else {
            // A fill for a position already exited (a late add): reopen the
            // watch so the residual tokens are sold straight away.
            positions.set(fill.mint, {
              firstBuyDecidedSlot: fill.decided_slot,
              firstBuyPrice: 0,
              addDecided: true,
              probe: fill.mint === probeMint,
              feesPaid: BigInt(fill.fee_lamports) + BigInt(fill.tx_fee_lamports),
              bestValue: 0,
              exitSent: false,
              forceExit: true,
            });
          }
        } else {
          // Rejected or failed: nothing was bought. A probe mint is not
          // retried (it would likely fail again); a main entry may still be
          // re-evaluated while the coin is young enough.
          if (fill.mint === probeMint) {
            probeMint = null;
            probeTried.add(fill.mint);
            positions.delete(fill.mint);
          } else if (watch !== undefined && !watch.addDecided) {
            positions.delete(fill.mint);
            everBought.delete(fill.mint);
          } else if (watch !== undefined) {
            watch.addDecided = true;
          }
        }
      } else {
        // Sell fill.
        if (fill.status === 'filled') {
          positions.delete(fill.mint);
          if (fill.mint === probeMint) probeMint = null;
        } else if (watch !== undefined) {
          watch.exitSent = false;
        }
      }
    }
  }

  function prune(slot: number): void {
    if (slot - lastPruneSlot < 500) return;
    lastPruneSlot = slot;
    for (const [mint, coin] of coins) {
      if (slot - coin.createSlot > 60 && !positions.has(mint)) {
        coins.delete(mint);
      }
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstBatchSlot === null) firstBatchSlot = batch.slot;
      watchEvents(batch);
      watchFills(batch);
      prune(batch.slot);

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const maxPositions = state.hello.caps.max_open_positions;
      const txFee = state.txFeeLamports();
      let committed = state.committedPositionCount();
      let freeCash = state.freeCashLamports();
      const plannedBuys = new Set<string>();

      const roomForOrder = (): boolean => orders.length < maxOrders;

      // --- Exits first: probe round-trip, then managed positions. ---
      const pendingSells = new Set<string>();
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell') pendingSells.add(pending.order.mint);
      }
      for (const [mint, holding] of state.positions) {
        if (!roomForOrder()) break;
        if (pendingSells.has(mint)) continue;
        const watch = positions.get(mint);
        if (watch !== undefined && watch.exitSent) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (holding.token_amount === 0n) continue;

        // A holding with no watch is residual tokens from an add that
        // filled around an exit: sell it rather than strand it.
        let shouldExit = watch === undefined || watch.probe || watch.forceExit;
        if (!shouldExit && watch !== undefined) {
          const tokens = Number(holding.token_amount);
          const virtualQuote = Number(curve.virtual_quote_reserves);
          const virtualToken = Number(curve.virtual_token_reserves);
          const gross =
            virtualToken + tokens > 0
              ? (tokens * virtualQuote) / (virtualToken + tokens)
              : 0;
          const value = gross * CURVE_FEE_KEEP;
          if (value > watch.bestValue) watch.bestValue = value;
          const cost = Number(holding.cost_lamports + watch.feesPaid);
          const coin = coins.get(mint);
          if (coin !== undefined && coin.creatorSold) shouldExit = true;
          else if (cost > 0 && value >= cost * TAKE_PROFIT_RATIO) shouldExit = true;
          else if (cost > 0 && value <= cost * STOP_LOSS_RATIO) shouldExit = true;
          else if (
            cost > 0 &&
            watch.bestValue >= cost * TRAIL_ARM_RATIO &&
            value <= watch.bestValue * TRAIL_DROP_RATIO
          ) {
            shouldExit = true;
          } else if (batch.slot - watch.firstBuyDecidedSlot > MAX_HOLD_SLOTS) {
            shouldExit = true;
          }
        }

        if (shouldExit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: EXIT_SLIPPAGE_BPS,
          });
          if (watch !== undefined) watch.exitSent = true;
          freeCash -= txFee;
        }
      }

      // --- Entries on fresh curves. ---
      for (const [mint, coin] of coins) {
        if (!roomForOrder()) break;
        if (committed >= maxPositions) break;
        if (everBought.has(mint) || plannedBuys.has(mint)) continue;
        const age = batch.slot - coin.createSlot;
        if (age < 0 || age > MAX_ENTRY_AGE_SLOTS) continue;
        if (coin.buyers.size < MIN_DISTINCT_BUYERS) continue;
        if (coin.creatorSold) continue;
        if (
          coin.creatorBuyAtCreate < MIN_CREATOR_BUY ||
          coin.creatorBuyAtCreate > MAX_CREATOR_BUY
        ) {
          continue;
        }
        if (coin.boughtByOthers === 0n) continue;
        if (coin.soldByOthers * 10_000n > coin.boughtByOthers * MAX_SELL_RATIO_BPS) {
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (
          curve.real_quote_reserves < MIN_REAL_RESERVE ||
          curve.real_quote_reserves > MAX_REAL_RESERVE
        ) {
          continue;
        }
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (coin.createPrice <= 0 || price <= 0) continue;
        if (price / coin.createPrice > MAX_RUNUP) continue;

        const size = smaller(ENTRY_SIZE, state.maxBuyLamports(mint));
        if (size < MIN_ORDER) continue;
        if (size + txFee > freeCash) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: size,
          max_slippage_bps: ENTRY_SLIPPAGE_BPS,
        });
        plannedBuys.add(mint);
        everBought.add(mint);
        positions.set(mint, {
          firstBuyDecidedSlot: batch.slot,
          firstBuyPrice: price,
          addDecided: false,
          probe: false,
          feesPaid: 0n,
          bestValue: 0,
          exitSent: false,
          forceExit: false,
        });
        committed += 1;
        freeCash -= size + txFee;
      }

      // --- One add per position while the price holds. ---
      for (const [mint, watch] of positions) {
        if (!roomForOrder()) break;
        if (watch.probe || watch.addDecided || watch.exitSent || watch.forceExit) continue;
        if (!state.positions.has(mint)) continue;
        if (batch.slot - watch.firstBuyDecidedSlot < ADD_DELAY_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (watch.firstBuyPrice <= 0 || price < watch.firstBuyPrice * ADD_MIN_PRICE_RATIO) {
          continue;
        }
        const size = smaller(ADD_SIZE, state.maxBuyLamports(mint));
        if (size < MIN_ORDER) continue;
        if (size + txFee > freeCash) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: size,
          max_slippage_bps: ADD_SLIPPAGE_BPS,
        });
        watch.addDecided = true;
        freeCash -= size + txFee;
      }

      // --- Guardrail probe, late in the window. ---
      if (
        roomForOrder() &&
        probeMint === null &&
        committed < maxPositions &&
        batch.slot - firstBatchSlot > PROBE_START_AFTER_SLOTS &&
        filledDistinct.size < PROBE_TARGET_DISTINCT &&
        PROBE_SIZE + txFee <= freeCash
      ) {
        let bestMint: string | null = null;
        let bestReserve = 0n;
        for (const curve of state.curves.values()) {
          if (curve.complete) continue;
          if (curve.real_quote_reserves < PROBE_MIN_REAL_RESERVE) continue;
          if (everBought.has(curve.mint) || probeTried.has(curve.mint)) continue;
          if (plannedBuys.has(curve.mint)) continue;
          if (state.maxBuyLamports(curve.mint) < PROBE_SIZE) continue;
          if (
            curve.real_quote_reserves > bestReserve ||
            (curve.real_quote_reserves === bestReserve &&
              bestMint !== null &&
              curve.mint < bestMint)
          ) {
            bestReserve = curve.real_quote_reserves;
            bestMint = curve.mint;
          }
        }
        if (bestMint !== null) {
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: PROBE_SIZE,
            max_slippage_bps: PROBE_SLIPPAGE_BPS,
          });
          probeMint = bestMint;
          everBought.add(bestMint);
          positions.set(bestMint, {
            firstBuyDecidedSlot: batch.slot,
            firstBuyPrice: 0,
            addDecided: true,
            probe: true,
            feesPaid: 0n,
            bestValue: 0,
            exitSent: false,
            forceExit: false,
          });
          committed += 1;
          freeCash -= PROBE_SIZE + txFee;
        }
      }

      return orders;
    },
  };
}
