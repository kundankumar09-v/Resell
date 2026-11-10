// Owner/admin API for persisted duplicate assessments; product moderation stays separate.
const mongoose = require('mongoose');
const Product = require('../models/Product');
const AuditLog = require('../models/AuditLog');
const AppError = require('../utils/AppError');
const { assessDuplicate } = require('../services/duplicatePipeline');

const canViewProduct = (product, user) =>
  user.role === 'admin' || String(product.seller) === String(user._id);

const loadProduct = async (id) => {
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError('Invalid product ID', 400, 'VALIDATION_ERROR');
  }
  const product = await Product.findById(id);
  if (!product) throw new AppError('Product not found', 404, 'NOT_FOUND');
  return product;
};

const listDuplicateAssessments = async (req, res, next) => {
  try {
    const status = req.query.status || 'pending';
    const validStatuses = ['not_required', 'pending', 'confirmed_duplicate', 'not_duplicate'];
    const limit = Number(req.query.limit || 50);
    const page = Number(req.query.page || 1);
    if (!validStatuses.includes(status)) {
      throw new AppError('Invalid duplicate review status', 400, 'VALIDATION_ERROR');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(page) || page < 1) {
      throw new AppError('page must be positive and limit must be between 1 and 100', 400, 'VALIDATION_ERROR');
    }

    const filter = {
      'aiAnalysis.duplicateAssessment.reviewStatus': status,
      'aiAnalysis.duplicateAssessment.assessedAt': { $exists: true, $ne: null },
    };
    if (req.user.role !== 'admin') filter.seller = req.user._id;

    const [products, total] = await Promise.all([
      Product.find(filter)
        .select('title description seller category status images.url aiAnalysis.duplicateAssessment')
        .populate('category', 'name')
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);

    res.json({
      success: true,
      assessments: products.map((product) => ({
        productId: product._id,
        title: product.title,
        seller: product.seller,
        category: product.category,
        status: product.status,
        images: product.images,
        assessment: product.aiAnalysis?.duplicateAssessment || null,
      })),
      pagination: { page, limit, total },
    });
  } catch (err) {
    next(err);
  }
};

const analyzeDuplicateListing = async (req, res, next) => {
  try {
    const product = await loadProduct(req.body.productId);
    if (!canViewProduct(product, req.user)) {
      throw new AppError('You are not authorized to analyze this listing', 403, 'FORBIDDEN');
    }
    const assessment = await assessDuplicate({ product });
    if (!assessment) throw new AppError('Duplicate assessment could not be produced', 422, 'ASSESSMENT_UNAVAILABLE');
    product.aiAnalysis.duplicateAssessment = assessment;
    await product.save();
    res.json({ success: true, productId: product._id, assessment: product.aiAnalysis.duplicateAssessment });
  } catch (err) {
    next(err);
  }
};

const getDuplicateAssessment = async (req, res, next) => {
  try {
    const product = await loadProduct(req.params.id);
    if (!canViewProduct(product, req.user)) {
      throw new AppError('You are not authorized to view this assessment', 403, 'FORBIDDEN');
    }
    res.json({
      success: true,
      productId: product._id,
      assessment: product.aiAnalysis?.duplicateAssessment?.assessedAt
        ? product.aiAnalysis.duplicateAssessment
        : null,
    });
  } catch (err) {
    next(err);
  }
};

const reviewDuplicateAssessment = async (req, res, next) => {
  try {
    const { status, note = '' } = req.body;
    if (!['confirmed_duplicate', 'not_duplicate'].includes(status)) {
      throw new AppError('status must be confirmed_duplicate or not_duplicate', 400, 'VALIDATION_ERROR');
    }
    if (typeof note !== 'string' || note.length > 1000) {
      throw new AppError('note must be a string of at most 1000 characters', 400, 'VALIDATION_ERROR');
    }

    const product = await loadProduct(req.params.id);
    if (!product.aiAnalysis?.duplicateAssessment?.assessedAt) {
      throw new AppError('No duplicate assessment exists for this listing', 409, 'ASSESSMENT_NOT_FOUND');
    }

    const assessment = product.aiAnalysis.duplicateAssessment;
    assessment.reviewStatus = status;
    assessment.reviewedAt = new Date();
    assessment.reviewedBy = req.user._id;
    assessment.reviewNote = note.trim();
    await product.save();

    await AuditLog.create({
      actor: req.user._id,
      action: 'duplicate_assessment_reviewed',
      targetType: 'product',
      target: product._id,
      metadata: {
        status,
        note: note.trim(),
        decision: assessment.decision,
      },
      ipAddress: req.ip || '',
      userAgent: req.get('user-agent') || '',
    });

    res.json({ success: true, productId: product._id, assessment });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listDuplicateAssessments,
  analyzeDuplicateListing,
  getDuplicateAssessment,
  reviewDuplicateAssessment,
};
