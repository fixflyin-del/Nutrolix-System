const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const zlib = require('zlib');
const nutrolixCore = require('./lib/nutrolix-core');
const customerSync = require('./lib/nutrolix-customer-sync');
const nutrolixPurge = require('./lib/nutrolix-purge');
const nutrolixSeo = require('./lib/nutrolix-seo');
const fast2smsWhatsapp = require('./lib/fast2sms-whatsapp');
const zipyPostAdapter = require('./lib/zipypost-adapter');
const liveShipmentSync = require('./lib/live-shipment-sync');
const trackingSlugUtil = require('./lib/tracking-slug');
const businessOpportunities = require('./lib/business-opportunities');
const payuReconcile = require('./lib/payu-reconcile');

const PORT = 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const PAYU_CONFIRM_INFLIGHT = new Map();

function sanitizePayuSnapshotItems(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 50).map((item) => {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    // Strip large inline base64 data URIs so Firestore 1MB doc limit can never reject an order or pending snapshot
    for (const key of ['image', 'img', 'thumbnail', 'photo']) {
      if (typeof copy[key] === 'string' && copy[key].startsWith('data:') && copy[key].length > 1024) {
        copy[key] = '';
      }
    }
    if (Array.isArray(copy.images)) {
      copy.images = copy.images
        .filter((u) => typeof u === 'string' && !(u.startsWith('data:') && u.length > 1024))
        .slice(0, 5);
    }
    return copy;
  });
}

// Server-side customer OTP verification guard for checkout (prevents unverified bypass while preserving existing verified returning customers)
async function verifyCustomerCheckoutAuth(req, payload, cleanPhone) {
  const safePhone = payuReconcile.clean10IndianPhone(cleanPhone);
  if (!safePhone) {
    return { verified: false, reason: 'INVALID_PHONE' };
  }
  // 0. Allow authenticated Admin actions
  const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
  if (headerAdminToken && nutrolixCore.verifyAdminSessionToken(headerAdminToken)) {
    return { verified: true, method: 'admin_session', phone: safePhone };
  }
  // 1. Check server-issued HMAC WhatsApp OTP session token
  const headerCustomerToken = req.headers['x-nutrolix-customer-token'] || '';
  const bodyCustomerToken = (payload && typeof payload === 'object') ? (payload.customerSessionToken || '') : '';
  const tokenCheck = payuReconcile.verifyCustomerOtpSessionToken(headerCustomerToken || bodyCustomerToken, safePhone);
  if (tokenCheck && tokenCheck.phone === safePhone) {
    return { verified: true, method: 'otp_session_token', phone: safePhone, uid: tokenCheck.uid };
  }
  // 2. Check Firebase ID token (if signed in via Firebase Custom Token / Phone Auth)
  const authHeader = req.headers['authorization'] || '';
  if (authHeader) {
    try {
      const decoded = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
      if (decoded && decoded.uid) {
        const fbPhone = payuReconcile.clean10IndianPhone(
          decoded.phoneNumber || (String(decoded.uid).startsWith('phone_') ? String(decoded.uid).slice(6) : '')
        );
        if (fbPhone && fbPhone === safePhone) {
          return { verified: true, method: 'firebase_id_token', phone: safePhone, uid: decoded.uid };
        }
      }
    } catch (_) {}
  }
  // 3. Backward compatibility for genuine returning customers who completed WhatsApp OTP earlier (verified in Firestore)
  try {
    const canonicalUid = nutrolixCore.canonicalCustomerUid(safePhone);
    if (canonicalUid) {
      const userDoc = await nutrolixCore.firestoreGetFirstAvailable(`users/${canonicalUid}`);
      if (userDoc && (userDoc.phoneVerified === true || userDoc.verified === true || Boolean(userDoc.otpVerifiedAt))) {
        return { verified: true, method: 'firestore_verified_profile', phone: safePhone, uid: canonicalUid };
      }
    }
  } catch (_) {}

  return { verified: false, reason: 'OTP_VERIFICATION_REQUIRED' };
}

// Persist order -> unique trackingSlug mapping in Firestore (1-doc O(1) lookup, zero scans)
async function persistOrderTrackingSlugMapping(order) {
  if (!order || typeof order !== 'object') return '';
  const orderId = String(order.orderId || order.id || '').trim();
  if (!orderId) return '';
  const slug = trackingSlugUtil.ensureOrderTrackingSlug(order);
  if (!slug) return '';
  order.trackingSlug = slug;
  try {
    await nutrolixCore.firestorePatchBothDbs(`trackingSlugs/${slug}`, {
      trackingSlug: slug,
      orderId,
      updatedAt: new Date().toISOString()
    });
  } catch (_) {}
  return slug;
}

// Business Opportunities CMS & Enquiries (1-doc cached catalogStore storage to protect Firestore quota)
let BIZ_OPP_CONFIG_CACHE = { ts: 0, val: null };
let BIZ_ENQUIRIES_CACHE = { ts: 0, val: null };

async function getLiveBusinessOpportunitiesConfig(forceFresh = false) {
  const defaults = businessOpportunities.buildDefaultBusinessOpportunitiesConfig();
  const cfgFile = path.join(PUBLIC_DIR, 'data', 'business_opportunities.json');
  if (!forceFresh && BIZ_OPP_CONFIG_CACHE.val && (Date.now() - BIZ_OPP_CONFIG_CACHE.ts) < 60000) {
    return BIZ_OPP_CONFIG_CACHE.val;
  }
  try {
    const raw = await readCatalogDocOrFallback('business_opportunities', cfgFile, defaults, { forceFresh });
    const parsed = (raw && raw.dataJson && typeof raw.dataJson === 'string')
      ? (() => { try { return JSON.parse(raw.dataJson); } catch (_) { return raw; } })()
      : raw;
    const normalized = businessOpportunities.normalizeBusinessOpportunitiesConfig(parsed || {}, defaults);
    BIZ_OPP_CONFIG_CACHE = { ts: Date.now(), val: normalized };
    return normalized;
  } catch (_) {
    return defaults;
  }
}

async function saveBusinessOpportunitiesConfig(incomingPayload) {
  const cfgFile = path.join(PUBLIC_DIR, 'data', 'business_opportunities.json');
  const current = await getLiveBusinessOpportunitiesConfig(false);
  const next = businessOpportunities.normalizeBusinessOpportunitiesConfig(incomingPayload || {}, current);
  next.updatedAt = new Date().toISOString();
  safeWriteJson(cfgFile, next);
  BIZ_OPP_CONFIG_CACHE = { ts: Date.now(), val: next };
  const cloudDoc = {
    dataJson: JSON.stringify(next),
    updatedAt: next.updatedAt
  };
  await nutrolixCore.firestorePatchBothDbs('catalogStore/business_opportunities', cloudDoc).catch(() => null);
  return next;
}

async function getLiveBusinessEnquiries(forceFresh = false) {
  const enqFile = path.join(PUBLIC_DIR, 'data', 'business_enquiries.json');
  if (!forceFresh && Array.isArray(BIZ_ENQUIRIES_CACHE.val) && (Date.now() - BIZ_ENQUIRIES_CACHE.ts) < 20000) {
    return BIZ_ENQUIRIES_CACHE.val;
  }
  try {
    const raw = await readCatalogDocOrFallback('business_enquiries', enqFile, [], { forceFresh });
    let list = [];
    if (Array.isArray(raw)) {
      list = raw;
    } else if (raw && typeof raw.dataJson === 'string') {
      try {
        const parsed = JSON.parse(raw.dataJson);
        if (Array.isArray(parsed)) list = parsed;
      } catch (_) {}
    } else if (raw && Array.isArray(raw.items)) {
      list = raw.items;
    } else if (raw && Array.isArray(raw.enquiries)) {
      list = raw.enquiries;
    }
    list.sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
    BIZ_ENQUIRIES_CACHE = { ts: Date.now(), val: list };
    return list;
  } catch (_) {
    return [];
  }
}

async function saveBusinessEnquiries(list) {
  const enqFile = path.join(PUBLIC_DIR, 'data', 'business_enquiries.json');
  const trimmed = (Array.isArray(list) ? list : []).slice(0, 500);
  safeWriteJson(enqFile, trimmed);
  BIZ_ENQUIRIES_CACHE = { ts: Date.now(), val: trimmed };
  await nutrolixCore.firestorePatchBothDbs('catalogStore/business_enquiries', {
    dataJson: JSON.stringify(trimmed),
    count: trimmed.length,
    updatedAt: new Date().toISOString()
  }).catch(() => null);
  return trimmed;
}

function getLiveShipmentSyncDeps() {
  return {
    ordersFile: path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json'),
    safeReadJson,
    safeWriteJson,
    getCachedOrders: () => {
      const merged = [];
      if (Array.isArray(LIVE_ORDERS_FEED_CACHE.val)) merged.push(...LIVE_ORDERS_FEED_CACHE.val);
      if (Array.isArray(ORDERS_MEM_CACHE.val)) merged.push(...ORDERS_MEM_CACHE.val);
      return merged;
    },
    invalidateOrdersCaches,
    invalidateUserNotifCache,
    publishLatestOrdersFeed,
    dispatchPushToCustomer,
    triggerAutoWhatsappForOrder
  };
}

function countConfiguredWaTemplates(settings) {
  if (!settings || typeof settings !== 'object' || !settings.templates || typeof settings.templates !== 'object') return 0;
  return Object.values(settings.templates).filter(
    (t) => t && Boolean(String(t.messageId || '').trim())
  ).length;
}

function parseWaSettingsCandidate(doc) {
  if (!doc || typeof doc !== 'object') return null;
  if (doc.dataJson && typeof doc.dataJson === 'string') {
    try {
      const parsed = JSON.parse(doc.dataJson);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_) {}
  }
  if (doc.templates && typeof doc.templates === 'object') return doc;
  return null;
}

function pickBestWaSettingsCandidate(candidates = []) {
  let best = null;
  let bestScore = -1;
  let bestTs = -1;
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    const activeCount = Object.values(cand.templates || {}).filter(
      (t) => t && t.enabled && String(t.messageId || '').trim()
    ).length;
    const configuredCount = countConfiguredWaTemplates(cand);
    const ts = Number(cand.updatedAtMillis || (cand.updatedAt ? Date.parse(cand.updatedAt) : 0)) || 0;
    // Prefer candidates that actually have configured templates; break ties by newest timestamp
    const score = (configuredCount > 0 ? 1000 : 0) + (activeCount * 10) + configuredCount;
    if (score > bestScore || (score === bestScore && ts > bestTs)) {
      best = cand;
      bestScore = score;
      bestTs = ts;
    }
  }
  return best;
}

const WA_CLOUD_LOGS_CACHE = { list: [], ts: 0 };

async function loadMergedRecentWhatsappLogs(forceFresh = false) {
  const now = Date.now();
  if (!forceFresh && WA_CLOUD_LOGS_CACHE.ts > 0 && (now - WA_CLOUD_LOGS_CACHE.ts) < 15000) {
    return fast2smsWhatsapp.mergeExternalWhatsappLogs(WA_CLOUD_LOGS_CACHE.list);
  }
  try {
    const doc = await nutrolixCore.firestoreGetFirstAvailable('catalogStore/whatsapp_recent_logs');
    if (doc && doc.dataJson) {
      const parsed = JSON.parse(doc.dataJson);
      if (Array.isArray(parsed)) {
        WA_CLOUD_LOGS_CACHE.list = parsed.slice(0, 25);
        WA_CLOUD_LOGS_CACHE.ts = Date.now();
      }
    }
  } catch (_) {}
  return fast2smsWhatsapp.mergeExternalWhatsappLogs(WA_CLOUD_LOGS_CACHE.list);
}

async function persistWhatsappLogToCloud(logEntry) {
  if (!logEntry || typeof logEntry !== 'object') return;
  try {
    const existing = await loadMergedRecentWhatsappLogs(WA_CLOUD_LOGS_CACHE.ts === 0);
    const merged = fast2smsWhatsapp.mergeExternalWhatsappLogs([logEntry, ...existing]).slice(0, 25);
    WA_CLOUD_LOGS_CACHE.list = merged;
    WA_CLOUD_LOGS_CACHE.ts = Date.now();
    await Promise.race([
      nutrolixCore.firestorePatchBothDbs('catalogStore/whatsapp_recent_logs', {
        key: 'whatsapp_recent_logs',
        dataJson: JSON.stringify(merged),
        updatedAt: new Date().toISOString(),
        updatedAtMillis: Date.now()
      }),
      new Promise((resolve) => setTimeout(resolve, 1200))
    ]);
  } catch (_) {}
}

async function getLiveWhatsappAutomationSettings(forceFresh = false) {
  const waFile = path.join(PUBLIC_DIR, 'data', 'whatsapp_automation.json');
  const defaults = fast2smsWhatsapp.buildDefaultWhatsappAutomationSettings();
  try {
    const meta = await readCatalogDocWithMeta('whatsapp_automation', waFile, null, { forceFresh });
    let raw = meta && meta.data && typeof meta.data === 'object' ? meta.data : null;
    const needsDeepCloudCheck =
      !raw ||
      countConfiguredWaTemplates(raw) === 0 ||
      (meta && meta.source === 'static_fallback' && !raw.updatedAt) ||
      (forceFresh && (!raw.enabled || countConfiguredWaTemplates(raw) === 0));

    if (needsDeepCloudCheck) {
      // Check BOTH Firestore DBs and secondary settings/whatsapp_automation so a stale empty doc can NEVER shadow real saved templates!
      const candidates = raw ? [raw] : [];
      try {
        const docs = await Promise.all([
          ...nutrolixCore.BOTH_DB_IDS.map((dbId) =>
            nutrolixCore.firestoreGetDocument('catalogStore/whatsapp_automation', dbId).catch(() => null)
          ),
          ...nutrolixCore.BOTH_DB_IDS.map((dbId) =>
            nutrolixCore.firestoreGetDocument('settings/whatsapp_automation', dbId).catch(() => null)
          )
        ]);
        for (const d of docs) {
          const parsed = parseWaSettingsCandidate(d);
          if (parsed) candidates.push(parsed);
        }
      } catch (_) {}
      const best = pickBestWaSettingsCandidate(candidates);
      if (best) {
        raw = best;
        CATALOG_MEM_CACHE.set('whatsapp_automation', { val: best, ts: Date.now() });
        CATALOG_LKG_CACHE.set('whatsapp_automation', best);
        writeLkgToDisk('whatsapp_automation', best);
        safeWriteJson(waFile, best);
      }
    }
    if (!raw || typeof raw !== 'object') return defaults;
    return fast2smsWhatsapp.normalizeWhatsappAutomationSettings(raw, defaults, { touchTimestamp: false });
  } catch (_) {
    return defaults;
  }
}

let LAST_WA_SETTINGS_RECHECK_MS = 0;

async function triggerAutoWhatsappForOrder(order, rawStatus, extra = {}) {
  try {
    // Guarantee every order has a unique, mapped trackingSlug before sending WhatsApp Track Order CTA
    if (order && typeof order === 'object' && (order.orderId || order.id)) {
      const hadSlug = Boolean(order.trackingSlug && trackingSlugUtil.verifySignedTrackingSlug(order.trackingSlug).valid);
      const ensuredSlug = trackingSlugUtil.ensureOrderTrackingSlug(order);
      if (ensuredSlug) {
        order.trackingSlug = ensuredSlug;
        const oid = String(order.orderId || order.id).trim();
        await Promise.all([
          nutrolixCore.firestorePatchBothDbs(`trackingSlugs/${ensuredSlug}`, {
            trackingSlug: ensuredSlug,
            orderId: oid,
            updatedAt: new Date().toISOString()
          }).catch(() => null),
          !hadSlug
            ? nutrolixCore.firestorePatchBothDbs(`orders/${oid}`, { trackingSlug: ensuredSlug }).catch(() => null)
            : Promise.resolve(null)
        ]);
      }
    }
    let settings = await getLiveWhatsappAutomationSettings(false);
    const mappedStage = fast2smsWhatsapp.mapOrderStatusToWhatsappStage(rawStatus || (order && order.status));
    const stageCfg = mappedStage && settings && settings.templates ? settings.templates[mappedStage] : null;
    const looksUnconfiguredOrDisabled = !settings || !settings.enabled || !stageCfg || !stageCfg.enabled || !stageCfg.messageId;
    // If this serverless container has stale/empty cached settings, force-read both DBs (max once per 5s to protect quota)
    if (looksUnconfiguredOrDisabled && (Date.now() - LAST_WA_SETTINGS_RECHECK_MS) > 5000) {
      LAST_WA_SETTINGS_RECHECK_MS = Date.now();
      settings = await getLiveWhatsappAutomationSettings(true);
    }
    const outcome = await fast2smsWhatsapp.dispatchAutoWhatsappOrderUpdate({
      settings,
      order,
      rawStatus,
      extra
    });
    if (outcome && outcome.logEntry && !outcome.deduplicated) {
      await persistWhatsappLogToCloud(outcome.logEntry);
    }
    return outcome;
  } catch (err) {
    return { sent: false, error: (err && err.message) || 'Auto WhatsApp dispatch error' };
  }
}

function escapeCodHtml(val) {
  return String(val == null ? '' : val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeCodPaymentUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 500) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return '';
    const host = String(u.hostname || '').toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return '';
    }
    return u.toString();
  } catch (_) {
    return '';
  }
}

function isOrderCodMethod(order = {}) {
  const pm = String(order.paymentMethod || '').toLowerCase();
  return /cod|cash/i.test(pm) && !/payu|online|upi|card|net.?bank/i.test(pm);
}

function isOrderPaidStatus(order = {}) {
  const ps = String(order.paymentStatus || '').toLowerCase().trim();
  return Boolean(order.codPaidOnline || order.codPaidCash) || /^(paid|success|successful|completed|captured)(\b|\s)/i.test(ps);
}

function isOrderCodUnpaid(order = {}) {
  return isOrderCodMethod(order) && !isOrderPaidStatus(order);
}

// Gemini Model Configuration per gemini-api skill (MANDATORY: gemini-3.5-flash or gemini-3.1-pro-preview)
const GEMINI_MODEL = 'gemini-3.5-flash';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.apk': 'application/vnd.android.package-archive',
  '.aab': 'application/octet-stream',
  '.zip': 'application/zip',
};

function isCompressibleContentType(contentType = '') {
  return /^(text\/|application\/(javascript|json|xml|rss\+xml)|image\/svg\+xml)/i.test(String(contentType));
}

function sendCompressedResponse(req, res, statusCode, headers, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'utf8');
  const outHeaders = { ...headers };
  if (req && req.method === 'HEAD') {
    outHeaders['Content-Length'] = String(buf.length);
    res.writeHead(statusCode, outHeaders);
    res.end();
    return;
  }
  const acceptEncoding = String((req.headers && req.headers['accept-encoding']) || '');
  const ct = outHeaders['Content-Type'] || outHeaders['content-type'] || '';

  if (buf.length >= 512 && /\bgzip\b/i.test(acceptEncoding) && isCompressibleContentType(ct)) {
    zlib.gzip(buf, (err, zipped) => {
      if (err) {
        res.writeHead(statusCode, outHeaders);
        res.end(buf);
        return;
      }
      outHeaders['Content-Encoding'] = 'gzip';
      outHeaders['Vary'] = outHeaders['Vary'] ? `${outHeaders['Vary']}, Accept-Encoding` : 'Accept-Encoding';
      res.writeHead(statusCode, outHeaders);
      res.end(zipped);
    });
    return;
  }

  res.writeHead(statusCode, outHeaders);
  res.end(buf);
}

async function getLiveSeoSettings() {
  const seoFile = path.join(PUBLIC_DIR, 'data', 'seo_settings.json');
  const raw = await readCatalogDocOrFallback('seo_settings', seoFile, nutrolixSeo.DEFAULT_SEO_SETTINGS);
  return nutrolixSeo.normalizeSeoSettings(raw || {}, nutrolixSeo.DEFAULT_SEO_SETTINGS);
}

async function getLiveProductsForSeo() {
  const prodFile = path.join(PUBLIC_DIR, 'data', 'nutrition_products.json');
  const list = await readCatalogDocOrFallback('nutrition_products', prodFile, []);
  return Array.isArray(list) ? list : [];
}

async function getLiveBlogsForSeo() {
  const blogsFile = path.join(PUBLIC_DIR, 'data', 'blogs.json');
  const list = await readCatalogDocOrFallback('blogs', blogsFile, []);
  return Array.isArray(list) ? list : [];
}

async function getLiveStoreSettingsForSeo() {
  const settingsFile = path.join(PUBLIC_DIR, 'data', 'store_settings.json');
  const raw = await readCatalogDocOrFallback('store_settings', settingsFile, {});
  return normalizeStoreSettingsPayload(raw || {});
}

// Web Push Configuration (RFC 8291 / RFC 8030 with VAPID Authentication)
let webpush = null;
try {
  webpush = require('web-push');
} catch (e) {
  console.warn('Notice: web-push initialization error:', e.message);
}

const VAPID_PUBLIC_KEY = String(
  process.env.VAPID_PUBLIC_KEY || 'BNKixC3ZCYx27sN2fDJcsDhc1NVZEBQJ_-NkX9Xa1CuHB0xz9tyvCk582_j0bPaCBzn8LUeswFAZigMzzlSj5gY'
).trim();
const VAPID_PRIVATE_KEY = String(
  process.env.VAPID_PRIVATE_KEY || 'zFrl89pn0HV8jrf5JyPvY4y28s4l6iyHk2vt67bdHG4'
).trim();

if (webpush) {
  try {
    webpush.setVapidDetails(
      'mailto:nutrolix.in@gmail.com',
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );
  } catch (err) {
    console.warn('VAPID setup warning:', err.message);
  }
}

// Global in-memory cache and safe JSON helpers for serverless / read-only filesystem environments (e.g. Vercel)
const inMemoryCache = {};
const mediaMemoryCache = new Map();

const NO_STORE_JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0'
};

function parseNonNegativeAmount(val, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

function isMaharashtraLocation({ state = '', pincode = '', deliveryAddress = null } = {}) {
  const addr = (deliveryAddress && typeof deliveryAddress === 'object') ? deliveryAddress : {};
  const rawState = String(state || addr.state || '').trim();
  if (rawState) {
    return /\bmaharashtra\b|\bmh\b/i.test(rawState);
  }
  const rawPin = String(pincode || addr.pincode || addr.pin || '').replace(/\D/g, '').slice(0, 6);
  if (rawPin.length === 6) {
    // Official India Post Maharashtra PIN circles: 400xxx-402xxx and 404xxx-445xxx (403xxx is Goa)
    return /^(40[0-24-9]|41\d|42\d|43\d|44[0-5])\d{3}$/.test(rawPin);
  }
  const rawCity = String(addr.city || '').trim();
  if (rawCity) {
    return /\b(mumbai|navi mumbai|pune|thane|panvel|nagpur|nashik|aurangabad|sambhajinagar|solapur|kolhapur|satara|sangli|amravati|jalgaon|akola|latur|ahmednagar|taloja|kharghar|vashi|nerul|kamothe|kalamboli|kalyan|dombivli|vasai|virar|pimpri|chinchwad|ulwe|belapur|airoli|ghansoli|sanpada)\b/i.test(rawCity);
  }
  return false;
}

function resolveDeliveryFeeForLocation(settings = {}, { state = '', pincode = '', deliveryAddress = null, subtotal = 0 } = {}) {
  const fallbackFee = parseNonNegativeAmount(settings.deliveryFee, 49);
  const maharashtraDeliveryFee = parseNonNegativeAmount(settings.maharashtraDeliveryFee, fallbackFee);
  const allIndiaDeliveryFee = parseNonNegativeAmount(settings.allIndiaDeliveryFee, fallbackFee);
  const freeThreshold = parseNonNegativeAmount(
    settings.freeDeliveryThreshold !== undefined ? settings.freeDeliveryThreshold : settings.freeDeliveryAbove,
    499
  );
  const isMH = isMaharashtraLocation({ state, pincode, deliveryAddress });
  const zoneFee = isMH ? maharashtraDeliveryFee : allIndiaDeliveryFee;
  const shippingZone = isMH ? 'Maharashtra' : 'All India';
  const cleanSub = Math.max(0, Number(subtotal) || 0);
  const isFreeDelivery = cleanSub <= 0 || cleanSub >= freeThreshold;
  const shipping = isFreeDelivery ? 0 : zoneFee;
  return {
    shipping,
    appliedDeliveryFee: zoneFee,
    shippingZone,
    isMaharashtra: isMH,
    isFreeDelivery,
    freeThreshold,
    maharashtraDeliveryFee,
    allIndiaDeliveryFee
  };
}

function normalizeClockHHMM(rawVal, fallback = '09:00') {
  const s = String(rawVal || '').trim();
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallback;
  }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function formatClock12h(hhmm) {
  const clean = normalizeClockHHMM(hhmm, '09:00');
  const [hhStr, mmStr] = clean.split(':');
  const hh = Number(hhStr);
  const mm = Number(mmStr);
  const period = hh >= 12 ? 'PM' : 'AM';
  const h12 = (hh % 12) === 0 ? 12 : (hh % 12);
  return `${h12}:${String(mm).padStart(2, '0')} ${period}`;
}

function evaluateHealthyFoodTimingStatus(settings = {}, nowMs = Date.now()) {
  const enabled = settings && settings.healthyFoodTimingEnabled !== undefined
    ? Boolean(settings.healthyFoodTimingEnabled)
    : true;
  const openTime = normalizeClockHHMM(settings && settings.healthyFoodOpenTime, '09:00');
  const closeTime = normalizeClockHHMM(settings && settings.healthyFoodCloseTime, '23:00');
  const openTimeLabel = formatClock12h(openTime);
  const closeTimeLabel = formatClock12h(closeTime);
  const windowLabel = `${openTimeLabel} – ${closeTimeLabel} IST`;

  const istDate = new Date((Number(nowMs) || Date.now()) + (330 * 60 * 1000));
  const istMinutes = (istDate.getUTCHours() * 60) + istDate.getUTCMinutes();
  const istClockHHMM = `${String(istDate.getUTCHours()).padStart(2, '0')}:${String(istDate.getUTCMinutes()).padStart(2, '0')}`;

  if (!enabled) {
    return {
      timingEnabled: false,
      isOpenNow: true,
      openTime,
      closeTime,
      openTimeLabel,
      closeTimeLabel,
      windowLabel,
      istClockHHMM,
      reason: 'Healthy Food Store timing schedule is disabled (Open 24×7).'
    };
  }

  const [oh, om] = openTime.split(':').map(Number);
  const [ch, cm] = closeTime.split(':').map(Number);
  const openMins = (oh * 60) + om;
  const closeMins = (ch * 60) + cm;

  let isOpenNow = true;
  if (openMins === closeMins) {
    isOpenNow = true;
  } else if (openMins < closeMins) {
    isOpenNow = istMinutes >= openMins && istMinutes < closeMins;
  } else {
    isOpenNow = istMinutes >= openMins || istMinutes < closeMins;
  }

  const customClosedMsg = String((settings && settings.healthyFoodClosedMessage) || '').trim();
  const closedMessage = customClosedMsg ||
    `Healthy Food Store is currently closed. Fresh Healthy Food orders are accepted daily from ${openTimeLabel} to ${closeTimeLabel} IST. Packaged products remain available 24×7!`;

  return {
    timingEnabled: true,
    isOpenNow,
    openTime,
    closeTime,
    openTimeLabel,
    closeTimeLabel,
    windowLabel,
    istClockHHMM,
    closedMessage
  };
}

function normalizeStoreSettingsPayload(raw, prev = {}) {
  const baseDefaults = {
    storeName: 'Nutrolix',
    tagline: 'Nutrition That Works',
    isOpen: true,
    storeOpen: true,
    deliveryFee: 49,
    maharashtraDeliveryFee: 49,
    allIndiaDeliveryFee: 49,
    freeDeliveryAbove: 499,
    freeDeliveryThreshold: 499,
    announcement: '⚡ SPECIAL OFFER: Get 15% OFF on your first nutrition order with code NUTRO15! Free Delivery on orders above ₹499',
    announcementActive: true,
    taxPercent: 5.0,
    payuEnabled: true,
    payuIsLive: true,
    codEnabled: true,
    codChargePercent: 5,
    healthyFoodTimingEnabled: true,
    healthyFoodOpenTime: '09:00',
    healthyFoodCloseTime: '23:00',
    healthyFoodClosedMessage: '',
    cloudinaryCloudName: 'muy6zdcd',
    cloudinaryPreset: 'ml_default',
    cloudinaryApiKey: '',
    cloudinaryApiSecret: ''
  };
  const safeRaw = (raw && typeof raw === 'object') ? raw : {};
  const safePrev = (prev && typeof prev === 'object') ? prev : {};
  const merged = { ...baseDefaults, ...safePrev, ...safeRaw };
  const resolvedOpen = safeRaw.isOpen !== undefined
    ? Boolean(safeRaw.isOpen)
    : (safeRaw.storeOpen !== undefined ? Boolean(safeRaw.storeOpen) : Boolean(merged.isOpen !== false && merged.storeOpen !== false));

  const rawFreeCandidate = safeRaw.freeDeliveryThreshold !== undefined
    ? safeRaw.freeDeliveryThreshold
    : (safeRaw.freeDeliveryAbove !== undefined
      ? safeRaw.freeDeliveryAbove
      : (safePrev.freeDeliveryThreshold !== undefined
        ? safePrev.freeDeliveryThreshold
        : safePrev.freeDeliveryAbove));
  const resolvedFree = parseNonNegativeAmount(rawFreeCandidate, 499);

  const legacyFeeFallback = parseNonNegativeAmount(
    safeRaw.deliveryFee !== undefined ? safeRaw.deliveryFee : safePrev.deliveryFee,
    49
  );
  const rawMhCandidate = safeRaw.maharashtraDeliveryFee !== undefined
    ? safeRaw.maharashtraDeliveryFee
    : (safePrev.maharashtraDeliveryFee !== undefined ? safePrev.maharashtraDeliveryFee : legacyFeeFallback);
  const rawAllIndiaCandidate = safeRaw.allIndiaDeliveryFee !== undefined
    ? safeRaw.allIndiaDeliveryFee
    : (safeRaw.deliveryFee !== undefined
      ? safeRaw.deliveryFee
      : (safePrev.allIndiaDeliveryFee !== undefined ? safePrev.allIndiaDeliveryFee : legacyFeeFallback));

  const resolvedMhFee = parseNonNegativeAmount(rawMhCandidate, 49);
  const resolvedAllIndiaFee = parseNonNegativeAmount(rawAllIndiaCandidate, 49);

  const resolvedCod = safeRaw.codEnabled !== undefined
    ? Boolean(safeRaw.codEnabled)
    : (merged.codEnabled !== false);
  const rawCodPctCandidate = safeRaw.codChargePercent !== undefined
    ? safeRaw.codChargePercent
    : (safeRaw.codFeePercent !== undefined
      ? safeRaw.codFeePercent
      : (safeRaw.codCostPercent !== undefined
        ? safeRaw.codCostPercent
        : (safePrev.codChargePercent !== undefined
          ? safePrev.codChargePercent
          : (safePrev.codFeePercent !== undefined ? safePrev.codFeePercent : safePrev.codCostPercent))));
  const resolvedCodChargePercent = Math.min(50, parseNonNegativeAmount(rawCodPctCandidate, 5));

  const resolvedHealthyTimingEnabled = safeRaw.healthyFoodTimingEnabled !== undefined
    ? Boolean(safeRaw.healthyFoodTimingEnabled)
    : (merged.healthyFoodTimingEnabled !== false);
  const resolvedHealthyOpenTime = normalizeClockHHMM(
    safeRaw.healthyFoodOpenTime !== undefined ? safeRaw.healthyFoodOpenTime : safePrev.healthyFoodOpenTime,
    '09:00'
  );
  const resolvedHealthyCloseTime = normalizeClockHHMM(
    safeRaw.healthyFoodCloseTime !== undefined ? safeRaw.healthyFoodCloseTime : safePrev.healthyFoodCloseTime,
    '23:00'
  );
  const resolvedHealthyClosedMessage = String(
    safeRaw.healthyFoodClosedMessage !== undefined
      ? safeRaw.healthyFoodClosedMessage
      : (safePrev.healthyFoodClosedMessage || '')
  ).trim().slice(0, 280);

  merged.isOpen = resolvedOpen;
  merged.storeOpen = resolvedOpen;
  merged.codEnabled = resolvedCod;
  merged.codChargePercent = resolvedCodChargePercent;
  merged.healthyFoodTimingEnabled = resolvedHealthyTimingEnabled;
  merged.healthyFoodOpenTime = resolvedHealthyOpenTime;
  merged.healthyFoodCloseTime = resolvedHealthyCloseTime;
  merged.healthyFoodClosedMessage = resolvedHealthyClosedMessage;
  merged.freeDeliveryAbove = resolvedFree;
  merged.freeDeliveryThreshold = resolvedFree;
  merged.maharashtraDeliveryFee = resolvedMhFee;
  merged.allIndiaDeliveryFee = resolvedAllIndiaFee;
  merged.deliveryFee = resolvedAllIndiaFee;
  merged.taxPercent = parseNonNegativeAmount(merged.taxPercent, 5.0);
  merged.announcementActive = merged.announcementActive !== false;
  merged.updatedAt = new Date().toISOString();
  return merged;
}

function safeWriteJson(filePath, data) {
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  inMemoryCache[filePath] = content;
  try {
    fs.writeFileSync(filePath, content);
    return true;
  } catch (err) {
    try {
      const tmpPath = path.join('/tmp', path.basename(filePath));
      fs.writeFileSync(tmpPath, content);
    } catch (_) {}
    return true;
  }
}

function safeReadJson(filePath, defaultValue = []) {
  if (inMemoryCache[filePath]) {
    try { return JSON.parse(inMemoryCache[filePath]); } catch (_) {}
  }
  try {
    const tmpPath = path.join('/tmp', path.basename(filePath));
    if (fs.existsSync(tmpPath)) {
      return JSON.parse(fs.readFileSync(tmpPath, 'utf8'));
    }
  } catch (_) {}
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (_) {}
  return defaultValue;
}

// Production multi-tier read caches (cuts Firestore reads by 98%+ while staying 100% fresh via instant write invalidation)
const CATALOG_MEM_CACHE = new Map();
const CATALOG_LKG_CACHE = new Map(); // Last-Known-Good real Firestore data (never expires on transient 429/errors)
const CATALOG_MEM_TTL_MS = 5 * 60 * 1000; // 5 minutes (immediately invalidated on every Admin write)

const ORDERS_MEM_CACHE = { val: null, ts: 0 };
const ORDERS_MEM_TTL_MS = 45 * 1000; // 45s warm cache (invalidated immediately on any order write/status/delete)

const LIVE_ORDERS_FEED_CACHE = { val: null, ts: 0 };
const LIVE_ORDERS_FEED_TTL_MS = 30 * 1000; // 30s cache for 1-doc admin ring polling feed (invalidated instantly on any order write)

const USERS_MEM_CACHE = { val: null, ts: 0 };
const USERS_MEM_TTL_MS = 120 * 1000; // 2 minutes (invalidated on user save/sync/order create)

const REVIEWS_MEM_CACHE = { val: null, ts: 0 };
const REVIEWS_MEM_TTL_MS = 5 * 60 * 1000; // 5 minutes (invalidated on review create/moderate)

const USER_NOTIF_MEM_CACHE = new Map();
const USER_NOTIF_MEM_TTL_MS = 60 * 1000; // 60s per-user notification history cache

function invalidateOrdersCaches() {
  ORDERS_MEM_CACHE.val = null;
  ORDERS_MEM_CACHE.ts = 0;
  LIVE_ORDERS_FEED_CACHE.val = null;
  LIVE_ORDERS_FEED_CACHE.ts = 0;
}

function invalidateUsersCache() {
  USERS_MEM_CACHE.val = null;
  USERS_MEM_CACHE.ts = 0;
}

function invalidateReviewsCache() {
  REVIEWS_MEM_CACHE.val = null;
  REVIEWS_MEM_CACHE.ts = 0;
  CATALOG_MEM_CACHE.delete('product_reviews');
}

function invalidateUserNotifCache(uid) {
  if (uid) USER_NOTIF_MEM_CACHE.delete(String(uid).trim());
  else USER_NOTIF_MEM_CACHE.clear();
}

function getStorefrontCacheHeaders(parsedUrl) {
  const q = (parsedUrl && parsedUrl.query) || {};
  const bypass = String(q.fresh || q.admin || q.nocache || '') === '1' || Boolean(q._t);
  if (bypass) return NO_STORE_JSON_HEADERS;
  return {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=0, s-maxage=15, stale-while-revalidate=30'
  };
}
const RESET_STATE_MEM_CACHE = { epoch: null, ts: 0 };
const RESET_STATE_MEM_TTL_MS = 5 * 60 * 1000;

function compactOrderSummary(o) {
  if (!o || typeof o !== 'object') return null;
  const oid = String(o.orderId || o.id || o._docId || '').trim();
  if (!oid) return null;
  const rawTs = Number(o.orderTimeMillis || o.timestamp || Date.parse(o.confirmedAt || o.createdAt || o.orderTime || 0) || 0);
  const normTs = (rawTs > 0 && rawTs < 1e12) ? rawTs * 1000 : rawTs;
  const custObj = (o.customer && typeof o.customer === 'object') ? o.customer : {};
  const addrObj = (o.deliveryAddress && typeof o.deliveryAddress === 'object') ? o.deliveryAddress : {};
  const slugVal = trackingSlugUtil.ensureOrderTrackingSlug({ ...o, orderId: oid });
  const compactItems = Array.isArray(o.items)
    ? o.items.slice(0, 12).map((it) => ({
        id: it.id || it.productId || '',
        mealId: it.mealId || '',
        category: String(it.category || ''),
        type: String(it.type || ''),
        isHealthyFood: Boolean(it.isHealthyFood),
        title: String(it.title || it.name || it.mealName || 'Nutrolix Item').slice(0, 80),
        variant: String(it.variant || '').slice(0, 40),
        quantity: Number(it.quantity || it.qty || 1),
        price: Number(it.price || 0),
        image: String(it.image || (Array.isArray(it.images) ? it.images[0] : '') || '').slice(0, 260)
      }))
    : [];
  return {
    id: oid,
    orderId: oid,
    orderNumber: String(o.orderNumber || oid).trim(),
    ...(slugVal ? { trackingSlug: slugVal } : {}),
    ...(o.uid ? { uid: String(o.uid).trim() } : {}),
    status: String(o.status || 'Order Placed'),
    statusUpdatedAt: String(o.statusUpdatedAt || o.confirmedAt || o.createdAt || ''),
    paymentStatus: String(o.paymentStatus || ''),
    paymentMethod: String(o.paymentMethod || 'Online'),
    orderSource: String(o.orderSource || 'Website'),
    ...(o.orderType ? { orderType: String(o.orderType) } : {}),
    ...(o.isHealthyFood ? { isHealthyFood: true } : {}),
    ...(o.cancelReason ? { cancelReason: String(o.cancelReason).slice(0, 160) } : {}),
    customerName: String(o.customerName || custObj.name || 'Customer'),
    customerPhone: String(o.customerPhone || custObj.phone || ''),
    subtotal: Number(o.subtotal ?? o.grandTotal ?? o.total ?? o.amount ?? 0),
    discount: Number(o.discount || 0),
    shipping: Number(o.shipping || 0),
    codCost: Number(o.codCost || 0),
    codCostPercent: Number(o.codCostPercent || 0),
    grandTotal: Number(o.grandTotal ?? o.total ?? o.amount ?? 0),
    trackingNumber: String(o.trackingNumber || o.awb || '').trim(),
    courier: String(o.courier || o.courierName || '').trim(),
    courierName: String(o.courierName || o.courier || '').trim(),
    ...(o.codPaymentLink ? { codPaymentLink: String(o.codPaymentLink) } : {}),
    ...(o.codPaidOnline ? { codPaidOnline: true } : {}),
    ...(o.codPaidCash ? { codPaidCash: true } : {}),
    ...(addrObj.city || addrObj.state || addrObj.pincode ? {
      deliveryAddress: {
        city: String(addrObj.city || '').slice(0, 60),
        state: String(addrObj.state || '').slice(0, 60),
        pincode: String(addrObj.pincode || '').slice(0, 12)
      }
    } : {}),
    ...(compactItems.length > 0 ? { items: compactItems } : {}),
    deliveryFailReason: String(o.deliveryFailReason || '').trim().slice(0, 120),
    deliveryFailFingerprint: String(o.deliveryFailFingerprint || '').trim().slice(0, 80),
    lastCourierScanSummary: String(o.lastCourierScanSummary || '').trim().slice(0, 140),
    isRto: Boolean(o.isRto),
    ...(o.whatsappSentStages && typeof o.whatsappSentStages === 'object' ? { whatsappSentStages: o.whatsappSentStages } : {}),
    orderTimeMillis: normTs || Date.now(),
    timestamp: normTs || Date.now(),
    createdAt: o.confirmedAt || o.createdAt || o.orderTime || ''
  };
}

const ADMIN_RING_SILENCE_STATE = {
  lastSilencedAt: 0,
  lastSilencedOrderId: '',
  silencedOrderIds: [],
  lastSyncAtMs: 0,
  syncPromise: null
};

function recordAdminRingSilenceLocal(orderId = '', silencedAtMs = Date.now(), extraOrderIds = []) {
  const ts = Number(silencedAtMs) > 0 ? Number(silencedAtMs) : Date.now();
  if (ts > ADMIN_RING_SILENCE_STATE.lastSilencedAt) {
    ADMIN_RING_SILENCE_STATE.lastSilencedAt = ts;
  }
  const incomingIds = [
    String(orderId || '').trim(),
    ...(Array.isArray(extraOrderIds) ? extraOrderIds.map((x) => String(x || '').trim()) : [])
  ].filter(Boolean);

  if (incomingIds.length > 0) {
    if (String(orderId || '').trim()) {
      ADMIN_RING_SILENCE_STATE.lastSilencedOrderId = String(orderId || '').trim();
    } else if (!ADMIN_RING_SILENCE_STATE.lastSilencedOrderId) {
      ADMIN_RING_SILENCE_STATE.lastSilencedOrderId = incomingIds[0];
    }
    const merged = Array.from(new Set([...incomingIds, ...ADMIN_RING_SILENCE_STATE.silencedOrderIds]));
    ADMIN_RING_SILENCE_STATE.silencedOrderIds = merged.slice(0, 40);
  }
  ADMIN_RING_SILENCE_STATE.lastSyncAtMs = Date.now();
}

function hydrateAdminRingSilenceFromFeedDoc(feedDoc) {
  if (!feedDoc || typeof feedDoc !== 'object') return;
  const remoteTs = Number(feedDoc.lastSilencedAt || 0) || 0;
  if (remoteTs > ADMIN_RING_SILENCE_STATE.lastSilencedAt) {
    ADMIN_RING_SILENCE_STATE.lastSilencedAt = remoteTs;
  }
  if (feedDoc.lastSilencedOrderId) {
    ADMIN_RING_SILENCE_STATE.lastSilencedOrderId = String(feedDoc.lastSilencedOrderId);
  }
  if (feedDoc.silencedOrderIdsJson) {
    try {
      const arr = JSON.parse(feedDoc.silencedOrderIdsJson);
      if (Array.isArray(arr)) {
        const merged = Array.from(new Set([...arr.map((x) => String(x || '').trim()).filter(Boolean), ...ADMIN_RING_SILENCE_STATE.silencedOrderIds]));
        ADMIN_RING_SILENCE_STATE.silencedOrderIds = merged.slice(0, 40);
      }
    } catch (_) {}
  }
}

async function syncSilenceStateFromFirestore({ force = false, maxAgeMs = 1200, readFeed } = {}) {
  if (nutrolixCore.isFirestoreQuotaExhausted()) return ADMIN_RING_SILENCE_STATE;
  const age = Date.now() - (ADMIN_RING_SILENCE_STATE.lastSyncAtMs || 0);
  if (!force && age < maxAgeMs) {
    return ADMIN_RING_SILENCE_STATE;
  }
  if (ADMIN_RING_SILENCE_STATE.syncPromise) {
    try { await ADMIN_RING_SILENCE_STATE.syncPromise; } catch (_) {}
    return ADMIN_RING_SILENCE_STATE;
  }
  ADMIN_RING_SILENCE_STATE.syncPromise = (async () => {
    try {
      const silenceDoc = await nutrolixCore.firestoreGetFirstAvailable('catalogStore/admin_ring_silence');
      if (silenceDoc) {
        hydrateAdminRingSilenceFromFeedDoc(silenceDoc);
      } else {
        const feedDoc = await (readFeed ? readFeed() : nutrolixCore.firestoreGetFirstAvailable('catalogStore/latest_orders_feed'));
        if (feedDoc) hydrateAdminRingSilenceFromFeedDoc(feedDoc);
      }
      ADMIN_RING_SILENCE_STATE.lastSyncAtMs = Date.now();
    } catch (_) {
    } finally {
      ADMIN_RING_SILENCE_STATE.syncPromise = null;
    }
  })();
  try { await ADMIN_RING_SILENCE_STATE.syncPromise; } catch (_) {}
  return ADMIN_RING_SILENCE_STATE;
}

function collectActiveOrderIdsForSilence(explicitOrderId = '', extraOrderIds = []) {
  const idSet = new Set();
  const cleanExplicit = String(explicitOrderId || '').trim();
  if (cleanExplicit) idSet.add(cleanExplicit);
  if (Array.isArray(extraOrderIds)) {
    extraOrderIds.forEach((x) => {
      const clean = String(x || '').trim();
      if (clean) idSet.add(clean);
    });
  }
  const activePool = [
    ...(Array.isArray(LIVE_ORDERS_FEED_CACHE.val) ? LIVE_ORDERS_FEED_CACHE.val : []),
    ...(Array.isArray(ORDERS_MEM_CACHE.val) ? ORDERS_MEM_CACHE.val.slice(0, 30) : [])
  ];
  for (const o of activePool) {
    if (!o || typeof o !== 'object') continue;
    const oid = String(o.orderId || o.id || '').trim();
    if (!oid) continue;
    const st = String(o.status || '').toLowerCase();
    const isActive = !st || st.includes('placed') || st.includes('confirm') || st.includes('new') || st.includes('pending') || st.includes('accept') || st.includes('prepar');
    if (isActive) idSet.add(oid);
  }
  return Array.from(idSet).slice(0, 35);
}

function buildLivePollHeadersWithSilence(baseHeaders) {
  return {
    ...baseHeaders,
    'Access-Control-Expose-Headers': 'X-Nutrolix-Silenced-At, X-Nutrolix-Silenced-Orders',
    'X-Nutrolix-Silenced-At': String(ADMIN_RING_SILENCE_STATE.lastSilencedAt || 0),
    'X-Nutrolix-Silenced-Orders': ADMIN_RING_SILENCE_STATE.silencedOrderIds.slice(0, 25).join(',')
  };
}

async function publishLatestOrdersFeed(ordersSource) {
  try {
    const list = (Array.isArray(ordersSource) ? ordersSource : [ordersSource])
      .map(compactOrderSummary)
      .filter(Boolean);
    const prevList = Array.isArray(LIVE_ORDERS_FEED_CACHE.val) ? LIVE_ORDERS_FEED_CACHE.val : [];
    const mergedMap = new Map();
    for (const item of prevList) {
      if (item && item.id) mergedMap.set(item.id, item);
    }
    for (const item of list) {
      mergedMap.set(item.id, item);
    }
    const compact = Array.from(mergedMap.values())
      .sort((a, b) => (b.orderTimeMillis || 0) - (a.orderTimeMillis || 0))
      .slice(0, 30);

    const payload = {
      key: 'latest_orders_feed',
      latestOrderId: compact[0] ? compact[0].id : '',
      orderCount: compact.length,
      dataJson: JSON.stringify(compact),
      ...(ADMIN_RING_SILENCE_STATE.lastSilencedAt > 0 ? {
        lastSilencedAt: ADMIN_RING_SILENCE_STATE.lastSilencedAt,
        lastSilencedOrderId: ADMIN_RING_SILENCE_STATE.lastSilencedOrderId || '',
        silencedOrderIdsJson: JSON.stringify(ADMIN_RING_SILENCE_STATE.silencedOrderIds.slice(0, 30))
      } : {}),
      updatedAt: new Date().toISOString(),
      updatedAtMillis: Date.now()
    };
    LIVE_ORDERS_FEED_CACHE.val = compact;
    LIVE_ORDERS_FEED_CACHE.ts = Date.now();
    await nutrolixCore.firestorePatchBothDbs('catalogStore/latest_orders_feed', payload);
    return compact;
  } catch (_) {
    return null;
  }
}

function readLkgFromDisk(docKey) {
  try {
    const lkgPath = path.join('/tmp', `nutrolix_lkg_${docKey}.json`);
    if (fs.existsSync(lkgPath)) {
      return JSON.parse(fs.readFileSync(lkgPath, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function writeLkgToDisk(docKey, val) {
  try {
    const lkgPath = path.join('/tmp', `nutrolix_lkg_${docKey}.json`);
    fs.writeFileSync(lkgPath, JSON.stringify(val));
  } catch (_) {}
}

// Firestore-backed catalog & settings persistence helper (read-through & write-through across both DBs)
// Returns { data, source } so API endpoints NEVER let Vercel Edge CDN cache stale static fallback data!
async function readCatalogDocWithMeta(docKey, localFile, fallbackValue, opts = {}) {
  const bypassCache = Boolean(opts && opts.forceFresh);
  if (!bypassCache && CATALOG_MEM_CACHE.has(docKey)) {
    const entry = CATALOG_MEM_CACHE.get(docKey);
    if (entry && (Date.now() - entry.ts) < CATALOG_MEM_TTL_MS) {
      return { data: entry.val, source: 'mem_cache' };
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 250));
      const fsRes = await nutrolixCore.firestoreGetFirstAvailableDetailed(`catalogStore/${docKey}`);
      const fsDoc = fsRes && fsRes.found ? fsRes.doc : null;
      if (fsDoc && fsDoc.dataJson) {
        const parsed = JSON.parse(fsDoc.dataJson);
        safeWriteJson(localFile, parsed);
        CATALOG_MEM_CACHE.set(docKey, { val: parsed, ts: Date.now() });
        CATALOG_LKG_CACHE.set(docKey, parsed);
        writeLkgToDisk(docKey, parsed);
        return { data: parsed, source: 'firestore' };
      }
      if (fsDoc && fsDoc.items !== undefined) {
        safeWriteJson(localFile, fsDoc.items);
        CATALOG_MEM_CACHE.set(docKey, { val: fsDoc.items, ts: Date.now() });
        CATALOG_LKG_CACHE.set(docKey, fsDoc.items);
        writeLkgToDisk(docKey, fsDoc.items);
        return { data: fsDoc.items, source: 'firestore' };
      }
      if (fsRes && fsRes.quotaExceeded) break; // Do not retry when daily quota is exhausted
      if (fsRes && !fsRes.transientError) break; // Confirmed 404
    } catch (_) {}
  }
  // Prefer Last-Known-Good real Firestore data over stale bundled JSON if Firestore temporarily rate-limits
  if (CATALOG_LKG_CACHE.has(docKey)) {
    return { data: CATALOG_LKG_CACHE.get(docKey), source: 'lkg' };
  }
  const diskLkg = readLkgFromDisk(docKey);
  if (diskLkg !== null) {
    CATALOG_LKG_CACHE.set(docKey, diskLkg);
    return { data: diskLkg, source: 'disk_lkg' };
  }
  return { data: safeReadJson(localFile, fallbackValue), source: 'static_fallback' };
}

async function readCatalogDocOrFallback(docKey, localFile, fallbackValue, opts = {}) {
  const res = await readCatalogDocWithMeta(docKey, localFile, fallbackValue, opts);
  return res.data;
}

// Strict authoritative read required BEFORE any catalog mutation (POST/DELETE).
// NEVER falls back to static sample JSON when Firestore returns 429/5xx/network error —
// prevents a failed read from overwriting the entire live catalog in Firestore!
async function readCatalogDocStrictForWrite(docKey, localFile, fallbackValue) {
  const res = await nutrolixCore.firestoreGetFirstAvailableDetailed(`catalogStore/${docKey}`);
  if (res.found && res.doc) {
    let parsed = null;
    if (res.doc.dataJson) {
      parsed = JSON.parse(res.doc.dataJson);
    } else if (res.doc.items !== undefined) {
      parsed = res.doc.items;
    }
    if (parsed !== null) {
      CATALOG_MEM_CACHE.set(docKey, { val: parsed, ts: Date.now() });
      CATALOG_LKG_CACHE.set(docKey, parsed);
      writeLkgToDisk(docKey, parsed);
      return parsed;
    }
  }
  if (res.transientError) {
    const err = new Error(
      res.quotaExceeded
        ? 'Database daily read quota is currently reached. Save blocked to protect your existing products from being overwritten. Please retry after quota reset.'
        : 'Could not verify live database state before saving. Save blocked to protect your existing catalog. Please retry.'
    );
    err.statusCode = 503;
    err.code = res.quotaExceeded ? 'FIRESTORE_QUOTA_EXCEEDED' : 'CATALOG_READ_UNAVAILABLE';
    throw err;
  }
  // Only reached when Firestore explicitly confirmed 404 (brand-new document)
  if (CATALOG_LKG_CACHE.has(docKey)) return CATALOG_LKG_CACHE.get(docKey);
  return safeReadJson(localFile, fallbackValue);
}

async function writeCatalogDocAndLocal(docKey, localFile, value) {
  let cleanValue = value;
  if (docKey === 'nutrition_products' && Array.isArray(cleanValue)) {
    cleanValue = cleanValue.filter(
      (p) => p && p.id !== 'prod_mwbytsx8' && !/test resilience product/i.test(String(p.name || p.title || ''))
    );
  }
  const prevLkg = CATALOG_LKG_CACHE.get(docKey);
  if ((docKey === 'nutrition_products' || docKey === 'healthy_food_menu') && Array.isArray(prevLkg) && prevLkg.length > 0) {
    const prevJson = JSON.stringify(prevLkg);
    const nextJson = JSON.stringify(cleanValue);
    if (prevJson !== nextJson) {
      nutrolixCore.firestorePatchBothDbs(`catalogStore/${docKey}_prev_backup`, {
        key: `${docKey}_prev_backup`,
        dataJson: prevJson,
        updatedAt: new Date().toISOString(),
        updatedAtMillis: Date.now()
      }).catch(() => {});
    }
  }

  const requireCloudWrite = Boolean(
    process.env.VERCEL ||
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
    process.env.FIREBASE_PRIVATE_KEY ||
    process.env.GOOGLE_APPLICATION_CREDENTIALS
  );
  const payload = {
    key: docKey,
    dataJson: JSON.stringify(cleanValue),
    updatedAt: new Date().toISOString(),
    updatedAtMillis: Date.now()
  };

  let fsRes = { anySuccess: false };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
      fsRes = await nutrolixCore.firestorePatchBothDbs(`catalogStore/${docKey}`, payload);
      if (fsRes && fsRes.anySuccess) break;
    } catch (_) {
      fsRes = { anySuccess: false };
    }
  }

  if (requireCloudWrite && !(fsRes && fsRes.anySuccess)) {
    const err = new Error(
      nutrolixCore.isFirestoreQuotaExhausted()
        ? 'Database daily quota is currently reached. Change was NOT saved to cloud — please retry later.'
        : 'Could not save changes to live cloud database. Please retry.'
    );
    err.statusCode = 503;
    err.code = nutrolixCore.isFirestoreQuotaExhausted() ? 'FIRESTORE_QUOTA_EXCEEDED' : 'CATALOG_WRITE_FAILED';
    throw err;
  }

  CATALOG_MEM_CACHE.delete(docKey);
  CATALOG_LKG_CACHE.set(docKey, cleanValue);
  writeLkgToDisk(docKey, cleanValue);
  safeWriteJson(localFile, cleanValue);
  CATALOG_MEM_CACHE.set(docKey, { val: cleanValue, ts: Date.now() });
  return { persistedToCloud: Boolean(fsRes && fsRes.anySuccess), data: cleanValue };
}

const DEFAULT_SAMPLE_IMAGE_URL = '/assets/aistudio/image_6061bdc8.png';

function isDefaultOrStockCatalogImage(url) {
  if (!url || typeof url !== 'string') return true;
  const s = url.trim().toLowerCase();
  if (!s || s === 'null' || s === 'undefined') return true;
  if (s.includes('image_6061bdc8.png')) return true;
  if (s.includes('images.unsplash.com/')) return true;
  if (s.includes('nutrolix_logo') || s.includes('nutrolix-logo') || s.includes('nutrolix_lab_facility.jpg')) return true;
  return false;
}

function normalizeCatalogImageUrl(url) {
  return isDefaultOrStockCatalogImage(url) ? DEFAULT_SAMPLE_IMAGE_URL : String(url).trim();
}

async function loadAllMergedReviews(forceFresh = false) {
  if (!forceFresh && Array.isArray(REVIEWS_MEM_CACHE.val) && (Date.now() - REVIEWS_MEM_CACHE.ts) < REVIEWS_MEM_TTL_MS) {
    return REVIEWS_MEM_CACHE.val;
  }
  const reviewsFile = path.join(PUBLIC_DIR, 'data', 'product_reviews.json');
  const catalogReviews = await readCatalogDocOrFallback('product_reviews', reviewsFile, [], { forceFresh });
  const localRevs = safeReadJson(reviewsFile, []);
  const mergedMap = new Map();

  const addRev = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const rid = String(raw.id || raw._docId || '').trim();
    if (!rid) return;
    const prev = mergedMap.get(rid) || {};
    mergedMap.set(rid, { ...prev, ...raw, id: rid });
  };

  (Array.isArray(localRevs) ? localRevs : []).forEach(addRev);
  (Array.isArray(catalogReviews) ? catalogReviews : []).forEach(addRev);

  // Only scan individual productReviews collection if catalogStore/product_reviews is empty or explicitly forced
  if (forceFresh || mergedMap.size === 0) {
    const [defCol, namedCol] = await Promise.all([
      nutrolixCore.firestoreListAllDocuments('productReviews', nutrolixCore.DEFAULT_DB_ID, 500).catch(() => ({ docs: [] })),
      nutrolixCore.firestoreListAllDocuments('productReviews', nutrolixCore.NAMED_DB_ID, 500).catch(() => ({ docs: [] }))
    ]);
    [...(defCol.docs || []), ...(namedCol.docs || [])].forEach(addRev);
  }

  const sorted = Array.from(mergedMap.values()).sort((a, b) => {
    const ta = Number(a.createdAtMillis || Date.parse(a.createdAt || 0) || 0);
    const tb = Number(b.createdAtMillis || Date.parse(b.createdAt || 0) || 0);
    return tb - ta;
  });
  REVIEWS_MEM_CACHE.val = sorted;
  REVIEWS_MEM_CACHE.ts = Date.now();
  return sorted;
}

function parseNumericNutritionValue(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const m = String(raw).trim().match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function normalizePackagedNutritionFacts(rawFacts, fallbackObj = {}) {
  const src = (rawFacts && typeof rawFacts === 'object' && !Array.isArray(rawFacts)) ? rawFacts : {};
  const per = (src.per100g && typeof src.per100g === 'object') ? src.per100g : {};
  const pick = (flatKey, perKey, fallbackKey) => {
    const candidates = [
      per[perKey],
      src[flatKey],
      perKey !== flatKey ? src[perKey] : undefined,
      fallbackKey ? fallbackObj[fallbackKey] : undefined
    ];
    for (const c of candidates) {
      const n = parseNumericNutritionValue(c);
      if (n !== null) return n;
    }
    return null;
  };
  const servingSize = String(src.servingSize || '100g').trim() || '100g';
  const calories = pick('calories', 'calories', 'calories');
  const protein = pick('protein', 'protein', 'protein');
  const carbs = pick('carbs', 'carbs', 'carbs');
  const fats = pick('fats', 'fat', 'fat');
  const dietaryFiber = pick('dietaryFiber', 'dietaryFiber', 'fiber');
  const addedSugar = pick('addedSugar', 'addedSugar', 'sugar');
  const totalSugar = pick('totalSugar', 'totalSugar', null);
  const saturatedFat = pick('saturatedFat', 'saturatedFat', null);
  const transFat = pick('transFat', 'transFat', null);
  const sodium = pick('sodium', 'sodium', null);

  if (
    calories === null && protein === null && carbs === null &&
    fats === null && dietaryFiber === null && addedSugar === null &&
    totalSugar === null && saturatedFat === null && transFat === null && sodium === null
  ) {
    return rawFacts;
  }

  const normalized = {
    ...src,
    servingSize,
    ...(calories !== null ? { calories } : {}),
    ...(protein !== null ? { protein } : {}),
    ...(carbs !== null ? { carbs } : {}),
    ...(fats !== null ? { fats, fat: fats } : {}),
    ...(dietaryFiber !== null ? { dietaryFiber } : {}),
    ...(addedSugar !== null ? { addedSugar } : {}),
    ...(totalSugar !== null ? { totalSugar } : {}),
    ...(saturatedFat !== null ? { saturatedFat } : {}),
    ...(transFat !== null ? { transFat } : {}),
    ...(sodium !== null ? { sodium } : {}),
    per100g: {
      ...per,
      ...(calories !== null ? { calories: `${calories} kcal` } : {}),
      ...(protein !== null ? { protein: `${protein}g` } : {}),
      ...(carbs !== null ? { carbs: `${carbs}g` } : {}),
      ...(fats !== null ? { fat: `${fats}g` } : {}),
      ...(dietaryFiber !== null ? { dietaryFiber: `${dietaryFiber}g` } : {}),
      ...(addedSugar !== null ? { addedSugar: `${addedSugar}g` } : {})
    }
  };
  return normalized;
}

function normalizeFoodHighlights(rawHighlights) {
  const rawList = Array.isArray(rawHighlights)
    ? rawHighlights
    : (typeof rawHighlights === 'string' && rawHighlights.trim()
      ? rawHighlights.split(/\r?\n|;/)
      : []);
  const seen = new Set();
  const out = [];
  for (const h of rawList) {
    let text = String(h || '').trim();
    text = text.replace(/^[\s•·▪▸►➤✓✔✅☑️\-–—*]+/, '').replace(/^\d+[\.\)\-:\s]+/, '').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function normalizeFoodNutritionFacts(rawFacts, item = {}) {
  const out = [];
  const seen = new Set();
  const pushRow = (nameRaw, valRaw) => {
    const name = String(nameRaw || '').trim();
    const value = String(valRaw ?? '').trim();
    if (!name || !value) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name, value });
  };

  if (Array.isArray(rawFacts)) {
    for (const row of rawFacts) {
      if (!row || typeof row !== 'object') continue;
      pushRow(row.name || row.label || row.key, row.value);
    }
    if (item && item.nutritionConfigured) {
      return out;
    }
  } else if (rawFacts && typeof rawFacts === 'object') {
    const src = (rawFacts.per100g && typeof rawFacts.per100g === 'object') ? { ...rawFacts, ...rawFacts.per100g } : rawFacts;
    const labelMap = [
      ['calories', 'Calories', 'kcal'],
      ['protein', 'Protein', 'g'],
      ['dietaryFiber', 'Dietary Fiber', 'g'],
      ['fiber', 'Dietary Fiber', 'g'],
      ['carbs', 'Total Carbs', 'g'],
      ['fats', 'Healthy Fats', 'g'],
      ['fat', 'Healthy Fats', 'g'],
      ['sodium', 'Sodium', 'mg']
    ];
    for (const [k, label, unit] of labelMap) {
      if (src[k] !== undefined && src[k] !== null && String(src[k]).trim() !== '') {
        const s = String(src[k]).trim();
        pushRow(label, /[a-zA-Z]/.test(s) ? s : `${s} ${unit}`);
      }
    }
  }

  if (out.length === 0) {
    const calN = parseNumericNutritionValue(item.calories);
    const protN = parseNumericNutritionValue(item.protein);
    const fibN = parseNumericNutritionValue(item.fiber);
    const carbN = parseNumericNutritionValue(item.carbs);
    const fatN = parseNumericNutritionValue(item.fats ?? item.fat);
    const sodN = parseNumericNutritionValue(item.sodium);
    if (calN !== null) pushRow('Calories', `${calN} kcal`);
    if (protN !== null) pushRow('Protein', `${protN} g`);
    if (fibN !== null) pushRow('Dietary Fiber', `${fibN} g`);
    if (carbN !== null) pushRow('Total Carbs', `${carbN} g`);
    if (fatN !== null) pushRow('Healthy Fats', `${fatN} g`);
    if (sodN !== null) pushRow('Sodium', `${sodN} mg`);
  }

  return out;
}

function normalizeProductMediaFields(p, liveReviews = []) {
  if (!p || typeof p !== 'object') return p;
  const rawImgs = Array.isArray(p.images) ? p.images.filter(Boolean) : [];
  const imgs = rawImgs.length ? rawImgs.map(normalizeCatalogImageUrl) : [normalizeCatalogImageUrl(p.image)];
  const realImgs = imgs.filter(x => x !== DEFAULT_SAMPLE_IMAGE_URL);
  const finalImgs = realImgs.length ? realImgs : [DEFAULT_SAMPLE_IMAGE_URL];
  const variants = nutrolixCore.normalizeProductVariants(p.variants, p);
  const reviewSummary = nutrolixCore.computeProductReviewSummary(p, liveReviews);
  const nutritionFacts = normalizePackagedNutritionFacts(p.nutritionFacts, p);
  const isOutOfStock = (p.inStock === false) || String(p.stockStatus || '').trim().toLowerCase() === 'out of stock';
  const inStock = !isOutOfStock;
  const stockStatus = inStock ? 'In Stock' : 'Out of Stock';
  return {
    ...p,
    images: finalImgs,
    image: finalImgs[0] || DEFAULT_SAMPLE_IMAGE_URL,
    variants,
    variantsConfigured: Boolean(p.variantsConfigured),
    inStock,
    stockStatus,
    ...(nutritionFacts !== undefined ? { nutritionFacts } : {}),
    reviews: reviewSummary.reviews,
    reviewCount: reviewSummary.reviewCount,
    rating: reviewSummary.rating
  };
}

function normalizeSingleImageRecord(item) {
  if (!item || typeof item !== 'object') return item;
  const img = normalizeCatalogImageUrl(item.image || (Array.isArray(item.images) && item.images[0]));
  return {
    ...item,
    image: img,
    ...(Array.isArray(item.images) ? { images: [img] } : {})
  };
}

function normalizeFoodMenuRecord(item, liveReviews = []) {
  if (!item || typeof item !== 'object') return item;
  const base = normalizeSingleImageRecord(item);
  const reviewSummary = nutrolixCore.computeProductReviewSummary(item, liveReviews);
  const highlights = normalizeFoodHighlights(item.highlights);
  const nutritionFacts = normalizeFoodNutritionFacts(item.nutritionFacts, item);
  const priceNum = Number(item.price);
  const mrpNum = (item.mrp !== undefined && item.mrp !== null && String(item.mrp).trim() !== '') ? Number(item.mrp) : NaN;
  const normalizedMrp = (Number.isFinite(mrpNum) && mrpNum > 0) ? mrpNum : null;
  const isOutOfStock = (item.inStock === false) || String(item.stockStatus || '').trim().toLowerCase() === 'out of stock';
  const inStock = !isOutOfStock;
  const stockStatus = inStock ? 'In Stock' : 'Out of Stock';
  return {
    ...base,
    price: Number.isFinite(priceNum) && priceNum > 0 ? priceNum : (base.price || 199),
    mrp: normalizedMrp,
    inStock,
    stockStatus,
    highlights,
    nutritionFacts,
    variants: nutrolixCore.normalizeProductVariants(item.variants, { id: item.id, variantsConfigured: true }),
    addons: nutrolixCore.normalizeFoodAddons(item.addons),
    reviews: reviewSummary.reviews,
    reviewCount: reviewSummary.reviewCount,
    rating: reviewSummary.rating
  };
}

async function findOutOfStockItemsInCart(items = []) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const productsFile = path.join(PUBLIC_DIR, 'data', 'nutrition_products.json');
  const foodFile = path.join(PUBLIC_DIR, 'data', 'healthy_food_menu.json');
  const [productsRaw, mealsRaw] = await Promise.all([
    readCatalogDocOrFallback('nutrition_products', productsFile, []).catch(() => []),
    readCatalogDocOrFallback('healthy_food_menu', foodFile, []).catch(() => [])
  ]);
  const outOfStockById = new Map();
  const outOfStockByName = new Map();
  const registerCatalogEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const isOos = (entry.inStock === false) || String(entry.stockStatus || '').trim().toLowerCase() === 'out of stock';
    if (!isOos) return;
    const id = String(entry.id || '').trim();
    const nm = String(entry.name || entry.title || '').trim();
    if (id) outOfStockById.set(id.toLowerCase(), nm || id);
    if (nm) outOfStockByName.set(nm.toLowerCase(), nm);
  };
  if (Array.isArray(productsRaw)) productsRaw.forEach(registerCatalogEntry);
  if (Array.isArray(mealsRaw)) mealsRaw.forEach(registerCatalogEntry);

  const blocked = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const idKey = String(it.id || '').trim().toLowerCase();
    const nmKey = String(it.title || it.name || '').trim().toLowerCase();
    const hit = (idKey && outOfStockById.get(idKey)) || (nmKey && outOfStockByName.get(nmKey));
    if (hit && !blocked.includes(hit)) blocked.push(hit);
  }
  return blocked;
}

async function findHealthyFoodItemsInCart(items = []) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const productsFile = path.join(PUBLIC_DIR, 'data', 'nutrition_products.json');
  const foodFile = path.join(PUBLIC_DIR, 'data', 'healthy_food_menu.json');
  const [productsRaw, mealsRaw] = await Promise.all([
    readCatalogDocOrFallback('nutrition_products', productsFile, []).catch(() => []),
    readCatalogDocOrFallback('healthy_food_menu', foodFile, []).catch(() => [])
  ]);

  const packagedIds = new Set();
  const packagedNames = new Set();
  if (Array.isArray(productsRaw)) {
    productsRaw.forEach((entry) => {
      if (!entry || typeof entry !== 'object') return;
      const id = String(entry.id || '').trim().toLowerCase();
      const nm = String(entry.name || entry.title || '').trim().toLowerCase();
      if (id) packagedIds.add(id);
      if (nm) packagedNames.add(nm);
    });
  }

  const foodById = new Map();
  const foodByName = new Map();
  if (Array.isArray(mealsRaw)) {
    mealsRaw.forEach((entry) => {
      if (!entry || typeof entry !== 'object') return;
      const id = String(entry.id || '').trim();
      const nm = String(entry.name || entry.title || '').trim();
      if (id) foodById.set(id.toLowerCase(), nm || id);
      if (nm) foodByName.set(nm.toLowerCase(), nm);
    });
  }

  const matched = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const idKey = String(it.id || '').trim().toLowerCase();
    const nmKey = String(it.title || it.name || it.mealName || '').trim().toLowerCase();
    const displayNm = String(it.title || it.name || it.mealName || it.id || 'Healthy Food Meal').trim();
    const fromFoodCatalog = (idKey && foodById.get(idKey)) || (nmKey && foodByName.get(nmKey));
    const explicitlyPackaged = (idKey && packagedIds.has(idKey)) || (nmKey && packagedNames.has(nmKey));
    const hasFoodFlag = Boolean(it.isFood === true || String(it.type || '').trim().toLowerCase() === 'healthy_food');
    if (fromFoodCatalog || (hasFoodFlag && !explicitlyPackaged)) {
      const label = fromFoodCatalog || displayNm;
      if (label && !matched.includes(label)) matched.push(label);
    }
  }
  return matched;
}

function normalizeHeroMedia(hero) {
  const out = { ...(hero || {}) };
  if (out.card1) out.card1 = { ...out.card1, image: normalizeCatalogImageUrl(out.card1.image) };
  if (out.card2) out.card2 = { ...out.card2, image: normalizeCatalogImageUrl(out.card2.image) };
  if (out.showcase) out.showcase = { ...out.showcase, image: normalizeCatalogImageUrl(out.showcase.image) };
  return out;
}

// Customer Discount Engine Helpers (Strictly for Healthy Food / Cloud Kitchen orders)
function normalizePhone(p) {
  return nutrolixCore.normalizePhone(p);
}

function normalizeEmail(e) {
  return nutrolixCore.normalizeEmail(e);
}

function getCustomerDiscountsStore() {
  const file = path.join(PUBLIC_DIR, 'data', 'customer_discounts.json');
  return safeReadJson(file, {});
}

function saveCustomerDiscountsStore(store) {
  const file = path.join(PUBLIC_DIR, 'data', 'customer_discounts.json');
  safeWriteJson(file, store);
}

function buildEligibilityResponse() {
  return {
    eligible: false,
    disabled: true,
    offerType: null,
    discount: 0,
    minOrder: 0,
    title: '',
    description: '',
    bannerText: ''
  };
}

function getCustomerHealthyFoodEligibility() {
  return buildEligibilityResponse();
}

async function getCustomerHealthyFoodEligibilityDurable() {
  return buildEligibilityResponse();
}

async function recordHealthyFoodRedemption() {
  return;
}

function isCountableCompletedOrActiveOrder(order) {
  if (!order || typeof order !== 'object') return false;
  const st = String(order.status || '').trim().toLowerCase();
  const paySt = String(order.paymentStatus || '').trim().toLowerCase();
  if (
    st.includes('cancel') ||
    st.includes('reject') ||
    st.includes('fail') ||
    st.includes('payment pending') ||
    paySt.includes('payment_pending') ||
    paySt.includes('payment_failed') ||
    paySt === 'failed'
  ) {
    return false;
  }
  return true;
}

function isFirstOrderCouponCodeOrTitle(code, title = '') {
  const cleanCode = String(code || '').trim().toUpperCase();
  const cleanTitle = String(title || '').trim();
  if (/(^FIRST([_-]?(ORDER|TIME|BUY|PURCHASE|\d+))?$)|FIRST[_-]?ORDER|FIRST[_-]?TIME/i.test(cleanCode)) {
    return true;
  }
  if (/\bfirst[\s_-]*order\b/i.test(cleanTitle)) {
    return true;
  }
  return false;
}

async function countCustomerPriorOrders({ phone = '', email = '', uid = '', excludeOrderId = '' } = {}) {
  const cleanPhone = normalizePhone(phone);
  const cleanEmail = normalizeEmail(email);
  const rawUid = String(uid || '').trim();
  const canonicalUid = nutrolixCore.canonicalCustomerUid(cleanPhone) || '';
  const candidateUids = Array.from(new Set([rawUid, canonicalUid].filter(Boolean)));
  const phoneVariants = cleanPhone
    ? Array.from(new Set([cleanPhone, `+91${cleanPhone}`, `91${cleanPhone}`, `+91 ${cleanPhone}`]))
    : [];
  const seenIds = new Set();

  if (!cleanPhone && !cleanEmail && candidateUids.length === 0) {
    return { count: 0, hasPriorOrders: false };
  }

  const registerIfMatch = (o) => {
    if (!o || !isCountableCompletedOrActiveOrder(o)) return;
    const oid = String(o.orderId || o.id || o._docId || '').trim();
    if (!oid || (excludeOrderId && oid === excludeOrderId)) return;
    const oPhonePrimary = customerSync.extractOrderPhone(o);
    const oPhoneDelivery = normalizePhone(
      o.deliveryPhone || (o.deliveryAddress && (o.deliveryAddress.phone || o.deliveryAddress.recipientPhone || o.deliveryAddress.whatsappNumber)) || ''
    );
    const oEmail = customerSync.extractOrderEmail(o);
    const oUid = String(o.uid || '').trim();
    const matched =
      (cleanPhone && ((oPhonePrimary && oPhonePrimary === cleanPhone) || (oPhoneDelivery && oPhoneDelivery === cleanPhone))) ||
      (candidateUids.length > 0 && oUid && candidateUids.includes(oUid)) ||
      (cleanEmail && oEmail && oEmail === cleanEmail);
    if (matched) seenIds.add(oid);
  };

  // 1. Check local JSON cache
  try {
    const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
    const localOrders = safeReadJson(ordersFile, []);
    if (Array.isArray(localOrders)) localOrders.forEach(registerIfMatch);
  } catch (_) {}

  // 2. Check both Firestore databases authoritatively by all phone variants, all candidate UIDs, email, and users/{uid}/orders
  const queries = [];
  if (phoneVariants.length > 0) {
    const arrayVal = { values: phoneVariants.map((v) => ({ stringValue: v })) };
    for (const fieldPath of ['customerPhone', 'verifiedPhone', 'whatsappNumber', 'deliveryPhone', 'customer.phone', 'customer.verifiedPhone']) {
      queries.push({
        from: [{ collectionId: 'orders' }],
        where: {
          fieldFilter: {
            field: { fieldPath },
            op: 'IN',
            value: { arrayValue: arrayVal }
          }
        },
        limit: 20
      });
    }
  }
  if (candidateUids.length > 0) {
    queries.push({
      from: [{ collectionId: 'orders' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'uid' },
          op: candidateUids.length > 1 ? 'IN' : 'EQUAL',
          value: candidateUids.length > 1
            ? { arrayValue: { values: candidateUids.map((u) => ({ stringValue: u })) } }
            : { stringValue: candidateUids[0] }
        }
      },
      limit: 20
    });
  }
  if (cleanEmail) {
    queries.push({
      from: [{ collectionId: 'orders' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'customerEmail' },
          op: 'EQUAL',
          value: { stringValue: cleanEmail }
        }
      },
      limit: 20
    });
  }

  if (queries.length > 0 || candidateUids.length > 0) {
    try {
      const tasks = [];
      for (const dbId of nutrolixCore.BOTH_DB_IDS) {
        for (const q of queries) {
          tasks.push(nutrolixCore.firestoreRunQuery(q, '', dbId).catch(() => []));
        }
        for (const u of candidateUids) {
          tasks.push(
            nutrolixCore.firestoreListAllDocuments(`users/${u}/orders`, dbId, 50)
              .then((res) => (res && Array.isArray(res.docs) ? res.docs : []))
              .catch(() => [])
          );
        }
      }
      const results = await Promise.all(tasks);
      for (const docs of results) {
        if (Array.isArray(docs)) docs.forEach(registerIfMatch);
      }
    } catch (_) {}
  }

  // 3. Cached orders check (avoids expensive full-collection scans on every coupon validation)
  if (seenIds.size === 0 && (cleanPhone || cleanEmail || candidateUids.length > 0)) {
    if (Array.isArray(ORDERS_MEM_CACHE.val) && ORDERS_MEM_CACHE.val.length > 0) {
      ORDERS_MEM_CACHE.val.forEach(registerIfMatch);
    } else if (Array.isArray(LIVE_ORDERS_FEED_CACHE.val) && LIVE_ORDERS_FEED_CACHE.val.length > 0) {
      LIVE_ORDERS_FEED_CACHE.val.forEach(registerIfMatch);
    }
  }

  return { count: seenIds.size, hasPriorOrders: seenIds.size > 0 };
}

function normalizeStoreCouponRecord(c) {
  if (!c || typeof c !== 'object') return null;
  const code = String(c.code || '').trim().toUpperCase();
  if (!code || !/^[A-Z0-9_-]{2,40}$/.test(code)) return null;
  const rawType = String(c.type || '').trim().toLowerCase();
  const type = (rawType === 'flat' || rawType === 'fixed_amount' || rawType === 'fixed') ? 'flat' : 'percentage';
  const rawVal = Number(c.value !== undefined ? c.value : (c.discountPercent !== undefined ? c.discountPercent : 0));
  const value = Number.isFinite(rawVal) && rawVal > 0 ? rawVal : 0;
  if (value <= 0) return null;
  const minOrder = Math.max(0, Number(c.minOrder || 0) || 0);
  const maxDiscount = Math.max(0, Number(c.maxDiscount || 0) || 0);
  const active = c.active !== false && String(c.status || '').toLowerCase() !== 'inactive';
  const title = String(c.title || (type === 'flat' ? `Flat ₹${value} OFF` : `${value}% OFF`)).trim();
  const firstOrderOnly = Boolean(c.firstOrderOnly || c.first_order_only || isFirstOrderCouponCodeOrTitle(code, title));
  const hideAtCheckout = Boolean(c.hideAtCheckout || c.hide_at_checkout || c.hiddenAtCheckout || c.secretCoupon);
  return {
    code,
    title,
    type,
    value,
    discountPercent: type === 'percentage' ? value : 0,
    minOrder,
    maxDiscount,
    firstOrderOnly,
    hideAtCheckout,
    appOnly: Boolean(c.appOnly || code === 'APP10'),
    active,
    status: active ? 'Active' : 'Inactive'
  };
}

const LEGACY_REMOVED_AUTO_CODES = new Set(['FIRST100', 'SUBSEQUENT50', 'HEALTHY50', 'HEALTHY_PROMO']);

const DEFAULT_APP10_COUPON = {
  code: 'APP10',
  title: 'App Exclusive 10% OFF',
  type: 'percentage',
  value: 10,
  discountPercent: 10,
  minOrder: 0,
  maxDiscount: 0,
  firstOrderOnly: false,
  hideAtCheckout: false,
  appOnly: true,
  active: true,
  status: 'Active'
};

async function getAuthoritativeAdminCoupons(opts = {}) {
  const couponsFile = path.join(PUBLIC_DIR, 'data', 'store_coupons.json');
  const raw = await readCatalogDocOrFallback('store_coupons', couponsFile, [], opts);
  const normalized = Array.isArray(raw) ? raw.map(normalizeStoreCouponRecord).filter(Boolean) : [];
  // Ensure APP10 (App-Exclusive 10% OFF) is always available for Nutrolix Android App orders
  // unless Admin has explicitly configured or disabled APP10 in Admin Panel.
  const hasApp10 = normalized.some((c) => c.code === 'APP10');
  if (!hasApp10) {
    normalized.unshift({ ...DEFAULT_APP10_COUPON });
  }
  return normalized;
}

function computeSingleCouponDiscount(coupon, subtotal) {
  if (!coupon || subtotal <= 0) return 0;
  if (coupon.type === 'flat') {
    return Math.min(subtotal, Math.max(0, Math.round(Number(coupon.value || 0))));
  }
  let pctDisc = Math.round((subtotal * Number(coupon.value || 0)) / 100);
  if (Number(coupon.maxDiscount || 0) > 0) {
    pctDisc = Math.min(pctDisc, Math.round(Number(coupon.maxDiscount)));
  }
  return Math.min(subtotal, Math.max(0, pctDisc));
}

async function validateAndCalculateOrderPricing({
  items = [],
  couponCode = '',
  additionalCouponCode = '',
  customerPhone = '',
  customerEmail = '',
  uid = '',
  orderSource = '',
  platform = '',
  paymentMethod = '',
  excludeOrderId = '',
  deliveryAddress = null,
  state = '',
  pincode = ''
} = {}) {
  const settingsFile = path.join(PUBLIC_DIR, 'data', 'store_settings.json');
  const [storedSettings, adminCoupons] = await Promise.all([
    readCatalogDocOrFallback('store_settings', settingsFile, {}, { forceFresh: true }),
    getAuthoritativeAdminCoupons({ forceFresh: true })
  ]);
  const settings = normalizeStoreSettingsPayload(storedSettings, {});

  let subtotal = 0;
  if (Array.isArray(items)) {
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const unitPrice = Number(it.price);
      const qty = Number(it.quantity ?? it.qty ?? 1);
      if (Number.isFinite(unitPrice) && unitPrice >= 0 && Number.isFinite(qty) && qty > 0) {
        subtotal += unitPrice * qty;
      }
    }
  }
  subtotal = Math.max(0, Math.round(subtotal * 100) / 100);

  const srcLower = String(orderSource || platform || '').trim().toLowerCase();
  const isAppOrder = srcLower === 'app' || srcLower.includes('android') || srcLower.includes('apk') || srcLower.includes('mobile_app');

  // Parse single or stacked coupon inputs (e.g., "BIG15", "APP10", "APP10 + BIG15", "APP10,BIG15")
  const rawTokens = [
    ...String(couponCode || '').split(/[+,]/),
    ...String(additionalCouponCode || '').split(/[+,]/)
  ]
    .map((t) => String(t || '').trim().toUpperCase())
    .filter(Boolean);
  const uniqueTokens = Array.from(new Set(rawTokens));
  const isLegacyAutoCode = uniqueTokens.some((t) => LEGACY_REMOVED_AUTO_CODES.has(t));
  const explicitApp10Requested = uniqueTokens.includes('APP10');
  const extraTokens = uniqueTokens.filter((t) => t !== 'APP10' && !LEGACY_REMOVED_AUTO_CODES.has(t));

  let appCoupon = null;
  let appDiscount = 0;
  let promoCoupon = null;
  let promoDiscount = 0;
  let couponValid = true;
  let couponError = '';

  // 1. Always-on APP10 inside the Nutrolix Customer Android App (never applied on Website)
  if (explicitApp10Requested && !isAppOrder) {
    couponValid = false;
    couponError = 'Coupon "APP10" is valid only on the Nutrolix Android App.';
  } else if (isAppOrder && subtotal > 0) {
    const app10Match = adminCoupons.find((c) => c.code === 'APP10' && c.active !== false);
    if (app10Match && (app10Match.minOrder <= 0 || subtotal >= app10Match.minOrder)) {
      appCoupon = app10Match;
      appDiscount = computeSingleCouponDiscount(app10Match, subtotal);
    } else if (explicitApp10Requested) {
      couponValid = false;
      couponError = !app10Match
        ? 'Coupon "APP10" is invalid or no longer active.'
        : `Coupon "APP10" requires a minimum order value of ₹${app10Match.minOrder}.`;
    }
  }

  // 2. Optional Additional Admin Coupon (stackable with APP10 in Android App, standalone on Website)
  if (couponValid && extraTokens.length > 1) {
    couponValid = false;
    couponError = 'Only one additional promotional coupon can be applied per order.';
  } else if (couponValid && extraTokens.length === 1) {
    const extraCode = extraTokens[0];
    const match = adminCoupons.find((c) => c.code === extraCode && c.active !== false);
    if (!match) {
      couponValid = false;
      couponError = `Coupon "${extraCode}" is invalid or no longer active.`;
    } else if (match.appOnly && !isAppOrder) {
      couponValid = false;
      couponError = `Coupon "${match.code}" is valid only on the Nutrolix Android App.`;
    } else if (match.minOrder > 0 && subtotal < match.minOrder) {
      couponValid = false;
      couponError = `Coupon "${match.code}" requires a minimum order value of ₹${match.minOrder}.`;
    } else if (match.firstOrderOnly) {
      const hasIdentity = Boolean(normalizePhone(customerPhone) || normalizeEmail(customerEmail) || String(uid || '').trim());
      if (!hasIdentity) {
        couponValid = false;
        couponError = `Please log in with your mobile number to verify and apply "${match.code}".`;
      } else {
        const prior = await countCustomerPriorOrders({
          phone: customerPhone,
          email: customerEmail,
          uid,
          excludeOrderId
        });
        if (prior.hasPriorOrders) {
          couponValid = false;
          couponError = `Coupon "${match.code}" is valid only on your first order.`;
        }
      }
    }

    if (couponValid && match) {
      promoCoupon = match;
      promoDiscount = computeSingleCouponDiscount(match, subtotal);
    }
  }

  // Cap combined discount at subtotal so grandTotal never drops below 0
  const totalDiscount = Math.min(subtotal, Math.max(0, appDiscount + promoDiscount));
  const clampedPromoDiscount = Math.max(0, totalDiscount - appDiscount);
  const appliedCoupons = [appCoupon ? appCoupon.code : null, promoCoupon ? promoCoupon.code : null].filter(Boolean);
  const combinedCouponCode = appliedCoupons.length > 0 ? appliedCoupons.join(' + ') : null;

  const deliveryCalc = resolveDeliveryFeeForLocation(settings, {
    state,
    pincode,
    deliveryAddress,
    subtotal
  });
  const shipping = deliveryCalc.shipping;
  const basePayable = Math.max(0, Math.round((subtotal - totalDiscount + shipping) * 100) / 100);
  const pmLower = String(paymentMethod || '').trim().toLowerCase();
  const isCodPayment = Boolean(pmLower) && (pmLower.includes('cod') || pmLower.includes('cash')) && !pmLower.includes('payu') && !pmLower.includes('online');
  const configuredCodPct = Math.min(50, parseNonNegativeAmount(settings.codChargePercent, 5));
  const codCostPercent = isCodPayment ? configuredCodPct : 0;
  const codCost = (isCodPayment && basePayable > 0 && codCostPercent > 0)
    ? Math.round(basePayable * (codCostPercent / 100))
    : 0;
  const grandTotal = Math.max(0, Math.round((basePayable + codCost) * 100) / 100);

  return {
    subtotal,
    discount: totalDiscount,
    appDiscount,
    promoDiscount: clampedPromoDiscount,
    foodDiscount: 0,
    foodOfferType: null,
    shipping,
    shippingZone: deliveryCalc.shippingZone,
    isMaharashtra: deliveryCalc.isMaharashtra,
    appliedDeliveryFee: deliveryCalc.appliedDeliveryFee,
    maharashtraDeliveryFee: deliveryCalc.maharashtraDeliveryFee,
    allIndiaDeliveryFee: deliveryCalc.allIndiaDeliveryFee,
    freeDeliveryThreshold: deliveryCalc.freeThreshold,
    codCost,
    codCostPercent,
    grandTotal,
    couponCode: combinedCouponCode,
    appliedCoupon: promoCoupon || appCoupon || null,
    appCoupon,
    promoCoupon,
    appliedCoupons,
    couponValid,
    couponError,
    isLegacyAutoCode
  };
}

function makeTokenDocId(rawVal) {
  return crypto.createHash('sha1').update(String(rawVal || '')).digest('hex').slice(0, 24);
}

async function gatherCustomerTokens({ uid = '', customerPhone = '', customerEmail = '' }) {
  const tokensFile = path.join(PUBLIC_DIR, 'data', 'notification_tokens.json');
  let localTokens = safeReadJson(tokensFile, []);
  if (!Array.isArray(localTokens)) localTokens = [];

  const firestoreTokens = [];
  const cleanPhone = normalizePhone(customerPhone);
  const canonicalUid = nutrolixCore.canonicalCustomerUid(cleanPhone) || '';
  const candidateUids = Array.from(new Set([String(uid || '').trim(), canonicalUid].filter(Boolean)));

  // Read the customer's own token subcollection first. This is the durable
  // registration path for both FCM and Web Push; avoid scanning every user's
  // global token collections on each checkout.
  const scopedReads = [];
  for (const u of candidateUids) {
    for (const dbId of nutrolixCore.BOTH_DB_IDS) {
      scopedReads.push(
        nutrolixCore.firestoreListDocuments(`users/${u}/fcmTokens`, dbId)
          .then((docs) => docs.map((d) => {
            let subscription = d.subscription || null;
            if (!subscription && d.subscriptionJson) {
              try { subscription = JSON.parse(d.subscriptionJson); } catch (_) {}
            }
            return { ...d, subscription, uid: d.uid || u, _firestorePath: `users/${u}/fcmTokens/${d._docId}`, _dbId: dbId };
          }))
          .catch(() => [])
      );
    }
  }
  const scopedLists = await Promise.all(scopedReads);
  for (const list of scopedLists) firestoreTokens.push(...list);

  // Compatibility fallback for older Web Push registrations that predate
  // the user-scoped token subcollection. Use indexed equality queries rather
  // than downloading up to 800 documents from each global collection.
  if (firestoreTokens.length === 0) {
    const filters = [];
    if (canonicalUid) filters.push({ field: 'uid', value: canonicalUid });
    if (cleanPhone) filters.push({ field: 'customerPhone', value: cleanPhone });
    if (cleanPhone) filters.push({ field: 'phone', value: cleanPhone });
    const legacyReads = [];
    for (const col of ['notificationTokens', 'fcmTokens']) {
      for (const dbId of nutrolixCore.BOTH_DB_IDS) {
        for (const filter of filters) {
          const structuredQuery = {
            from: [{ collectionId: col }],
            where: {
              fieldFilter: {
                field: { fieldPath: filter.field },
                op: 'EQUAL',
                value: { stringValue: filter.value }
              }
            },
            limit: 100
          };
          legacyReads.push(
            nutrolixCore.firestoreRunQuery(structuredQuery, '', dbId)
              .then((docs) => docs.map((d) => {
                let subscription = d.subscription || null;
                if (!subscription && d.subscriptionJson) {
                  try { subscription = JSON.parse(d.subscriptionJson); } catch (_) {}
                }
                return { ...d, subscription, _firestorePath: `${col}/${d._docId}`, _dbId: dbId };
              }))
              .catch(() => [])
          );
        }
      }
    }
    const legacyLists = await Promise.all(legacyReads);
    for (const list of legacyLists) firestoreTokens.push(...list);
  } else if (canonicalUid || uid || cleanPhone) {
    // Also check top-level notificationTokens by canonical UID & customerPhone so Chrome Web Push
    // registrations are never masked when an Android APK token already exists.
    const uidTarget = canonicalUid || String(uid || '').trim();
    const tokenFilters = [];
    if (uidTarget) tokenFilters.push({ field: 'uid', value: uidTarget });
    if (cleanPhone) tokenFilters.push({ field: 'customerPhone', value: cleanPhone });
    const webTokenQueries = [];
    for (const filter of tokenFilters) {
      const q = {
        from: [{ collectionId: 'notificationTokens' }],
        where: {
          fieldFilter: {
            field: { fieldPath: filter.field },
            op: 'EQUAL',
            value: { stringValue: filter.value }
          }
        },
        limit: 50
      };
      for (const dbId of nutrolixCore.BOTH_DB_IDS) {
        webTokenQueries.push(
          nutrolixCore.firestoreRunQuery(q, '', dbId)
            .then((docs) => docs.map((d) => {
              let subscription = d.subscription || null;
              if (!subscription && d.subscriptionJson) {
                try { subscription = JSON.parse(d.subscriptionJson); } catch (_) {}
              }
              return { ...d, subscription, _firestorePath: `notificationTokens/${d._docId}`, _dbId: dbId };
            }))
            .catch(() => [])
        );
      }
    }
    const webTokenLists = await Promise.all(webTokenQueries);
    for (const list of webTokenLists) firestoreTokens.push(...list);
  }

  const allTokens = [...localTokens, ...firestoreTokens];
  const matched = nutrolixCore.matchCustomerTokens(allTokens, {
    uid: canonicalUid || uid,
    phone: cleanPhone,
    email: customerEmail
  });

  return { localTokens, firestoreTokens, matched, candidateUids, canonicalUid, tokensFile };
}
async function pruneDeadNotificationTargets(deadEndpoints, deadFcmTokens, deadDocPaths = []) {
  const tokensFile = path.join(PUBLIC_DIR, 'data', 'notification_tokens.json');
  let localTokens = safeReadJson(tokensFile, []);
  if (!Array.isArray(localTokens)) localTokens = [];

  if (deadEndpoints.length > 0 || deadFcmTokens.length > 0) {
    localTokens = localTokens.filter((t) => {
      const ep = (t.subscription && t.subscription.endpoint) || t.endpoint;
      const ft = t.fcmToken || t.token;
      if (ep && deadEndpoints.includes(ep)) return false;
      if (ft && deadFcmTokens.includes(ft)) return false;
      return true;
    });
    safeWriteJson(tokensFile, localTokens);

    for (const rawDead of [...deadEndpoints, ...deadFcmTokens]) {
      const docId = makeTokenDocId(rawDead);
      try {
        await Promise.all([
          nutrolixCore.firestoreDeleteBothDbs(`notificationTokens/${docId}`),
          nutrolixCore.firestoreDeleteBothDbs(`fcmTokens/${docId}`),
          nutrolixCore.firestoreDeleteBothDbs(`adminTokens/${docId}`)
        ]);
      } catch (_) {}
    }
  }

  for (const deadDoc of deadDocPaths) {
    if (deadDoc && deadDoc.path) {
      try {
        await nutrolixCore.firestoreDeleteDocument(deadDoc.path, deadDoc.dbId || nutrolixCore.DEFAULT_DB_ID);
      } catch (_) {}
    }
  }
}

async function dispatchPushToCustomer(arg1, customerEmailArg, orderIdArg, titleArg, messageArg) {
  const opts = (arg1 && typeof arg1 === 'object')
    ? arg1
    : {
        uid: '',
        customerPhone: arg1,
        customerEmail: customerEmailArg,
        orderId: orderIdArg,
        status: '',
        title: titleArg,
        message: messageArg,
        dedupKey: '',
        force: false
      };

  const cleanPhone = normalizePhone(opts.customerPhone || '');
  const resolvedUid = nutrolixCore.canonicalCustomerUid(cleanPhone) || String(opts.uid || '').trim();
  const customerEmail = normalizeEmail(opts.customerEmail || '');
  const orderId = String(opts.orderId || '').trim();
  const status = String(opts.status || '').trim();
  const title = opts.title || 'Nutrolix Order Update';
  const message = opts.message || '';
  const dedupKey = opts.dedupKey ? String(opts.dedupKey).trim() : '';
  const force = Boolean(opts.force);

  const logFile = path.join(PUBLIC_DIR, 'data', 'notifications_log.json');
  let logs = safeReadJson(logFile, []);
  if (!Array.isArray(logs)) logs = [];

  if (dedupKey && !force) {
    const alreadyLogged = logs.find(l => l.dedupKey === dedupKey || l.id === dedupKey);
    if (alreadyLogged) {
      return { ...alreadyLogged, deduplicated: true };
    }
    const existingDedup = await nutrolixCore.firestoreGetFirstAvailable(`notificationDedups/${dedupKey}`);
    if (existingDedup) {
      return {
        id: dedupKey,
        dedupKey,
        orderId: orderId || null,
        status,
        title,
        message,
        deduplicated: true,
        timestamp: existingDedup.timestamp || new Date().toISOString()
      };
    }
  }

  const { matched: rawMatchingTokens, firestoreTokens } = await gatherCustomerTokens({
    uid: resolvedUid,
    customerPhone: cleanPhone,
    customerEmail
  });
  const matchingTokens = nutrolixCore.deduplicatePushTargets(rawMatchingTokens);

  const targetUrl = orderId ? `/orders.html?orderId=${encodeURIComponent(orderId)}` : '/orders.html';
  const payloadStr = JSON.stringify({
    title,
    body: message,
    orderId,
    status,
    url: targetUrl,
    dedupKey
  });

  const deliveryAttempts = [];
  const deadEndpoints = [];
  const deadFcmTokens = [];
  const deadFirestoreDocs = [];

  await Promise.all(matchingTokens.map(async (tokenRec) => {
    const fcmTok = tokenRec.fcmToken || ((!tokenRec.subscription || !tokenRec.subscription.endpoint) && tokenRec.token && !String(tokenRec.token).startsWith('http') ? tokenRec.token : '');
    const tasks = [];
    if (fcmTok) {
      tasks.push((async () => {
        try {
          const fcmRes = await nutrolixCore.sendFcmV1Message(fcmTok, {
            title,
            body: message,
            orderId,
            url: targetUrl,
            channelId: 'nutrolix_orders_channel_v3',
            data: {
              type: 'ORDER_UPDATE',
              status: status || '',
              dedupKey: dedupKey || ''
            }
          });
          deliveryAttempts.push(customerSync.classifyDeliveryAttempt({
            channel: 'fcm_v1',
            targetId: fcmTok,
            sent: Boolean(fcmRes.sent),
            permanentFailure: Boolean(fcmRes.permanentFailure),
            statusCode: Number(fcmRes.statusCode || (fcmRes.sent ? 200 : 0)),
            detail: fcmRes.status || fcmRes.error || ''
          }));
          if (fcmRes.permanentFailure) {
            deadFcmTokens.push(fcmTok);
            firestoreTokens
              .filter((ft) => (ft.fcmToken || ft.token) === fcmTok && ft._firestorePath)
              .forEach((ft) => deadFirestoreDocs.push({ path: ft._firestorePath, dbId: ft._dbId }));
          }
        } catch (err) {
          deliveryAttempts.push(customerSync.classifyDeliveryAttempt({
            channel: 'fcm_v1',
            targetId: fcmTok,
            sent: false,
            detail: 'FAILED: ' + err.message
          }));
        }
      })());
    }

    const sub = tokenRec.subscription && tokenRec.subscription.endpoint
      ? tokenRec.subscription
      : (tokenRec.endpoint && tokenRec.keys ? { endpoint: tokenRec.endpoint, keys: tokenRec.keys } : null);

    if (sub && sub.endpoint) {
      tasks.push((async () => {
        if (!webpush) {
          deliveryAttempts.push(customerSync.classifyDeliveryAttempt({
            channel: 'web_push',
            targetId: sub.endpoint,
            sent: false,
            detail: 'WEBPUSH_UNAVAILABLE'
          }));
          return;
        }
        try {
          const wpRes = await webpush.sendNotification(sub, payloadStr, { TTL: 86400, urgency: 'high' });
          const statusCode = (wpRes && wpRes.statusCode) || 201;
          deliveryAttempts.push(customerSync.classifyDeliveryAttempt({
            channel: 'web_push',
            targetId: sub.endpoint,
            accepted: true,
            statusCode,
            detail: `PUSH_SERVICE_ACCEPTED_${statusCode}`
          }));
        } catch (err) {
          const code = Number(err.statusCode || 0);
          const isGone = code === 410 || code === 404 || code === 401 || code === 403;
          if (isGone) {
            deadEndpoints.push(sub.endpoint);
            firestoreTokens
              .filter((ft) => (ft.endpoint || (ft.subscription && ft.subscription.endpoint)) === sub.endpoint && ft._firestorePath)
              .forEach((ft) => deadFirestoreDocs.push({ path: ft._firestorePath, dbId: ft._dbId }));
          }
          deliveryAttempts.push(customerSync.classifyDeliveryAttempt({
            channel: 'web_push',
            targetId: sub.endpoint,
            sent: false,
            permanentFailure: isGone,
            statusCode: code,
            detail: isGone ? 'EXPIRED_SUBSCRIPTION_REMOVED' : ('FAILED: ' + err.message)
          }));
        }
      })());
    }
    await Promise.all(tasks);
  }));
  if (deliveryAttempts.length === 0) {
    deliveryAttempts.push(customerSync.classifyDeliveryAttempt({
      channel: 'in_app_inbox',
      targetId: resolvedUid || cleanPhone,
      accepted: Boolean(resolvedUid || cleanPhone),
      detail: 'NO_TOKENS_REGISTERED_INBOX_ONLY'
    }));
  }

  await pruneDeadNotificationTargets(deadEndpoints, deadFcmTokens, deadFirestoreDocs);

  const notifId = dedupKey || ('notif_' + Date.now() + '_' + crypto.randomBytes(3).toString('hex'));
  const nowIso = new Date().toISOString();
  const logEntry = {
    id: notifId,
    dedupKey: dedupKey || notifId,
    uid: resolvedUid || '',
    orderId: orderId || null,
    status: status || '',
    type: 'ORDER_UPDATE',
    title,
    message,
    customerPhone: cleanPhone,
    customerEmail,
    url: targetUrl,
    read: false,
    timestamp: nowIso,
    targetedDevices: matchingTokens.length,
    deliveryStatus: deliveryAttempts
  };

  logs.unshift(logEntry);
  safeWriteJson(logFile, logs.slice(0, 250));

  try {
    const persistenceTasks = [];
    if (dedupKey) {
      persistenceTasks.push(
        nutrolixCore.firestorePatchBothDbs(`notificationDedups/${dedupKey}`, {
          dedupKey,
          orderId,
          status,
          uid: resolvedUid,
          timestamp: nowIso
        })
      );
    }
    persistenceTasks.push(
      nutrolixCore.firestorePatchBothDbs(`notificationDeliveries/${notifId}`, {
        id: notifId,
        orderId,
        status,
        uid: resolvedUid,
        targetedDevices: matchingTokens.length,
        attemptsJson: JSON.stringify(deliveryAttempts),
        timestamp: nowIso
      })
    );
    if (resolvedUid) {
      invalidateUserNotifCache(resolvedUid);
      persistenceTasks.push(
        nutrolixCore.firestorePatchBothDbs(`users/${resolvedUid}/notifications/${notifId}`, {
          id: notifId,
          dedupKey: dedupKey || notifId,
          uid: resolvedUid,
          orderId: String(orderId || ''),
          status: String(status || ''),
          type: 'ORDER_UPDATE',
          title,
          message,
          url: targetUrl,
          read: false,
          timestamp: nowIso
        })
      );
    }
    await Promise.all(persistenceTasks);
  } catch (_) {}

  return logEntry;
}

const adminNotifiedOrderIds = new Set();
function markAdminOrderNotified(orderId) {
  const id = String(orderId || '').trim();
  if (!id) return;
  adminNotifiedOrderIds.add(id);
  if (adminNotifiedOrderIds.size > 500) {
    const firstKey = adminNotifiedOrderIds.values().next().value;
    if (firstKey) adminNotifiedOrderIds.delete(firstKey);
  }
}

async function dispatchPushToAdmins({ orderId = '', title = '', message = '', total = 0, customerName = '', customerPhone = '', paymentMethod = '', orderSource = '' } = {}) {
  const tokensFile = path.join(PUBLIC_DIR, 'data', 'notification_tokens.json');
  const localTokens = safeReadJson(tokensFile, []);
  const candidates = [];
  if (Array.isArray(localTokens)) {
    localTokens
      .filter((t) => t && (t.role === 'admin' || String(t.platform || '').includes('admin')))
      .forEach((t) => candidates.push(t));
  }
  try {
    const [defDocs, namedDocs] = await Promise.all([
      nutrolixCore.firestoreListAllDocuments('adminTokens', nutrolixCore.DEFAULT_DB_ID, 200),
      nutrolixCore.firestoreListAllDocuments('adminTokens', nutrolixCore.NAMED_DB_ID, 200)
    ]);
    for (const d of [...defDocs.docs, ...namedDocs.docs]) {
      if (!d) continue;
      let parsedSub = d.subscription || null;
      if (!parsedSub && d.subscriptionJson) {
        try { parsedSub = JSON.parse(d.subscriptionJson); } catch (_) {}
      }
      if (d.fcmToken || d.token || (parsedSub && parsedSub.endpoint)) {
        candidates.push({
          ...d,
          subscription: parsedSub,
          _firestorePath: `adminTokens/${d._docId}`
        });
      }
    }
  } catch (_) {}

  const seenFcm = new Set();
  const seenEndpoints = new Set();
  const attempts = [];
  const deadFcm = [];
  const deadEndpoints = [];
  const sourceTag = orderSource ? ` via ${orderSource}` : '';
  const finalTitle = title || `New Order #${orderId}${sourceTag}!`;
  const finalBody = message || `${customerName || 'Customer'} placed an order of ₹${Number(total || 0).toFixed(0)}${sourceTag}.`;
  const webPushPayloadStr = JSON.stringify({
    title: finalTitle,
    body: finalBody,
    orderId: String(orderId || ''),
    orderSource: String(orderSource || ''),
    type: 'ADMIN_NEW_ORDER',
    role: 'admin',
    url: '/admin.html'
  });

  await Promise.all(candidates.map(async (rec) => {
    const sub = (rec.subscription && rec.subscription.endpoint)
      ? rec.subscription
      : (rec.endpoint && rec.keys ? { endpoint: rec.endpoint, keys: rec.keys } : null);
    const fcmTok = rec.fcmToken || ((!sub || !sub.endpoint) && rec.token && !String(rec.token).startsWith('http') ? rec.token : '');
    const isWebTarget = String(rec.platform || '').toLowerCase().includes('web');

    if (fcmTok && !seenFcm.has(fcmTok)) {
      seenFcm.add(fcmTok);
      try {
        const fcmRes = await nutrolixCore.sendFcmV1Message(fcmTok, {
          title: finalTitle,
          body: finalBody,
          orderId,
          url: '/admin.html',
          channelId: 'nutrolix_admin_orders_channel_v4',
          dataOnlyAndroid: !isWebTarget,
          data: {
            type: 'ADMIN_NEW_ORDER',
            role: 'admin',
            orderId: String(orderId || ''),
            orderNumber: String(orderId || ''),
            customerName: String(customerName || 'Customer'),
            customerPhone: String(customerPhone || ''),
            paymentMethod: String(paymentMethod || 'Online'),
            total: String(Number(total || 0)),
            title: finalTitle,
            body: finalBody
          }
        });
        attempts.push(customerSync.classifyDeliveryAttempt({
          channel: 'admin_fcm_v1',
          targetId: fcmTok,
          sent: Boolean(fcmRes.sent),
          permanentFailure: Boolean(fcmRes.permanentFailure),
          statusCode: Number(fcmRes.statusCode || (fcmRes.sent ? 200 : 0)),
          detail: fcmRes.status || ''
        }));
        if (fcmRes.permanentFailure) deadFcm.push(fcmTok);
      } catch (err) {
        attempts.push(customerSync.classifyDeliveryAttempt({
          channel: 'admin_fcm_v1',
          targetId: fcmTok,
          sent: false,
          detail: 'FAILED: ' + err.message
        }));
      }
    }

    if (webpush && sub && sub.endpoint && !seenEndpoints.has(sub.endpoint)) {
      seenEndpoints.add(sub.endpoint);
      try {
        const wpRes = await webpush.sendNotification(sub, webPushPayloadStr, { TTL: 86400, urgency: 'high' });
        const statusCode = (wpRes && wpRes.statusCode) || 201;
        attempts.push(customerSync.classifyDeliveryAttempt({
          channel: 'admin_web_push',
          targetId: sub.endpoint,
          accepted: true,
          statusCode,
          detail: `PUSH_SERVICE_ACCEPTED_${statusCode}`
        }));
      } catch (err) {
        const code = Number(err.statusCode || 0);
        const isGone = code === 410 || code === 404;
        if (isGone) deadEndpoints.push(sub.endpoint);
        attempts.push(customerSync.classifyDeliveryAttempt({
          channel: 'admin_web_push',
          targetId: sub.endpoint,
          sent: false,
          permanentFailure: isGone,
          statusCode: code,
          detail: isGone ? 'EXPIRED_SUBSCRIPTION_REMOVED' : ('FAILED: ' + err.message)
        }));
      }
    }
  }));

  if (deadFcm.length > 0 || deadEndpoints.length > 0) {
    await pruneDeadNotificationTargets(deadEndpoints, deadFcm, []);
  }
  return attempts;
}

// Broadcast cross-device STOP_RING command to all registered Admin devices so tapping/silencing on one phone silences every phone instantly!
async function dispatchSilenceToAdmins({ orderId = '', silencedOrderIds = [], silencedAt = Date.now(), senderDeviceId = '', reason = 'admin_acknowledged' } = {}) {
  const tokensFile = path.join(PUBLIC_DIR, 'data', 'notification_tokens.json');
  const localTokens = safeReadJson(tokensFile, []);
  const candidates = [];
  if (Array.isArray(localTokens)) {
    localTokens
      .filter((t) => t && (t.role === 'admin' || String(t.platform || '').includes('admin')))
      .forEach((t) => candidates.push(t));
  }
  try {
    const [defDocs, namedDocs] = await Promise.all([
      nutrolixCore.firestoreListAllDocuments('adminTokens', nutrolixCore.DEFAULT_DB_ID, 200),
      nutrolixCore.firestoreListAllDocuments('adminTokens', nutrolixCore.NAMED_DB_ID, 200)
    ]);
    for (const d of [...defDocs.docs, ...namedDocs.docs]) {
      if (!d) continue;
      if (d.fcmToken || d.token) {
        candidates.push(d);
      }
    }
  } catch (_) {}

  const seenFcm = new Set();
  const deadFcm = [];
  let sentCount = 0;
  const cleanSender = String(senderDeviceId || '').trim();
  const silencedCsv = Array.isArray(silencedOrderIds)
    ? silencedOrderIds.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 25).join(',')
    : '';

  await Promise.all(candidates.map(async (rec) => {
    const fcmTok = rec.fcmToken || (rec.token && !String(rec.token).startsWith('http') ? rec.token : '');
    if (!fcmTok || seenFcm.has(fcmTok)) return;
    if (cleanSender && rec.deviceId && String(rec.deviceId).trim() === cleanSender) return;
    seenFcm.add(fcmTok);
    try {
      const fcmRes = await nutrolixCore.sendFcmV1Message(fcmTok, {
        orderId: String(orderId || ''),
        dataOnlyAndroid: true,
        data: {
          type: 'ADMIN_SILENCE_RING',
          action: 'STOP_RING',
          role: 'admin',
          orderId: String(orderId || ''),
          silencedOrderIds: silencedCsv,
          silencedAt: String(Number(silencedAt) || Date.now()),
          senderDeviceId: cleanSender,
          reason: String(reason || 'admin_acknowledged')
        }
      });
      if (fcmRes && fcmRes.sent) sentCount++;
      if (fcmRes && fcmRes.permanentFailure) deadFcm.push(fcmTok);
    } catch (_) {}
  }));

  if (deadFcm.length > 0) {
    await pruneDeadNotificationTargets([], deadFcm, []).catch(() => {});
  }
  return { sentCount, targetCount: seenFcm.size };
}

async function persistAndBroadcastAdminSilence({ orderId = '', extraOrderIds = [], senderDeviceId = '', reason = 'admin_acknowledged', silencedAt = Date.now() } = {}) {
  const ts = Number(silencedAt) > 0 ? Number(silencedAt) : Date.now();
  const cleanOrderId = String(orderId || '').trim().slice(0, 64);
  const allSilencedIds = collectActiveOrderIdsForSilence(cleanOrderId, extraOrderIds);
  const resolvedPrimaryId = cleanOrderId || allSilencedIds[0] || '';

  recordAdminRingSilenceLocal(resolvedPrimaryId, ts, allSilencedIds);

  const silencePayload = {
    key: 'admin_ring_silence',
    lastSilencedAt: ADMIN_RING_SILENCE_STATE.lastSilencedAt,
    lastSilencedOrderId: ADMIN_RING_SILENCE_STATE.lastSilencedOrderId || resolvedPrimaryId || '',
    silencedOrderIdsJson: JSON.stringify(ADMIN_RING_SILENCE_STATE.silencedOrderIds.slice(0, 40)),
    lastReason: String(reason || 'admin_acknowledged').slice(0, 64),
    senderDeviceId: String(senderDeviceId || '').slice(0, 128),
    updatedAt: new Date(ts).toISOString(),
    updatedAtMillis: ts
  };

  const [pushRes] = await Promise.all([
    Promise.race([
      dispatchSilenceToAdmins({
        orderId: resolvedPrimaryId,
        silencedOrderIds: ADMIN_RING_SILENCE_STATE.silencedOrderIds,
        silencedAt: ts,
        senderDeviceId,
        reason
      }).catch((err) => ({ sentCount: 0, error: err.message })),
      new Promise((resolve) => setTimeout(() => resolve({ sentCount: 0, timedOut: true }), 3500))
    ]),
    nutrolixCore.firestorePatchBothDbs('catalogStore/admin_ring_silence', silencePayload).catch(() => null),
    nutrolixCore.firestorePatchBothDbs('catalogStore/latest_orders_feed', {
      lastSilencedAt: ADMIN_RING_SILENCE_STATE.lastSilencedAt,
      lastSilencedOrderId: ADMIN_RING_SILENCE_STATE.lastSilencedOrderId || resolvedPrimaryId || '',
      silencedOrderIdsJson: JSON.stringify(ADMIN_RING_SILENCE_STATE.silencedOrderIds.slice(0, 40)),
      updatedAtMillis: ts
    }).catch(() => null)
  ]);

  return {
    orderId: resolvedPrimaryId,
    silencedAt: ADMIN_RING_SILENCE_STATE.lastSilencedAt,
    silencedOrderIds: ADMIN_RING_SILENCE_STATE.silencedOrderIds,
    broadcast: pushRes
  };
}


// Known Additives & Preservatives Knowledge Base (INS/E codes with plain-language functions & safety notes)
const ADDITIVE_KNOWLEDGE_BASE = {
  '211': { name: 'Sodium Benzoate (INS 211)', function: 'Antimicrobial Preservative', safetyNote: 'Inhibits yeast and bacteria growth in acidic foods. In combination with Vitamin C (ascorbic acid), can form trace benzene under heat/light. Safe in standard regulatory limits.', risk: 'Moderate' },
  '202': { name: 'Potassium Sorbate (INS 202)', function: 'Antifungal Preservative', safetyNote: 'Widely used preservative that metabolizes into water and CO2. Generally considered very safe with low allergenicity.', risk: 'Low' },
  '330': { name: 'Citric Acid (INS 330)', function: 'Acidity Regulator & Antioxidant', safetyNote: 'Naturally found in citrus fruits; biologically normal and safe. Used to regulate pH and enhance tart flavor.', risk: 'Very Low' },
  '621': { name: 'Monosodium Glutamate / MSG (INS 621)', function: 'Flavor Enhancer (Umami)', safetyNote: 'Sodium salt of glutamic acid, an amino acid. Recognized as safe by FDA/FSSAI/WHO. Sensitive individuals may report mild temporary headaches if consumed in excessive amounts on an empty stomach.', risk: 'Low-Moderate' },
  '150d': { name: 'Caramel Color IV (INS 150d / Ammonia Sulphite)', function: 'Synthetic Coloring Agent', safetyNote: 'Produced using ammonium and sulphite compounds. Contains 4-MEI byproduct. Excessive daily intake of dark sodas with 150d is discouraged by health authorities.', risk: 'Moderate-High' },
  '282': { name: 'Calcium Propionate (INS 282)', function: 'Mold Inhibitor in Baked Goods', safetyNote: 'Prevents fungal spoilage in packaged bread and baked items. Safe at authorized levels; rare reports of mild headaches in children with sensitive metabolism.', risk: 'Low' },
  '471': { name: 'Mono- and Di-glycerides of Fatty Acids (INS 471)', function: 'Emulsifier & Texture Stabilizer', safetyNote: 'Blends fats and water together. May contain trace trans fats not declared on labels. Common marker of ultra-processed industrial food.', risk: 'Moderate' },
  '551': { name: 'Silicon Dioxide (INS 551)', function: 'Anti-caking Agent', safetyNote: 'Prevents powdered mixes and salts from clumping. Insoluble and passes through the digestive tract largely unabsorbed.', risk: 'Low' },
  '955': { name: 'Sucralose (INS 955)', function: 'High-Intensity Artificial Sweetener', safetyNote: 'Zero-calorie chlorinated sugar derivative ~600x sweeter than sugar. Safe in moderate amounts; emerging research investigates potential gut microbiome alterations with high chronic intake.', risk: 'Moderate' },
  '960': { name: 'Steviol Glycosides (INS 960 / Stevia)', function: 'Natural Plant Sweetener', safetyNote: 'Extracted from Stevia rebaudiana leaves. Zero calories and does not spike blood glucose. Generally considered safe.', risk: 'Low' },
  '322': { name: 'Lecithins (INS 322 / Soy/Sunflower Lecithin)', function: 'Natural Emulsifier', safetyNote: 'Essential phospholipid found in eggs and soybeans. Beneficial for brain and cell membranes. Check source for soy allergies.', risk: 'Very Low' },
  '220': { name: 'Sulphur Dioxide (INS 220)', function: 'Preservative & Bleaching Agent', safetyNote: 'Used in dried fruits and juices. Can trigger severe bronchospasms in individuals with asthma or sulphite allergies.', risk: 'Moderate-High' },
  '250': { name: 'Sodium Nitrite (INS 250)', function: 'Color Fixative & Curing Preservative', safetyNote: 'Inhibits Clostridium botulinum in processed meats. Can react with secondary amines during high-heat frying to form nitrosamines, linked to colorectal health risks.', risk: 'High' },
  '412': { name: 'Guar Gum (INS 412)', function: 'Natural Thickener & Soluble Fiber', safetyNote: 'Derived from guar beans. Safe natural dietary fiber, helps create smooth viscosity without synthetic additives.', risk: 'Very Low' },
  '415': { name: 'Xanthan Gum (INS 415)', function: 'Stabilizer & Thickening Agent', safetyNote: 'Fermented carbohydrate polysaccharide. Non-toxic and safe; large quantities may have a mild laxative effect.', risk: 'Low' }
};

// Evidence-Based Food Quality Scoring Algorithm
function computeNutritionalScore(nutrients, ingredientsText, additivesList, expStatus) {
  let score = 70; // baseline neutral

  // 1. Overall Nutrition (0-100)
  let nutritionScore = 70;
  const cal = nutrients.calories || 0;
  const prot = nutrients.protein || 0;
  const carbs = nutrients.carbs || 0;
  const totSugar = nutrients.totalSugar || 0;
  const addSugar = nutrients.addedSugar || 0;
  const satFat = nutrients.saturatedFat || 0;
  const transFat = nutrients.transFat || 0;
  const sodium = nutrients.sodium || 0;
  const fiber = nutrients.dietaryFiber || 0;

  // Positive nutrient credits
  if (prot >= 15) nutritionScore += 12;
  else if (prot >= 8) nutritionScore += 7;
  else if (prot >= 4) nutritionScore += 3;

  if (fiber >= 6) nutritionScore += 12;
  else if (fiber >= 3) nutritionScore += 6;

  // Negative nutrient penalties
  if (addSugar > 20 || totSugar > 25) nutritionScore -= 20;
  else if (addSugar > 10 || totSugar > 15) nutritionScore -= 12;
  else if (addSugar > 5 || totSugar > 8) nutritionScore -= 5;

  if (satFat > 7) nutritionScore -= 12;
  else if (satFat > 3) nutritionScore -= 6;

  if (transFat > 0.2) nutritionScore -= 18;

  if (sodium > 600) nutritionScore -= 14;
  else if (sodium > 400) nutritionScore -= 8;

  nutritionScore = Math.max(10, Math.min(100, Math.round(nutritionScore)));

  // 2. Ingredient Quality (0-100)
  let ingredientScore = 75;
  const ingLower = (ingredientsText || '').toLowerCase();

  const wholeGood = ['whole wheat', 'rolled oats', 'almonds', 'walnuts', 'chia seeds', 'flaxseed', 'quinoa', 'lentils', 'spinach', 'extra virgin olive oil', 'milk', 'cocoa beans', 'chickpeas', 'millet', 'ragi'];
  const refinedBad = ['palm oil', 'palmolein', 'hydrogenated', 'high fructose corn syrup', 'invert sugar syrup', 'maltodextrin', 'refined wheat flour', 'maida', 'artificial flavor', 'modified starch'];

  let goodCount = 0;
  wholeGood.forEach(item => {
    if (ingLower.includes(item)) goodCount++;
  });
  ingredientScore += Math.min(20, goodCount * 6);

  let badCount = 0;
  refinedBad.forEach(item => {
    if (ingLower.includes(item)) badCount++;
  });
  ingredientScore -= Math.min(40, badCount * 10);

  // Check order of ingredients: if first 2 ingredients are sugar or refined flour/oil
  const tokens = ingLower.split(/[,;\n()]+/).map(s => s.trim()).filter(Boolean);
  if (tokens.length > 0) {
    const firstTwo = tokens.slice(0, 2).join(' ');
    if (firstTwo.includes('sugar') || firstTwo.includes('syrup') || firstTwo.includes('palm') || firstTwo.includes('maida') || firstTwo.includes('refined wheat')) {
      ingredientScore -= 12;
    }
  }

  ingredientScore = Math.max(10, Math.min(100, Math.round(ingredientScore)));

  // 3. Sugar & Fat Profile (0-100)
  let sugarFatScore = 80;
  if (addSugar > 25) sugarFatScore -= 35;
  else if (addSugar > 15) sugarFatScore -= 22;
  else if (addSugar > 5) sugarFatScore -= 10;
  else if (addSugar === 0 && totSugar < 5) sugarFatScore += 10;

  if (satFat > 10) sugarFatScore -= 25;
  else if (satFat > 5) sugarFatScore -= 15;

  if (transFat > 0.1) sugarFatScore -= 20;
  sugarFatScore = Math.max(5, Math.min(100, Math.round(sugarFatScore)));

  // 4. Additives & Preservatives (0-100)
  let additivesScore = 90;
  if (additivesList && additivesList.length > 0) {
    additivesList.forEach(add => {
      if (add.risk === 'High') additivesScore -= 18;
      else if (add.risk === 'Moderate-High') additivesScore -= 12;
      else if (add.risk === 'Moderate') additivesScore -= 7;
      else if (add.risk === 'Low-Moderate') additivesScore -= 4;
      else additivesScore -= 2;
    });
  }
  additivesScore = Math.max(15, Math.min(100, Math.round(additivesScore)));

  // 5. Label Completeness (0-100)
  let completenessScore = 60;
  if (nutrients.calories > 0) completenessScore += 8;
  if (nutrients.protein > 0) completenessScore += 8;
  if (nutrients.carbs > 0) completenessScore += 8;
  if (nutrients.totalSugar >= 0) completenessScore += 8;
  if (nutrients.saturatedFat >= 0) completenessScore += 6;
  if (nutrients.sodium >= 0) completenessScore += 6;
  if (nutrients.dietaryFiber >= 0) completenessScore += 6;
  if (ingredientsText && ingredientsText.length > 20) completenessScore += 10;
  completenessScore = Math.min(100, Math.max(20, Math.round(completenessScore)));

  // Overall Weighted Score
  let overallScore = Math.round(
    (nutritionScore * 0.35) +
    (ingredientScore * 0.25) +
    (sugarFatScore * 0.20) +
    (additivesScore * 0.15) +
    (completenessScore * 0.05)
  );

  // Severe safety penalty if expired
  if (expStatus && expStatus.isExpired) {
    overallScore = Math.min(overallScore, 20);
  }

  // Processing Level Determination
  let processingLevel = "Processed";
  if (badCount >= 2 || (additivesList && additivesList.length >= 3) || ingLower.includes('maltodextrin') || ingLower.includes('high fructose')) {
    processingLevel = "Ultra-Processed (NOVA 4)";
  } else if (badCount === 0 && (!additivesList || additivesList.length <= 1) && goodCount >= 2) {
    processingLevel = "Minimally Processed (NOVA 1-2)";
  }

  // Recommendation Category
  let recommendation = "Okay in Moderation";
  let recommendationRationale = "";

  if (expStatus && expStatus.isExpired) {
    recommendation = "Do Not Consume if Expired or Unsafe";
    recommendationRationale = `The product passed its expiration date (${expStatus.expDate || 'Expired'}). Microbial growth and chemical degradation make it unsafe for consumption.`;
  } else if (overallScore >= 75) {
    recommendation = "Good Choice";
    recommendationRationale = "High nutritional density with favorable macro balance, wholesome primary ingredients, and minimal controversial additives. Suitable for regular healthy dietary plans.";
  } else if (overallScore >= 50) {
    recommendation = "Okay in Moderation";
    recommendationRationale = "Moderate nutritional profile. Enjoy occasionally while keeping serving sizes in check due to modest sugar, sodium, or refined components.";
  } else {
    recommendation = "Choose a Healthier Alternative";
    recommendationRationale = "Contains elevated added sugars, refined fats, sodium, or multiple ultra-processed additives. Consider substituting with whole foods or lower-sodium/low-sugar alternatives.";
  }

  return {
    overallScore,
    scoreBreakdown: {
      nutrition: nutritionScore,
      ingredientQuality: ingredientScore,
      sugarFatProfile: sugarFatScore,
      additives: additivesScore,
      completeness: completenessScore
    },
    processingLevel,
    recommendation,
    recommendationRationale
  };
}

// Helper to parse dates and calculate product age and expiry status
function parseExpiryDates(text) {
  const result = {
    mfgDate: null,
    expDate: null,
    bestBefore: null,
    ageMonths: null,
    isExpired: false,
    isNearExpiry: false,
    statusText: 'Date could not be verified from packaging',
    warning: null
  };

  if (!text) return result;

  const dateRegex = /\b(\d{1,2}[-\/.]\d{1,2}[-\/.](?:20)?\d{2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(?:20)?\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(?:20)?\d{2})\b/gi;
  const matches = text.match(dateRegex);

  // Look for contextual keywords
  const mfgMatch = text.match(/(?:mfg|pkd|packed|mfd|manufactured)[\s.:]*([^\n,;]+)/i);
  if (mfgMatch) result.mfgDate = mfgMatch[1].trim().substring(0, 20);

  const expMatch = text.match(/(?:exp|expiry|use\s*by|best\s*before)[\s.:]*([^\n,;]+)/i);
  if (expMatch) result.expDate = expMatch[1].trim().substring(0, 20);

  if (!result.mfgDate && matches && matches[0]) result.mfgDate = matches[0];
  if (!result.expDate && matches && matches[1]) result.expDate = matches[1];

  // Try parsing expDate into Date
  if (result.expDate) {
    try {
      const parsedExp = new Date(Date.parse(result.expDate.replace(/[-.]/g, '/')));
      if (!isNaN(parsedExp.getTime())) {
        const now = new Date();
        const diffMs = parsedExp.getTime() - now.getTime();
        const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

        if (diffDays < 0) {
          result.isExpired = true;
          result.statusText = `EXPIRED (${Math.abs(diffDays)} days ago)`;
          result.warning = `⚠️ Critical: This product expired on ${result.expDate}. Consuming expired packaged food may pose microbial or chemical risks.`;
        } else if (diffDays <= 30) {
          result.isNearExpiry = true;
          result.statusText = `Near Expiry (${diffDays} days remaining)`;
          result.warning = `⚠️ Warning: Best before date is approaching (${diffDays} days remaining). Consume promptly.`;
        } else {
          result.statusText = `Fresh & Within Shelf Life (${diffDays} days remaining)`;
        }
      }
    } catch (e) {
      // Date parse fallback
    }
  }

  return result;
}

// Extract Additives from text
function detectAdditivesFromText(ingredientsText) {
  const detected = [];
  if (!ingredientsText) return detected;

  const insRegex = /(?:ins|e)[-\s]*([0-9]{3,4}[a-z]?)/gi;
  let match;
  while ((match = insRegex.exec(ingredientsText)) !== null) {
    const code = match[1].toLowerCase();
    const cleanCode = code.replace(/[^0-9a-z]/g, '');
    const numOnly = cleanCode.replace(/[a-z]/g, '');

    const info = ADDITIVE_KNOWLEDGE_BASE[cleanCode] || ADDITIVE_KNOWLEDGE_BASE[numOnly] || {
      name: `Additive (INS ${match[1].toUpperCase()})`,
      function: 'Food Processing / Stabilizing Additive',
      safetyNote: 'Regulatory approved food additive. Common standard additive in packaged formulations.',
      risk: 'Low-Moderate'
    };

    if (!detected.some(d => d.name === info.name)) {
      detected.push({
        code: match[1].toUpperCase(),
        ...info
      });
    }
  }

  // Also check common named additives
  const commonNames = [
    { key: 'sodium benzoate', code: '211' },
    { key: 'potassium sorbate', code: '202' },
    { key: 'citric acid', code: '330' },
    { key: 'monosodium glutamate', code: '621' },
    { key: 'msg', code: '621' },
    { key: 'caramel color', code: '150d' },
    { key: 'sucralose', code: '955' },
    { key: 'stevia', code: '960' },
    { key: 'lecithin', code: '322' },
    { key: 'guar gum', code: '412' },
    { key: 'xanthan gum', code: '415' }
  ];

  const lower = ingredientsText.toLowerCase();
  commonNames.forEach(item => {
    if (lower.includes(item.key) && !detected.some(d => d.code === item.code)) {
      const info = ADDITIVE_KNOWLEDGE_BASE[item.code];
      if (info && !detected.some(d => d.name === info.name)) {
        detected.push({ code: item.code, ...info });
      }
    }
  });

  return detected;
}

// Generate Audio Scripts in English and Hindi
function generateAudioScripts(analysis) {
  const prodName = analysis.productName || 'this packaged food product';
  const score = analysis.overallScore;
  const rec = analysis.recommendation;
  const expWarn = analysis.dates.warning ? `Attention: ${analysis.dates.warning}. ` : '';

  const audioScriptEn = `Nutrolix Food Quality Report for ${prodName}. The overall Food Quality Score is ${score} out of 100. Recommendation: ${rec}. ${expWarn}Key nutrients per 100 grams: ${analysis.nutritionTable.calories} calories, ${analysis.nutritionTable.protein} grams of protein, and ${analysis.nutritionTable.addedSugar} grams of added sugar. Processing classification is ${analysis.processingLevel}. ${analysis.recommendationRationale}`;

  const audioScriptHi = `न्यूट्रोलिक्स फ़ूड क्वालिटी रिपोर्ट: ${prodName} का कुल क्वालिटी स्कोर 100 में से ${score} है। सुझाव: ${rec}। ${expWarn ? 'सावधानी: ' + analysis.dates.warning + '। ' : ''}प्रति 100 ग्राम इसमें लगभग ${analysis.nutritionTable.calories} कैलोरी, ${analysis.nutritionTable.protein} ग्राम प्रोटीन और ${analysis.nutritionTable.addedSugar} ग्राम एडेड शुगर है। यह उत्पाद ${analysis.processingLevel} श्रेणी में आता है। अपने स्वास्थ्य लक्ष्यों के अनुसार ही इसका सेवन करें।`;

  return { audioScriptEn, audioScriptHi };
}

// Comprehensive Food Science OCR & Analysis Engine
function analyzeFoodData(payload) {
  const {
    productName = '',
    brandName = '',
    rawIngredients = '',
    rawNutrition = '',
    rawDates = '',
    nutrientsInput = {}
  } = payload;

  // 1. Parse dates & shelf life
  const combinedDateText = (rawDates + ' ' + rawIngredients + ' ' + (payload.extractedText || '')).trim();
  const dateAnalysis = parseExpiryDates(combinedDateText);

  // 2. Parse nutrients
  const nutritionTable = {
    servingSize: nutrientsInput.servingSize || '100g / 1 pack',
    calories: Number(nutrientsInput.calories) || extractNumber(rawNutrition, /calories?|energy/i, 250),
    protein: Number(nutrientsInput.protein) || extractNumber(rawNutrition, /protein/i, 4.5),
    carbs: Number(nutrientsInput.carbs) || extractNumber(rawNutrition, /carbohydrate|carbs/i, 40),
    totalSugar: Number(nutrientsInput.totalSugar) || extractNumber(rawNutrition, /total\s*sugars?|sugars?/i, 12),
    addedSugar: Number(nutrientsInput.addedSugar) || extractNumber(rawNutrition, /added\s*sugars?/i, 6),
    saturatedFat: Number(nutrientsInput.saturatedFat) || extractNumber(rawNutrition, /saturated\s*fat/i, 3),
    transFat: Number(nutrientsInput.transFat) || extractNumber(rawNutrition, /trans\s*fat/i, 0),
    sodium: Number(nutrientsInput.sodium) || extractNumber(rawNutrition, /sodium/i, 280),
    dietaryFiber: Number(nutrientsInput.dietaryFiber) || extractNumber(rawNutrition, /dietary\s*fiber|fibre/i, 2.5)
  };

  // 3. Detect Additives & Preservatives
  const combinedIngText = (rawIngredients + ' ' + (payload.extractedText || '')).trim();
  const additives = detectAdditivesFromText(combinedIngText);

  // 4. Good ingredients & Attention ingredients
  const goodIngredients = [];
  const attentionIngredients = [];

  const ingLower = combinedIngText.toLowerCase();

  if (ingLower.includes('oats') || ingLower.includes('quinoa') || ingLower.includes('millet') || ingLower.includes('whole wheat')) {
    goodIngredients.push({ name: 'Whole Grains', benefit: 'Complex carbohydrates with sustained glucose release and high satiety' });
  }
  if (ingLower.includes('almond') || ingLower.includes('peanut') || ingLower.includes('walnut') || ingLower.includes('seed')) {
    goodIngredients.push({ name: 'Nuts & Healthy Seeds', benefit: 'Source of plant-based monounsaturated fats and essential minerals' });
  }
  if (ingLower.includes('milk') || ingLower.includes('whey') || ingLower.includes('paneer') || ingLower.includes('egg') || ingLower.includes('pea protein')) {
    goodIngredients.push({ name: 'High-Biological Value Protein', benefit: 'Complete amino acid profile aiding muscle protein synthesis' });
  }
  if (nutritionTable.dietaryFiber >= 4) {
    goodIngredients.push({ name: 'Beneficial Dietary Fiber', benefit: 'Supports healthy intestinal motility and microbiome diversity' });
  }

  // Attention items
  if (nutritionTable.addedSugar >= 12 || ingLower.includes('added sugar') || ingLower.includes('high fructose')) {
    attentionIngredients.push({ name: 'High Added Sugars', reason: 'Excessive added simple sugars contribute to glycemic spikes and metabolic strain' });
  }
  if (ingLower.includes('palm oil') || ingLower.includes('palmolein')) {
    attentionIngredients.push({ name: 'Palm Oil / Palmolein', reason: 'High in saturated palmitic acid and commonly refined under high industrial heat' });
  }
  if (ingLower.includes('hydrogenated') || nutritionTable.transFat > 0.1) {
    attentionIngredients.push({ name: 'Hydrogenated Fat / Trans Fat', reason: 'Trans fatty acids significantly elevate LDL cholesterol and systemic inflammation' });
  }
  if (nutritionTable.sodium >= 500) {
    attentionIngredients.push({ name: 'Elevated Sodium Content', reason: 'Contains over 500mg sodium per 100g, approaching 25% of the WHO daily maximum' });
  }
  if (ingLower.includes('maltodextrin') || ingLower.includes('invert syrup')) {
    attentionIngredients.push({ name: 'Refined Sugar Derivatives', reason: 'High glycemic index carbohydrates absorbed almost as rapidly as pure dextrose' });
  }

  // 5. Compute Evidence-Based Score
  const scoreResult = computeNutritionalScore(nutritionTable, combinedIngText, additives, dateAnalysis);

  // 6. Identify Missing or Uncertain Information
  const missingOrUncertainInfo = [];
  if (!nutritionTable.addedSugar && nutritionTable.addedSugar !== 0) {
    missingOrUncertainInfo.push('Added sugar breakdown was not specifically segregated from total sugars on the packaging.');
  }
  if (!dateAnalysis.mfgDate && !dateAnalysis.expDate) {
    missingOrUncertainInfo.push('Manufacturing and Expiry dates were not clearly legible in the provided photos.');
  }
  if (!nutritionTable.sodium && nutritionTable.sodium !== 0) {
    missingOrUncertainInfo.push('Sodium content was not stated on the visible nutrition panel.');
  }
  if (!combinedIngText || combinedIngText.length < 15) {
    missingOrUncertainInfo.push('Ingredient list photo was faint or incomplete. Analysis was computed with available label data.');
  }

  // 7. Calculate transparent scoring explanation
  const scoringExplanation = `The Nutrolix Quality Score of ${scoreResult.overallScore}/100 is calculated across 5 objective nutritional standards: Overall Nutrition (35% weight: ${scoreResult.scoreBreakdown.nutrition}/100), Ingredient Quality & Whole Food Ratio (25% weight: ${scoreResult.scoreBreakdown.ingredientQuality}/100), Sugar & Saturated Fat Profile (20% weight: ${scoreResult.scoreBreakdown.sugarFatProfile}/100), Additives & Chemical Preservatives (15% weight: ${scoreResult.scoreBreakdown.additives}/100), and Label Disclosure Completeness (5% weight: ${scoreResult.scoreBreakdown.completeness}/100). Points are deducted for added sugars (>10g/100g), sodium (>400mg), hydrogenated/palm oils, and chemical preservatives.`;

  const finalAnalysis = {
    productName: productName.trim() || 'Scanned Packaged Product',
    brandName: brandName.trim() || 'Packaged Goods',
    overallScore: scoreResult.overallScore,
    scoreBreakdown: scoreResult.overallScore ? scoreResult.scoreBreakdown : {
      nutrition: 70, ingredientQuality: 70, sugarFatProfile: 70, additives: 85, completeness: 80
    },
    processingLevel: scoreResult.processingLevel,
    recommendation: scoreResult.recommendation,
    recommendationRationale: scoreResult.recommendationRationale,
    nutritionTable,
    goodIngredients: goodIngredients.length > 0 ? goodIngredients : [
      { name: 'Recognizable Food Ingredients', benefit: 'Provides baseline caloric sustenance' }
    ],
    attentionIngredients: attentionIngredients.length > 0 ? attentionIngredients : [
      { name: 'Moderate Sodium & Carbohydrate Load', benefit: 'Check serving size if on a strict calorie-deficit diet' }
    ],
    additivesAndPreservatives: additives,
    dates: dateAnalysis,
    missingOrUncertainInfo,
    scoringExplanation,
    confidence: Math.min(96, Math.max(78, 80 + (combinedIngText.length > 30 ? 10 : 0) + (nutritionTable.calories > 0 ? 6 : 0)))
  };

  // Top Key Benefit Highlight (Sabse Bada Fayda)
  let topBenefit = null;
  if (nutritionTable.protein >= 12) {
    topBenefit = {
      title: `Rich Source of Muscle-Building Protein (${nutritionTable.protein}g per 100g)`,
      description: `Contains high biological value amino acids that support muscle synthesis, recovery, and long-lasting fullness without rapid hunger crashes.`
    };
  } else if (nutritionTable.dietaryFiber >= 5) {
    topBenefit = {
      title: `High Prebiotic Dietary Fiber (${nutritionTable.dietaryFiber}g per 100g)`,
      description: `Excellent digestive fiber density that nurtures gut microbiome balance, improves digestive motility, and stabilizes post-meal blood sugar levels.`
    };
  } else if (nutritionTable.addedSugar === 0 && nutritionTable.totalSugar <= 4) {
    topBenefit = {
      title: `100% Zero Added Refined Sugar`,
      description: `Completely free from added sucrose, high-fructose corn syrups, or synthetic sweeteners, promoting optimal metabolic and cardiovascular wellness.`
    };
  } else if (goodIngredients.length > 0 && goodIngredients[0].name !== 'Recognizable Food Ingredients') {
    topBenefit = {
      title: `Wholesome Whole-Food Foundation (${goodIngredients[0].name})`,
      description: `${goodIngredients[0].benefit}. Provides authentic natural nutrients without heavy industrial refining.`
    };
  } else if (scoreResult.overallScore >= 75) {
    topBenefit = {
      title: `Clean Balanced Nutritional Profile`,
      description: `Well-distributed macronutrients with minimal processing and no high-risk chemical preservatives.`
    };
  } else if (nutritionTable.sodium < 140 && nutritionTable.saturatedFat < 2) {
    topBenefit = {
      title: `Heart-Friendly Low Sodium & Saturated Fat`,
      description: `Protects arterial and cardiovascular health through strictly controlled sodium and saturated fat levels.`
    };
  } else {
    topBenefit = {
      title: `Controlled Single-Serve Energy Source`,
      description: `Provides labeled caloric energy for active fuel. Monitor portion sizes in accordance with your daily nutritional goals.`
    };
  }
  finalAnalysis.topBenefit = topBenefit;

  const scripts = generateAudioScripts(finalAnalysis);
  finalAnalysis.audioScriptEn = scripts.audioScriptEn;
  finalAnalysis.audioScriptHi = scripts.audioScriptHi;

  return finalAnalysis;
}

function extractNumber(text, pattern, defaultVal) {
  if (!text) return defaultVal;
  const match = text.match(new RegExp(pattern.source + '[\\s:=-]*([0-9]+(?:\\.[0-9]+)?)', 'i'));
  return match ? parseFloat(match[1]) : defaultVal;
}

// Call Google Gemini API (gemini-3.5-flash) for vision analysis
function callGeminiVision(apiKey, images, textContext) {
  return new Promise((resolve, reject) => {
    const parts = [
      {
        text: `You are an expert food scientist and clinical nutritionist for Nutrolix. Analyze the provided food packaging images (ingredients list, nutrition facts table, mfg/expiry dates, and front branding).
Extract all verifiable information with 100% accuracy without inventing data. If text is illegible, flag it clearly.
Output ONLY a strictly valid JSON object matching this schema:
{
  "productName": "string",
  "brandName": "string",
  "nutritionTable": {
    "servingSize": "string",
    "calories": number,
    "protein": number,
    "carbs": number,
    "totalSugar": number,
    "addedSugar": number,
    "saturatedFat": number,
    "transFat": number,
    "sodium": number,
    "dietaryFiber": number
  },
  "rawIngredients": "string (full ingredients text read from label)",
  "rawDates": "string (mfg date, exp date, best before date read from label)"
}`
      }
    ];

    if (textContext) {
      parts.push({ text: `Additional user provided notes or corrected text: ${textContext}` });
    }

    images.forEach(img => {
      if (img && img.data) {
        let cleanBase64 = img.data;
        if (cleanBase64.includes('base64,')) {
          cleanBase64 = cleanBase64.split('base64,')[1];
        }
        parts.push({
          inlineData: {
            mimeType: img.mimeType || 'image/jpeg',
            data: cleanBase64
          }
        });
      }
    });

    const requestBody = JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2
      }
    });

    const postOptions = {
      hostname: 'generativelanguage.googleapis.com',
      port: 443,
      path: `/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 30000
    };

    const req = https.request(postOptions, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) {
            return reject(new Error(`Gemini API error status ${res.statusCode}: ${data}`));
          }
          const parsed = JSON.parse(data);
          const rawText = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!rawText) return reject(new Error("No text candidate returned from Gemini"));
          const jsonResult = JSON.parse(rawText);
          resolve(jsonResult);
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error("Gemini API request timed out"));
    });

    req.write(requestBody);
    req.end();
  });
}

// Ask AI About This Product Endpoint
function callGeminiQnA(apiKey, productContext, question) {
  return new Promise((resolve, reject) => {
    const prompt = `You are Nutrolix Food AI, an expert, objective clinical nutritionist.
You are answering a customer's question about a specific packaged food product they scanned.

PRODUCT CONTEXT:
Product Name: ${productContext.productName || 'Scanned Product'} (${productContext.brandName || ''})
Overall Food Quality Score: ${productContext.overallScore}/100
Processing Level: ${productContext.processingLevel}
Recommendation: ${productContext.recommendation} (${productContext.recommendationRationale})
Nutritional Profile (per 100g): Calories: ${productContext.nutritionTable?.calories}, Protein: ${productContext.nutritionTable?.protein}g, Total Sugar: ${productContext.nutritionTable?.totalSugar}g, Added Sugar: ${productContext.nutritionTable?.addedSugar}g, Sat Fat: ${productContext.nutritionTable?.saturatedFat}g, Sodium: ${productContext.nutritionTable?.sodium}mg, Fiber: ${productContext.nutritionTable?.dietaryFiber}g.
Additives Detected: ${JSON.stringify(productContext.additivesAndPreservatives || [])}
Expiry Status: ${productContext.dates?.statusText || 'Unknown'} (${productContext.dates?.warning || ''})
Missing Information on Label: ${JSON.stringify(productContext.missingOrUncertainInfo || [])}

CUSTOMER'S QUESTION:
"${question}"

GUIDELINES:
1. Answer in 2 to 4 concise, clear, and empathetic paragraphs.
2. Rely strictly on the extracted product information and established nutritional science.
3. If information is not on the packaging label (e.g. vitamins not listed, trace minerals), explicitly disclose that the label does not state this.
4. Do not make unsupported medical or curative claims (do not claim this cures diseases).
5. If the product is expired, firmly warn the user not to consume it.
6. Provide practical serving advice, healthy portioning, or wholesome alternative ideas where relevant.`;

    const requestBody = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3
      }
    });

    const postOptions = {
      hostname: 'generativelanguage.googleapis.com',
      port: 443,
      path: `/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 25000
    };

    const req = https.request(postOptions, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) {
            return reject(new Error(`Gemini QnA error ${res.statusCode}: ${data}`));
          }
          const parsed = JSON.parse(data);
          const answer = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
          resolve(answer || "I could not generate an answer at this moment.");
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error("Gemini QnA timed out"));
    });

    req.write(requestBody);
    req.end();
  });
}

// Fallback Rule-based Q&A if API key is not configured
function ruleBasedQnA(context, question) {
  const qLower = (question || '').toLowerCase();
  const prod = context.productName || 'this product';
  const score = context.overallScore || 65;
  const sugar = context.nutritionTable?.addedSugar || context.nutritionTable?.totalSugar || 0;
  const sodium = context.nutritionTable?.sodium || 0;
  const exp = context.dates || {};

  if (exp.isExpired) {
    return `⚠️ Safety Alert: ${prod} has passed its expiry date (${exp.expDate || 'Expired'}). It is not safe to consume regardless of its ingredients, as microbial growth or chemical degradation may have occurred. Please discard it safely.`;
  }

  if (qLower.includes('daily') || qLower.includes('every day') || qLower.includes('regular')) {
    if (score >= 75) {
      return `Yes, based on the scanned nutrition profile (Quality Score: ${score}/100), ${prod} has balanced macros and clean ingredients. It can be integrated into your daily diet, keeping your individual daily caloric and protein targets in mind.`;
    } else if (score >= 50) {
      return `${prod} is best enjoyed occasionally or in moderation (Quality Score: ${score}/100). It contains modest amounts of ${sugar > 10 ? 'sugar' : 'sodium or saturated fat'}, so substituting whole unprocessed meals on most days is recommended.`;
    } else {
      return `Daily consumption is not recommended (Quality Score: ${score}/100). The product is categorized as ${context.processingLevel} with ${sugar > 15 ? 'high sugar (' + sugar + 'g)' : 'elevated additives/sodium'}. Regular daily intake may lead to excessive caloric and sugar load.`;
    }
  }

  if (qLower.includes('sugar') || qLower.includes('sweet') || qLower.includes('diabetes')) {
    return `According to the nutrition panel, ${prod} contains approximately ${context.nutritionTable?.totalSugar || 0}g of total sugars, with ${context.nutritionTable?.addedSugar || 'estimated ' + Math.round((context.nutritionTable?.totalSugar || 0) * 0.7)}g of added sugars per 100g. The WHO recommends keeping added sugars below 25g per day. Those managing blood glucose should account for these simple sugars.`;
  }

  if (qLower.includes('child') || qLower.includes('kid') || qLower.includes('children')) {
    const hasCaffeineOrArtificial = (context.additivesAndPreservatives || []).some(a => a.risk === 'Moderate-High' || a.name.includes('150d') || a.name.includes('Nitrite'));
    if (hasCaffeineOrArtificial || sugar > 15) {
      return `Caution is advised for young children. This product contains ${sugar > 15 ? 'high sugar (' + sugar + 'g/100g)' : ''} ${hasCaffeineOrArtificial ? 'and synthetic additives' : ''}, which can quickly exceed a child's conservative daily nutritional thresholds. Opt for natural whole-food snacks like fresh fruit or nuts instead.`;
    } else {
      return `In appropriate child-sized portions, ${prod} does not present acute red flags based on the label. However, ensure their overall diet emphasizes whole grains, pulses, and fresh fruits and vegetables.`;
    }
  }

  if (qLower.includes('alternative') || qLower.includes('healthier') || qLower.includes('substitute')) {
    return `Healthier alternatives to ${prod} include whole-food preparations: 1) Nutrolix Fresh Prepared Nutrition Bowls (zero preservatives, fresh vegetables, verified macros), 2) Roasted chickpeas or mixed unsalted seeds for crunchy snacking, or 3) Plain Greek yogurt with fresh berries and crushed almonds for sweet cravings without added refined sugar.`;
  }

  if (qLower.includes('preservative') || qLower.includes('additive') || qLower.includes('ins') || qLower.includes('chemical')) {
    const adds = context.additivesAndPreservatives || [];
    if (adds.length === 0) {
      return `No major chemical preservatives or artificial additives (INS codes) were detected in the visible ingredient list. The product appears to rely on natural preservation methods (e.g. moisture control or packaging barrier).`;
    }
    const list = adds.map(a => `• ${a.name}: ${a.function}. Safety note: ${a.safetyNote}`).join('\n');
    return `The label indicates the following additives:\n${list}\n\nNote: Regulated food additives are permitted within statutory quantities, but minimizing chronic consumption of ultra-processed additives is optimal for gut health.`;
  }

  return `Regarding ${prod} (Food Quality Score ${score}/100): It provides ${context.nutritionTable?.calories} kcal, ${context.nutritionTable?.protein}g protein, and ${sugar}g sugar per 100g. Recommendation: ${context.recommendation}. ${context.recommendationRationale} Always verify with a healthcare provider if you have specific clinical dietary requirements.`;
}

// -------------------------------------------------------------
// Universal Food Intelligence Knowledge Base & Gemini Resolver
// -------------------------------------------------------------
const { CLINICAL_FOOD_DATABASE, classifyUnknownFoodItem } = require('./scripts/clinical_food_db');
const BUILTIN_FOOD_ENTRIES = CLINICAL_FOOD_DATABASE;

async function resolveFoodAiData(rawQuery, apiKey) {
  const raw = (rawQuery || '').trim();
  const q = raw.toLowerCase().replace(/analyse|analyze|benefits of|benefit of|nutrition of|details of|about/gi, '').trim();
  if (!q) return BUILTIN_FOOD_ENTRIES.cow_ghee;

  // 1. Explicit Direct Key Check
  if (BUILTIN_FOOD_ENTRIES[q]) return BUILTIN_FOOD_ENTRIES[q];

  // 2. High-Priority Keyword Normalization
  if (/refined sugar|white sugar|sugar|chini|cheeni|sakkar|sugar crystals/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.refined_sugar;
  }
  if (/jaggery|gud|gur|desi jaggery|cane jaggery/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.jaggery;
  }
  if (/honey|shahad|madhu/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.honey;
  }
  if (/maida|refined flour|all purpose flour/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.maida;
  }
  if (/cow ghee|desi ghee|ghee|clarified butter/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.cow_ghee;
  }
  if (/soya|soybean|soyabean|bhatma/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.soyabeans;
  }
  if (/wheat|gehu|atta|whole wheat|roti/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.wheat;
  }
  if (/bajra|pearl millet/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.bajra;
  }
  if (/ragi|nachni|finger millet/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.ragi;
  }
  if (/white rice|rice|chawal|bhat/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.white_rice;
  }
  if (/brown rice|bhura chawal/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.brown_rice;
  }
  if (/mango|aam|alphonso|dasheri|langra/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.mango;
  }
  if (/banana|kela/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.banana;
  }
  if (/apple|seb|saeb/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.apple;
  }
  if (/papaya|papita/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.papaya;
  }
  if (/guava|amrood|amrud/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.guava;
  }
  if (/pomegranate|anar|anaar/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.pomegranate;
  }
  if (/watermelon|tarbooz|tarbuj/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.watermelon;
  }
  if (/potato chips|chips|kurkure|lays|bingo|namkeen/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.potato_chips;
  }
  if (/potato|aloo|alu|batata/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.potato;
  }
  if (/tomato|tamatar/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.tomato;
  }
  if (/onion|pyaz|pyaaz|kanda/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.onion;
  }
  if (/lady finger|bhindi|okra/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.lady_finger;
  }
  if (/bitter gourd|karela/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.bitter_gourd;
  }
  if (/bottle gourd|lauki|ghiya|dudhi/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.bottle_gourd;
  }
  if (/carrot|gajar/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.carrot;
  }
  if (/beetroot|chukandar/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.beetroot;
  }
  if (/palak|spinach|saag/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.palak;
  }
  if (/dhaniya|coriander|cilantro/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.dhaniya;
  }
  if (/haldi|turmeric/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.haldi;
  }
  if (/moong dal|mung dal|moong/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.moong_dal;
  }
  if (/toor dal|arhar dal|toor|arhar/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.toor_dal;
  }
  if (/chana dal|chana/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.chana_dal;
  }
  if (/rajma|kidney bean/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.rajma;
  }
  if (/cow milk|milk|doodh/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.cow_milk;
  }
  if (/curd|dahi|yogurt/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.curd;
  }
  if (/paneer|cottage cheese/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.paneer;
  }
  if (/egg|eggs|anda|ande/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.whole_egg;
  }
  if (/almond|almonds|badam/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.almonds;
  }
  if (/walnut|walnuts|akhrot/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.walnuts;
  }
  if (/anjeer|fig|figs/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.anjeer;
  }
  if (/pizza|burger/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.pizza;
  }
  if (/ashwagandha|asgandh/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.ashwagandha;
  }
  if (/makhana|fox nut|lotus seed/i.test(q)) {
    return BUILTIN_FOOD_ENTRIES.makhana;
  }

  // 3. Substring search in builtin items
  for (const key of Object.keys(BUILTIN_FOOD_ENTRIES)) {
    const item = BUILTIN_FOOD_ENTRIES[key];
    if (item.nameEn.toLowerCase().includes(q) || item.nameHi.toLowerCase().includes(q) || key.includes(q)) {
      return item;
    }
  }

  // 4. Try Gemini 3.5 Flash if valid API key is present
  if (apiKey && apiKey !== 'YOUR_GEMINI_KEY') {
    try {
      const geminiResult = await callGeminiFoodAiLookup(apiKey, raw);
      if (geminiResult && geminiResult.topBenefitTitle) {
        return geminiResult;
      }
    } catch (err) {
      console.warn("Gemini food lookup fallback to clinical classifier:", err.message);
    }
  }

  // 5. Intelligent Biochemical Classifier for Unlisted Foods (100% Honest Science)
  return classifyUnknownFoodItem(raw);
}

function callGeminiFoodAiLookup(apiKey, foodQuery) {
  return new Promise((resolve, reject) => {
    const prompt = `You are Nutrolix Food AI, the world's leading clinical nutritionist and Ayurvedic biochemist.
Provide comprehensive, 100% accurate food intelligence for: "${foodQuery}".
Output ONLY a valid JSON object (no markdown, no backticks) with this schema:
{
  "id": "slug_name",
  "nameEn": "English Name",
  "nameHi": "Hindi Name (e.g. नाम)",
  "category": "e.g. Grain / Legume / Vegetable / Herb / Dairy / Superfood / Snack",
  "verdictTag": "e.g. ⭐⭐⭐⭐⭐ Wholesome Superfood",
  "topBenefitTitle": "Sabse Bada Fayda: Title with active nutrient",
  "topBenefitDesc": "2-3 sentences deep clinical explanation of the top benefit.",
  "otherBenefits": ["Benefit 1 (Heart/BP)", "Benefit 2 (Gut/Digestion)", "Benefit 3 (Muscle/Recovery)", "Benefit 4 (Immunity/Antioxidants)", "Benefit 5 (Brain/Focus)"],
  "nutrients": {
    "calories": 0.0, "protein": 0.0, "carbs": 0.0, "fats": 0.0, "fiber": 0.0, "sugar": 0.0,
    "calciumMg": 0.0, "ironMg": 0.0, "magnesiumMg": 0.0, "potassiumMg": 0.0, "zincMg": 0.0,
    "vitaminA": "string", "vitaminC": "string", "vitaminD": "string", "vitaminBComplex": "string"
  },
  "whoShouldEat": ["Group 1 with clear rationale", "Group 2 with clear rationale"],
  "whenToAvoid": ["Condition or timing 1", "Condition or timing 2"],
  "avoidWith": ["Incompatible pairing 1 (Viruddha Aahar)", "Incompatible pairing 2"]
}`;

    const requestBody = JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2
      }
    });

    const postOptions = {
      hostname: 'generativelanguage.googleapis.com',
      port: 443,
      path: `/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 25000
    };

    const req = https.request(postOptions, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) return reject(new Error(`Gemini status ${res.statusCode}: ${data}`));
          const parsed = JSON.parse(data);
          const rawText = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!rawText) return reject(new Error("No text candidate"));
          const cleaned = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
          resolve(JSON.parse(cleaned));
        } catch (e) {
          reject(e);
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error("Timeout")); });
    req.write(requestBody);
    req.end();
  });
}

// PayU Live Gateway Config & Unified Idempotent Order Confirmation Helper
const PAYU_KEY = process.env.PAYU_MERCHANT_KEY || 'bbLKDj';
const PAYU_SALT = process.env.PAYU_MERCHANT_SALT || 'hXZhMuxn8Sq4VHKHxVubFVDQqZRgX8zZ';
const PAYU_PAYMENT_URL = 'https://secure.payu.in/_payment';

async function patchFirestoreWithRetry(docPath, patchObj, attempts = 3) {
  let lastRes = null;
  for (let i = 0; i < attempts; i++) {
    lastRes = await nutrolixCore.firestorePatchBothDbs(docPath, patchObj);
    if (lastRes && lastRes.anySuccess) return lastRes;
    if (i < attempts - 1) await new Promise(r => setTimeout(r, 220 * (i + 1)));
  }
  return lastRes;
}

async function confirmPaidPayuOrder(args) {
  const lockKey = String((args && args.safeOrderId) || (args && args.safeTxnid) || '').trim();
  if (lockKey && PAYU_CONFIRM_INFLIGHT.has(lockKey)) {
    return PAYU_CONFIRM_INFLIGHT.get(lockKey);
  }
  const runConfirm = (async ({
    safeOrderId,
    safeTxnid,
    mihpayid = '',
    paidAmount = 0,
    targetOrder = null,
    txnDoc = null,
    isCodSettlementTxn = false,
    fallbackPhone = '',
    fallbackEmail = '',
    fallbackName = '',
    verificationSource = 'payu_callback',
    waTimeoutMs = 7500
  }) => {
    const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
    let orders = safeReadJson(ordersFile, []);
    if (!Array.isArray(orders)) orders = [];

    const existingRemoteOrder = safeOrderId
      ? await nutrolixCore.firestoreGetFirstAvailable(`orders/${safeOrderId}`).catch(() => null)
      : null;

    if (isCodSettlementTxn) {
      const baseOrd = existingRemoteOrder || targetOrder || orders.find(o => o.orderId === safeOrderId || o.id === safeOrderId) || {};
      const alreadyCodPaid = Boolean(baseOrd && baseOrd.codPaidOnline === true && String(baseOrd.txnid || '') === safeTxnid);
      const paidNowIso = (baseOrd && baseOrd.codPaidAt) || new Date().toISOString();
      const settledOrder = {
        ...baseOrd,
        id: safeOrderId,
        orderId: safeOrderId,
        txnid: safeTxnid,
        payuPaymentId: mihpayid || baseOrd.payuPaymentId || '',
        paymentStatus: 'PAID via PayU India (COD Online)',
        codPaidOnline: true,
        codPaidAt: paidNowIso,
        status: baseOrd.status || 'Delivered',
        statusUpdatedAt: paidNowIso
      };
      delete settledOrder._docId;
      delete settledOrder._docName;

      const existingIdx = orders.findIndex(o => o.orderId === safeOrderId || o.id === safeOrderId);
      if (existingIdx >= 0) orders[existingIdx] = settledOrder;
      else orders.unshift(settledOrder);
      safeWriteJson(ordersFile, orders);
      invalidateOrdersCaches();

      if (!alreadyCodPaid) {
        await Promise.all([
          patchFirestoreWithRetry(`orders/${safeOrderId}`, {
            txnid: safeTxnid,
            payuPaymentId: settledOrder.payuPaymentId,
            paymentStatus: 'PAID via PayU India (COD Online)',
            codPaidOnline: true,
            codPaidAt: paidNowIso,
            statusUpdatedAt: paidNowIso
          }),
          publishLatestOrdersFeed(orders).catch(() => null),
          patchFirestoreWithRetry(`payuTransactions/${safeTxnid}`, {
            paymentStatus: 'PAID via PayU India (COD Online)',
            payuPaymentId: settledOrder.payuPaymentId,
            verificationSource,
            updatedAt: paidNowIso
          })
        ]);
      }
      return { ok: true, alreadyConfirmed: alreadyCodPaid, isCodSettlement: true, orderId: safeOrderId, order: settledOrder };
    }

    const existingPaySt = String((existingRemoteOrder && existingRemoteOrder.paymentStatus) || '').toUpperCase();
    const existingAlreadyPaid = Boolean(
      existingRemoteOrder &&
      existingPaySt.includes('PAID') &&
      !existingPaySt.includes('PENDING') &&
      !existingPaySt.includes('FAIL')
    );

    if (existingAlreadyPaid) {
      const existingTxnid = String(existingRemoteOrder.txnid || '').trim();
      const isDifferentTxnid = Boolean(existingTxnid && safeTxnid && existingTxnid !== safeTxnid);
      if (isDifferentTxnid) {
        const dupNowIso = new Date().toISOString();
        const prevDups = Array.isArray(existingRemoteOrder.duplicatePayuPayments) ? existingRemoteOrder.duplicatePayuPayments : [];
        if (!prevDups.some(d => d && d.txnid === safeTxnid)) {
          const nextDups = [...prevDups, {
            txnid: safeTxnid,
            mihpayid: mihpayid || '',
            amount: Number(paidAmount || 0),
            detectedAt: dupNowIso,
            verificationSource
          }];
          await Promise.all([
            patchFirestoreWithRetry(`orders/${safeOrderId}`, {
              duplicatePayuPayments: nextDups,
              hasDuplicatePaymentAlert: true
            }),
            patchFirestoreWithRetry(`payuTransactions/${safeTxnid}`, {
              paymentStatus: 'DUPLICATE_PAID_NEEDS_REFUND',
              payuPaymentId: mihpayid || '',
              linkedOrderId: safeOrderId,
              verificationSource,
              updatedAt: dupNowIso
            }),
            nutrolixCore.firestoreDeleteBothDbs(`payuPendingOrders/${safeOrderId}`).catch(() => null)
          ]);
        }
        return { ok: true, alreadyConfirmed: true, duplicatePaymentDetected: true, orderId: safeOrderId, order: existingRemoteOrder };
      }
      await Promise.all([
        patchFirestoreWithRetry(`payuTransactions/${safeTxnid}`, {
          paymentStatus: 'PAID via PayU India',
          payuPaymentId: mihpayid || existingRemoteOrder.payuPaymentId || '',
          verificationSource,
          updatedAt: new Date().toISOString()
        }).catch(() => null),
        nutrolixCore.firestoreDeleteBothDbs(`payuPendingOrders/${safeOrderId}`).catch(() => null)
      ]);
      return { ok: true, alreadyConfirmed: true, isCodSettlement: false, orderId: safeOrderId, order: existingRemoteOrder };
    }

    const snapshotBase = (txnDoc && txnDoc.orderSnapshot && typeof txnDoc.orderSnapshot === 'object')
      ? txnDoc.orderSnapshot
      : (targetOrder && typeof targetOrder === 'object' ? targetOrder : {});
    const resolvedOrderId = safeOrderId || String(snapshotBase.orderId || snapshotBase.id || (txnDoc && txnDoc.orderId) || '').trim();
    const confirmedNowMs = Date.now();
    const confirmedNowIso = new Date(confirmedNowMs).toISOString();
    const resolvedAmountNum = Number(snapshotBase.grandTotal || snapshotBase.total || paidAmount || (txnDoc && txnDoc.amount) || 0);
    const payuResolvedPhone = customerSync.extractOrderPhone(snapshotBase) ||
      payuReconcile.clean10IndianPhone((txnDoc && txnDoc.customerPhone) || fallbackPhone || '') || '';
    const resolvedEmail = customerSync.extractOrderEmail(snapshotBase) ||
      normalizeEmail((txnDoc && txnDoc.customerEmail) || fallbackEmail || '');
    const resolvedName = nutrolixCore.pickBestCustomerName(
      snapshotBase.customerName,
      snapshotBase.customer && snapshotBase.customer.name,
      snapshotBase.deliveryAddress && snapshotBase.deliveryAddress.name,
      fallbackName
    );
    const canonicalUid = snapshotBase.uid || (txnDoc && txnDoc.uid) || (payuResolvedPhone ? nutrolixCore.canonicalCustomerUid(payuResolvedPhone) : '');

    const confirmedOrder = {
      ...snapshotBase,
      id: resolvedOrderId,
      orderId: resolvedOrderId,
      uid: canonicalUid,
      customerName: resolvedName,
      customerPhone: payuResolvedPhone || snapshotBase.customerPhone || '',
      verifiedPhone: payuResolvedPhone || snapshotBase.verifiedPhone || '',
      customerEmail: resolvedEmail || snapshotBase.customerEmail || '',
      customer: {
        ...(snapshotBase.customer && typeof snapshotBase.customer === 'object' ? snapshotBase.customer : {}),
        name: resolvedName,
        phone: payuResolvedPhone || (snapshotBase.customer && snapshotBase.customer.phone) || '',
        verifiedPhone: payuResolvedPhone || (snapshotBase.customer && snapshotBase.customer.verifiedPhone) || '',
        email: resolvedEmail || (snapshotBase.customer && snapshotBase.customer.email) || ''
      },
      txnid: safeTxnid,
      paymentMethod: snapshotBase.paymentMethod || 'PayU Online Payment (UPI, Cards, NetBanking)',
      paymentStatus: 'PAID via PayU India',
      paymentVerificationSource: verificationSource,
      status: 'Order Confirmed',
      payuPaymentId: mihpayid || '',
      grandTotal: resolvedAmountNum > 0 ? resolvedAmountNum : Number(paidAmount || 0),
      total: resolvedAmountNum > 0 ? resolvedAmountNum : Number(paidAmount || 0),
      foodDiscount: 0,
      foodOfferType: null,
      confirmedAt: confirmedNowIso,
      statusUpdatedAt: confirmedNowIso,
      createdAt: snapshotBase.createdAt || confirmedNowIso,
      timestamp: confirmedNowMs,
      orderTimeMillis: confirmedNowMs
    };
    delete confirmedOrder._docId;
    delete confirmedOrder._docName;
    delete confirmedOrder.attemptTxnids;

    if (confirmedOrder.orderId) {
      confirmedOrder.trackingSlug = trackingSlugUtil.ensureOrderTrackingSlug(confirmedOrder);
      confirmedOrder.trackingUrl = `${nutrolixSeo.SITE_ORIGIN}/track/${encodeURIComponent(confirmedOrder.trackingSlug || confirmedOrder.orderId)}`;
    }

    const confirmedIdx = orders.findIndex(o => o.orderId === confirmedOrder.orderId || o.id === confirmedOrder.orderId);
    if (confirmedIdx >= 0) orders[confirmedIdx] = confirmedOrder;
    else if (confirmedOrder.orderId) orders.unshift(confirmedOrder);
    safeWriteJson(ordersFile, orders);
    invalidateOrdersCaches();
    invalidateUsersCache();

    if (confirmedOrder.orderId) {
      await Promise.all([
        patchFirestoreWithRetry(`orders/${confirmedOrder.orderId}`, confirmedOrder, 3),
        persistOrderTrackingSlugMapping(confirmedOrder).catch(() => null),
        publishLatestOrdersFeed(orders).catch(() => null),
        patchFirestoreWithRetry(`payuTransactions/${safeTxnid}`, {
          paymentStatus: 'PAID via PayU India',
          payuPaymentId: mihpayid || '',
          orderId: confirmedOrder.orderId,
          verificationSource,
          updatedAt: confirmedNowIso
        }, 2),
        nutrolixCore.firestoreDeleteBothDbs(`payuPendingOrders/${confirmedOrder.orderId}`).catch(() => null)
      ]);

      const confirmedCopy = nutrolixCore.buildOrderStatusNotificationCopy(confirmedOrder.orderId, 'Order Confirmed');
      const [, , payuWaOutcome] = await Promise.allSettled([
        dispatchPushToCustomer({
          uid: confirmedOrder.uid || '',
          customerPhone: payuResolvedPhone,
          customerEmail: resolvedEmail || '',
          orderId: confirmedOrder.orderId,
          status: 'Order Confirmed',
          title: confirmedCopy.title,
          message: confirmedCopy.message,
          dedupKey: confirmedCopy.dedupKey
        }),
        dispatchPushToAdmins({
          orderId: confirmedOrder.orderId,
          total: confirmedOrder.grandTotal || Number(paidAmount) || 0,
          customerName: confirmedOrder.customerName || resolvedName,
          customerPhone: payuResolvedPhone,
          paymentMethod: confirmedOrder.paymentMethod || 'PayU Online',
          orderSource: confirmedOrder.orderSource || 'Website'
        }).then(() => {
          markAdminOrderNotified(confirmedOrder.orderId);
        }),
        Promise.race([
          triggerAutoWhatsappForOrder(confirmedOrder, 'Order Confirmed', {
            customerPhone: payuResolvedPhone,
            amount: confirmedOrder.grandTotal || Number(paidAmount) || 0
          }),
          new Promise((resolve) => setTimeout(() => resolve({ sent: false, timedOut: true }), waTimeoutMs))
        ])
      ]);
      const payuWaVal = payuWaOutcome && payuWaOutcome.status === 'fulfilled' ? payuWaOutcome.value : null;
      if (payuWaVal && payuWaVal.sent && payuWaVal.stageKey) {
        const nextSentStages = {
          ...(confirmedOrder.whatsappSentStages && typeof confirmedOrder.whatsappSentStages === 'object' ? confirmedOrder.whatsappSentStages : {}),
          [payuWaVal.stageKey]: confirmedNowIso
        };
        await nutrolixCore.firestorePatchBothDbs(`orders/${confirmedOrder.orderId}`, {
          whatsappSentStages: nextSentStages
        }).catch(() => null);
      }
    }

    return { ok: true, alreadyConfirmed: false, isCodSettlement: false, orderId: confirmedOrder.orderId, order: confirmedOrder };
  })(args);

  if (lockKey) {
    PAYU_CONFIRM_INFLIGHT.set(lockKey, runConfirm);
    runConfirm.finally(() => {
      if (PAYU_CONFIRM_INFLIGHT.get(lockKey) === runConfirm) {
        PAYU_CONFIRM_INFLIGHT.delete(lockKey);
      }
    });
  }
  return runConfirm;
}

// Main HTTP Server
const server = http.createServer(async (req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Nutrolix-Admin-Token, X-Nutrolix-Customer-Token, x-gemini-api-key');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const matchedPath = req.headers && (req.headers['x-matched-path'] || req.headers['x-forwarded-uri']);
  let effectiveUrl = req.url || '/';
  if (matchedPath && (effectiveUrl.startsWith('/api/index.js') || effectiveUrl === '/api' || effectiveUrl === '/api/')) {
    effectiveUrl = matchedPath;
  }
  const parsedUrl = url.parse(effectiveUrl, true);
  let reqPath = parsedUrl.pathname;
  if (reqPath === '/api/index.js' || reqPath === '/api' || reqPath === '/api/') {
    const pageSub = parsedUrl.query.__page;
    const sub = parsedUrl.query.__route || parsedUrl.query.__path || parsedUrl.query['0'];
    if (pageSub) {
      const cleanPage = Array.isArray(pageSub) ? pageSub[pageSub.length - 1] : String(pageSub);
      reqPath = cleanPage.startsWith('/') ? cleanPage : ('/' + cleanPage);
    } else if (sub) {
      reqPath = sub.startsWith('/api') ? sub : ('/api/' + String(sub).replace(/^\/+/, ''));
    }
  }
  if (reqPath && reqPath.startsWith('/api/') && reqPath.length > 5 && reqPath.endsWith('/')) {
    reqPath = reqPath.replace(/\/+$/, '');
  }

  // Canonical Domain & HTTPS Enforcement (www.nutrolix.in -> https://nutrolix.in, HTTP -> HTTPS; loop-safe for localhost)
  const rawHost = String((req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '').toLowerCase().split(',')[0].trim();
  const hostNoPort = rawHost.split(':')[0];
  const forwardedProto = String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase().split(',')[0].trim();
  if (hostNoPort === 'www.nutrolix.in' || (hostNoPort === 'nutrolix.in' && forwardedProto === 'http')) {
    const targetUrl = `${nutrolixSeo.SITE_ORIGIN}${effectiveUrl.startsWith('/') ? effectiveUrl : '/' + effectiveUrl}`;
    res.writeHead(301, {
      'Location': targetUrl,
      'Cache-Control': 'public, max-age=3600'
    });
    res.end();
    return;
  }

  // Protect API and private routes from search engine indexing via HTTP header
  if (nutrolixSeo.isPrivateNoindexPath(reqPath)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }

  // -------------------------------------------------------------
  // SEO CORE ENDPOINTS: /robots.txt, /sitemap.xml, Google Merchant Feed & /api/seo-settings
  // -------------------------------------------------------------
  if (reqPath === '/robots.txt' && (req.method === 'GET' || req.method === 'HEAD')) {
    const robotsBody = nutrolixSeo.buildRobotsTxt();
    sendCompressedResponse(req, res, 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600'
    }, robotsBody);
    return;
  }

  if (reqPath === '/sitemap.xml' && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const [products, blogs] = await Promise.all([
        getLiveProductsForSeo(),
        getLiveBlogsForSeo()
      ]);
      const xml = nutrolixSeo.buildSitemapXml({ products, blogs });
      sendCompressedResponse(req, res, 200, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'public, max-age=1800, stale-while-revalidate=3600'
      }, xml);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Sitemap generation error');
    }
    return;
  }

  if ((reqPath === '/feeds/google-merchant.xml' || reqPath === '/merchant-feed.xml' || reqPath === '/google-merchant-feed.xml') && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const [products, storeSettings] = await Promise.all([
        getLiveProductsForSeo(),
        getLiveStoreSettingsForSeo()
      ]);
      const xml = nutrolixSeo.buildGoogleMerchantFeedXml({ products, storeSettings });
      const headers = {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'public, max-age=300, stale-while-revalidate=600'
      };
      if (parsedUrl.query && String(parsedUrl.query.download || '') === '1') {
        headers['Content-Disposition'] = 'attachment; filename="nutrolix-google-merchant-feed.xml"';
      }
      sendCompressedResponse(req, res, 200, headers, xml);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Merchant feed generation error');
    }
    return;
  }

  if ((reqPath === '/feeds/google-merchant.tsv' || reqPath === '/merchant-feed.tsv' || reqPath === '/google-merchant-feed.tsv') && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const [products, storeSettings] = await Promise.all([
        getLiveProductsForSeo(),
        getLiveStoreSettingsForSeo()
      ]);
      const tsv = nutrolixSeo.buildGoogleMerchantFeedTsv({ products, storeSettings });
      const headers = {
        'Content-Type': 'text/tab-separated-values; charset=utf-8',
        'Cache-Control': 'public, max-age=300, stale-while-revalidate=600'
      };
      if (parsedUrl.query && String(parsedUrl.query.download || '') === '1') {
        headers['Content-Disposition'] = 'attachment; filename="nutrolix-google-merchant-feed.tsv"';
      }
      sendCompressedResponse(req, res, 200, headers, tsv);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Merchant TSV feed generation error');
    }
    return;
  }

  if ((reqPath === '/feeds/google-merchant.csv' || reqPath === '/merchant-feed.csv' || reqPath === '/google-merchant-feed.csv') && (req.method === 'GET' || req.method === 'HEAD')) {
    try {
      const [products, storeSettings] = await Promise.all([
        getLiveProductsForSeo(),
        getLiveStoreSettingsForSeo()
      ]);
      const csv = nutrolixSeo.buildGoogleMerchantFeedCsv({ products, storeSettings });
      const headers = {
        'Content-Type': 'text/csv; charset=utf-8',
        'Cache-Control': 'public, max-age=300, stale-while-revalidate=600'
      };
      if (parsedUrl.query && String(parsedUrl.query.download || '') === '1') {
        headers['Content-Disposition'] = 'attachment; filename="nutrolix-google-merchant-feed.csv"';
      }
      sendCompressedResponse(req, res, 200, headers, csv);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Merchant CSV feed generation error');
    }
    return;
  }

  if (reqPath === '/api/seo-settings') {
    const seoFile = path.join(PUBLIC_DIR, 'data', 'seo_settings.json');
    if (req.method === 'GET') {
      const seoSettings = await getLiveSeoSettings();
      res.writeHead(200, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify({ success: true, seoSettings }));
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const incoming = JSON.parse(body || '{}');
          const prev = await getLiveSeoSettings();
          const normalized = nutrolixSeo.normalizeSeoSettings(incoming, prev);
          await writeCatalogDocAndLocal('seo_settings', seoFile, normalized);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, seoSettings: normalized }));
        } catch (err) {
          res.writeHead(400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: false, error: err.message }));
        }
      });
      return;
    }
  }

  if (reqPath === '/api/seo-audit' && req.method === 'GET') {
    try {
      const [products, blogs, seoSettings] = await Promise.all([
        getLiveProductsForSeo(),
        getLiveBlogsForSeo(),
        getLiveSeoSettings()
      ]);
      const indexableProducts = products.filter((p) => !nutrolixSeo.isTestOrPlaceholderProduct(p) && p.isHidden !== true);
      const indexableBlogs = blogs.filter((b) => b && b.title && b.status !== 'draft' && b.isPublished !== false);
      res.writeHead(200, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify({
        success: true,
        canonicalOrigin: nutrolixSeo.SITE_ORIGIN,
        sitemapUrl: `${nutrolixSeo.SITE_ORIGIN}/sitemap.xml`,
        robotsUrl: `${nutrolixSeo.SITE_ORIGIN}/robots.txt`,
        merchantFeedUrl: `${nutrolixSeo.SITE_ORIGIN}/feeds/google-merchant.xml`,
        merchantFeedTsvUrl: `${nutrolixSeo.SITE_ORIGIN}/feeds/google-merchant.tsv`,
        merchantFeedCsvUrl: `${nutrolixSeo.SITE_ORIGIN}/feeds/google-merchant.csv`,
        staticPublicPageCount: Object.keys(nutrolixSeo.DEFAULT_PAGE_SEO).length,
        indexableProductCount: indexableProducts.length,
        indexableBlogCount: indexableBlogs.length,
        totalSitemapUrls: Object.keys(nutrolixSeo.DEFAULT_PAGE_SEO).length + indexableProducts.length + indexableBlogs.length,
        gscConfigured: Boolean(seoSettings.googleSiteVerification),
        ga4Configured: Boolean(seoSettings.ga4MeasurementId),
        gtmConfigured: Boolean(seoSettings.gtmContainerId),
        sampleProductUrls: indexableProducts.slice(0, 8).map((p) => ({
          id: p.id,
          name: p.name || p.title,
          slug: nutrolixSeo.getProductSlug(p),
          url: `${nutrolixSeo.SITE_ORIGIN}/products/${nutrolixSeo.getProductSlug(p)}`
        })),
        sampleBlogUrls: indexableBlogs.slice(0, 8).map((b) => ({
          id: b.id,
          title: b.title,
          slug: nutrolixSeo.getBlogSlug(b),
          url: `${nutrolixSeo.SITE_ORIGIN}/blog/${nutrolixSeo.getBlogSlug(b)}`
        }))
      }));
    } catch (err) {
      res.writeHead(500, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // -------------------------------------------------------------
  // HERO PRODUCTS & BANNERS API (Homepage Customizer)
  // -------------------------------------------------------------
  if (reqPath === '/api/hero-products') {
    const heroFile = path.join(PUBLIC_DIR, 'data', 'hero_products.json');
    const defaultHero = {
      card1: {
        title: "High Protein Atta",
        subtitle: "46g Bioavailable Plant Protein • Zero Spike Formula",
        rating: "4.9 ★ (1,840+ Sold)",
        price: 349,
        image: DEFAULT_SAMPLE_IMAGE_URL
      },
      card2: {
        title: "Complete Nutri Meal",
        subtitle: "Zero Added Sugar • Micronutrient Rich Shake",
        rating: "4.9 ★ (820+ Sold)",
        price: 699,
        image: DEFAULT_SAMPLE_IMAGE_URL
      },
      showcase: {
        title: "Nutrolix High Protein Atta",
        tag: "⭐ Bestseller • Clinical Nutrition",
        price: 349,
        image: DEFAULT_SAMPLE_IMAGE_URL
      }
    };

    if (req.method === 'GET') {
      const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
      const rawHero = await readCatalogDocOrFallback('hero_products', heroFile, defaultHero, { forceFresh });
      const data = normalizeHeroMedia(rawHero);
      res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
      res.end(JSON.stringify({ success: true, heroProducts: data }));
      return;
    } else if (req.method === 'POST') {
      let bodyData = '';
      req.on('data', chunk => bodyData += chunk);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(bodyData || '{}');
          await writeCatalogDocAndLocal('hero_products', heroFile, payload);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, heroProducts: payload }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  if (reqPath === '/api/banners') {
    const bannersFile = path.join(PUBLIC_DIR, 'data', 'banners.json');
    if (req.method === 'GET') {
      const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
      const banners = await readCatalogDocOrFallback('banners', bannersFile, [], { forceFresh });
      res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
      res.end(JSON.stringify(Array.isArray(banners) ? banners : []));
      return;
    } else if (req.method === 'POST') {
      let bodyData = '';
      req.on('data', chunk => bodyData += chunk);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(bodyData || '{}');
          let banners = await readCatalogDocStrictForWrite('banners', bannersFile, []);
          if (!Array.isArray(banners)) banners = [];
          if (Array.isArray(payload)) {
            banners = payload;
          } else {
            const b = {
              id: payload.id || ('banner_' + Date.now().toString(36)),
              title: String(payload.title || '').trim(),
              subtitle: String(payload.subtitle || '').trim(),
              badge: String(payload.badge || '').trim(),
              code: String(payload.code || '').trim().toUpperCase(),
              imageUrl: String(payload.imageUrl || '').trim(),
              active: payload.active !== false,
              updatedAt: new Date().toISOString()
            };
            const idx = banners.findIndex(item => item.id === b.id);
            if (idx >= 0) banners[idx] = { ...banners[idx], ...b };
            else banners.unshift(b);
          }
          await writeCatalogDocAndLocal('banners', bannersFile, banners);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, banners }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: false, error: err.message }));
        }
      });
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/banners/delete') {
    let bodyData = '';
    req.on('data', chunk => bodyData += chunk);
    req.on('end', async () => {
      try {
        const { id } = JSON.parse(bodyData || '{}');
        const bannersFile = path.join(PUBLIC_DIR, 'data', 'banners.json');
        let banners = await readCatalogDocStrictForWrite('banners', bannersFile, []);
        if (!Array.isArray(banners)) banners = [];
        banners = banners.filter(b => b.id !== id);
        await writeCatalogDocAndLocal('banners', bannersFile, banners);
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true, banners }));
      } catch (err) {
        res.writeHead(400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // API ROUTE 1: POST /api/scan-food
  // -------------------------------------------------------------
  if (req.method === 'POST' && reqPath === '/api/scan-food') {
    let bodyData = '';
    req.on('data', chunk => {
      bodyData += chunk;
      // Guard against payloads larger than 40MB
      if (bodyData.length > 40 * 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Payload too large. Please upload smaller images." }));
        req.destroy();
      }
    });

    req.on('end', async () => {
      try {
        const payload = JSON.parse(bodyData || '{}');
        const apiKey = process.env.GEMINI_API_KEY || req.headers['x-gemini-api-key'] || payload.apiKey || '';

        let extractedFromVision = null;
        if (apiKey && payload.images && payload.images.length > 0) {
          try {
            extractedFromVision = await callGeminiVision(apiKey, payload.images, payload.userNotes || '');
          } catch (apiErr) {
            console.warn("Gemini Vision API fallback to local scientific engine:", apiErr.message);
          }
        }

        // Merge vision findings with client inputs - giving absolute priority to verified Vision OCR
        const mergedNutrients = { ...(payload.nutrients || {}) };
        if (extractedFromVision?.nutritionTable) {
          const vt = extractedFromVision.nutritionTable;
          if (vt.calories) mergedNutrients.calories = vt.calories;
          if (vt.protein !== undefined && vt.protein !== null) mergedNutrients.protein = vt.protein;
          if (vt.carbs !== undefined && vt.carbs !== null) mergedNutrients.carbs = vt.carbs;
          if (vt.totalSugar !== undefined && vt.totalSugar !== null) mergedNutrients.totalSugar = vt.totalSugar;
          if (vt.addedSugar !== undefined && vt.addedSugar !== null) mergedNutrients.addedSugar = vt.addedSugar;
          if (vt.saturatedFat !== undefined && vt.saturatedFat !== null) mergedNutrients.saturatedFat = vt.saturatedFat;
          if (vt.transFat !== undefined && vt.transFat !== null) mergedNutrients.transFat = vt.transFat;
          if (vt.sodium !== undefined && vt.sodium !== null) mergedNutrients.sodium = vt.sodium;
          if (vt.dietaryFiber !== undefined && vt.dietaryFiber !== null) mergedNutrients.dietaryFiber = vt.dietaryFiber;
        }

        const mergedPayload = {
          productName: (extractedFromVision?.productName && extractedFromVision.productName !== 'Scanned Product')
            ? extractedFromVision.productName
            : (payload.productName || 'Scanned Food Product'),
          brandName: extractedFromVision?.brandName || payload.brandName || 'Packaged Goods',
          rawIngredients: extractedFromVision?.rawIngredients || payload.rawIngredients || payload.ingredientsText || '',
          rawNutrition: payload.rawNutrition || '',
          rawDates: extractedFromVision?.rawDates || payload.rawDates || payload.datesText || '',
          nutrientsInput: mergedNutrients,
          extractedText: extractedFromVision?.rawIngredients || payload.extractedText || ''
        };

        const finalReport = analyzeFoodData(mergedPayload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(finalReport));
      } catch (err) {
        console.error("Error analyzing food scan:", err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Failed to complete food quality analysis: " + err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // API ROUTE 2: POST /api/ask-food-ai
  // -------------------------------------------------------------
  if (req.method === 'POST' && reqPath === '/api/ask-food-ai') {
    let bodyData = '';
    req.on('data', chunk => {
      bodyData += chunk;
      if (bodyData.length > 5 * 1024 * 1024) req.destroy();
    });

    req.on('end', async () => {
      try {
        const payload = JSON.parse(bodyData || '{}');
        const { productContext, question } = payload;
        if (!question) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: "Question is required." }));
          return;
        }

        const apiKey = process.env.GEMINI_API_KEY || req.headers['x-gemini-api-key'] || payload.apiKey || '';
        let answerText = '';

        if (apiKey && productContext) {
          try {
            answerText = await callGeminiQnA(apiKey, productContext, question);
          } catch (geminiErr) {
            console.warn("Gemini QnA fallback to rule engine:", geminiErr.message);
            answerText = ruleBasedQnA(productContext, question);
          }
        } else {
          answerText = ruleBasedQnA(productContext || {}, question);
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ answer: answerText }));
      } catch (err) {
        console.error("Error in ask-food-ai:", err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Could not answer question: " + err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // API ROUTE 3: POST /api/food-ai-lookup
  // Universal Food & Grain Nutrition Intelligence
  // -------------------------------------------------------------
  if (req.method === 'POST' && reqPath === '/api/food-ai-lookup') {
    let bodyData = '';
    req.on('data', chunk => bodyData += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(bodyData || '{}');
        const query = (payload.query || payload.foodName || '').trim();
        const apiKey = process.env.GEMINI_API_KEY || req.headers['x-gemini-api-key'] || payload.apiKey || '';

        const foodData = await resolveFoodAiData(query, apiKey);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(foodData));
      } catch (err) {
        console.error("Error in food-ai-lookup:", err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: "Failed to resolve food details: " + err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // DEDICATED STREAMING APK & AAB DOWNLOAD ROUTES (WITH RANGE SUPPORT & NO BUFFERING)
  // -------------------------------------------------------------
  function serveApkFile(target, filename, req, res) {
    if (!target || !fs.existsSync(target)) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end('APK file not found on server');
      return;
    }
    const stat = fs.statSync(target);
    const totalSize = stat.size;
    const range = req.headers.range;

    const baseHeaders = {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no' // Instructs Nginx not to buffer large binaries to prevent 500 error
    };

    if (req.method === 'HEAD') {
      res.writeHead(200, { ...baseHeaders, 'Content-Length': totalSize });
      res.end();
      return;
    }

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

      if (isNaN(start) || start >= totalSize || (parts[1] && isNaN(end)) || start > end) {
        res.writeHead(416, {
          'Content-Range': `bytes */${totalSize}`,
          'Access-Control-Allow-Origin': '*'
        });
        res.end();
        return;
      }

      const chunkSize = (end - start) + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': chunkSize
      });

      const stream = fs.createReadStream(target, { start, end });
      stream.on('error', (err) => {
        console.error('APK Range Stream error:', err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      req.on('close', () => {
        stream.destroy();
      });
      stream.pipe(res);
    } else {
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': totalSize
      });

      const stream = fs.createReadStream(target);
      stream.on('error', (err) => {
        console.error('APK Stream error:', err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      req.on('close', () => {
        stream.destroy();
      });
      stream.pipe(res);
    }
  }

  if (['/download-admin-apk', '/nutrolix-admin.apk', '/Nutrolix-Admin.apk', '/admin.apk'].includes(reqPath)) {
    const adminApkProper = path.join(PUBLIC_DIR, 'Nutrolix-Admin.apk');
    const adminApkLower = path.join(PUBLIC_DIR, 'nutrolix-admin.apk');
    const custApk = path.join(PUBLIC_DIR, 'Nutrolix-Customer.apk');
    const fallbackApk = path.join(__dirname, 'Nutrolix-Customer.apk');
    const target = fs.existsSync(adminApkProper)
      ? adminApkProper
      : (fs.existsSync(adminApkLower) ? adminApkLower : (fs.existsSync(custApk) ? custApk : fallbackApk));
    serveApkFile(target, 'Nutrolix-Admin.apk', req, res);
    return;
  }

  if (['/download-customer-apk', '/nutrolix-customer.apk', '/Nutrolix-Customer.apk', '/customer.apk', '/app.apk', '/apk', '/download-apk'].includes(reqPath)) {
    const custApk = path.join(PUBLIC_DIR, 'Nutrolix-Customer.apk');
    const custApkLower = path.join(PUBLIC_DIR, 'nutrolix-customer.apk');
    const fallbackApk = path.join(__dirname, 'Nutrolix-Customer.apk');
    const target = fs.existsSync(custApk) ? custApk : (fs.existsSync(custApkLower) ? custApkLower : fallbackApk);
    serveApkFile(target, 'Nutrolix-Customer.apk', req, res);
    return;
  }

  if (['/nutrolix-live.apk', '/nutrolix.apk', '/app-debug.apk'].includes(reqPath)) {
    const target = path.join(PUBLIC_DIR, 'Nutrolix-Customer.apk');
    serveApkFile(target, 'Nutrolix.apk', req, res);
    return;
  }

  if (['/download-aab', '/nutrolix-release.aab', '/Nutrolix-Customer.aab', '/aab'].includes(reqPath)) {
    const aabProper = path.join(PUBLIC_DIR, 'Nutrolix-Customer.aab');
    const aabFile = fs.existsSync(aabProper) ? aabProper : path.join(PUBLIC_DIR, 'nutrolix-release.aab');
    if (fs.existsSync(aabFile)) {
      serveApkFile(aabFile, 'Nutrolix-Customer.aab', req, res);
      return;
    }
  }

  if (reqPath === '/download' || reqPath === '/download/') {
    reqPath = '/download.html';
  }

  // -------------------------------------------------------------
  // NUTROLIX NUTRITION STORE APIS
  // -------------------------------------------------------------
  if (reqPath === '/api/nutrition-products' || reqPath === '/api/nutrition-products/') {
    const productsFile = path.join(PUBLIC_DIR, 'data', 'nutrition_products.json');
    if (req.method === 'GET') {
      try {
        const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
        const localReviewsFallback = safeReadJson(path.join(PUBLIC_DIR, 'data', 'product_reviews.json'), []);
        const boundedReviewsPromise = Promise.race([
          loadAllMergedReviews(false).catch(() => localReviewsFallback),
          new Promise(resolve => setTimeout(() => resolve(localReviewsFallback), 2500))
        ]);
        const [prodMeta, liveReviews] = await Promise.all([
          readCatalogDocWithMeta('nutrition_products', productsFile, [], { forceFresh }),
          boundedReviewsPromise
        ]);
        const products = prodMeta.data;
        const normalized = Array.isArray(products)
          ? products.map(p => normalizeProductMediaFields(p, liveReviews))
          : [];
        const isAuthoritative = prodMeta.source !== 'static_fallback';
        const headers = isAuthoritative
          ? { ...getStorefrontCacheHeaders(parsedUrl), 'X-Nutrolix-Catalog-Source': prodMeta.source }
          : { ...NO_STORE_JSON_HEADERS, 'X-Nutrolix-Catalog-Source': 'fallback' };
        res.writeHead(200, headers);
        res.end(JSON.stringify(normalized));
      } catch (e) {
        res.writeHead(503, { ...NO_STORE_JSON_HEADERS, 'X-Nutrolix-Catalog-Source': 'error' });
        res.end(JSON.stringify({ error: 'Products temporarily unavailable' }));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const item = JSON.parse(body || '{}');
          if (item.category) {
            item.category = nutrolixCore.normalizeStoreCategory(item.category, item.title || item.name || '');
          }
          const hasVariantsPayload = Array.isArray(item.variants);
          const [productsRaw, liveReviews] = await Promise.all([
            readCatalogDocStrictForWrite('nutrition_products', productsFile, []),
            loadAllMergedReviews().catch(() => [])
          ]);
          const products = Array.isArray(productsRaw) ? productsRaw : [];
          const existingIdx = products.findIndex(p => p.id === item.id);
          let savedItem;
          if (existingIdx >= 0) {
            const existingProd = products[existingIdx] || {};
            const nextVariantsConfigured = hasVariantsPayload ? true : Boolean(existingProd.variantsConfigured);
            const nextVariants = hasVariantsPayload
              ? nutrolixCore.normalizeProductVariants(item.variants, { id: item.id, variantsConfigured: true })
              : existingProd.variants;
            const merged = {
              ...existingProd,
              ...item,
              variants: nextVariants,
              variantsConfigured: nextVariantsConfigured,
              reviews: Array.isArray(item.reviews) ? item.reviews : existingProd.reviews
            };
            savedItem = normalizeProductMediaFields(merged, liveReviews);
            products[existingIdx] = savedItem;
          } else {
            if (!item.id) item.id = 'prod_' + Date.now().toString(36);
            item.variantsConfigured = true;
            item.variants = nutrolixCore.normalizeProductVariants(item.variants, { id: item.id, variantsConfigured: true });
            savedItem = normalizeProductMediaFields(item, liveReviews);
            products.unshift(savedItem);
          }
          const writeRes = await writeCatalogDocAndLocal('nutrition_products', productsFile, products);
          const finalProducts = (writeRes && Array.isArray(writeRes.data)) ? writeRes.data : products;
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, persistedToCloud: Boolean(writeRes && writeRes.persistedToCloud), product: savedItem, products: finalProducts }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: false, error: err.message, code: err.code || 'PRODUCT_SAVE_ERROR' }));
        }
      });
      return;
    } else if (req.method === 'DELETE') {
      try {
        const id = parsedUrl.query.id;
        let products = await readCatalogDocStrictForWrite('nutrition_products', productsFile, []);
        if (id) products = products.filter(p => String(p.id) !== String(id));
        const writeRes = await writeCatalogDocAndLocal('nutrition_products', productsFile, products);
        const finalProducts = (writeRes && Array.isArray(writeRes.data)) ? writeRes.data : products;
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true, persistedToCloud: Boolean(writeRes && writeRes.persistedToCloud), products: finalProducts }));
      } catch (err) {
        res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: err.message, code: err.code || 'PRODUCT_DELETE_ERROR' }));
      }
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/nutrition-products/delete') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { id } = JSON.parse(body || '{}');
        const productsFile = path.join(PUBLIC_DIR, 'data', 'nutrition_products.json');
        let products = await readCatalogDocStrictForWrite('nutrition_products', productsFile, []);
        products = products.filter(p => String(p.id) !== String(id));
        const writeRes = await writeCatalogDocAndLocal('nutrition_products', productsFile, products);
        const finalProducts = (writeRes && Array.isArray(writeRes.data)) ? writeRes.data : products;
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true, persistedToCloud: Boolean(writeRes && writeRes.persistedToCloud), products: finalProducts }));
      } catch (err) {
        res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: err.message, code: err.code || 'PRODUCT_DELETE_ERROR' }));
      }
    });
    return;
  }

  // Google Reviews API (Firestore-backed across devices)
  if (reqPath === '/api/google-reviews') {
    const reviewsFile = path.join(PUBLIC_DIR, 'data', 'google_reviews.json');
    const defaultGoogleData = {
      profileUrl: "https://share.google/VKolmxSnf5D05l7pu",
      rating: 4.9,
      totalReviews: 148,
      reviews: []
    };
    const normalizeGoogleReviewItem = (r) => {
      if (!r || typeof r !== 'object') return null;
      const authorName = String(r.authorName || r.author || 'Verified Customer').trim();
      const reviewText = String(r.reviewText || r.text || '').trim();
      return {
        ...r,
        author: authorName,
        authorName,
        text: reviewText,
        reviewText,
        rating: Math.min(5, Math.max(1, Number(r.rating || 5) || 5)),
        relativeTime: r.relativeTime || 'Recent'
      };
    };

    if (req.method === 'GET') {
      try {
        const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
        const data = await readCatalogDocOrFallback('google_reviews', reviewsFile, defaultGoogleData, { forceFresh });
        const list = (Array.isArray(data.reviews) ? data.reviews : (Array.isArray(data.featuredReviews) ? data.featuredReviews : []))
          .map(normalizeGoogleReviewItem)
          .filter(Boolean);
        res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
        res.end(JSON.stringify({ ...defaultGoogleData, ...data, reviews: list, featuredReviews: list }));
      } catch (e) {
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ ...defaultGoogleData, featuredReviews: [] }));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          let current = await readCatalogDocOrFallback('google_reviews', reviewsFile, defaultGoogleData);
          if (!current || typeof current !== 'object') current = { ...defaultGoogleData };
          if (!Array.isArray(current.reviews)) current.reviews = [];
          if (payload.action === 'delete') {
            const idx = Number(payload.index);
            if (Number.isInteger(idx) && idx >= 0 && idx < current.reviews.length) {
              current.reviews.splice(idx, 1);
            } else if (payload.authorName || payload.author) {
              const targetAuthor = String(payload.authorName || payload.author).trim().toLowerCase();
              const targetText = String(payload.reviewText || payload.text || '').trim().toLowerCase();
              current.reviews = current.reviews.filter(r => {
                const a = String(r.authorName || r.author || '').trim().toLowerCase();
                const t = String(r.reviewText || r.text || '').trim().toLowerCase();
                return !(a === targetAuthor && (!targetText || t === targetText));
              });
            }
          } else if (payload.review) {
            const norm = normalizeGoogleReviewItem(payload.review);
            if (norm) current.reviews.unshift(norm);
            current.totalReviews = (Number(current.totalReviews) || 148) + 1;
          } else if (payload.author || payload.authorName) {
            const norm = normalizeGoogleReviewItem(payload);
            if (norm) current.reviews.unshift(norm);
            current.totalReviews = (Number(current.totalReviews) || 148) + 1;
          } else if (Array.isArray(payload.reviews)) {
            current = { ...current, ...payload, reviews: payload.reviews.map(normalizeGoogleReviewItem).filter(Boolean) };
          }
          current.featuredReviews = current.reviews;
          current.lastSynced = new Date().toISOString();
          await writeCatalogDocAndLocal('google_reviews', reviewsFile, current);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, lastSynced: current.lastSynced, totalReviews: current.totalReviews || 148, reviews: current.reviews, featuredReviews: current.reviews }));
        } catch (err) {
          res.writeHead(400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: false, error: err.message }));
        }
      });
      return;
    }
  }

  // Video Reviews API (YouTube Shorts — Firestore-backed across devices)
  if (reqPath === '/api/video-reviews') {
    const vidsFile = path.join(PUBLIC_DIR, 'data', 'video_reviews.json');
    if (req.method === 'GET') {
      try {
        const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
        const vids = await readCatalogDocOrFallback('video_reviews', vidsFile, [], { forceFresh });
        res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
        res.end(JSON.stringify(Array.isArray(vids) ? vids : []));
      } catch (e) {
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify([]));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const item = JSON.parse(body || '{}');
          let vids = await readCatalogDocOrFallback('video_reviews', vidsFile, []);
          if (!Array.isArray(vids)) vids = [];
          if (!item.id) item.id = 'vid_' + Date.now().toString(36);

          // Extract clean YouTube video ID across shorts/, watch?v=, youtu.be/, embed/
          const rawUrl = String(item.youtubeUrl || item.youtubeId || '').trim();
          let yId = '';
          const ytMatch = rawUrl.match(/(?:shorts\/|embed\/|youtu\.be\/|[?&]v=)([a-zA-Z0-9_-]{6,})/);
          if (ytMatch && ytMatch[1]) {
            yId = ytMatch[1];
          } else if (/^[a-zA-Z0-9_-]{11}$/.test(rawUrl)) {
            yId = rawUrl;
          }
          if (yId) {
            item.youtubeId = yId;
            item.embedUrl = `https://www.youtube.com/embed/${yId}?autoplay=1&mute=1&loop=1&playlist=${yId}&enablejsapi=1&controls=0&modestbranding=1`;
            if (!item.thumbnail) item.thumbnail = `https://i.ytimg.com/vi/${yId}/hqdefault.jpg`;
          }

          const existingIdx = vids.findIndex(v => v.id === item.id);
          if (existingIdx >= 0) {
            vids[existingIdx] = { ...vids[existingIdx], ...item };
          } else {
            vids.unshift(item);
          }
          await writeCatalogDocAndLocal('video_reviews', vidsFile, vids);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, item }));
        } catch (err) {
          res.writeHead(400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/video-reviews/delete') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { id } = JSON.parse(body || '{}');
        const vidsFile = path.join(PUBLIC_DIR, 'data', 'video_reviews.json');
        let vids = await readCatalogDocOrFallback('video_reviews', vidsFile, []);
        if (!Array.isArray(vids)) vids = [];
        vids = vids.filter(v => v.id !== id);
        await writeCatalogDocAndLocal('video_reviews', vidsFile, vids);
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Blogs API (Full CRUD)
  if (reqPath === '/api/blogs') {
    const blogsFile = path.join(PUBLIC_DIR, 'data', 'blogs.json');
    if (req.method === 'GET') {
      try {
        const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
        const blogs = await readCatalogDocOrFallback('blogs', blogsFile, [], { forceFresh });
        const normalized = Array.isArray(blogs) ? blogs.map(normalizeSingleImageRecord) : [];
        res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
        res.end(JSON.stringify(normalized));
      } catch (e) {
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify([]));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const blog = JSON.parse(body || '{}');
          let blogs = await readCatalogDocStrictForWrite('blogs', blogsFile, []);
          if (!blog.id) blog.id = 'blog_' + Date.now().toString(36);
          if (!blog.date) blog.date = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
          if (!blog.readTime) blog.readTime = '4 min read';

          const existingIdx = blogs.findIndex(b => b.id === blog.id);
          if (existingIdx >= 0) {
            blogs[existingIdx] = { ...blogs[existingIdx], ...blog };
          } else {
            blogs.unshift(blog);
          }
          await writeCatalogDocAndLocal('blogs', blogsFile, blogs);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, blog }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/blogs/delete') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { id } = JSON.parse(body || '{}');
        const blogsFile = path.join(PUBLIC_DIR, 'data', 'blogs.json');
        let blogs = await readCatalogDocStrictForWrite('blogs', blogsFile, []);
        blogs = blogs.filter(b => b.id !== id);
        await writeCatalogDocAndLocal('blogs', blogsFile, blogs);
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true }));
      } catch (err) {
        res.writeHead(400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Free Server-Side Reverse Geocoding (OpenStreetMap Nominatim + BigDataCloud + India Post PIN verification)
  if (req.method === 'POST' && reqPath === '/api/location/reverse-geocode') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const lat = payload.lat ?? payload.latitude;
        const lon = payload.lon ?? payload.lng ?? payload.longitude;
        const result = await nutrolixCore.reverseGeocodeFree(lat, lon, {
          nativeGeocoder: payload.nativeGeocoder || null
        });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, fallbackRequired: true, code: 'BAD_REQUEST', error: err.message }));
      }
    });
    return;
  }

  // India Post 6-digit PIN lookup helper
  if (req.method === 'GET' && reqPath === '/api/location/pincode') {
    const cleanPin = String(parsedUrl.query.pin || parsedUrl.query.pincode || '').replace(/\D/g, '').slice(0, 6);
    if (cleanPin.length !== 6) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ success: false, error: 'Valid 6-digit PIN code is required.' }));
      return;
    }
    const known = nutrolixCore.KNOWN_INDIA_POST_PIN_MAP[cleanPin];
    if (known) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ success: true, ...known }));
      return;
    }
    const offices = await nutrolixCore.lookupIndiaPostByPincode(cleanPin);
    if (offices.length > 0) {
      const po = offices.find((p) => String(p.DeliveryStatus || '').toLowerCase() === 'delivery') || offices[0];
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({
        success: true,
        pincode: cleanPin,
        area: po.Name || '',
        city: [po.Block && po.Block !== 'NA' ? po.Block : '', po.District || po.Division || ''].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', '),
        state: po.State || '',
        district: po.District || ''
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ success: false, pincode: cleanPin }));
    return;
  }

  // ZipyPost Official White-Label Tracking Widget Proxy (Strictly Allowlisted Nutrolix Seller ID 2327)
  if (reqPath === '/api/zipypost-widget') {
    const zpHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS'
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, zpHeaders);
      res.end();
      return;
    }
    if (req.method === 'GET') {
      try {
        const forceRefresh = reqUrl.searchParams.get('fresh') === '1';
        const data = await zipyPostAdapter.fetchZipyPostWidgetHtml(forceRefresh);
        res.writeHead(data.ok ? 200 : 502, zpHeaders);
        res.end(JSON.stringify({
          success: Boolean(data.ok),
          html: data.html || '',
          widgetUrl: data.widgetUrl || zipyPostAdapter.ZIPYPOST_WIDGET_URL,
          error: data.ok ? undefined : (data.error || 'Unable to load ZipyPost tracking widget.')
        }));
      } catch (err) {
        res.writeHead(502, zpHeaders);
        res.end(JSON.stringify({
          success: false,
          html: '',
          widgetUrl: zipyPostAdapter.ZIPYPOST_WIDGET_URL,
          error: (err && err.message) || 'Unable to load ZipyPost tracking widget.'
        }));
      }
      return;
    }
  }

  // Privacy-Safe Single Order & White-Label Shipment Live Tracking API (Signed tracking_slug, Order ID or AWB + ZipyPost Hook)
  if (reqPath === '/api/orders/track' || reqPath === '/api/nutrition-orders/track' || reqPath === '/api/shipment-track') {
    const trackCorsHeaders = {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS'
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, trackCorsHeaders);
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { ...trackCorsHeaders, 'Allow': 'GET' });
      res.end(JSON.stringify({ success: false, error: 'Method not allowed.' }));
      return;
    }
    const rawTrackInput = parsedUrl.query.slug || parsedUrl.query.token || parsedUrl.query.orderId || parsedUrl.query.id || parsedUrl.query.awb || '';
    const cleanQuery = trackingSlugUtil.extractCleanTrackingQuery(rawTrackInput);
    if (!/^[A-Za-z0-9_.-]{4,140}$/.test(cleanQuery)) {
      res.writeHead(400, trackCorsHeaders);
      res.end(JSON.stringify({ success: false, error: 'Please enter a valid Order ID, AWB number, or Nutrolix tracking link.' }));
      return;
    }

    // Cryptographic validation for signed tracking_slug links (ntx1-...)
    let isVerifiedSignedLink = false;
    let resolvedOrderIdFromSlug = '';
    const sigCheck = trackingSlugUtil.verifySignedTrackingSlug(cleanQuery);
    if (sigCheck.isSignedFormat) {
      if (sigCheck.valid && sigCheck.orderId) {
        isVerifiedSignedLink = true;
        resolvedOrderIdFromSlug = sigCheck.orderId;
      } else {
        // Fallback check against persisted trackingSlugs/{slug} doc in case signing secret rotated
        try {
          const slugMapDoc = await nutrolixCore.firestoreGetFirstAvailable(`trackingSlugs/${cleanQuery}`);
          if (slugMapDoc && slugMapDoc.orderId) {
            isVerifiedSignedLink = true;
            resolvedOrderIdFromSlug = String(slugMapDoc.orderId).trim();
          }
        } catch (_) {}
        if (!resolvedOrderIdFromSlug) {
          res.writeHead(403, trackCorsHeaders);
          res.end(JSON.stringify({
            success: false,
            code: 'INVALID_TRACKING_LINK',
            error: sigCheck.error || 'This tracking link is invalid or unauthorized. Please open the original link from your Nutrolix WhatsApp message.'
          }));
          return;
        }
      }
    }

    try {
      const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
      const localOrders = safeReadJson(ordersFile, []);
      const effectiveQuery = resolvedOrderIdFromSlug || cleanQuery;
      const effectiveQueryLower = effectiveQuery.toLowerCase();
      const cleanQueryLower = cleanQuery.toLowerCase();

      const normalizeFoundOrder = (rawDoc, fallbackId = '') => {
        if (!rawDoc || typeof rawDoc !== 'object') return null;
        const cleanDoc = { ...rawDoc };
        const oid = String(cleanDoc.orderId || cleanDoc.id || cleanDoc.orderNumber || cleanDoc._docId || fallbackId || effectiveQuery).trim();
        cleanDoc.id = oid;
        cleanDoc.orderId = oid;
        delete cleanDoc._docId;
        delete cleanDoc._docName;
        return cleanDoc;
      };

      const matchesOrderRecord = (o) => {
        if (!o || typeof o !== 'object') return false;
        const oid = String(o.orderId || o.id || '').trim().toLowerCase();
        const ordNum = String(o.orderNumber || '').trim().toLowerCase();
        const docId = String(o._docId || '').trim().toLowerCase();
        const awb = String(o.trackingNumber || o.awb || '').trim().toLowerCase();
        const slug = String(o.trackingSlug || '').trim().toLowerCase();
        const txnid = String(o.txnid || '').trim().toLowerCase();
        return (
          oid === effectiveQueryLower ||
          oid === cleanQueryLower ||
          (ordNum && (ordNum === effectiveQueryLower || ordNum === cleanQueryLower)) ||
          (docId && (docId === effectiveQueryLower || docId === cleanQueryLower)) ||
          (slug && slug === cleanQueryLower) ||
          (txnid && txnid === cleanQueryLower) ||
          (!sigCheck.isSignedFormat && awb && awb === cleanQueryLower)
        );
      };

      let hadFirestoreTransientError = false;
      let hadFirestoreQuotaExceeded = false;
      const noteDetailedReadOutcome = (det) => {
        if (det && det.transientError) hadFirestoreTransientError = true;
        if (det && det.quotaExceeded) hadFirestoreQuotaExceeded = true;
      };

      let found = (Array.isArray(localOrders) ? localOrders : []).find(matchesOrderRecord) || null;

      // 1. Check warm in-memory orders cache first (0 Firestore reads!)
      if (!found && Array.isArray(ORDERS_MEM_CACHE.val) && (Date.now() - ORDERS_MEM_CACHE.ts) < ORDERS_MEM_TTL_MS) {
        found = ORDERS_MEM_CACHE.val.find(matchesOrderRecord) || null;
      }

      // 2. If not a signed slug, also check trackingSlugs/{cleanQuery} mapping doc in Firestore (handles custom/legacy slugs)
      if (!found && !resolvedOrderIdFromSlug) {
        try {
          const slugRes = await nutrolixCore.firestoreGetFirstAvailableDetailed(`trackingSlugs/${cleanQuery}`);
          noteDetailedReadOutcome(slugRes);
          if (slugRes.found && slugRes.doc && slugRes.doc.orderId) {
            resolvedOrderIdFromSlug = String(slugRes.doc.orderId).trim();
            isVerifiedSignedLink = true;
          }
        } catch (_) {}
      }

      // 3. Direct O(1) Firestore lookup on orders/{orderId} (handles exact case + uppercase + lowercase IDs across both DBs)
      const memCacheWarm = Array.isArray(ORDERS_MEM_CACHE.val) && (Date.now() - ORDERS_MEM_CACHE.ts) < ORDERS_MEM_TTL_MS;
      const candidateOrderIds = Array.from(new Set([
        found ? String(found.orderId || found.id || '').trim() : '',
        resolvedOrderIdFromSlug,
        effectiveQuery,
        effectiveQuery.toUpperCase(),
        effectiveQuery.toLowerCase(),
        cleanQuery
      ].filter(Boolean)));

      if (!found || !memCacheWarm || (found && (!Array.isArray(found.items) || found.items.length === 0))) {
        for (const candId of candidateOrderIds) {
          try {
            const fsRes = await nutrolixCore.firestoreGetFirstAvailableDetailed('orders/' + candId);
            noteDetailedReadOutcome(fsRes);
            const fsDoc = fsRes && fsRes.found ? fsRes.doc : null;
            if (fsDoc && (fsDoc.orderId || fsDoc.id || fsDoc.orderNumber || fsDoc.status || fsDoc.items || fsDoc.grandTotal !== undefined || fsDoc.total !== undefined)) {
              const cleanDoc = normalizeFoundOrder(fsDoc, candId);
              found = found ? { ...found, ...cleanDoc } : cleanDoc;
              break;
            }
          } catch (_) {}
        }
      }

      // 4. Fallback: check live Firestore latest_orders_feed (1-doc read, now also stores items/trackingSlug/deliveryAddress!)
      if (!found) {
        try {
          const feedRes = await nutrolixCore.firestoreGetFirstAvailableDetailed('catalogStore/latest_orders_feed');
          noteDetailedReadOutcome(feedRes);
          if (feedRes.found && feedRes.doc && feedRes.doc.dataJson) {
            const parsedFeed = JSON.parse(feedRes.doc.dataJson);
            if (Array.isArray(parsedFeed)) {
              const matchedFeed = parsedFeed.find(matchesOrderRecord);
              if (matchedFeed) found = normalizeFoundOrder(matchedFeed);
            }
          }
        } catch (_) {}
        if (!found) {
          try {
            const feedDoc = await readCatalogDocOrFallback('latest_orders_feed', ordersFile, []);
            const feedArr = Array.isArray(feedDoc) ? feedDoc : (feedDoc && Array.isArray(feedDoc.orders) ? feedDoc.orders : []);
            const matchedFeed = feedArr.find(matchesOrderRecord);
            if (matchedFeed) found = normalizeFoundOrder(matchedFeed);
          } catch (_) {}
        }
      }

      // 5. Fallback: bounded Firestore field queries across BOTH DBs on trackingSlug, orderId, id, orderNumber, txnid (+ trackingNumber for non-signed AWB)
      // CRITICAL: Never skip orderId/id/orderNumber when sigCheck.isSignedFormat is true — decoded orderId is HMAC-verified!
      if (!found) {
        const queryFields = sigCheck.isSignedFormat
          ? ['trackingSlug', 'orderId', 'id', 'orderNumber', 'txnid']
          : ['trackingSlug', 'trackingNumber', 'orderId', 'id', 'orderNumber', 'txnid'];
        const idQueryVariants = Array.from(new Set([
          resolvedOrderIdFromSlug,
          effectiveQuery,
          effectiveQuery.toUpperCase(),
          effectiveQuery.toLowerCase(),
          cleanQuery
        ].filter(Boolean)));
        for (const fieldName of queryFields) {
          if (found) break;
          const qVals = (fieldName === 'orderId' || fieldName === 'id' || fieldName === 'orderNumber')
            ? idQueryVariants
            : [cleanQuery];
          for (const qVal of qVals) {
            if (found) break;
            const structuredQuery = {
              from: [{ collectionId: 'orders' }],
              where: {
                fieldFilter: {
                  field: { fieldPath: fieldName },
                  op: 'EQUAL',
                  value: { stringValue: String(qVal) }
                }
              },
              limit: 1
            };
            for (const dbId of nutrolixCore.BOTH_DB_IDS) {
              try {
                const hits = await nutrolixCore.firestoreRunQuery(structuredQuery, '', dbId);
                if (Array.isArray(hits) && hits.length > 0 && hits[0]) {
                  found = normalizeFoundOrder(hits[0]);
                  break;
                }
              } catch (_) {}
            }
          }
        }
      }

      // 6. PayU Pending / S2S Auto-Recovery: if an online order's PayU webhook/redirect lagged or was never promoted from payuPendingOrders
      if (!found) {
        let pendDoc = null;
        for (const candId of candidateOrderIds) {
          if (pendDoc) break;
          try {
            const pRes = await nutrolixCore.firestoreGetFirstAvailableDetailed('payuPendingOrders/' + candId);
            noteDetailedReadOutcome(pRes);
            if (pRes.found && pRes.doc) pendDoc = pRes.doc;
          } catch (_) {}
        }
        if (!pendDoc) {
          for (const qField of ['orderId', 'id', 'txnid']) {
            if (pendDoc) break;
            for (const qVal of Array.from(new Set([effectiveQuery, effectiveQuery.toUpperCase(), cleanQuery].filter(Boolean)))) {
              if (pendDoc) break;
              const pq = {
                from: [{ collectionId: 'payuPendingOrders' }],
                where: { fieldFilter: { field: { fieldPath: qField }, op: 'EQUAL', value: { stringValue: String(qVal) } } },
                limit: 1
              };
              for (const dbId of nutrolixCore.BOTH_DB_IDS) {
                const hits = await nutrolixCore.firestoreRunQuery(pq, '', dbId).catch(() => []);
                if (Array.isArray(hits) && hits[0]) {
                  pendDoc = hits[0];
                  break;
                }
              }
            }
          }
        }

        let relatedTxns = [];
        for (const qVal of Array.from(new Set([effectiveQuery, effectiveQuery.toUpperCase(), cleanQuery].filter(Boolean)))) {
          const tq = {
            from: [{ collectionId: 'payuTransactions' }],
            where: { fieldFilter: { field: { fieldPath: 'orderId' }, op: 'EQUAL', value: { stringValue: String(qVal) } } },
            limit: 5
          };
          for (const dbId of nutrolixCore.BOTH_DB_IDS) {
            const hits = await nutrolixCore.firestoreRunQuery(tq, '', dbId).catch(() => []);
            if (Array.isArray(hits) && hits.length > 0) relatedTxns.push(...hits);
          }
        }

        const candidateTxnids = Array.from(new Set([
          pendDoc && pendDoc.txnid,
          ...(pendDoc && Array.isArray(pendDoc.attemptTxnids) ? pendDoc.attemptTxnids : []),
          ...relatedTxns.map(t => t && (t.txnid || t._docId))
        ].map(x => String(x || '').trim()).filter(t => /^[A-Za-z0-9_-]{4,64}$/.test(t))));

        if (candidateTxnids.length > 0) {
          try {
            const verifyRes = await payuReconcile.verifyPayuTransactionsFromGateway(candidateTxnids, {
              key: PAYU_KEY,
              salt: PAYU_SALT,
              paymentUrl: PAYU_PAYMENT_URL,
              timeoutMs: 7000
            });
            if (verifyRes && verifyRes.ok && verifyRes.transactions) {
              for (const tid of candidateTxnids) {
                const gw = verifyRes.transactions[tid];
                if (!gw || !gw.isPaid) continue;
                const matchedTxn = relatedTxns.find(t => String((t && (t.txnid || t._docId)) || '').trim() === tid) || null;
                const targetOrdId = String((pendDoc && (pendDoc.orderId || pendDoc.id)) || (matchedTxn && matchedTxn.orderId) || effectiveQuery).trim();
                const confirmedRes = await confirmPaidPayuOrder({
                  safeOrderId: targetOrdId,
                  safeTxnid: tid,
                  mihpayid: gw.mihpayid,
                  paidAmount: gw.amount || gw.netAmountDebit || (pendDoc && (pendDoc.grandTotal || pendDoc.total)) || 0,
                  targetOrder: pendDoc || (matchedTxn && matchedTxn.orderSnapshot) || null,
                  txnDoc: matchedTxn,
                  isCodSettlementTxn: Boolean(matchedTxn && matchedTxn.isCodSettlement === true),
                  fallbackPhone: gw.phone || '',
                  fallbackName: gw.firstname || '',
                  verificationSource: 'track_s2s_auto_recover',
                  waTimeoutMs: 2500
                }).catch(() => null);
                if (confirmedRes && confirmedRes.ok && confirmedRes.order) {
                  found = normalizeFoundOrder(confirmedRes.order);
                  break;
                }
              }
            }
          } catch (_) {}
        }

        if (!found && pendDoc && (pendDoc.orderId || pendDoc.id)) {
          found = normalizeFoundOrder(pendDoc);
        }
      }

      // 7. Bounded paginated safety-net scan across BOTH Firestore DBs (catches auto-ID docs, case mismatches, or missing single-field indexes)
      if (!found && !nutrolixCore.isFirestoreQuotaExhausted()) {
        for (const dbId of nutrolixCore.BOTH_DB_IDS) {
          if (found) break;
          let pageToken = '';
          let scanned = 0;
          do {
            const page = await nutrolixCore.firestoreListCollectionPaginated('orders', dbId, 200, pageToken).catch(() => ({ docs: [], nextPageToken: '' }));
            const docs = Array.isArray(page.docs) ? page.docs : [];
            scanned += docs.length;
            const hit = docs.find(matchesOrderRecord);
            if (hit) {
              found = normalizeFoundOrder(hit);
              break;
            }
            pageToken = page.nextPageToken || '';
          } while (pageToken && scanned < 600);
        }
      }

      if (!found) {
        // Direct AWB live lookup on ZipyPost ONLY when query is not a signed slug (e.g., manual AWB entry)
        if (!sigCheck.isSignedFormat) {
          const directShipment = await zipyPostAdapter.fetchZipyPostShipment({
            awb: cleanQuery
          }).catch(() => null);

          if (directShipment && directShipment.liveCourierConnected) {
            const od = directShipment.orderDetails || {};
            const odItems = Array.isArray(od.items)
              ? od.items.map((it) => ({
                  id: '',
                  title: String(it.name || 'Nutrolix Item'),
                  variant: String(it.sku || ''),
                  quantity: Number(it.qty || 1),
                  price: Number(it.price || 0),
                  image: '',
                  addons: []
                }))
              : [];
            const directPayload = {
              success: true,
              guestTrackingView: true,
              verifiedTrackingLink: false,
              directAwbLookup: true,
              shipment: directShipment,
              order: {
                id: String(od.order_number || directShipment.awb || cleanQuery),
                orderId: String(od.order_number || directShipment.awb || cleanQuery),
                status: String(directShipment.currentStatus || 'In Transit'),
                statusUpdatedAt: (directShipment.checkpoints && directShipment.checkpoints[0] && directShipment.checkpoints[0].timestamp) || '',
                cancelReason: '',
                createdAt: String(od.order_date || directShipment.pickupDate || ''),
                timestamp: 0,
                courierName: String(directShipment.courier || 'Courier Partner'),
                trackingNumber: String(directShipment.awb || cleanQuery),
                trackingUrl: `${nutrolixSeo.SITE_ORIGIN}/track/${encodeURIComponent(directShipment.awb || cleanQuery)}`,
                paymentMethod: String(od.payment_mode || 'Shipment'),
                paymentStatus: 'Paid',
                subtotal: Number(od.total || 0),
                discount: 0,
                shipping: 0,
                grandTotal: Number(od.total || 0),
                items: odItems,
                customer: {
                  name: String((od.customer && od.customer.name) || 'Customer'),
                  phone: ''
                },
                deliveryAddress: {
                  city: String(directShipment.destination || (od.customer && od.customer.area) || ''),
                  state: '',
                  pincode: ''
                },
                guestTrackingView: true
              }
            };
            res.writeHead(200, trackCorsHeaders);
            res.end(JSON.stringify(directPayload));
            return;
          }
        }

        if (hadFirestoreTransientError || hadFirestoreQuotaExceeded) {
          res.writeHead(503, { ...trackCorsHeaders, 'Retry-After': '3' });
          res.end(JSON.stringify({
            success: false,
            code: 'TRACKING_TEMPORARILY_BUSY',
            error: 'Live tracking is temporarily busy. Please tap Retry in a moment.'
          }));
          return;
        }

        res.writeHead(404, trackCorsHeaders);
        res.end(JSON.stringify({ success: false, error: 'Order or AWB tracking number not found.' }));
        return;
      }

      // Support Prepaid, COD, Delivered, Cancelled, Refunded, and In-Transit orders cleanly.
      // Before rejecting a lingering PAYMENT_PENDING online draft, verify against PayU S2S once!
      const methodStr = String(found.paymentMethod || '').toLowerCase();
      const payStatusStr = String(found.paymentStatus || '').trim().toLowerCase();
      const orderStatusLower = String(found.status || '').trim().toLowerCase();
      const isOnlinePay = Boolean(found.txnid) || (/payu|online|upi|card|net.?bank/i.test(methodStr) && !/cod|cash/i.test(methodStr));
      let isAbandonedUnpaidOnlineDraft = isOnlinePay &&
        (payStatusStr.includes('pending_online') || payStatusStr.includes('payment_pending') || orderStatusLower === 'payment pending') &&
        !orderStatusLower.includes('cancel') &&
        !payStatusStr.includes('refund') &&
        !/^(paid|success|successful|completed|captured)(\b|\s)/i.test(payStatusStr);

      if (isAbandonedUnpaidOnlineDraft) {
        const draftTxnids = Array.from(new Set([
          found.txnid,
          ...(Array.isArray(found.attemptTxnids) ? found.attemptTxnids : [])
        ].map(x => String(x || '').trim()).filter(t => /^[A-Za-z0-9_-]{4,64}$/.test(t))));
        if (draftTxnids.length > 0) {
          try {
            const s2sDraft = await payuReconcile.verifyPayuTransactionsFromGateway(draftTxnids, {
              key: PAYU_KEY,
              salt: PAYU_SALT,
              paymentUrl: PAYU_PAYMENT_URL,
              timeoutMs: 6000
            });
            if (s2sDraft && s2sDraft.ok && s2sDraft.transactions) {
              for (const tid of draftTxnids) {
                const gw = s2sDraft.transactions[tid];
                if (gw && gw.isPaid) {
                  const rec = await confirmPaidPayuOrder({
                    safeOrderId: String(found.orderId || found.id || effectiveQuery).trim(),
                    safeTxnid: tid,
                    mihpayid: gw.mihpayid,
                    paidAmount: gw.amount || gw.netAmountDebit || found.grandTotal || found.total || 0,
                    targetOrder: found,
                    fallbackPhone: gw.phone || '',
                    fallbackName: gw.firstname || '',
                    verificationSource: 'track_s2s_draft_recover',
                    waTimeoutMs: 2500
                  }).catch(() => null);
                  if (rec && rec.ok && rec.order) {
                    found = normalizeFoundOrder(rec.order);
                    isAbandonedUnpaidOnlineDraft = false;
                    break;
                  }
                }
              }
            }
          } catch (_) {}
        }
      }

      if (isAbandonedUnpaidOnlineDraft) {
        res.writeHead(404, trackCorsHeaders);
        res.end(JSON.stringify({ success: false, error: 'Order payment is not yet confirmed.' }));
        return;
      }

      const resolvedOrderId = String(found.orderId || found.id || effectiveQuery).trim();
      const ensuredOrderSlug = trackingSlugUtil.ensureOrderTrackingSlug({ ...found, orderId: resolvedOrderId });
      // Backfill missing trackingSlug in background for older orders so future links resolve in 1 read
      if (ensuredOrderSlug && found.trackingSlug !== ensuredOrderSlug) {
        found.trackingSlug = ensuredOrderSlug;
        persistOrderTrackingSlugMapping(found).catch(() => {});
      }

      const rawName = String((found.customer && found.customer.name) || found.customerName || 'Customer').trim();
      const firstName = rawName.split(/\s+/)[0] || 'Customer';
      const rawPhone = normalizePhone((found.customer && found.customer.phone) || found.customerPhone || '');
      const maskedPhone = rawPhone.length >= 4 ? ('XXXXXX' + rawPhone.slice(-4)) : '';
      const rawAddr = found.deliveryAddress || {};
      const safeTrackingUrl = `${nutrolixSeo.SITE_ORIGIN}/track/${encodeURIComponent(ensuredOrderSlug || resolvedOrderId)}`;

      const safeItems = (Array.isArray(found.items) ? found.items : []).map((it) => ({
        id: it.id || it.productId || '',
        mealId: it.mealId || '',
        category: String(it.category || ''),
        type: String(it.type || ''),
        isHealthyFood: Boolean(it.isHealthyFood),
        title: String(it.title || it.name || it.mealName || 'Nutrolix Item'),
        variant: String(it.variant || ''),
        quantity: Number(it.quantity || it.qty || 1),
        price: Number(it.price || 0),
        image: String(it.image || (Array.isArray(it.images) ? it.images[0] : '') || ''),
        addons: Array.isArray(it.addons)
          ? it.addons.filter((a) => a && a.name).map((a) => ({ name: String(a.name), price: Number(a.price || 0) }))
          : []
      }));

      const awbVal = String(found.trackingNumber || found.awb || '').trim();
      const courierVal = String(found.courierName || found.courier || '').trim();
      const emptyManualShipment = {
        provider: 'zipypost',
        configured: true,
        liveCourierConnected: false,
        awb: awbVal,
        courier: courierVal,
        currentStatus: '',
        origin: '',
        destination: '',
        pickupDate: '',
        expectedDelivery: '',
        checkpoints: [],
        rtoCheckpoints: []
      };

      // STRICT RULE: Only fetch ZipyPost live courier scans & auto-sync when Admin has entered an AWB number.
      const shipmentData = awbVal
        ? await zipyPostAdapter.fetchZipyPostShipment({
            awb: awbVal,
            orderId: resolvedOrderId,
            customerPhone: rawPhone,
            courier: courierVal
          }).catch(() => emptyManualShipment)
        : emptyManualShipment;

      const finalAwbVal = String(shipmentData.awb || awbVal || '').trim();
      const finalCourierVal = String(shipmentData.courier || courierVal || '').trim();
      const liveClassified = (awbVal && shipmentData.liveCourierConnected)
        ? zipyPostAdapter.classifyLiveCourierStage(shipmentData)
        : null;

      if (awbVal && shipmentData.liveCourierConnected && liveClassified && liveClassified.stage) {
        liveShipmentSync.syncSingleOrderLiveTracking(found, getLiveShipmentSyncDeps(), {
          shipmentData
        }).catch(() => {});
      }

      const liveTransitionPreview = liveClassified && liveClassified.stage
        ? liveShipmentSync.evaluateCourierTransition(found.status, liveClassified.stage)
        : null;
      const effectiveOrderStatus = (liveTransitionPreview && liveTransitionPreview.shouldUpdateStatus && liveTransitionPreview.nextStatus)
        ? liveTransitionPreview.nextStatus
        : String(found.status || 'Confirmed');
      const effectiveFailReason = String(
        (liveClassified && liveClassified.stage === 'delivery_failed' && liveClassified.reason) ||
        found.deliveryFailReason ||
        ''
      ).trim();

      const trackingPayload = {
        success: true,
        guestTrackingView: true,
        verifiedTrackingLink: isVerifiedSignedLink,
        shipment: {
          ...shipmentData,
          liveStage: liveClassified ? liveClassified.stage : '',
          deliveryFailReason: effectiveFailReason,
          isRto: Boolean((liveClassified && liveClassified.isRto) || found.isRto)
        },
        order: {
          id: resolvedOrderId,
          orderId: resolvedOrderId,
          trackingSlug: ensuredOrderSlug,
          orderType: String(found.orderType || ''),
          isHealthyFood: Boolean(found.isHealthyFood),
          status: effectiveOrderStatus,
          statusUpdatedAt: String(found.statusUpdatedAt || ''),
          cancelReason: String(found.cancelReason || ''),
          deliveryFailReason: effectiveFailReason,
          createdAt: found.createdAt || found.orderTime || '',
          timestamp: Number(found.timestamp || found.orderTimeMillis || 0),
          courierName: finalCourierVal,
          trackingNumber: finalAwbVal,
          trackingUrl: safeTrackingUrl,
          paymentMethod: String(found.paymentMethod || 'Online Payment'),
          paymentStatus: String(found.paymentStatus || ''),
          codPaymentMode: String(found.codPaymentMode || ''),
          codPaymentLink: String(found.codPaymentLink || ''),
          codPaidOnline: Boolean(found.codPaidOnline),
          codPaidCash: Boolean(found.codPaidCash),
          isCodPendingPayment: Boolean(isOrderCodUnpaid(found) && (found.codPaymentLink || String(effectiveOrderStatus).toLowerCase().includes('deliver') || String(effectiveOrderStatus).toLowerCase().includes('out for'))),
          subtotal: Number(found.subtotal || found.grandTotal || found.total || 0),
          discount: Number(found.discount || 0),
          shipping: Number(found.shipping || 0),
          codCost: Number(found.codCost || 0),
          codCostPercent: Number(found.codCostPercent || 0),
          grandTotal: Number(found.grandTotal || found.total || 0),
          items: safeItems,
          customer: {
            name: firstName,
            phone: maskedPhone
          },
          deliveryAddress: {
            city: String(rawAddr.city || shipmentData.destination || ''),
            state: String(rawAddr.state || ''),
            pincode: String(rawAddr.pincode || '')
          },
          guestTrackingView: true
        }
      };

      res.writeHead(200, trackCorsHeaders);
      res.end(JSON.stringify(trackingPayload));
    } catch (e) {
      res.writeHead(500, trackCorsHeaders);
      res.end(JSON.stringify({ success: false, error: 'Unable to fetch live order tracking right now.' }));
    }
    return;
  }

  // Nutrition Orders API (Durable Firestore + Validation + Idempotency + Notifications)
  if (reqPath === '/api/nutrition-orders' || reqPath === '/api/orders') {
    const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
    if (req.method === 'GET') {
      try {
        const forceFresh = String((parsedUrl.query && parsedUrl.query.fresh) || '') === '1';
        const qUid = String(parsedUrl.query.uid || '').trim();
        const qPhone = normalizePhone(parsedUrl.query.phone || '') || (qUid.startsWith('phone_') ? normalizePhone(qUid.slice(6)) : '');
        const qEmail = normalizeEmail(parsedUrl.query.email || '');

        let data = null;
        if (!forceFresh && Array.isArray(ORDERS_MEM_CACHE.val) && (Date.now() - ORDERS_MEM_CACHE.ts) < ORDERS_MEM_TTL_MS) {
          data = ORDERS_MEM_CACHE.val;
        } else if (!forceFresh && (qUid || qPhone || qEmail)) {
          // Targeted customer order query (avoids scanning all orders in Firestore!)
          const byOrderId = new Map();
          const localOrders = safeReadJson(ordersFile, []);
          for (const o of Array.isArray(localOrders) ? localOrders : []) {
            const oid = String(o.orderId || o.id || '').trim();
            if (oid) byOrderId.set(oid, o);
          }
          const queries = [];
          if (qUid) {
            queries.push({ from: [{ collectionId: 'orders' }], where: { fieldFilter: { field: { fieldPath: 'uid' }, op: 'EQUAL', value: { stringValue: qUid } } }, limit: 100 });
          }
          if (qPhone) {
            const variants = nutrolixCore.phoneVariants(qPhone);
            queries.push({ from: [{ collectionId: 'orders' }], where: { fieldFilter: { field: { fieldPath: 'customerPhone' }, op: 'IN', value: { arrayValue: { values: variants.map(v => ({ stringValue: v })) } } } }, limit: 100 });
            queries.push({ from: [{ collectionId: 'orders' }], where: { fieldFilter: { field: { fieldPath: 'verifiedPhone' }, op: 'IN', value: { arrayValue: { values: variants.map(v => ({ stringValue: v })) } } } }, limit: 100 });
          }
          if (qEmail) {
            queries.push({ from: [{ collectionId: 'orders' }], where: { fieldFilter: { field: { fieldPath: 'customerEmail' }, op: 'EQUAL', value: { stringValue: qEmail } } }, limit: 100 });
          }
          try {
            const tasks = [];
            for (const dbId of nutrolixCore.BOTH_DB_IDS) {
              for (const q of queries) {
                tasks.push(nutrolixCore.firestoreRunQuery(q, '', dbId).catch(() => []));
              }
            }
            const results = await Promise.all(tasks);
            for (const docs of results) {
              for (const doc of Array.isArray(docs) ? docs : []) {
                const oid = String(doc.orderId || doc.id || doc._docId || '').trim();
                if (!oid) continue;
                const cleanDoc = { ...doc, id: oid, orderId: oid };
                delete cleanDoc._docId;
                delete cleanDoc._docName;
                byOrderId.set(oid, { ...(byOrderId.get(oid) || {}), ...cleanDoc });
              }
            }
          } catch (_) {}
          data = Array.from(byOrderId.values());
        } else {
          const localOrders = safeReadJson(ordersFile, []);
          const byOrderId = new Map();
          for (const o of Array.isArray(localOrders) ? localOrders : []) {
            const oid = String(o.orderId || o.id || '').trim();
            if (oid) byOrderId.set(oid, o);
          }

          // Pull authoritative orders from Firestore (45s warm cache prevents repeated full scans)
          try {
            const [defRes, namedRes] = await Promise.all([
              nutrolixCore.firestoreListAllDocuments('orders', nutrolixCore.DEFAULT_DB_ID, 1000),
              nutrolixCore.firestoreListAllDocuments('orders', nutrolixCore.NAMED_DB_ID, 1000)
            ]);
            for (const doc of [...defRes.docs, ...namedRes.docs]) {
              const oid = String(doc.orderId || doc.id || doc._docId || '').trim();
              if (!oid) continue;
              const cleanDoc = { ...doc, id: oid, orderId: oid };
              delete cleanDoc._docId;
              delete cleanDoc._docName;
              byOrderId.set(oid, { ...(byOrderId.get(oid) || {}), ...cleanDoc });
            }
          } catch (_) {}

          data = Array.from(byOrderId.values());
          data.sort((a, b) => {
            const ta = Number(a.timestamp || a.orderTimeMillis || Date.parse(a.createdAt || a.orderTime || 0) || 0);
            const tb = Number(b.timestamp || b.orderTimeMillis || Date.parse(b.createdAt || b.orderTime || 0) || 0);
            return tb - ta;
          });
          if (data.length > 0 || !nutrolixCore.isFirestoreQuotaExhausted()) {
            ORDERS_MEM_CACHE.val = data;
            ORDERS_MEM_CACHE.ts = Date.now();
            safeWriteJson(ordersFile, data.slice(0, 200));
          }
        }

        let out = Array.isArray(data) ? [...data] : [];
        out.sort((a, b) => {
          const ta = Number(a.timestamp || a.orderTimeMillis || Date.parse(a.createdAt || a.orderTime || 0) || 0);
          const tb = Number(b.timestamp || b.orderTimeMillis || Date.parse(b.createdAt || b.orderTime || 0) || 0);
          return tb - ta;
        });

        if (qUid || qPhone || qEmail) {
          out = out.filter(o => {
            const oUid = String(o.uid || '').trim();
            const oPhone = customerSync.extractOrderPhone(o);
            const oEmail = customerSync.extractOrderEmail(o);
            return (qUid && oUid && oUid === qUid) || (qPhone && oPhone && oPhone === qPhone) || (qEmail && oEmail && oEmail === qEmail);
          });
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: e.message }));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        let rawPayload = null;
        try {
          rawPayload = JSON.parse(body || '');
        } catch (_) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Invalid JSON request body.' }));
          return;
        }

        const validation = customerSync.validateOrderPayload(rawPayload);
        if (!validation.valid) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: validation.errors[0], errors: validation.errors }));
          return;
        }

        try {
          const order = validation.normalizedOrder;
          // Enforce WhatsApp OTP verification on server so unverified numbers cannot bypass login/OTP
          const codAuthCheck = await verifyCustomerCheckoutAuth(req, rawPayload, order.customerPhone || order.verifiedPhone);
          if (!codAuthCheck.verified) {
            res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({
              success: false,
              code: 'OTP_VERIFICATION_REQUIRED',
              error: 'Please verify your WhatsApp mobile number with OTP before placing an order.'
            }));
            return;
          }
          // Block checkout if any item in the cart has been marked Out of Stock by Admin
          const oosItems = await findOutOfStockItemsInCart(order.items);
          if (oosItems.length > 0) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({
              success: false,
              code: 'OUT_OF_STOCK',
              outOfStockItems: oosItems,
              error: `Sorry, "${oosItems.join(', ')}" is currently Out of Stock. Please remove it from your cart to continue.`
            }));
            return;
          }
          // Enforce live Admin COD payment mode + Healthy Food Store Open-Close Timing
          const rawPayMethod = String(order.paymentMethod || '').toLowerCase();
          const isCodRequest = (/cod|cash/.test(rawPayMethod) && !/payu|online|upi|card|net.?bank/.test(rawPayMethod));
          const healthyFoodCartItems = await findHealthyFoodItemsInCart(order.items);
          if (isCodRequest || healthyFoodCartItems.length > 0) {
            const settingsFile = path.join(PUBLIC_DIR, 'data', 'store_settings.json');
            const liveRawSettings = await readCatalogDocOrFallback('store_settings', settingsFile, {}, { forceFresh: true });
            const liveSettings = normalizeStoreSettingsPayload(liveRawSettings, {});
            if (isCodRequest && liveSettings.codEnabled === false) {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              res.end(JSON.stringify({
                success: false,
                code: 'COD_DISABLED',
                error: 'Cash on Delivery (COD) is currently disabled. Please select Online Payment to complete your order.'
              }));
              return;
            }
            if (healthyFoodCartItems.length > 0) {
              const timingStatus = evaluateHealthyFoodTimingStatus(liveSettings);
              if (!timingStatus.isOpenNow) {
                res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
                res.end(JSON.stringify({
                  success: false,
                  code: 'HEALTHY_FOOD_CLOSED',
                  healthyFoodItems: healthyFoodCartItems,
                  healthyFoodStatus: timingStatus,
                  error: timingStatus.closedMessage
                }));
                return;
              }
            }
          }
          // Authoritative server-side pricing & admin-only coupon enforcement (never trust client discount)
          const pricing = await validateAndCalculateOrderPricing({
            items: order.items,
            couponCode: order.couponCode || '',
            additionalCouponCode: rawPayload.additionalCouponCode || '',
            customerPhone: order.customerPhone,
            customerEmail: order.customerEmail,
            uid: order.uid,
            orderSource: order.orderSource,
            platform: order.platform,
            paymentMethod: order.paymentMethod || '',
            excludeOrderId: order.orderId,
            deliveryAddress: order.deliveryAddress || null,
            state: (order.deliveryAddress && order.deliveryAddress.state) || rawPayload.state || '',
            pincode: (order.deliveryAddress && order.deliveryAddress.pincode) || rawPayload.pincode || ''
          });
          if (!pricing.couponValid) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ success: false, error: pricing.couponError || 'Coupon is not valid for this order.' }));
            return;
          }
          const clientRequestedTotal = Number(order.grandTotal || order.total || 0);
          if (pricing.subtotal > 0 && Math.abs(pricing.grandTotal - clientRequestedTotal) > 1 && Number(rawPayload.foodDiscount || 0) > 0) {
            res.writeHead(409, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({
              success: false,
              code: 'PRICE_UPDATED',
              updatedTotal: pricing.grandTotal,
              error: 'Automatic meal discount has been discontinued. Please review your updated cart total and place the order again.'
            }));
            return;
          }
          if (pricing.subtotal > 0) {
            order.subtotal = pricing.subtotal;
            order.discount = pricing.discount;
            order.appDiscount = pricing.appDiscount;
            order.promoDiscount = pricing.promoDiscount;
            order.foodDiscount = 0;
            order.foodOfferType = null;
            order.couponCode = pricing.couponCode;
            order.appliedCoupons = pricing.appliedCoupons;
            order.shipping = pricing.shipping;
            order.shippingZone = pricing.shippingZone;
            order.codCost = pricing.codCost;
            order.codCostPercent = pricing.codCostPercent;
            order.grandTotal = pricing.grandTotal;
            order.total = pricing.grandTotal;
          } else {
            order.foodDiscount = 0;
            order.foodOfferType = null;
            order.codCost = 0;
            order.codCostPercent = 0;
          }
          let orders = safeReadJson(ordersFile, []);
          if (!Array.isArray(orders)) orders = [];

          // Idempotency & duplicate order guard (check local + Firestore)
          const existingLocal = orders.find(o =>
            o.orderId === order.orderId ||
            o.id === order.orderId ||
            (order.idempotencyKey && o.idempotencyKey === order.idempotencyKey)
          );
          if (existingLocal) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ success: true, order: existingLocal, deduplicated: true }));
            return;
          }

          // Parallel idempotency & duplicate order guard across both Firestore DBs (1 fast roundtrip)
          const idempotencyQuery = order.idempotencyKey ? {
            from: [{ collectionId: 'orders' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'idempotencyKey' },
                op: 'EQUAL',
                value: { stringValue: String(order.idempotencyKey) }
              }
            },
            limit: 1
          } : null;
          const dupCheckResult = await Promise.race([
            Promise.all([
              nutrolixCore.firestoreGetFirstAvailable(`orders/${order.orderId}`).catch(() => null),
              ...(idempotencyQuery
                ? nutrolixCore.BOTH_DB_IDS.map((dbId) =>
                    nutrolixCore.firestoreRunQuery(idempotencyQuery, '', dbId).catch(() => [])
                  )
                : [])
            ]),
            new Promise((resolve) => setTimeout(() => resolve([null]), 800))
          ]);
          const [existingFs, ...dupQueryResults] = dupCheckResult;
          if (existingFs && existingFs.orderId) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ success: true, order: existingFs, deduplicated: true }));
            return;
          }
          for (const dupMatches of dupQueryResults) {
            if (Array.isArray(dupMatches) && dupMatches.length > 0) {
              const dupOrder = dupMatches[0];
              res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              res.end(JSON.stringify({ success: true, order: dupOrder, deduplicated: true }));
              return;
            }
          }

          // Generate unique tamper-proof trackingSlug mapped directly to this order in DB
          order.trackingSlug = trackingSlugUtil.ensureOrderTrackingSlug(order);
          order.trackingUrl = `${nutrolixSeo.SITE_ORIGIN}/track/${encodeURIComponent(order.trackingSlug || order.orderId)}`;

          orders.unshift(order);
          safeWriteJson(ordersFile, orders);
          invalidateOrdersCaches();
          invalidateUsersCache();

          // Persist authoritative order + trackingSlug lookup + 1-read live ring feed + Healthy Food Discount redemption + Admin Ring Push + Auto WhatsApp in parallel
          // Awaiting WhatsApp inside POST /api/orders guarantees Fast2SMS fires BEFORE Vercel serverless freezes after res.end()!
          const isPendingOnlineOrder = String(order.paymentStatus || '').toUpperCase().includes('PENDING_ONLINE') ||
            String(order.status || '').toLowerCase().includes('payment pending');
          const [, fsWrite, , , adminPushOutcome, waOrderConfirmedRes] = await Promise.all([
            recordHealthyFoodRedemption(order).catch(() => {}),
            nutrolixCore.firestorePatchBothDbs(`orders/${order.orderId}`, order),
            persistOrderTrackingSlugMapping(order).catch(() => null),
            publishLatestOrdersFeed(orders).catch(() => null),
            Promise.race([
              dispatchPushToAdmins({
                orderId: order.orderId,
                total: order.grandTotal,
                customerName: order.customerName,
                customerPhone: order.customerPhone,
                paymentMethod: order.paymentMethod,
                orderSource: order.orderSource || 'Website'
              }).then((r) => ({ done: true, result: r })).catch((err) => ({ done: false, error: err.message })),
              new Promise((resolve) => setTimeout(() => resolve({ done: false, timedOut: true }), 1800))
            ]),
            isPendingOnlineOrder
              ? Promise.resolve({ sent: false, skipped: true, reason: 'Awaiting online payment confirmation' })
              : Promise.race([
                  triggerAutoWhatsappForOrder(order, 'Order Confirmed', {
                    customerPhone: order.customerPhone || customerSync.extractOrderPhone(order),
                    amount: order.grandTotal || order.total || 0
                  }).catch((err) => ({ sent: false, error: err.message })),
                  new Promise((resolve) => setTimeout(() => resolve({ sent: false, timedOut: true }), 7500))
                ])
          ]);

          const adminNotified = Boolean(adminPushOutcome && adminPushOutcome.done);
          if (adminNotified) {
            markAdminOrderNotified(order.orderId);
            order.adminNotified = true;
          }

          if (waOrderConfirmedRes && waOrderConfirmedRes.sent && waOrderConfirmedRes.stageKey) {
            const waSentAt = new Date().toISOString();
            order.whatsappSentStages = {
              ...(order.whatsappSentStages && typeof order.whatsappSentStages === 'object' ? order.whatsappSentStages : {}),
              [waOrderConfirmedRes.stageKey]: waSentAt
            };
            safeWriteJson(ordersFile, orders);
            await nutrolixCore.firestorePatchBothDbs(`orders/${order.orderId}`, {
              whatsappSentStages: order.whatsappSentStages
            }).catch(() => null);
          }

          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: true,
            order,
            firestorePersisted: fsWrite.anySuccess,
            adminNotified,
            whatsappAuto: waOrderConfirmedRes || { sent: false }
          }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: err.message || 'Order creation failed.' }));
        }
      });
      return;
    }
  }


  // Post-checkout notifications are deliberately isolated from order confirmation.
  // A slow push provider must never leave the customer's Place Order button spinning.
  if (reqPath === '/api/notifications/order-placed' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const orderId = String(payload.orderId || '').trim();
        if (!orderId) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Order ID is required.' }));
          return;
        }
        let order = await nutrolixCore.firestoreGetFirstAvailable(`orders/${orderId}`);
        if (!order) {
          const localOrders = safeReadJson(path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json'), []);
          order = (Array.isArray(localOrders) ? localOrders : []).find(o => String(o.orderId || o.id) === orderId);
        }
        if (!order || String(order.orderId || order.id || '') !== orderId) {
          res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Confirmed order not found.' }));
          return;
        }
        if (order.uid) {
                    try {
                      const existingUser = await nutrolixCore.firestoreGetFirstAvailable(`users/${order.uid}`);
                      const addr = order.deliveryAddress && typeof order.deliveryAddress === 'object' ? order.deliveryAddress : {};
                      const bestName = nutrolixCore.pickBestCustomerName(
                        addr.name,
                        order.customer && order.customer.name,
                        order.customerName,
                        existingUser && existingUser.name
                      );
                      const addrLine = String(addr.address1 || addr.street || '').trim();
                      const addrCity = String(addr.city || '').trim();
                      const addrState = String(addr.state || '').trim();
                      const addrPin = String(addr.pincode || '').replace(/\D/g, '').slice(0, 6);
                      const formattedFullAddr = [addrLine, addrCity, addrState, addrPin].filter(Boolean).join(', ');
                      const nowIso = new Date().toISOString();
                      const nowMs = Date.now();

                      const deliveryRecipientPhone =
                        normalizePhone(addr.phone || addr.recipientPhone || order.deliveryPhone) ||
                        order.customerPhone;
                      const deliveryRecipientName = nutrolixCore.pickBestCustomerName(addr.name, bestName);
                      const profileWhatsapp = normalizePhone(
                        (existingUser && existingUser.whatsappNumber) || order.whatsappNumber || order.customerPhone
                      ) || order.customerPhone;

                      await nutrolixCore.firestorePatchBothDbs(`users/${order.uid}`, {
                        uid: order.uid,
                        id: order.uid,
                        name: bestName,
                        phone: order.customerPhone,
                        verifiedPhone: order.customerPhone,
                        whatsappNumber: profileWhatsapp,
                        email: order.customerEmail || (existingUser && existingUser.email) || '',
                        lastOrderId: order.orderId,
                        lastOrderAmount: order.grandTotal,
                        defaultAddress: (existingUser && existingUser.defaultAddress) || addrLine || '',
                        currentAddress: (existingUser && existingUser.currentAddress) || formattedFullAddr || '',
                        lastAddress: formattedFullAddr || (existingUser && existingUser.lastAddress) || '',
                        city: (existingUser && existingUser.city) || addrCity || '',
                        state: (existingUser && existingUser.state) || addrState || '',
                        pincode: (existingUser && existingUser.pincode) || addrPin || '',
                        addressesCleared: false,
                        updatedAt: nowIso,
                        updatedAtMillis: nowMs
                      });

                      if (addrLine && addrPin.length === 6) {
                        const existingAddrsDefault = await nutrolixCore.firestoreListDocuments(`users/${order.uid}/addresses`, nutrolixCore.DEFAULT_DB_ID);
                        const existingAddrsNamed = await nutrolixCore.firestoreListDocuments(`users/${order.uid}/addresses`, nutrolixCore.NAMED_DB_ID);
                        const allExistingAddrs = [...existingAddrsDefault, ...existingAddrsNamed];
                        const normKey = (a) => `${String(a.pincode || '').replace(/\D/g, '').slice(0, 6)}_${String(a.address1 || a.street || '').toLowerCase().replace(/[^a-z0-9]/g, '')}_${normalizePhone(a.phone || '')}`;
                        const targetKey = normKey({ address1: addrLine, pincode: addrPin, phone: deliveryRecipientPhone });
                        const matchedExisting = allExistingAddrs.find((a) => normKey(a) === targetKey);
                        const isFirstAddr = allExistingAddrs.length === 0;
                        const addrId = matchedExisting
                          ? String(matchedExisting.id || matchedExisting._docId || 'addr_primary')
                          : (isFirstAddr ? 'addr_primary' : ('addr_' + require('crypto').createHash('sha1').update(targetKey).digest('hex').slice(0, 10)));

                        const addressRecord = {
                          id: addrId,
                          uid: order.uid,
                          tag: (matchedExisting && matchedExisting.tag) || 'Home',
                          name: deliveryRecipientName,
                          fullName: deliveryRecipientName,
                          phone: deliveryRecipientPhone,
                          whatsappNumber: deliveryRecipientPhone,
                          street: addrLine,
                          address1: addrLine,
                          city: addrCity,
                          state: addrState,
                          pincode: addrPin,
                          isDefault: matchedExisting ? Boolean(matchedExisting.isDefault) : isFirstAddr,
                          updatedAt: nowIso,
                          updatedAtMillis: nowMs
                        };
                        if (Number.isFinite(Number(addr.gpsLat)) && Number.isFinite(Number(addr.gpsLon))) {
                          addressRecord.lat = Number(addr.gpsLat);
                          addressRecord.lon = Number(addr.gpsLon);
                        }
                        await nutrolixCore.firestorePatchBothDbs(`users/${order.uid}/addresses/${addrId}`, addressRecord);
                      }
                    } catch (_) {}
                  }
        const copy = nutrolixCore.buildOrderStatusNotificationCopy(order.orderId || order.id, order.status || 'Order Placed');
        const alreadyAdminNotified = Boolean(payload.skipAdminPush || order.adminNotified || adminNotifiedOrderIds.has(orderId));
        const [customerPush, adminPush, whatsappAuto] = await Promise.all([
          dispatchPushToCustomer({
            uid: order.uid,
            customerPhone: order.customerPhone,
            customerEmail: order.customerEmail,
            orderId: order.orderId || order.id,
            status: order.status || 'Order Placed',
            title: copy.title,
            message: copy.message,
            dedupKey: copy.dedupKey
          }).catch(error => ({ error: error.message, deliveryStatus: [] })),
          alreadyAdminNotified
            ? Promise.resolve({ skippedDuplicate: true })
            : dispatchPushToAdmins({
                orderId: order.orderId || order.id,
                total: order.grandTotal,
                customerName: order.customerName,
                customerPhone: order.customerPhone,
                paymentMethod: order.paymentMethod,
                orderSource: order.orderSource || 'Website'
              }).then((r) => {
                markAdminOrderNotified(order.orderId || order.id);
                return r;
              }).catch(error => ({ error: error.message })),
          // Awaited Fast2SMS automatic WhatsApp Order Confirmed safety net (deduplicated if POST /api/orders already sent)
          Promise.race([
            triggerAutoWhatsappForOrder(order, 'Order Confirmed', {
              customerPhone: order.customerPhone || customerSync.extractOrderPhone(order),
              amount: order.grandTotal || order.total || 0
            }).catch(error => ({ sent: false, error: error.message })),
            new Promise((resolve) => setTimeout(() => resolve({ sent: false, timedOut: true }), 7500))
          ])
        ]);
        if (whatsappAuto && whatsappAuto.sent && whatsappAuto.stageKey) {
          const nextSentStages = {
            ...(order.whatsappSentStages && typeof order.whatsappSentStages === 'object' ? order.whatsappSentStages : {}),
            [whatsappAuto.stageKey]: new Date().toISOString()
          };
          await nutrolixCore.firestorePatchBothDbs(`orders/${order.orderId || order.id}`, {
            whatsappSentStages: nextSentStages
          }).catch(() => null);
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: true, customerPush, adminPush, whatsappAuto }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: err.message || 'Notification dispatch failed.' }));
      }
    });
    return;
  }

  // Cross-Device Admin Order Ringtone Silence Broadcast Endpoint
  // When ANY Admin device taps the order notification or clicks Silence Bell, this immediately broadcasts
  // a high-priority data-only FCM STOP_RING push to ALL Admin devices AND persists silence metadata on admin_ring_silence + latest_orders_feed!
  if (reqPath === '/api/admin/silence-order-ring' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      if (body.length < 16384) body += chunk;
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const orderId = String(payload.orderId || payload.id || '').trim().slice(0, 64);
        const extraOrderIds = Array.isArray(payload.silencedOrderIds) ? payload.silencedOrderIds : [];
        const senderDeviceId = String(payload.deviceId || payload.senderDeviceId || '').trim().slice(0, 128);
        const reason = String(payload.reason || 'admin_acknowledged').trim().slice(0, 64);
        const result = await persistAndBroadcastAdminSilence({
          orderId,
          extraOrderIds,
          senderDeviceId,
          reason,
          silencedAt: Date.now()
        });

        res.writeHead(200, buildLivePollHeadersWithSilence(NO_STORE_JSON_HEADERS));
        res.end(JSON.stringify({
          success: true,
          ...result
        }));
      } catch (err) {
        res.writeHead(500, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: err.message || 'Silence broadcast failed.' }));
      }
    });
    return;
  }

  // Ultra-fast cross-device silence status endpoint (checked rapidly while ringing on any Admin device)
  if (reqPath === '/api/admin/ring-silence-status' && req.method === 'GET') {
    try {
      await syncSilenceStateFromFirestore({ maxAgeMs: 900 });
      res.writeHead(200, buildLivePollHeadersWithSilence(NO_STORE_JSON_HEADERS));
      res.end(JSON.stringify({
        success: true,
        lastSilencedAt: ADMIN_RING_SILENCE_STATE.lastSilencedAt || 0,
        lastSilencedOrderId: ADMIN_RING_SILENCE_STATE.lastSilencedOrderId || '',
        silencedOrderIds: ADMIN_RING_SILENCE_STATE.silencedOrderIds.slice(0, 40)
      }));
    } catch (err) {
      res.writeHead(500, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Ultra-low-read 1-document polling endpoint for Admin App ring service & Admin Panel live delta watcher
  // Cost: ALWAYS checks fresh cross-device silence state, while serving cached order feed within 30s TTL!
  if (reqPath === '/api/admin/live-orders-poll' && req.method === 'GET') {
    // Trigger background live AWB courier status sync (debounced every 5 min, zero latency impact)
    liveShipmentSync.syncAllActiveAwbOrders(getLiveShipmentSyncDeps(), { force: false }).catch(() => {});
    try {
      // A missing silence record also needs the feed. Only reuse this request's read.
      let feedRead;
      const readFeed = () => feedRead ??= nutrolixCore.firestoreGetFirstAvailable('catalogStore/latest_orders_feed');
      await syncSilenceStateFromFirestore({ maxAgeMs: 1200, readFeed });
      if (Array.isArray(LIVE_ORDERS_FEED_CACHE.val) && (Date.now() - LIVE_ORDERS_FEED_CACHE.ts) < LIVE_ORDERS_FEED_TTL_MS) {
        res.writeHead(200, buildLivePollHeadersWithSilence(NO_STORE_JSON_HEADERS));
        res.end(JSON.stringify(LIVE_ORDERS_FEED_CACHE.val));
        return;
      }

      let compact = null;
      // 1. Read ONLY 1 lightweight summary document (1 Firestore read instead of 200+!)
      try {
        const feedDoc = await readFeed();
        hydrateAdminRingSilenceFromFeedDoc(feedDoc);
        if (feedDoc && feedDoc.dataJson) {
          const parsed = JSON.parse(feedDoc.dataJson);
          if (Array.isArray(parsed)) {
            compact = parsed.map(compactOrderSummary).filter(Boolean);
          }
        }
      } catch (_) {}

      // 2. One-time bootstrap ONLY if latest_orders_feed doc does not exist yet
      if (!compact) {
        const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
        const localOrders = safeReadJson(ordersFile, []);
        const byOrderId = new Map();
        for (const o of Array.isArray(localOrders) ? localOrders.slice(0, 40) : []) {
          const c = compactOrderSummary(o);
          if (c) byOrderId.set(c.id, c);
        }
        if (Array.isArray(ORDERS_MEM_CACHE.val)) {
          for (const o of ORDERS_MEM_CACHE.val.slice(0, 40)) {
            const c = compactOrderSummary(o);
            if (c) byOrderId.set(c.id, c);
          }
        } else if (!nutrolixCore.isFirestoreQuotaExhausted()) {
          try {
            const [defRes, namedRes] = await Promise.all([
              nutrolixCore.firestoreListCollectionPaginated('orders', nutrolixCore.DEFAULT_DB_ID, 40, ''),
              nutrolixCore.firestoreListCollectionPaginated('orders', nutrolixCore.NAMED_DB_ID, 40, '')
            ]);
            for (const doc of [...(defRes.docs || []), ...(namedRes.docs || [])]) {
              const c = compactOrderSummary(doc);
              if (c) byOrderId.set(c.id, c);
            }
          } catch (_) {}
        }
        compact = Array.from(byOrderId.values())
          .sort((a, b) => (b.orderTimeMillis || 0) - (a.orderTimeMillis || 0))
          .slice(0, 30);
        if (compact.length > 0 && !nutrolixCore.isFirestoreQuotaExhausted()) {
          publishLatestOrdersFeed(compact).catch(() => {});
        }
      }

      LIVE_ORDERS_FEED_CACHE.val = compact;
      LIVE_ORDERS_FEED_CACHE.ts = Date.now();

      res.writeHead(200, buildLivePollHeadersWithSilence(NO_STORE_JSON_HEADERS));
      res.end(JSON.stringify(compact));
    } catch (err) {
      res.writeHead(500, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Authoritative Server-Side Customer First-Order Coupon Eligibility Check
  if (reqPath === '/api/coupons/customer-eligibility' && (req.method === 'POST' || req.method === 'GET')) {
    const runEligibilityCheck = async (params) => {
      try {
        const phone = params.customerPhone || params.phone || '';
        const email = params.customerEmail || params.email || '';
        const uidVal = params.uid || '';
        const hasIdentity = Boolean(normalizePhone(phone) || normalizeEmail(email) || String(uidVal || '').trim());
        if (!hasIdentity) {
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({
            checked: false,
            loggedIn: false,
            hasPriorOrders: false,
            priorOrderCount: 0,
            eligibleForFirstOrderCoupon: true
          }));
          return;
        }
        const prior = await countCustomerPriorOrders({ phone, email, uid: uidVal });
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({
          checked: true,
          loggedIn: true,
          hasPriorOrders: Boolean(prior.hasPriorOrders),
          priorOrderCount: Number(prior.count || 0),
          eligibleForFirstOrderCoupon: !prior.hasPriorOrders
        }));
      } catch (err) {
        res.writeHead(500, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ checked: false, error: err.message || 'Eligibility check failed.' }));
      }
    };
    if (req.method === 'GET') {
      const q = parsedUrl.query || {};
      await runEligibilityCheck(q);
      return;
    }
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch (_) { payload = {}; }
      await runEligibilityCheck(payload);
    });
    return;
  }

  // Authoritative Server-Side Coupon Validation API (Admin-Created Coupons Only)
  if (reqPath === '/api/coupons/validate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const requestedCode = String(payload.couponCode || payload.code || '').trim().toUpperCase();
        const pricing = await validateAndCalculateOrderPricing({
          items: Array.isArray(payload.items) ? payload.items : [],
          couponCode: requestedCode,
          additionalCouponCode: payload.additionalCouponCode || '',
          customerPhone: payload.customerPhone || payload.phone || '',
          customerEmail: payload.customerEmail || payload.email || '',
          uid: payload.uid || '',
          orderSource: payload.orderSource || '',
          platform: payload.platform || '',
          paymentMethod: payload.paymentMethod || '',
          deliveryAddress: payload.deliveryAddress || null,
          state: payload.state || (payload.deliveryAddress && payload.deliveryAddress.state) || '',
          pincode: payload.pincode || (payload.deliveryAddress && payload.deliveryAddress.pincode) || ''
        });
        const matchedTargetCoupon = requestedCode === 'APP10'
          ? pricing.appCoupon
          : (requestedCode ? pricing.promoCoupon : (pricing.promoCoupon || pricing.appCoupon));
        const isValid = Boolean(pricing.couponValid && !pricing.isLegacyAutoCode && matchedTargetCoupon);
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({
          valid: isValid,
          error: pricing.couponError || (pricing.isLegacyAutoCode ? 'This promotional offer is no longer active.' : (!matchedTargetCoupon ? 'Invalid or expired coupon code.' : '')),
          coupon: matchedTargetCoupon || null,
          appCoupon: pricing.appCoupon || null,
          promoCoupon: pricing.promoCoupon || null,
          appliedCoupons: pricing.appliedCoupons || [],
          couponCode: pricing.couponCode || null,
          discount: requestedCode === 'APP10' ? pricing.appDiscount : (requestedCode ? pricing.promoDiscount : pricing.discount),
          appDiscount: pricing.appDiscount,
          promoDiscount: pricing.promoDiscount,
          totalDiscount: pricing.discount,
          subtotal: pricing.subtotal,
          shipping: pricing.shipping,
          shippingZone: pricing.shippingZone,
          appliedDeliveryFee: pricing.appliedDeliveryFee,
          freeDeliveryThreshold: pricing.freeDeliveryThreshold,
          codCost: pricing.codCost,
          codCostPercent: pricing.codCostPercent,
          grandTotal: pricing.grandTotal
        }));
      } catch (err) {
        res.writeHead(400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ valid: false, error: err.message || 'Coupon validation failed.' }));
      }
    });
    return;
  }

  // Legacy Healthy Food Automatic Discount APIs (Permanently Disabled — Admin Coupons Only)
  if (reqPath === '/api/discounts/healthy-food-eligibility' && req.method === 'GET') {
    res.writeHead(200, NO_STORE_JSON_HEADERS);
    res.end(JSON.stringify(buildEligibilityResponse()));
    return;
  }

  if (reqPath === '/api/discounts/validate-healthy-food' && req.method === 'POST') {
    res.writeHead(200, NO_STORE_JSON_HEADERS);
    res.end(JSON.stringify({
      valid: false,
      eligible: false,
      disabled: true,
      offerType: null,
      discountAmount: 0,
      healthyFoodSubtotal: 0,
      minOrderRequired: 0,
      remainingForDiscount: 0,
      title: '',
      description: ''
    }));
    return;
  }

  // Update order status (Authoritative Firestore lookup + Customer Push Notification Triggers)
  if (req.method === 'POST' && (reqPath === '/api/nutrition-orders/status' || reqPath === '/api/orders/status')) {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        let payload = null;
        try {
          payload = JSON.parse(body || '');
        } catch (_) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Invalid JSON request body.' }));
          return;
        }

        const orderId = String(payload.orderId || payload.id || '').trim();
        const rawStatus = String(payload.status || '').trim();
        const courier = String(payload.courier || '').trim();
        const trackingNumber = String(payload.trackingNumber || '').trim();

        if (!orderId || !rawStatus) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'orderId and status are required.' }));
          return;
        }

        const normStatus = nutrolixCore.normalizeOrderStatus(rawStatus);
        const statusToPersist = rawStatus;
        const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
        let orders = safeReadJson(ordersFile, []);
        if (!Array.isArray(orders)) orders = [];

        const idx = orders.findIndex(o => (o.id === orderId || o.orderId === orderId));
        let existingOrder = idx >= 0 ? orders[idx] : null;
        if (!existingOrder) {
          existingOrder = await nutrolixCore.firestoreGetFirstAvailable(`orders/${orderId}`);
        }
        const paymentMethod = String((existingOrder && existingOrder.paymentMethod) || '').toLowerCase();
        const paymentStatus = String((existingOrder && existingOrder.paymentStatus) || '').toLowerCase();
        const requiresOnlinePayment = Boolean(existingOrder && existingOrder.txnid) ||
          /payu|online|upi|card|net.?bank/i.test(paymentMethod);
        if (requiresOnlinePayment && !/^(paid|success|successful|completed|captured)(\b|\s)/i.test(paymentStatus)) {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Payment is not confirmed. Order tracking cannot be started.' }));
          return;
        }

        const nowIso = new Date().toISOString();
        const targetPhone = customerSync.extractOrderPhone({
          ...(existingOrder || {}),
          customerPhone: payload.customerPhone || (existingOrder && existingOrder.customerPhone) || ''
        });
        const targetUid = nutrolixCore.canonicalCustomerUid(targetPhone) ||
          String((existingOrder && existingOrder.uid) || payload.uid || '').trim();
        const targetEmail = customerSync.extractOrderEmail({
          ...(existingOrder || {}),
          customerEmail: payload.customerEmail || (existingOrder && existingOrder.customerEmail) || ''
        });

        const cancelReason = String(payload.reason || payload.cancelReason || '').trim();
        const reqCodPayMode = String(payload.codPaymentMode || '').trim().toLowerCase();
        const reqCodCustomLinkRaw = String(payload.codPaymentLink || payload.paymentLink || '').trim();
        const isExistingCod = isOrderCodMethod(existingOrder || {});
        const codPayUpdates = {};

        if (isExistingCod && (normStatus.key === 'delivered' || reqCodPayMode)) {
          if (reqCodPayMode === 'cash_collected') {
            codPayUpdates.paymentStatus = 'PAID (Cash Collected on Delivery)';
            codPayUpdates.codPaymentMode = 'cash_collected';
            codPayUpdates.codPaidCash = true;
            codPayUpdates.codPaidAt = nowIso;
            codPayUpdates.codPaymentLink = '';
            codPayUpdates.codCustomPaymentLink = '';
          } else if (reqCodPayMode === 'custom_link') {
            const validCustomUrl = sanitizeCodPaymentUrl(reqCodCustomLinkRaw);
            if (!validCustomUrl) {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              res.end(JSON.stringify({ success: false, error: 'Please enter a valid HTTPS payment link (e.g. https://...).' }));
              return;
            }
            codPayUpdates.codPaymentMode = 'custom_link';
            codPayUpdates.codCustomPaymentLink = validCustomUrl;
            codPayUpdates.codPaymentLink = `${nutrolixSeo.SITE_ORIGIN}/pay-cod/${encodeURIComponent(orderId)}`;
            codPayUpdates.codPayLinkAttachedAt = nowIso;
          } else if (reqCodPayMode === 'auto_payu' || (normStatus.key === 'delivered' && !isOrderPaidStatus(existingOrder || {}) && payload.attachPayuLink !== false && reqCodPayMode !== 'none')) {
            codPayUpdates.codPaymentMode = 'auto_payu';
            codPayUpdates.codCustomPaymentLink = '';
            codPayUpdates.codPaymentLink = `${nutrolixSeo.SITE_ORIGIN}/pay-cod/${encodeURIComponent(orderId)}`;
            codPayUpdates.codPayLinkAttachedAt = nowIso;
          }
        }

        const ensuredStatusSlug = trackingSlugUtil.ensureOrderTrackingSlug({ ...(existingOrder || {}), orderId });
        const updatedOrder = {
          ...(existingOrder || {}),
          id: orderId,
          orderId,
          trackingSlug: ensuredStatusSlug,
          trackingUrl: `${nutrolixSeo.SITE_ORIGIN}/track/${encodeURIComponent(ensuredStatusSlug || orderId)}`,
          uid: targetUid,
          customerPhone: targetPhone || (existingOrder && existingOrder.customerPhone) || '',
          customerEmail: targetEmail || (existingOrder && existingOrder.customerEmail) || '',
          status: statusToPersist,
          normalizedStatusKey: normStatus.key,
          statusUpdatedAt: nowIso,
          ...(courier ? { courier, courierName: courier } : {}),
          ...(trackingNumber ? { trackingNumber } : {}),
          ...(cancelReason ? { cancelReason } : {}),
          ...codPayUpdates
        };
        delete updatedOrder._docId;
        delete updatedOrder._docName;

        if (idx >= 0) orders[idx] = updatedOrder;
        else orders.unshift(updatedOrder);
        safeWriteJson(ordersFile, orders);
        invalidateOrdersCaches();
        invalidateUserNotifCache(targetUid);

        const patchPayload = {
          status: statusToPersist,
          normalizedStatusKey: normStatus.key,
          statusUpdatedAt: nowIso,
          ...(ensuredStatusSlug ? { trackingSlug: ensuredStatusSlug, trackingUrl: `${nutrolixSeo.SITE_ORIGIN}/track/${encodeURIComponent(ensuredStatusSlug)}` } : {}),
          ...(targetUid ? { uid: targetUid } : {}),
          ...(targetPhone ? { customerPhone: targetPhone, verifiedPhone: targetPhone } : {}),
          ...(courier ? { courier, courierName: courier } : {}),
          ...(trackingNumber ? { trackingNumber } : {}),
          ...(cancelReason ? { cancelReason } : {}),
          ...codPayUpdates
        };
        const [fsRes] = await Promise.all([
          nutrolixCore.firestorePatchBothDbs(`orders/${orderId}`, patchPayload),
          persistOrderTrackingSlugMapping(updatedOrder).catch(() => null),
          publishLatestOrdersFeed(orders).catch(() => null),
          persistAndBroadcastAdminSilence({
            orderId,
            reason: `order_status_${normStatus.key || 'updated'}`,
            silencedAt: Date.now()
          }).catch(() => null)
        ]);

        const copy = nutrolixCore.buildOrderStatusNotificationCopy(
          orderId,
          statusToPersist,
          updatedOrder.courier || courier,
          updatedOrder.trackingNumber || trackingNumber,
          cancelReason
        );
        let logResult = null;
        if (copy && copy.title && !payload.isCodPayOnly) {
          try {
            logResult = await dispatchPushToCustomer({
              uid: targetUid,
              customerPhone: targetPhone,
              customerEmail: targetEmail,
              orderId,
              status: copy.statusLabel,
              title: copy.title,
              message: copy.message,
              dedupKey: copy.dedupKey
            });
          } catch (_) {}
        }

        const hasActiveCodPayLink = Boolean(isOrderCodUnpaid(updatedOrder) && updatedOrder.codPaymentLink);
        const whatsappAutoResult = await triggerAutoWhatsappForOrder(updatedOrder, statusToPersist, {
          customerPhone: targetPhone,
          courier: updatedOrder.courier || courier,
          trackingNumber: updatedOrder.trackingNumber || trackingNumber,
          reason: cancelReason,
          failureReason: normStatus.key === 'delivery_failed' ? (cancelReason || updatedOrder.deliveryFailReason || 'Delivery attempt unsuccessful') : '',
          statusLabel: copy ? copy.statusLabel : statusToPersist,
          codPaymentLink: updatedOrder.codPaymentLink || '',
          hasCodPayLink: hasActiveCodPayLink
        }).catch(() => ({ sent: false }));

        if (whatsappAutoResult && whatsappAutoResult.sent && whatsappAutoResult.stageKey) {
          const nextSentStages = {
            ...(updatedOrder.whatsappSentStages && typeof updatedOrder.whatsappSentStages === 'object' ? updatedOrder.whatsappSentStages : {}),
            [whatsappAutoResult.stageKey]: nowIso
          };
          updatedOrder.whatsappSentStages = nextSentStages;
          if (idx >= 0) orders[idx] = updatedOrder;
          safeWriteJson(ordersFile, orders);
          await nutrolixCore.firestorePatchBothDbs(`orders/${orderId}`, { whatsappSentStages: nextSentStages }).catch(() => null);
        }

        // As soon as Admin saves an AWB on an active order, kick off automatic real-time tracking sync
        if ((trackingNumber || updatedOrder.trackingNumber) && !['delivered', 'cancelled'].includes(normStatus.key)) {
          setTimeout(() => {
            liveShipmentSync.syncSingleOrderLiveTracking(updatedOrder, getLiveShipmentSyncDeps(), { force: true }).catch(() => {});
          }, 600);
        }

        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          success: true,
          order: updatedOrder,
          firestorePersisted: fsRes.anySuccess,
          notificationSent: Boolean(logResult && !logResult.deduplicated),
          deduplicated: Boolean(logResult && logResult.deduplicated),
          pushDelivery: logResult ? logResult.deliveryStatus : [],
          whatsappAuto: whatsappAutoResult,
          notificationCopy: copy
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: err.message || 'Status update failed.' }));
      }
    });
    return;
  }

  // Permanently delete an order and all its related data (Admin Authenticated)
  if ((req.method === 'POST' || req.method === 'DELETE') && (reqPath === '/api/nutrition-orders/delete' || reqPath === '/api/orders/delete')) {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      const reqOrigin = String(req.headers.origin || '').trim();
      const allowedDeleteOrigin = (
        reqOrigin === 'https://nutrolix.in' ||
        reqOrigin === 'https://www.nutrolix.in' ||
        reqOrigin === 'https://nutrolixweb.vercel.app' ||
        reqOrigin === 'null' ||
        /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(reqOrigin) ||
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)
      ) ? reqOrigin : 'https://nutrolix.in';

      try { res.removeHeader('Access-Control-Allow-Origin'); } catch (_) {}
      const deleteHeaders = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': allowedDeleteOrigin,
        'Vary': 'Origin',
        'Cache-Control': 'no-store'
      };

      try {
        const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
        const authHeader = req.headers['authorization'] || '';
        let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);

        if (!authorizedAdmin && authHeader) {
          const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
          if (decodedUser && decodedUser.uid) {
            if (decodedUser.email === 'nutrolix.in@gmail.com') {
              authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
            } else {
              const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
              if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
                authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
              }
            }
          }
        }

        if (!authorizedAdmin) {
          res.writeHead(401, deleteHeaders);
          res.end(JSON.stringify({
            success: false,
            error: 'Admin authorization required to permanently delete an order.'
          }));
          return;
        }

        let payload = {};
        if (body && body.trim()) {
          try {
            payload = JSON.parse(body);
          } catch (_) {
            res.writeHead(400, deleteHeaders);
            res.end(JSON.stringify({ success: false, error: 'Invalid JSON request body.' }));
            return;
          }
        }

        const rawOrderId = String(payload.orderId || payload.id || (parsedUrl.query && (parsedUrl.query.orderId || parsedUrl.query.id)) || '').trim();
        if (!/^[A-Za-z0-9_-]{3,80}$/.test(rawOrderId)) {
          res.writeHead(400, deleteHeaders);
          res.end(JSON.stringify({ success: false, error: 'Valid orderId is required.' }));
          return;
        }
        const orderId = rawOrderId;

        // 1. Gather existing order metadata before deletion (for linked PayU & user notification cleanup)
        const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
        let localOrders = safeReadJson(ordersFile, []);
        if (!Array.isArray(localOrders)) localOrders = [];
        const localMatch = localOrders.find(o => o && (String(o.id || '') === orderId || String(o.orderId || '') === orderId)) || null;
        const firestoreMatch = await nutrolixCore.firestoreGetFirstAvailable(`orders/${orderId}`).catch(() => null);
        const existingOrder = firestoreMatch || localMatch || {};

        const rawTxnid = String(existingOrder.txnid || '').trim();
        const safeTxnid = /^[A-Za-z0-9_-]{3,100}$/.test(rawTxnid) ? rawTxnid : '';
        const targetPhone = customerSync.extractOrderPhone(existingOrder);
        const uidSet = new Set();
        const rawUid = String(existingOrder.uid || '').trim();
        if (/^[A-Za-z0-9_.-]{2,128}$/.test(rawUid)) uidSet.add(rawUid);
        const canonicalUid = nutrolixCore.canonicalCustomerUid(targetPhone);
        if (canonicalUid && /^[A-Za-z0-9_.-]{2,128}$/.test(canonicalUid)) uidSet.add(canonicalUid);

        const deletedCounts = {
          orders: 0,
          orderSubdocs: 0,
          payuTransactions: 0,
          payuPendingOrders: 0,
          notificationDedups: 0,
          notificationDeliveries: 0,
          userNotifications: 0,
          localOrdersRemoved: 0,
          localNotificationsRemoved: 0
        };

        // 2. Delete local JSON records for this order
        const remainingOrders = localOrders.filter(o => !(o && (String(o.id || '') === orderId || String(o.orderId || '') === orderId)));
        deletedCounts.localOrdersRemoved = localOrders.length - remainingOrders.length;
        if (deletedCounts.localOrdersRemoved > 0) {
          safeWriteJson(ordersFile, remainingOrders);
        }

        const notifLogFile = path.join(PUBLIC_DIR, 'data', 'notifications_log.json');
        const localNotifs = safeReadJson(notifLogFile, []);
        if (Array.isArray(localNotifs)) {
          const remainingNotifs = localNotifs.filter(n => !(n && String(n.orderId || '') === orderId));
          deletedCounts.localNotificationsRemoved = localNotifs.length - remainingNotifs.length;
          if (deletedCounts.localNotificationsRemoved > 0) {
            safeWriteJson(notifLogFile, remainingNotifs);
          }
        }

        try {
          const foodRedeemFile = path.join(PUBLIC_DIR, 'data', 'food_discount_redemptions.json');
          const redemptions = safeReadJson(foodRedeemFile, null);
          if (redemptions && typeof redemptions === 'object' && !Array.isArray(redemptions)) {
            let changed = false;
            Object.keys(redemptions).forEach(k => {
              const entry = redemptions[k];
              if (entry && (String(entry.orderId || '') === orderId || String(entry.lastOrderId || '') === orderId)) {
                delete redemptions[k];
                changed = true;
              }
            });
            if (changed) safeWriteJson(foodRedeemFile, redemptions);
          }
        } catch (_) {}

        // Helper for targeted Firestore query-and-delete on a single DB
        const queryAndDeleteByOrderId = async (collectionId, parentPath, dbId) => {
          const matches = await nutrolixCore.firestoreRunQuery(
            {
              from: [{ collectionId }],
              where: {
                fieldFilter: {
                  field: { fieldPath: 'orderId' },
                  op: 'EQUAL',
                  value: { stringValue: orderId }
                }
              },
              limit: 200
            },
            parentPath,
            dbId
          );
          let count = 0;
          const prefix = parentPath ? `${parentPath}/${collectionId}` : collectionId;
          await Promise.all(
            matches
              .filter(d => d && d._docId)
              .map(async d => {
                const ok = await nutrolixCore.firestoreDeleteDocument(`${prefix}/${d._docId}`, dbId);
                if (ok) count++;
              })
          );
          return count;
        };

        // 3. Permanently delete order document + subcollections + all linked collections across BOTH Firestore databases
        await Promise.all(
          nutrolixCore.BOTH_DB_IDS.map(async (dbId) => {
            // Delete any subcollections attached to orders/{orderId}
            try {
              const subCols = await nutrolixCore.firestoreListCollectionIds(`orders/${orderId}`, dbId);
              for (const sub of subCols) {
                const { docs: subDocs } = await nutrolixCore.firestoreListAllDocuments(`orders/${orderId}/${sub}`, dbId, 200);
                await Promise.all(
                  subDocs.filter(sd => sd && sd._docId).map(async sd => {
                    const ok = await nutrolixCore.firestoreDeleteDocument(`orders/${orderId}/${sub}/${sd._docId}`, dbId);
                    if (ok) deletedCounts.orderSubdocs++;
                  })
                );
              }
            } catch (_) {}

            // Direct document deletes
            const directDeletes = [
              nutrolixCore.firestoreDeleteDocument(`orders/${orderId}`, dbId).then(ok => { if (ok) deletedCounts.orders++; }),
              nutrolixCore.firestoreDeleteDocument(`payuPendingOrders/${orderId}`, dbId).then(ok => { if (ok) deletedCounts.payuPendingOrders++; })
            ];
            if (safeTxnid) {
              directDeletes.push(
                nutrolixCore.firestoreDeleteDocument(`payuTransactions/${safeTxnid}`, dbId).then(ok => { if (ok) deletedCounts.payuTransactions++; }),
                nutrolixCore.firestoreDeleteDocument(`payuPendingOrders/${safeTxnid}`, dbId).then(ok => { if (ok) deletedCounts.payuPendingOrders++; })
              );
            }

            // Targeted query deletes for any docs referencing this orderId
            const queryDeletes = [
              queryAndDeleteByOrderId('orders', '', dbId).then(c => { deletedCounts.orders += c; }),
              queryAndDeleteByOrderId('payuTransactions', '', dbId).then(c => { deletedCounts.payuTransactions += c; }),
              queryAndDeleteByOrderId('payuPendingOrders', '', dbId).then(c => { deletedCounts.payuPendingOrders += c; }),
              queryAndDeleteByOrderId('notificationDedups', '', dbId).then(c => { deletedCounts.notificationDedups += c; }),
              queryAndDeleteByOrderId('notificationDeliveries', '', dbId).then(c => { deletedCounts.notificationDeliveries += c; })
            ];

            for (const uid of uidSet) {
              queryDeletes.push(
                queryAndDeleteByOrderId('notifications', `users/${uid}`, dbId).then(c => { deletedCounts.userNotifications += c; })
              );
            }

            await Promise.all([...directDeletes, ...queryDeletes]);
          })
        );

        invalidateOrdersCaches();
        // Rebuild 1-read live orders feed without the deleted order
        if (Array.isArray(LIVE_ORDERS_FEED_CACHE.val)) {
          LIVE_ORDERS_FEED_CACHE.val = LIVE_ORDERS_FEED_CACHE.val.filter(o => o && o.id !== orderId && o.orderId !== orderId);
        }
        try {
          const remainingLocal = safeReadJson(path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json'), [])
            .filter(o => o && o.id !== orderId && o.orderId !== orderId);
          await publishLatestOrdersFeed(remainingLocal);
          await persistAndBroadcastAdminSilence({
            orderId,
            reason: 'order_deleted',
            silencedAt: Date.now()
          });
        } catch (_) {}

        res.writeHead(200, deleteHeaders);
        res.end(JSON.stringify({
          success: true,
          orderId,
          deleted: deletedCounts
        }));
      } catch (err) {
        res.writeHead(500, deleteHeaders);
        res.end(JSON.stringify({ success: false, error: err.message || 'Failed to delete order permanently.' }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // PAYU LIVE PAYMENT GATEWAY INTEGRATION (WITH S2S VERIFICATION & AUTO-RECOVERY)
  // -------------------------------------------------------------
  // (PAYU_KEY, PAYU_SALT, PAYU_PAYMENT_URL, patchFirestoreWithRetry & confirmPaidPayuOrder
  //  are hoisted to module scope so /api/shipment-track and /api/payu/* share one engine.)

  // Reconcile recent pending/failed PayU transactions directly against PayU India S2S verify_payment API
  const reconcilePendingPayuOrders = async ({ lookbackHours = 72, maxTxnids = 30 } = {}) => {
    const cutoffMs = Date.now() - (Math.max(1, Number(lookbackHours) || 72) * 3600 * 1000);
    const pendingByOrderId = new Map();
    const txnById = new Map();

    try {
      const [pendDef, pendNamed, txnDef, txnNamed] = await Promise.all([
        nutrolixCore.firestoreListCollectionPaginated('payuPendingOrders', nutrolixCore.DEFAULT_DB_ID, 80, '').catch(() => ({ docs: [] })),
        nutrolixCore.firestoreListCollectionPaginated('payuPendingOrders', nutrolixCore.NAMED_DB_ID, 80, '').catch(() => ({ docs: [] })),
        nutrolixCore.firestoreListCollectionPaginated('payuTransactions', nutrolixCore.DEFAULT_DB_ID, 100, '').catch(() => ({ docs: [] })),
        nutrolixCore.firestoreListCollectionPaginated('payuTransactions', nutrolixCore.NAMED_DB_ID, 100, '').catch(() => ({ docs: [] }))
      ]);

      for (const doc of [...(pendDef.docs || []), ...(pendNamed.docs || [])]) {
        const oid = String(doc.orderId || doc.id || doc._docId || '').trim();
        if (oid) pendingByOrderId.set(oid, { ...(pendingByOrderId.get(oid) || {}), ...doc });
      }
      for (const doc of [...(txnDef.docs || []), ...(txnNamed.docs || [])]) {
        const tid = String(doc.txnid || doc._docId || '').trim();
        if (tid) txnById.set(tid, { ...(txnById.get(tid) || {}), ...doc });
      }
    } catch (_) {}

    const candidateTxnids = [];
    const seen = new Set();
    const pushCandidate = (tid, tsVal) => {
      const clean = String(tid || '').trim();
      if (!clean || seen.has(clean) || !/^[A-Za-z0-9_-]{4,64}$/.test(clean)) return;
      if (tsVal && tsVal < cutoffMs) return;
      seen.add(clean);
      candidateTxnids.push(clean);
    };

    // 1. All txnids attached to payuPendingOrders
    for (const pend of pendingByOrderId.values()) {
      const ts = Number(pend.timestamp || pend.orderTimeMillis || Date.parse(pend.createdAt || 0) || 0);
      if (Array.isArray(pend.attemptTxnids)) {
        for (const t of pend.attemptTxnids) pushCandidate(t, ts);
      }
      if (pend.txnid) pushCandidate(pend.txnid, ts);
    }
    // 2. Recent payuTransactions that are NOT already marked PAID
    for (const txn of txnById.values()) {
      const st = String(txn.paymentStatus || '').toUpperCase();
      if (st.includes('PAID') && !st.includes('PENDING') && !st.includes('FAIL')) continue;
      const ts = Number(Date.parse(txn.updatedAt || txn.createdAt || 0) || 0);
      pushCandidate(txn.txnid || txn._docId, ts);
    }

    const limitedTxnids = candidateTxnids.slice(0, maxTxnids);
    if (!limitedTxnids.length) {
      return { checked: 0, recovered: 0, duplicatesDetected: 0, recoveredOrderIds: [] };
    }

    const verifyRes = await payuReconcile.verifyPayuTransactionsFromGateway(limitedTxnids, {
      key: PAYU_KEY,
      salt: PAYU_SALT,
      paymentUrl: PAYU_PAYMENT_URL
    });
    if (!verifyRes.ok) {
      return { checked: limitedTxnids.length, recovered: 0, duplicatesDetected: 0, recoveredOrderIds: [], error: verifyRes.error || 'PayU verify API unavailable' };
    }

    let recovered = 0;
    let duplicatesDetected = 0;
    const recoveredOrderIds = [];

    for (const tid of limitedTxnids) {
      const gw = verifyRes.transactions[tid];
      if (!gw || !gw.isPaid) continue;
      const txnDoc = txnById.get(tid) || await nutrolixCore.firestoreGetFirstAvailable(`payuTransactions/${tid}`).catch(() => null);
      let ordId = String((txnDoc && txnDoc.orderId) || '').trim();
      if (!ordId) {
        for (const [k, p] of pendingByOrderId.entries()) {
          if (p.txnid === tid || (Array.isArray(p.attemptTxnids) && p.attemptTxnids.includes(tid))) {
            ordId = k;
            break;
          }
        }
      }
      if (!ordId) continue;
      const pendOrd = pendingByOrderId.get(ordId) || (txnDoc && txnDoc.orderSnapshot) || null;
      const expectedAmt = Number((txnDoc && txnDoc.amount) || (pendOrd && (pendOrd.grandTotal || pendOrd.total || pendOrd.amount)) || 0);
      if (expectedAmt > 0 && !payuReconcile.isPayuAmountMatch(expectedAmt, gw.amount || gw.netAmountDebit, 1.0)) {
        continue;
      }
      const confirmed = await confirmPaidPayuOrder({
        safeOrderId: ordId,
        safeTxnid: tid,
        mihpayid: gw.mihpayid,
        paidAmount: gw.amount || gw.netAmountDebit || expectedAmt,
        targetOrder: pendOrd,
        txnDoc,
        isCodSettlementTxn: Boolean(txnDoc && txnDoc.isCodSettlement === true),
        fallbackPhone: gw.phone || '',
        fallbackName: gw.firstname || '',
        verificationSource: 'payu_s2s_reconcile',
        waTimeoutMs: 3000
      });
      if (confirmed && confirmed.ok) {
        if (confirmed.duplicatePaymentDetected) {
          duplicatesDetected++;
        } else if (!confirmed.alreadyConfirmed) {
          recovered++;
          if (confirmed.orderId && !recoveredOrderIds.includes(confirmed.orderId)) {
            recoveredOrderIds.push(confirmed.orderId);
          }
        }
      }
    }

    return {
      checked: limitedTxnids.length,
      recovered,
      duplicatesDetected,
      recoveredOrderIds
    };
  };

  // Endpoint 1: Initiate PayU Live Payment (with WhatsApp OTP verification + Anti-Double-Charge S2S Guard)
  if (req.method === 'POST' && reqPath === '/api/payu/initiate') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const orderData = JSON.parse(body || '{}');
        const rawOrderId = String(orderData.orderId || ('ORD-' + Math.floor(100000 + Math.random() * 900000))).trim();
        const orderId = rawOrderId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || ('ORD-' + Math.floor(100000 + Math.random() * 900000));

        const phone = customerSync.extractOrderPhone(orderData);
        if (!nutrolixCore.isValidIndianMobile(phone)) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Valid 10-digit mobile number is required for online payment.' }));
          return;
        }

        // Server-side WhatsApp OTP verification guard (blocks unverified checkout attempts)
        const payuAuthCheck = await verifyCustomerCheckoutAuth(req, orderData, phone);
        if (!payuAuthCheck.verified) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: false,
            code: 'OTP_VERIFICATION_REQUIRED',
            error: 'Please verify your WhatsApp mobile number with OTP before making payment.'
          }));
          return;
        }

        // ANTI-DOUBLE-PAYMENT GUARD: Before opening PayU again for this orderId, verify whether it is ALREADY PAID!
        const [existingPaidOrder, existingPendingOrder] = await Promise.all([
          nutrolixCore.firestoreGetFirstAvailable(`orders/${orderId}`).catch(() => null),
          nutrolixCore.firestoreGetFirstAvailable(`payuPendingOrders/${orderId}`).catch(() => null)
        ]);
        const existingPaidStatus = String((existingPaidOrder && existingPaidOrder.paymentStatus) || '').toUpperCase();
        if (existingPaidOrder && existingPaidStatus.includes('PAID') && !existingPaidStatus.includes('PENDING') && !existingPaidStatus.includes('FAIL')) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: true,
            alreadyPaid: true,
            orderId,
            redirectUrl: `/orders.html?orderId=${encodeURIComponent(orderId)}&payment=success`,
            message: 'Your payment for this order is already confirmed!'
          }));
          return;
        }

        const prevAttemptTxnids = [];
        if (existingPendingOrder) {
          if (Array.isArray(existingPendingOrder.attemptTxnids)) {
            for (const t of existingPendingOrder.attemptTxnids) {
              if (t && !prevAttemptTxnids.includes(t)) prevAttemptTxnids.push(String(t));
            }
          }
          if (existingPendingOrder.txnid && !prevAttemptTxnids.includes(String(existingPendingOrder.txnid))) {
            prevAttemptTxnids.push(String(existingPendingOrder.txnid));
          }
        }
        if (prevAttemptTxnids.length > 0) {
          try {
            const priorVerify = await payuReconcile.verifyPayuTransactionsFromGateway(prevAttemptTxnids, {
              key: PAYU_KEY,
              salt: PAYU_SALT,
              paymentUrl: PAYU_PAYMENT_URL,
              timeoutMs: 6500
            });
            if (priorVerify.ok) {
              for (const priorTid of prevAttemptTxnids) {
                const gwRec = priorVerify.transactions[priorTid];
                if (gwRec && gwRec.isPaid) {
                  const priorTxnDoc = await nutrolixCore.firestoreGetFirstAvailable(`payuTransactions/${priorTid}`).catch(() => null);
                  await confirmPaidPayuOrder({
                    safeOrderId: orderId,
                    safeTxnid: priorTid,
                    mihpayid: gwRec.mihpayid,
                    paidAmount: gwRec.amount || gwRec.netAmountDebit || (existingPendingOrder && existingPendingOrder.grandTotal) || 0,
                    targetOrder: existingPendingOrder,
                    txnDoc: priorTxnDoc,
                    isCodSettlementTxn: false,
                    fallbackPhone: phone,
                    verificationSource: 'payu_pre_initiate_guard'
                  });
                  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
                  res.end(JSON.stringify({
                    success: true,
                    alreadyPaid: true,
                    orderId,
                    txnid: priorTid,
                    redirectUrl: `/orders.html?orderId=${encodeURIComponent(orderId)}&payment=success`,
                    message: 'Your previous payment succeeded! Order confirmed — no second payment needed.'
                  }));
                  return;
                }
              }
            }
          } catch (_) {}
        }

        // Strictly <= 25 chars and cryptographically unique on EVERY click/retry so PayU never rejects a duplicate txnid
        const cleanOrderToken = String(orderId).replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'ORDER';
        const txnid = ('NTX_' + cleanOrderToken + '_' + crypto.randomBytes(4).toString('hex').toUpperCase()).slice(0, 25);

        // Sanitize productinfo & firstname so pipe '|' or special Unicode dashes in product titles NEVER break PayU SHA-512 hash or UPI notes
        const sanitizePayuField = (val, fallback, maxLen) => {
          const cleaned = String(val || '')
            .replace(/[|\r\n]+/g, ' ')
            .replace(/[^A-Za-z0-9 .,()-]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, maxLen);
          return cleaned || fallback;
        };
        const rawProductInfo = (orderData.items && orderData.items.length)
          ? orderData.items.map(i => i.name || i.title || 'Nutrolix Item').join(', ')
          : (orderData.productinfo || 'Nutrolix Functional Nutrition');
        const productinfo = sanitizePayuField(rawProductInfo, 'Nutrolix Order', 80);

        const resolvedFullCustomerName = nutrolixCore.pickBestCustomerName(
          orderData.deliveryAddress && orderData.deliveryAddress.name,
          orderData.customer && orderData.customer.name,
          orderData.customerName,
          orderData.name,
          orderData.firstname
        );
        const rawFirst = resolvedFullCustomerName.split(/\s+/)[0] || 'Customer';
        const firstname = sanitizePayuField(rawFirst, 'Customer', 32).replace(/[^A-Za-z0-9]/g, '') || 'Customer';

        const rawEmail = String(orderData.customerEmail || orderData.email || '').trim();
        const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : 'customer@nutrolix.in';
        const canonicalUid = nutrolixCore.canonicalCustomerUid(phone) || orderData.uid || '';
        const rawPayuSource = String(orderData.orderSource || orderData.source || orderData.platform || '').trim().toLowerCase();
        const payuOrderSource = (rawPayuSource === 'app' || rawPayuSource.includes('android') || rawPayuSource.includes('apk')) ? 'App' : 'Website';

        // Block online payment if any item in the cart has been marked Out of Stock by Admin
        const oosPayuItems = await findOutOfStockItemsInCart(Array.isArray(orderData.items) ? orderData.items : []);
        if (oosPayuItems.length > 0) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: false,
            code: 'OUT_OF_STOCK',
            outOfStockItems: oosPayuItems,
            error: `Sorry, "${oosPayuItems.join(', ')}" is currently Out of Stock. Please remove it from your cart to continue.`
          }));
          return;
        }

        // Enforce Healthy Food Store Open-Close Timing ONLY when Healthy Food items are in cart (Packaged products remain 24x7)
        const healthyFoodPayuItems = await findHealthyFoodItemsInCart(Array.isArray(orderData.items) ? orderData.items : []);
        if (healthyFoodPayuItems.length > 0) {
          const settingsFile = path.join(PUBLIC_DIR, 'data', 'store_settings.json');
          const liveRawSettings = await readCatalogDocOrFallback('store_settings', settingsFile, {}, { forceFresh: true });
          const liveSettings = normalizeStoreSettingsPayload(liveRawSettings, {});
          const timingStatus = evaluateHealthyFoodTimingStatus(liveSettings);
          if (!timingStatus.isOpenNow) {
            res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({
              success: false,
              code: 'HEALTHY_FOOD_CLOSED',
              healthyFoodItems: healthyFoodPayuItems,
              healthyFoodStatus: timingStatus,
              error: timingStatus.closedMessage
            }));
            return;
          }
        }

        // Authoritative server-side price & coupon verification (blocks unauthorized or expired discounts)
        const pricing = await validateAndCalculateOrderPricing({
          items: Array.isArray(orderData.items) ? orderData.items : [],
          couponCode: orderData.couponCode || '',
          additionalCouponCode: orderData.additionalCouponCode || '',
          customerPhone: phone,
          customerEmail: email,
          uid: canonicalUid,
          orderSource: payuOrderSource,
          platform: orderData.platform || (payuOrderSource === 'App' ? 'android_app' : 'web'),
          paymentMethod: 'PayU Online Payment',
          excludeOrderId: orderId,
          deliveryAddress: orderData.deliveryAddress || null,
          state: orderData.state || (orderData.deliveryAddress && orderData.deliveryAddress.state) || '',
          pincode: orderData.pincode || (orderData.deliveryAddress && orderData.deliveryAddress.pincode) || ''
        });
        if (!pricing.couponValid) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: pricing.couponError || 'Coupon is not valid for this order.' }));
          return;
        }
        const clientAmount = Number(orderData.totalAmount || orderData.total || orderData.grandTotal || orderData.amount || 0);
        if (pricing.subtotal > 0 && Number(orderData.foodDiscount || 0) > 0 && Math.abs(pricing.grandTotal - clientAmount) > 1) {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: false,
            code: 'PRICE_UPDATED',
            updatedTotal: pricing.grandTotal,
            error: 'Automatic meal discount has been removed. Please refresh your cart to continue with the updated total.'
          }));
          return;
        }

        const numericAmount = pricing.subtotal > 0 ? pricing.grandTotal : clientAmount;
        if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Valid payable amount is required for online payment.' }));
          return;
        }
        const amount = numericAmount.toFixed(2);

        // CROSS-ORDERID ANTI-DOUBLE-PAYMENT GUARD:
        // Even if the customer's browser/WebView restarted and generated a NEW orderId, check recent pending attempts
        // for the SAME phone + SAME amount within the last 10 minutes on PayU S2S BEFORE charging them a 2nd time!
        try {
          const tenMinAgoMs = Date.now() - (10 * 60 * 1000);
          const recentPhoneQueries = nutrolixCore.BOTH_DB_IDS.map((dbId) =>
            nutrolixCore.firestoreRunQuery({
              from: [{ collectionId: 'payuPendingOrders' }],
              where: { fieldFilter: { field: { fieldPath: 'customerPhone' }, op: 'EQUAL', value: { stringValue: phone } } },
              limit: 8
            }, '', dbId).catch(() => [])
          );
          const recentPendingDocs = (await Promise.all(recentPhoneQueries)).flat();
          const crossTxnMap = new Map();
          for (const pDoc of recentPendingDocs) {
            const pOrdId = String(pDoc.orderId || pDoc.id || pDoc._docId || '').trim();
            if (!pOrdId || pOrdId === orderId) continue;
            const pTs = Number(pDoc.timestamp || pDoc.orderTimeMillis || Date.parse(pDoc.createdAt || 0) || 0);
            if (pTs && pTs < tenMinAgoMs) continue;
            const pAmt = Number(pDoc.grandTotal || pDoc.total || pDoc.amount || 0);
            if (!payuReconcile.isPayuAmountMatch(numericAmount, pAmt, 1.0)) continue;
            const tids = [];
            if (Array.isArray(pDoc.attemptTxnids)) tids.push(...pDoc.attemptTxnids);
            if (pDoc.txnid) tids.push(pDoc.txnid);
            for (const tid of tids) {
              const cleanTid = String(tid || '').trim();
              if (cleanTid && !crossTxnMap.has(cleanTid)) {
                crossTxnMap.set(cleanTid, { orderId: pOrdId, pendDoc: pDoc });
              }
            }
          }
          const crossTxnIds = Array.from(crossTxnMap.keys()).slice(0, 8);
          if (crossTxnIds.length > 0) {
            const crossVerify = await payuReconcile.verifyPayuTransactionsFromGateway(crossTxnIds, {
              key: PAYU_KEY,
              salt: PAYU_SALT,
              paymentUrl: PAYU_PAYMENT_URL,
              timeoutMs: 5500
            });
            if (crossVerify.ok) {
              for (const cid of crossTxnIds) {
                const gwRec = crossVerify.transactions[cid];
                if (gwRec && gwRec.isPaid) {
                  const meta = crossTxnMap.get(cid);
                  const priorTxnDoc = await nutrolixCore.firestoreGetFirstAvailable(`payuTransactions/${cid}`).catch(() => null);
                  await confirmPaidPayuOrder({
                    safeOrderId: meta.orderId,
                    safeTxnid: cid,
                    mihpayid: gwRec.mihpayid,
                    paidAmount: gwRec.amount || gwRec.netAmountDebit || numericAmount,
                    targetOrder: meta.pendDoc,
                    txnDoc: priorTxnDoc,
                    isCodSettlementTxn: false,
                    fallbackPhone: phone,
                    verificationSource: 'payu_cross_order_guard'
                  });
                  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
                  res.end(JSON.stringify({
                    success: true,
                    alreadyPaid: true,
                    orderId: meta.orderId,
                    txnid: cid,
                    redirectUrl: `/orders.html?orderId=${encodeURIComponent(meta.orderId)}&payment=success`,
                    message: 'Your recent payment for ₹' + numericAmount + ' already succeeded! Opening your confirmed order.'
                  }));
                  return;
                }
              }
            }
          }
        } catch (_) {}

        // Calculate Official PayU SHA-512 Hash
        const hashString = `${PAYU_KEY}|${txnid}|${amount}|${productinfo}|${firstname}|${email}|||||||||||${PAYU_SALT}`;
        const hash = crypto.createHash('sha512').update(hashString).digest('hex');

        const host = String(req.headers['host'] || 'nutrolix.in').split(',')[0].trim();
        const rawProto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim().toLowerCase();
        const protocol = (rawProto === 'http' && /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) ? 'http' : 'https';
        const baseUrl = `${protocol}://${host}`;

        const surl = `${baseUrl}/api/payu/response`;
        const furl = `${baseUrl}/api/payu/response`;

        const attemptTxnids = [...prevAttemptTxnids.slice(-9), txnid];
        const cleanOrderData = { ...orderData };
        delete cleanOrderData.customerSessionToken;
        if (Array.isArray(cleanOrderData.items)) {
          cleanOrderData.items = sanitizePayuSnapshotItems(cleanOrderData.items);
        }

        const pendingOrder = {
          ...cleanOrderData,
          id: orderId,
          orderId,
          uid: canonicalUid,
          customerName: resolvedFullCustomerName,
          customer: {
            ...(orderData.customer && typeof orderData.customer === 'object' ? orderData.customer : {}),
            name: resolvedFullCustomerName,
            phone,
            verifiedPhone: phone,
            email: normalizeEmail(email)
          },
          deliveryAddress: {
            ...(orderData.deliveryAddress && typeof orderData.deliveryAddress === 'object' ? orderData.deliveryAddress : {}),
            name: nutrolixCore.pickBestCustomerName(orderData.deliveryAddress && orderData.deliveryAddress.name, resolvedFullCustomerName)
          },
          orderSource: payuOrderSource,
          platform: orderData.platform || (payuOrderSource === 'App' ? 'android_app' : 'web'),
          subtotal: pricing.subtotal > 0 ? pricing.subtotal : numericAmount,
          discount: pricing.discount,
          appDiscount: pricing.appDiscount,
          promoDiscount: pricing.promoDiscount,
          foodDiscount: 0,
          couponCode: pricing.couponCode,
          appliedCoupons: pricing.appliedCoupons,
          foodOfferType: null,
          shipping: pricing.subtotal > 0 ? pricing.shipping : (Number.isFinite(Number(orderData.shipping)) ? Number(orderData.shipping) : 0),
          shippingZone: pricing.shippingZone || orderData.shippingZone || '',
          codCost: 0,
          codCostPercent: 0,
          customerPhone: phone,
          verifiedPhone: phone,
          customerEmail: normalizeEmail(email),
          txnid,
          attemptTxnids,
          paymentMethod: 'PayU Online Payment (UPI, Cards, NetBanking)',
          paymentStatus: 'PAYMENT_PENDING',
          status: orderData.status || 'Payment Pending',
          grandTotal: numericAmount,
          total: numericAmount,
          amount,
          createdAt: orderData.createdAt || new Date().toISOString(),
          timestamp: Date.now(),
          orderTimeMillis: Date.now()
        };
        // Store the complete orderSnapshot inside payuTransactions/{txnid} TOO, so a retry NEVER overwrites or orphans Attempt 1!
        const txnRecord = {
          txnid,
          orderId,
          uid: canonicalUid,
          customerPhone: phone,
          customerEmail: normalizeEmail(email),
          amount,
          paymentStatus: 'PAYMENT_PENDING',
          createdAt: pendingOrder.createdAt,
          orderSnapshot: pendingOrder
        };
        const persistResults = await Promise.all([
          patchFirestoreWithRetry(`payuPendingOrders/${orderId}`, pendingOrder, 2),
          patchFirestoreWithRetry(`payuTransactions/${txnid}`, txnRecord, 2)
        ]);
        if (!persistResults.every(result => result && result.anySuccess)) {
          throw new Error('Unable to securely save pending payment. Please retry payment.');
        }

        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          success: true,
          action: PAYU_PAYMENT_URL,
          key: PAYU_KEY,
          txnid,
          amount,
          productinfo,
          firstname,
          email,
          phone,
          surl,
          furl,
          hash,
          orderId
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint 2: PayU Browser Callback & Server-to-Server Webhook Handler (/api/payu/response & /api/payu/webhook)
  if ((req.method === 'POST' || req.method === 'GET') && (reqPath === '/api/payu/response' || reqPath === '/api/payu/webhook')) {
    const isWebhookEndpoint = reqPath === '/api/payu/webhook';
    const wantsJsonResponse = isWebhookEndpoint || String(req.headers.accept || '').toLowerCase().includes('application/json');

    const handlePayuCallbackParams = async (params) => {
      try {
        const status = String(params.status || '').trim().toLowerCase();
        const txnid = String(params.txnid || '').trim();
        const safeTxnid = /^[A-Za-z0-9_-]{1,64}$/.test(txnid) ? txnid : '';
        const amount = params.amount;
        const firstname = params.firstname || '';
        const email = params.email || '';
        let mihpayid = String(params.mihpayid || '').trim();

        // 1. Official PayU India reverse SHA-512 hash check (supports standard + additionalCharges + udf1..udf10)
        const hashCheck = payuReconcile.verifyPayuReverseHash(params, PAYU_KEY, PAYU_SALT);
        let hashMatches = hashCheck.valid;
        let verificationSource = hashMatches ? `payu_callback_${hashCheck.matchedVariant}` : 'payu_callback';

        const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
        let orders = safeReadJson(ordersFile, []);
        if (!Array.isArray(orders)) orders = [];
        const orderIdx = safeTxnid ? orders.findIndex(o => o.txnid === safeTxnid) : -1;

        let txnDoc = null;
        if (safeTxnid) {
          txnDoc = await nutrolixCore.firestoreGetFirstAvailable(`payuTransactions/${safeTxnid}`).catch(() => null);
        }
        let orderId = String((txnDoc && txnDoc.orderId) || (safeTxnid && safeTxnid.includes('_') ? safeTxnid.split('_')[1] : '') || '').trim();
        const safeOrderId = /^[A-Za-z0-9_-]{1,64}$/.test(orderId) ? orderId : '';
        const isCodSettlementTxn = Boolean(txnDoc && txnDoc.isCodSettlement === true);

        let targetOrder = null;
        if (txnDoc && txnDoc.orderSnapshot && typeof txnDoc.orderSnapshot === 'object' && !isCodSettlementTxn) {
          targetOrder = txnDoc.orderSnapshot;
        }
        if (!targetOrder && safeOrderId) {
          if (isCodSettlementTxn) {
            targetOrder = orders.find(o => o.orderId === safeOrderId || o.id === safeOrderId) ||
              await nutrolixCore.firestoreGetFirstAvailable(`orders/${safeOrderId}`).catch(() => null);
          } else {
            targetOrder = await nutrolixCore.firestoreGetFirstAvailable(`payuPendingOrders/${safeOrderId}`).catch(() => null);
          }
        }
        if (!targetOrder && orderIdx >= 0) targetOrder = orders[orderIdx];
        if (!targetOrder && safeOrderId) {
          const existingOrder = await nutrolixCore.firestoreGetFirstAvailable(`orders/${safeOrderId}`).catch(() => null);
          if (existingOrder) targetOrder = existingOrder;
        }

        const expectedAmountNum = Number(
          (txnDoc && txnDoc.amount) ||
          (targetOrder && (targetOrder.amount || targetOrder.grandTotal || targetOrder.total)) ||
          0
        );
        let effectiveAmount = Number(amount || 0);
        let amountMatches = Boolean(targetOrder && expectedAmountNum > 0 && payuReconcile.isPayuAmountMatch(expectedAmountNum, effectiveAmount, 0.05));
        // Support BOTH direct txnid match AND attemptTxnids / txnDoc match (never drops Attempt 1 after a retry!)
        const txnidMatchesOrder = Boolean(
          (txnDoc && txnDoc.txnid === safeTxnid && (!safeOrderId || String(txnDoc.orderId) === safeOrderId)) ||
          (targetOrder && (
            targetOrder.txnid === safeTxnid ||
            (Array.isArray(targetOrder.attemptTxnids) && targetOrder.attemptTxnids.includes(safeTxnid))
          ))
        );

        let verifiedSuccess = status === 'success' &&
          hashMatches &&
          Boolean(safeTxnid && safeOrderId && targetOrder && txnidMatchesOrder && amountMatches);

        // CRITICAL LIFETIME SAFEGUARD: If callback says 'success' (or arrived via GET/webhook without full hash fields)
        // and local hash/amount check didn't pass, cross-verify authoritatively with PayU S2S verify_payment BEFORE ever failing a paid customer!
        if (!verifiedSuccess && safeTxnid && (status === 'success' || req.method === 'GET' || isWebhookEndpoint)) {
          try {
            const s2s = await payuReconcile.verifyPayuTransactionsFromGateway([safeTxnid], {
              key: PAYU_KEY,
              salt: PAYU_SALT,
              paymentUrl: PAYU_PAYMENT_URL,
              timeoutMs: 8000
            });
            const gw = s2s.ok ? s2s.transactions[safeTxnid] : null;
            if (gw && gw.isPaid && safeOrderId && (targetOrder || txnDoc)) {
              const s2sAmt = gw.amount || gw.netAmountDebit || effectiveAmount;
              const s2sAmtOk = expectedAmountNum <= 0 || payuReconcile.isPayuAmountMatch(expectedAmountNum, s2sAmt, 1.0);
              if (s2sAmtOk) {
                verifiedSuccess = true;
                mihpayid = mihpayid || gw.mihpayid || '';
                effectiveAmount = s2sAmt || expectedAmountNum;
                verificationSource = 'payu_s2s_fallback_verified';
              }
            }
          } catch (_) {}
        }

        if (verifiedSuccess) {
          const result = await confirmPaidPayuOrder({
            safeOrderId,
            safeTxnid,
            mihpayid,
            paidAmount: effectiveAmount || expectedAmountNum,
            targetOrder,
            txnDoc,
            isCodSettlementTxn,
            fallbackPhone: params.phone || '',
            fallbackEmail: email,
            fallbackName: firstname,
            verificationSource
          });

          if (wantsJsonResponse) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ success: true, orderId: result.orderId || safeOrderId, txnid: safeTxnid, verified: true }));
            return;
          }
          if (isCodSettlementTxn) {
            const codSuccessRedirect = (txnDoc && txnDoc.returnTo === 'orders')
              ? `/orders.html?orderId=${encodeURIComponent(safeOrderId)}&codPaid=1`
              : `/track/${encodeURIComponent(safeOrderId)}?codPaid=1`;
            res.writeHead(302, { 'Location': codSuccessRedirect });
            res.end();
            return;
          }
          res.writeHead(302, { 'Location': `/orders.html?orderId=${encodeURIComponent(result.orderId || safeOrderId)}&payment=success` });
          res.end();
          return;
        }

        // Genuine failure/cancellation path
        if (safeOrderId && safeTxnid) {
          const failedAt = new Date().toISOString();
          const failReason = String(params.error_Message || params.error || (status === 'success' ? 'Verification mismatch — auto-checking PayU' : 'Payment cancelled or failed')).slice(0, 240);
          const failPatches = [
            nutrolixCore.firestorePatchBothDbs(`payuTransactions/${safeTxnid}`, {
              paymentStatus: 'PAYMENT_FAILED',
              failureReason: failReason,
              updatedAt: failedAt
            })
          ];
          if (!isCodSettlementTxn) {
            failPatches.push(
              nutrolixCore.firestorePatchBothDbs(`payuPendingOrders/${safeOrderId}`, {
                paymentStatus: 'PAYMENT_FAILED',
                status: 'Payment Failed',
                statusUpdatedAt: failedAt
              })
            );
          }
          await Promise.all(failPatches);
        }

        if (wantsJsonResponse) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ success: false, orderId: safeOrderId, txnid: safeTxnid, status: status || 'failed' }));
          return;
        }
        if (isCodSettlementTxn && safeOrderId) {
          const fromParam = (txnDoc && txnDoc.returnTo === 'orders') ? '&from=orders' : '';
          res.writeHead(302, { 'Location': `/pay-cod/${encodeURIComponent(safeOrderId)}?payment=failed&reason=${encodeURIComponent(params.error_Message || 'Payment cancelled or failed')}${fromParam}` });
        } else {
          const txQuery = safeTxnid ? `&txnid=${encodeURIComponent(safeTxnid)}` : '';
          const ordQuery = safeOrderId ? `&orderId=${encodeURIComponent(safeOrderId)}` : '';
          res.writeHead(302, { 'Location': `/cart.html?payment=failed&reason=${encodeURIComponent(params.error_Message || 'Payment cancelled or failed')}${ordQuery}${txQuery}` });
        }
        res.end();
      } catch (err) {
        if (wantsJsonResponse) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: err.message }));
        } else {
          res.writeHead(302, { 'Location': '/cart.html?payment=error' });
          res.end();
        }
      }
    };

    if (req.method === 'GET') {
      await handlePayuCallbackParams(parsedUrl.query || {});
      return;
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      const querystring = require('querystring');
      const trimmedBody = String(body || '').trim();
      let params = {};
      if (trimmedBody.startsWith('{')) {
        try { params = JSON.parse(trimmedBody); } catch (_) { params = querystring.parse(body); }
      } else {
        params = querystring.parse(body);
      }
      await handlePayuCallbackParams(params);
    });
    return;
  }

  // Endpoint 2B: Customer Live Payment Verification & Auto-Recovery (/api/payu/verify-pending)
  // Called automatically when customer returns from UPI app (GPay/PhonePe/Paytm) or lands on cart/orders
  if (req.method === 'POST' && reqPath === '/api/payu/verify-pending') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const safeOrderId = /^[A-Za-z0-9_-]{1,64}$/.test(String(payload.orderId || '').trim()) ? String(payload.orderId).trim() : '';
        const safeTxnid = /^[A-Za-z0-9_-]{1,64}$/.test(String(payload.txnid || '').trim()) ? String(payload.txnid).trim() : '';
        const cleanPhone = payuReconcile.clean10IndianPhone(payload.phone || '');

        if (!safeOrderId && !safeTxnid) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, paid: false, error: 'orderId or txnid is required.' }));
          return;
        }

        // Fast path: check if order is ALREADY confirmed in orders/
        if (safeOrderId) {
          const existingOrd = await nutrolixCore.firestoreGetFirstAvailable(`orders/${safeOrderId}`).catch(() => null);
          const paySt = String((existingOrd && existingOrd.paymentStatus) || '').toUpperCase();
          if (existingOrd && paySt.includes('PAID') && !paySt.includes('PENDING') && !paySt.includes('FAIL')) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({
              success: true,
              paid: true,
              alreadyConfirmed: true,
              orderId: safeOrderId,
              redirectUrl: `/orders.html?orderId=${encodeURIComponent(safeOrderId)}&payment=success`
            }));
            return;
          }
        }

        const [txnDoc, pendOrd] = await Promise.all([
          safeTxnid ? nutrolixCore.firestoreGetFirstAvailable(`payuTransactions/${safeTxnid}`).catch(() => null) : Promise.resolve(null),
          safeOrderId ? nutrolixCore.firestoreGetFirstAvailable(`payuPendingOrders/${safeOrderId}`).catch(() => null) : Promise.resolve(null)
        ]);

        const resolvedOrderId = safeOrderId || String((txnDoc && txnDoc.orderId) || '').trim();
        const txnidsToCheck = [];
        const addTid = (t) => {
          const s = String(t || '').trim();
          if (s && /^[A-Za-z0-9_-]{4,64}$/.test(s) && !txnidsToCheck.includes(s)) txnidsToCheck.push(s);
        };
        if (safeTxnid) addTid(safeTxnid);
        if (pendOrd && pendOrd.txnid) addTid(pendOrd.txnid);
        if (pendOrd && Array.isArray(pendOrd.attemptTxnids)) {
          for (const t of pendOrd.attemptTxnids) addTid(t);
        }

        if (!txnidsToCheck.length) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: true, paid: false, status: 'not_found', orderId: resolvedOrderId }));
          return;
        }

        const verifyRes = await payuReconcile.verifyPayuTransactionsFromGateway(txnidsToCheck, {
          key: PAYU_KEY,
          salt: PAYU_SALT,
          paymentUrl: PAYU_PAYMENT_URL,
          timeoutMs: 9000
        });
        if (!verifyRes.ok) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, paid: false, status: 'gateway_unreachable', error: verifyRes.error }));
          return;
        }

        let lastStatus = 'pending';
        let lastErrorMsg = '';
        for (const tid of txnidsToCheck) {
          const gw = verifyRes.transactions[tid];
          if (!gw) continue;
          if (gw.isPaid) {
            const matchedTxnDoc = (tid === safeTxnid && txnDoc)
              ? txnDoc
              : await nutrolixCore.firestoreGetFirstAvailable(`payuTransactions/${tid}`).catch(() => null);
            const finalOrderId = resolvedOrderId || String((matchedTxnDoc && matchedTxnDoc.orderId) || '').trim();
            if (!finalOrderId) continue;
            const expectedAmt = Number((matchedTxnDoc && matchedTxnDoc.amount) || (pendOrd && (pendOrd.grandTotal || pendOrd.total || pendOrd.amount)) || 0);
            if (expectedAmt > 0 && !payuReconcile.isPayuAmountMatch(expectedAmt, gw.amount || gw.netAmountDebit, 1.0)) {
              continue;
            }
            const confirmed = await confirmPaidPayuOrder({
              safeOrderId: finalOrderId,
              safeTxnid: tid,
              mihpayid: gw.mihpayid,
              paidAmount: gw.amount || gw.netAmountDebit || expectedAmt,
              targetOrder: pendOrd,
              txnDoc: matchedTxnDoc,
              isCodSettlementTxn: Boolean(matchedTxnDoc && matchedTxnDoc.isCodSettlement === true),
              fallbackPhone: cleanPhone || gw.phone || '',
              fallbackName: gw.firstname || '',
              verificationSource: 'payu_customer_auto_verify'
            });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({
              success: true,
              paid: true,
              recovered: !confirmed.alreadyConfirmed,
              orderId: confirmed.orderId || finalOrderId,
              txnid: tid,
              redirectUrl: `/orders.html?orderId=${encodeURIComponent(confirmed.orderId || finalOrderId)}&payment=success`
            }));
            return;
          }
          if (gw.found) {
            lastStatus = gw.status || lastStatus;
            lastErrorMsg = gw.errorMessage || lastErrorMsg;
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          success: true,
          paid: false,
          status: lastStatus,
          errorMessage: lastErrorMsg,
          orderId: resolvedOrderId
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, paid: false, error: err.message }));
      }
    });
    return;
  }

  // Endpoint 2C: Admin PayU Pending Order Reconciliation (/api/admin/reconcile-payu)
  if (reqPath === '/api/admin/reconcile-payu' && req.method === 'POST') {
    try {
      const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
      const authHeader = req.headers['authorization'] || '';
      let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);
      if (!authorizedAdmin && authHeader) {
        const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
        if (decodedUser && decodedUser.uid) {
          if (decodedUser.email === 'nutrolix.in@gmail.com') {
            authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
          } else {
            const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
            if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
              authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
            }
          }
        }
      }
      if (!authorizedAdmin) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: 'Admin authorization required.' }));
        return;
      }
      const summary = await reconcilePendingPayuOrders({ lookbackHours: 72, maxTxnids: 45 });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ success: true, summary }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ success: false, error: err.message || 'PayU reconciliation failed.' }));
    }
    return;
  }

  // Endpoint 3: Direct Hosted PayU COD Payment Page (/pay-cod/<ORDER_ID>)
  if (req.method === 'GET' && (reqPath === '/pay-cod' || reqPath.startsWith('/pay-cod/'))) {
    const htmlHeaders = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Robots-Tag': 'noindex, nofollow'
    };
    const renderCodNoticePage = (title, heading, message, btnText, btnHref, tone = 'emerald') => {
      const bgAccent = tone === 'rose' ? '#BE123C' : '#0F3E2E';
      const pillBg = tone === 'rose' ? '#FFF1F2' : '#ECFDF5';
      const pillColor = tone === 'rose' ? '#BE123C' : '#047857';
      return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${escapeCodHtml(title)} – Nutrolix</title><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#F8FAFC;color:#0F172A;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;box-sizing:border-box}.card{max-width:420px;width:100%;background:#fff;border-radius:24px;border:1px solid #E2E8F0;box-shadow:0 16px 40px -12px rgba(15,23,42,.12);overflow:hidden}.top{background:${bgAccent};color:#fff;padding:22px 24px;text-align:center}.body{padding:24px;text-align:center}.badge{display:inline-block;padding:6px 14px;border-radius:999px;background:${pillBg};color:${pillColor};font-weight:800;font-size:12px;margin-bottom:12px}.btn{display:inline-block;margin-top:18px;padding:13px 24px;border-radius:14px;background:#0F3E2E;color:#fff;text-decoration:none;font-weight:800;font-size:14px}</style></head><body><div class="card"><div class="top"><div style="font-weight:900;font-size:18px;letter-spacing:-.02em">NUTROLIX</div><div style="font-size:11px;opacity:.85;margin-top:2px">Secure COD Online Payment</div></div><div class="body"><span class="badge">${escapeCodHtml(title)}</span><h1 style="margin:0 0 8px;font-size:20px;font-weight:900">${escapeCodHtml(heading)}</h1><p style="margin:0;font-size:13px;line-height:1.5;color:#475569">${escapeCodHtml(message)}</p><a class="btn" href="${escapeCodHtml(btnHref)}">${escapeCodHtml(btnText)}</a></div></div></body></html>`;
    };
    const renderCodMissingOrderPage = (heading, message, tone = 'amber') => {
      const bgAccent = tone === 'rose' ? '#BE123C' : '#0F3E2E';
      const pillBg = tone === 'rose' ? '#FFF1F2' : '#FEF3C7';
      const pillColor = tone === 'rose' ? '#BE123C' : '#92400E';
      return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Pay COD Order – Nutrolix</title><style>*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#F8FAFC;color:#0F172A;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}.card{max-width:420px;width:100%;background:#fff;border-radius:24px;border:1px solid #E2E8F0;box-shadow:0 16px 40px -12px rgba(15,23,42,.12);overflow:hidden}.top{background:${bgAccent};color:#fff;padding:22px 24px;text-align:center}.body{padding:24px;text-align:center}.badge{display:inline-block;padding:6px 14px;border-radius:999px;background:${pillBg};color:${pillColor};font-weight:800;font-size:12px;margin-bottom:12px}.inp{width:100%;padding:13px 14px;border:1.5px solid #CBD5E1;border-radius:14px;font-size:14px;font-weight:700;text-align:center;margin-top:14px;outline:none}.inp:focus{border-color:#059669}.btn{display:block;width:100%;margin-top:12px;padding:13px 20px;border:0;border-radius:14px;background:#0F3E2E;color:#fff;text-decoration:none;font-weight:800;font-size:14px;cursor:pointer}.sub{display:inline-block;margin-top:14px;font-size:12px;font-weight:700;color:#047857;text-decoration:none}</style></head><body><div class="card"><div class="top"><div style="font-weight:900;font-size:18px;letter-spacing:-.02em">NUTROLIX</div><div style="font-size:11px;opacity:.85;margin-top:2px">Secure COD Online Payment</div></div><div class="body"><span class="badge">Enter Order ID</span><h1 style="margin:0 0 8px;font-size:20px;font-weight:900">${escapeCodHtml(heading)}</h1><p style="margin:0;font-size:13px;line-height:1.5;color:#475569">${escapeCodHtml(message)}</p><div id="savedCodWrap" style="display:none;margin-top:14px"><a id="savedCodBtn" class="btn" style="background:#059669" href="/orders.html">Pay Latest COD Order</a></div><form id="codLookupForm"><input id="codOrderInput" class="inp" type="text" placeholder="Enter Order ID (e.g. ORD-399254)" required autocomplete="off"><button type="submit" class="btn">Proceed to Pay Now</button></form><a class="sub" href="/orders.html">View My Orders →</a></div></div><script>(function(){try{var f=document.getElementById('codLookupForm');var inp=document.getElementById('codOrderInput');if(f){f.addEventListener('submit',function(e){e.preventDefault();var v=String(inp.value||'').trim().replace(/^#+/,'').replace(/[^A-Za-z0-9_.-]/g,'');if(v)window.location.href='/pay-cod/'+encodeURIComponent(v);});}var list=JSON.parse(localStorage.getItem('nutrolix_orders')||'[]');if(Array.isArray(list)){var codOrd=list.find(function(o){if(!o)return false;var pm=String(o.paymentMethod||'').toLowerCase();var ps=String(o.paymentStatus||'').toLowerCase();var st=String(o.status||'').toLowerCase();return /cod|cash/.test(pm)&&!/paid|success|completed/.test(ps)&&!st.includes('cancel')&&!(o.codPaidOnline||o.codPaidCash);});var oid=codOrd&&(codOrd.orderId||codOrd.id);if(oid){var w=document.getElementById('savedCodWrap');var b=document.getElementById('savedCodBtn');if(w&&b){var amt=Number(codOrd.grandTotal||codOrd.total||0);b.href='/pay-cod/'+encodeURIComponent(oid);b.textContent='Pay #' + oid + (amt>0?' (₹'+Math.round(amt)+')':'') + ' Now';w.style.display='block';}}}}catch(_){}})();</script></body></html>`;
    };
    try {
      const queryObj = (parsedUrl && parsedUrl.query) || {};
      const rawTail = reqPath.startsWith('/pay-cod/')
        ? reqPath.slice('/pay-cod/'.length).split('/')[0]
        : String(queryObj.orderId || queryObj.id || queryObj.slug || '').trim();
      const cleanedInput = trackingSlugUtil.extractCleanTrackingQuery(rawTail);
      const isPlaceholder = !cleanedInput || /^[*?._-]+$/.test(cleanedInput) || /^\{+.*?\}+$/.test(cleanedInput) || /^(null|undefined|pay_slug|order_id)$/i.test(cleanedInput);

      let safeOrderId = '';
      if (!isPlaceholder) {
        if (/^ntx1-/i.test(cleanedInput)) {
          const slugCheck = trackingSlugUtil.verifySignedTrackingSlug(cleanedInput);
          if (slugCheck.valid && slugCheck.orderId) {
            safeOrderId = slugCheck.orderId;
          } else {
            const slugDoc = await nutrolixCore.firestoreGetFirstAvailable(`trackingSlugs/${cleanedInput}`).catch(() => null);
            if (slugDoc && slugDoc.orderId) safeOrderId = String(slugDoc.orderId).trim();
          }
        } else if (/^[A-Za-z0-9_.-]{3,64}$/.test(cleanedInput)) {
          safeOrderId = cleanedInput;
        }
      }

      const fromOrders = String(queryObj.from || '').trim().toLowerCase() === 'orders';
      const backHref = safeOrderId
        ? (fromOrders ? `/orders.html?orderId=${encodeURIComponent(safeOrderId)}` : `/track/${encodeURIComponent(safeOrderId)}`)
        : '/orders.html';

      if (!safeOrderId) {
        res.writeHead(isPlaceholder ? 200 : 400, htmlHeaders);
        res.end(renderCodMissingOrderPage('Complete Your COD Payment', 'Enter your Nutrolix Order ID below (example: ORD-399254) to pay securely via UPI, GPay, PhonePe, or Card.'));
        return;
      }

      const candidateIds = Array.from(new Set([
        safeOrderId,
        safeOrderId.toUpperCase(),
        safeOrderId.toLowerCase()
      ].filter(Boolean)));
      const matchesCodOrder = (o) => {
        if (!o || typeof o !== 'object') return false;
        const oid = String(o.orderId || o.id || '').trim().toLowerCase();
        const ordNum = String(o.orderNumber || '').trim().toLowerCase();
        const docId = String(o._docId || '').trim().toLowerCase();
        const slug = String(o.trackingSlug || '').trim().toLowerCase();
        const targetLow = safeOrderId.toLowerCase();
        const rawLow = cleanedInput.toLowerCase();
        return oid === targetLow || ordNum === targetLow || docId === targetLow || (slug && (slug === rawLow || slug === targetLow));
      };

      // Always prefer authoritative Firestore order record across BOTH DBs so status/payment updates are never stale on Vercel
      const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
      let order = null;
      for (const cid of candidateIds) {
        if (order) break;
        try {
          const hit = await nutrolixCore.firestoreGetFirstAvailable(`orders/${cid}`);
          if (hit && (hit.orderId || hit.id || hit.orderNumber || hit.grandTotal !== undefined || hit.total !== undefined)) {
            order = hit;
          }
        } catch (_) {}
      }
      if (!order && Array.isArray(ORDERS_MEM_CACHE.val)) {
        order = ORDERS_MEM_CACHE.val.find(matchesCodOrder) || null;
      }
      if (!order) {
        try {
          const feedRes = await nutrolixCore.firestoreGetFirstAvailableDetailed('catalogStore/latest_orders_feed');
          if (feedRes && feedRes.found && feedRes.doc && feedRes.doc.dataJson) {
            const parsedFeed = JSON.parse(feedRes.doc.dataJson);
            if (Array.isArray(parsedFeed)) {
              order = parsedFeed.find(matchesCodOrder) || null;
            }
          }
        } catch (_) {}
      }
      if (!order) {
        try {
          const feedDoc = await readCatalogDocOrFallback('latest_orders_feed', ordersFile, []);
          const feedArr = Array.isArray(feedDoc) ? feedDoc : (feedDoc && Array.isArray(feedDoc.orders) ? feedDoc.orders : []);
          order = feedArr.find(matchesCodOrder) || null;
        } catch (_) {}
      }
      if (!order) {
        for (const fieldName of ['orderId', 'id', 'orderNumber', 'trackingSlug']) {
          if (order) break;
          const vals = fieldName === 'trackingSlug' ? [cleanedInput] : candidateIds;
          for (const v of vals) {
            if (order) break;
            const sq = {
              from: [{ collectionId: 'orders' }],
              where: { fieldFilter: { field: { fieldPath: fieldName }, op: 'EQUAL', value: { stringValue: String(v) } } },
              limit: 1
            };
            for (const dbId of nutrolixCore.BOTH_DB_IDS) {
              const hits = await nutrolixCore.firestoreRunQuery(sq, '', dbId).catch(() => []);
              if (Array.isArray(hits) && hits[0]) {
                order = hits[0];
                break;
              }
            }
          }
        }
      }
      if (!order && !nutrolixCore.isFirestoreQuotaExhausted()) {
        for (const dbId of nutrolixCore.BOTH_DB_IDS) {
          if (order) break;
          let pageToken = '';
          let scanned = 0;
          do {
            const page = await nutrolixCore.firestoreListCollectionPaginated('orders', dbId, 200, pageToken).catch(() => ({ docs: [], nextPageToken: '' }));
            const docs = Array.isArray(page.docs) ? page.docs : [];
            scanned += docs.length;
            const hit = docs.find(matchesCodOrder);
            if (hit) { order = hit; break; }
            pageToken = page.nextPageToken || '';
          } while (pageToken && scanned < 600);
        }
      }
      if (!order) {
        let orders = safeReadJson(ordersFile, []);
        if (!Array.isArray(orders)) orders = [];
        order = orders.find(matchesCodOrder) || null;
      }
      if (!order) {
        res.writeHead(404, htmlHeaders);
        res.end(renderCodNoticePage('Not Found', 'Order Not Found', `We could not find order #${safeOrderId}. Please check your order link or contact Nutrolix Support.`, 'Go to My Orders', '/orders.html', 'rose'));
        return;
      }
      safeOrderId = String(order.orderId || order.id || safeOrderId).trim();

      const statusLow = String(order.status || '').toLowerCase();
      if (statusLow.includes('cancel') || statusLow.includes('reject')) {
        res.writeHead(400, htmlHeaders);
        res.end(renderCodNoticePage('Order Cancelled', `Order #${safeOrderId} Cancelled`, 'This order was cancelled, so no payment is needed.', 'View Order Status', backHref, 'rose'));
        return;
      }

      if (isOrderPaidStatus(order) || !isOrderCodMethod(order)) {
        const paidAmt = Math.round(fast2smsWhatsapp.parseOrderAmountNumber(order)).toLocaleString('en-IN');
        res.writeHead(200, htmlHeaders);
        res.end(renderCodNoticePage('Payment Completed ✓', 'Already Paid!', `Payment of ₹${paidAmt} for Order #${safeOrderId} is already confirmed. Thank you for choosing Nutrolix!`, 'View Order', backHref, 'emerald'));
        return;
      }

      // If Admin attached a custom HTTPS payment link, redirect customer directly to that validated URL
      if (order.codPaymentMode === 'custom_link' && order.codCustomPaymentLink) {
        const safeCustomUrl = sanitizeCodPaymentUrl(order.codCustomPaymentLink);
        if (safeCustomUrl) {
          res.writeHead(302, {
            'Location': safeCustomUrl,
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'X-Robots-Tag': 'noindex, nofollow'
          });
          res.end();
          return;
        }
      }

      // Authoritative Server-Side COD Payable Amount & PayU Signed Checkout Form
      const numericAmount = fast2smsWhatsapp.parseOrderAmountNumber(order);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        res.writeHead(400, htmlHeaders);
        res.end(renderCodNoticePage('Amount Error', 'Unable to Prepare Payment', 'Order payable amount could not be verified. Please contact Nutrolix Support on WhatsApp.', 'View Order', backHref, 'rose'));
        return;
      }

      const amount = numericAmount.toFixed(2);
      const cleanOrderToken = String(safeOrderId).replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'ORDER';
      const txnid = ('NTXCOD_' + cleanOrderToken + '_' + crypto.randomBytes(4).toString('hex').toUpperCase()).slice(0, 25);

      const sanitizePayuField = (val, fallback, maxLen) => {
        const cleaned = String(val || '')
          .replace(/[|\r\n]+/g, ' ')
          .replace(/[^A-Za-z0-9 .,()-]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, maxLen);
        return cleaned || fallback;
      };
      const itemsList = Array.isArray(order.items) ? order.items : [];
      const rawProductInfo = itemsList.length
        ? itemsList.map(i => i.title || i.name || 'Nutrolix Item').join(', ')
        : `Nutrolix COD Order ${safeOrderId}`;
      const productinfo = sanitizePayuField(`COD ${safeOrderId} ${rawProductInfo}`, `Nutrolix COD ${safeOrderId}`, 80);

      const resolvedName = nutrolixCore.pickBestCustomerName(
        order.deliveryAddress && order.deliveryAddress.name,
        order.customer && order.customer.name,
        order.customerName
      );
      const firstname = sanitizePayuField((resolvedName.split(/\s+/)[0] || 'Customer'), 'Customer', 32).replace(/[^A-Za-z0-9]/g, '') || 'Customer';
      const rawEmail = customerSync.extractOrderEmail(order);
      const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : 'customer@nutrolix.in';
      const rawPhoneDigits = String(customerSync.extractOrderPhone(order) || '').replace(/\D/g, '').slice(-10);
      const phone = /^[6-9]\d{9}$/.test(rawPhoneDigits) ? rawPhoneDigits : '9076254354';

      const hashString = `${PAYU_KEY}|${txnid}|${amount}|${productinfo}|${firstname}|${email}|||||||||||${PAYU_SALT}`;
      const hash = crypto.createHash('sha512').update(hashString).digest('hex');

      const rawHost = String(req.headers['x-forwarded-host'] || req.headers['host'] || '').split(',')[0].trim().toLowerCase();
      const isAllowedHost = /^(?:(?:www\.)?nutrolix\.in|[a-z0-9-]+\.run\.app|[a-z0-9-]+\.vercel\.app|(?:localhost|127\.0\.0\.1)(?::\d{2,5})?)$/.test(rawHost);
      const isLocalHost = /^(?:localhost|127\.0\.0\.1)(?::\d{2,5})?$/.test(rawHost);
      const baseUrl = isAllowedHost
        ? `${isLocalHost ? 'http' : 'https'}://${rawHost}`
        : nutrolixSeo.SITE_ORIGIN;
      const surl = `${baseUrl}/api/payu/response`;
      const furl = `${baseUrl}/api/payu/response`;

      const txnRecord = {
        txnid,
        orderId: safeOrderId,
        uid: String(order.uid || nutrolixCore.canonicalCustomerUid(phone) || ''),
        customerPhone: phone,
        customerEmail: normalizeEmail(email),
        amount,
        isCodSettlement: true,
        returnTo: fromOrders ? 'orders' : 'track',
        paymentStatus: 'PAYMENT_PENDING',
        createdAt: new Date().toISOString()
      };
      const saveTxnRes = await nutrolixCore.firestorePatchBothDbs(`payuTransactions/${txnid}`, txnRecord).catch(() => null);
      if (!saveTxnRes || !saveTxnRes.anySuccess) {
        await new Promise(resolve => setTimeout(resolve, 250));
        await nutrolixCore.firestorePatchBothDbs(`payuTransactions/${txnid}`, txnRecord).catch(() => null);
      }

      const failedFlag = String(queryObj.payment || '').trim().toLowerCase() === 'failed';
      const failedReason = String(queryObj.reason || '').trim().slice(0, 160);
      const displayAmt = Math.round(numericAmount).toLocaleString('en-IN');
      const itemsPreview = itemsList.slice(0, 3).map(it => `${it.title || it.name || 'Item'} × ${Number(it.quantity || 1)}`).join(', ');

      const checkoutHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pay ₹${escapeCodHtml(displayAmt)} – Nutrolix Order #${escapeCodHtml(safeOrderId)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F1F5F9; color: #0F172A; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 18px; }
    .card { width: 100%; max-width: 430px; background: #FFFFFF; border-radius: 26px; border: 1px solid #E2E8F0; box-shadow: 0 20px 50px -15px rgba(15, 23, 42, 0.16); overflow: hidden; }
    .hero { background: linear-gradient(135deg, #0F3E2E 0%, #064E3B 65%, #065F46 100%); color: #FFFFFF; padding: 24px 22px 20px; text-align: center; }
    .hero-brand { font-size: 13px; font-weight: 800; letter-spacing: 0.14em; text-transform: uppercase; color: #A7F3D0; }
    .hero-amt { font-size: 38px; font-weight: 900; letter-spacing: -0.03em; margin: 8px 0 4px; }
    .hero-sub { font-size: 12px; color: #D1FAE5; font-weight: 600; }
    .body { padding: 22px; }
    .alert { background: #FFF1F2; border: 1px solid #FECDD3; color: #9F1239; border-radius: 14px; padding: 11px 13px; font-size: 12px; font-weight: 700; margin-bottom: 14px; }
    .box { background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 16px; padding: 13px 15px; margin-bottom: 18px; font-size: 13px; }
    .row { display: flex; justify-content: space-between; gap: 10px; padding: 5px 0; border-bottom: 1px dashed #E2E8F0; }
    .row:last-child { border-bottom: 0; }
    .lbl { color: #64748B; font-weight: 600; }
    .val { color: #0F172A; font-weight: 800; text-align: right; }
    .btn { width: 100%; border: 0; cursor: pointer; padding: 15px 18px; border-radius: 16px; background: linear-gradient(135deg, #059669 0%, #047857 100%); color: #FFFFFF; font-size: 15px; font-weight: 900; box-shadow: 0 10px 24px -6px rgba(5, 150, 105, 0.45); display: flex; align-items: center; justify-content: center; gap: 8px; }
    .btn:active { transform: scale(0.985); }
    .btn:disabled { opacity: 0.72; cursor: wait; }
    .sub-link { display: block; text-align: center; margin-top: 14px; font-size: 12px; font-weight: 700; color: #0F3E2E; text-decoration: none; }
    .trust { text-align: center; margin-top: 14px; font-size: 11px; color: #64748B; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <div class="hero">
      <div class="hero-brand">Nutrolix Wellness • COD Payment</div>
      <div class="hero-amt">₹${escapeCodHtml(displayAmt)}</div>
      <div class="hero-sub">Order #${escapeCodHtml(safeOrderId)} • Secure PayU India Checkout</div>
    </div>
    <div class="body">
      ${failedFlag ? `<div class="alert">Payment could not be completed${failedReason ? ': ' + escapeCodHtml(failedReason) : ''}. Tap the button below to try again.</div>` : ''}
      <div class="box">
        <div class="row"><span class="lbl">Customer</span><span class="val">${escapeCodHtml(firstname)}</span></div>
        <div class="row"><span class="lbl">Order ID</span><span class="val">#${escapeCodHtml(safeOrderId)}</span></div>
        ${itemsPreview ? `<div class="row"><span class="lbl">Items</span><span class="val" style="font-size:12px;font-weight:700">${escapeCodHtml(itemsPreview)}</span></div>` : ''}
        <div class="row"><span class="lbl">Payable COD Total</span><span class="val" style="color:#047857">₹${escapeCodHtml(displayAmt)}</span></div>
      </div>

      <form id="payuCodForm" method="POST" action="${escapeCodHtml(PAYU_PAYMENT_URL)}">
        <input type="hidden" name="key" value="${escapeCodHtml(PAYU_KEY)}">
        <input type="hidden" name="txnid" value="${escapeCodHtml(txnid)}">
        <input type="hidden" name="amount" value="${escapeCodHtml(amount)}">
        <input type="hidden" name="productinfo" value="${escapeCodHtml(productinfo)}">
        <input type="hidden" name="firstname" value="${escapeCodHtml(firstname)}">
        <input type="hidden" name="email" value="${escapeCodHtml(email)}">
        <input type="hidden" name="phone" value="${escapeCodHtml(phone)}">
        <input type="hidden" name="surl" value="${escapeCodHtml(surl)}">
        <input type="hidden" name="furl" value="${escapeCodHtml(furl)}">
        <input type="hidden" name="hash" value="${escapeCodHtml(hash)}">
        <button type="submit" id="btnPayCodNow" class="btn">
          <span id="btnPayCodLabel">Pay ₹${escapeCodHtml(displayAmt)} Now (UPI / GPay / Card)</span>
        </button>
      </form>

      <a class="sub-link" href="${escapeCodHtml(backHref)}">← Back to Order Details</a>
      <div class="trust">🔒 100% Secure Payment powered by PayU India</div>
    </div>
  </div>
  <script>
    (function () {
      var form = document.getElementById('payuCodForm');
      var btn = document.getElementById('btnPayCodNow');
      var lbl = document.getElementById('btnPayCodLabel');
      var submitted = false;
      var timerId = null;
      function launchPayU() {
        if (submitted || !form) return;
        submitted = true;
        if (timerId) { clearTimeout(timerId); timerId = null; }
        if (btn) btn.disabled = true;
        if (lbl) lbl.textContent = 'Opening Secure PayU Checkout...';
        form.submit();
      }
      if (form) {
        form.addEventListener('submit', function (e) {
          if (submitted) { e.preventDefault(); return; }
          submitted = true;
          if (timerId) { clearTimeout(timerId); timerId = null; }
          if (btn) btn.disabled = true;
          if (lbl) lbl.textContent = 'Opening Secure PayU Checkout...';
        });
      }
      ${failedFlag ? '' : 'timerId = setTimeout(launchPayU, 900);'}
    })();
  </script>
</body>
</html>`;

      res.writeHead(200, htmlHeaders);
      res.end(checkoutHtml);
    } catch (err) {
      console.error('[/pay-cod] Checkout preparation error:', err && err.message ? err.message : err);
      res.writeHead(500, htmlHeaders);
      res.end(renderCodNoticePage('Payment Error', 'Unable to Launch Checkout', 'Something went wrong while preparing PayU checkout. Please tap Retry below.', 'Retry Payment', req.url || '/orders.html', 'rose'));
    }
    return;
  }

  // -------------------------------------------------------------
  // PHASE 2 API: POST /api/upload-image (Persistent Image Upload)
  // -------------------------------------------------------------
  // PHASE 2 API: POST /api/upload-image (Persistent Image Upload)
  // -------------------------------------------------------------
  // CLOUDINARY SIGNED / SERVER UPLOAD API (DIRECT TO CLOUDINARY DASHBOARD)
  // -------------------------------------------------------------
  if (req.method === 'POST' && reqPath === '/api/cloudinary-upload') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 25 * 1024 * 1024) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Image too large (max 25MB)' }));
        req.destroy();
      }
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const fileData = payload.image || payload.file || payload.imageData || '';
        const settingsFile = path.join(PUBLIC_DIR, 'data', 'store_settings.json');
        const storeSettings = await readCatalogDocOrFallback('store_settings', settingsFile, {});

        const cloudName = payload.cloudName || storeSettings.cloudinaryCloudName || process.env.CLOUDINARY_CLOUD_NAME || 'muy6zdcd';
        const apiKey = payload.apiKey || storeSettings.cloudinaryApiKey || process.env.CLOUDINARY_API_KEY || '';
        const apiSecret = payload.apiSecret || storeSettings.cloudinaryApiSecret || process.env.CLOUDINARY_API_SECRET || '';
        const uploadPreset = payload.uploadPreset || storeSettings.cloudinaryPreset || 'ml_default';

        if (!fileData) {
          res.writeHead(400, NO_STORE_JSON_HEADERS);
          return res.end(JSON.stringify({ success: false, error: 'No image provided' }));
        }

        const timestamp = Math.round(Date.now() / 1000);
        const rawSlug = String(payload.filename || '')
          .replace(/\.[^.]+$/, '')
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 32);
        const uniqueSuffix = Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
        const uniquePublicId = rawSlug ? `${rawSlug}_${crypto.randomBytes(2).toString('hex')}` : `nutrolix_${uniqueSuffix}`;

        let postBuffer;
        let contentType = 'application/json';

        if (apiKey && apiSecret) {
          // Signed upload with explicit unique public_id (sorted alphabetically per Cloudinary spec)
          const stringToSign = `folder=nutrolix_catalog&public_id=${uniquePublicId}&timestamp=${timestamp}${apiSecret}`;
          const signature = crypto.createHash('sha1').update(stringToSign).digest('hex');
          postBuffer = Buffer.from(JSON.stringify({
            file: fileData,
            api_key: apiKey,
            timestamp: timestamp,
            signature: signature,
            folder: 'nutrolix_catalog',
            public_id: uniquePublicId
          }), 'utf8');
        } else {
          // Unsigned upload: use multipart/form-data with a unique filename so Cloudinary never saves as "blob"
          const b64Match = String(fileData).match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s);
          if (b64Match) {
            const imgMime = b64Match[1].toLowerCase();
            const imgExt = imgMime.includes('png') ? 'png'
              : (imgMime.includes('jpeg') || imgMime.includes('jpg')) ? 'jpg'
              : imgMime.includes('gif') ? 'gif'
              : 'webp';
            const imgBytes = Buffer.from(b64Match[2].replace(/\s+/g, ''), 'base64');
            const boundary = '----NutrolixBoundary' + crypto.randomBytes(8).toString('hex');
            contentType = `multipart/form-data; boundary=${boundary}`;
            const partHeader = Buffer.from(
              `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="upload_preset"\r\n\r\n${uploadPreset}\r\n` +
              `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="folder"\r\n\r\nnutrolix_catalog\r\n` +
              `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="file"; filename="${uniquePublicId}.${imgExt}"\r\n` +
              `Content-Type: ${imgMime}\r\n\r\n`,
              'utf8'
            );
            const partFooter = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
            postBuffer = Buffer.concat([partHeader, imgBytes, partFooter]);
          } else {
            postBuffer = Buffer.from(JSON.stringify({
              file: fileData,
              upload_preset: uploadPreset,
              folder: 'nutrolix_catalog'
            }), 'utf8');
          }
        }

        const options = {
          hostname: 'api.cloudinary.com',
          path: `/v1_1/${cloudName}/image/upload`,
          method: 'POST',
          headers: {
            'Content-Type': contentType,
            'Content-Length': postBuffer.length
          }
        };

        const cReq = https.request(options, (cRes) => {
          let cData = '';
          cRes.on('data', d => cData += d);
          cRes.on('end', () => {
            try {
              const parsed = JSON.parse(cData);
              const cleanPath = String(parsed.secure_url || '').split('?')[0];
              if (parsed.secure_url && !/\/blob(\.[a-z0-9]+)?$/i.test(cleanPath)) {
                res.writeHead(200, NO_STORE_JSON_HEADERS);
                res.end(JSON.stringify({ success: true, url: parsed.secure_url, public_id: parsed.public_id }));
              } else {
                res.writeHead(200, NO_STORE_JSON_HEADERS);
                res.end(JSON.stringify({ success: false, error: parsed.error?.message || 'Cloudinary upload failed', raw: parsed }));
              }
            } catch (err) {
              res.writeHead(400, NO_STORE_JSON_HEADERS);
              res.end(JSON.stringify({ success: false, error: err.message, raw: cData }));
            }
          });
        });

        cReq.on('error', (e) => {
          res.writeHead(500, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: false, error: e.message }));
        });

        cReq.write(postBuffer);
        cReq.end();
      } catch (err) {
        res.writeHead(500, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // DURABLE CROSS-DEVICE IMAGE UPLOAD & SERVING API (/api/upload-image + /api/media/:id)
  // -------------------------------------------------------------
  if (req.method === 'POST' && reqPath === '/api/upload-image') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 25 * 1024 * 1024) {
        res.writeHead(413, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: 'Image too large (max 25MB)' }));
        req.destroy();
      }
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        let rawData = String(payload.image || payload.data || payload.imageData || '').trim();
        if (!rawData) {
          res.writeHead(400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: false, error: 'No image payload provided' }));
          return;
        }
        let mime = 'image/jpeg';
        let ext = '.jpg';
        const dataUrlMatch = rawData.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s);
        if (dataUrlMatch) {
          mime = dataUrlMatch[1].toLowerCase();
          rawData = dataUrlMatch[2].replace(/\s+/g, '');
          if (mime.includes('png')) ext = '.png';
          else if (mime.includes('webp')) ext = '.webp';
          else if (mime.includes('gif')) ext = '.gif';
          else if (mime.includes('svg')) ext = '.svg';
        } else {
          rawData = rawData.replace(/\s+/g, '');
        }

        const buffer = Buffer.from(rawData, 'base64');
        if (!buffer.length) {
          res.writeHead(400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: false, error: 'Invalid base64 image data' }));
          return;
        }

        const mediaId = 'img_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
        const filename = mediaId + ext;
        const mediaDoc = {
          id: mediaId,
          mime,
          base64: rawData,
          filename,
          updatedAt: new Date().toISOString(),
          updatedAtMillis: Date.now()
        };

        mediaMemoryCache.set(mediaId, mediaDoc);

        try {
          const uploadDir = path.join(PUBLIC_DIR, 'uploads');
          if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
          fs.writeFileSync(path.join(uploadDir, filename), buffer);
        } catch (_) {
          try { fs.writeFileSync(path.join('/tmp', filename), buffer); } catch (_) {}
        }

        let firestorePersisted = false;
        try {
          const fsRes = await nutrolixCore.firestorePatchBothDbs(`mediaStore/${mediaId}`, mediaDoc);
          firestorePersisted = Boolean(fsRes && fsRes.anySuccess);
        } catch (_) {}

        const durableUrl = `/api/media/${mediaId}`;
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({
          success: true,
          id: mediaId,
          url: durableUrl,
          imageUrl: durableUrl,
          filename,
          firestorePersisted
        }));
      } catch (err) {
        res.writeHead(400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: err.message || 'Image upload failed' }));
      }
    });
    return;
  }

  if (req.method === 'GET' && reqPath.startsWith('/api/media/')) {
    const rawId = reqPath.slice('/api/media/'.length).split('?')[0].split('/')[0];
    const mediaId = rawId.replace(/\.[a-z0-9]+$/i, '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!mediaId) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end('Not found');
      return;
    }

    let doc = mediaMemoryCache.get(mediaId) || null;
    if (!doc || !doc.base64) {
      try {
        const fsDoc = await nutrolixCore.firestoreGetFirstAvailable(`mediaStore/${mediaId}`);
        if (fsDoc && fsDoc.base64) {
          doc = fsDoc;
          mediaMemoryCache.set(mediaId, doc);
        }
      } catch (_) {}
    }

    if (doc && doc.base64) {
      const buf = Buffer.from(String(doc.base64), 'base64');
      res.writeHead(200, {
        'Content-Type': doc.mime || 'image/jpeg',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': buf.length
      });
      res.end(buf);
      return;
    }

    // Optional disk fallback check
    for (const ext of ['.jpg', '.webp', '.png', '.gif', '']) {
      for (const baseDir of [path.join(PUBLIC_DIR, 'uploads'), '/tmp']) {
        const candidate = path.join(baseDir, mediaId + ext);
        if (fs.existsSync(candidate)) {
          const buf = fs.readFileSync(candidate);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'image/jpeg',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Access-Control-Allow-Origin': '*',
            'Content-Length': buf.length
          });
          res.end(buf);
          return;
        }
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    res.end('Media not found');
    return;
  }

  // -------------------------------------------------------------
  // PHASE 2 API: HEALTHY FOOD MENU (Single Image Management)
  // -------------------------------------------------------------
  if (reqPath === '/api/food-menu' || reqPath === '/api/food-menu/') {
    const foodFile = path.join(PUBLIC_DIR, 'data', 'healthy_food_menu.json');
    if (req.method === 'GET') {
      try {
        const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
        const [mealsMeta, liveReviews] = await Promise.all([
          readCatalogDocWithMeta('healthy_food_menu', foodFile, [], { forceFresh }),
          loadAllMergedReviews(false).catch(() => [])
        ]);
        const meals = mealsMeta.data;
        const normalized = Array.isArray(meals) ? meals.map(m => normalizeFoodMenuRecord(m, liveReviews)) : [];
        const isAuthoritative = mealsMeta.source !== 'static_fallback' && normalized.length > 0;
        const headers = isAuthoritative
          ? { ...getStorefrontCacheHeaders(parsedUrl), 'X-Nutrolix-Catalog-Source': mealsMeta.source }
          : { ...NO_STORE_JSON_HEADERS, 'X-Nutrolix-Catalog-Source': 'fallback' };
        res.writeHead(200, headers);
        res.end(JSON.stringify(normalized));
      } catch (e) {
        res.writeHead(503, { ...NO_STORE_JSON_HEADERS, 'X-Nutrolix-Catalog-Source': 'error' });
        res.end(JSON.stringify({ error: 'Food menu temporarily unavailable' }));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const meal = JSON.parse(body || '{}');
          const [mealsRaw, liveReviews] = await Promise.all([
            readCatalogDocStrictForWrite('healthy_food_menu', foodFile, []),
            loadAllMergedReviews().catch(() => [])
          ]);
          let meals = Array.isArray(mealsRaw) ? mealsRaw : [];
          if (Array.isArray(meal)) {
            meals = meal.map(m => normalizeFoodMenuRecord(m, liveReviews));
          } else {
            const idx = meals.findIndex(m => m.id === meal.id);
            if (idx >= 0) {
              const existingMeal = meals[idx] || {};
              const merged = {
                ...existingMeal,
                ...meal,
                reviews: Array.isArray(meal.reviews) ? meal.reviews : existingMeal.reviews
              };
              const cleanMeal = normalizeFoodMenuRecord(merged, liveReviews);
              meals[idx] = cleanMeal;
            } else {
              const cleanMeal = normalizeFoodMenuRecord(meal, liveReviews);
              if (!cleanMeal.id) cleanMeal.id = 'food_' + Date.now();
              meals.unshift(cleanMeal);
            }
          }
          await writeCatalogDocAndLocal('healthy_food_menu', foodFile, meals);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, meals: meals.map(m => normalizeFoodMenuRecord(m, liveReviews)) }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ error: err.message, code: err.code || 'MENU_SAVE_ERROR' }));
        }
      });
      return;
    } else if (req.method === 'DELETE') {
      try {
        const id = parsedUrl.query.id;
        let meals = await readCatalogDocStrictForWrite('healthy_food_menu', foodFile, []);
        if (id) meals = meals.filter(m => m.id !== id);
        await writeCatalogDocAndLocal('healthy_food_menu', foodFile, meals);
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true, meals }));
      } catch (err) {
        res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ error: err.message, code: err.code || 'MENU_DELETE_ERROR' }));
      }
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/food-menu/delete') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { id } = JSON.parse(body || '{}');
        const foodFile = path.join(PUBLIC_DIR, 'data', 'healthy_food_menu.json');
        let meals = await readCatalogDocStrictForWrite('healthy_food_menu', foodFile, []);
        meals = meals.filter(m => m.id !== id);
        await writeCatalogDocAndLocal('healthy_food_menu', foodFile, meals);
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true, meals }));
      } catch (err) {
        res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ error: err.message, code: err.code || 'MENU_DELETE_ERROR' }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // HEALTHY FOOD CATEGORIES API
  // -------------------------------------------------------------
  if (reqPath === '/api/food-categories' || reqPath === '/api/food-categories/') {
    const catFile = path.join(PUBLIC_DIR, 'data', 'healthy_food_categories.json');
    const defaults = [
      { "id": "cat_high_protein", "name": "High Protein Meals", "icon": "💪", "description": "Formulated with 35g+ bioavailable protein" },
      { "id": "cat_diet_calorie", "name": "Diet & Calorie Conscious", "icon": "🥗", "description": "Under 400 kcal nutrition-dense clean meals" },
      { "id": "cat_detox_juices", "name": "Detox Juices & Smoothies", "icon": "🥤", "description": "Cold-pressed, no added sugar, botanical blends" },
      { "id": "cat_salads_bowls", "name": "Salads & Bowls", "icon": "🥑", "description": "Sprouted ancient grains & superfood matrix" },
      { "id": "cat_millet_khichdi", "name": "Millet Innovations & Porridge", "icon": "🌾", "description": "Gut-healing ancient millets & A2 ghee" }
    ];
    if (req.method === 'GET') {
      try {
        const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
        const cats = await readCatalogDocOrFallback('healthy_food_categories', catFile, defaults, { forceFresh });
        res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
        res.end(JSON.stringify(cats));
      } catch (e) {
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify(defaults));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          let cats = await readCatalogDocStrictForWrite('healthy_food_categories', catFile, defaults);

          if (Array.isArray(payload)) {
            cats = payload;
          } else if (payload.action === 'delete') {
            cats = cats.filter(c => c.id !== payload.id && c.name !== payload.name);
          } else {
            const idx = cats.findIndex(c => c.id === payload.id || (payload.name && c.name === payload.name));
            if (idx >= 0) {
              cats[idx] = { ...cats[idx], ...payload };
            } else {
              if (!payload.id) payload.id = 'cat_' + Date.now();
              cats.push(payload);
            }
          }
          await writeCatalogDocAndLocal('healthy_food_categories', catFile, cats);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ success: true, categories: cats }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/food-categories/delete') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { id, name } = JSON.parse(body || '{}');
        const catFile = path.join(PUBLIC_DIR, 'data', 'healthy_food_categories.json');
        let cats = await readCatalogDocStrictForWrite('healthy_food_categories', catFile, []);
        cats = cats.filter(c => c.id !== id && (!name || c.name !== name));
        await writeCatalogDocAndLocal('healthy_food_categories', catFile, cats);
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: true, categories: cats }));
      } catch (err) {
        res.writeHead(400, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // SYSTEM HEALTH & STANDARD PRODUCTION DB MIGRATION ENDPOINTS
  // -------------------------------------------------------------
  if (req.method === 'GET' && reqPath === '/api/health') {
    const dbHealth = nutrolixCore.getFirestoreHealthStatus();
    res.writeHead(200, NO_STORE_JSON_HEADERS);
    res.end(JSON.stringify({
      ok: !dbHealth.quotaExceeded,
      status: dbHealth.quotaExceeded ? 'firestore_quota_exceeded' : 'healthy',
      firestore: dbHealth,
      cache: {
        catalogKeysCached: CATALOG_MEM_CACHE.size,
        lkgKeysCached: CATALOG_LKG_CACHE.size,
        ordersCached: Array.isArray(ORDERS_MEM_CACHE.val) ? ORDERS_MEM_CACHE.val.length : 0,
        liveFeedCached: Array.isArray(LIVE_ORDERS_FEED_CACHE.val) ? LIVE_ORDERS_FEED_CACHE.val.length : 0,
        usersCached: Array.isArray(USERS_MEM_CACHE.val) ? USERS_MEM_CACHE.val.length : 0
      },
      timestamp: new Date().toISOString()
    }));
    return;
  }

  // Admin-authenticated one-click migration from free-tier named DB -> Standard Production (default) DB on Blaze
  if (req.method === 'POST' && reqPath === '/api/admin/migrate-to-default-db') {
    try {
      const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
      const authHeader = req.headers['authorization'] || '';
      const authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);
      if (!authorizedAdmin) {
        res.writeHead(401, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify({ success: false, error: 'Admin authentication required.' }));
        return;
      }
      nutrolixCore.clearMissingDbCache();
      const sourceDb = nutrolixCore.NAMED_DB_ID;
      const targetDb = nutrolixCore.DEFAULT_DB_ID;
      const collections = ['catalogStore', 'orders', 'users', 'productReviews', 'adminTokens', 'notificationTokens', 'fcmTokens'];
      const summary = {};
      for (const col of collections) {
        const { docs } = await nutrolixCore.firestoreListAllDocuments(col, sourceDb, 1500);
        let copied = 0;
        for (const doc of docs) {
          const docId = doc._docId || doc.id || doc.orderId || doc.key;
          if (!docId) continue;
          const clean = { ...doc };
          delete clean._docId;
          delete clean._docName;
          const ok = await nutrolixCore.firestorePatchDocument(`${col}/${docId}`, clean, targetDb);
          if (ok) copied++;
        }
        summary[col] = { found: docs.length, copied };
      }
      res.writeHead(200, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify({ success: true, sourceDb, targetDb, summary }));
    } catch (err) {
      res.writeHead(500, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // -------------------------------------------------------------
  // PHASE 2 API: ADMIN AUTHENTICATION & SECURE ONE-TIME CUSTOMER DATA PURGE
  // -------------------------------------------------------------
  if (req.method === 'POST' && reqPath === '/api/admin/login') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try {
        const { email, password, pin } = JSON.parse(body || '{}');
        const portalPin = String(process.env.ADMIN_PORTAL_PIN || '9090').trim();
        const submittedPin = String(pin || password || '').trim();
        const cleanEmail = (email || '').toLowerCase().trim() || 'nutrolix.in@gmail.com';
        const isAuth = submittedPin === portalPin;
        if (isAuth) {
          const token = nutrolixCore.signAdminSessionToken(cleanEmail);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: true,
            token,
            user: { email: cleanEmail, role: 'ADMIN', name: 'Nutrolix Administrator' }
          }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: 'Invalid 4-digit Admin PIN.' }));
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/admin/customer-data/purge') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
        const authHeader = req.headers['authorization'] || '';
        let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);

        if (!authorizedAdmin && authHeader) {
          const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
          if (decodedUser && decodedUser.uid) {
            if (decodedUser.email === 'nutrolix.in@gmail.com') {
              authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
            } else {
              const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
              if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
                authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
              }
            }
          }
        }

        if (!authorizedAdmin) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({
            success: false,
            error: 'Admin authorization required. Authenticate via /api/admin/login or Firebase Admin account.'
          }));
          return;
        }

        let payload = {};
        try {
          payload = JSON.parse(body || '{}');
        } catch (_) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Invalid JSON payload.' }));
          return;
        }

        const dryRun = payload.dryRun !== false;
        const confirmPhrase = String(payload.confirmPhrase || '').trim();
        const deleteLocalFiles = Boolean(payload.deleteLocalFiles);

        const summary = await nutrolixPurge.purgeCustomerData({
          dryRun,
          confirmPhrase,
          deleteLocalFiles,
          rootDir: __dirname
        });

        if (!dryRun) {
          safeWriteJson(path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json'), []);
          safeWriteJson(path.join(PUBLIC_DIR, 'data', 'users.json'), []);
          safeWriteJson(path.join(PUBLIC_DIR, 'data', 'notification_tokens.json'), []);
          safeWriteJson(path.join(PUBLIC_DIR, 'data', 'notifications_log.json'), []);
          safeWriteJson(path.join(PUBLIC_DIR, 'data', 'customer_discounts.json'), {});
          safeWriteJson(path.join(PUBLIC_DIR, 'data', 'system_reset.json'), {
            resetEpoch: summary.resetEpoch || Date.now(),
            updatedAt: summary.timestamp
          });
        }

        // Write non-PII summary audit record
        const auditId = 'audit_purge_' + Date.now();
        const auditRecord = {
          id: auditId,
          action: 'CUSTOMER_DATA_PURGE',
          mode: summary.mode,
          actor: authorizedAdmin.email || 'admin',
          totals: summary.totals,
          timestamp: summary.timestamp
        };
        try {
          const auditFile = path.join(PUBLIC_DIR, 'data', 'audit_logs.json');
          const logs = safeReadJson(auditFile, []);
          logs.unshift(auditRecord);
          safeWriteJson(auditFile, logs.slice(0, 100));
          await nutrolixCore.firestorePatchBothDbs(`auditLogs/${auditId}`, {
            ...auditRecord,
            totalsJson: JSON.stringify(summary.totals)
          });
        } catch (_) {}

        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ success: true, ...summary }));
      } catch (err) {
        const code = err.statusCode || 500;
        res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, code: err.code || 'PURGE_ERROR', error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'GET' && reqPath === '/api/system/reset-state') {
    const forceFresh = String((parsedUrl.query && parsedUrl.query.fresh) || '') === '1';
    if (!forceFresh && RESET_STATE_MEM_CACHE.epoch !== null && (Date.now() - RESET_STATE_MEM_CACHE.ts) < RESET_STATE_MEM_TTL_MS) {
      res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
      res.end(JSON.stringify({ success: true, resetEpoch: RESET_STATE_MEM_CACHE.epoch }));
      return;
    }
    let resetEpoch = 0;
    try {
      const localReset = safeReadJson(path.join(PUBLIC_DIR, 'data', 'system_reset.json'), {});
      resetEpoch = Number(localReset && localReset.resetEpoch) || 0;
    } catch (_) {}
    try {
      const fsReset = await nutrolixCore.firestoreGetFirstAvailable('settings/systemReset');
      const fsEpoch = Number(fsReset && fsReset.resetEpoch) || 0;
      if (fsEpoch > resetEpoch) resetEpoch = fsEpoch;
    } catch (_) {}
    // Ignore future/clock-skewed resetEpoch so real user sessions are never wiped by container clock drift
    if (resetEpoch > Date.now() + 5 * 60 * 1000) {
      resetEpoch = 0;
    }
    RESET_STATE_MEM_CACHE.epoch = resetEpoch;
    RESET_STATE_MEM_CACHE.ts = Date.now();
    res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
    res.end(JSON.stringify({ success: true, resetEpoch }));
    return;
  }

  // -------------------------------------------------------------
  // CANONICAL CUSTOMER IDENTITY SYNC ENDPOINT
  // -------------------------------------------------------------
  if (req.method === 'POST' && reqPath === '/api/auth/sync-canonical') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const authHeader = req.headers['authorization'] || '';
        const verifiedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
        if (!verifiedUser || !verifiedUser.uid) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Valid Firebase ID token is required.' }));
          return;
        }

        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch (_) {}

        const tokenUid = String(verifiedUser.uid);
        const tokenPhone = normalizePhone(verifiedUser.phoneNumber || (tokenUid.startsWith('phone_') ? tokenUid.slice(6) : ''));
        const bodyPhone = normalizePhone(payload.phone || '');

        if (!nutrolixCore.isValidIndianMobile(tokenPhone)) {
          res.writeHead(403, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Verified 10-digit mobile identity is required in Firebase token.' }));
          return;
        }

        if (bodyPhone && bodyPhone !== tokenPhone) {
          res.writeHead(403, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Identity mismatch.' }));
          return;
        }

        const canonicalUid = nutrolixCore.canonicalCustomerUid(tokenPhone);
        const extraProfile = payload.profile && typeof payload.profile === 'object' ? payload.profile : {};
        const merged = await customerSync.mergeLegacyCustomerAccount({
          canonicalUid,
          phone: tokenPhone,
          extraProfile,
          backgroundHydration: true,
          allowProfileOverride: Boolean(payload.allowProfileOverride)
        });
        invalidateUsersCache();

        const customerSessionToken = payuReconcile.signCustomerOtpSessionToken(canonicalUid, tokenPhone);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          success: true,
          uid: canonicalUid,
          customerSessionToken,
          profile: merged.profile,
          addresses: merged.addresses,
          migrationSummary: {
            migratedUids: merged.migratedUids,
            migratedOrdersCount: merged.migratedOrdersCount,
            migratedAddressesCount: merged.migratedAddressesCount
          }
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // FAST2SMS SMART OTP: WhatsApp-first authentication
  // Secrets must exist only in server environment variables.
  // Required: FAST2SMS_API_KEY, FAST2SMS_OTP_ID, FIREBASE_SERVICE_ACCOUNT_JSON
  // -------------------------------------------------------------
  if (reqPath === '/api/auth/whatsapp/send-otp' || reqPath === '/api/auth/whatsapp/verify-otp') {
    const isVerify = reqPath.endsWith('/verify-otp');
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
      res.end(JSON.stringify({ success: false, error: 'Method not allowed.' }));
      return;
    }
    let bodyData = '';
    req.on('data', chunk => {
      bodyData += chunk;
      if (bodyData.length > 8192) req.destroy();
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(bodyData || '{}');
        const mobile = normalizePhone(payload.mobile || payload.phone || '');
        if (mobile.length !== 10 || !/^[6-9]\d{9}$/.test(mobile)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Enter a valid 10-digit Indian mobile number.' }));
          return;
        }
        // Google Play reviewer-only test access. This is isolated from normal customer WhatsApp OTP.
        // Configure both values as encrypted production environment variables; never hardcode credentials.
        const reviewerPhone = normalizePhone(process.env.NUTROLIX_REVIEWER_PHONE || '');
        const reviewerOtp = String(process.env.NUTROLIX_REVIEWER_OTP || '').replace(/\D/g, '').slice(0, 10);
        if (reviewerPhone && reviewerOtp && mobile === reviewerPhone) {
          if (!isVerify) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              success: true, sent: true, channel: 'reviewer-test',
              message: 'Reviewer test code is available in the Play Console review instructions.',
              requestId: 'reviewer-test'
            }));
            return;
          }

          const submittedOtp = String(payload.otp || '').replace(/\D/g, '').slice(0, 10);
          const expected = Buffer.from(reviewerOtp);
          const submitted = Buffer.from(submittedOtp);
          const validOtp = submitted.length === expected.length && crypto.timingSafeEqual(submitted, expected);
          if (!validOtp) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Incorrect or expired reviewer test code.' }));
            return;
          }

          const sa = nutrolixCore.parseServiceAccountFromEnv();
          if (!sa) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, code: 'FIREBASE_ADMIN_NOT_CONFIGURED', error: 'Firebase server authentication is not configured.' }));
            return;
          }
          const firebaseApiKey = nutrolixCore.getFirebaseWebApiKey(__dirname);
          if (!firebaseApiKey) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Firebase client configuration is missing.' }));
            return;
          }
          const uid = 'phone_' + mobile;
          const now = Math.floor(Date.now() / 1000);
          const b64 = value => Buffer.from(value).toString('base64url');
          const unsigned = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64(JSON.stringify({
            iss: sa.client_email, sub: sa.client_email,
            aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
            iat: now, exp: now + 3600, uid
          }));
          const signer = crypto.createSign('RSA-SHA256');
          signer.update(unsigned);
          const customToken = unsigned + '.' + signer.sign(sa.private_key.replace(/\\n/g, '\n'), 'base64url');
          await new Promise((resolve, reject) => {
            const data = JSON.stringify({ token: customToken, returnSecureToken: true });
            const request = https.request('https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=' + encodeURIComponent(firebaseApiKey), {
              method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: 15000
            }, response => {
              let raw = '';
              response.on('data', chunk => raw += chunk);
              response.on('end', () => {
                let parsed = {};
                try { parsed = JSON.parse(raw || '{}'); } catch (_) {}
                if (response.statusCode >= 200 && response.statusCode < 300 && parsed.idToken) resolve(parsed);
                else reject(new Error(parsed.error && parsed.error.message ? parsed.error.message : 'Firebase sign-in failed.'));
              });
            });
            request.on('timeout', () => request.destroy(new Error('Firebase sign-in timed out.')));
            request.on('error', reject);
            request.write(data); request.end();
          });

          const reviewerSessionToken = payuReconcile.signCustomerOtpSessionToken(uid, mobile);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true, verified: true, customToken, customerSessionToken: reviewerSessionToken, uid,
            profile: {
              uid, id: uid, name: 'Google Play Reviewer', phone: mobile,
              verifiedPhone: mobile, whatsappNumber: mobile, phoneVerified: true,
              verified: true, authProvider: 'phone', providers: ['phone'],
              googleLinked: false, reviewerTestAccount: true
            },
            addresses: []
          }));
          return;
        }

        const apiKey = String(process.env.FAST2SMS_API_KEY || '').trim();
        const otpId = String(process.env.FAST2SMS_OTP_ID || '').trim();
        if (!apiKey || !otpId) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, code: 'FAST2SMS_NOT_CONFIGURED', error: 'WhatsApp OTP service is not configured yet.' }));
          return;
        }
        const endpoint = isVerify ? 'https://www.fast2sms.com/dev/otp/verify' : 'https://www.fast2sms.com/dev/otp/send';
        const requestBody = isVerify ? { mobile, otp: String(payload.otp || '').replace(/\D/g, '').slice(0, 10) } : { otp_id: otpId, mobile };
        if (isVerify && (requestBody.otp.length < 4 || requestBody.otp.length > 10)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Enter the OTP received on WhatsApp.' }));
          return;
        }
        const providerResponse = await new Promise((resolve, reject) => {
          const request = https.request(endpoint, {
            method: 'POST',
            headers: {
              'Authorization': apiKey,
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(JSON.stringify(requestBody))
            },
            timeout: 15000
          }, response => {
            let raw = '';
            response.on('data', chunk => raw += chunk);
            response.on('end', () => {
              try { resolve({ status: response.statusCode || 502, data: JSON.parse(raw || '{}') }); }
              catch (_) { reject(new Error('Fast2SMS returned an invalid response.')); }
            });
          });
          request.on('timeout', () => request.destroy(new Error('Fast2SMS request timed out.')));
          request.on('error', reject);
          request.write(JSON.stringify(requestBody));
          request.end();
        });
        const providerOk = providerResponse.data && providerResponse.data.return === true;
        if (!providerOk) {
          const status = providerResponse.status >= 400 ? providerResponse.status : 400;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: false,
            code: 'FAST2SMS_REJECTED',
            error: providerResponse.data.message || providerResponse.data.error || (isVerify ? 'Incorrect or expired OTP.' : 'Unable to send WhatsApp OTP.'),
            providerStatus: providerResponse.data.status_code || providerResponse.status
          }));
          return;
        }
        if (!isVerify) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, sent: true, channel: 'whatsapp', message: 'OTP sent successfully on WhatsApp.', requestId: providerResponse.data.request_id || '' }));
          return;
        }

        const sa = nutrolixCore.parseServiceAccountFromEnv();
        if (!sa) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, code: 'FIREBASE_ADMIN_NOT_CONFIGURED', error: 'Firebase server authentication is not configured.' }));
          return;
        }
        const firebaseApiKey = nutrolixCore.getFirebaseWebApiKey(__dirname);
        if (!firebaseApiKey) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Firebase client configuration is missing.' }));
          return;
        }
        const uid = 'phone_' + mobile;
        const now = Math.floor(Date.now() / 1000);
        const b64 = value => Buffer.from(value).toString('base64url');
        const unsigned = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64(JSON.stringify({
          iss: sa.client_email, sub: sa.client_email,
          aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
          iat: now, exp: now + 3600, uid
        }));
        const signer = crypto.createSign('RSA-SHA256');
        signer.update(unsigned);
        const customToken = unsigned + '.' + signer.sign(sa.private_key.replace(/\\n/g, '\n'), 'base64url');

        // Merge & fetch existing canonical profile + addresses with a tight 650ms cap so OTP verification responds instantaneously
        const otpVerifiedAt = new Date().toISOString();
        const customerSessionToken = payuReconcile.signCustomerOtpSessionToken(uid, mobile);
        const fallbackProfile = {
          uid, id: uid, name: 'Nutrolix Customer', phone: mobile, verifiedPhone: mobile, whatsappNumber: mobile,
          phoneVerified: true, verified: true, otpVerifiedAt, authProvider: 'phone', providers: ['phone'], googleLinked: false
        };
        // Persist verified OTP marker to Firestore immediately so server checkout guard ALWAYS recognizes this verified mobile
        const persistVerifiedPromise = nutrolixCore.firestorePatchBothDbs(`users/${uid}`, {
          uid,
          id: uid,
          phone: mobile,
          verifiedPhone: mobile,
          whatsappNumber: mobile,
          phoneVerified: true,
          verified: true,
          otpVerifiedAt,
          authProvider: 'phone'
        }).catch(() => null);
        const mergePromise = customerSync.mergeLegacyCustomerAccount({
          canonicalUid: uid,
          phone: mobile
        }).catch(() => null);
        const [merged] = await Promise.all([
          Promise.race([
            mergePromise,
            new Promise((resolve) => setTimeout(() => resolve(null), 650))
          ]),
          Promise.race([
            persistVerifiedPromise,
            new Promise((resolve) => setTimeout(() => resolve(null), 650))
          ])
        ]);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          verified: true,
          customToken,
          customerSessionToken,
          uid,
          profile: (merged && merged.profile) || fallbackProfile,
          addresses: (merged && merged.addresses) || []
        }));
      } catch (error) {
        console.error('Fast2SMS WhatsApp OTP error:', error.message);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: error.message || 'OTP service temporarily unavailable.' }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // PHASE 2 API: PUSH NOTIFICATIONS (RFC 8291 Web Push & FCM)
  // -------------------------------------------------------------
  if (reqPath === '/api/notifications/config-status' && req.method === 'GET') {
    const sa = nutrolixCore.parseServiceAccountFromEnv();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      hasFirebaseServiceAccount: Boolean(sa),
      hasVapidPublicKey: Boolean(VAPID_PUBLIC_KEY),
      hasVapidPrivateKey: Boolean(VAPID_PRIVATE_KEY),
      hasVapidEnvOverrides: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY),
      hasFast2Sms: Boolean(String(process.env.FAST2SMS_API_KEY || '').trim() && String(process.env.FAST2SMS_OTP_ID || '').trim()),
      webPushLibraryAvailable: Boolean(webpush)
    }));
    return;
  }

  if (reqPath === '/api/notifications/vapid-key' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ publicKey: VAPID_PUBLIC_KEY }));
    return;
  }

  if (reqPath === '/api/notifications/register-token' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        let sub = null;
        try {
          sub = JSON.parse(body || '');
        } catch (_) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Invalid JSON request body.' }));
          return;
        }

        const authHeader = req.headers['authorization'] || '';
        let verifiedTokenUser = null;
        if (authHeader && authHeader.trim().toLowerCase().startsWith('bearer ')) {
          verifiedTokenUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
          if (!verifiedTokenUser || !verifiedTokenUser.uid) {
            res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ success: false, error: 'Invalid Firebase Authorization token.' }));
            return;
          }
        }

        const fcmToken = String(sub.fcmToken || ((!sub.subscription || !sub.subscription.endpoint) && sub.token && !String(sub.token).startsWith('http') ? sub.token : '')).trim();
        const subscriptionObj = (sub.subscription && sub.subscription.endpoint)
          ? sub.subscription
          : (sub.endpoint && sub.keys ? { endpoint: sub.endpoint, keys: sub.keys } : null);
        const endpoint = String((subscriptionObj && subscriptionObj.endpoint) || sub.endpoint || fcmToken || sub.token || '').trim();

        if (!endpoint || endpoint.includes('verify_dummy_') || (fcmToken && fcmToken.length < 16)) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'A valid FCM token or Web Push subscription endpoint is required.' }));
          return;
        }

        const tokenUid = verifiedTokenUser ? String(verifiedTokenUser.uid) : '';
        const tokenPhone = verifiedTokenUser
          ? normalizePhone(verifiedTokenUser.phoneNumber || (tokenUid.startsWith('phone_') ? tokenUid.slice(6) : ''))
          : '';
        const bodyPhone = normalizePhone(sub.customerPhone || sub.phone || '');
        const customerPhone = tokenPhone || bodyPhone;
        const bodyUid = String(sub.uid || '').trim();
        if (bodyUid === 'verify_uid_001' || (verifiedTokenUser && bodyPhone && tokenPhone && bodyPhone !== tokenPhone)) {
          res.writeHead(403, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Token registration identity rejected.' }));
          return;
        }

        const resolvedUid = nutrolixCore.canonicalCustomerUid(customerPhone) || tokenUid || bodyUid;
        const customerEmail = normalizeEmail(sub.customerEmail || sub.email || (verifiedTokenUser && verifiedTokenUser.email) || '');
        const platform = String(sub.platform || 'web').trim().slice(0, 40);
        const deviceId = String(sub.deviceId || '').trim().slice(0, 128);
        const role = String(sub.role || (platform.includes('admin') ? 'admin' : 'customer')).trim().toLowerCase();

        const tokenFile = path.join(PUBLIC_DIR, 'data', 'notification_tokens.json');
        let tokens = safeReadJson(tokenFile, []);
        if (!Array.isArray(tokens)) tokens = [];
        tokens = tokens.filter(t => t && t.uid !== 'verify_uid_001' && !String(t.fcmToken || t.token || '').includes('verify_dummy_'));

        if (deviceId) {
          tokens = tokens.filter(t => !(t.deviceId === deviceId && t.platform === platform && ((t.subscription && t.subscription.endpoint) || t.endpoint || t.fcmToken || t.token) !== endpoint));
        }

        const existingIdx = tokens.findIndex(t => {
          const tEndpoint = (t.subscription && t.subscription.endpoint) || t.endpoint || t.fcmToken || t.token;
          return tEndpoint === endpoint;
        });

        const nowIso = new Date().toISOString();
        const newEntry = {
          uid: resolvedUid,
          role,
          fcmToken,
          token: fcmToken || endpoint,
          subscription: subscriptionObj,
          endpoint,
          customerPhone,
          customerEmail,
          platform,
          deviceId,
          registeredAt: nowIso,
          updatedAt: nowIso,
          updatedAtMillis: Date.now()
        };

        if (existingIdx >= 0) tokens[existingIdx] = { ...tokens[existingIdx], ...newEntry };
        else tokens.push(newEntry);
        safeWriteJson(tokenFile, tokens);

        let firestorePersisted = false;
        const tokenDocId = makeTokenDocId(endpoint);
        const firestoreTokenObj = {
          uid: resolvedUid,
          role,
          token: fcmToken || endpoint,
          fcmToken: fcmToken || '',
          endpoint,
          subscriptionJson: subscriptionObj ? JSON.stringify(subscriptionObj) : '',
          platform,
          ...(deviceId ? { deviceId } : {}),
          customerPhone,
          customerEmail,
          updatedAt: nowIso,
          updatedAtMillis: Date.now()
        };

        try {
          const writes = [
            nutrolixCore.firestorePatchBothDbs(`notificationTokens/${tokenDocId}`, firestoreTokenObj)
          ];
          if (fcmToken) {
            writes.push(nutrolixCore.firestorePatchBothDbs(`fcmTokens/${tokenDocId}`, firestoreTokenObj));
          }
          if (role === 'admin') {
            writes.push(nutrolixCore.firestorePatchBothDbs(`adminTokens/${tokenDocId}`, firestoreTokenObj));
          } else if (resolvedUid) {
            // Keep every customer endpoint, including Web Push-only subscriptions,
            // in the canonical user's subcollection for fast, reliable order delivery.
            writes.push(nutrolixCore.firestorePatchBothDbs(`users/${resolvedUid}/fcmTokens/${tokenDocId}`, firestoreTokenObj));
          }
          const results = await Promise.all(writes);
          firestorePersisted = results.some(r => r && r.anySuccess);
        } catch (_) {}

        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          success: true,
          registered: true,
          uid: resolvedUid,
          role,
          deviceId,
          firestorePersisted,
          storage: firestorePersisted ? 'firestore' : 'local_only'
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: e.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/notifications/unregister' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const sub = JSON.parse(body || '{}');
        const endpoint = String((sub.subscription && sub.subscription.endpoint) || sub.endpoint || sub.fcmToken || sub.token || '').trim();
        const customerPhone = normalizePhone(sub.customerPhone || sub.phone || '');
        const resolvedUid = nutrolixCore.canonicalCustomerUid(customerPhone) || String(sub.uid || '').trim();
        if (!endpoint) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Token or endpoint required to unregister.' }));
          return;
        }
        const docId = makeTokenDocId(endpoint);
        const userDocPaths = resolvedUid
          ? nutrolixCore.BOTH_DB_IDS.map((dbId) => ({ path: `users/${resolvedUid}/fcmTokens/${docId}`, dbId }))
          : [];
        await pruneDeadNotificationTargets([endpoint], [endpoint], userDocPaths);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: true, unregistered: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/notifications/user-history' && req.method === 'GET') {
    const logFile = path.join(PUBLIC_DIR, 'data', 'notifications_log.json');
    try {
      const qUid = String(parsedUrl.query.uid || '').trim();
      const phone = normalizePhone(parsedUrl.query.phone || '') || (qUid.startsWith('phone_') ? normalizePhone(qUid.slice(6)) : '');
      const uid = nutrolixCore.canonicalCustomerUid(phone) || qUid;
      const email = normalizeEmail(parsedUrl.query.email || '');

      if (!uid && !phone && !email) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: true, notifications: [], unreadCount: 0 }));
        return;
      }

      const byNotifId = new Map();
      const localLogs = safeReadJson(logFile, []);
      for (const l of Array.isArray(localLogs) ? localLogs : []) {
        const lUid = String(l.uid || '').trim();
        const lPhone = normalizePhone(l.customerPhone || l.phone || l.target);
        const lEmail = normalizeEmail(l.customerEmail || l.email);
        if ((uid && lUid && lUid === uid) || (phone && lPhone && lPhone === phone) || (email && lEmail && lEmail === email)) {
          const nid = String(l.id || l.dedupKey || '');
          if (nid) byNotifId.set(nid, l);
        }
      }

      if (uid) {
        const cachedNotif = USER_NOTIF_MEM_CACHE.get(uid);
        if (cachedNotif && (Date.now() - cachedNotif.ts) < USER_NOTIF_MEM_TTL_MS) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify(cachedNotif.payload));
          return;
        }
        try {
          const [defNotifs, namedNotifs] = await Promise.all([
            nutrolixCore.firestoreListAllDocuments(`users/${uid}/notifications`, nutrolixCore.DEFAULT_DB_ID, 60),
            nutrolixCore.firestoreListAllDocuments(`users/${uid}/notifications`, nutrolixCore.NAMED_DB_ID, 60)
          ]);
          for (const doc of [...defNotifs.docs, ...namedNotifs.docs]) {
            const nid = String(doc.id || doc._docId || doc.dedupKey || '');
            if (!nid) continue;
            const cleanDoc = { ...doc, id: nid };
            delete cleanDoc._docId;
            delete cleanDoc._docName;
            byNotifId.set(nid, { ...(byNotifId.get(nid) || {}), ...cleanDoc });
          }
        } catch (_) {}
      }

      const mergedList = Array.from(byNotifId.values()).sort((a, b) => {
        const ta = Date.parse(a.timestamp || 0) || 0;
        const tb = Date.parse(b.timestamp || 0) || 0;
        return tb - ta;
      });

      const responsePayload = {
        success: true,
        notifications: mergedList.slice(0, 60),
        unreadCount: mergedList.filter(n => !n.read).length
      };
      if (uid) {
        USER_NOTIF_MEM_CACHE.set(uid, { ts: Date.now(), payload: responsePayload });
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(responsePayload));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ success: true, notifications: [], unreadCount: 0 }));
    }
    return;
  }

  if (reqPath === '/api/notifications/mark-read' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { id, notifId, uid, phone, email, markAll } = JSON.parse(body || '{}');
        const targetId = id || notifId;
        const logFile = path.join(PUBLIC_DIR, 'data', 'notifications_log.json');
        const logs = safeReadJson(logFile, []);
        const cleanPhone = normalizePhone(phone || '');
        const resolvedUid = nutrolixCore.canonicalCustomerUid(cleanPhone) || String(uid || '').trim();
        const cleanEmail = normalizeEmail(email || '');
        let updated = 0;

        for (const l of logs) {
          const matchesId = targetId && (l.id === targetId || l.dedupKey === targetId);
          const matchesOwner = markAll && (
            (resolvedUid && l.uid === resolvedUid) ||
            (cleanPhone && normalizePhone(l.customerPhone || l.phone) === cleanPhone) ||
            (cleanEmail && normalizeEmail(l.customerEmail || l.email) === cleanEmail)
          );
          if (matchesId || matchesOwner) {
            l.read = true;
            updated++;
          }
        }
        if (updated > 0) safeWriteJson(logFile, logs);

        if (resolvedUid) {
          if (targetId) {
            await nutrolixCore.firestorePatchBothDbs(`users/${resolvedUid}/notifications/${targetId}`, { read: true });
          } else if (markAll) {
            const fsNotifs = await nutrolixCore.firestoreListDocuments(`users/${resolvedUid}/notifications`, nutrolixCore.DEFAULT_DB_ID);
            await Promise.all(
              fsNotifs
                .filter((n) => !n.read && (n._docId || n.id))
                .map((n) => nutrolixCore.firestorePatchBothDbs(`users/${resolvedUid}/notifications/${n._docId || n.id}`, { read: true }))
            );
          }
          invalidateUserNotifCache(resolvedUid);
        }

        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: true, updated }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/notifications/history') {
    const logFile = path.join(PUBLIC_DIR, 'data', 'notifications_log.json');
    if (req.method === 'GET') {
      try {
        const logs = await readCatalogDocOrFallback('notifications_history', logFile, []);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(logs));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify([]));
      }
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/notifications/broadcast') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const notif = JSON.parse(body || '{}');
        const logFile = path.join(PUBLIC_DIR, 'data', 'notifications_log.json');
        const tokenFile = path.join(PUBLIC_DIR, 'data', 'notification_tokens.json');
        let logs = await readCatalogDocOrFallback('notifications_history', logFile, []);
        if (!Array.isArray(logs)) logs = [];
        let tokens = safeReadJson(tokenFile, []);
        if (!Array.isArray(tokens)) tokens = [];

        // Load durable Web Push + FCM registrations across both Firestore DBs
        try {
          const [ntDef, ntNamed, fcmDef, fcmNamed] = await Promise.all([
            nutrolixCore.firestoreListAllDocuments('notificationTokens', nutrolixCore.DEFAULT_DB_ID, 1000),
            nutrolixCore.firestoreListAllDocuments('notificationTokens', nutrolixCore.NAMED_DB_ID, 1000),
            nutrolixCore.firestoreListAllDocuments('fcmTokens', nutrolixCore.DEFAULT_DB_ID, 1000),
            nutrolixCore.firestoreListAllDocuments('fcmTokens', nutrolixCore.NAMED_DB_ID, 1000)
          ]);
          const durableTokens = [...ntDef.docs, ...ntNamed.docs, ...fcmDef.docs, ...fcmNamed.docs]
            .filter(doc => doc && (doc.fcmToken || doc.token || doc.endpoint || doc.subscriptionJson))
            .map(doc => {
              let parsedSub = doc.subscription || null;
              if (!parsedSub && doc.subscriptionJson) {
                try { parsedSub = JSON.parse(doc.subscriptionJson); } catch (_) {}
              }
              return {
                ...doc,
                subscription: parsedSub,
                fcmToken: doc.fcmToken || (!String(doc.token || '').startsWith('http') ? doc.token : ''),
                token: doc.fcmToken || doc.token || doc.endpoint
              };
            });
          const byToken = new Map();
          [...tokens, ...durableTokens].forEach(rec => {
            const key = rec.fcmToken || (rec.subscription && rec.subscription.endpoint) || rec.endpoint || rec.token;
            if (key) byToken.set(key, { ...(byToken.get(key) || {}), ...rec });
          });
          tokens = Array.from(byToken.values());
        } catch (_) {}

        const title = notif.title || 'Nutrolix Announcement';
        const message = notif.message || notif.body || '';
        const targetUrl = notif.url || '/orders.html';

        let deliveredCount = 0;
        let acceptedCount = 0;
        let failedCount = 0;
        const deadEndpoints = [];
        const deadFcmTokens = [];
        const seenDestinations = new Set();

        for (const tokenRec of tokens) {
          if (tokenRec.role === 'admin') continue;
          const fcmTok = tokenRec.fcmToken || ((!tokenRec.subscription || !tokenRec.subscription.endpoint) && tokenRec.token && !String(tokenRec.token).startsWith('http') ? tokenRec.token : '');
          if (fcmTok && !seenDestinations.has(fcmTok)) {
            seenDestinations.add(fcmTok);
            try {
              const fcmRes = await nutrolixCore.sendFcmV1Message(fcmTok, {
                title,
                body: message,
                orderId: notif.orderId || '',
                url: targetUrl,
                channelId: 'nutrolix_orders_channel_v3',
                data: { type: notif.type || 'PROMOTIONAL' }
              });
              if (fcmRes.sent) deliveredCount++;
              else failedCount++;
              if (fcmRes.permanentFailure) deadFcmTokens.push(fcmTok);
            } catch (_) {
              failedCount++;
            }
          }
          const subEp = tokenRec.subscription && tokenRec.subscription.endpoint;
          if (webpush && subEp && !seenDestinations.has(subEp)) {
            seenDestinations.add(subEp);
            try {
              await webpush.sendNotification(
                tokenRec.subscription,
                JSON.stringify({ title, body: message, orderId: notif.orderId || '', url: targetUrl }),
                { TTL: 86400, urgency: 'high' }
              );
              acceptedCount++;
            } catch (err) {
              failedCount++;
              if (err.statusCode === 410 || err.statusCode === 404) {
                deadEndpoints.push(subEp);
              }
            }
          }
        }

        await pruneDeadNotificationTargets(deadEndpoints, deadFcmTokens, []);

        const entry = {
          id: 'notif_' + Date.now(),
          title,
          message,
          target: notif.target || 'ALL_CUSTOMERS',
          type: notif.type || 'PROMOTIONAL',
          orderId: notif.orderId || null,
          url: targetUrl,
          timestamp: new Date().toISOString(),
          status: 'SENT',
          targetedCount: seenDestinations.size,
          deliveredCount,
          acceptedCount,
          failedCount
        };
        logs.unshift(entry);
        await writeCatalogDocAndLocal('notifications_history', logFile, logs.slice(0, 250));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({
          success: true,
          notification: entry,
          targetedCount: seenDestinations.size,
          deliveredCount,
          acceptedCount,
          failedCount,
          prunedCount: deadEndpoints.length + deadFcmTokens.length
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // PHASE 2 API: DURABLE FIRESTORE-BACKED PRODUCT REVIEWS
  // -------------------------------------------------------------

  function reviewMatchesProductQuery(rev, qProductId, qProductName) {
    if (!qProductId && !qProductName) return true;
    const pidTarget = String(qProductId || '').trim().toLowerCase();
    const pnameTarget = String(qProductName || '').trim().toLowerCase();

    const revIds = [
      rev.productId,
      ...(Array.isArray(rev.productIds) ? rev.productIds : [])
    ].filter(Boolean).map(x => String(x).trim().toLowerCase());

    const revNames = [
      rev.productName,
      ...(Array.isArray(rev.productNames) ? rev.productNames : [])
    ].filter(Boolean).map(x => String(x).trim().toLowerCase());

    if (pidTarget && revIds.some(id => id === pidTarget || id.includes(pidTarget) || pidTarget.includes(id))) {
      return true;
    }
    if (pnameTarget && revNames.some(nm => nm === pnameTarget || nm.includes(pnameTarget) || pnameTarget.includes(nm))) {
      return true;
    }
    return false;
  }

  if (reqPath === '/api/product-reviews' || reqPath === '/api/product-reviews/') {
    const reviewsFile = path.join(PUBLIC_DIR, 'data', 'product_reviews.json');
    if (req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url, 'http://localhost');
        const qProductId = reqUrl.searchParams.get('productId') || '';
        const qProductName = reqUrl.searchParams.get('productName') || '';
        const qOrderId = reqUrl.searchParams.get('orderId') || '';
        const includeHidden = reqUrl.searchParams.get('includeHidden') === '1';

        let revs = await loadAllMergedReviews();
        if (!includeHidden) {
          revs = revs.filter(r => r.approved !== false);
        }
        if (qOrderId) {
          const targetOrd = String(qOrderId).trim();
          revs = revs.filter(r => String(r.orderId || '').trim() === targetOrd);
        }
        if (qProductId || qProductName) {
          revs = revs.filter(r => reviewMatchesProductQuery(r, qProductId, qProductName));
        }

        res.writeHead(200, includeHidden ? NO_STORE_JSON_HEADERS : getStorefrontCacheHeaders(parsedUrl));
        res.end(JSON.stringify(revs));
      } catch (e) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify([]));
      }
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const rawRev = JSON.parse(body || '{}');
          const cleanRating = Math.min(5, Math.max(1, Number(rawRev.rating || 5) || 5));
          const nowIso = new Date().toISOString();
          const nowMs = Date.now();
          const orderIdClean = String(rawRev.orderId || '').trim();

          const existing = await loadAllMergedReviews();
          const existingForOrder = orderIdClean
            ? existing.filter(r => r && String(r.orderId || '').trim() === orderIdClean)
            : [];
          const primaryExisting = existingForOrder[0] || existing.find(r => rawRev.id && r && r.id === rawRev.id) || null;
          const isEdit = Boolean(primaryExisting);

          const revId = primaryExisting
            ? String(primaryExisting.id)
            : (orderIdClean
              ? ('rev_ord_' + orderIdClean.replace(/[^a-zA-Z0-9_-]/g, '_'))
              : String(rawRev.id || ('rev_' + nowMs + '_' + crypto.randomBytes(2).toString('hex'))).trim());

          const rev = {
            id: revId,
            orderId: orderIdClean,
            productId: String(rawRev.productId || (primaryExisting && primaryExisting.productId) || '').trim(),
            productIds: Array.isArray(rawRev.productIds) && rawRev.productIds.length
              ? rawRev.productIds.filter(Boolean).map(String)
              : (rawRev.productId ? [String(rawRev.productId)] : (primaryExisting && Array.isArray(primaryExisting.productIds) ? primaryExisting.productIds : [])),
            productName: String(rawRev.productName || (primaryExisting && primaryExisting.productName) || 'Nutrolix Product').trim(),
            productNames: Array.isArray(rawRev.productNames) && rawRev.productNames.length
              ? rawRev.productNames.filter(Boolean).map(String)
              : (rawRev.productName ? [String(rawRev.productName)] : (primaryExisting && Array.isArray(primaryExisting.productNames) ? primaryExisting.productNames : [])),
            rating: cleanRating,
            comment: String(rawRev.comment || rawRev.text || '').trim(),
            text: String(rawRev.text || rawRev.comment || '').trim(),
            customerName: String(rawRev.customerName || rawRev.name || (primaryExisting && primaryExisting.customerName) || 'Verified Customer').trim(),
            name: String(rawRev.name || rawRev.customerName || (primaryExisting && primaryExisting.name) || 'Verified Customer').trim(),
            customerEmail: normalizeEmail(rawRev.customerEmail || (primaryExisting && primaryExisting.customerEmail) || ''),
            customerPhone: normalizePhone(rawRev.customerPhone || (primaryExisting && primaryExisting.customerPhone) || ''),
            uid: String(rawRev.uid || (primaryExisting && primaryExisting.uid) || '').trim(),
            date: String(rawRev.date || (primaryExisting && primaryExisting.date) || '').trim(),
            source: String(rawRev.source || (primaryExisting && primaryExisting.source) || (orderIdClean ? 'customer' : 'admin')).trim(),
            verified: rawRev.verified !== false,
            approved: primaryExisting ? (primaryExisting.approved !== false) : true,
            edited: isEdit,
            createdAt: (primaryExisting && primaryExisting.createdAt) || nowIso,
            createdAtMillis: Number((primaryExisting && primaryExisting.createdAtMillis) || nowMs),
            updatedAt: nowIso,
            updatedAtMillis: nowMs
          };

          // Enforce strictly 1 review per delivered orderId across local store & Firestore
          const duplicateIds = existingForOrder
            .map(r => r && r.id)
            .filter(id => id && id !== rev.id);

          const filteredExisting = existing.filter(r => {
            if (!r) return false;
            if (r.id === rev.id) return false;
            if (orderIdClean && String(r.orderId || '').trim() === orderIdClean) return false;
            return true;
          });
          const updated = [rev, ...filteredExisting].slice(0, 500);
          await Promise.all([
            writeCatalogDocAndLocal('product_reviews', reviewsFile, updated),
            nutrolixCore.firestorePatchBothDbs(`productReviews/${rev.id}`, rev),
            ...duplicateIds.map((dupId) => nutrolixCore.firestoreDeleteBothDbs(`productReviews/${dupId}`).catch(() => false))
          ]);
          invalidateReviewsCache();

          // Keep review_state in sync if review came from a delivered order
          if (rev.orderId) {
            const stateFile = path.join(PUBLIC_DIR, 'data', 'review_state.json');
            const state = await readCatalogDocOrFallback('review_state', stateFile, { dismissed: [], reviewed: [] });
            if (!Array.isArray(state.reviewed)) state.reviewed = [];
            if (!state.reviewed.includes(rev.orderId)) {
              state.reviewed.push(rev.orderId);
              await writeCatalogDocAndLocal('review_state', stateFile, state);
            }
          }

          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          });
          res.end(JSON.stringify({ success: true, updated: isEdit, review: rev }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  if (req.method === 'POST' && reqPath === '/api/product-reviews/moderate') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { reviewId, action } = JSON.parse(body || '{}');
        const reviewsFile = path.join(PUBLIC_DIR, 'data', 'product_reviews.json');
        let revs = await loadAllMergedReviews();
        const target = revs.find(r => (r.id === reviewId || r.orderId === reviewId));

        if (action === 'delete') {
          revs = revs.filter(r => (r.id !== reviewId && r.orderId !== reviewId));
          if (target && target.id) {
            await nutrolixCore.firestoreDeleteBothDbs(`productReviews/${target.id}`);
          }
        } else if (action === 'hide') {
          if (target) {
            target.approved = false;
            await nutrolixCore.firestorePatchBothDbs(`productReviews/${target.id}`, { approved: false });
          }
        } else if (action === 'approve') {
          if (target) {
            target.approved = true;
            await nutrolixCore.firestorePatchBothDbs(`productReviews/${target.id}`, { approved: true });
          }
        }
        await writeCatalogDocAndLocal('product_reviews', reviewsFile, revs);
        invalidateReviewsCache();
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ success: true, reviews: revs }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Persistent Review State Tracking (Dismissals & Completed Reviews in Firestore)
  if (reqPath === '/api/reviews/dismiss' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { orderId } = JSON.parse(body || '{}');
        const stateFile = path.join(PUBLIC_DIR, 'data', 'review_state.json');
        let state = await readCatalogDocOrFallback('review_state', stateFile, { dismissed: [], reviewed: [] });
        if (!Array.isArray(state.dismissed)) state.dismissed = [];
        if (!Array.isArray(state.reviewed)) state.reviewed = [];
        if (orderId && !state.dismissed.includes(orderId)) {
          state.dismissed.push(orderId);
          await writeCatalogDocAndLocal('review_state', stateFile, state);
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ success: true, dismissed: state.dismissed }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/reviews/mark-reviewed' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { orderId } = JSON.parse(body || '{}');
        const stateFile = path.join(PUBLIC_DIR, 'data', 'review_state.json');
        let state = await readCatalogDocOrFallback('review_state', stateFile, { dismissed: [], reviewed: [] });
        if (!Array.isArray(state.dismissed)) state.dismissed = [];
        if (!Array.isArray(state.reviewed)) state.reviewed = [];
        if (orderId && !state.reviewed.includes(orderId)) {
          state.reviewed.push(orderId);
          await writeCatalogDocAndLocal('review_state', stateFile, state);
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(JSON.stringify({ success: true, reviewed: state.reviewed }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (reqPath === '/api/reviews/state' && req.method === 'GET') {
    const stateFile = path.join(PUBLIC_DIR, 'data', 'review_state.json');
    const state = await readCatalogDocOrFallback('review_state', stateFile, { dismissed: [], reviewed: [] });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify({
      dismissed: Array.isArray(state.dismissed) ? state.dismissed : [],
      reviewed: Array.isArray(state.reviewed) ? state.reviewed : []
    }));
    return;
  }

  // Unified Store Settings (Announcement, Delivery Fee, Free Delivery Threshold, Healthy Food Timing, Cloudinary, PayU)
  if (reqPath === '/api/settings' || reqPath === '/api/store-settings') {
    const settingsFile = path.join(PUBLIC_DIR, 'data', 'store_settings.json');
    if (req.method === 'GET') {
      const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
      const stored = await readCatalogDocOrFallback('store_settings', settingsFile, {}, { forceFresh });
      const normalized = normalizeStoreSettingsPayload(stored, {});
      const healthyFoodStatus = evaluateHealthyFoodTimingStatus(normalized);
      res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
      res.end(JSON.stringify({ ...normalized, healthyFoodStatus, success: true, settings: normalized }));
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const prev = await readCatalogDocStrictForWrite('store_settings', settingsFile, {});
          const merged = normalizeStoreSettingsPayload(payload, prev);
          await writeCatalogDocAndLocal('store_settings', settingsFile, merged);
          const healthyFoodStatus = evaluateHealthyFoodTimingStatus(merged);
          res.writeHead(200, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ ...merged, healthyFoodStatus, success: true, settings: merged }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, NO_STORE_JSON_HEADERS);
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  // Store Coupons (Admin-Managed Only — zero hardcoded default coupons)
  if (reqPath === '/api/coupons' || reqPath === '/api/store-coupons') {
    const couponsFile = path.join(PUBLIC_DIR, 'data', 'store_coupons.json');
    if (req.method === 'GET') {
      const forceFresh = String((parsedUrl.query && (parsedUrl.query.fresh || parsedUrl.query.admin)) || '') === '1';
      const data = await getAuthoritativeAdminCoupons({ forceFresh });
      res.writeHead(200, getStorefrontCacheHeaders(parsedUrl));
      res.end(JSON.stringify(data));
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        const reqOrigin = String(req.headers.origin || '').trim();
        const allowedOrigin = (
          reqOrigin === 'https://nutrolix.in' ||
          reqOrigin === 'https://www.nutrolix.in' ||
          reqOrigin === 'https://nutrolixweb.vercel.app' ||
          reqOrigin === 'https://appassets.androidplatform.net' ||
          reqOrigin === 'https://localhost' ||
          reqOrigin === 'null' ||
          /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(reqOrigin) ||
          /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)
        ) ? reqOrigin : 'https://nutrolix.in';
        try { res.removeHeader('Access-Control-Allow-Origin'); } catch (_) {}
        const couponWriteHeaders = {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': allowedOrigin,
          'Vary': 'Origin',
          'Cache-Control': 'no-store'
        };
        try {
          const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
          const authHeader = req.headers['authorization'] || '';
          let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);
          if (!authorizedAdmin && authHeader) {
            const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
            if (decodedUser && decodedUser.uid) {
              if (decodedUser.email === 'nutrolix.in@gmail.com') {
                authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
              } else {
                const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
                if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
                  authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
                }
              }
            }
          }
          if (!authorizedAdmin) {
            res.writeHead(401, couponWriteHeaders);
            res.end(JSON.stringify({ success: false, error: 'Admin authorization required to update coupons.' }));
            return;
          }
          const parsed = JSON.parse(body || '[]');
          const normalized = Array.isArray(parsed)
            ? parsed.map(normalizeStoreCouponRecord).filter(Boolean)
            : [];
          await writeCatalogDocAndLocal('store_coupons', couponsFile, normalized);
          res.writeHead(200, couponWriteHeaders);
          res.end(JSON.stringify({ success: true, coupons: normalized }));
        } catch (err) {
          res.writeHead(400, couponWriteHeaders);
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }
  }

  // Admin Payment & Profit Ledger (Food Cost, Delivery Charge per Order & Editable Total Investment)
  if (reqPath === '/api/admin/payment-ledger') {
    const ledgerFile = path.join(PUBLIC_DIR, 'data', 'payment_ledger.json');
    const reqOrigin = String(req.headers.origin || '').trim();
    const allowedOrigin = (
      reqOrigin === 'https://nutrolix.in' ||
      reqOrigin === 'https://www.nutrolix.in' ||
      reqOrigin === 'https://nutrolixweb.vercel.app' ||
      reqOrigin === 'https://appassets.androidplatform.net' ||
      reqOrigin === 'https://localhost' ||
      reqOrigin === 'capacitor://localhost' ||
      reqOrigin === 'null' ||
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(reqOrigin) ||
      /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(reqOrigin) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)
    ) ? reqOrigin : 'https://nutrolix.in';
    try { res.removeHeader('Access-Control-Allow-Origin'); } catch (_) {}
    const ledgerHeaders = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': allowedOrigin,
      'Vary': 'Origin',
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    };

    const verifyLedgerAdmin = async () => {
      const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
      const authHeader = req.headers['authorization'] || '';
      let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);
      if (!authorizedAdmin && authHeader) {
        const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
        if (decodedUser && decodedUser.uid) {
          if (decodedUser.email === 'nutrolix.in@gmail.com') {
            authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
          } else {
            const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
            if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
              authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
            }
          }
        }
      }
      return authorizedAdmin;
    };

    const clampMoney = (val) => {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0) return 0;
      return Math.round(Math.min(n, 100000000) * 100) / 100;
    };

    const normalizeLedger = (raw) => {
      const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
      const outCosts = {};
      if (src.orderCosts && typeof src.orderCosts === 'object' && !Array.isArray(src.orderCosts)) {
        const keys = Object.keys(src.orderCosts).slice(0, 2000);
        for (const k of keys) {
          const cleanId = String(k || '').trim();
          if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanId)) continue;
          const row = src.orderCosts[k];
          if (!row || typeof row !== 'object') continue;
          const legacyCombined = clampMoney((Number(row.foodCost) || 0) + (Number(row.deliveryCharge) || 0));
          const unifiedExpense = row.expense !== undefined ? clampMoney(row.expense) : legacyCombined;
          outCosts[cleanId] = {
            expense: unifiedExpense,
            foodCost: unifiedExpense,
            deliveryCharge: 0,
            updatedAt: String(row.updatedAt || src.updatedAt || new Date().toISOString()).slice(0, 40)
          };
        }
      }
      const rawInv = (src.investment && typeof src.investment === 'object') ? src.investment : {};
      const entries = Array.isArray(rawInv.entries)
        ? rawInv.entries.slice(0, 500).map((e, idx) => {
            if (!e || typeof e !== 'object') return null;
            const id = String(e.id || ('inv_' + idx)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || ('inv_' + idx);
            const label = String(e.label || 'Marketing & Others').trim().slice(0, 80) || 'Marketing & Others';
            const amount = clampMoney(e.amount);
            const createdAt = String(e.createdAt || new Date().toISOString()).slice(0, 40);
            return { id, label, amount, createdAt };
          }).filter(Boolean)
        : [];
      return {
        orderCosts: outCosts,
        investment: {
          total: clampMoney(rawInv.total),
          entries,
          updatedAt: String(rawInv.updatedAt || src.updatedAt || '').slice(0, 40)
        },
        updatedAt: String(src.updatedAt || new Date().toISOString()).slice(0, 40)
      };
    };

    const defaultLedger = { orderCosts: {}, investment: { total: 0, entries: [], updatedAt: '' }, updatedAt: '' };

    if (req.method === 'GET') {
      try {
        const authorizedAdmin = await verifyLedgerAdmin();
        if (!authorizedAdmin) {
          res.writeHead(401, ledgerHeaders);
          res.end(JSON.stringify({ success: false, error: 'Admin authorization required to view payment ledger.' }));
          return;
        }
        // Respect server-side memory cache (instantly invalidated on every POST save) to protect Firebase 50k daily read quota; bypass only on explicit ?fresh=1
        const forceFreshLedger = String((parsedUrl.query && parsedUrl.query.fresh) || '') === '1';
        const stored = await readCatalogDocOrFallback('payment_ledger', ledgerFile, defaultLedger, { forceFresh: forceFreshLedger });
        const ledger = normalizeLedger(stored);
        res.writeHead(200, ledgerHeaders);
        res.end(JSON.stringify({ success: true, ledger }));
      } catch (err) {
        res.writeHead(err.statusCode || 500, ledgerHeaders);
        res.end(JSON.stringify({ success: false, error: err.message || 'Unable to load payment ledger.' }));
      }
      return;
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => {
        if (body.length < 512000) body += chunk;
      });
      req.on('end', async () => {
        try {
          const authorizedAdmin = await verifyLedgerAdmin();
          if (!authorizedAdmin) {
            res.writeHead(401, ledgerHeaders);
            res.end(JSON.stringify({ success: false, error: 'Admin authorization required to update payment ledger.' }));
            return;
          }
          const payload = JSON.parse(body || '{}');
          const prevRaw = await readCatalogDocStrictForWrite('payment_ledger', ledgerFile, defaultLedger);
          const next = normalizeLedger(prevRaw);
          const nowIso = new Date().toISOString();

          if (payload && payload.action === 'upsertOrderCost') {
            const cleanId = String(payload.orderId || '').trim();
            if (!/^[A-Za-z0-9_-]{1,64}$/.test(cleanId)) {
              res.writeHead(400, ledgerHeaders);
              res.end(JSON.stringify({ success: false, error: 'Valid orderId is required.' }));
              return;
            }
            const existingRow = next.orderCosts[cleanId] || { expense: 0, foodCost: 0, deliveryCharge: 0 };
            let nextExpense = existingRow.expense;
            if (payload.expense !== undefined) {
              nextExpense = clampMoney(payload.expense);
            } else if (payload.foodCost !== undefined || payload.deliveryCharge !== undefined) {
              const fc = payload.foodCost !== undefined ? clampMoney(payload.foodCost) : (existingRow.foodCost || 0);
              const dc = payload.deliveryCharge !== undefined ? clampMoney(payload.deliveryCharge) : (existingRow.deliveryCharge || 0);
              nextExpense = clampMoney(fc + dc);
            }
            next.orderCosts[cleanId] = {
              expense: nextExpense,
              foodCost: nextExpense,
              deliveryCharge: 0,
              updatedAt: nowIso
            };
          } else if (payload && payload.action === 'addInvestment') {
            const addAmount = clampMoney(payload.amount);
            if (addAmount <= 0) {
              res.writeHead(400, ledgerHeaders);
              res.end(JSON.stringify({ success: false, error: 'Please enter an investment amount greater than 0.' }));
              return;
            }
            const label = String(payload.label || 'Marketing & Others').trim().slice(0, 80) || 'Marketing & Others';
            const entry = {
              id: 'inv_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
              label,
              amount: addAmount,
              createdAt: nowIso
            };
            next.investment.entries.unshift(entry);
            next.investment.entries = next.investment.entries.slice(0, 500);
            next.investment.total = clampMoney((Number(next.investment.total) || 0) + addAmount);
            next.investment.updatedAt = nowIso;
          } else if (payload && payload.action === 'setInvestmentTotal') {
            const newTotal = clampMoney(payload.total);
            next.investment.total = newTotal;
            next.investment.updatedAt = nowIso;
          } else if (payload && payload.action === 'deleteInvestmentEntry') {
            const entryId = String(payload.entryId || '').replace(/[^A-Za-z0-9_-]/g, '');
            const idx = next.investment.entries.findIndex(e => e.id === entryId);
            if (idx >= 0) {
              const removed = next.investment.entries[idx];
              next.investment.entries.splice(idx, 1);
              next.investment.total = clampMoney(Math.max(0, (Number(next.investment.total) || 0) - (Number(removed.amount) || 0)));
              next.investment.updatedAt = nowIso;
            }
          } else {
            const incoming = normalizeLedger(payload);
            next.orderCosts = { ...next.orderCosts, ...incoming.orderCosts };
            if (payload && payload.investment) {
              next.investment = { ...incoming.investment, updatedAt: nowIso };
            }
          }
          next.updatedAt = nowIso;
          await writeCatalogDocAndLocal('payment_ledger', ledgerFile, next);
          res.writeHead(200, ledgerHeaders);
          res.end(JSON.stringify({ success: true, ledger: next }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, ledgerHeaders);
          res.end(JSON.stringify({ success: false, error: err.message || 'Unable to save payment ledger.' }));
        }
      });
      return;
    }
  }

  // =========================================================================
  // BUSINESS OPPORTUNITIES CMS & ENQUIRIES (/join-us + Admin Panel Manager)
  // =========================================================================
  if (
    reqPath === '/api/business-opportunities' ||
    reqPath === '/api/admin/business-opportunities' ||
    reqPath === '/api/business-enquiries' ||
    reqPath === '/api/admin/business-enquiries' ||
    reqPath === '/api/admin/business-enquiries/status' ||
    reqPath === '/api/admin/business-enquiries/delete'
  ) {
    const bizHeaders = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Nutrolix-Admin-Token',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, bizHeaders);
      res.end();
      return;
    }

    const verifyBizAdmin = async () => {
      const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
      const authHeader = req.headers['authorization'] || '';
      let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);
      if (!authorizedAdmin && authHeader) {
        const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
        if (decodedUser && decodedUser.uid) {
          if (decodedUser.email === 'nutrolix.in@gmail.com') {
            authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
          } else {
            const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
            if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
              authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
            }
          }
        }
      }
      return authorizedAdmin;
    };

    // 1. Public GET /api/business-opportunities
    if (reqPath === '/api/business-opportunities' && req.method === 'GET') {
      try {
        const forceFresh = String(parsedUrl.query.fresh || '') === '1';
        const config = await getLiveBusinessOpportunitiesConfig(forceFresh);
        res.writeHead(200, bizHeaders);
        res.end(JSON.stringify({ success: true, config }));
      } catch (_) {
        res.writeHead(200, bizHeaders);
        res.end(JSON.stringify({ success: true, config: businessOpportunities.buildDefaultBusinessOpportunitiesConfig() }));
      }
      return;
    }

    // 2. Public POST /api/business-enquiries (Partner / Franchise / Distributor / Investor application)
    if (reqPath === '/api/business-enquiries' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { if (body.length < 32768) body += chunk; });
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const validation = businessOpportunities.validateBusinessEnquiryPayload(parsed);
          if (!validation.valid) {
            res.writeHead(400, bizHeaders);
            res.end(JSON.stringify({ success: false, error: validation.error }));
            return;
          }
          const nowIso = new Date().toISOString();
          const enquiryId = 'ENQ-' + Date.now().toString(36).toUpperCase().slice(-5) + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
          const record = {
            id: enquiryId,
            ...validation.data,
            status: 'New',
            adminNotes: '',
            createdAt: nowIso,
            updatedAt: nowIso
          };
          const existing = await getLiveBusinessEnquiries(true);
          const nextList = [record, ...existing.filter((x) => x && x.id !== enquiryId)];
          await Promise.all([
            saveBusinessEnquiries(nextList),
            nutrolixCore.firestorePatchBothDbs(`businessEnquiries/${enquiryId}`, record).catch(() => null)
          ]);
          res.writeHead(200, bizHeaders);
          res.end(JSON.stringify({
            success: true,
            enquiry: record,
            message: 'Thank you! Your business enquiry has been received by the Nutrolix leadership team.'
          }));
        } catch (err) {
          res.writeHead(400, bizHeaders);
          res.end(JSON.stringify({ success: false, error: 'Unable to submit enquiry. Please check your details and try again.' }));
        }
      });
      return;
    }

    // All routes below require Admin authorization
    const adminUser = await verifyBizAdmin();
    if (!adminUser) {
      res.writeHead(401, bizHeaders);
      res.end(JSON.stringify({ success: false, error: 'Admin authentication required.' }));
      return;
    }

    // 3. Admin GET/POST /api/admin/business-opportunities
    if (reqPath === '/api/admin/business-opportunities') {
      if (req.method === 'GET') {
        const config = await getLiveBusinessOpportunitiesConfig(true);
        res.writeHead(200, bizHeaders);
        res.end(JSON.stringify({ success: true, config }));
        return;
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { if (body.length < 250000) body += chunk; });
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const payload = (parsed && parsed.config && typeof parsed.config === 'object') ? parsed.config : parsed;
            const saved = await saveBusinessOpportunitiesConfig(payload);
            res.writeHead(200, bizHeaders);
            res.end(JSON.stringify({ success: true, config: saved }));
          } catch (err) {
            res.writeHead(400, bizHeaders);
            res.end(JSON.stringify({ success: false, error: 'Failed to save Business Opportunities settings.' }));
          }
        });
        return;
      }
    }

    // 4. Admin GET /api/admin/business-enquiries
    if (reqPath === '/api/admin/business-enquiries' && req.method === 'GET') {
      const list = await getLiveBusinessEnquiries(true);
      res.writeHead(200, bizHeaders);
      res.end(JSON.stringify({ success: true, enquiries: list, statuses: businessOpportunities.ENQUIRY_STATUSES }));
      return;
    }

    // 5. Admin POST /api/admin/business-enquiries/status
    if (reqPath === '/api/admin/business-enquiries/status' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { if (body.length < 32768) body += chunk; });
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const id = String(parsed.id || '').trim();
          const nextStatus = String(parsed.status || '').trim();
          const adminNotes = parsed.adminNotes !== undefined ? String(parsed.adminNotes).trim().slice(0, 1000) : undefined;
          if (!id) {
            res.writeHead(400, bizHeaders);
            res.end(JSON.stringify({ success: false, error: 'Enquiry ID is required.' }));
            return;
          }
          if (nextStatus && !businessOpportunities.ENQUIRY_STATUSES.includes(nextStatus)) {
            res.writeHead(400, bizHeaders);
            res.end(JSON.stringify({ success: false, error: 'Invalid enquiry status.' }));
            return;
          }
          const list = await getLiveBusinessEnquiries(true);
          const idx = list.findIndex((item) => item && item.id === id);
          if (idx < 0) {
            res.writeHead(404, bizHeaders);
            res.end(JSON.stringify({ success: false, error: 'Enquiry not found.' }));
            return;
          }
          const updated = {
            ...list[idx],
            ...(nextStatus ? { status: nextStatus } : {}),
            ...(adminNotes !== undefined ? { adminNotes } : {}),
            updatedAt: new Date().toISOString()
          };
          list[idx] = updated;
          await Promise.all([
            saveBusinessEnquiries(list),
            nutrolixCore.firestorePatchBothDbs(`businessEnquiries/${id}`, updated).catch(() => null)
          ]);
          res.writeHead(200, bizHeaders);
          res.end(JSON.stringify({ success: true, enquiry: updated }));
        } catch (_) {
          res.writeHead(400, bizHeaders);
          res.end(JSON.stringify({ success: false, error: 'Unable to update enquiry status.' }));
        }
      });
      return;
    }

    // 6. Admin POST /api/admin/business-enquiries/delete
    if (reqPath === '/api/admin/business-enquiries/delete' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { if (body.length < 16384) body += chunk; });
      req.on('end', async () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const id = String(parsed.id || '').trim();
          if (!id) {
            res.writeHead(400, bizHeaders);
            res.end(JSON.stringify({ success: false, error: 'Enquiry ID is required.' }));
            return;
          }
          const list = await getLiveBusinessEnquiries(true);
          const nextList = list.filter((item) => item && item.id !== id);
          await Promise.all([
            saveBusinessEnquiries(nextList),
            nutrolixCore.firestoreDeleteBothDbs(`businessEnquiries/${id}`).catch(() => null)
          ]);
          res.writeHead(200, bizHeaders);
          res.end(JSON.stringify({ success: true, deletedId: id }));
        } catch (_) {
          res.writeHead(400, bizHeaders);
          res.end(JSON.stringify({ success: false, error: 'Unable to delete enquiry.' }));
        }
      });
      return;
    }

    res.writeHead(405, bizHeaders);
    res.end(JSON.stringify({ success: false, error: 'Method not allowed.' }));
    return;
  }

  // Admin Fast2SMS Automatic WhatsApp Order Updates Configuration & Test Endpoint
  if (reqPath === '/api/admin/whatsapp-automation' || reqPath === '/api/admin/whatsapp-automation/test') {
    const isTestReq = reqPath.endsWith('/test');
    const waFile = path.join(PUBLIC_DIR, 'data', 'whatsapp_automation.json');
    const reqOrigin = String(req.headers.origin || '').trim();
    const allowedOrigin = (
      reqOrigin === 'https://nutrolix.in' ||
      reqOrigin === 'https://www.nutrolix.in' ||
      reqOrigin === 'https://nutrolixweb.vercel.app' ||
      reqOrigin === 'https://appassets.androidplatform.net' ||
      reqOrigin === 'https://localhost' ||
      reqOrigin === 'capacitor://localhost' ||
      reqOrigin === 'null' ||
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(reqOrigin) ||
      /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(reqOrigin) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)
    ) ? reqOrigin : 'https://nutrolix.in';
    try { res.removeHeader('Access-Control-Allow-Origin'); } catch (_) {}
    const waHeaders = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': allowedOrigin,
      'Vary': 'Origin',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    };

    const verifyWaAdmin = async () => {
      const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
      const authHeader = req.headers['authorization'] || '';
      let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);
      if (!authorizedAdmin && authHeader) {
        const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
        if (decodedUser && decodedUser.uid) {
          if (decodedUser.email === 'nutrolix.in@gmail.com') {
            authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
          } else {
            const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
            if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
              authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
            }
          }
        }
      }
      return authorizedAdmin;
    };

    if (req.method === 'GET' && !isTestReq) {
      try {
        const authorizedAdmin = await verifyWaAdmin();
        if (!authorizedAdmin) {
          res.writeHead(401, waHeaders);
          res.end(JSON.stringify({ success: false, error: 'Admin authorization required.' }));
          return;
        }
        const reqFresh = String((parsedUrl.query && parsedUrl.query.fresh) || '') === '1';
        const hasWarmCache = CATALOG_MEM_CACHE.has('whatsapp_automation');
        const [settings, mergedLogs] = await Promise.all([
          getLiveWhatsappAutomationSettings(reqFresh || !hasWarmCache),
          loadMergedRecentWhatsappLogs(reqFresh)
        ]);
        res.writeHead(200, waHeaders);
        res.end(JSON.stringify({
          success: true,
          settings,
          stages: fast2smsWhatsapp.WHATSAPP_STAGE_DEFINITIONS,
          apiKeyConfigured: Boolean(String(process.env.FAST2SMS_API_KEY || '').trim()),
          zipyPostStatus: (() => {
            const zp = zipyPostAdapter.getZipyPostConfig();
            return {
              configured: Boolean(zp.configured),
              hasApiKey: Boolean(zp.hasApiKey),
              hasBaseUrl: Boolean(zp.hasBaseUrl),
              widgetEnabled: Boolean(zp.widgetEnabled),
              widgetId: String(zp.widgetId || '')
            };
          })(),
          recentLogs: mergedLogs,
          liveSyncStatus: liveShipmentSync.getLiveSyncStatus()
        }));
      } catch (err) {
        res.writeHead(500, waHeaders);
        res.end(JSON.stringify({ success: false, error: err.message || 'Unable to load WhatsApp automation settings.' }));
      }
      return;
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => {
        if (body.length < 256000) body += chunk;
      });
      req.on('end', async () => {
        try {
          const authorizedAdmin = await verifyWaAdmin();
          if (!authorizedAdmin) {
            res.writeHead(401, waHeaders);
            res.end(JSON.stringify({ success: false, error: 'Admin authorization required.' }));
            return;
          }
          const payload = JSON.parse(body || '{}');

          if (isTestReq) {
            const testMobile = fast2smsWhatsapp.cleanIndianMobile(payload.mobile || payload.phone || '');
            const stageKey = String(payload.stageKey || '').trim();
            if (!testMobile) {
              res.writeHead(400, waHeaders);
              res.end(JSON.stringify({ success: false, error: 'Enter a valid 10-digit Indian WhatsApp mobile number.' }));
              return;
            }
            const savedSettings = await getLiveWhatsappAutomationSettings(true);
            const effectiveSettings = payload.settings
              ? fast2smsWhatsapp.normalizeWhatsappAutomationSettings(payload.settings, savedSettings, { touchTimestamp: true })
              : savedSettings;
            const sampleOrder = {
              id: 'NUT-TEST-101',
              orderId: 'NUT-TEST-101',
              customerName: 'Nutrolix Test',
              grandTotal: 499,
              paymentMethod: stageKey === 'delivered_cod' ? 'Cash on Delivery (COD)' : 'Online Payment',
              codPaymentLink: `${nutrolixSeo.SITE_ORIGIN}/pay-cod/NUT-TEST-101`,
              status: stageKey,
              courier: 'Delhivery Express',
              trackingNumber: 'ZP123456789IN',
              cancelReason: 'Test cancellation preview',
              deliveryFailReason: 'Customer not available at delivery address',
              items: [{ title: 'High Protein Atta 1kg', quantity: 1 }]
            };
            const testResult = await fast2smsWhatsapp.dispatchAutoWhatsappOrderUpdate({
              settings: effectiveSettings,
              order: sampleOrder,
              stageOverride: stageKey,
              isTest: true,
              testMobile
            });
            // If Test succeeded with settings from the Admin form that were not yet synced in Cloud DB, auto-sync them so live orders immediately use the exact verified template IDs!
            const savedStage = savedSettings && savedSettings.templates && savedSettings.templates[stageKey];
            const effStage = effectiveSettings && effectiveSettings.templates && effectiveSettings.templates[stageKey];
            const shouldAutoSyncTestedSettings = Boolean(
              testResult.sent &&
              payload.settings &&
              effStage && effStage.messageId &&
              (!savedStage || savedStage.messageId !== effStage.messageId || !savedSettings.enabled)
            );
            const postTestTasks = [];
            if (testResult.logEntry) {
              postTestTasks.push(persistWhatsappLogToCloud(testResult.logEntry));
            }
            if (shouldAutoSyncTestedSettings) {
              const syncedSettings = { ...effectiveSettings, enabled: true, masterPausedExplicitly: false };
              postTestTasks.push(
                writeCatalogDocAndLocal('whatsapp_automation', waFile, syncedSettings).catch(() => null),
                nutrolixCore.firestorePatchBothDbs('settings/whatsapp_automation', {
                  key: 'whatsapp_automation',
                  dataJson: JSON.stringify(syncedSettings),
                  updatedAt: syncedSettings.updatedAt,
                  updatedAtMillis: syncedSettings.updatedAtMillis || Date.now()
                }).catch(() => null)
              );
            }
            if (postTestTasks.length > 0) {
              await Promise.allSettled(postTestTasks);
            }
            const mergedLogs = await loadMergedRecentWhatsappLogs(false);
            res.writeHead(testResult.sent ? 200 : 400, waHeaders);
            res.end(JSON.stringify({
              success: Boolean(testResult.sent),
              result: testResult,
              autoSyncedToCloud: shouldAutoSyncTestedSettings,
              recentLogs: mergedLogs
            }));
            return;
          }

          const defaults = fast2smsWhatsapp.buildDefaultWhatsappAutomationSettings();
          const prev = await getLiveWhatsappAutomationSettings(true);
          const incomingSettings = (payload && payload.settings && typeof payload.settings === 'object') ? { ...payload.settings } : { ...(payload || {}) };
          const isExplicitMasterOff = Boolean(payload && payload.explicitMasterToggle === true && incomingSettings.enabled === false);
          incomingSettings.masterPausedExplicitly = isExplicitMasterOff;
          const normalized = fast2smsWhatsapp.normalizeWhatsappAutomationSettings(incomingSettings, prev || defaults, { touchTimestamp: true });
          const hasAnyActiveConfiguredStage = Object.values(normalized.templates || {}).some(
            (t) => t && t.enabled && String(t.messageId || '').trim()
          );
          if (hasAnyActiveConfiguredStage && !normalized.enabled && !isExplicitMasterOff) {
            normalized.enabled = true;
            normalized.masterPausedExplicitly = false;
          }
          // AWAIT BOTH catalogStore/whatsapp_automation AND settings/whatsapp_automation so Vercel serverless never drops the mirror write!
          const [writeRes, secWriteRes] = await Promise.all([
            writeCatalogDocAndLocal('whatsapp_automation', waFile, normalized),
            nutrolixCore.firestorePatchBothDbs('settings/whatsapp_automation', {
              key: 'whatsapp_automation',
              dataJson: JSON.stringify(normalized),
              updatedAt: normalized.updatedAt,
              updatedAtMillis: normalized.updatedAtMillis || Date.now()
            }).catch(() => ({ anySuccess: false }))
          ]);
          const mergedLogs = await loadMergedRecentWhatsappLogs(false);
          res.writeHead(200, waHeaders);
          res.end(JSON.stringify({
            success: true,
            persistedToCloud: Boolean((writeRes && writeRes.persistedToCloud) || (secWriteRes && secWriteRes.anySuccess)),
            savedAt: normalized.updatedAt,
            settings: normalized,
            apiKeyConfigured: Boolean(String(process.env.FAST2SMS_API_KEY || '').trim()),
            recentLogs: mergedLogs
          }));
        } catch (err) {
          res.writeHead(err.statusCode || 400, waHeaders);
          res.end(JSON.stringify({ success: false, error: err.message || 'Unable to process WhatsApp automation request.' }));
        }
      });
      return;
    }
  }

  // Admin On-Demand & Status Endpoint for Automatic Live AWB Shipment Sync
  if (reqPath === '/api/admin/sync-live-shipments') {
    const reqOrigin = String(req.headers.origin || '').trim();
    const allowedOrigin = (
      reqOrigin === 'https://nutrolix.in' ||
      reqOrigin === 'https://www.nutrolix.in' ||
      reqOrigin === 'https://nutrolixweb.vercel.app' ||
      reqOrigin === 'https://appassets.androidplatform.net' ||
      reqOrigin === 'https://localhost' ||
      reqOrigin === 'capacitor://localhost' ||
      reqOrigin === 'null' ||
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(reqOrigin) ||
      /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(reqOrigin) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)
    ) ? reqOrigin : 'https://nutrolix.in';
    try { res.removeHeader('Access-Control-Allow-Origin'); } catch (_) {}
    const syncHeaders = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': allowedOrigin,
      'Vary': 'Origin',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    };

    const verifySyncAdmin = async () => {
      const headerAdminToken = req.headers['x-nutrolix-admin-token'] || '';
      const authHeader = req.headers['authorization'] || '';
      let authorizedAdmin = nutrolixCore.verifyAdminSessionToken(headerAdminToken || authHeader);
      if (!authorizedAdmin && authHeader) {
        const decodedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
        if (decodedUser && decodedUser.uid) {
          if (decodedUser.email === 'nutrolix.in@gmail.com') {
            authorizedAdmin = { email: decodedUser.email, role: 'ADMIN' };
          } else {
            const adminDoc = await nutrolixCore.firestoreGetFirstAvailable(`admins/${decodedUser.uid}`);
            if (adminDoc && (adminDoc.role === 'admin' || adminDoc.isAdmin === true)) {
              authorizedAdmin = { email: decodedUser.email || decodedUser.uid, role: 'ADMIN' };
            }
          }
        }
      }
      return authorizedAdmin;
    };

    if (req.method === 'GET' || req.method === 'POST') {
      try {
        const authorizedAdmin = await verifySyncAdmin();
        if (!authorizedAdmin) {
          res.writeHead(401, syncHeaders);
          res.end(JSON.stringify({ success: false, error: 'Admin authorization required.' }));
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, syncHeaders);
          res.end(JSON.stringify({ success: true, status: liveShipmentSync.getLiveSyncStatus() }));
          return;
        }
        const summary = await liveShipmentSync.syncAllActiveAwbOrders(getLiveShipmentSyncDeps(), { force: true });
        res.writeHead(200, syncHeaders);
        res.end(JSON.stringify({ success: true, summary }));
      } catch (err) {
        res.writeHead(500, syncHeaders);
        res.end(JSON.stringify({ success: false, error: err.message || 'Live shipment sync failed.' }));
      }
      return;
    }
  }

  // Registered Customers & Users (Firestore-backed + Non-clobbering merge)
  if (reqPath === '/api/users') {
    if (req.method === 'GET') {
      const forceFresh = String((parsedUrl.query && parsedUrl.query.fresh) || '') === '1';
      if (!forceFresh && Array.isArray(USERS_MEM_CACHE.val) && (Date.now() - USERS_MEM_CACHE.ts) < USERS_MEM_TTL_MS) {
        res.writeHead(200, NO_STORE_JSON_HEADERS);
        res.end(JSON.stringify(USERS_MEM_CACHE.val));
        return;
      }
      const ordersFile = path.join(PUBLIC_DIR, 'data', 'nutrition_orders.json');
      const usersFile = path.join(PUBLIC_DIR, 'data', 'users.json');
      const usersMap = {};

      const addUserRecord = (u) => {
        if (!u) return;
        const phone = normalizePhone(u.verifiedPhone || u.phone || u.whatsappNumber || (String(u.uid || '').startsWith('phone_') ? String(u.uid).slice(6) : ''));
        const key = nutrolixCore.canonicalCustomerUid(phone) || String(u.uid || u.id || u.email || '').trim();
        if (!key) return;
        const prev = usersMap[key] || {};
        usersMap[key] = {
          ...prev,
          ...u,
          uid: key,
          id: key,
          phone: phone || prev.phone || '',
          verifiedPhone: phone || prev.verifiedPhone || '',
          name: nutrolixCore.pickBestCustomerName(prev.name, u.name)
        };
      };

      const savedUsers = safeReadJson(usersFile, []);
      if (Array.isArray(savedUsers)) savedUsers.forEach(addUserRecord);

      try {
        const [defUsers, namedUsers] = await Promise.all([
          nutrolixCore.firestoreListAllDocuments('users', nutrolixCore.DEFAULT_DB_ID, 1000),
          nutrolixCore.firestoreListAllDocuments('users', nutrolixCore.NAMED_DB_ID, 1000)
        ]);
        for (const doc of [...defUsers.docs, ...namedUsers.docs]) {
          const clean = { ...doc };
          delete clean._docId;
          delete clean._docName;
          addUserRecord(clean);
        }
      } catch (_) {}

      const orders = Array.isArray(ORDERS_MEM_CACHE.val) ? ORDERS_MEM_CACHE.val : safeReadJson(ordersFile, []);
      if (Array.isArray(orders)) {
        orders.forEach(o => {
          const phone = customerSync.extractOrderPhone(o);
          const email = customerSync.extractOrderEmail(o);
          const name = nutrolixCore.pickBestCustomerName(o.customer && o.customer.name, o.customerName);
          const key = nutrolixCore.canonicalCustomerUid(phone) || String(o.uid || email || '').trim();
          if (key) {
            const addr = o.deliveryAddress && typeof o.deliveryAddress === 'object'
              ? `${o.deliveryAddress.address1 || ''}, ${o.deliveryAddress.city || ''} - ${o.deliveryAddress.pincode || ''}`
              : (o.address || '');
            if (!usersMap[key]) {
              usersMap[key] = {
                id: key,
                uid: key,
                name,
                phone: phone || '',
                email: email || '',
                lastAddress: addr,
                totalOrders: 1,
                totalSpend: Number(o.grandTotal || o.total || o.amount || 0),
                updatedAt: o.createdAt || new Date().toISOString()
              };
            } else {
              usersMap[key].totalOrders = (usersMap[key].totalOrders || 0) + 1;
              usersMap[key].totalSpend = (usersMap[key].totalSpend || 0) + Number(o.grandTotal || o.total || o.amount || 0);
              usersMap[key].name = nutrolixCore.pickBestCustomerName(usersMap[key].name, name);
              if (addr) usersMap[key].lastAddress = addr;
            }
          }
        });
      }

      const userList = Object.values(usersMap);
      if (userList.length > 0 || !nutrolixCore.isFirestoreQuotaExhausted()) {
        USERS_MEM_CACHE.val = userList;
        USERS_MEM_CACHE.ts = Date.now();
      }
      res.writeHead(200, NO_STORE_JSON_HEADERS);
      res.end(JSON.stringify(userList));
      return;
    } else if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const user = JSON.parse(body || '{}');
          const usersFile = path.join(PUBLIC_DIR, 'data', 'users.json');
          let savedUsers = safeReadJson(usersFile, []);
          if (!Array.isArray(savedUsers)) savedUsers = [];
          const cleanPhone = normalizePhone(user.verifiedPhone || user.phone || user.whatsappNumber || (String(user.uid || '').startsWith('phone_') ? String(user.uid).slice(6) : ''));
          const key = nutrolixCore.canonicalCustomerUid(cleanPhone) || String(user.uid || user.id || normalizeEmail(user.email) || '').trim();
          if (key) {
            const existingFs = await nutrolixCore.firestoreGetFirstAvailable(`users/${key}`);
            const idx = savedUsers.findIndex(u =>
              (u.uid && u.uid === key) ||
              (cleanPhone && normalizePhone(u.phone || u.verifiedPhone) === cleanPhone) ||
              (u.email && user.email && normalizeEmail(u.email) === normalizeEmail(user.email)) ||
              (u.id === key)
            );
            const existingLocal = idx >= 0 ? savedUsers[idx] : {};
            const mergedUser = {
              ...(existingFs || {}),
              ...existingLocal,
              ...user,
              id: key,
              uid: key,
              phone: cleanPhone || existingLocal.phone || (existingFs && existingFs.phone) || '',
              verifiedPhone: cleanPhone || existingLocal.verifiedPhone || (existingFs && existingFs.verifiedPhone) || '',
              name: nutrolixCore.pickBestCustomerName(user.name, existingFs && existingFs.name, existingLocal.name),
              updatedAt: new Date().toISOString(),
              updatedAtMillis: Date.now()
            };
            delete mergedUser._docId;
            delete mergedUser._docName;

            if (idx >= 0) savedUsers[idx] = mergedUser;
            else savedUsers.unshift(mergedUser);
            safeWriteJson(usersFile, savedUsers);

            await nutrolixCore.firestorePatchBothDbs(`users/${key}`, mergedUser);
            invalidateUsersCache();

            res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ success: true, user: mergedUser }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: true, user }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: err.message }));
        }
      });
      return;
    }
  }

  // Saved Delivery Addresses API (Dual-DB Permanent Save / Set Default / Delete)
  if (
    req.method === 'POST' &&
    (reqPath === '/api/users/addresses/save' ||
      reqPath === '/api/users/addresses/delete' ||
      reqPath === '/api/users/addresses/default' ||
      reqPath === '/api/users/addresses/list')
  ) {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const authHeader = req.headers['authorization'] || '';
        let verifiedUser = null;
        if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
          verifiedUser = await nutrolixCore.verifyFirebaseIdToken(authHeader, __dirname);
          if (!verifiedUser || !verifiedUser.uid) {
            res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ success: false, error: 'Invalid Firebase authentication token.' }));
            return;
          }
        }

        const rawUid = String((verifiedUser && verifiedUser.uid) || payload.uid || '').trim();
        const derivedPhone = normalizePhone(
          (verifiedUser && (verifiedUser.phoneNumber || (String(verifiedUser.uid || '').startsWith('phone_') ? String(verifiedUser.uid).slice(6) : ''))) ||
          payload.phone ||
          (rawUid.startsWith('phone_') ? rawUid.slice(6) : '')
        );
        const canonicalUid = nutrolixCore.canonicalCustomerUid(derivedPhone) || rawUid;

        if (!canonicalUid || (!verifiedUser && !(rawUid.startsWith('phone_') && nutrolixCore.isValidIndianMobile(derivedPhone)))) {
          res.writeHead(401, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ success: false, error: 'Verified customer session is required.' }));
          return;
        }

        let result;
        if (reqPath === '/api/users/addresses/save') {
          result = await customerSync.saveCustomerAddressRecord({
            uid: canonicalUid,
            phone: derivedPhone,
            address: payload.address || {}
          });
        } else if (reqPath === '/api/users/addresses/default') {
          result = await customerSync.setDefaultCustomerAddressRecord({
            uid: canonicalUid,
            phone: derivedPhone,
            addressId: payload.addressId || payload.id || ''
          });
        } else if (reqPath === '/api/users/addresses/delete') {
          result = await customerSync.deleteCustomerAddressRecord({
            uid: canonicalUid,
            phone: derivedPhone,
            addressId: payload.addressId || payload.id || '',
            addressKey: payload.addressKey || ''
          });
        } else {
          const addresses = await customerSync.listCanonicalAddresses(canonicalUid);
          result = { success: true, uid: canonicalUid, addresses };
        }

        // Keep local users.json cache in sync on empty/update so it never resurrects stale addresses
        try {
          const usersFile = path.join(PUBLIC_DIR, 'data', 'users.json');
          const savedUsers = safeReadJson(usersFile, []);
          if (Array.isArray(savedUsers)) {
            const idx = savedUsers.findIndex((u) => u && (u.uid === canonicalUid || u.id === canonicalUid));
            if (idx >= 0) {
              if (Array.isArray(result.addresses) && result.addresses.length === 0) {
                savedUsers[idx].defaultAddress = '';
                savedUsers[idx].address1 = '';
                savedUsers[idx].currentAddress = '';
                savedUsers[idx].lastAddress = '';
                savedUsers[idx].city = '';
                savedUsers[idx].state = '';
                savedUsers[idx].pincode = '';
                savedUsers[idx].addressesCleared = true;
              } else if (Array.isArray(result.addresses) && result.addresses.length > 0) {
                const def = result.addresses.find((a) => a.isDefault) || result.addresses[0];
                savedUsers[idx].defaultAddress = def.street || def.address1 || '';
                savedUsers[idx].address1 = def.street || def.address1 || '';
                savedUsers[idx].city = def.city || '';
                savedUsers[idx].state = def.state || '';
                savedUsers[idx].pincode = def.pincode || '';
                savedUsers[idx].addressesCleared = false;
              }
              safeWriteJson(usersFile, savedUsers);
            }
          }
        } catch (_) {}

        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ...result, uid: canonicalUid }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // -------------------------------------------------------------
  // STATIC FILE SERVING, CLEAN SEO ROUTING & SSR METADATA INJECTION
  // -------------------------------------------------------------
  // Safety guard: Any unhandled API route must NEVER return HTML fallback
  if (reqPath.startsWith('/api/')) {
    res.writeHead(404, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'X-Robots-Tag': 'noindex, nofollow'
    });
    res.end(JSON.stringify({ error: `API route not found: ${reqPath}`, success: false }));
    return;
  }

  // Return 410 Gone for obsolete legacy WordPress / old-CMS endpoints
  if (nutrolixSeo.isGone410Path(reqPath)) {
    const goneHtml = nutrolixSeo.build404Html(reqPath).replace('404 • Page Not Found', '410 • Permanently Removed');
    sendCompressedResponse(req, res, 410, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': 'public, max-age=3600'
    }, goneHtml);
    return;
  }

  // Permanent 301 redirects for legacy URLs, .html duplicates, and trailing slashes
  const redirectTarget = nutrolixSeo.getPermanentRedirectTarget(reqPath, parsedUrl.search || '');
  if (redirectTarget) {
    res.writeHead(301, {
      'Location': redirectTarget,
      'Cache-Control': 'public, max-age=3600'
    });
    res.end();
    return;
  }

  // Helper to serve SSR SEO-enhanced HTML
  const serveEnhancedHtml = (htmlFilePath, seoOptions, extraHeaders = {}, statusCode = 200) => {
    fs.readFile(htmlFilePath, 'utf8', (readErr, rawHtml) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Internal Server Error');
        return;
      }
      const finalHtml = seoOptions ? nutrolixSeo.injectSeoIntoHtml(rawHtml, seoOptions) : rawHtml;
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=0, s-maxage=60, stale-while-revalidate=300',
        'Access-Control-Allow-Origin': '*',
        ...extraHeaders
      };
      sendCompressedResponse(req, res, statusCode, headers, finalHtml);
    });
  };

  // Dynamic Product Detail Routes: /products/<slug>, /product?id=<id>, /product.html?id=<id>
  if (reqPath.startsWith('/products/') || reqPath === '/product' || reqPath === '/product.html' || reqPath.startsWith('/product/')) {
    const rawSlug = reqPath.startsWith('/products/')
      ? reqPath.slice('/products/'.length).replace(/\/+$/, '')
      : (reqPath.startsWith('/product/')
        ? reqPath.slice('/product/'.length).replace(/\/+$/, '')
        : String(parsedUrl.query.slug || parsedUrl.query.id || '').trim());

    const [products, seoSettings] = await Promise.all([
      getLiveProductsForSeo(),
      getLiveSeoSettings()
    ]);

    const matchedProduct = rawSlug ? nutrolixSeo.findProductBySlugOrId(products, rawSlug) : null;
    if (reqPath.startsWith('/products/') && !matchedProduct) {
      sendCompressedResponse(req, res, 404, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'no-cache'
      }, nutrolixSeo.build404Html(reqPath));
      return;
    }

    const activeProd = matchedProduct || products.find((p) => !nutrolixSeo.isTestOrPlaceholderProduct(p)) || products[0] || null;
    const prodSlug = activeProd ? nutrolixSeo.getProductSlug(activeProd) : '';
    const canonicalUrl = prodSlug ? `${nutrolixSeo.SITE_ORIGIN}/products/${prodSlug}` : `${nutrolixSeo.SITE_ORIGIN}/shop`;
    const prodTitle = activeProd
      ? `${activeProd.name || activeProd.title} | Buy Online – Nutrolix`
      : 'Functional Nutrition Products – Nutrolix';
    const prodDesc = activeProd
      ? nutrolixSeo.truncateText(activeProd.description || activeProd.tagline || `${activeProd.name} by Nutrolix`, 160)
      : nutrolixSeo.DEFAULT_PAGE_SEO['/shop'].description;
    const prodImg = activeProd && Array.isArray(activeProd.images) && activeProd.images[0]
      ? nutrolixSeo.toAbsoluteUrl(activeProd.images[0])
      : nutrolixSeo.DEFAULT_OG_IMAGE;

    const relatedProds = products
      .filter((p) => p && activeProd && p.id !== activeProd.id && !nutrolixSeo.isTestOrPlaceholderProduct(p))
      .slice(0, 4);

    const schemas = [
      nutrolixSeo.buildBreadcrumbSchema([
        { name: 'Home', url: `${nutrolixSeo.SITE_ORIGIN}/` },
        { name: 'Shop', url: `${nutrolixSeo.SITE_ORIGIN}/shop` },
        ...(activeProd ? [{ name: activeProd.name || activeProd.title, url: canonicalUrl }] : [])
      ])
    ];
    if (activeProd) {
      schemas.push(nutrolixSeo.buildProductSchema(activeProd, canonicalUrl));
    }

    serveEnhancedHtml(path.join(PUBLIC_DIR, 'product.html'), {
      title: prodTitle,
      description: prodDesc,
      canonicalUrl,
      ogType: 'product',
      ogImage: prodImg,
      seoSettings,
      schemas,
      ssrNoscriptHtml: activeProd ? nutrolixSeo.buildProductSsrNoscript(activeProd, relatedProds) : '',
      rewriteNestedPaths: reqPath.startsWith('/products/') || reqPath.startsWith('/product/')
    });
    return;
  }

  // Dynamic Blog Article Routes: /blog/<slug>, /blogs/<slug>, /article/<slug>, /article?slug=..., /article.html?slug=...
  if (
    reqPath.startsWith('/blog/') ||
    reqPath.startsWith('/blogs/') ||
    reqPath.startsWith('/article/') ||
    reqPath === '/article' ||
    reqPath === '/article.html'
  ) {
    let rawSlug = '';
    if (reqPath.startsWith('/blog/')) rawSlug = reqPath.slice('/blog/'.length);
    else if (reqPath.startsWith('/blogs/')) rawSlug = reqPath.slice('/blogs/'.length);
    else if (reqPath.startsWith('/article/')) rawSlug = reqPath.slice('/article/'.length);
    else rawSlug = String(parsedUrl.query.slug || parsedUrl.query.id || '');
    rawSlug = rawSlug.replace(/\/+$/, '').trim();

    const [blogs, seoSettings] = await Promise.all([
      getLiveBlogsForSeo(),
      getLiveSeoSettings()
    ]);

    const matchedBlog = rawSlug ? nutrolixSeo.findBlogBySlugOrId(blogs, rawSlug) : null;
    if (rawSlug && !matchedBlog) {
      sendCompressedResponse(req, res, 404, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'no-cache'
      }, nutrolixSeo.build404Html(reqPath));
      return;
    }

    const activeBlog = matchedBlog || blogs[0] || null;
    const blogSlug = activeBlog ? nutrolixSeo.getBlogSlug(activeBlog) : '';
    const canonicalUrl = blogSlug ? `${nutrolixSeo.SITE_ORIGIN}/blog/${blogSlug}` : `${nutrolixSeo.SITE_ORIGIN}/blogs`;
    const blogTitle = activeBlog
      ? `${activeBlog.seoTitle || activeBlog.title} | Nutrolix Nutrition Blog`
      : nutrolixSeo.DEFAULT_PAGE_SEO['/blogs'].title;
    const blogDesc = activeBlog
      ? nutrolixSeo.truncateText(activeBlog.seoDescription || activeBlog.excerpt || activeBlog.title, 160)
      : nutrolixSeo.DEFAULT_PAGE_SEO['/blogs'].description;
    const blogImg = activeBlog && activeBlog.image
      ? nutrolixSeo.toAbsoluteUrl(activeBlog.image)
      : nutrolixSeo.DEFAULT_OG_IMAGE;

    const relatedBlogs = blogs.filter((b) => b && activeBlog && b.id !== activeBlog.id).slice(0, 3);
    const schemas = [
      nutrolixSeo.buildBreadcrumbSchema([
        { name: 'Home', url: `${nutrolixSeo.SITE_ORIGIN}/` },
        { name: 'Blogs', url: `${nutrolixSeo.SITE_ORIGIN}/blogs` },
        ...(activeBlog ? [{ name: activeBlog.title, url: canonicalUrl }] : [])
      ])
    ];
    if (activeBlog) {
      schemas.push(nutrolixSeo.buildArticleSchema(activeBlog, canonicalUrl));
    }

    serveEnhancedHtml(path.join(PUBLIC_DIR, 'article.html'), {
      title: blogTitle,
      description: blogDesc,
      canonicalUrl,
      ogType: 'article',
      ogImage: blogImg,
      seoSettings,
      schemas,
      ssrNoscriptHtml: activeBlog ? nutrolixSeo.buildBlogSsrNoscript(activeBlog, relatedBlogs) : '',
      rewriteNestedPaths: reqPath.startsWith('/blog/') || reqPath.startsWith('/blogs/') || reqPath.startsWith('/article/')
    });
    return;
  }

  // Known Public Indexable Pages (SSR SEO metadata + Schema + Admin overrides)
  const PUBLIC_HTML_ROUTE_MAP = {
    '/': 'index.html',
    '/shop': 'shop.html',
    '/food': 'food.html',
    '/smart-food-kitchen': 'smart-food-kitchen.html',
    '/blogs': 'blogs.html',
    '/about': 'about.html',
    '/contact': 'contact.html',
    '/join-us': 'join-us.html',
    '/join-us.html': 'join-us.html',
    '/faqs': 'faqs.html',
    '/privacy': 'privacy.html',
    '/terms': 'terms.html',
    '/refund': 'refund.html',
    '/shipping': 'shipping.html',
    '/cancellation': 'cancellation.html'
  };

  if (PUBLIC_HTML_ROUTE_MAP[reqPath]) {
    const htmlFile = path.join(PUBLIC_DIR, PUBLIC_HTML_ROUTE_MAP[reqPath]);
    const seoSettings = await getLiveSeoSettings();
    const pageMeta = (seoSettings.pages && seoSettings.pages[reqPath]) || nutrolixSeo.DEFAULT_PAGE_SEO[reqPath] || {};
    const canonicalUrl = reqPath === '/' ? `${nutrolixSeo.SITE_ORIGIN}/` : `${nutrolixSeo.SITE_ORIGIN}${reqPath}`;
    const schemas = [];

    if (reqPath === '/') {
      schemas.push(nutrolixSeo.buildOrganizationSchema(seoSettings));
      schemas.push(nutrolixSeo.buildWebSiteSchema());
    } else {
      schemas.push(nutrolixSeo.buildBreadcrumbSchema([
        { name: 'Home', url: `${nutrolixSeo.SITE_ORIGIN}/` },
        { name: pageMeta.breadcrumb || nutrolixSeo.DEFAULT_PAGE_SEO[reqPath]?.breadcrumb || 'Nutrolix', url: canonicalUrl }
      ]));
      if (reqPath === '/smart-food-kitchen' || reqPath === '/contact' || reqPath === '/food') {
        schemas.push(nutrolixSeo.buildLocalBusinessSchema(seoSettings));
      }
      if (reqPath === '/faqs') {
        schemas.push(nutrolixSeo.buildFaqSchema());
      }
      if (reqPath === '/about') {
        schemas.push(nutrolixSeo.buildOrganizationSchema(seoSettings));
      }
    }

    serveEnhancedHtml(htmlFile, {
      title: pageMeta.title || nutrolixSeo.DEFAULT_PAGE_SEO[reqPath]?.title,
      description: pageMeta.description || nutrolixSeo.DEFAULT_PAGE_SEO[reqPath]?.description,
      canonicalUrl,
      ogType: 'website',
      ogImage: seoSettings.defaultOgImage || nutrolixSeo.DEFAULT_OG_IMAGE,
      seoSettings,
      schemas
    });
    return;
  }

  // White-Label Branded Shipment Tracking Routes: /track, /track/<ORDER_ID_OR_AWB>, /tracking
  if (reqPath === '/track' || reqPath === '/track.html' || reqPath === '/tracking' || reqPath.startsWith('/track/') || reqPath.startsWith('/tracking/')) {
    const htmlFile = path.join(PUBLIC_DIR, 'track.html');
    const seoSettings = await getLiveSeoSettings();
    serveEnhancedHtml(htmlFile, {
      title: 'Track Your Order – Nutrolix | Live Shipment Tracking',
      robots: 'noindex, nofollow',
      canonicalUrl: `${nutrolixSeo.SITE_ORIGIN}/track`,
      seoSettings,
      rewriteNestedPaths: reqPath.startsWith('/track/') || reqPath.startsWith('/tracking/')
    }, { 'X-Robots-Tag': 'noindex, nofollow' });
    return;
  }

  // Known Private / Transactional Routes (strictly noindex, nofollow)
  const PRIVATE_HTML_ROUTE_MAP = {
    '/admin': 'admin.html',
    '/admin.html': 'admin.html',
    '/cart': 'cart.html',
    '/cart.html': 'cart.html',
    '/checkout': 'cart.html',
    '/orders': 'orders.html',
    '/orders.html': 'orders.html',
    '/account': 'account.html',
    '/account.html': 'account.html',
    '/wishlist': 'account.html',
    '/download': 'download.html',
    '/download.html': 'download.html',
    '/delete-account': 'delete-account.html',
    '/delete-account.html': 'delete-account.html'
  };

  if (PRIVATE_HTML_ROUTE_MAP[reqPath]) {
    const htmlFile = path.join(PUBLIC_DIR, PRIVATE_HTML_ROUTE_MAP[reqPath]);
    const seoSettings = await getLiveSeoSettings();
    const canonicalClean = reqPath.replace(/\.html$/i, '');
    serveEnhancedHtml(htmlFile, {
      robots: 'noindex, nofollow',
      canonicalUrl: `${nutrolixSeo.SITE_ORIGIN}${canonicalClean}`,
      seoSettings
    }, { 'X-Robots-Tag': 'noindex, nofollow' });
    return;
  }

  if (reqPath === '/firebase-messaging-sw.js') {
    reqPath = '/sw.js';
  }

  // Check if root-level legacy blog slug (e.g. /science-high-protein-atta) -> 301 to /blog/<slug>
  if (!path.extname(reqPath) && reqPath.length > 1) {
    const cleanRootSlug = reqPath.replace(/^\/+/, '');
    if (!cleanRootSlug.includes('/')) {
      const blogs = await getLiveBlogsForSeo();
      const matchedLegacyBlog = nutrolixSeo.findBlogBySlugOrId(blogs, cleanRootSlug);
      if (matchedLegacyBlog) {
        res.writeHead(301, {
          'Location': `/blog/${nutrolixSeo.getBlogSlug(matchedLegacyBlog)}`,
          'Cache-Control': 'public, max-age=3600'
        });
        res.end();
        return;
      }
    }
  }

  let filePath = path.join(PUBLIC_DIR, reqPath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // Proper HTTP 404 (eliminates Google soft-404 issues!)
      sendCompressedResponse(req, res, 404, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'no-cache'
      }, nutrolixSeo.build404Html(reqPath));
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = path.basename(filePath) === 'manifest.json'
      ? 'application/manifest+json; charset=utf-8'
      : (MIME_TYPES[ext] || 'application/octet-stream');

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Internal Server Error');
        return;
      }

      const isImmutableAsset = /\.(png|jpg|jpeg|webp|svg|ico|gif|woff2|woff)$/i.test(ext);
      const isStaticCode = /\.(js|css)$/i.test(ext) && path.basename(filePath) !== 'sw.js';
      const cacheControl = isImmutableAsset
        ? 'public, max-age=31536000, immutable'
        : (isStaticCode ? 'public, max-age=86400, stale-while-revalidate=604800' : 'no-cache, no-store, must-revalidate');

      const headers = {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        'Access-Control-Allow-Origin': '*'
      };
      if (path.basename(filePath) === 'sw.js') {
        headers['Service-Worker-Allowed'] = '/';
      }
      if (ext === '.apk' || ext === '.dat' || ext === '.zip') {
        const downloadName = ext === '.dat' ? path.basename(filePath).replace(/\.dat$/, '') : path.basename(filePath);
        headers['Content-Disposition'] = `attachment; filename="${downloadName}"`;
      }
      sendCompressedResponse(req, res, 200, headers, content);
    });
  });
});

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Nutrolix Web & AI Server active on http://0.0.0.0:${PORT}`);
    // Automatic background live courier tracker (syncs active AWB orders every 15 min — quota-safe)
    const runScheduledLiveTrackingSync = () => {
      liveShipmentSync.syncAllActiveAwbOrders(getLiveShipmentSyncDeps(), { force: false })
        .then((sum) => {
          if (sum && !sum.skipped && sum.updated > 0) {
            console.log(`[LiveTrackSync] Checked ${sum.checked} AWB orders -> ${sum.updated} updated, ${sum.whatsappSent} WhatsApp sent.`);
          }
        })
        .catch(() => {});
    };
    const bootTimer = setTimeout(runScheduledLiveTrackingSync, 60 * 1000);
    if (bootTimer.unref) bootTimer.unref();
    const pollTimer = setInterval(runScheduledLiveTrackingSync, 15 * 60 * 1000);
    if (pollTimer.unref) pollTimer.unref();
  });
}

module.exports = server;
