import { afterEach, describe, expect, it, vi } from 'vitest';
import { MiningEngine } from '@/lib/miningClient';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('browser miner share nonce encoding', () => {
  it('hashes the same hexadecimal nonce string that it submits', async () => {
    const minerAddress = '0x1234567890abcdef1234567890abcdef12345678';
    const engine = new MiningEngine({
      rpcEndpoint: '/api/mining/rpc',
      minerAddress,
      algorithm: 'sha256' as any,
      threads: 1,
    });
    const submitShare = vi.fn().mockResolvedValue({ accepted: true, reward: 0.001 });
    (engine as any).client = { submitShare };
    (engine as any).running = true;
    const computeHash = vi.spyOn(engine as any, 'computeHash').mockResolvedValue('0'.repeat(64));
    const work = {
      jobId: 'job-1',
      prevBlockHash: 'abc123',
      target: 'f'.repeat(64),
      difficulty: '1',
      blockHeight: 1,
      timestamp: 1,
    };

    await (engine as any).mineWork(work);

    const submittedNonce = submitShare.mock.calls[0][0] as string;
    const hashedNonce = computeHash.mock.calls[0][1] as string;
    expect(submittedNonce).toMatch(/^[0-9a-f]+$/);
    expect(hashedNonce).toBe(submittedNonce);
    expect(submitShare).toHaveBeenCalledWith(submittedNonce, '0'.repeat(64), 'job-1');
  });

  it('uses a lowercase wallet address in the proof hash', async () => {
    const minerAddress = '0x1234567890ABCDEF1234567890ABCDEF12345678';
    let hashedInput = '';
    vi.stubGlobal('crypto', {
      subtle: {
        digest: async (_algorithm: string, data: BufferSource) => {
          hashedInput = new TextDecoder().decode(data as ArrayBufferView);
          return new Uint8Array(32).buffer;
        },
      },
    });
    const engine = new MiningEngine({
      rpcEndpoint: '/api/mining/rpc',
      minerAddress,
      algorithm: 'sha256' as any,
      threads: 1,
    });

    await (engine as any).computeHash('previous-block-hash', 'a');

    expect(hashedInput).toBe(`previous-block-hash${minerAddress.toLowerCase()}a`);
  });
});
