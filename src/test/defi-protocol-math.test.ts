import { describe, expect, it } from "vitest";
import {
  calculateFundingPayment,
  calculateFundingRate,
  calculateLaunchAllocation,
  calculateLiquidationPrice,
  calculatePerpPnl,
  calculatePredictionPayout,
  matchOrderBook,
} from "../../shared/defiProtocolMath";

describe("DeFi protocol math", () => {
  it("computes liquidation prices from leverage and 5% maintenance margin", () => {
    expect(calculateLiquidationPrice("long", 100, 10)).toBeCloseTo(90.5, 6);
    expect(calculateLiquidationPrice("short", 100, 10)).toBeCloseTo(109.5, 6);
    expect(calculateLiquidationPrice("long", 100, 1)).toBeCloseTo(5, 6);
  });

  it("computes perpetual PnL symmetrically for long and short positions", () => {
    expect(calculatePerpPnl("long", 100, 110, 1000)).toBeCloseTo(100, 6);
    expect(calculatePerpPnl("short", 100, 110, 1000)).toBeCloseTo(-100, 6);
    expect(calculatePerpPnl("long", 0, 110, 1000)).toBe(0);
  });

  it("derives bounded funding rates from open-interest skew", () => {
    expect(calculateFundingRate(0, 0)).toBe(0);
    expect(calculateFundingRate(1000, 1000)).toBe(0);
    expect(calculateFundingRate(1000, 0)).toBeCloseTo(0.001, 8);
    expect(calculateFundingRate(0, 1000)).toBeCloseTo(-0.001, 8);
    expect(calculateFundingRate(1e9, 0)).toBeCloseTo(0.001, 8);
    expect(calculateFundingPayment("long", 1000, 0.001, 1)).toBeCloseTo(1, 8);
    expect(calculateFundingPayment("short", 1000, 0.001, 1)).toBeCloseTo(-1, 8);
  });

  it("settles prediction payouts pro-rata with a 2% fee", () => {
    // 100 winning stake out of 300 winning pool; total pool 500; 2% fee = 10
    expect(calculatePredictionPayout(100, 300, 500)).toBeCloseTo((100 / 300) * 490, 6);
    expect(calculatePredictionPayout(0, 300, 500)).toBe(0);
  });

  it("allocates launch tokens proportionally to escrowed contributions", () => {
    expect(calculateLaunchAllocation(25, 100, 1000)).toBe(250);
    expect(calculateLaunchAllocation(0, 100, 1000)).toBe(0);
  });

  it("matches orders price-time with partial fills and skips self-trades", () => {
    const resting = [
      { id: "b", userId: "maker-2", side: "sell" as const, price: 2, amount: 5, filled: 0 },
      { id: "a", userId: "maker-1", side: "sell" as const, price: 1, amount: 2, filled: 1 },
      { id: "self", userId: "taker", side: "sell" as const, price: 0.5, amount: 10, filled: 0 },
    ];
    const { fills, remaining } = matchOrderBook(
      { id: "taker", userId: "taker", side: "buy", price: 2, amount: 5 },
      resting,
    );
    expect(fills.map((fill) => fill.makerOrderId)).toEqual(["a", "b"]);
    expect(fills[0]).toMatchObject({ price: 1, amount: 1, quoteAmount: 1 });
    expect(fills[1]).toMatchObject({ price: 2, amount: 4, quoteAmount: 8 });
    expect(remaining).toBe(0);
  });
});
