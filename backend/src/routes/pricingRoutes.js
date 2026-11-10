const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const { pricingLimiter } = require('../middleware/rateLimiters');
const {
  recommendPrice,
  listPriceRecommendations,
  getPriceRecommendation,
} = require('../controllers/pricingController');

router.use(protect);
router.post('/recommend', pricingLimiter, recommendPrice);
router.get('/', listPriceRecommendations);
router.get('/:productId', getPriceRecommendation);

module.exports = router;
