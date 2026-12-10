const express = require('express');
const rateLimit = require('express-rate-limit');
const { reverseGeocodeHandler } = require('../controllers/geocodeController');

const router = express.Router();

// Public — no auth required (used by the unauthenticated registration flow).
// Rate-limit the public reverse-geocode proxy to protect Nominatim's upstream
// rate policy. Disabled under NODE_ENV=test so Jest suites are not throttled.
const geocodeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  skip: () => process.env.NODE_ENV === 'test',
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/reverse', geocodeLimiter, reverseGeocodeHandler);

module.exports = router;
