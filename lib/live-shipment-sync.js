// Nutrolix Automatic Live Courier Tracking & WhatsApp Status Sync Engine
// Polls ZipyPost real-time courier scans for active AWB orders, auto-updates
// Firestore + local order state (In Transit -> Out for Delivery -> Delivery Failed -> Delivered),
// sends Customer Push notifications, and triggers Fast2SMS Automatic WhatsApp updates
// with persistent order-level deduplication.

const zipyPostAdapter = require('./zipypost-adapter');
const nutrolixCore = require('./nutrolix-core');
const customerSync = require('./nutrolix-customer-sync');

const ORDER_SYNC_COOLDOWN_MS = 3 * 60 * 1000;    // 3 min per order for opportunistic sync
const BATCH_SYNC_MIN_GAP_MS = 15 * 60 * 1000;    // 15 min cooldown for automatic background batches (quota-friendly)
const COLD_FEED_READ_MIN_GAP_MS = 30 * 60 * 1000; // At most 1 single-doc cold feed read per 30 min if cache is empty
const MAX_ACTIVE_ORDER_AGE_MS = 60 * 24 * 60 * 60 * 1000; // Track active AWB orders up to 60 days
const MAX_ORDERS_PER_BATCH = 40;
const BATCH_CONCURRENCY = 3;

const inFlightOrderIds = new Set();
const lastOrderSyncAtMap = new Map();

let batchSyncInProgress = false;
let lastBatchSyncAt = 0;
let lastColdFeedReadAt = 0;
let lastBatchSummary = {
  checked: 0,
  updated: 0,
  whatsappSent: 0,
  pushSent: 0,
  lastSyncAt: '',
  changes: []
};

function isTerminalStatusKey(key) {
  return key === 'delivered' || key === 'cancelled';
}

/**
 * Determines whether a live courier stage should transition the order's current status.
 * Enforces safe monotonic transitions while allowing:
 *   - Out for Delivery -> Delivery Failed (and back to Out for Delivery / Delivered on re-attempt!)
 *   - Never overwrites Delivered or Cancelled orders.
 */
function evaluateCourierTransition(currentStatusRaw, liveStage, currentFailFp = '', nextFailFp = '') {
  const cur = nutrolixCore.normalizeOrderStatus(currentStatusRaw);
  const curKey = cur.key;
  if (isTerminalStatusKey(curKey)) {
    return { shouldUpdateStatus: false, isNewFailureEvent: false, nextStatus: '' };
  }
  if (!liveStage) {
    return { shouldUpdateStatus: false, isNewFailureEvent: false, nextStatus: '' };
  }

  if (liveStage === 'delivered') {
    return { shouldUpdateStatus: true, isNewFailureEvent: false, nextStatus: 'Delivered' };
  }

  if (liveStage === 'delivery_failed') {
    if (curKey !== 'delivery_failed') {
      return { shouldUpdateStatus: true, isNewFailureEvent: true, nextStatus: 'Delivery Failed' };
    }
    const isNewFail = Boolean(nextFailFp && currentFailFp && nextFailFp !== currentFailFp);
    return { shouldUpdateStatus: isNewFail, isNewFailureEvent: isNewFail, nextStatus: isNewFail ? 'Delivery Failed' : '' };
  }

  if (liveStage === 'out_for_delivery') {
    if (curKey !== 'out_for_delivery') {
      return { shouldUpdateStatus: true, isNewFailureEvent: false, nextStatus: 'Out for Delivery' };
    }
    return { shouldUpdateStatus: false, isNewFailureEvent: false, nextStatus: '' };
  }

  if (liveStage === 'in_transit') {
    // Only advance pre-transit orders into In Transit; never downgrade Out for Delivery or Delivery Failed
    if (['placed', 'confirmed', 'processing', 'packed'].includes(curKey)) {
      return { shouldUpdateStatus: true, isNewFailureEvent: false, nextStatus: 'In Transit' };
    }
    return { shouldUpdateStatus: false, isNewFailureEvent: false, nextStatus: '' };
  }

  return { shouldUpdateStatus: false, isNewFailureEvent: false, nextStatus: '' };
}

function buildFailureFingerprint(classified) {
  if (!classified || classified.stage !== 'delivery_failed') return '';
  const ts = String(classified.scanTimestamp || '').trim().slice(0, 40);
  const rsn = String(classified.reason || '').trim().toLowerCase().slice(0, 40);
  return (ts || rsn) ? `${ts}|${rsn}`.slice(0, 80) : 'delivery_failed';
}

/**
 * Syncs a single order against ZipyPost live courier data.
 * If the courier moved to In Transit / Out for Delivery / Delivery Failed / Delivered:
 *   1. Persists updated order status & live scan details to local JSON + Firestore + latest_orders_feed
 *   2. Dispatches Customer Push notification
 *   3. Dispatches Fast2SMS Automatic WhatsApp update (including Delivery Failed!) with persistent dedup
 */
async function syncSingleOrderLiveTracking(order, deps, opts = {}) {
  if (!order || typeof order !== 'object') return { checked: false, updated: false };
  const orderId = String(order.orderId || order.id || '').trim();
  const awb = String(order.trackingNumber || order.awb || '').trim();
  // STRICT RULE: Only orders where Admin entered an AWB number use automatic courier tracking.
  // Non-AWB orders (ready food / local nearby deliveries) remain 100% manual Admin controlled.
  if (!orderId || !awb) {
    return { checked: false, updated: false, reason: 'No AWB assigned — manual Admin order' };
  }

  const curNorm = nutrolixCore.normalizeOrderStatus(order.status);
  if (isTerminalStatusKey(curNorm.key)) {
    return { checked: false, updated: false, reason: 'Order already terminal' };
  }

  // Only sync paid orders (or COD orders)
  const methodStr = String(order.paymentMethod || '').toLowerCase();
  const payStatusStr = String(order.paymentStatus || '').trim().toLowerCase();
  const isOnlinePay = Boolean(order.txnid) || /payu|online|upi|card|net.?bank/i.test(methodStr);
  const isPaid = !isOnlinePay || /^(paid|success|successful|completed|captured)(\b|\s)/i.test(payStatusStr);
  if (!isPaid) {
    return { checked: false, updated: false, reason: 'Unpaid order' };
  }

  if (inFlightOrderIds.has(orderId)) {
    return { checked: false, updated: false, reason: 'Sync already in progress' };
  }
  const nowMs = Date.now();
  const lastSyncMs = lastOrderSyncAtMap.get(orderId) || 0;
  if (!opts.force && (nowMs - lastSyncMs) < ORDER_SYNC_COOLDOWN_MS) {
    return { checked: false, updated: false, reason: 'Cooldown active' };
  }

  inFlightOrderIds.add(orderId);
  lastOrderSyncAtMap.set(orderId, nowMs);

  try {
    const targetPhone = customerSync.extractOrderPhone(order);
    const shipment = opts.shipmentData || await zipyPostAdapter.fetchZipyPostShipment({
      awb,
      orderId,
      customerPhone: targetPhone,
      courier: String(order.courierName || order.courier || '').trim()
    });

    if (!shipment || !shipment.liveCourierConnected) {
      return { checked: true, updated: false, liveCourierConnected: false };
    }

    const classified = zipyPostAdapter.classifyLiveCourierStage(shipment);
    const nextFailFp = buildFailureFingerprint(classified);
    const prevSentStages = (order.whatsappSentStages && typeof order.whatsappSentStages === 'object')
      ? { ...order.whatsappSentStages }
      : {};
    const currentFailFp = String(order.deliveryFailFingerprint || prevSentStages.delivery_failed_fp || '').trim();

    const transition = evaluateCourierTransition(order.status, classified.stage, currentFailFp, nextFailFp);

    const detectedCourier = String(shipment.courier || '').trim();
    const validDetectedCourier = detectedCourier && detectedCourier !== 'Courier Partner' ? detectedCourier : '';
    const finalCourier = validDetectedCourier || String(order.courierName || order.courier || '').trim();
    const finalAwb = String(shipment.awb || awb).trim();
    const latestScan = (Array.isArray(shipment.rtoCheckpoints) && shipment.rtoCheckpoints[0])
      || (Array.isArray(shipment.checkpoints) && shipment.checkpoints[0])
      || null;
    const latestScanSummary = latestScan
      ? [latestScan.status, latestScan.location].filter(Boolean).join(' • ').slice(0, 140)
      : String(shipment.currentStatus || '').slice(0, 140);

    const courierMetaChanged = Boolean(
      (finalAwb && finalAwb !== String(order.trackingNumber || '').trim()) ||
      (validDetectedCourier && validDetectedCourier !== String(order.courierName || order.courier || '').trim()) ||
      (latestScanSummary && latestScanSummary !== String(order.lastCourierScanSummary || '').trim()) ||
      (classified.reason && classified.reason !== String(order.deliveryFailReason || '').trim())
    );

    if (!transition.shouldUpdateStatus && !courierMetaChanged) {
      return {
        checked: true,
        updated: false,
        liveCourierConnected: true,
        stage: classified.stage,
        orderStatus: order.status
      };
    }

    const nowIso = new Date().toISOString();
    const nextStatus = transition.shouldUpdateStatus ? transition.nextStatus : order.status;
    const nextNorm = nutrolixCore.normalizeOrderStatus(nextStatus);
    const targetUid = nutrolixCore.canonicalCustomerUid(targetPhone) || String(order.uid || '').trim();
    const targetEmail = customerSync.extractOrderEmail(order);

    // Reload authoritative order list from local file before patching
    const ordersFile = deps.ordersFile;
    let orders = deps.safeReadJson(ordersFile, []);
    if (!Array.isArray(orders)) orders = [];
    const idx = orders.findIndex((o) => (o.id === orderId || o.orderId === orderId));
    const latestBase = idx >= 0 ? { ...orders[idx], ...order } : { ...order };

    const patchFields = {
      lastCourierSyncAt: nowIso,
      lastCourierStatus: String(shipment.currentStatus || classified.orderStatus || '').slice(0, 100),
      lastCourierLocation: String(classified.location || '').slice(0, 100),
      lastCourierScanAt: String(classified.scanTimestamp || '').slice(0, 60),
      lastCourierScanSummary: latestScanSummary,
      ...(finalAwb ? { trackingNumber: finalAwb } : {}),
      ...(finalCourier ? { courier: finalCourier, courierName: finalCourier } : {}),
      ...(classified.stage === 'delivery_failed' ? {
        deliveryFailReason: classified.reason || 'Delivery attempt failed',
        deliveryFailFingerprint: nextFailFp,
        isRto: Boolean(classified.isRto)
      } : {})
    };

    if (transition.shouldUpdateStatus) {
      patchFields.status = nextStatus;
      patchFields.normalizedStatusKey = nextNorm.key;
      patchFields.statusUpdatedAt = nowIso;
      patchFields.autoStatusSource = 'zipypost_live';

      // Auto-attach direct PayU COD link if an unpaid COD shipment is auto-delivered by live tracking
      const pmLow = String(latestBase.paymentMethod || '').toLowerCase();
      const psLow = String(latestBase.paymentStatus || '').toLowerCase().trim();
      const isCodUnpaidAuto = /cod|cash/i.test(pmLow) &&
        !/payu|online|upi|card|net.?bank/i.test(pmLow) &&
        !(latestBase.codPaidOnline || latestBase.codPaidCash) &&
        !/^(paid|success|successful|completed|captured)(\b|\s)/i.test(psLow);
      if (isCodUnpaidAuto && String(nextStatus).toLowerCase().includes('deliver') && !latestBase.codPaymentLink) {
        patchFields.codPaymentMode = 'auto_payu';
        patchFields.codPaymentLink = `https://nutrolix.in/pay-cod/${encodeURIComponent(orderId)}`;
      }
    }

    const updatedOrder = {
      ...latestBase,
      ...patchFields,
      id: orderId,
      orderId
    };
    delete updatedOrder._docId;
    delete updatedOrder._docName;

    let pushSent = false;
    let whatsappResult = { sent: false, skipped: true };

    if (transition.shouldUpdateStatus || transition.isNewFailureEvent) {
      // 1. Customer Push Notification (App + Web)
      const copy = nutrolixCore.buildOrderStatusNotificationCopy(
        orderId,
        nextStatus,
        finalCourier,
        finalAwb,
        classified.reason || ''
      );
      if (copy && copy.title && typeof deps.dispatchPushToCustomer === 'function') {
        try {
          const pushDedupKey = transition.isNewFailureEvent && nextFailFp
            ? `notif_${orderId}_delivery_failed_${nextFailFp.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`
            : copy.dedupKey;
          const pushRes = await deps.dispatchPushToCustomer({
            uid: targetUid,
            customerPhone: targetPhone,
            customerEmail: targetEmail,
            orderId,
            status: copy.statusLabel,
            title: copy.title,
            message: copy.message,
            dedupKey: pushDedupKey
          });
          pushSent = Boolean(pushRes && !pushRes.deduplicated);
        } catch (_) {}
      }

      // 2. Fast2SMS Automatic WhatsApp Order Update (including Delivery Failed & COD Pay Now!)
      if (typeof deps.triggerAutoWhatsappForOrder === 'function') {
        whatsappResult = await deps.triggerAutoWhatsappForOrder(updatedOrder, nextStatus, {
          customerPhone: targetPhone,
          courier: finalCourier,
          trackingNumber: finalAwb,
          failureReason: classified.reason || '',
          location: classified.location || '',
          failureFingerprint: nextFailFp,
          statusLabel: nextStatus,
          codPaymentLink: updatedOrder.codPaymentLink || '',
          hasCodPayLink: Boolean(updatedOrder.codPaymentLink)
        }).catch(() => ({ sent: false }));

        if (whatsappResult && whatsappResult.sent && whatsappResult.stageKey) {
          const nextSentMap = {
            ...(updatedOrder.whatsappSentStages && typeof updatedOrder.whatsappSentStages === 'object' ? updatedOrder.whatsappSentStages : {}),
            [whatsappResult.stageKey]: nowIso
          };
          if (whatsappResult.stageKey === 'delivery_failed' && nextFailFp) {
            nextSentMap.delivery_failed_fp = nextFailFp;
          }
          patchFields.whatsappSentStages = nextSentMap;
          updatedOrder.whatsappSentStages = nextSentMap;
        }
      }
    }

    // Persist locally + Firestore + live orders feed
    if (idx >= 0) orders[idx] = updatedOrder;
    else orders.unshift(updatedOrder);
    deps.safeWriteJson(ordersFile, orders);
    if (typeof deps.invalidateOrdersCaches === 'function') deps.invalidateOrdersCaches();
    if (targetUid && typeof deps.invalidateUserNotifCache === 'function') deps.invalidateUserNotifCache(targetUid);

    await Promise.all([
      nutrolixCore.firestorePatchBothDbs(`orders/${orderId}`, patchFields).catch(() => null),
      typeof deps.publishLatestOrdersFeed === 'function' ? deps.publishLatestOrdersFeed(orders).catch(() => null) : Promise.resolve()
    ]);

    return {
      checked: true,
      updated: Boolean(transition.shouldUpdateStatus || courierMetaChanged),
      statusChanged: Boolean(transition.shouldUpdateStatus),
      previousStatus: order.status || '',
      newStatus: nextStatus,
      stage: classified.stage,
      failureReason: classified.reason || '',
      awb: finalAwb,
      courier: finalCourier,
      pushSent,
      whatsappSent: Boolean(whatsappResult && whatsappResult.sent),
      whatsappResult,
      order: updatedOrder
    };
  } catch (err) {
    return { checked: true, updated: false, error: (err && err.message) || 'Live sync failed' };
  } finally {
    inFlightOrderIds.delete(orderId);
  }
}

/**
 * Batch-syncs all active non-terminal orders that have an AWB number assigned.
 * Safe for periodic background polling and on-demand Admin "Sync Live AWB" button.
 */
async function syncAllActiveAwbOrders(deps, opts = {}) {
  const force = Boolean(opts && opts.force);
  const nowMs = Date.now();

  if (batchSyncInProgress) {
    return { ...lastBatchSummary, skipped: true, reason: 'Live shipment sync already running.' };
  }
  if (!force && (nowMs - lastBatchSyncAt) < BATCH_SYNC_MIN_GAP_MS) {
    return { ...lastBatchSummary, skipped: true, reason: 'Recently synced.' };
  }

  batchSyncInProgress = true;
  lastBatchSyncAt = nowMs;

  const summary = {
    checked: 0,
    updated: 0,
    whatsappSent: 0,
    pushSent: 0,
    lastSyncAt: new Date().toISOString(),
    changes: []
  };

  try {
    const ordersMap = new Map();
    const mergeOrder = (o) => {
      if (!o || typeof o !== 'object') return;
      const oid = String((o.orderId || o.id || o._docId) || '').trim();
      if (!oid) return;
      const clean = { ...o, id: oid, orderId: oid };
      delete clean._docId;
      delete clean._docName;
      const prev = ordersMap.get(oid) || {};
      ordersMap.set(oid, { ...prev, ...clean });
    };

    // 1. Zero-read local file + warm in-memory caches (0 Firestore reads!)
    const localOrders = deps.safeReadJson(deps.ordersFile, []);
    if (Array.isArray(localOrders)) {
      for (const o of localOrders) mergeOrder(o);
    }
    if (typeof deps.getCachedOrders === 'function') {
      const cached = deps.getCachedOrders();
      if (Array.isArray(cached)) {
        for (const o of cached) mergeOrder(o);
      }
    }

    // 2. Ultra-low-read cold-start hydration: ONLY read the SINGLE summary doc (1 Firestore read instead of 200!)
    //    and only when forced (Admin Sync button) or when local/memory cache has not seen orders yet.
    const shouldReadSingleFeedDoc =
      !nutrolixCore.isFirestoreQuotaExhausted() &&
      (force || (ordersMap.size === 0 && (nowMs - lastColdFeedReadAt) >= COLD_FEED_READ_MIN_GAP_MS));

    if (shouldReadSingleFeedDoc) {
      lastColdFeedReadAt = nowMs;
      try {
        const feedDoc = await nutrolixCore.firestoreGetFirstAvailable('catalogStore/latest_orders_feed');
        if (feedDoc && feedDoc.dataJson) {
          const parsed = JSON.parse(feedDoc.dataJson);
          if (Array.isArray(parsed)) {
            for (const o of parsed) mergeOrder(o);
          }
        }
      } catch (_) {}
    }

    const cutoffMs = nowMs - MAX_ACTIVE_ORDER_AGE_MS;
    const candidates = Array.from(ordersMap.values())
      .filter((o) => {
        if (!o) return false;
        const awb = String(o.trackingNumber || o.awb || '').trim();
        if (!awb) return false;
        const norm = nutrolixCore.normalizeOrderStatus(o.status);
        if (isTerminalStatusKey(norm.key)) return false;
        const ts = Number(o.timestamp || o.orderTimeMillis || Date.parse(o.createdAt || o.orderTime || 0) || 0);
        if (ts > 0 && ts < cutoffMs) return false;
        return true;
      })
      .sort((a, b) => {
        const ta = Number(a.timestamp || a.orderTimeMillis || Date.parse(a.createdAt || 0) || 0);
        const tb = Number(b.timestamp || b.orderTimeMillis || Date.parse(b.createdAt || 0) || 0);
        return tb - ta;
      })
      .slice(0, MAX_ORDERS_PER_BATCH);

    for (let i = 0; i < candidates.length; i += BATCH_CONCURRENCY) {
      const slice = candidates.slice(i, i + BATCH_CONCURRENCY);
      const results = await Promise.all(
        slice.map((ord) => syncSingleOrderLiveTracking(ord, deps, { force }))
      );
      for (const r of results) {
        if (!r) continue;
        if (r.checked) summary.checked++;
        if (r.updated) summary.updated++;
        if (r.whatsappSent) summary.whatsappSent++;
        if (r.pushSent) summary.pushSent++;
        if (r.statusChanged) {
          summary.changes.push({
            orderId: String((r.order && (r.order.orderId || r.order.id)) || ''),
            awb: r.awb || '',
            courier: r.courier || '',
            from: r.previousStatus || '',
            to: r.newStatus || '',
            failureReason: r.failureReason || '',
            whatsappSent: Boolean(r.whatsappSent)
          });
        }
      }
    }

    lastBatchSummary = summary;
    return summary;
  } finally {
    batchSyncInProgress = false;
  }
}

function getLiveSyncStatus() {
  return {
    isRunning: batchSyncInProgress,
    lastSyncAt: lastBatchSummary.lastSyncAt || '',
    lastSummary: lastBatchSummary
  };
}

module.exports = {
  evaluateCourierTransition,
  buildFailureFingerprint,
  syncSingleOrderLiveTracking,
  syncAllActiveAwbOrders,
  getLiveSyncStatus
};
