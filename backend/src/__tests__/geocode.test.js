const request = require('supertest');
const mongoose = require('mongoose');

// Mock axios so no live calls are made to Nominatim.
// Declared before requires so the hoisted jest.mock factory can assign it
// when axios is first loaded via the server require chain.
let mockAxiosInstance;

jest.mock('axios', () => {
  mockAxiosInstance = {
    get: jest.fn(),
  };
  return {
    create: jest.fn(() => mockAxiosInstance),
  };
});

const { app, server } = require('../server');

const extractToken = (res) => {
  const setCookie = res.headers['set-cookie'] || [];
  const c = setCookie.find((s) => s.startsWith('access_token='));
  return c ? c.split(';')[0].split('=')[1] : null;
};

describe('GET /api/geocode/reverse', () => {
  afterAll(async () => {
    await server.close();
  });

  afterEach(async () => {
    const collections = mongoose.connection.collections;
    for (const key in collections) {
      await collections[key].deleteMany({});
    }
    mockAxiosInstance.get.mockReset();
  });

  beforeEach(() => {
    mockAxiosInstance.get.mockReset();
  });

  it('returns 200 with proxied Nominatim payload', async () => {
    const nominatimPayload = {
      place_id: 12345,
      licence: 'Data © OpenStreetMap contributors',
      lat: '12.9716',
      lon: '77.5946',
      display_name: 'Bengaluru, Karnataka, India',
      address: { city: 'Bengaluru', country: 'India' },
    };

    mockAxiosInstance.get.mockResolvedValue({ data: nominatimPayload });

    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '12.9716', lon: '77.5946' })
      .expect(200);

    expect(res.body.display_name).toBe('Bengaluru, Karnataka, India');
    expect(res.body.address.city).toBe('Bengaluru');
    expect(mockAxiosInstance.get).toHaveBeenCalledTimes(1);
  });

  it('caches repeated requests for the same rounded coordinates (axios.get called once)', async () => {
    mockAxiosInstance.get.mockResolvedValue({ data: { display_name: 'Cached Place' } });

    await request(app).get('/api/geocode/reverse').query({ lat: '12.97161', lon: '77.59461' });
    await request(app).get('/api/geocode/reverse').query({ lat: '12.97162', lon: '77.59462' });
    await request(app).get('/api/geocode/reverse').query({ lat: '12.97169', lon: '77.59469' });

    // All three round to toFixed(4) = 12.9716,77.5946, so only one axios call.
    expect(mockAxiosInstance.get).toHaveBeenCalledTimes(1);
  });

  it('returns 400 for missing lat', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lon: '77.5946' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for missing lon', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '12.9716' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for empty-string lat=""', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '', lon: '77.5946' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for empty-string lon=""', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '12.9716', lon: '' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for non-numeric lat', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: 'abc', lon: '77.5946' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for non-numeric lon', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '12.9716', lon: 'xyz' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for out-of-range lat=95', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '95', lon: '77.5946' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for out-of-range lon=190', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '12.9716', lon: '190' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for out-of-range lat=-95', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '-95', lon: '77.5946' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it('returns 400 for out-of-range lon=-190', async () => {
    const res = await request(app)
      .get('/api/geocode/reverse')
      .query({ lat: '12.9716', lon: '-190' })
      .expect(400);

    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });
});
