/**
 * Reverse geocoding service backed by Nominatim (OpenStreetMap).
 *
 * All outbound requests to nominatim.openstreetmap.org are made from this
 * server (never the browser) so a valid, descriptive `User-Agent` header can
 * be sent as required by Nominatim's usage policy, and results are cached in
 * memory to avoid redundant lookups for nearby / repeated coordinates.
 */

const axios = require('axios');

const NOMINATIM_BASE_URL = process.env.NOMINATIM_BASE_URL || 'https://nominatim.openstreetmap.org';
const NOMINATIM_EMAIL = process.env.NOMINATIM_EMAIL || 'contact@resell.app';
const NOMINATIM_USER_AGENT =
  process.env.NOMINATIM_USER_AGENT || `ReSell/1.0 (${NOMINATIM_EMAIL})`;

// In-memory cache: key -> { data, timestamp }
const cache = new Map();
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_CACHE_SIZE = 500;

// Round to 4 decimals (~11 m) so nearby lookups share a single cache entry.
const cacheKey = (lat, lon) => `${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`;

const isExpired = (entry) => Date.now() - entry.timestamp > CACHE_TTL_MS;

const evictExpired = () => {
  for (const [key, entry] of cache.entries()) {
    if (isExpired(entry)) cache.delete(key);
  }
  // Cap size: drop oldest entries when over the limit.
  while (cache.size > MAX_CACHE_SIZE) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) cache.delete(firstKey);
  }
};

const client = axios.create({
  baseURL: NOMINATIM_BASE_URL,
  timeout: 15000,
  headers: {
    // Nominatim requires a descriptive User-Agent with contact information.
    'User-Agent': NOMINATIM_USER_AGENT,
    Accept: 'application/json',
  },
});

/**
 * Reverse-geocode a latitude/longitude pair via Nominatim.
 * Results are cached in memory (keyed by rounded coordinates) with a TTL.
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<Object>} Nominatim reverse-geocode JSON body
 */
async function reverseGeocode(lat, lon) {
  const key = cacheKey(lat, lon);
  const cached = cache.get(key);
  if (cached && !isExpired(cached)) return cached.data;

  const res = await client.get('/reverse', {
    params: {
      lat: String(lat),
      lon: String(lon),
      format: 'json',
      addressdetails: '1',
      zoom: '10',
      'accept-language': 'en',
      email: NOMINATIM_EMAIL,
    },
  });

  const data = res.data;
  cache.set(key, { data, timestamp: Date.now() });
  evictExpired();
  return data;
}

module.exports = { reverseGeocode };
