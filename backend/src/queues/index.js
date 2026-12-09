const net = require('net');
const { URL } = require('url');
const { EventEmitter } = require('events');

const isTest = process.env.NODE_ENV === 'test';

const noop = async () => {};

/**
 * Redis-free in-process async job queue fallback.
 *
 * When Redis is unavailable, jobs enqueued via queue.add() are stored here
 * and processed asynchronously on a 1-second tick. Workers register their
 * job handlers via registerHandler(queueName, handlerFn) so the same
 * handler runs under both BullMQ (Redis) and the in-process fallback.
 */
const jobHandlers = new Map();      // queueName -> async (job) => result
const inProcessQueues = {};         // queueName -> Array of { name, data, opts, timestamp }
const inProcessTimers = {};         // queueName -> setInterval handle

/**
 * Register a job handler for a queue name. Called by worker entrypoints
 * (imageProcessor.js, priceAnalyzer.js) so the same handler is used
 * regardless of whether BullMQ or the in-process fallback is active.
 */
function registerHandler(queueName, handlerFn) {
  jobHandlers.set(queueName, handlerFn);
}

/**
 * Enqueue a job to the in-process fallback queue. Returns a job-like
 * object with an `id` so callers can treat it uniformly.
 */
function enqueueInProcess(queueName, name, data, opts) {
  if (!inProcessQueues[queueName]) {
    inProcessQueues[queueName] = [];
  }
  inProcessQueues[queueName].push({ name, data, opts: opts || {}, timestamp: Date.now() });

  // Start the processor tick for this queue if not already running.
  // unref() so the timer does not keep the Node process alive.
  if (!inProcessTimers[queueName]) {
    const tick = () => processInProcessQueue(queueName);
    const handle = setInterval(tick, 1000);
    if (handle.unref) handle.unref();
    inProcessTimers[queueName] = handle;
    // Kick off an immediate first pass so jobs aren't stuck for a full second.
    setImmediate(() => processInProcessQueue(queueName));
  }

  return { id: `inprocess-${Date.now()}-${Math.random().toString(36).slice(2)}` };
}

/**
 * Process one pending job from the in-process queue for the given queue name.
 */
function ensureHandlerRegistered(queueName) {
  if (jobHandlers.has(queueName)) return;
  // Lazily load worker modules so in-process fallback works when only the API
  // server is running (no separate worker process, no Redis).
  try {
    if (queueName === 'image-processing') require('../workers/imageProcessor');
    if (queueName === 'price-analysis') require('../workers/priceAnalyzer');
  } catch (err) {
    console.warn('[Queue] Could not lazy-load handler for ' + queueName + ': ' + err.message);
  }
}
async function processInProcessQueue(queueName) {
  const queue = inProcessQueues[queueName];
  if (!queue || queue.length === 0) return;

  const job = queue.shift();
  const handler = jobHandlers.get(queueName);
  if (!handler) {
    console.warn(
      `[Queue] No handler registered for in-process queue '${queueName}' — dropping job '${job.name}'`
    );
    return;
  }

  try {
    await handler({ name: job.name, data: job.data });
  } catch (err) {
    console.warn(
      `[Queue] In-process job '${job.name}' on '${queueName}' failed: ${err.message}`
    );
  }
}

/**
 * Mutable connection state shared by the stable proxies below.
 *
 * Consumers destructure `imageProcessingQueue` / `priceAnalysisQueue` /
 * `registerSweepJob` / `registerRecoveryJob` at module-load time. The Redis
 * probe is asynchronous, so replacing those exports after the probe left every
 * destructuring consumer holding a no-op forever — even when Redis was up.
 * Exported objects/functions below are therefore stable and delegate to the
 * live queue at CALL time.
 */
const state = {
  connection: null,
  imageProcessingQueue: null,
  priceAnalysisQueue: null,
};

// Module-level so the stable registration functions below can await it even
// though the concrete queueExports object is created later in the else block.
let whenConnectedPromise = Promise.resolve(null);

const makeQueueProxy = (queueName) => ({
  add: async (name, data, opts) => {
    const queue = state[queueName];
    if (queue) {
      return queue.add(name, data, opts);
    }
    // Redis unavailable — fall back to in-process async queue instead of
    // dropping the job. Background work continues even without Redis.
    if (!isTest) {
      console.warn(
        `[Queue] Redis unavailable — enqueueing '${name}' to in-process queue '${queueName}' (background processing continues).`
      );
    }
    return enqueueInProcess(queueName, name, data, opts);
  },
  on: (event, listener) => {
    const queue = state[queueName];
    if (queue) return queue.on(event, listener);
    return undefined;
  },
});

const imageProcessingQueue = makeQueueProxy('imageProcessingQueue');
const priceAnalysisQueue = makeQueueProxy('priceAnalysisQueue');

/**
 * Checks if a TCP port is accepting connections without creating any
 * ioredis / BullMQ objects, so there is zero risk of unhandled rejections.
 */
function canReachRedis(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
    socket.connect(port, host);
  });
}

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const RECOVERY_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Stable registration functions: they wait for the Redis probe to finish and
 * then use the live queue, so an early call from server.listen() is not lost.
 */
const registerSweepJob = async () => {
  if (isTest) return;
  try {
    await whenConnectedPromise;
    await state.priceAnalysisQueue.add(
      'price-refinement-sweep',
      {},
      {
        repeat: { every: SWEEP_INTERVAL_MS },
        removeOnComplete: 100,
        removeOnFail: 50,
      }
    );
    console.log('[Queue] Registered price-refinement-sweep repeatable job (every 10m)');
  } catch (err) {
    console.warn(`[Queue] Could not register sweep job: ${err.message}`);
  }
};

const registerRecoveryJob = async () => {
  if (isTest) return;
  try {
    await whenConnectedPromise;
    await state.imageProcessingQueue.add(
      'analysis-recovery-sweep',
      {},
      {
        repeat: { every: RECOVERY_INTERVAL_MS },
        removeOnComplete: 100,
        removeOnFail: 50,
      }
    );
    console.log('[Queue] Registered analysis-recovery-sweep repeatable job (every 15m)');
  } catch (err) {
    console.warn(`[Queue] Could not register recovery sweep job: ${err.message}`);
  }
};

if (isTest) {
  module.exports = {
    connection: null,
    imageProcessingQueue,
    priceAnalysisQueue,
    registerSweepJob: noop,
    registerRecoveryJob: noop,
    registerHandler: noop,
    whenConnected: async () => null,
  };
} else {
  const queueExports = {
    imageProcessingQueue,
    priceAnalysisQueue,
    registerSweepJob,
    registerRecoveryJob,
    registerHandler,
  };

  // Workers read `queues.connection` after awaiting whenConnected. A getter
  // keeps that read live instead of freezing a null at module-load time.
  Object.defineProperty(queueExports, 'connection', {
    enumerable: true,
    get: () => state.connection,
  });

  // Resolves once Redis is reachable. On startup failure we retry a bounded
  // number of times so jobs registered early are not lost when Redis comes up
  // shortly after the API starts. Rejects when Redis stays unavailable.
  let resolveConnected;
  let rejectConnected;
  whenConnectedPromise = new Promise((resolve, reject) => {
    resolveConnected = resolve;
    rejectConnected = reject;
  });
  queueExports.whenConnected = whenConnectedPromise;
  // Consumers that never await (the API process itself) must not trip Node's
  // unhandled-rejection handler when Redis is offline.
  whenConnectedPromise.catch(() => {});

  (async () => {
    try {
      const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
      const parsed = new URL(redisUrl);
      const host = parsed.hostname || '127.0.0.1';
      const port = parseInt(parsed.port || '6379', 10);

      const MAX_PROBE_ATTEMPTS = 12;
      const RETRY_DELAY_MS = 5000;
      let reachable = false;
      for (let attempt = 1; attempt <= MAX_PROBE_ATTEMPTS; attempt += 1) {
        reachable = await canReachRedis(host, port);
        if (reachable) break;
        if (attempt === 1) {
          console.warn('[Queue] Redis unavailable — queues disabled. Background jobs will not run.');
        }
        if (attempt < MAX_PROBE_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        }
      }

      if (!reachable) {
        rejectConnected(new Error('Redis unavailable'));
        return;
      }

      // Redis is up — now it is safe to create ioredis / BullMQ objects.
      const { Queue } = require('bullmq');
      const { createClient } = require('ioredis');

      const connection = createClient(redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
        lazyConnect: false,
      });

      connection.on('error', (err) =>
        console.warn(`[Queue] Redis connection error: ${err.message}`)
      );

      const makeQueue = (name) =>
        new Queue(name, {
          connection,
          defaultJobOptions: {
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 },
            removeOnComplete: 100,
            removeOnFail: 50,
          },
        });

      state.connection = connection;
      state.imageProcessingQueue = makeQueue('image-processing');
      state.priceAnalysisQueue = makeQueue('price-analysis');

      state.imageProcessingQueue.on('error', (err) =>
        console.warn(`[Queue] image-processing error: ${err.message}`)
      );
      state.priceAnalysisQueue.on('error', (err) =>
        console.warn(`[Queue] price-analysis error: ${err.message}`)
      );

      console.log('[Queue] Redis connected — queues ready');
      resolveConnected(connection);
    } catch (err) {
      console.warn(`[Queue] Unexpected error during queue setup: ${err.message}`);
      rejectConnected(err);
    }
  })();

  module.exports = queueExports;
}
