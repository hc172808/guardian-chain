/** Pure, deterministic DeFi settlement math shared by server routes and tests. */

export type PerpSide = "long" | "short";

export function finitePositive(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(String(value ?? "").trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Maintenance margin is 5% of notional; leverage is an integer >= 1. */
export function calculateLiquidationPrice(
  side: PerpSide,
  entryPrice: number,
  leverage: number,
  maintenanceMarginRate = 0.05,
): number {
  const distance = (1 - maintenanceMarginRate) / leverage;
  return side === "long"
    ? Math.max(0, entryPrice * (1 - distance))
    : entryPrice * (1 + distance);
}

/**
 * PnL in quote/collateral units for a position whose notional size is
 * `notional` (collateral * leverage). Long profits as price rises.
 */
export function calculatePerpPnl(side: PerpSide, entryPrice: number, markPrice: number, notional: number): number {
  if (!(entryPrice > 0) || !(markPrice > 0) || !(notional > 0)) return 0;
  const move = (markPrice - entryPrice) / entryPrice;
  return (side === "long" ? move : -move) * notional;
}

/** Funding is paid by the heavier side: clamp((longOI-shortOI)/totalOI * 0.1%, ±0.3%) per 8h. */
export function calculateFundingRate(longOpenInterest: number, shortOpenInterest: number): number {
  const total = Math.max(0, longOpenInterest) + Math.max(0, shortOpenInterest);
  if (total <= 0) return 0;
  return clamp(((longOpenInterest - shortOpenInterest) / total) * 0.001, -0.003, 0.003);
}

/** Funding payment (positive = position pays, negative = position receives). */
export function calculateFundingPayment(
  side: PerpSide,
  notional: number,
  fundingRate: number,
  periods: number,
): number {
  if (!(notional > 0) || !(periods > 0)) return 0;
  const direction = side === "long" ? 1 : -1;
  return notional * fundingRate * periods * direction;
}

/** Winning bettors share the whole pool minus the protocol fee, pro rata. */
export function calculatePredictionPayout(
  stake: number,
  winningPool: number,
  totalPool: number,
  feeBps = 200,
): number {
  if (!(stake > 0) || !(winningPool > 0) || !(totalPool > 0)) return 0;
  const fee = totalPool * (clamp(feeBps, 0, 10_000) / 10_000);
  return (stake / winningPool) * (totalPool - fee);
}

export function calculateLaunchAllocation(
  contribution: number,
  totalRaised: number,
  saleSupply: number,
): number {
  if (!(contribution > 0) || !(totalRaised > 0) || !(saleSupply > 0)) return 0;
  return (contribution / totalRaised) * saleSupply;
}

export interface BookOrder {
  id: string;
  userId: string;
  side: "buy" | "sell";
  price: number;
  amount: number;
  filled: number;
}

export interface OrderFill {
  makerOrderId: string;
  makerUserId: string;
  takerUserId: string;
  price: number;
  amount: number;
  quoteAmount: number;
}

/**
 * Price-time matching for limit orders. Sells are matched lowest-ask first,
 * buys highest-bid first; only strictly crossing prices execute. Self-trades
 * are skipped.
 */
export function matchOrderBook(
  incoming: { id: string; userId: string; side: "buy" | "sell"; price: number; amount: number },
  restingOrders: BookOrder[],
): { fills: OrderFill[]; remaining: number } {
  if (!(incoming.price > 0) || !(incoming.amount > 0)) return { fills: [], remaining: Math.max(0, incoming.amount || 0) };
  const oppositeSide = incoming.side === "buy" ? "sell" : "buy";
  const candidates = restingOrders
    .filter((order) => order.side === oppositeSide && order.userId !== incoming.userId && order.amount - order.filled > 1e-12)
    .filter((order) => (incoming.side === "buy" ? order.price <= incoming.price + 1e-12 : order.price >= incoming.price - 1e-12))
    .sort((a, b) => {
      const priceDiff = incoming.side === "buy" ? a.price - b.price : b.price - a.price;
      return priceDiff !== 0 ? priceDiff : a.id.localeCompare(b.id);
    });

  const fills: OrderFill[] = [];
  let remaining = incoming.amount;
  for (const maker of candidates) {
    if (remaining <= 1e-12) break;
    const available = maker.amount - maker.filled;
    const amount = Math.min(remaining, available);
    if (!(amount > 1e-12)) continue;
    fills.push({
      makerOrderId: maker.id,
      makerUserId: maker.userId,
      takerUserId: incoming.userId,
      price: maker.price,
      amount,
      quoteAmount: maker.price * amount,
    });
    remaining -= amount;
  }
  return { fills, remaining };
}
