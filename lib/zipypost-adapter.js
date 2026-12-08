// Nutrolix ZipyPost Live Real-Time Multi-Courier Shipment Tracking Adapter
// Connects directly to Nutrolix's ZipyPost Seller Portal (ID: 2327) live tracking API
// to fetch real-time Delhivery, BlueDart, Xpressbees, Ekart, Shadowfax, and DTDC hub scans.
// Strictly uses real live data only — never generates fake or mock scans.

const https = require('https');

const ZIPYPOST_WIDGET_ID = '2327';
const ZIPYPOST_WIDGET_URL = `https://track.zipypost.com/track/${ZIPYPOST_WIDGET_ID}`;
const ZIPYPOST_MARKETPLACE_API = `https://track.zipypost.com/marketplaces/${ZIPYPOST_WIDGET_ID}`;
const WIDGET_CACHE_TTL_MS = 5 * 60 * 1000;
const RTO_STATUS_CODES = [8, 9, 10, 12, 16, 17, 18];

let cachedWidgetHtml = '';
let cachedWidgetAt = 0;

function getZipyPostConfig() {
  const apiKey = String(process.env.ZIPYPOST_API_KEY || '').trim();
  const apiSecret = String(process.env.ZIPYPOST_API_SECRET || '').trim();
  const baseUrl = String(process.env.ZIPYPOST_API_BASE_URL || '').trim().replace(/\/+$/, '');
  return {
    configured: true, // Live multi-courier marketplace tracking API is active for Seller ID 2327
    hasApiKey: Boolean(apiKey),
    hasBaseUrl: Boolean(baseUrl),
    widgetEnabled: true,
    widgetId: ZIPYPOST_WIDGET_ID,
    widgetUrl: ZIPYPOST_WIDGET_URL,
    marketplaceApiUrl: ZIPYPOST_MARKETPLACE_API,
    apiKey,
    apiSecret,
    baseUrl
  };
}

function cleanIndianPhone10(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function formatZipyDateOnly(val) {
  const s = String(val || '').trim();
  if (!s || s.toUpperCase() === 'NA' || s === '0000-00-00') return '';
  return s.split('T')[0];
}

function inferCourierName(trackingData, resultObj, events, fallbackCourier) {
  const direct = String(
    (trackingData && (trackingData.CourierName || trackingData.Courier || trackingData.courier_name || trackingData.courier || trackingData.PartnerName)) ||
    (resultObj && (resultObj.courier_name || resultObj.courier || resultObj.partner_name)) ||
    ''
  ).trim();
  if (direct && direct.toUpperCase() !== 'NA') return direct;

  // Check scan text if courier brand appears in live scans
  const sampleText = (Array.isArray(events) ? events : [])
    .slice(0, 8)
    .map((e) => `${e.Scan || ''} ${e.ScannedLocation || ''} ${e.Instructions || ''}`)
    .join(' ')
    .toLowerCase();
  if (sampleText.includes('delhivery')) return 'Delhivery';
  if (sampleText.includes('blue dart') || sampleText.includes('bluedart')) return 'Blue Dart';
  if (sampleText.includes('xpressbees')) return 'Xpressbees';
  if (sampleText.includes('ekart')) return 'Ekart Logistics';
  if (sampleText.includes('shadowfax')) return 'Shadowfax';
  if (sampleText.includes('dtdc')) return 'DTDC';
  if (sampleText.includes('amazon')) return 'Amazon Shipping';
  if (sampleText.includes('ecom express')) return 'Ecom Express';

  return String(fallbackCourier || '').trim() || 'Courier Partner';
}

/**
 * Normalize raw ZipyPost scan events into Nutrolix white-label checkpoint format.
 * Supports ZipyPost marketplace fields (Scan, ScannedLocation, ScanDate, ScanTime, zipy_status)
 * as well as generic courier API fields.
 */
function normalizeZipyPostCheckpoints(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .map((ev) => {
      if (!ev || typeof ev !== 'object') return null;
      const scanDate = String(ev.ScanDate || ev.scan_date || '').trim();
      const scanTime = String(ev.ScanTime || ev.scan_time || '').trim();
      const combinedTs = [scanDate, scanTime].filter(Boolean).join(' ')
        || String(ev.ScanDateTime || ev.timestamp || ev.date || ev.scan_datetime || ev.event_time || '').trim();
      const status = String(ev.Scan || ev.status || ev.activity || ev.scan || ev.event || 'Shipment Update').trim();
      const location = String(ev.ScannedLocation || ev.location || ev.city || ev.hub || '').trim();
      const description = String(ev.Instructions || ev.description || ev.instructions || ev.remarks || '').trim();
      const zipyStatus = (ev.zipy_status !== undefined && ev.zipy_status !== null && ev.zipy_status !== '')
        ? Number(ev.zipy_status)
        : null;
      return {
        timestamp: combinedTs,
        scanDate,
        scanTime,
        status,
        location: location.toUpperCase() === 'NA' ? '' : location,
        description: description.toUpperCase() === 'NA' ? '' : description,
        zipyStatus: Number.isFinite(zipyStatus) ? zipyStatus : null
      };
    })
    .filter(Boolean);
}

/**
 * Fetches JSON from strictly allowlisted ZipyPost live tracking URL (Seller ID 2327).
 */
function fetchZipyPostMarketplaceJson(queryParams) {
  const qs = new URLSearchParams(queryParams).toString();
  const targetUrl = `${ZIPYPOST_MARKETPLACE_API}?${qs}`;
  return new Promise((resolve, reject) => {
    const req = https.get(targetUrl, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'NutrolixLiveTracking/2.0'
      },
      timeout: 10000
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (raw.length < 262144) raw += chunk;
      });
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode || 502, data: JSON.parse(raw || '{}') });
        } catch (_) {
          resolve({ statusCode: res.statusCode || 502, data: {} });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('ZipyPost live tracking request timed out.')));
    req.on('error', reject);
  });
}

function extractLiveResultFromMarketplaceResponse(respData, { fallbackAwb = '', orderId = '', fallbackCourier = '' } = {}) {
  const result = (respData && respData.result && typeof respData.result === 'object') ? respData.result : {};
  const td = (result.tracking_data && typeof result.tracking_data === 'object') ? result.tracking_data : {};
  const rawEvents = Array.isArray(result.events) ? result.events : [];
  const rawRtoEvents = Array.isArray(result.rto_events) ? result.rto_events : [];

  const waybill = String(td.WaybillNo || td.awb || fallbackAwb || '').trim();
  const cleanAwb = (waybill && waybill.toUpperCase() !== 'NA') ? waybill : String(fallbackAwb || '').trim();
  const finalStatus = String(result.final_status || td.Status || '').trim();
  const hasRealData = Boolean((cleanAwb && waybill && waybill.toUpperCase() !== 'NA') || rawEvents.length > 0 || finalStatus);

  if (!hasRealData) return null;

  // Keep forward events separate from RTO scans when separate rto_events exist
  const forwardRaw = rawRtoEvents.length > 0
    ? rawEvents.filter((ev) => ev && (ev.zipy_status === undefined || ev.zipy_status === null || !RTO_STATUS_CODES.includes(Number(ev.zipy_status))))
    : rawEvents;

  const checkpoints = normalizeZipyPostCheckpoints(forwardRaw);
  const rtoCheckpoints = normalizeZipyPostCheckpoints(rawRtoEvents);
  const originRaw = String(td.Origin || '').trim();
  const destRaw = String(td.Destination || '').trim();

  return {
    provider: 'zipypost',
    configured: true,
    liveCourierConnected: true,
    awb: cleanAwb,
    orderId: String(orderId || (result.order_details && result.order_details.order_number) || '').trim(),
    courier: inferCourierName(td, result, rawEvents, fallbackCourier),
    currentStatus: finalStatus,
    origin: originRaw.toUpperCase() === 'NA' ? '' : originRaw,
    destination: destRaw.toUpperCase() === 'NA' ? '' : destRaw,
    pickupDate: formatZipyDateOnly(td.PickUpDate),
    expectedDelivery: formatZipyDateOnly(td.ExpectedDeliveryDate),
    checkpoints,
    rtoCheckpoints,
    orderDetails: (result.order_details && typeof result.order_details === 'object') ? result.order_details : null
  };
}

/**
 * Fetches live real-time Delhivery / BlueDart / Xpressbees / multi-courier tracking directly
 * from Nutrolix's ZipyPost portal using AWB number (or Order ID + Customer Phone fallback).
 */
async function fetchZipyPostShipment({ awb = '', orderId = '', customerPhone = '', courier = '' } = {}) {
  const cleanAwb = String(awb || '').trim();
  const cleanOrderId = String(orderId || '').trim();
  const phone10 = cleanIndianPhone10(customerPhone);
  const fallbackCourier = String(courier || '').trim();

  const emptyPayload = {
    provider: 'zipypost',
    configured: true,
    liveCourierConnected: false,
    awb: cleanAwb,
    orderId: cleanOrderId,
    courier: fallbackCourier,
    currentStatus: '',
    origin: '',
    destination: '',
    pickupDate: '',
    expectedDelivery: '',
    checkpoints: [],
    rtoCheckpoints: [],
    orderDetails: null
  };

  // 1. Primary: Direct AWB real-time lookup on ZipyPost marketplace endpoint (Seller ID 2327)
  if (cleanAwb) {
    try {
      const resp = await fetchZipyPostMarketplaceJson({ tracking_number: cleanAwb });
      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        const parsed = extractLiveResultFromMarketplaceResponse(resp.data, {
          fallbackAwb: cleanAwb,
          orderId: cleanOrderId,
          fallbackCourier
        });
        if (parsed) return parsed;
      }
    } catch (_) {}
  }

  // 2. Secondary: Automatic Order Number + Customer Phone lookup on ZipyPost (works even before AWB is typed manually!)
  if (cleanOrderId && phone10) {
    try {
      const resp = await fetchZipyPostMarketplaceJson({
        order_number: cleanOrderId,
        contact_number: phone10
      });
      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        const parsed = extractLiveResultFromMarketplaceResponse(resp.data, {
          fallbackAwb: cleanAwb,
          orderId: cleanOrderId,
          fallbackCourier
        });
        if (parsed) return parsed;
      }
    } catch (_) {}
  }

  return emptyPayload;
}

/**
 * Fetches the fixed, allowlisted ZipyPost merchant white-label tracking widget HTML (fallback utility).
 */
async function fetchZipyPostWidgetHtml(forceRefresh = false) {
  if (!forceRefresh && cachedWidgetHtml && (Date.now() - cachedWidgetAt) < WIDGET_CACHE_TTL_MS) {
    return { ok: true, html: cachedWidgetHtml, cached: true, widgetUrl: ZIPYPOST_WIDGET_URL };
  }
  const result = await new Promise((resolve, reject) => {
    const req = https.get(ZIPYPOST_WIDGET_URL, {
      headers: {
        'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': 'NutrolixTrackingProxy/1.0'
      },
      timeout: 10000
    }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        try {
          const next = new URL(res.headers.location, ZIPYPOST_WIDGET_URL);
          if (next.protocol !== 'https:' || next.hostname !== 'track.zipypost.com') {
            res.resume();
            return reject(new Error('Disallowed redirect host.'));
          }
        } catch (_) {
          res.resume();
          return reject(new Error('Invalid redirect URL.'));
        }
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (raw.length < 524288) raw += chunk;
      });
      res.on('end', () => {
        resolve({ statusCode: res.statusCode || 502, html: raw });
      });
    });
    req.on('timeout', () => req.destroy(new Error('ZipyPost widget request timed out.')));
    req.on('error', reject);
  });

  if (result.statusCode >= 200 && result.statusCode < 300 && result.html && result.html.trim().length > 0) {
    cachedWidgetHtml = result.html;
    cachedWidgetAt = Date.now();
    return { ok: true, html: result.html, cached: false, widgetUrl: ZIPYPOST_WIDGET_URL };
  }
  return {
    ok: false,
    html: '',
    statusCode: result.statusCode,
    widgetUrl: ZIPYPOST_WIDGET_URL,
    error: `ZipyPost returned HTTP ${result.statusCode}`
  };
}

const DELIVERY_FAILED_ZIPY_CODES = [7, 8, 9, 10, 12, 16, 17, 18];

/**
 * Classifies a live ZipyPost shipment response into Nutrolix's canonical courier milestone:
 *   - 'delivered'        -> 'Delivered'
 *   - 'delivery_failed'  -> 'Delivery Failed' (Undelivered, NDR, Failed Attempt, Refused, RTO)
 *   - 'out_for_delivery' -> 'Out for Delivery'
 *   - 'in_transit'       -> 'In Transit'
 *   - ''                 -> Not yet dispatched / unknown
 */
function classifyLiveCourierStage(shipment) {
  if (!shipment || !shipment.liveCourierConnected) {
    return { stage: '', orderStatus: '', reason: '', location: '', scanTimestamp: '', isRto: false };
  }

  const checkpoints = Array.isArray(shipment.checkpoints) ? shipment.checkpoints : [];
  const rtoCheckpoints = Array.isArray(shipment.rtoCheckpoints) ? shipment.rtoCheckpoints : [];
  const latestRto = rtoCheckpoints[0] || null;
  const latestFwd = checkpoints[0] || null;
  const latestScan = latestRto || latestFwd || null;

  const finalStatusStr = String(shipment.currentStatus || '').trim();
  const latestStatusStr = latestScan ? String(latestScan.status || '').trim() : '';
  const latestDescStr = latestScan ? String(latestScan.description || '').trim() : '';
  const latestLocStr = latestScan ? String(latestScan.location || '').trim() : '';
  const latestTsStr = latestScan ? String(latestScan.timestamp || [latestScan.scanDate, latestScan.scanTime].filter(Boolean).join(' ') || '').trim() : '';
  const latestCode = latestScan && latestScan.zipyStatus !== null && latestScan.zipyStatus !== undefined
    ? Number(latestScan.zipyStatus)
    : null;

  const combinedPrimary = `${finalStatusStr} ${latestStatusStr} ${latestDescStr}`.toLowerCase();
  const finalLower = finalStatusStr.toLowerCase();
  const latestLower = latestStatusStr.toLowerCase();

  const failRegex = /\b(undelivered|not delivered|delivery fail(?:ed|ure)?|failed delivery|delivery attempt(?:ed)?|ndr|rto|return(?:ed|ing)? to origin|return(?:ed)? to shipper|refused|rejected by|consignee (?:unavailable|not available|refused)|customer (?:unavailable|not available|unreachable|refused)|door locked|shop closed|address (?:incomplete|incorrect|not found|untraceable)|could not be delivered|unable to deliver)\b/i;

  const hasRtoEvents = rtoCheckpoints.length > 0;
  const isRtoText = /\b(rto|return(?:ed|ing)? to origin|return(?:ed)? to shipper)\b/i.test(combinedPrimary);
  const isFailedByCode = latestCode !== null && DELIVERY_FAILED_ZIPY_CODES.includes(latestCode);
  const isFailedByText = failRegex.test(finalLower) || failRegex.test(latestLower) || failRegex.test(latestDescStr.toLowerCase());

  if (hasRtoEvents || isRtoText || isFailedByCode || isFailedByText) {
    const cleanReasonParts = [];
    if (latestStatusStr && latestStatusStr.toLowerCase() !== 'shipment update') cleanReasonParts.push(latestStatusStr);
    if (latestDescStr && latestDescStr.toLowerCase() !== latestStatusStr.toLowerCase()) cleanReasonParts.push(latestDescStr);
    if (!cleanReasonParts.length && finalStatusStr) cleanReasonParts.push(finalStatusStr);
    const reasonText = (cleanReasonParts.join(' — ') || 'Delivery attempt failed').slice(0, 180);
    return {
      stage: 'delivery_failed',
      orderStatus: 'Delivery Failed',
      reason: reasonText,
      location: latestLocStr,
      scanTimestamp: latestTsStr,
      isRto: Boolean(hasRtoEvents || isRtoText)
    };
  }

  // Forward Delivered (strictly exclude "out for delivery" and "undelivered")
  const isDeliveredText = (txt) => /\bdelivered\b/i.test(txt) && !/\b(out for delivery|undelivered|not delivered|rto)\b/i.test(txt);
  if (isDeliveredText(finalLower) || isDeliveredText(latestLower)) {
    return {
      stage: 'delivered',
      orderStatus: 'Delivered',
      reason: '',
      location: latestLocStr,
      scanTimestamp: latestTsStr,
      isRto: false
    };
  }

  // Out for Delivery
  const ofdRegex = /\b(out for delivery|out_for_delivery|ofd|out to deliver|with delivery (?:boy|partner|agent|executive))\b/i;
  if (ofdRegex.test(finalLower) || ofdRegex.test(latestLower) || ofdRegex.test(latestDescStr.toLowerCase())) {
    return {
      stage: 'out_for_delivery',
      orderStatus: 'Out for Delivery',
      reason: '',
      location: latestLocStr,
      scanTimestamp: latestTsStr,
      isRto: false
    };
  }

  // In Transit / Picked Up / Dispatched
  const transitRegex = /\b(in[- ]?transit|transit|dispatched|shipped|picked ?up|arrived|reached|bagged|connected|hub|manifested|forwarded|shipment received)\b/i;
  if (transitRegex.test(combinedPrimary) || checkpoints.length > 0) {
    return {
      stage: 'in_transit',
      orderStatus: 'In Transit',
      reason: '',
      location: latestLocStr,
      scanTimestamp: latestTsStr,
      isRto: false
    };
  }

  return {
    stage: '',
    orderStatus: '',
    reason: '',
    location: latestLocStr,
    scanTimestamp: latestTsStr,
    isRto: false
  };
}

module.exports = {
  ZIPYPOST_WIDGET_ID,
  ZIPYPOST_WIDGET_URL,
  ZIPYPOST_MARKETPLACE_API,
  getZipyPostConfig,
  fetchZipyPostWidgetHtml,
  normalizeZipyPostCheckpoints,
  extractLiveResultFromMarketplaceResponse,
  classifyLiveCourierStage,
  fetchZipyPostShipment
};
