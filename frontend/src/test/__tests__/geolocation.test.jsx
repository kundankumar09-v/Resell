import { describe, it, expect, vi, beforeEach } from 'vitest';
import { reverseGeocode, detectLocation, getCoordsOnly } from '../../utils/geolocation';

vi.mock('../../services/api', () => ({
  default: {
    get: vi.fn(),
  },
}));

import api from '../../services/api';

describe('geolocation utils', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('reverseGeocode', () => {
    it('calls api.get with /geocode/reverse and lat/lon params, returns res.data', async () => {
      const expected = {
        display_name: 'Bengaluru, Karnataka, India',
        address: { city: 'Bengaluru', country: 'India' },
      };
      vi.mocked(api.get).mockResolvedValue({ data: expected });

      const result = await reverseGeocode(12.9716, 77.5946);

      expect(api.get).toHaveBeenCalledTimes(1);
      expect(api.get).toHaveBeenCalledWith('/geocode/reverse', {
        params: { lat: '12.9716', lon: '77.5946' },
      });
      expect(result).toEqual(expected);
    });

    it('returns res.data for reverseGeocode', async () => {
      vi.mocked(api.get).mockResolvedValue({ data: { display_name: 'Test Place' } });

      const result = await reverseGeocode(0, 0);

      expect(result.display_name).toBe('Test Place');
    });

    it('propagates errors from api.get', async () => {
      vi.mocked(api.get).mockRejectedValue(new Error('Network error'));

      await expect(reverseGeocode(12.9716, 77.5946)).rejects.toThrow('Network error');
    });
  });

  describe('detectLocation', () => {
    it('calls getCurrentPosition then reverseGeocode', async () => {
      const mockPosition = {
        coords: { latitude: 12.9716, longitude: 77.5946 },
      };
      const expected = {
        display_name: 'Bengaluru, Karnataka, India',
        address: { city: 'Bengaluru', country: 'India' },
      };
      vi.mocked(api.get).mockResolvedValue({ data: expected });

      // Mock navigator.geolocation
      const originalGeolocation = global.navigator.geolocation;
      global.navigator.geolocation = {
        getCurrentPosition: vi.fn((success) => success(mockPosition)),
      };

      const result = await detectLocation();

      expect(result.latitude).toBe(12.9716);
      expect(result.longitude).toBe(77.5946);
      expect(result.label).toBe('Bengaluru, India');
      expect(api.get).toHaveBeenCalledWith('/geocode/reverse', {
        params: { lat: '12.9716', lon: '77.5946' },
      });

      global.navigator.geolocation = originalGeolocation;
    });

    it('rejects when geolocation is not supported', async () => {
      const originalGeolocation = global.navigator.geolocation;
      global.navigator.geolocation = undefined;

      await expect(detectLocation()).rejects.toThrow(
        'Geolocation is not supported by this browser'
      );

      global.navigator.geolocation = originalGeolocation;
    });
  });

  describe('getCoordsOnly', () => {
    it('returns latitude and longitude from getCurrentPosition', async () => {
      const mockPosition = {
        coords: { latitude: 12.9716, longitude: 77.5946 },
      };
      const originalGeolocation = global.navigator.geolocation;
      global.navigator.geolocation = {
        getCurrentPosition: vi.fn((success) => success(mockPosition)),
      };

      const result = await getCoordsOnly();

      expect(result).toEqual({ latitude: 12.9716, longitude: 77.5946 });

      global.navigator.geolocation = originalGeolocation;
    });
  });
});
