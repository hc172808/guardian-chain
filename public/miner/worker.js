// worker.js — one mining thread. Repeatedly hashes candidate nonces against
// the current job's target and reports back to the parent thread whenever it
// finds a share (hash < target) or exhausts its nonce batch.
const { parentPort, workerData } = require('worker_threads');
const crypto = require('crypto');

let job = workerData?.job || null;
let minerAddress = String(workerData?.minerAddress || '').trim().toLowerCase();
const workerCount = Math.max(1, Math.floor(Number(workerData?.workerCount) || 1));
let running = true;
let hashes = 0;
const batchSize = 20000;

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function computeHash(prevHash, address, nonce) {
  return sha256Hex(`${prevHash}${address}${nonce}`);
}

function reportHashcount() {
  if (hashes > 0) {
    parentPort.postMessage({ type: 'hashes', count: hashes });
    hashes = 0;
  }
}

setInterval(reportHashcount, 1000);

function mineLoop() {
  if (!running) return;
  if (!job) {
    setTimeout(mineLoop, 200);
    return;
  }

  const target = BigInt('0x' + String(job.target).replace(/^0x/i, ''));
  let nonce = BigInt(job.nonceStart || 0);

  for (let i = 0; i < batchSize && running; i++) {
    const nonceHex = nonce.toString(16);
    const hash = computeHash(job.prevBlockHash, minerAddress, nonceHex);
    hashes++;

    const hashValue = BigInt('0x' + hash);
    if (hashValue < target) {
      parentPort.postMessage({
        type: 'share',
        jobId: job.jobId,
        nonce: nonceHex,
        hash,
      });
    }
    nonce++;
  }

  // Each worker gets a separate nonce lane, including across later batches.
  if (job) {
    const remainingWorkerLanes = BigInt(batchSize * (workerCount - 1));
    job.nonceStart = (nonce + remainingWorkerLanes).toString();
  }

  setImmediate(mineLoop);
}

parentPort.on('message', (msg) => {
  if (msg.type === 'job') {
    job = msg.job;
  } else if (msg.type === 'stop') {
    running = false;
  }
});

mineLoop();
