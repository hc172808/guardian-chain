import { describe, expect, it } from "vitest";
import {
  getTokenOperationBalanceDelta,
  getTokenOperationTypes,
} from "./tokenOperationAccounting";

describe("token operation balance accounting", () => {
  it("credits mining shares to the GYDS balance", () => {
    expect(getTokenOperationBalanceDelta("mining_reward", "GYDS", 0.00099)).toBe(0.00099);
    expect(getTokenOperationBalanceDelta("mining_reward", "GYD", 0.00099)).toBe(0);
    expect(getTokenOperationTypes("GYDS").credit).toContain("mining_reward");
  });

  it("keeps mint, bridge, and burn accounting signed correctly", () => {
    expect(getTokenOperationBalanceDelta("bridge_mint_gyds", "GYDS", 2)).toBe(2);
    expect(getTokenOperationBalanceDelta("bridge_burn_gyds", "GYDS", 2)).toBe(-2);
    expect(getTokenOperationBalanceDelta("burn_gusd", "GUSD", 1.5)).toBe(-1.5);
    expect(getTokenOperationBalanceDelta("unknown_operation", "GYDS", 12)).toBe(0);
  });
});
