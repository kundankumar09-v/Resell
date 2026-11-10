const express = require('express');
const router = express.Router();
const { body, param } = require('express-validator');
const { protect, authorize } = require('../middleware/auth');
const { duplicateAnalysisLimiter } = require('../middleware/rateLimiters');
const { handleValidation } = require('../middleware/validate');
const {
  listDuplicateAssessments,
  analyzeDuplicateListing,
  getDuplicateAssessment,
  reviewDuplicateAssessment,
} = require('../controllers/duplicateAssessmentController');

router.use(protect);
router.get('/', listDuplicateAssessments);
router.post(
  '/analyze',
  duplicateAnalysisLimiter,
  body('productId').isMongoId().withMessage('Valid productId is required'),
  handleValidation,
  analyzeDuplicateListing
);
router.patch(
  '/:id/review',
  authorize('admin'),
  param('id').isMongoId().withMessage('Invalid product ID'),
  body('status').isIn(['confirmed_duplicate', 'not_duplicate']),
  body('note').optional().isString().isLength({ max: 1000 }),
  handleValidation,
  reviewDuplicateAssessment
);
router.get('/:id', param('id').isMongoId().withMessage('Invalid product ID'), handleValidation, getDuplicateAssessment);

module.exports = router;
