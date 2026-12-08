// Nutrolix ZipyPost White-Label Shipment Tracking Adapter
// Ready to connect directly to ZipyPost Shipping API once API credentials & endpoint details are provided.
// Strictly uses real data only — returns empty courier checkpoints when unconfigured (no fake/mock scans).

const https = require('https');

const ZIPYPOST_WIDGET_ID = '2327';
const ZIPYPOST_WIDGET_URL = `https://track.zipypost.com/track/${ZIPYPOST_WIDGET_ID}`;
const WIDGET_CACHE_TTL_MS = 5 * 60 * 1000;
let cachedWidgetHtml = '';
let cachedWidgetAt = 0;

function getZipyPostConfig() {
  const apiKey = String(process.env.ZIPYPOST_API_KEY || '').trim();
  const apiSecret = String(process.env.ZIPYPOST_API_SECRET || '').trim();
  const baseUrl = String(process.env.ZIPYPOST_API_BASE_URL || '').trim().replace(/\/+$/, '');
  return {
    configured: Boolean(apiKey && baseUrl),
    hasApiKey: Boolean(apiKey),
    hasBaseUrl: Boolean(baseUrl),
    widgetEnabled: true,
    widgetId: ZIPYPOST_WIDGET_ID,
    widgetUrl: ZIPYPOST_WIDGET_URL,
    apiKey,
    apiSecret,
    baseUrl
  };
}

/**
 * Fetches the fixed, allowlisted ZipyPost merchant white-label tracking widget HTML.
 * URL is strictly hardcoded to Nutrolix's ZipyPost ID (no user input) with size & timeout guards.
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
        // Only follow redirects within track.zipypost.com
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

/**
 * Normalize raw ZipyPost scan events into Nutrolix white-label checkpoint format.
 * Each checkpoint: { timestamp, status, location, description }
 */
function normalizeZipyPostCheckpoints(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .map((ev) => {
      if (!ev || typeof ev !== 'object') return null;
      return {
        timestamp: String(ev.timestamp || ev.date || ev.scan_datetime || ev.event_time || '').trim(),
        status: String(ev.status || ev.activity || ev.scan || ev.event || 'Shipment Update').trim(),
        location: String(ev.location || ev.city || ev.hub || '').trim(),
        description: String(ev.description || ev.instructions || ev.remarks || '').trim()
      };
    })
    .filter(Boolean);
}

/**
 * Plug-and-play ZipyPost live tracking hook.
 * When ZipyPost API code/docs are provided, wire the exact request headers & response mapping here.
 */
async function fetchZipyPostShipment({ awb = '', orderId = '', courier = '' } = {}) {
  const cfg = getZipyPostConfig();
  const cleanAwb = String(awb || '').trim();

  if (!cfg.configured || !cleanAwb) {
    return {
      provider: 'zipypost',
      configured: cfg.configured,
      liveCourierConnected: false,
      awb: cleanAwb,
      courier: String(courier || '').trim(),
      currentStatus: '',
      expectedDelivery: '',
      checkpoints: []
    };
  }

  // Standard HTTPS GET/POST adapter ready for ZipyPost API endpoint once exact URL & auth scheme are supplied
  try {
    const endpoint = `${cfg.baseUrl}/track/${encodeURIComponent(cleanAwb)}`;
    const headers = {
      'Accept': 'application/json',
      'Authorization': `Bearer ${cfg.apiKey}`,
      'X-API-Key': cfg.apiKey
    };
    if (cfg.apiSecret) {
      headers['X-API-Secret'] = cfg.apiSecret;
    }

    const result = await new Promise((resolve, reject) => {
      const req = https.request(endpoint, { method: 'GET', headers, timeout: 10000 }, (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          if (raw.length < 131072) raw += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode || 502, data: JSON.parse(raw || '{}') });
          } catch (_) {
            resolve({ statusCode: res.statusCode || 502, data: {} });
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('ZipyPost tracking request timed out.')));
      req.on('error', reject);
      req.end();
    });

    const body = (result && result.data) || {};
    const trackNode = body.data || body.tracking_data || body.shipment || body;
    const rawEvents = trackNode.checkpoints || trackNode.scans || trackNode.events || trackNode.tracking_history || [];

    return {
      provider: 'zipypost',
      configured: true,
      liveCourierConnected: result.statusCode >= 200 && result.statusCode < 300,
      awb: cleanAwb,
      orderId: String(orderId || '').trim(),
      courier: String(trackNode.courier_name || trackNode.courier || courier || '').trim(),
      currentStatus: String(trackNode.current_status || trackNode.status || '').trim(),
      expectedDelivery: String(trackNode.expected_delivery || trackNode.edd || '').trim(),
      checkpoints: normalizeZipyPostCheckpoints(rawEvents)
    };
  } catch (err) {
    return {
      provider: 'zipypost',
      configured: true,
      liveCourierConnected: false,
      awb: cleanAwb,
      courier: String(courier || '').trim(),
      currentStatus: '',
      expectedDelivery: '',
      checkpoints: [],
      error: (err && err.message) || 'Unable to fetch live courier scan.'
    };
  }
}

module.exports = {
  ZIPYPOST_WIDGET_ID,
  ZIPYPOST_WIDGET_URL,
  getZipyPostConfig,
  fetchZipyPostWidgetHtml,
  normalizeZipyPostCheckpoints,
  fetchZipyPostShipment
};
