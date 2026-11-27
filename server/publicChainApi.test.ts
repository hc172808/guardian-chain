import { keccak256, Wallet } from "ethers";
import { describe, expect, it, vi } from "vitest";
import {
  ConfiguredRpcUnavailableError,
  RpcMethodError,
} from "./chainRpc";
import {
  getPublicBlockByHeight,
  getPublicTransactionByHash,
  InvalidPublicChainApiRequestError,
  type PublicChainRpc,
  submitSignedTransaction,
} from "./publicChainApi";

const endpoint = "https://rpc.example";
const txHash = `0x${"ab".repeat(32)}`;

function makeRpc(overrides: Partial<PublicChainRpc> = {}): PublicChainRpc {
  return {
    call: vi.fn(async () => ({ result: null, endpoint, chainId: 198282 })),
    callAt: vi.fn(async () => null),
    broadcast: vi.fn(async () => ({ txHash, endpoint, chainId: 198282 })),
    ...overrides,
  };
}

async function signMainnetTransaction() {
  const wallet = new Wallet(`0x${"11".repeat(32)}`);
  return wallet.signTransaction({
    chainId: 198282,
    nonce: 0,
    gasPrice: 1_000_000_000n,
    gasLimit: 21_000n,
    to: "0x0000000000000000000000000000000000000001",
    value: 1n,
  });
}

describe("public chain API data", () => {
  it("maps a real block response without inventing fields", async () => {
    const rpc = makeRpc({
      call: vi.fn(async (_network, method, params) => {
        expect(method).toBe("eth_getBlockByNumber");
        expect(params).toEqual(["0x2a", false]);
        return {
          endpoint,
          chainId: 198282,
          result: {
            number: "0x2a",
            hash: `0x${"01".repeat(32)}`,
            parentHash: `0x${"02".repeat(32)}`,
            timestamp: "0x6553f100",
            transactions: [txHash],
            miner: "0x0000000000000000000000000000000000000001",
            gasUsed: "0x5208",
            gasLimit: "0x1c9c380",
            size: "0x100",
          },
        };
      }),
    });

    await expect(getPublicBlockByHeight(42, "mainnet", rpc)).resolves.toEqual({
      height: 42,
      hash: `0x${"01".repeat(32)}`,
      parent_hash: `0x${"02".repeat(32)}`,
      timestamp: new Date(1_700_000_000_000).toISOString(),
      tx_count: 1,
      transactions: [txHash],
      validator: "0x0000000000000000000000000000000000000001",
      gas_used: 21_000,
      gas_limit: 30_000_000,
      size_bytes: 256,
      chain_id: 198282,
    });
  });

  it("returns null for a block the configured chain does not have", async () => {
    const rpc = makeRpc();
    await expect(getPublicBlockByHeight(100, "mainnet", rpc)).resolves.toBeNull();
  });

  it("reports an unknown transaction instead of consulting internal records", async () => {
    const rpc = makeRpc();
    await expect(getPublicTransactionByHash(txHash, "mainnet", rpc)).resolves.toBeNull();
    expect(rpc.callAt).not.toHaveBeenCalled();
  });

  it("reports a transaction without a receipt as pending", async () => {
    const rpc = makeRpc({
      call: vi.fn(async () => ({
        result: { hash: txHash, blockNumber: null },
        endpoint,
        chainId: 198282,
      })),
    });

    await expect(getPublicTransactionByHash(txHash, "mainnet", rpc)).resolves.toMatchObject({
      tx_hash: txHash,
      network: "mainnet",
      chain_id: 198282,
      status: "pending",
      block_height: null,
      receipt: null,
    });
  });

  it("reports mined success and reverted receipts distinctly", async () => {
    const successful = makeRpc({
      call: vi.fn(async () => ({ result: { hash: txHash }, endpoint, chainId: 198282 })),
      callAt: vi.fn(async () => ({ blockNumber: "0x2a", status: "0x1" })),
    });
    const failed = makeRpc({
      call: vi.fn(async () => ({ result: { hash: txHash }, endpoint, chainId: 198282 })),
      callAt: vi.fn(async () => ({ blockNumber: "0x2b", status: "0x0" })),
    });

    await expect(getPublicTransactionByHash(txHash, "mainnet", successful)).resolves.toMatchObject({
      status: "confirmed",
      block_height: 42,
    });
    await expect(getPublicTransactionByHash(txHash, "mainnet", failed)).resolves.toMatchObject({
      status: "failed",
      block_height: 43,
    });
  });

  it("propagates RPC unavailability rather than fabricating transaction data", async () => {
    const rpc = makeRpc({
      call: vi.fn(async () => {
        throw new ConfiguredRpcUnavailableError("mainnet");
      }),
    });
    await expect(getPublicBlockByHeight(42, "mainnet", rpc))
      .rejects.toBeInstanceOf(ConfiguredRpcUnavailableError);
  });
});

describe("signed transaction submission", () => {
  it("broadcasts the signed bytes and returns the node's matching transaction hash", async () => {
    const signedTransaction = await signMainnetTransaction();
    const actualHash = keccak256(signedTransaction);
    const rpc = makeRpc({
      broadcast: vi.fn(async (_network, raw) => {
        expect(raw).toBe(signedTransaction);
        return { txHash: actualHash, endpoint, chainId: 198282 };
      }),
    });

    await expect(submitSignedTransaction(signedTransaction, "mainnet", rpc)).resolves.toEqual({
      tx_hash: actualHash,
      status: "pending",
      network: "mainnet",
      chain_id: 198282,
    });
  });

  it("rejects malformed or wrong-network transactions before broadcast", async () => {
    const rpc = makeRpc();
    await expect(submitSignedTransaction("not-a-transaction", "mainnet", rpc))
      .rejects.toBeInstanceOf(InvalidPublicChainApiRequestError);

    const testnetWallet = new Wallet(`0x${"22".repeat(32)}`);
    const testnetTransaction = await testnetWallet.signTransaction({
      chainId: 198281,
      nonce: 0,
      gasPrice: 1_000_000_000n,
      gasLimit: 21_000n,
      to: "0x0000000000000000000000000000000000000001",
      value: 1n,
    });
    await expect(submitSignedTransaction(testnetTransaction, "mainnet", rpc))
      .rejects.toBeInstanceOf(InvalidPublicChainApiRequestError);
    expect(rpc.broadcast).not.toHaveBeenCalled();
  });

  it("surfaces a node rejection without returning a fabricated hash", async () => {
    const signedTransaction = await signMainnetTransaction();
    const rpc = makeRpc({
      broadcast: vi.fn(async () => {
        throw new RpcMethodError("insufficient funds", -32000);
      }),
    });

    await expect(submitSignedTransaction(signedTransaction, "mainnet", rpc))
      .rejects.toThrow("insufficient funds");
  });
});
