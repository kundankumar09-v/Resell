const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const {
  SSCD_EMBEDDING_DIM,
  DECISION,
  getConfig,
  l2Normalize,
  dotProduct,
  classifySimilarity,
  preprocessImageBuffer,
  SSCDIndex,
  evaluateUploadGate,
  resetSession,
} = require('../services/sscdDuplicateService');

const makeUnitVec = (seedIdx, mixIdx = null, mixWeight = 0) => {
  const arr = new Float32Array(SSCD_EMBEDDING_DIM);
  arr[seedIdx % SSCD_EMBEDDING_DIM] = 1;
  if (mixIdx !== null && mixWeight > 0) {
    arr[mixIdx % SSCD_EMBEDDING_DIM] = mixWeight;
  }
  return l2Normalize(arr);
};

describe('sscdDuplicateService', () => {
  afterEach(() => {
    delete process.env.SSCD_ENABLED;
    delete process.env.SSCD_MODEL_PATH;
    delete process.env.SSCD_BLOCK_THRESHOLD;
    delete process.env.SSCD_REVIEW_THRESHOLD;
    resetSession();
  });

  test('getConfig defaults SSCD enabled in dev/prod and opt-in under NODE_ENV=test', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    delete process.env.SSCD_ENABLED;
    try {
      process.env.NODE_ENV = 'production';
      expect(getConfig().enabled).toBe(true);
      process.env.SSCD_ENABLED = 'false';
      expect(getConfig().enabled).toBe(false);

      delete process.env.SSCD_ENABLED;
      process.env.NODE_ENV = 'test';
      expect(getConfig().enabled).toBe(false);
      process.env.SSCD_ENABLED = 'true';
      expect(getConfig().enabled).toBe(true);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  test('l2Normalize returns unit-length Float32Array and rejects zero/invalid vectors', () => {
    const v = l2Normalize([3, 4]);
    expect(v).toBeInstanceOf(Float32Array);
    expect(v[0]).toBeCloseTo(0.6, 5);
    expect(v[1]).toBeCloseTo(0.8, 5);
    expect(dotProduct(v, v)).toBeCloseTo(1.0, 5);
    expect(l2Normalize([0, 0, 0])).toBeNull();
    expect(l2Normalize([])).toBeNull();
    expect(l2Normalize([1, Number.NaN])).toBeNull();
  });

  test('classifySimilarity honors tuned default thresholds (0.72 BLOCK / 0.55 REVIEW)', () => {
    expect(classifySimilarity(0.95)).toBe(DECISION.BLOCK);
    expect(classifySimilarity(0.72)).toBe(DECISION.BLOCK);
    expect(classifySimilarity(0.719)).toBe(DECISION.REVIEW);
    expect(classifySimilarity(0.55)).toBe(DECISION.REVIEW);
    expect(classifySimilarity(0.549)).toBe(DECISION.ALLOW);
  });

  test('SSCDIndex supports multi-image upsert, exact cosine search, excludeProductId, and remove', () => {
    const idx = new SSCDIndex();
    const a1 = makeUnitVec(0);
    const a2 = makeUnitVec(1);
    const b1 = makeUnitVec(2);

    expect(idx.upsert('prod-a', [a1, a2], { title: 'Listing A', sellerId: 'u1' })).toBe(true);
    expect(idx.upsert('prod-b', [b1], { title: 'Listing B', sellerId: 'u2' })).toBe(true);
    expect(idx.upsert('prod-bad', [[1, 2, 3]], { title: 'Wrong dim' })).toBe(false);
    expect(idx.size()).toBe(2);
    expect(idx.embeddingCount()).toBe(3);

    // Query matches second image of prod-a closely
    const q = makeUnitVec(1, 3, 0.25);
    const matches = idx.search(q, { limit: 2 });
    expect(matches[0].productId).toBe('prod-a');
    expect(matches[0].similarity).toBeGreaterThan(0.95);
    expect(matches[1].productId).toBe('prod-b');
    expect(matches[1].similarity).toBeCloseTo(0, 5);

    const excl = idx.search(q, { excludeProductId: 'prod-a', limit: 2 });
    expect(excl[0].productId).toBe('prod-b');

    expect(idx.remove('prod-a')).toBe(true);
    expect(idx.size()).toBe(1);
  });

  test('evaluateUploadGate degrades gracefully when disabled or model file missing', async () => {
    const imgBuf = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 100, g: 120, b: 140 } },
    })
      .jpeg()
      .toBuffer();

    const disabled = await evaluateUploadGate([imgBuf]);
    expect(disabled.available).toBe(false);
    expect(disabled.reason).toBe('disabled');

    process.env.SSCD_ENABLED = 'true';
    process.env.SSCD_MODEL_PATH = path.resolve(__dirname, 'does_not_exist.onnx');
    const missing = await evaluateUploadGate([imgBuf]);
    expect(missing.available).toBe(false);
    expect(missing.reason).toBe('model_missing');
  });

  test('preprocessImageBuffer outputs planar 3x320x320 Float32Array with ImageNet normalization', async () => {
    const imgBuf = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer();

    const tensor = await preprocessImageBuffer(imgBuf);
    expect(tensor).toBeInstanceOf(Float32Array);
    expect(tensor.length).toBe(3 * 320 * 320);
    // White pixel: (1.0 - mean) / std
    expect(tensor[0]).toBeCloseTo((1 - 0.485) / 0.229, 2);
    expect(tensor[320 * 320]).toBeCloseTo((1 - 0.456) / 0.224, 2);
    expect(tensor[2 * 320 * 320]).toBeCloseTo((1 - 0.406) / 0.225, 2);
  });

  const modelPath = path.resolve(__dirname, '../../../eval/models/sscd_disc_mixup.onnx');
  const testOrSkip = fs.existsSync(modelPath) ? test : test.skip;

  testOrSkip(
    'real ONNX inference embeds an image to unit 512-dim and blocks an exact copy',
    () => {
      // Execute in a native Node process to avoid Jest's vm-realm Float32Array mismatch
      // with onnxruntime-node's host-realm instanceof check.
      const servicePath = path.resolve(__dirname, '../services/sscdDuplicateService.js');
      const baseImg = path.resolve(__dirname, '../../../eval/base/base_01_iphone13.jpg');
      const script = `
        const fs = require('fs');
        const sharp = require('sharp');
        const svc = require(${JSON.stringify(servicePath)});
        (async () => {
          const baseImg = ${JSON.stringify(baseImg)};
          const buf = fs.existsSync(baseImg)
            ? fs.readFileSync(baseImg)
            : await sharp({ create: { width: 320, height: 320, channels: 3, background: { r: 40, g: 90, b: 180 } } }).jpeg().toBuffer();
          const emb = await svc.embedBuffer(buf, { modelPath: ${JSON.stringify(modelPath)} });
          const idx = new svc.SSCDIndex();
          idx.upsert('existing-1', [emb], { title: 'Original Listing' });
          const gate = await svc.evaluateUploadGate([buf], { index: idx, force: true, modelPath: ${JSON.stringify(modelPath)} });
          console.log(JSON.stringify({
            dim: emb.length,
            normSq: svc.dotProduct(emb, emb),
            available: gate.available,
            blockedId: gate.blocked && gate.blocked.best ? gate.blocked.best.productId : null,
            similarity: gate.blocked && gate.blocked.best ? gate.blocked.best.similarity : null,
          }));
        })().catch((err) => { console.error(err); process.exit(1); });
      `;
      const rawOut = execFileSync(process.execPath, ['-e', script], {
        cwd: path.resolve(__dirname, '../..'),
        encoding: 'utf8',
      }).trim();
      const jsonLine = rawOut.split('\n').pop();
      const out = JSON.parse(jsonLine);

      expect(out.dim).toBe(SSCD_EMBEDDING_DIM);
      expect(out.normSq).toBeCloseTo(1.0, 4);
      expect(out.available).toBe(true);
      expect(out.blockedId).toBe('existing-1');
      expect(out.similarity).toBeGreaterThan(0.999);
    },
    30000
  );
});
