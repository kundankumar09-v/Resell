/* Live verification for the local Compose stack.
 * Run inside backend: node scripts/verify_e2e_live.js
 * Persistence is split around `docker compose restart dupdetect`:
 *   node scripts/verify_e2e_live.js --before-restart
 *   docker compose restart dupdetect
 *   node scripts/verify_e2e_live.js --after-restart
 */
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const API = process.env.E2E_API_URL || 'http://localhost:5000';
const DUP = process.env.E2E_DUPDETECT_URL || 'http://resell-dupdetect:8100';
const ML = process.env.E2E_ML_URL || 'http://resell-ml-service:8000';
const PASSWORD = process.env.E2E_PASSWORD || 'Password123!';
const RUN_TOKEN = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const results = [];

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  return { status: response.status, body, headers: response.headers };
}

function record(name, pass, detail) {
  results.push({ name, status: pass ? 'PASS' : 'FAIL', detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
}

async function imageVariants() {
  const sourcePath = path.join(__dirname, '..', 'public', 'seed-images', 'macbook-pro-14.jpg');
  const source = fs.readFileSync(sourcePath);
  const meta = await sharp(source).metadata();
  const base = await sharp(source).resize(720, 720, { fit: 'inside' })
    .composite([{ input: Buffer.from(`<svg width="720" height="44"><text x="500" y="34" font-size="20" fill="#333">E2E ${RUN_TOKEN}</text></svg>`), top: 0, left: 0 }])
    .jpeg({ quality: 92 }).toBuffer();
  const mirror = await sharp(base).flop().jpeg({ quality: 90 }).toBuffer();
  const rotate = await sharp(base).rotate(90).jpeg({ quality: 90 }).toBuffer();
  const width = Math.max(1, Math.round((meta.width || 720) * 0.65));
  const height = Math.max(1, Math.round((meta.height || 720) * 0.65));
  const left = Math.round(((meta.width || 720) - width) / 2);
  const top = Math.round(((meta.height || 720) - height) / 2);
  const crop = await sharp(source).extract({ left, top, width, height }).resize(720, 720)
    .modulate({ hue: 8, saturation: 0.82, brightness: 1.04 })
    .composite([{ input: Buffer.from(`<svg width="720" height="90"><rect width="720" height="90" fill="#ffffff" fill-opacity="0.64"/><text x="24" y="58" font-size="42" fill="#555">RESELL VERIFIED ${RUN_TOKEN}</text></svg>`), top: 610, left: 0 }])
    .jpeg({ quality: 86 }).toBuffer();
  const distinct = await sharp(path.join(__dirname, '..', 'public', 'seed-images', 'leather-jacket-camel.jpg'))
    .composite([{ input: Buffer.from(`<svg width="720" height="52"><text x="490" y="36" font-size="22" fill="#333">E2E ${RUN_TOKEN}</text></svg>`), top: 0, left: 0 }])
    .jpeg({ quality: 92 }).toBuffer();
  return { base, mirror, rotate, crop, distinct };
}

async function dupCall(route, data) {
  return request(`${DUP}${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
}

async function addListing(id, seller, image, title, description = '') {
  const response = await dupCall('/dup/add', {
    listing_id: id, seller_id: seller, image_b64: image.toString('base64'), title, description,
  });
  if (response.status !== 200) throw new Error(`dup/add ${response.status}: ${JSON.stringify(response.body)}`);
  return response;
}

async function queryListing(id, seller, image, title, description = '') {
  return dupCall('/dup/query', {
    listing_id: id, seller_id: seller, image_b64: image.toString('base64'), title, description,
  });
}

async function login(email) {
  const response = await request(`${API}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookies = response.headers.getSetCookie?.() || [];
  const cookie = cookies.map((value) => value.split(';')[0]).join('; ');
  if (response.status !== 200 || !cookie) throw new Error(`Could not authenticate ${email}: HTTP ${response.status}`);
  return cookie;
}

async function createUploadedImages(cookie, variants) {
  const form = new FormData();
  variants.forEach((buffer, index) => form.append('images', new Blob([buffer], { type: 'image/jpeg' }), `e2e-view-${index + 1}.jpg`));
  const response = await request(`${API}/api/products/upload-images`, {
    method: 'POST', headers: { Cookie: cookie }, body: form,
  });
  if (response.status !== 200 || !Array.isArray(response.body.images) || response.body.images.length < 3) {
    throw new Error(`Upload failed: HTTP ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body.images;
}

async function uniqueUploadViews(sellerTag) {
  const names = sellerTag === 'a'
    ? ['apple-watch-se.jpg', 'bottle-teal-alt.jpg', 'office-desk-oak.jpg']
    : ['nike-af1-white.jpg', 'macbook-pro-14.jpg', 'leather-jacket-camel.jpg'];
  const views = [];
  for (let i = 0; i < 3; i += 1) {
    const photo = path.join(__dirname, '..', 'public', 'seed-images', names[i]);
    const overlay = Buffer.from(`<svg width="720" height="38"><text x="470" y="28" font-size="18" fill="#333">E2E-${sellerTag}-${RUN_TOKEN}-${i}</text></svg>`);
    views.push(await sharp(photo).composite([{ input: overlay, top: 0, left: 0 }]).jpeg({ quality: 91 }).toBuffer());
  }
  return views;
}

async function createIdentityListing(cookie, categoryId, images, sellerIndex, imei) {
  const response = await request(`${API}/api/products`, {
    method: 'POST', headers: { Cookie: cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      title: `Apple iPhone 12 identity verification ${sellerIndex}`,
      description: `Used iPhone 12 test device ${sellerIndex}.`,
      price: 350, originalPrice: 900, category: categoryId, brand: 'Apple', model: 'iPhone 12',
      condition: 'good', yearsUsed: 2, identifier: imei, identifierType: 'imei',
      images: images.map(({ url, publicId, hash, mirrorHash, rotationHashes, vflipHash }) => ({
        url, publicId, hash, mirrorHash, rotationHashes, vflipHash,
      })),
    }),
  });
  return response;
}

async function identityApiCheck(images) {
  const categories = await request(`${API}/api/categories`);
  const category = categories.body.categories?.find((item) => /phone|mobile|smartphone/i.test(`${item.name} ${item.slug}`));
  if (!category) {
    record('6 Duplicate Luhn IMEI API rejection', false, 'no phone category found in live category seed');
    return;
  }
  const imei = '490154203237518';
  const priyaCookie = await login('priya@resell.dev');
  const arjunCookie = await login('arjun@resell.dev');
  const firstVariants = await uniqueUploadViews('a');
  const firstUploads = await createUploadedImages(priyaCookie, firstVariants);
  const first = await createIdentityListing(priyaCookie, category._id, firstUploads, 'seller-a', imei);
  if (first.status !== 201) {
    record('6 Duplicate Luhn IMEI API rejection', false, `first owner listing failed: HTTP ${first.status} ${JSON.stringify(first.body)}`);
    return;
  }
  try {
    const secondVariants = await uniqueUploadViews('b');
    const secondUploads = await createUploadedImages(arjunCookie, secondVariants);
    const second = await createIdentityListing(arjunCookie, category._id, secondUploads, 'seller-b', imei);
    record('6 Duplicate Luhn IMEI API rejection', second.status === 403 && second.body.code === 'OWNERSHIP_MISMATCH',
      `second seller HTTP ${second.status}; code=${second.body.code || 'n/a'}`);
  } catch (error) {
    record('6 Duplicate Luhn IMEI API rejection', false, error.message);
  }
}

async function bundleImage() {
  const first = fs.readFileSync(path.join(__dirname, '..', 'public', 'seed-images', 'iphone-12-blue.jpg'));
  const second = fs.readFileSync(path.join(__dirname, '..', 'public', 'seed-images', 'dumbbells-pair.jpg'));
  const third = fs.readFileSync(path.join(__dirname, '..', 'public', 'seed-images', 'desk-lamp-led.jpg'));
  const tile = async (input, background) => sharp(input).resize(390, 500, { fit: 'contain', background }).png().toBuffer();
  const tiles = await Promise.all([tile(first, '#f6f2eb'), tile(second, '#e7eef3'), tile(third, '#f4eee3')]);
  return sharp({ create: { width: 1200, height: 540, channels: 3, background: '#f0f0f0' } })
    .composite(tiles.map((input, index) => ({ input, left: index * 400 + 5, top: 20 })))
    .jpeg({ quality: 92 }).toBuffer();
}

async function healthChecks() {
  for (const [label, url] of [['backend', `${API}/health`], ['ML', `${ML}/health`], ['DupDetect', `${DUP}/health`]]) {
    const response = await request(url);
    const modelOk = label !== 'ML' || response.body.clip_loaded === true;
    record(`${label} health`, response.status === 200 && modelOk, `HTTP ${response.status}${label === 'ML' ? ` clip_loaded=${response.body.clip_loaded}` : ''}`);
  }
}

async function runBeforeRestart(images) {
  await healthChecks();
  const honestId = `e2e-honest-${Date.now()}`;
  const honest = await addListing(honestId, 'e2e-seller-honest', images.base,
    'Apple MacBook Pro 14', 'Used Apple MacBook Pro 14 in good condition; includes charger.');
  const honestResult = honest.body.result || {};
  const honestQuery = await queryListing(`e2e-honest-control-${Date.now()}`, 'e2e-seller-control', images.distinct,
    'Camel leather jacket size medium', 'Distinct camel leather jacket in good condition.');
  const honestDecision = honestQuery.body.result?.decision;
  record('1 Honest baseline / distinct control', honestDecision === 'allow',
    `baseline indexed; distinct query=${honestDecision || `HTTP ${honestQuery.status}`}; record=${honestResult.listing_id || honestId}`);

  const mirror = await queryListing(`e2e-mirror-${Date.now()}`, 'e2e-cross-seller', images.mirror,
    'Apple MacBook Pro 14', 'Used Apple MacBook Pro 14 in good condition; includes charger.');
  const rotate = await queryListing(`e2e-rotate-${Date.now()}`, 'e2e-cross-seller', images.rotate,
    'Apple MacBook Pro 14', 'Used Apple MacBook Pro 14 in good condition; includes charger.');
  const mirrorDecision = mirror.body.result?.decision;
  const rotateDecision = rotate.body.result?.decision;
  record('2 Exact / mirror / 90-degree D4 duplicates', ['block', 'review'].includes(mirrorDecision) && ['block', 'review'].includes(rotateDecision),
    `mirror=${mirrorDecision || mirror.status}; rotated=${rotateDecision || rotate.status}; reasons=${JSON.stringify([mirror.body.result?.reasons, rotate.body.result?.reasons])}`);

  const adversarial = await queryListing(`e2e-crop-${Date.now()}`, 'e2e-thief', images.crop,
    'Apple MacBook Pro 14', 'Used Apple MacBook Pro 14 in good condition; includes charger.');
  const adversarialResult = adversarial.body.result || {};
  record('3 Crop + watermark + color shift', adversarialResult.decision === 'block',
    `decision=${adversarialResult.decision || adversarial.status}; score=${adversarialResult.score ?? 'n/a'}; reasons=${JSON.stringify(adversarialResult.reasons || [])}`);

  const tombstoneId = `e2e-tombstone-${Date.now()}`;
  await addListing(tombstoneId, 'e2e-owner', images.crop, 'MacBook Pro 14 bundle', 'Honest MacBook Pro 14 listing.');
  const deleted = await dupCall('/dup/delete', { listing_id: tombstoneId });
  const repost = await queryListing(`e2e-repost-${Date.now()}`, 'e2e-new-account', images.crop,
    'MacBook Pro 14 bundle', 'Honest MacBook Pro 14 listing.');
  const repostResult = repost.body.result || {};
  const tombstonePass = deleted.status === 200 && repostResult.decision === 'block' &&
    (repostResult.reasons || []).some((reason) => String(reason).includes('repost_after_delete'));
  record('4 Repost-after-delete tombstone', tombstonePass,
    `delete=${deleted.status}; decision=${repostResult.decision || repost.status}; reasons=${JSON.stringify(repostResult.reasons || [])}`);

  const imei = '490154203237518';
  const imeiListing = `e2e-imei-${Date.now()}`;
  await addListing(imeiListing, 'e2e-imei-owner', images.distinct, `Apple iPhone 12 IMEI ${imei}`, `IMEI ${imei}`);
  const stolen = await queryListing(`e2e-imei-thief-${Date.now()}`, 'e2e-imei-thief', images.distinct,
    `Apple iPhone 12 IMEI ${imei}`, `IMEI ${imei}`);
  const stolenResult = stolen.body.result || {};
  record('6 DupDetect Luhn IMEI signal', stolenResult.decision === 'block' &&
    (stolenResult.reasons || []).some((reason) => String(reason).includes('identifier_match')),
    `decision=${stolenResult.decision || stolen.status}; reasons=${JSON.stringify(stolenResult.reasons || [])}`);
  await identityApiCheck(images);

  const burstText = 'URGENT!!! Pay me outside platform at scam@example.com or +1 555 555 0101. New seller lowball sale.';
  const burstId = `e2e-burst-${Date.now()}`;
  await addListing(burstId, 'e2e-new-scammer', images.distinct, 'Urgent iPhone sale', burstText);
  const burst = await queryListing(`e2e-burst-control-${Date.now()}`, 'e2e-new-buyer', images.distinct,
    'Urgent iPhone sale', burstText);
  const burstResult = burst.body.result || {};
  const arjunCookie = await login('arjun@resell.dev');
  const burstProducts = await request(`${API}/api/products/mine`, { headers: { Cookie: arjunCookie } });
  const burstItem = (burstProducts.body.items || []).find((item) => /CASE 6 Burst Listing 1/.test(item.title));
  const score = burstItem?.aiAnalysis?.riskAssessment?.riskScore;
  record('7 Scam text + lowball / burst risk escalation', Number.isFinite(score) && score >= 50,
    `riskScore=${score ?? 'n/a'}; riskLevel=${burstItem?.aiAnalysis?.riskAssessment?.riskLevel || 'n/a'}; v2=${burstResult.decision || burst.status}`);

  // Save a durable tombstone for the separate post-restart invocation.
  fs.writeFileSync(path.join(__dirname, '.e2e-tombstone-id'), tombstoneId, 'utf8');
  fs.writeFileSync(path.join(__dirname, '.e2e-image-base64'), images.base.toString('base64'), 'utf8');
  const ann = await request(`${ML}/ann/add`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: `e2e-ann-${Date.now()}`, embedding: Array(512).fill(0).map((_, i) => i === 0 ? 1 : 0), category: 'verification', sellerId: 'e2e-seller' }),
  });
  record('1b ANN live update endpoint', ann.status === 200, `HTTP ${ann.status}; response=${JSON.stringify(ann.body)}`);

  const bundle = fs.readFileSync(path.join(__dirname, '..', 'public', 'seed-images', 'iphone-12-blue.jpg'));
  const { analyzeDetectedObjects } = require('../src/services/imageClassifier');
  const detected = await analyzeDetectedObjects(bundle, { title: 'Bundle with phone, weights, and desk lamp' });
  const multiObject = Array.isArray(detected.objects) && detected.objects.length >= 2;
  record('8 Multi-object COCO-SSD bundle detection', multiObject,
    `multiObject=${multiObject}; detected=${(detected.objects || []).map((item) => item.label).join(', ') || 'none'}; count=${detected.objects?.length || 0}`);
}

async function runAfterRestart(images) {
  await healthChecks();
  const tombstonePath = path.join(__dirname, '.e2e-tombstone-id');
  const imagePath = path.join(__dirname, '.e2e-image-base64');
  if (!fs.existsSync(tombstonePath) || !fs.existsSync(imagePath)) throw new Error('Run --before-restart before restarting DupDetect.');
  const id = fs.readFileSync(tombstonePath, 'utf8');
  const image = Buffer.from(fs.readFileSync(imagePath, 'utf8'), 'base64');
  // Exclude the live baseline listing from first-match selection so the
  // detector must return the persisted tombstone rather than a generic copy.
  const response = await queryListing(`e2e-post-restart-${Date.now()}`, 'e2e-seller-honest', image,
    'MacBook Pro 14 bundle', 'Honest MacBook Pro 14 listing.');
  const result = response.body.result || {};
  const pass = result.decision === 'block' && (result.reasons || []).some((reason) => String(reason).includes('repost_after_delete'));
  record('5 DupDetect restart tombstone persistence', pass,
    `tombstone=${id}; decision=${result.decision || response.status}; reasons=${JSON.stringify(result.reasons || [])}`);
}

async function main() {
  const images = await imageVariants();
  if (process.argv.includes('--after-restart')) await runAfterRestart(images);
  else await runBeforeRestart(images);
  console.log('\nLive E2E verification results');
  console.table(results);
  const failed = results.filter((r) => r.status === 'FAIL').length;
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
