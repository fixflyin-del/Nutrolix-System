// Nutrolix Cryptographically Signed Tracking Slug Utility
// Maps each order to a unique, tamper-proof URL-safe tracking_slug (ntx1-<b64urlOrderId>-<hmac12>)
// Prevents URL tampering / enumeration while remaining O(1) verifiable across serverless cold starts.

const crypto = require('crypto');

function getTrackingHmacSecret() {
  const candidates = [
    process.env.NUTROLIX_TRACKING_SECRET,
    process.env.NUTROLIX_ADMIN_SECRET,
    process.env.ADMIN_PASSWORD,
    process.env.PAYU_SALT,
    process.env.FIREBASE_PRIVATE_KEY,
    process.env.FAST2SMS_API_KEY
  ];
  for (const c of candidates) {
    const val = String(c || '').trim();
    if (val && val.length >= 6) {
      return crypto.createHash('sha256').update(`nutrolix_track_v1:${val}`).digest('hex');
    }
  }
  return crypto.createHash('sha256').update('nutrolix_track_v1:nutrolix.in_default_key').digest('hex');
}

function toBase64Url(str) {
  return Buffer.from(String(str || ''), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(b64u) {
  const clean = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
  return Buffer.from(clean + pad, 'base64').toString('utf8');
}

function signOrderIdPayload(encodedOrderId) {
  return crypto
    .createHmac('sha256', getTrackingHmacSecret())
    .update(String(encodedOrderId || ''))
    .digest('hex')
    .slice(0, 14);
}

/**
 * Generates a unique, deterministic, tamper-proof tracking_slug for an orderId.
 * Format: ntx1-<base64url(orderId)>-<14hexHmac>
 */
function generateSignedTrackingSlug(orderId) {
  const cleanId = String(orderId || '').trim();
  if (!cleanId) return '';
  const payload = toBase64Url(cleanId);
  const sig = signOrderIdPayload(payload);
  return `ntx1-${payload}-${sig}`;
}

function isSignedTrackingSlugFormat(raw) {
  const s = String(raw || '').trim();
  return /^ntx1-[A-Za-z0-9_-]{4,96}-[a-f0-9]{10,20}$/i.test(s) || /^ntx1-/i.test(s);
}

/**
 * Verifies a signed tracking slug.
 * Returns:
 *   { isSignedFormat: boolean, valid: boolean, orderId: string, error?: string }
 */
function verifySignedTrackingSlug(rawSlug) {
  const s = String(rawSlug || '').trim();
  if (!/^ntx1-/i.test(s)) {
    return { isSignedFormat: false, valid: false, orderId: '' };
  }
  const match = /^ntx1-([A-Za-z0-9_-]{4,96})-([a-f0-9]{14})$/i.exec(s);
  if (!match) {
    return {
      isSignedFormat: true,
      valid: false,
      orderId: '',
      error: 'Invalid or tampered tracking link.'
    };
  }
  const payload = match[1];
  const providedSig = match[2].toLowerCase();
  const expectedSig = signOrderIdPayload(payload);

  try {
    const a = Buffer.from(providedSig, 'hex');
    const b = Buffer.from(expectedSig, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return {
        isSignedFormat: true,
        valid: false,
        orderId: '',
        error: 'Tracking link verification failed. Please open the original link from your Nutrolix WhatsApp message.'
      };
    }
    const decodedOrderId = fromBase64Url(payload).trim();
    if (!decodedOrderId || !/^[A-Za-z0-9_.-]{3,64}$/.test(decodedOrderId)) {
      return {
        isSignedFormat: true,
        valid: false,
        orderId: '',
        error: 'Invalid tracking reference.'
      };
    }
    return {
      isSignedFormat: true,
      valid: true,
      orderId: decodedOrderId
    };
  } catch (_) {
    return {
      isSignedFormat: true,
      valid: false,
      orderId: '',
      error: 'Invalid tracking link.'
    };
  }
}

/**
 * Normalizes messy URLs / query params from WhatsApp buttons or manual input.
 * Handles:
 *  - "ntx1-..."
 *  - "https://nutrolix.in/track/ntx1-..."
 *  - "#ORD-967450"
 *  - "ORD-967450/"
 *  - encoded "%23ORD-967450"
 */
function extractCleanTrackingQuery(rawInput) {
  let s = String(rawInput || '').trim();
  if (!s) return '';
  try {
    // Decode up to 2 times in case WhatsApp/redirect double-encoded the slug
    for (let i = 0; i < 2; i++) {
      if (/%[0-9A-Fa-f]{2}/.test(s)) {
        const decoded = decodeURIComponent(s);
        if (decoded === s) break;
        s = decoded;
      }
    }
  } catch (_) {}

  s = s.trim();

  // If a full URL was accidentally pasted or passed into /track/<fullUrl>, extract the tail segment
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      const qVal = parsed.searchParams.get('slug') ||
        parsed.searchParams.get('token') ||
        parsed.searchParams.get('orderId') ||
        parsed.searchParams.get('id') ||
        parsed.searchParams.get('awb');
      if (qVal) {
        s = String(qVal).trim();
      } else {
        const parts = parsed.pathname.split('/').filter(Boolean);
        if (parts.length > 0) s = parts[parts.length - 1];
      }
    } catch (_) {}
  }

  // Strip leading hash (#ORD-123 -> ORD-123), trailing slashes, and query/fragment suffixes
  s = s.split('?')[0].split('#').filter(Boolean).pop() || s;
  s = s.replace(/^#+/, '').replace(/\/+$/, '').trim();
  return s;
}

/**
 * Ensures an order object carries a valid unique trackingSlug.
 */
function ensureOrderTrackingSlug(order) {
  if (!order || typeof order !== 'object') return '';
  const existing = String(order.trackingSlug || '').trim();
  if (existing && verifySignedTrackingSlug(existing).valid) {
    return existing;
  }
  const orderId = String(order.orderId || order.id || '').trim();
  if (!orderId) return '';
  return generateSignedTrackingSlug(orderId);
}

module.exports = {
  generateSignedTrackingSlug,
  verifySignedTrackingSlug,
  isSignedTrackingSlugFormat,
  extractCleanTrackingQuery,
  ensureOrderTrackingSlug
};
