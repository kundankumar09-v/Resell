const mongoose = require('mongoose');
const Product = require('../models/Product');
const Category = require('../models/Category');
const AppError = require('../utils/AppError');
const { calculateRecommendedPrice } = require('../services/priceRecommendation');
const { estimatePrice, blendWithMl } = require('../services/mlClient');

const CONDITION_VALUES = ['new', 'like-new', 'good', 'fair', 'poor'];

const parseNumber = (value, name, { min = 0, optional = true } = {}) => {
  if ((value === undefined || value === null || value === '') && optional) return 0;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new AppError(`${name} must be a finite number greater than or equal to ${min}`, 400, 'VALIDATION_ERROR');
  }
  return parsed;
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const resolveCategory = async (value) => {
  if (!value) return null;
  
  // Try to extract ObjectId from various formats
  let objectIdValue = value;
  
  // Handle Buffer directly
  if (Buffer.isBuffer(value)) {
    objectIdValue = value.toString('hex');
  } else if (value && typeof value === 'object') {
    // Check for Mongoose ObjectId (has toString method returning valid ObjectId)
    if (typeof value.toString === 'function') {
      const str = value.toString();
      if (mongoose.isValidObjectId(str)) {
        objectIdValue = str;
      }
    }
    // Check for _bsontype
    if (!mongoose.isValidObjectId(objectIdValue) && value._bsontype === 'ObjectId') {
      objectIdValue = value.toString();
    }
    // Check for buffer property
    if (!mongoose.isValidObjectId(objectIdValue) && value.buffer) {
      try {
        const str = value.buffer;
        const bytes = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) {
          bytes[i] = str.charCodeAt(i) & 0xFF;
        }
        const buf = Buffer.from(bytes);
        objectIdValue = buf.toString('hex');
      } catch (e) {
        // fallback
      }
    }
  }
  
  if (mongoose.isValidObjectId(objectIdValue)) {
    const category = await Category.findById(objectIdValue).select('name').lean();
    if (!category) return null;
    return category;
  }
  
  const category = await Category.findOne({
    name: new RegExp(`^${escapeRegex(String(objectIdValue).trim())}$`, 'i'),
  })
    .select('name')
    .lean();
  return category;
};

const getComparableListings = async ({
  category,
  brand,
  currencyCode,
  excludeProductId,
}) => {
  if (!category) return [];
  const categoryId =
    category && typeof category === 'object' && category._id ? category._id : category;
  const filter = { status: { $in: ['active', 'sold'] } };
  if (categoryId && mongoose.isValidObjectId(categoryId)) filter.category = categoryId;
  if (brand) filter.brand = new RegExp(`^${escapeRegex(brand)}$`, 'i');
  if (currencyCode) filter.currencyCode = currencyCode;
  if (excludeProductId) filter._id = { $ne: excludeProductId };

  return Product.find(filter)
    .select('price condition brand model specifications currencyCode category')
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();
};

const buildPriceRecommendation = async (input = {}) => {
  const category = await resolveCategory(input.category);
  const condition = input.condition || 'good';
  if (!CONDITION_VALUES.includes(condition)) {
    throw new AppError('Invalid product condition', 400, 'VALIDATION_ERROR');
  }

  const originalPrice = parseNumber(input.originalPrice, 'originalPrice');
  const yearsUsed = parseNumber(input.yearsUsed, 'yearsUsed');
  const cvConditionScore =
    input.cvConditionScore === undefined || input.cvConditionScore === null
      ? null
      : parseNumber(input.cvConditionScore, 'cvConditionScore');
  const damageScore =
    input.damageScore === undefined || input.damageScore === null
      ? null
      : parseNumber(input.damageScore, 'damageScore');
  if (cvConditionScore !== null && cvConditionScore > 100) {
    throw new AppError('cvConditionScore must be between 0 and 100', 400, 'VALIDATION_ERROR');
  }
  if (damageScore !== null && damageScore > 100) {
    throw new AppError('damageScore must be between 0 and 100', 400, 'VALIDATION_ERROR');
  }

  const currencyCode = String(input.currencyCode || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyCode)) {
    throw new AppError('currencyCode must be a 3-letter code', 400, 'VALIDATION_ERROR');
  }
  if (input.specifications !== undefined && !Array.isArray(input.specifications)) {
    throw new AppError('specifications must be an array', 400, 'VALIDATION_ERROR');
  }
  for (const [field, value] of [['brand', input.brand], ['model', input.model]]) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 100)) {
      throw new AppError(`${field} must be a string of at most 100 characters`, 400, 'VALIDATION_ERROR');
    }
  }
  const specifications = input.specifications || [];
  for (const spec of specifications) {
    if (!spec || typeof spec.key !== 'string' || typeof spec.value !== 'string') {
      throw new AppError('Each specification must have string key and value fields', 400, 'VALIDATION_ERROR');
    }
  }

  const comparableListings = await getComparableListings({
    category,
    brand: input.brand,
    currencyCode,
    excludeProductId:
      input.productId && mongoose.isValidObjectId(input.productId) ? input.productId : null,
  });

  const local = await calculateRecommendedPrice({
    category,
    brand: input.brand || '',
    model: input.model || '',
    originalPrice,
    yearsUsed,
    condition,
    cvConditionScore,
    damageScore,
    specifications,
    currencyCode,
    comparableListings,
  });

  const mlInput = {
    category: category?.name || category || input.category || '',
    brand: input.brand || '',
    model: input.model || '',
    originalPrice,
    yearsUsed,
    condition,
    specifications,
  };
  const useMl = process.env.SUGGEST_PRICE_USE_ML
    ? process.env.SUGGEST_PRICE_USE_ML !== 'false'
    : process.env.NODE_ENV !== 'test';
  if (useMl) {
    try {
      const ml = await Promise.race([
        estimatePrice({
          listing: mlInput,
          comparables: comparableListings.map((c) => ({
            price: c.price,
            originalPrice: c.originalPrice,
            condition: c.condition,
            category: String(c.category?._id || c.category || ''),
            brand: c.brand,
            model: c.model,
          })),
          kNeighbors: 5,
        }),
        new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (ml) return blendWithMl(local, ml);
    } catch (_) {
      // deterministic JS fallback below
    }
  }
  return { ...local, source: local.source || 'heuristic' };
};

const recommendPrice = async (req, res, next) => {
  try {
    const recommendation = await buildPriceRecommendation(req.body);
    res.json({ success: true, ...recommendation });
  } catch (err) {
    next(err);
  }
};

const listPriceRecommendations = async (req, res, next) => {
  try {
    const parsedLimit = Number(req.query.limit || 20);
    const parsedPage = Number(req.query.page || 1);
    if (
      !Number.isInteger(parsedLimit) ||
      parsedLimit < 1 ||
      parsedLimit > 100 ||
      !Number.isInteger(parsedPage) ||
      parsedPage < 1
    ) {
      throw new AppError('page must be positive and limit must be between 1 and 100', 400, 'VALIDATION_ERROR');
    }

    const filter = req.user.role === 'admin' ? {} : { seller: req.user._id };
    const [products, total] = await Promise.all([
      Product.find(filter)
        .select('title price currencyCode category status aiAnalysis.priceRecommendation')
        .populate('category', 'name')
        .sort({ updatedAt: -1 })
        .skip((parsedPage - 1) * parsedLimit)
        .limit(parsedLimit)
        .lean(),
      Product.countDocuments(filter),
    ]);

    res.json({
      success: true,
      recommendations: products.map((product) => ({
        productId: product._id,
        title: product.title,
        price: product.price,
        currencyCode: product.currencyCode,
        category: product.category,
        status: product.status,
        recommendation: product.aiAnalysis?.priceRecommendation || null,
      })),
      pagination: { page: parsedPage, limit: parsedLimit, total },
    });
  } catch (err) {
    next(err);
  }
};

const getPriceRecommendation = async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.productId)) {
      throw new AppError('Invalid product ID', 400, 'VALIDATION_ERROR');
    }
    const product = await Product.findById(req.params.productId)
      .select('seller aiAnalysis.priceRecommendation')
      .lean();
    if (!product) throw new AppError('Product not found', 404, 'NOT_FOUND');
    if (req.user.role !== 'admin' && String(product.seller) !== String(req.user._id)) {
      throw new AppError('You are not authorized to view this price recommendation', 403, 'FORBIDDEN');
    }
    res.json({
      success: true,
      productId: product._id,
      recommendation: product.aiAnalysis?.priceRecommendation || null,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  buildPriceRecommendation,
  recommendPrice,
  listPriceRecommendations,
  getPriceRecommendation,
};
