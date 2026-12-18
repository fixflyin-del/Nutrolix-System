// Nutrolix Fast2SMS Automatic WhatsApp Business Order Update Module
// Uses server-side FAST2SMS_API_KEY (from environment/Secrets) — never hardcodes secrets.

const https = require('https');
const { URL } = require('url');
const trackingSlugUtil = require('./tracking-slug');

const WHATSAPP_STAGE_DEFINITIONS = [
  {
    key: 'order_confirmed',
    label: 'Order Confirmed',
    badge: 'Confirmed',
    description: 'Auto-sent when a COD order is placed or PayU online payment succeeds (or Admin marks Confirmed).',
    defaultVariables: '{customer_name}|{order_id}|{amount}',
    defaultButtonVariable: '{tracking_slug}'
  },
  {
    key: 'preparing',
    label: 'Preparing / Prepping',
    badge: 'Prepping',
    description: 'Auto-sent when Admin marks the order as Preparing / Processing.',
    defaultVariables: '{customer_name}|{order_id}',
    defaultButtonVariable: '{tracking_slug}'
  },
  {
    key: 'in_transit',
    label: 'In Transit / Shipped',
    badge: 'In Transit',
    description: 'Auto-sent when Admin marks the order as Packed / Dispatched / Shipped / In Transit.',
    defaultVariables: '{customer_name}|{order_id}|{courier}|{awb}',
    defaultButtonVariable: '{tracking_slug}'
  },
  {
    key: 'out_for_delivery',
    label: 'Out for Delivery',
    badge: 'Out for Delivery',
    description: 'Auto-sent when order is marked Out for Delivery.',
    defaultVariables: '{customer_name}|{order_id}|{courier}',
    defaultButtonVariable: '{tracking_slug}'
  },
  {
    key: 'delivered',
    label: 'Delivered (Prepaid / Paid)',
    badge: 'Delivered',
    description: 'Auto-sent when a paid/prepaid order is Delivered (or fallback if Delivered COD template is off).',
    defaultVariables: '{customer_name}|{order_id}',
    defaultButtonVariable: '{tracking_slug}'
  },
  {
    key: 'delivered_cod',
    label: 'Delivered (COD — Track + Pay Now)',
    badge: 'COD Pay',
    description: 'Auto-sent when an unpaid COD order is Delivered with a PayU / Payment Link. Body: {customer_name}|{order_id}|{amount_plain} (since template already has ₹). Buttons: {tracking_slug}|{pay_slug}.',
    defaultVariables: '{customer_name}|{order_id}|{amount_plain}',
    defaultButtonVariable: '{tracking_slug}|{pay_slug}'
  },
  {
    key: 'delivery_failed',
    label: 'Delivery Failed / Undelivered',
    badge: 'Delivery Failed',
    description: 'Auto-sent when live courier reports Delivery Failed, Undelivered (NDR), or RTO so customer can reschedule or contact support.',
    defaultVariables: '{customer_name}|{order_id}|{failure_reason}',
    defaultButtonVariable: '{tracking_slug}'
  },
  {
    key: 'cancelled',
    label: 'Order Cancelled',
    badge: 'Cancelled',
    description: 'Auto-sent when an order is Cancelled.',
    defaultVariables: '{customer_name}|{order_id}|{cancel_reason}',
    defaultButtonVariable: '{tracking_slug}'
  }
];

function buildDefaultWhatsappAutomationSettings() {
  const templates = {};
  for (const def of WHATSAPP_STAGE_DEFINITIONS) {
    templates[def.key] = {
      enabled: false,
      templateName: '',
      messageId: '',
      variables: def.defaultVariables,
      buttonVariable: def.defaultButtonVariable
    };
  }
  return {
    enabled: false,
    masterPausedExplicitly: false,
    phoneNumberId: '',
    apiEndpoint: 'https://www.fast2sms.com/dev/whatsapp',
    trackingBaseUrl: 'https://nutrolix.in/track',
    templates,
    updatedAt: ''
  };
}

function sanitizeEndpointUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'https://www.fast2sms.com/dev/whatsapp';
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:') return parsed.toString().replace(/\/+$/, '');
  } catch (_) {}
  return 'https://www.fast2sms.com/dev/whatsapp';
}

function sanitizeTrackingBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'https://nutrolix.in/track';
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString().replace(/\/+$/, '');
    }
  } catch (_) {}
  return 'https://nutrolix.in/track';
}

function normalizeDeliveredCodTemplateConfig(rawVars, rawBtnVar) {
  const varsStr = String(rawVars || '').trim();
  const btnStr = String(rawBtnVar || '').trim();
  const lowerVars = varsStr.toLowerCase();
  const lowerBtn = btnStr.toLowerCase();

  // If Admin explicitly placed all 5 slots (amount + tracking + pay) inside body variables in exact order, keep them intact
  const bodyHasAllFive =
    (lowerVars.includes('{amount_plain}') || lowerVars.includes('{amount}')) &&
    (lowerVars.includes('{tracking_slug}') || lowerVars.includes('{tracking_url}')) &&
    (lowerVars.includes('{pay_slug}') || lowerVars.includes('{pay_url}'));
  if (bodyHasAllFive) {
    return {
      variables: varsStr.replace(/\{amount\}/gi, '{amount_plain}'),
      buttonVariable: ''
    };
  }

  // Filter out misplaced URL/slug tokens from body variables so tracking_slug never lands in "Order Amount: ₹{{3}}"
  const slugTokens = new Set(['{tracking_slug}', '{tracking_url}', '{pay_slug}', '{pay_url}', '*', '{{1}}']);
  const bodyParts = varsStr
    .split('|')
    .map((p) => p.trim())
    .filter((p) => p && !slugTokens.has(p.toLowerCase()))
    .map((p) => p.replace(/\{amount\}/gi, '{amount_plain}'));

  if (bodyParts.length === 0) {
    bodyParts.push('{customer_name}', '{order_id}', '{amount_plain}');
  } else {
    if (!bodyParts.some((p) => /\{amount_plain\}|\{amount\}/i.test(p))) {
      bodyParts.push('{amount_plain}');
    }
    if (bodyParts.length === 2 && !bodyParts.some((p) => /\{order_id\}/i.test(p))) {
      bodyParts.splice(1, 0, '{order_id}');
    }
  }

  // Guarantee BOTH dynamic URL buttons are always populated: Button 1 = Track Order, Button 2 = Pay for COD
  let btnParts = (btnStr === '*' || btnStr === '{{1}}' || !btnStr)
    ? []
    : btnStr
        .split('|')
        .map((p) => p.trim())
        .filter((p) => p && p !== '*' && p !== '{{1}}');

  const hasTrackBtn = btnParts.some((p) => /\{tracking_slug\}|\{tracking_url\}/i.test(p));
  const hasPayBtn = btnParts.some((p) => /\{pay_slug\}|\{pay_url\}/i.test(p));
  if (!hasTrackBtn || !hasPayBtn) {
    btnParts = ['{tracking_slug}', '{pay_slug}'];
  } else if (lowerBtn.indexOf('{pay_slug}') < lowerBtn.indexOf('{tracking_slug}') && lowerBtn.includes('{pay_slug}') && lowerBtn.includes('{tracking_slug}')) {
    btnParts = ['{tracking_slug}', '{pay_slug}'];
  }

  return {
    variables: bodyParts.join('|'),
    buttonVariable: btnParts.join('|')
  };
}

function normalizeWhatsappAutomationSettings(raw = {}, prev = {}, opts = {}) {
  const defaults = buildDefaultWhatsappAutomationSettings();
  const base = (prev && typeof prev === 'object') ? prev : defaults;
  const incoming = (raw && typeof raw === 'object') ? raw : {};

  const prevTemplates = (base.templates && typeof base.templates === 'object') ? base.templates : {};
  const inTemplates = (incoming.templates && typeof incoming.templates === 'object') ? incoming.templates : {};

  const templates = {};
  for (const def of WHATSAPP_STAGE_DEFINITIONS) {
    const pTpl = prevTemplates[def.key] || defaults.templates[def.key];
    const iTpl = (inTemplates[def.key] && typeof inTemplates[def.key] === 'object') ? inTemplates[def.key] : {};
    const rawVars = String(iTpl.variables !== undefined ? iTpl.variables : (pTpl.variables !== undefined ? pTpl.variables : def.defaultVariables)).trim().slice(0, 400);
    const rawBtnVar = String(iTpl.buttonVariable !== undefined ? iTpl.buttonVariable : (pTpl.buttonVariable !== undefined ? pTpl.buttonVariable : def.defaultButtonVariable)).trim().slice(0, 200);
    let cleanVars = rawVars;
    let cleanBtnVar = (rawBtnVar === '*' || rawBtnVar === '{{1}}') ? def.defaultButtonVariable : rawBtnVar;
    if (def.key === 'delivered_cod') {
      const healedCod = normalizeDeliveredCodTemplateConfig(rawVars, rawBtnVar);
      cleanVars = healedCod.variables;
      cleanBtnVar = healedCod.buttonVariable;
    }
    templates[def.key] = {
      enabled: iTpl.enabled !== undefined ? Boolean(iTpl.enabled) : Boolean(pTpl.enabled),
      templateName: String(iTpl.templateName !== undefined ? iTpl.templateName : (pTpl.templateName || '')).trim().slice(0, 120),
      messageId: String(iTpl.messageId !== undefined ? iTpl.messageId : (pTpl.messageId || '')).trim().slice(0, 80),
      variables: cleanVars,
      buttonVariable: cleanBtnVar
    };
  }

  const preservedUpdatedAt = String(incoming.updatedAt || base.updatedAt || '').trim();
  const preservedUpdatedAtMs = Number(incoming.updatedAtMillis || base.updatedAtMillis || (preservedUpdatedAt ? Date.parse(preservedUpdatedAt) : 0)) || 0;
  const touchTs = Boolean(opts && opts.touchTimestamp);
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  const rawEnabled = incoming.enabled !== undefined ? Boolean(incoming.enabled) : Boolean(base.enabled);
  const explicitPause = incoming.masterPausedExplicitly !== undefined
    ? Boolean(incoming.masterPausedExplicitly)
    : (incoming.enabled === true ? false : Boolean(base.masterPausedExplicitly));
  const hasAnyActiveConfiguredStage = Object.values(templates).some(
    (t) => t && t.enabled && String(t.messageId || '').trim()
  );
  // If Admin configured & enabled stage templates and did NOT explicitly pause Master OFF, keep automation active!
  const effectiveEnabled = rawEnabled || (hasAnyActiveConfiguredStage && !explicitPause);

  return {
    enabled: effectiveEnabled,
    masterPausedExplicitly: explicitPause && !effectiveEnabled,
    phoneNumberId: String(incoming.phoneNumberId !== undefined ? incoming.phoneNumberId : (base.phoneNumberId || '')).trim().slice(0, 80),
    apiEndpoint: sanitizeEndpointUrl(incoming.apiEndpoint !== undefined ? incoming.apiEndpoint : base.apiEndpoint),
    trackingBaseUrl: sanitizeTrackingBaseUrl(incoming.trackingBaseUrl !== undefined ? incoming.trackingBaseUrl : base.trackingBaseUrl),
    templates,
    updatedAt: touchTs ? nowIso : preservedUpdatedAt,
    updatedAtMillis: touchTs ? nowMs : preservedUpdatedAtMs
  };
}

function mapOrderStatusToWhatsappStage(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!s) return '';
  if (s.includes('cancel') || s.includes('reject')) return 'cancelled';
  if (
    s.includes('delivery fail') ||
    s.includes('delivery_fail') ||
    s.includes('undeliver') ||
    s.includes('failed attempt') ||
    s.includes('ndr') ||
    /\brto\b/.test(s) ||
    s.includes('return to origin')
  ) {
    return 'delivery_failed';
  }
  if (s.includes('out for delivery') || s.includes('out_for_delivery') || s === 'ofd') return 'out_for_delivery';
  if (s.includes('deliver') || s.includes('complet')) return 'delivered';
  if (
    s.includes('transit') ||
    s.includes('in_transit') ||
    s.includes('ship') ||
    s.includes('dispatch') ||
    s.includes('packed') ||
    s.includes('ready')
  ) {
    return 'in_transit';
  }
  if (s.includes('prepar') || s.includes('prep') || s.includes('process') || s.includes('cook')) {
    return 'preparing';
  }
  if (s.includes('confirm') || s.includes('accept') || s.includes('placed') || s === 'new') {
    return 'order_confirmed';
  }
  return '';
}

function cleanIndianMobile(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) return digits;
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]\d{9}$/.test(digits.slice(2))) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0') && /^[6-9]\d{9}$/.test(digits.slice(1))) return digits.slice(1);
  return '';
}

function extractOrderMobile(order = {}, extra = {}) {
  const candidates = [
    extra && extra.customerPhone,
    extra && extra.mobile,
    extra && extra.phone,
    order && order.whatsappNumber,
    order && order.customerPhone,
    order && order.verifiedPhone,
    order && order.deliveryPhone,
    order && order.contactPhone,
    order && order.phone,
    order && order.mobile,
    order && order.customer && order.customer.whatsappNumber,
    order && order.customer && order.customer.verifiedPhone,
    order && order.customer && order.customer.phone,
    order && order.customer && order.customer.mobile,
    order && order.deliveryAddress && order.deliveryAddress.whatsappNumber,
    order && order.deliveryAddress && order.deliveryAddress.phone,
    order && order.deliveryAddress && order.deliveryAddress.recipientPhone,
    order && order.deliveryAddress && order.deliveryAddress.mobile
  ];
  for (const c of candidates) {
    const cleaned = cleanIndianMobile(c);
    if (cleaned) return cleaned;
  }
  const uidStr = String((order && order.uid) || (extra && extra.uid) || '').trim();
  if (uidStr.startsWith('phone_')) {
    const cleanedUidPhone = cleanIndianMobile(uidStr.slice(6));
    if (cleanedUidPhone) return cleanedUidPhone;
  }
  return '';
}

function sanitizeWaToken(val) {
  return String(val || '').replace(/[|\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function parseOrderAmountNumber(order = {}, extra = {}) {
  const parseNum = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const cleaned = String(v == null ? '' : v).replace(/[₹,\s]/g, '').trim();
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  };
  const directCandidates = [order.grandTotal, order.total, order.amount, extra.amount];
  for (const c of directCandidates) {
    const n = parseNum(c);
    if (n > 0) return n;
  }
  const itemsArr = Array.isArray(order.items) ? order.items : [];
  if (itemsArr.length > 0) {
    const itemsSum = itemsArr.reduce((acc, it) => {
      if (!it || typeof it !== 'object') return acc;
      const qty = Math.max(1, parseNum(it.quantity || it.qty || 1));
      const price = parseNum(it.price || it.unitPrice || 0);
      return acc + (price * qty);
    }, 0);
    const derived = itemsSum + parseNum(order.shipping) + parseNum(order.codCost) - parseNum(order.discount);
    if (derived > 0) return derived;
  }
  return 0;
}

function buildTokenContext(order = {}, settings = {}, extra = {}) {
  const orderId = sanitizeWaToken(order.orderId || order.id || extra.orderId || 'NUT000') || 'NUT000';
  const customerName = sanitizeWaToken(
    (order.customer && order.customer.name) ||
    (order.deliveryAddress && (order.deliveryAddress.name || order.deliveryAddress.fullName)) ||
    order.customerName ||
    extra.customerName ||
    ''
  ) || 'Customer';
  const amountNum = parseOrderAmountNumber(order, extra);
  const amountPlainNum = Math.round(Number.isFinite(amountNum) ? amountNum : 0);
  const amountStr = '₹' + amountPlainNum.toLocaleString('en-IN');
  const itemsArr = Array.isArray(order.items) ? order.items : [];
  const itemsSummary = (itemsArr.length > 0
    ? itemsArr.map((it) => {
        const nm = sanitizeWaToken(it.title || it.name || it.mealName || 'Nutrolix Item') || 'Nutrolix Item';
        const qty = Number(it.quantity || it.qty || 1);
        return qty > 1 ? `${nm} x${qty}` : nm;
      }).join(', ').slice(0, 120)
    : '').trim() || 'Nutrolix Wellness Order';
  const courier = sanitizeWaToken(order.courier || order.courierName || extra.courier || '') || 'Nutrolix Logistics';
  const awb = sanitizeWaToken(order.trackingNumber || order.awb || extra.trackingNumber || '') || orderId;
  const rawSignedSlug = trackingSlugUtil.ensureOrderTrackingSlug(order) || trackingSlugUtil.generateSignedTrackingSlug(orderId);
  const trackingSlug = encodeURIComponent(rawSignedSlug || orderId);
  const baseUrl = sanitizeTrackingBaseUrl(settings.trackingBaseUrl);
  const trackingUrl = `${baseUrl}/${trackingSlug}`;
  const paymentMethod = sanitizeWaToken(order.paymentMethod || extra.paymentMethod || '') || 'Online';
  const status = sanitizeWaToken(extra.statusLabel || order.status || '') || 'Confirmed';
  const cancelReason = sanitizeWaToken(extra.reason || order.cancelReason || '') || 'Cancelled as requested';
  const failureReason = sanitizeWaToken(
    extra.failureReason ||
    order.deliveryFailReason ||
    order.lastCourierRemark ||
    extra.reason ||
    ''
  ).slice(0, 140) || 'Delivery attempt unsuccessful';
  const courierLocation = sanitizeWaToken(
    extra.location ||
    order.lastCourierLocation ||
    ''
  ).slice(0, 80) || 'In Transit Hub';

  let siteOrigin = 'https://nutrolix.in';
  try {
    siteOrigin = new URL(baseUrl).origin;
  } catch (_) {}
  const paySlug = encodeURIComponent(orderId);
  const rawPayUrl = String(extra.codPaymentLink || order.codPaymentLink || '').trim();
  let payUrl = `${siteOrigin}/pay-cod/${paySlug}`;
  if (rawPayUrl) {
    try {
      const parsedPay = new URL(rawPayUrl);
      if (parsedPay.protocol === 'https:') {
        payUrl = parsedPay.toString();
      }
    } catch (_) {}
  }

  return {
    customer_name: customerName,
    order_id: orderId,
    amount: amountStr,
    amount_plain: String(Math.round(Number.isFinite(amountNum) ? amountNum : 0)),
    items: itemsSummary,
    payment_method: paymentMethod,
    status,
    courier,
    awb,
    tracking_url: trackingUrl,
    tracking_slug: trackingSlug,
    pay_url: payUrl,
    pay_slug: paySlug,
    cancel_reason: cancelReason,
    failure_reason: failureReason,
    courier_location: courierLocation
  };
}

function resolveTemplateExpr(expr, ctx) {
  const raw = String(expr || '').trim();
  if (!raw) return '';
  return raw.replace(/\{([a-z0-9_]+)\}/gi, (_, key) => {
    const k = String(key || '').toLowerCase();
    const val = Object.prototype.hasOwnProperty.call(ctx, k) ? String(ctx[k]) : '';
    return val.replace(/[|\r\n]+/g, ' ').trim();
  }).replace(/\s{2,}/g, ' ').trim();
}

function resolvePipeVariables(expr, ctx) {
  const raw = String(expr || '').trim();
  if (!raw) return '';
  const parts = raw.split('|').map((segment) => {
    const resolved = resolveTemplateExpr(segment, ctx);
    return resolved || '-';
  });
  return parts.join('|');
}

/**
 * Fast2SMS WhatsApp API (/dev/whatsapp) maps ALL template variables sequentially
 * inside a single pipe-separated `variables_values` parameter:
 *   Header Variables | Body Variables | Dynamic URL Button Variables
 * Passing button values only in a separate `button_values` param causes Fast2SMS
 * to ignore them and fill dynamic URL button `{{1}}` with `*` (e.g. /track/*).
 */
function buildFast2SmsVariablesPayload(rawVarsExpr, rawButtonExpr, ctx) {
  const bodyVariablesValues = resolvePipeVariables(rawVarsExpr, ctx);
  const trimmedBtnExpr = String(rawButtonExpr || '').trim();
  const effectiveBtnExpr = (trimmedBtnExpr === '*' || trimmedBtnExpr === '{{1}}')
    ? '{tracking_slug}'
    : trimmedBtnExpr;

  const rawVarsLower = String(rawVarsExpr || '').toLowerCase();
  const dedupOnlyTokens = new Set(['{tracking_slug}', '{pay_slug}', '{tracking_url}', '{pay_url}']);
  const appendedButtonParts = [];

  if (effectiveBtnExpr) {
    const exprSegments = effectiveBtnExpr.split('|').map((s) => s.trim()).filter(Boolean);
    for (const seg of exprSegments) {
      const segLower = seg.toLowerCase();
      // If Admin already explicitly embedded {tracking_slug} / {pay_slug} inside Body Variables, don't append it twice
      if (dedupOnlyTokens.has(segLower) && rawVarsLower.includes(segLower)) {
        continue;
      }
      const resolvedSeg = resolveTemplateExpr(seg, ctx);
      if (!resolvedSeg || resolvedSeg === '-' || resolvedSeg === '*') continue;
      appendedButtonParts.push(resolvedSeg);
    }
  }

  const buttonValues = appendedButtonParts.join('|');
  const combinedVariablesValues = [bodyVariablesValues, buttonValues].filter(Boolean).join('|');
  return {
    bodyVariablesValues,
    buttonValues,
    combinedVariablesValues
  };
}

function buildFast2SmsRequestUrl({
  apiKey,
  phoneNumberId = '',
  apiEndpoint = 'https://www.fast2sms.com/dev/whatsapp',
  mobile,
  messageId,
  variablesValues = '',
  buttonValues = ''
}) {
  const endpoint = sanitizeEndpointUrl(apiEndpoint);
  const urlObj = new URL(endpoint);
  urlObj.searchParams.set('authorization', String(apiKey || '').trim());
  urlObj.searchParams.set('message_id', String(messageId || '').trim());
  urlObj.searchParams.set('numbers', cleanIndianMobile(mobile));
  if (phoneNumberId) {
    urlObj.searchParams.set('phone_number_id', String(phoneNumberId).trim());
  }
  // Always combine body + dynamic URL button values sequentially inside `variables_values`
  const mergedVariables = [String(variablesValues || '').trim(), String(buttonValues || '').trim()]
    .filter(Boolean)
    .join('|');
  if (mergedVariables) {
    urlObj.searchParams.set('variables_values', mergedVariables);
  }
  return urlObj;
}

function sendFast2SmsWhatsappTemplate({
  apiKey,
  phoneNumberId = '',
  apiEndpoint = 'https://www.fast2sms.com/dev/whatsapp',
  mobile,
  messageId,
  variablesValues = '',
  buttonValues = ''
}) {
  return new Promise((resolve, reject) => {
    const cleanKey = String(apiKey || '').trim();
    const cleanMobile = cleanIndianMobile(mobile);
    const cleanMsgId = String(messageId || '').trim();

    if (!cleanKey) {
      return resolve({ ok: false, skipped: true, error: 'FAST2SMS_API_KEY is not configured in server Secrets/environment.' });
    }
    if (!cleanMobile) {
      return resolve({ ok: false, skipped: true, error: 'Valid 10-digit customer mobile number is missing.' });
    }
    if (!cleanMsgId) {
      return resolve({ ok: false, skipped: true, error: 'Template Message ID is not set for this status.' });
    }

    const urlObj = buildFast2SmsRequestUrl({
      apiKey: cleanKey,
      phoneNumberId,
      apiEndpoint,
      mobile: cleanMobile,
      messageId: cleanMsgId,
      variablesValues,
      buttonValues
    });

    const req = https.request(
      urlObj.toString(),
      {
        method: 'GET',
        headers: {
          'Authorization': cleanKey,
          'Accept': 'application/json'
        },
        timeout: 15000
      },
      (response) => {
        let raw = '';
        response.on('data', (chunk) => {
          if (raw.length < 32768) raw += chunk;
        });
        response.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw || '{}'); } catch (_) { parsed = { raw: raw.slice(0, 500) }; }
          const httpOk = response.statusCode >= 200 && response.statusCode < 300;
          const providerOk = parsed && (parsed.return === true || parsed.status === true || parsed.success === true || Boolean(parsed.messages));
          const ok = httpOk && (providerOk || (parsed && parsed.return !== false && !parsed.error));
          resolve({
            ok,
            statusCode: response.statusCode || 502,
            data: parsed,
            error: ok ? '' : String((parsed && (parsed.message || (parsed.error && parsed.error.message) || parsed.error)) || `Fast2SMS HTTP ${response.statusCode}`)
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Fast2SMS WhatsApp API timed out.'));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

// In-memory deduplication & recent delivery log ring buffer
const dispatchedOrderStageKeys = new Map();
const recentWhatsappLogs = [];

function recordWhatsappLog(entry) {
  const nowIso = new Date().toISOString();
  const item = {
    id: 'wa_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    at: nowIso,
    timestamp: nowIso,
    sent: Boolean(entry && entry.ok),
    mobile: (entry && entry.mobileMasked) || '',
    variables: (entry && entry.variablesValues) || '',
    reason: (entry && entry.error) || '',
    ...entry
  };
  recentWhatsappLogs.unshift(item);
  if (recentWhatsappLogs.length > 40) {
    recentWhatsappLogs.length = 40;
  }
  return item;
}

function getRecentWhatsappLogs() {
  return recentWhatsappLogs.slice(0, 30);
}

function mergeExternalWhatsappLogs(cloudLogs = []) {
  const byId = new Map();
  for (const item of [...recentWhatsappLogs, ...(Array.isArray(cloudLogs) ? cloudLogs : [])]) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.id || `${item.orderId || ''}_${item.stageKey || ''}_${item.timestamp || item.at || ''}`);
    if (!byId.has(key)) byId.set(key, item);
  }
  return Array.from(byId.values())
    .sort((a, b) => (Date.parse(b.timestamp || b.at || '') || 0) - (Date.parse(a.timestamp || a.at || '') || 0))
    .slice(0, 30);
}

async function dispatchAutoWhatsappOrderUpdate({
  settings,
  order,
  rawStatus,
  stageOverride = '',
  extra = {},
  isTest = false,
  testMobile = ''
}) {
  const normSettings = normalizeWhatsappAutomationSettings(settings || {});
  let stageKey = stageOverride || mapOrderStatusToWhatsappStage(rawStatus || (order && order.status));
  if (!stageKey || !normSettings.templates[stageKey]) {
    return { sent: false, skipped: true, reason: 'Unmapped order status stage.' };
  }

  // Automatically route unpaid COD Delivered orders with a PayU/payment link to the 2-button delivered_cod template when configured
  if (!isTest && !stageOverride && stageKey === 'delivered') {
    const payMethodLow = String((order && order.paymentMethod) || '').toLowerCase();
    const payStatusLow = String((order && order.paymentStatus) || '').toLowerCase().trim();
    const isCodMethod = /cod|cash/i.test(payMethodLow) && !/payu|online|upi|card|net.?bank/i.test(payMethodLow);
    const isAlreadyPaid = Boolean(order && (order.codPaidOnline || order.codPaidCash)) || /^(paid|success|successful|completed|captured)(\b|\s)/i.test(payStatusLow);
    const isUnpaidCod = isCodMethod && !isAlreadyPaid;
    const hasCodPayLink = Boolean(extra.hasCodPayLink || extra.codPaymentLink || (order && order.codPaymentLink));
    const codTpl = normSettings.templates.delivered_cod;
    if (isUnpaidCod && hasCodPayLink && codTpl && codTpl.enabled && codTpl.messageId) {
      stageKey = 'delivered_cod';
    }
  }

  const stageCfg = normSettings.templates[stageKey];
  const orderId = String((order && (order.orderId || order.id)) || extra.orderId || '').trim();
  const cleanMobile = isTest
    ? cleanIndianMobile(testMobile)
    : extractOrderMobile(order || {}, extra || {});

  const logSkip = (reason) => {
    let logEntry = null;
    if (!isTest) {
      logEntry = recordWhatsappLog({
        orderId: orderId || 'ORDER',
        stageKey,
        templateName: (stageCfg && stageCfg.templateName) || stageKey,
        messageId: (stageCfg && stageCfg.messageId) || '',
        mobileMasked: cleanMobile ? ('XXXXXX' + cleanMobile.slice(-4)) : 'missing',
        variablesValues: '',
        buttonValues: '',
        isTest: false,
        ok: false,
        skipped: true,
        error: reason
      });
    }
    return { sent: false, skipped: true, stageKey, reason, logEntry };
  };

  if (!isTest) {
    if (normSettings.masterPausedExplicitly === true && !normSettings.enabled) {
      return logSkip('Master Auto-Send switch is paused OFF in Admin Settings.');
    }
    if (!stageCfg.enabled) {
      return logSkip(`Stage toggle is OFF for ${stageKey}.`);
    }
  }
  if (!stageCfg.messageId) {
    return logSkip(`Template Message ID missing for ${stageKey}.`);
  }
  if (!cleanMobile) {
    return logSkip('Valid 10-digit customer mobile number is missing on order.');
  }

  const apiKey = String(process.env.FAST2SMS_API_KEY || '').trim();
  const phoneNumberId = normSettings.phoneNumberId || String(process.env.FAST2SMS_WHATSAPP_PHONE_NUMBER_ID || '').trim();

  // Deduplication token: for delivery_failed include scan fingerprint so distinct future attempt failures can notify, while repeated polls never duplicate
  const failureFp = stageKey === 'delivery_failed' && extra.failureFingerprint
    ? String(extra.failureFingerprint).trim().slice(0, 80)
    : '';
  const dedupKey = failureFp ? `${orderId}::${stageKey}::${failureFp}` : `${orderId}::${stageKey}`;

  if (!isTest && orderId) {
    // 1. Persistent order-level deduplication (survives Cloud Run / Vercel restarts)
    const sentMap = (order && order.whatsappSentStages && typeof order.whatsappSentStages === 'object')
      ? order.whatsappSentStages
      : null;
    if (sentMap) {
      if (stageKey === 'delivery_failed') {
        if (failureFp && sentMap.delivery_failed_fp === failureFp) {
          return { sent: false, skipped: true, deduplicated: true, stageKey, reason: 'Already sent for this delivery failure scan.' };
        }
        if (!failureFp && sentMap.delivery_failed) {
          return { sent: false, skipped: true, deduplicated: true, stageKey, reason: 'Delivery Failed alert already sent for this order.' };
        }
      } else if (sentMap[stageKey]) {
        return { sent: false, skipped: true, deduplicated: true, stageKey, reason: `Already sent ${stageKey} WhatsApp update for this order.` };
      }
    }

    // 2. Fast in-memory lock to block concurrent duplicate sends
    const lastSentAt = dispatchedOrderStageKeys.get(dedupKey) || 0;
    if (Date.now() - lastSentAt < 6 * 60 * 60 * 1000) {
      return { sent: false, skipped: true, deduplicated: true, stageKey, reason: 'Already sent for this order and status.' };
    }
    dispatchedOrderStageKeys.set(dedupKey, Date.now());
    if (dispatchedOrderStageKeys.size > 2000) {
      const oldestKey = dispatchedOrderStageKeys.keys().next().value;
      dispatchedOrderStageKeys.delete(oldestKey);
    }
  }

  const ctx = buildTokenContext(order || {}, normSettings, extra);
  let activeStageKey = stageKey;
  let activeStageCfg = stageCfg;
  let effectiveVarsExpr = activeStageCfg.variables;
  let effectiveBtnExpr = activeStageCfg.buttonVariable;
  if (activeStageKey === 'delivered_cod') {
    const healedRuntime = normalizeDeliveredCodTemplateConfig(effectiveVarsExpr, effectiveBtnExpr);
    effectiveVarsExpr = healedRuntime.variables;
    effectiveBtnExpr = healedRuntime.buttonVariable;
  }
  let builtVars = buildFast2SmsVariablesPayload(effectiveVarsExpr, effectiveBtnExpr, ctx);
  let variablesValues = builtVars.combinedVariablesValues;
  let buttonValues = builtVars.buttonValues;

  try {
    let result = await sendFast2SmsWhatsappTemplate({
      apiKey,
      phoneNumberId,
      apiEndpoint: normSettings.apiEndpoint,
      mobile: cleanMobile,
      messageId: activeStageCfg.messageId,
      variablesValues,
      buttonValues: ''
    });

    // Smart Fallback 1: if appending dynamic URL button values caused a parameter-count mismatch on a template without dynamic CTA button, retry with body variables only
    if (!result.ok && buttonValues && builtVars.bodyVariablesValues && /button|param|component|variable|invalid|mismatch|count|length|extra|exceed/i.test(String(result.error || ''))) {
      const noBtnRes = await sendFast2SmsWhatsappTemplate({
        apiKey,
        phoneNumberId,
        apiEndpoint: normSettings.apiEndpoint,
        mobile: cleanMobile,
        messageId: activeStageCfg.messageId,
        variablesValues: builtVars.bodyVariablesValues,
        buttonValues: ''
      });
      if (noBtnRes && noBtnRes.ok) {
        result = noBtnRes;
        variablesValues = builtVars.bodyVariablesValues;
        buttonValues = '';
      }
    }

    // Smart Fallback 2: if delivered_cod failed (e.g., template ID only has 1 button / 2 vars), auto-retry standard 'delivered' template
    if (!result.ok && !isTest && activeStageKey === 'delivered_cod') {
      const fallbackCfg = normSettings.templates.delivered;
      if (fallbackCfg && fallbackCfg.enabled && fallbackCfg.messageId) {
        const fbBuilt = buildFast2SmsVariablesPayload(fallbackCfg.variables, fallbackCfg.buttonVariable, ctx);
        let fbRes = await sendFast2SmsWhatsappTemplate({
          apiKey,
          phoneNumberId,
          apiEndpoint: normSettings.apiEndpoint,
          mobile: cleanMobile,
          messageId: fallbackCfg.messageId,
          variablesValues: fbBuilt.combinedVariablesValues,
          buttonValues: ''
        });
        let fbUsedVars = fbBuilt.combinedVariablesValues;
        let fbUsedBtn = fbBuilt.buttonValues;
        if (!fbRes.ok && fbBuilt.buttonValues && fbBuilt.bodyVariablesValues && /button|param|component|variable|invalid|mismatch|count|length|extra|exceed/i.test(String(fbRes.error || ''))) {
          const fbBodyOnly = await sendFast2SmsWhatsappTemplate({
            apiKey,
            phoneNumberId,
            apiEndpoint: normSettings.apiEndpoint,
            mobile: cleanMobile,
            messageId: fallbackCfg.messageId,
            variablesValues: fbBuilt.bodyVariablesValues,
            buttonValues: ''
          });
          if (fbBodyOnly && fbBodyOnly.ok) {
            fbRes = fbBodyOnly;
            fbUsedVars = fbBuilt.bodyVariablesValues;
            fbUsedBtn = '';
          }
        }
        if (fbRes && fbRes.ok) {
          result = fbRes;
          activeStageKey = 'delivered';
          activeStageCfg = fallbackCfg;
          variablesValues = fbUsedVars;
          buttonValues = fbUsedBtn;
        }
      }
    }

    const logEntry = recordWhatsappLog({
      orderId: orderId || 'TEST',
      stageKey: activeStageKey,
      templateName: activeStageCfg.templateName || activeStageKey,
      messageId: activeStageCfg.messageId,
      mobileMasked: cleanMobile ? ('XXXXXX' + cleanMobile.slice(-4)) : 'missing',
      variablesValues,
      buttonValues,
      isTest: Boolean(isTest),
      ok: Boolean(result.ok),
      error: result.error || ''
    });

    if (!result.ok && !isTest && orderId) {
      dispatchedOrderStageKeys.delete(dedupKey);
    }

    return {
      sent: Boolean(result.ok),
      stageKey: activeStageKey,
      failureFingerprint: failureFp,
      variablesValues,
      buttonValues,
      error: result.error || '',
      providerResponse: result.data || null,
      logEntry
    };
  } catch (err) {
    if (!isTest && orderId) {
      dispatchedOrderStageKeys.delete(dedupKey);
    }
    const errMsg = (err && err.message) || 'Fast2SMS request failed';
    const logEntry = recordWhatsappLog({
      orderId: orderId || 'TEST',
      stageKey: activeStageKey,
      templateName: activeStageCfg.templateName || activeStageKey,
      messageId: activeStageCfg.messageId,
      mobileMasked: cleanMobile ? ('XXXXXX' + cleanMobile.slice(-4)) : 'missing',
      variablesValues,
      buttonValues,
      isTest: Boolean(isTest),
      ok: false,
      error: errMsg
    });
    return { sent: false, stageKey: activeStageKey, variablesValues, buttonValues, error: errMsg, logEntry };
  }
}

module.exports = {
  WHATSAPP_STAGE_DEFINITIONS,
  buildDefaultWhatsappAutomationSettings,
  normalizeWhatsappAutomationSettings,
  mapOrderStatusToWhatsappStage,
  cleanIndianMobile,
  extractOrderMobile,
  buildTokenContext,
  buildFast2SmsVariablesPayload,
  buildFast2SmsRequestUrl,
  normalizeDeliveredCodTemplateConfig,
  parseOrderAmountNumber,
  resolvePipeVariables,
  resolveTemplateExpr,
  sendFast2SmsWhatsappTemplate,
  dispatchAutoWhatsappOrderUpdate,
  recordWhatsappLog,
  getRecentWhatsappLogs,
  mergeExternalWhatsappLogs
};
