/**
 * Price Recommendation Service
 *
 * Uses a multi-factor heuristic algorithm with transparent reasoning.
 * Falls back gracefully when insufficient comparable data exists.
 *
 * Inputs:
 *  - category
 *  - brand
 *  - model
 *  - specifications
 *  - original price (MSRP / retail)
 *  - years used
 *  - condition
 *  - CV condition score
 *  - damage score
 *  - comparable listings
 *
 * Output:
 *  - recommendedPrice
 *  - minPrice, maxPrice
 *  - confidence
 *  - explanation + factors
 */

const CONDITION_FACTOR = {
  new: 0.95,
  'like-new': 0.82,
  good: 0.65,
  fair: 0.45,
  poor: 0.25,
};

const ANNUAL_DEPRECIATION = {
  Electronics: 0.18,
  'Mobile Phones': 0.22,
  'Computers & Laptops': 0.16,
  Fashion: 0.30,
  'Home & Garden': 0.10,
  'Sports & Outdoors': 0.15,
  'Books & Media': 0.25,
  'Toys & Games': 0.20,
  'Beauty & Health': 0.12,
  Automotive: 0.10,
  Other: 0.15,
};

const BRAND_PREMIUM = {
  apple: 1.1,
  samsung: 1.02,
  sony: 1.03,
  dell: 1.0,
  hp: 1.0,
  lenovo: 1.0,
  nike: 1.05,
  adidas: 1.04,
  canon: 1.03,
  // default 1.0
};

const conditionMultiplier = (condition) => CONDITION_FACTOR[condition] ?? 0.6;

const depreciationForCategory = (categoryName) => {
  if (!categoryName) return ANNUAL_DEPRECIATION.Other;
  return ANNUAL_DEPRECIATION[categoryName] ?? ANNUAL_DEPRECIATION.Other;
};

const brandMultiplier = (brand) => {
  if (!brand) return 1.0;
  return BRAND_PREMIUM[brand.toLowerCase()] ?? 1.0;
};

const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

/**
 * Trim a sorted numeric array using the interquartile range (IQR) method.
 * Returns [] if fewer than 4 values (not enough to compute quartiles reliably).
 */
const trimIQR = (sortedAsc) => {
  if (!Array.isArray(sortedAsc) || sortedAsc.length < 4) return sortedAsc || [];
  const q1 = sortedAsc[Math.floor(sortedAsc.length * 0.25)];
  const q3 = sortedAsc[Math.floor(sortedAsc.length * 0.75)];
  const iqr = q3 - q1;
  const lo = q1 - 1.5 * iqr;
  const hi = q3 + 1.5 * iqr;
  return sortedAsc.filter((v) => v >= lo && v <= hi);
};

const comparableCategory = (value) => {
  if (!value) return '';
  return String(typeof value === 'object' ? value._id || value.name || value : value).toLowerCase();
};

const normalizedBrand = (value) => String(value || '').trim().toLowerCase();

const normalizedSpecifications = (specifications) => {
  const entries = Array.isArray(specifications) ? specifications : [];
  return new Map(
    entries
      .filter((entry) => entry?.key && entry?.value)
      .map((entry) => [String(entry.key).trim().toLowerCase(), String(entry.value).trim().toLowerCase()])
  );
};

const filterComparableListings = ({
  comparableListings = [],
  category,
  brand,
  specifications = [],
  currencyCode,
} = {}) => {
  const requestedCategory = comparableCategory(category);
  const requestedBrand = normalizedBrand(brand);
  const requestedSpecs = normalizedSpecifications(specifications);
  const requestedCurrency = String(currencyCode || '').trim().toUpperCase();

  return (Array.isArray(comparableListings) ? comparableListings : []).filter((listing) => {
    const price = Number(listing?.price);
    if (!Number.isFinite(price) || price <= 0) return false;

    const listingCategory = comparableCategory(listing.category);
    if (requestedCategory && listingCategory && requestedCategory !== listingCategory) return false;

    const listingBrand = normalizedBrand(listing.brand);
    if (requestedBrand && listingBrand && requestedBrand !== listingBrand) return false;

    const listingCurrency = String(listing.currencyCode || '').trim().toUpperCase();
    if (requestedCurrency && requestedCurrency !== listingCurrency) return false;

    const listingSpecs = normalizedSpecifications(listing.specifications);
    for (const [key, value] of requestedSpecs) {
      if (listingSpecs.has(key) && listingSpecs.get(key) !== value) return false;
    }

    return true;
  });
};

const validScore = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? clamp(parsed, 0, 100) : null;
};

/**
 * Calculate recommended price.
 */
const calculateRecommendedPrice = async ({
  category,
  brand,
  model,
  originalPrice,
  yearsUsed = 0,
  condition = 'good',
  cvConditionScore = null,
  damageScore = null,
  specifications = [],
  currencyCode = null,
  comparableListings = [],
}) => {
  const factors = [];
  let confidence = 0.5;
  let source = 'heuristic';

  const categoryName = typeof category === 'object' ? category?.name : category;
  const parsedOriginal = Number(originalPrice);
  const original = Number.isFinite(parsedOriginal) && parsedOriginal > 0 ? parsedOriginal : 0;
  const parsedYears = Number(yearsUsed);
  const years = Number.isFinite(parsedYears) ? Math.max(0, parsedYears) : 0;
  const specsArr = Array.isArray(specifications) ? specifications : [];
  const relevantComparables = filterComparableListings({
    comparableListings,
    category,
    brand,
    specifications: specsArr,
    currencyCode,
  });
  const priceValues = relevantComparables
    .map((listing) => Number(listing.price))
    .sort((a, b) => a - b);
  const robustPrices = trimIQR(priceValues);
  const basePrices = robustPrices.length > 0 ? robustPrices : priceValues;
  const sameConditionListings = relevantComparables.filter(
    (listing) => String(listing.condition || '').toLowerCase() === String(condition || '').toLowerCase()
  );
  const sameConditionRawPrices = sameConditionListings
    .map((listing) => Number(listing.price))
    .sort((a, b) => a - b);
  const sameConditionTrimmed = trimIQR(sameConditionRawPrices);
  const sameConditionPrices =
    sameConditionTrimmed.length > 0 ? sameConditionTrimmed : sameConditionRawPrices;

  let recommendedPrice = 0;
  let depRate = 0;
  let depreciatedPrice = 0;
  let cm = conditionMultiplier(condition);
  let bm = brandMultiplier(brand);
  let cvFactor = null;
  let cleanDamageScore = validScore(damageScore);
  let damageFactor = null;
  let specFactor = 1;
  let comparableMedian = null;
  let sameConditionMedian = null;

  if (original > 0) {
    // Depreciation-based estimate
    depRate = depreciationForCategory(categoryName);
    let depreciated = original * Math.pow(1 - depRate, years);
    depreciatedPrice = depreciated;

    // Apply brand premium
    depreciated *= bm;

    // Apply condition multiplier
    depreciated *= cm;

    factors.push(
      `Started from original price (${original.toFixed(0)}) and applied ${(depRate * 100).toFixed(
        0
      )}% annual depreciation over ${years} year(s)`
    );
    factors.push(`Brand factor: ${bm.toFixed(2)}x for ${brand || 'unknown'}`);
    factors.push(`Condition factor: ${cm.toFixed(2)}x for "${condition}" condition`);

    recommendedPrice = depreciated;
    confidence += 0.2;
  } else if (basePrices.length > 0) {
    // No original price; use median of comparables (with IQR outlier removal)
    const baseListings = sameConditionPrices.length > 0 ? sameConditionPrices : basePrices;
    const median = baseListings[Math.floor(baseListings.length / 2)];
    comparableMedian = median;
    recommendedPrice =
      sameConditionPrices.length > 0 ? median : median * conditionMultiplier(condition);
    const outlierCount = priceValues.length - basePrices.length;
    const outlierNote = outlierCount > 0 ? ` (${outlierCount} outlier(s) removed)` : '';
    factors.push(
      `Upper median of ${baseListings.length} relevant comparable listings${outlierNote} used as base`
    );
    confidence += 0.1;
  }

  // Adjust using CV condition score if available
  const cleanConditionScore = validScore(cvConditionScore);
  if (cleanConditionScore !== null) {
    cvFactor = (cleanConditionScore / 100) * 0.4 + 0.6; // map 0..100 to 0.6..1.0
    recommendedPrice *= cvFactor;
    factors.push(`CV condition score ${cleanConditionScore}/100 adjusted price by factor ${cvFactor.toFixed(2)}x`);
    confidence += 0.1;
  }

  // Damage penalty
  if (cleanDamageScore !== null && cleanDamageScore > 0) {
    damageFactor = Math.max(0.7, 1 - cleanDamageScore / 250);
    recommendedPrice *= damageFactor;
    factors.push(`Damage score ${cleanDamageScore}/100 reduced price by factor ${damageFactor.toFixed(2)}x`);
    confidence += 0.05;
  }

  // Specification boost (premium specs add value)
  if (specsArr.length > 0 || model) {
    const specText = [
      model || '',
      ...specsArr.map((s) => `${s.key || ''}:${s.value || ''}`),
    ].join(' ').toLowerCase();
    const hasPremiumSpecs =
      /\b(?:pro|max|ultra|plus|premium)\b|(?:256|512)\s*gb|\b1\s*tb\b|\b(?:16|32)\s*gb\b/i.test(
        specText
      );
    if (hasPremiumSpecs) {
      specFactor = 1.06;
      recommendedPrice *= specFactor;
      factors.push('Premium specification detected — 6% value boost applied');
    }
  }

  // Comparable listings refinement
  if (sameConditionRawPrices.length >= 3 && sameConditionPrices.length > 0) {
      const medianComparable = sameConditionPrices[Math.floor(sameConditionPrices.length / 2)];
      sameConditionMedian = medianComparable;
      // Weighted blend: 70% our calc, 30% market comparable
      const blended = recommendedPrice * 0.7 + medianComparable * 0.3;
      factors.push(
        `Blended 70% heuristic estimate with 30% upper median of ${sameConditionPrices.length} same-condition comparables`
      );
      recommendedPrice = blended;
      comparableMedian = medianComparable;
      if (original > 0) confidence += 0.1;
  }

  if (recommendedPrice <= 0) {
    return {
      recommendedPrice: 0,
      minPrice: 0,
      maxPrice: 0,
      confidence: 0,
      explanation:
        'Insufficient data to recommend a price. Provide the original (MSRP) price, or wait for more comparable listings in this category.',
      factors: ['No original price and no comparable listings found'],
      source: 'insufficient_data',
      breakdown: {
        originalPrice: original,
        category: categoryName || '',
        yearsUsed: years,
        annualDepreciationRate: depRate,
        depreciatedPrice,
        depreciationAmount: Math.max(0, original - depreciatedPrice),
        brandMultiplier: bm,
        conditionMultiplier: cm,
        cvConditionScore: cleanConditionScore,
        cvAdjustmentFactor: cvFactor,
        damageScore: cleanDamageScore,
        damageAdjustmentFactor: damageFactor,
        specificationAdjustmentFactor: specFactor,
        comparableCount: relevantComparables.length,
        sameConditionComparableCount: sameConditionRawPrices.length,
        comparablePrices: basePrices,
        iqrOutlierCount: priceValues.length - basePrices.length,
        comparableMedian,
        sameConditionMedian,
      },
    };
  }

  // Build price range (±15%)
  const range = 0.15;
  const minPrice = Math.max(1, recommendedPrice * (1 - range));
  const maxPrice = recommendedPrice * (1 + range);

  confidence = clamp(confidence, 0, 0.95);

  const explanation =
    `Based on a deterministic ${original > 0 ? 'depreciation model' : 'comparable-listing estimate'} ` +
    `adjusted by condition, brand, age, visual condition analysis, and ${relevantComparables.length} ` +
    `comparable listings.`;

  const result = {
    recommendedPrice: Math.round(recommendedPrice * 100) / 100,
    minPrice: Math.round(minPrice * 100) / 100,
    maxPrice: Math.round(maxPrice * 100) / 100,
    confidence: Number(confidence.toFixed(2)),
    explanation,
    factors,
    source,
    breakdown: {
      originalPrice: original,
      category: categoryName || '',
      yearsUsed: years,
      annualDepreciationRate: depRate,
      depreciatedPrice,
      depreciationAmount: Math.max(0, original - depreciatedPrice),
      brandMultiplier: bm,
      conditionMultiplier: cm,
      cvConditionScore: cleanConditionScore,
      cvAdjustmentFactor: cvFactor,
      damageScore: cleanDamageScore,
      damageAdjustmentFactor: damageFactor,
      specificationAdjustmentFactor: specFactor,
      comparableCount: relevantComparables.length,
      sameConditionComparableCount: sameConditionRawPrices.length,
      comparablePrices: basePrices,
      iqrOutlierCount: priceValues.length - basePrices.length,
      comparableMedian,
      sameConditionMedian,
      comparableBlendWeight: sameConditionRawPrices.length >= 3 ? 0.3 : 0,
    },
  };

  return result;
};

module.exports = {
  calculateRecommendedPrice,
  trimIQR,
  filterComparableListings,
};
