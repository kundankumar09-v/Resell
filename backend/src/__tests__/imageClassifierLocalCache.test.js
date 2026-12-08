const path = require('path');

describe('imageClassifier MobileNet local-cache loader', () => {
  const cacheDir = path.resolve(
    __dirname,
    '..',
    '..',
    '..',
    '.mobilenet-cache',
    'mobilenet_v2_1.0_224'
  );
  const modelJsonPath = path.join(cacheDir, 'model.json');

  const cacheAvailable = (() => {
    try {
      return require('fs').existsSync(modelJsonPath);
    } catch {
      return false;
    }
  })();

  const loadClassifier = () => {
    jest.resetModules();
    return require('../services/imageClassifier');
  };

  describe('file:// URL normalization', () => {
    it('returns null for a missing cache directory instead of throwing', async () => {
      const { loadMobileNetFromLocalCache } = loadClassifier();
      const result = await loadMobileNetFromLocalCache(
        'file:///c/this/path/does/not/exist/model.json'
      );
      expect(result).toBeNull();
    });

    it('returns null for a non-file:// URL', async () => {
      const { loadMobileNetFromLocalCache } = loadClassifier();
      const result = await loadMobileNetFromLocalCache('https://example.com/model.json');
      expect(result).toBeNull();
    });
  });

  const describeIfCache = cacheAvailable ? describe : describe.skip;

  describeIfCache('local cache model', () => {
    it('loads a MobileNet-compatible wrapper from the on-disk cache', async () => {
      const { loadMobileNetFromLocalCache } = loadClassifier();
      const model = await loadMobileNetFromLocalCache(`file:///${modelJsonPath.replace(/\\/g, '/')}`);

      expect(model).not.toBeNull();
      expect(model.version).toBe('2.00');
      expect(model.alpha).toBe('1.00');
      expect(model.model).toBeDefined();
      expect(typeof model.infer).toBe('function');
      expect(typeof model.classify).toBe('function');
    });

    it('uses the stock tfhub input range so embeddings match the network load', async () => {
      const { loadMobileNetFromLocalCache } = loadClassifier();
      const model = await loadMobileNetFromLocalCache(`file:///${modelJsonPath.replace(/\\/g, '/')}`);

      expect(model.inputMin).toBe(0);
      expect(model.inputMax).toBe(1);
      expect(model.normalizationConstant).toBeCloseTo(1 / 255, 10);
    });

    it('produces a 1280-D embedding and a 1000-class prediction', async () => {
      const tf = require('@tensorflow/tfjs');
      const sharp = require('sharp');
      const { loadMobileNetFromLocalCache } = loadClassifier();
      const model = await loadMobileNetFromLocalCache(`file:///${modelJsonPath.replace(/\\/g, '/')}`);

      const { data } = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 3,
          background: { r: 120, g: 90, b: 60 },
        },
      })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const tensor = tf.tensor3d(new Float32Array(data), [64, 64, 3], 'float32');

      try {
        const embedding = model.infer(tensor, true);
        const values = await embedding.data();
        expect(values.length).toBe(1280);

        const predictions = await model.classify(tensor, 3);
        expect(predictions).toHaveLength(3);
        expect(typeof predictions[0].className).toBe('string');
        expect(predictions[0].probability).toBeGreaterThan(0);
      } finally {
        tensor.dispose();
      }
    });
  });
});
