const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');

test('standalone miner hashes the same hexadecimal nonce it submits', async () => {
  const minerAddress = '0x1234567890ABCDEF1234567890ABCDEF12345678';
  const prevBlockHash = 'previous-block-hash';
  const worker = new Worker(path.join(__dirname, '..', 'public', 'miner', 'worker.js'), {
    workerData: {
      minerAddress,
      workerCount: 1,
      job: {
        jobId: 'job-1',
        prevBlockHash,
        target: 'f'.repeat(64),
        nonceStart: '10',
      },
    },
  });

  try {
    const share = await new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.on('message', (message) => {
        if (message.type === 'share') resolve(message);
      });
    });

    assert.equal(BigInt(`0x${share.nonce}`), 10n);
    const expectedHash = crypto
      .createHash('sha256')
      .update(`${prevBlockHash}${minerAddress.toLowerCase()}${share.nonce}`)
      .digest('hex');
    assert.equal(share.hash, expectedHash);
  } finally {
    await worker.terminate();
  }
});
