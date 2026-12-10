const { reverseGeocode } = require('../services/geocodeService');

/**
 * GET /api/geocode/reverse
 * Transparent proxy to Nominatim's reverse geocoder.
 *
 * The frontend calls this instead of nominatim.openstreetmap.org directly so
 * the request carries a valid User-Agent header (required by Nominatim's
 * usage policy) and results are cached in memory by the backend.
 * Query params: lat, lon (both required, numeric).
 */
const reverseGeocodeHandler = async (req, res, next) => {
  try {
    const { lat, lon } = req.query;

    // Reject missing, empty, or whitespace-only values before Number()
    // coercion — Number("") and Number("  ") both coerce to 0, which must
    // not be treated as a valid coordinate.
    const latStr = String(lat ?? '').trim();
    const lonStr = String(lon ?? '').trim();
    if (latStr === '' || lonStr === '') {
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: 'lat and lon are required',
      });
    }

    const latitude = Number(latStr);
    const longitude = Number(lonStr);

    // Reject non-numeric values (e.g. "abc" -> NaN) and out-of-range coords.
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: 'lat must be a number between -90 and 90',
      });
    }
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return res.status(400).json({
        success: false,
        code: 'VALIDATION_ERROR',
        message: 'lon must be a number between -180 and 180',
      });
    }

    const data = await reverseGeocode(latitude, longitude);
    res.json(data);
  } catch (err) {
    next(err);
  }
};

module.exports = { reverseGeocodeHandler };
