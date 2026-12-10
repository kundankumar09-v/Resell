import api from '../services/api';

const getCurrentPosition = () =>
  new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Geolocation is not supported by this browser'));
      return;
    }
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: false,
      timeout: 10000,
      maximumAge: 60000,
    });
  });

/**
 * Reverse-geocode a latitude/longitude pair through the backend's
 * /api/geocode/reverse endpoint. The backend forwards the request to
 * Nominatim with a valid User-Agent header (required by Nominatim's usage
 * policy) and caches results in memory, so the browser never calls
 * nominatim.openstreetmap.org directly.
 */
const reverseGeocode = async (latitude, longitude) => {
  const res = await api.get('/geocode/reverse', {
    params: { lat: String(latitude), lon: String(longitude) },
  });
  return res.data;
};

export { reverseGeocode };

const formatCityCountry = (data) => {
  const a = data.address || {};
  const city =
    a.city || a.town || a.village || a.hamlet || a.county || a.state_district || a.region || '';
  const country = a.country || '';
  if (city && country) return `${city}, ${country}`;
  if (country) return country;
  if (city) return city;
  return data.display_name || '';
};

export const detectLocation = async () => {
  const pos = await getCurrentPosition();
  const { latitude, longitude } = pos.coords;
  const data = await reverseGeocode(latitude, longitude);
  return {
    latitude,
    longitude,
    label: formatCityCountry(data),
    raw: data.address || {},
  };
};

export const getCoordsOnly = async () => {
  const pos = await getCurrentPosition();
  return { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
};
