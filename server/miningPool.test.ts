import { createHash } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("./db", () => ({ pool: { query } }));

import { handleMiningRpc } from "./miningPool";

afterEach(() => {
  query.mockReset();
});

function findValidShares(work: any, minerAddress: string, count: number) {
  const target = BigInt(`0x${work.target}`);
  const shares: { nonce: string; hash: string }[] = [];

  for (let nonce = 0; shares.length < count && nonce < 5_000_000; nonce++) {
    const nonceText = nonce.toString(16);
    const hash = createHash("sha256")
      .update(`${work.prevBlockHash}${minerAddress.toLowerCase()}${nonceText}`)
      .digest("hex");
    if (BigInt(`0x${hash}`) < target) shares.push({ nonce: nonceText, hash });
  }

  if (shares.length !== count) throw new Error("Could not find enough valid test shares.");
  return shares;
}

describe("mining pool wallet and reward handling", () => {
  it("rejects miner IDs that are not real wallet addresses", () => {
    const response = handleMiningRpc("mining_connect", {
      minerAddress: "user_123",
    });

    expect(response.error?.code).toBe(-32602);
    expect(response.error?.message).toContain("0x plus 40 hexadecimal characters");
  });

  it("persists valid shares before counting them as earned rewards", async () => {
    const minerAddress = "0x1234567890abcdef1234567890abcdef12345678";
    query.mockResolvedValue({ rows: [] });

    const connection = handleMiningRpc("mining_connect", {
      minerAddress,
      workerName: "test-rig",
    });
    const sessionId = connection.result?.sessionId;
    expect(sessionId).toBeTruthy();

    const workResponse = handleMiningRpc("mining_getWork", { sessionId });
    const shares = findValidShares(workResponse.result, minerAddress, 2);
    const submit = (share: { nonce: string; hash: string }) =>
      handleMiningRpc("mining_submitShare", {
        sessionId,
        jobId: workResponse.result.jobId,
        ...share,
      });

    const successfulSubmission = submit(shares[0]);
    expect(successfulSubmission.result?.accepted).toBe(true);
    expect(successfulSubmission.asyncFn).toBeTypeOf("function");
    await successfulSubmission.asyncFn?.();

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("'mining_reward'"),
      expect.arrayContaining([0.00099, minerAddress]),
    );

    query.mockRejectedValueOnce(new Error("database unavailable"));
    const failedPersistence = submit(shares[1]);
    await expect(failedPersistence.asyncFn?.()).rejects.toThrow("database unavailable");

    const stats = handleMiningRpc("mining_getStats", { sessionId });
    expect(stats.result?.validShares).toBe(1);
    expect(stats.result?.totalReward).toBeCloseTo(0.00099);
  });
});
