const request = require('supertest');
const { app, server } = require('../server');

describe('Exchange Rates Routes', () => {
  afterAll(async () => { await server.close(); });

  describe('GET /api/exchange-rates/rates', () => {
    it('returns exchange rates without authentication (public endpoint)', async () => {
      const res = await request(app)
        .get('/api/exchange-rates/rates')
        .expect(200);
      expect(res.body.success).toBe(true);
      expect(res.body.rates).toBeDefined();
      expect(res.body.base).toBe('USD');
      expect(res.body.supported).toBeDefined();
      expect(Array.isArray(res.body.supported)).toBe(true);
    });

    it('returns supported currencies list', async () => {
      const res = await request(app)
        .get('/api/exchange-rates/rates')
        .expect(200);
      expect(res.body.supported).toContain('EUR');
      expect(res.body.supported).toContain('GBP');
      expect(res.body.supported).toContain('INR');
    });
  });

  describe('POST /api/exchange-rates/convert', () => {
    it('converts currency without authentication (public endpoint)', async () => {
      const res = await request(app)
        .post('/api/exchange-rates/convert')
        .send({ amount: 100, from: 'USD', to: 'EUR' })
        .expect(200);
      expect(res.body.success).toBe(true);
      expect(res.body.amount).toBe(100);
      expect(res.body.from).toBe('USD');
      expect(res.body.to).toBe('EUR');
      expect(typeof res.body.converted).toBe('number');
      expect(res.body.converted).toBeGreaterThan(0);
    });

    it('validates required fields', async () => {
      const res = await request(app)
        .post('/api/exchange-rates/convert')
        .send({ amount: 100 })
        .expect(400);
      expect(res.body.success).toBe(false);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('validates amount is non-negative number', async () => {
      const res = await request(app)
        .post('/api/exchange-rates/convert')
        .send({ amount: -10, from: 'USD', to: 'EUR' })
        .expect(400);
      expect(res.body.success).toBe(false);
      expect(res.body.code).toBe('VALIDATION_ERROR');
    });

    it('handles same currency conversion', async () => {
      const res = await request(app)
        .post('/api/exchange-rates/convert')
        .send({ amount: 100, from: 'USD', to: 'USD' })
        .expect(200);
      expect(res.body.success).toBe(true);
      expect(res.body.converted).toBe(100);
    });

    it('handles unsupported currency gracefully', async () => {
      const res = await request(app)
        .post('/api/exchange-rates/convert')
        .send({ amount: 100, from: 'XXX', to: 'YYY' })
        .expect(200);
      expect(res.body.success).toBe(true);
      // Should fall back to USD rate = 1, so amount unchanged
      expect(res.body.converted).toBe(100);
    });
  });
});