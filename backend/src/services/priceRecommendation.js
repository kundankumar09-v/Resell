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
  new: 1.0,
  'like-new': 0.88,
  good: 0.75,
  fair: 0.58,
  poor: 0.40,
};

const SMARTPHONE_CONDITION_FACTOR = {
  new: 1.0,
  'like-new': 0.85,
  good: 0.70,
  fair: 0.50,
  poor: 0.30,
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

const BRAND_DEPRECIATION = {
  apple: 0.15,
  samsung: 0.20,
  google: 0.22,
  oneplus: 0.22,
  xiaomi: 0.25,
  motorola: 0.28,
  dell: 0.16,
  lenovo: 0.16,
  hp: 0.17,
  asus: 0.18,
  microsoft: 0.16,
  lg: 0.18,
  msi: 0.20,
  razer: 0.15,
  acer: 0.20,
  default_smartphone: 0.22,
  default_laptop: 0.16,
  default: 0.18,
};

const STORAGE_MULTIPLIERS_SMARTPHONE = {
  '32gb': 0.85,
  '64gb': 0.92,
  '128gb': 1.0,
  '256gb': 1.12,
  '512gb': 1.25,
  '1tb': 1.35,
};

const RAM_MULTIPLIERS_SMARTPHONE = {
  '4gb': 0.95,
  '6gb': 0.98,
  '8gb': 1.0,
  '12gb': 1.03,
  '16gb': 1.05,
};

const STORAGE_MULTIPLIERS_LAPTOP = {
  '128gb': 0.88,
  '256gb': 0.94,
  '512gb': 1.0,
  '1tb': 1.10,
  '2tb': 1.18,
};

const RAM_MULTIPLIERS_LAPTOP = {
  '8gb': 0.95,
  '16gb': 1.0,
  '32gb': 1.05,
  '64gb': 1.10,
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
};

const SMARTPHONE_CATEGORIES = ['smartphone', 'mobile phone', 'mobile', 'cell phone', 'iphone', 'android'];
const LAPTOP_CATEGORIES = ['laptop', 'notebook', 'macbook', 'ultrabook', 'chromebook', 'computer'];

const getSmartphoneConditionFactor = (condition) => {
  return SMARTPHONE_CONDITION_FACTOR[condition] ?? CONDITION_FACTOR[condition] ?? 0.70;
};

const isSmartphone = (category, title) => {
  const cat = String(category || '').toLowerCase();
  const titleStr = String(title || '').toLowerCase();
  if (SMARTPHONE_CATEGORIES.some(s => cat.includes(s))) return true;
  if (['iphone', 'galaxy', 'pixel'].some(s => titleStr.includes(s))) return true;
  return false;
};

const isLaptop = (category, title) => {
  const cat = String(category || '').toLowerCase();
  const titleStr = String(title || '').toLowerCase();
  if (LAPTOP_CATEGORIES.some(s => cat.includes(s))) return true;
  if (['macbook', 'thinkpad', 'xps'].some(s => titleStr.includes(s))) return true;
  return false;
};

const getBrandDepreciation = (category, brand) => {
  const cat = String(category || '').toLowerCase();
  const brandKey = String(brand || '').toLowerCase().trim();

  if (['smartphone', 'mobile phone', 'mobile', 'cell phone'].some(s => cat.includes(s))) {
    return BRAND_DEPRECIATION[brandKey] ?? BRAND_DEPRECIATION.default_smartphone;
  }
  if (LAPTOP_CATEGORIES.some(s => cat.includes(s))) {
    return BRAND_DEPRECIATION[brandKey] ?? BRAND_DEPRECIATION.default_laptop;
  }
  return BRAND_DEPRECIATION[brandKey] ?? BRAND_DEPRECIATION.default;
};

const getConditionMultiplier = (category, condition) => {
  const cond = String(condition || 'good').toLowerCase();
  if (['smartphone', 'mobile phone', 'mobile', 'cell phone'].some(s => String(category || '').toLowerCase().includes(s))) {
    return SMARTPHONE_CONDITION_FACTOR[cond] ?? CONDITION_FACTOR[cond] ?? 0.70;
  }
  return CONDITION_FACTOR[cond] ?? 0.75;
};

const getStorageMultiplierSmartphone = (combined) => {
  for (const size of ['1tb', '512gb', '256gb', '128gb', '64gb', '32gb']) {
    if (combined.includes(size)) {
      return STORAGE_MULTIPLIERS_SMARTPHONE[size] ?? 1.0;
    }
  }
  return 1.0;
};

const getRamMultiplierSmartphone = (combined) => {
  const ramMatch = combined.match(/(\d+)\s*gb\s*ram/i);
  if (ramMatch) {
    const ram = ramMatch[1].toLowerCase() + 'gb';
    return RAM_MULTIPLIERS_SMARTPHONE[ram] ?? 1.0;
  }
  return 1.0;
};

const getStorageMultiplierLaptop = (combined) => {
  for (const size of ['2tb', '1tb', '512gb', '256gb', '128gb']) {
    if (combined.includes(size)) {
      return STORAGE_MULTIPLIERS_LAPTOP[size] ?? 1.0;
    }
  }
  return 1.0;
};

const getRamMultiplierLaptop = (combined) => {
  const ramMatch = combined.match(/(\d+)\s*gb\s*ram/i);
  if (ramMatch) {
    const ram = ramMatch[1].toLowerCase() + 'gb';
    return RAM_MULTIPLIERS_LAPTOP[ram] ?? 1.0;
  }
  return 1.0;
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
    const categoryNameStr = String(categoryName || '').toLowerCase();
    const brandKey = String(brand || '').toLowerCase().trim();
    const isPhone = SMARTPHONE_CATEGORIES.some((s) => categoryNameStr.includes(s));
    const isLap = LAPTOP_CATEGORIES.some((s) => categoryNameStr.includes(s));

    if (isPhone) {
      depRate = BRAND_DEPRECIATION[brandKey] ?? BRAND_DEPRECIATION.default_smartphone;
    } else if (isLap) {
      depRate = BRAND_DEPRECIATION[brandKey] ?? BRAND_DEPRECIATION.default_laptop;
    } else {
      depRate = depreciationForCategory(categoryName);
    }

    let depreciated = original * Math.pow(1 - depRate, years);
    depreciated = Math.max(original * 0.15, depreciated);
    depreciated *= bm;

    cm = getConditionMultiplier(categoryName, condition);
    depreciated *= cm;

    const specTextRaw = [
      model || '',
      ...specsArr.map((s) => `${s.key || ''} ${s.value || ''}`),
    ]
      .join(' ')
      .toLowerCase();

    if (isPhone) {
      for (const size of ['1tb', '512gb', '256gb', '128gb', '64gb', '32gb']) {
        if (specTextRaw.includes(size)) {
          depreciated *= STORAGE_MULTIPLIERS_SMARTPHONE[size] ?? 1.0;
          break;
        }
      }
      const ramMatch = specTextRaw.match(/(\d+)\s*gb\s*ram/i);
      if (ramMatch) {
        const ram = `${ramMatch[1].toLowerCase()}gb`;
        depreciated *= RAM_MULTIPLIERS_SMARTPHONE[ram] ?? 1.0;
      }
    } else if (isLap) {
      for (const size of ['2tb', '1tb', '512gb', '256gb', '128gb']) {
        if (specTextRaw.includes(size)) {
          depreciated *= STORAGE_MULTIPLIERS_LAPTOP[size] ?? 1.0;
          break;
        }
      }
      const ramMatch = specTextRaw.match(/(\d+)\s*gb\s*ram/i);
      if (ramMatch) {
        const ram = `${ramMatch[1].toLowerCase()}gb`;
        depreciated *= RAM_MULTIPLIERS_LAPTOP[ram] ?? 1.0;
      }
    }

    depreciatedPrice = depreciated;

    factors.push(
      `Started from original price (${original.toFixed(0)}) and applied ${(depRate * 100).toFixed(0)}% annual depreciation over ${years} year(s)`
    );
    factors.push(`Brand factor: ${bm.toFixed(2)}x for ${brand || 'unknown'}`);
    factors.push(`Condition factor: ${cm.toFixed(2)}x for "${condition}" condition`);
    if (isPhone) {
      factors.push(`Smartphone calibration: brand depreciation ${(depRate * 100).toFixed(0)}%/yr`);
    } else if (isLap) {
      factors.push(`Laptop calibration: brand depreciation ${(depRate * 100).toFixed(0)}%/yr`);
    }

    recommendedPrice = depreciated;
    confidence += 0.2;
  } else if (basePrices.length > 0) {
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

  const cleanConditionScore = validScore(cvConditionScore);
  if (cleanConditionScore !== null) {
    cvFactor = (cleanConditionScore / 100) * 0.4 + 0.6;
    recommendedPrice *= cvFactor;
    factors.push(`CV condition score ${cleanConditionScore}/100 adjusted price by factor ${cvFactor.toFixed(2)}x`);
    confidence += 0.1;
  }

  if (cleanDamageScore !== null && cleanDamageScore > 0) {
    damageFactor = Math.max(0.7, 1 - cleanDamageScore / 250);
    recommendedPrice *= damageFactor;
    factors.push(`Damage score ${cleanDamageScore}/100 reduced price by factor ${damageFactor.toFixed(2)}x`);
    confidence += 0.05;
  }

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

  if (sameConditionRawPrices.length >= 3 && sameConditionPrices.length > 0) {
    const medianComparable = sameConditionPrices[Math.floor(sameConditionPrices.length / 2)];
    sameConditionMedian = medianComparable;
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
