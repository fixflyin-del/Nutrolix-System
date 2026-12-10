/**
 * Nutrolix Real-Time Animated Shipment Tracking Graphic
 * Shared across Web & Android App (/track and /orders).
 * Renders an animated status header, floating real-time location callout bubble
 * with live radar pulse and "View Details >" jump action, and a 4-milestone
 * progress bar with an animated delivery truck gliding to the live stage.
 */
(function (global) {
  'use strict';

  var STYLE_TAG_ID = 'nutrolixLiveTrackGraphicStyles';

  var MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function escapeHtml(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function injectStyles() {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLE_TAG_ID)) return;
    var style = document.createElement('style');
    style.id = STYLE_TAG_ID;
    style.textContent = [
      '.ntx-lt-card {',
      '  position: relative;',
      '  background: #FFFFFF;',
      '  border-radius: 20px;',
      '  padding: 16px 16px 14px;',
      '  border: 1px solid #E8ECF2;',
      '  box-shadow: 0 4px 18px -6px rgba(15, 23, 42, 0.06);',
      '  font-family: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
      '  overflow: hidden;',
      '}',
      '@media (min-width: 640px) {',
      '  .ntx-lt-card { padding: 20px 22px 18px; }',
      '}',
      '.ntx-lt-header {',
      '  display: flex;',
      '  align-items: center;',
      '  gap: 14px;',
      '  margin-bottom: 18px;',
      '}',
      '.ntx-lt-icon-box {',
      '  width: 50px;',
      '  height: 50px;',
      '  border-radius: 13px;',
      '  background: linear-gradient(180deg, #F8FAFC 0%, #F1F5F9 100%);',
      '  border: 1px solid #E2E8F0;',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  flex-shrink: 0;',
      '  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.05);',
      '}',
      '.ntx-lt-icon-box.is-moving svg {',
      '  animation: ntxBoxBreath 2.8s ease-in-out infinite;',
      '}',
      '.ntx-lt-title {',
      '  font-size: 18px;',
      '  line-height: 1.2;',
      '  font-weight: 800;',
      '  color: #242636;',
      '  letter-spacing: -0.02em;',
      '  margin: 0;',
      '}',
      '@media (min-width: 640px) {',
      '  .ntx-lt-title { font-size: 20px; }',
      '}',
      '.ntx-lt-subtitle {',
      '  font-size: 13px;',
      '  line-height: 1.35;',
      '  font-weight: 600;',
      '  color: #6B6F82;',
      '  margin: 3px 0 0;',
      '}',
      '.ntx-lt-stage-wrap {',
      '  position: relative;',
      '  padding-top: 74px;',
      '  padding-bottom: 2px;',
      '}',
      '.ntx-lt-bubble-anchor {',
      '  position: absolute;',
      '  top: 0;',
      '  left: 0%;',
      '  transform: translateX(-50%);',
      '  z-index: 20;',
      '  transition: left 1.15s cubic-bezier(0.22, 1, 0.36, 1);',
      '  pointer-events: auto;',
      '}',
      '.ntx-lt-bubble {',
      '  position: relative;',
      '  display: inline-flex;',
      '  align-items: flex-start;',
      '  gap: 10px;',
      '  background: #303140;',
      '  color: #FFFFFF;',
      '  border-radius: 14px;',
      '  padding: 9px 14px 10px 13px;',
      '  min-width: 148px;',
      '  max-width: 220px;',
      '  box-shadow: 0 10px 24px -6px rgba(24, 26, 40, 0.38);',
      '  animation: ntxBubblePop 0.48s cubic-bezier(0.22, 1, 0.36, 1) both;',
      '}',
      '.ntx-lt-bubble.is-moving {',
      '  animation: ntxBubblePop 0.48s cubic-bezier(0.22, 1, 0.36, 1) both, ntxBubbleFloat 3.2s ease-in-out 0.6s infinite;',
      '}',
      '.ntx-lt-bubble-arrow {',
      '  position: absolute;',
      '  bottom: -6px;',
      '  left: 50%;',
      '  width: 12px;',
      '  height: 12px;',
      '  background: #303140;',
      '  transform: translateX(-50%) rotate(45deg);',
      '  border-radius: 2px;',
      '  pointer-events: none;',
      '}',
      '.ntx-lt-dot-wrap {',
      '  position: relative;',
      '  width: 11px;',
      '  height: 11px;',
      '  margin-top: 4px;',
      '  flex-shrink: 0;',
      '}',
      '.ntx-lt-dot-core {',
      '  position: absolute;',
      '  inset: 0;',
      '  border-radius: 9999px;',
      '  background: #0BA372;',
      '}',
      '.ntx-lt-dot-core.is-danger { background: #F43F5E; }',
      '.ntx-lt-dot-core.is-warn { background: #F59E0B; }',
      '.ntx-lt-dot-ping {',
      '  position: absolute;',
      '  inset: -4px;',
      '  border-radius: 9999px;',
      '  background: rgba(11, 163, 114, 0.52);',
      '  animation: ntxLivePing 1.8s cubic-bezier(0, 0, 0.2, 1) infinite;',
      '}',
      '.ntx-lt-dot-ping.is-danger { background: rgba(244, 63, 94, 0.55); }',
      '.ntx-lt-dot-ping.is-warn { background: rgba(245, 158, 11, 0.55); }',
      '.ntx-lt-bubble-body {',
      '  min-width: 0;',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 2px;',
      '}',
      '.ntx-lt-city {',
      '  font-size: 13.5px;',
      '  line-height: 1.25;',
      '  font-weight: 700;',
      '  color: #FFFFFF;',
      '  white-space: nowrap;',
      '  overflow: hidden;',
      '  text-overflow: ellipsis;',
      '  max-width: 168px;',
      '}',
      '.ntx-lt-view-btn {',
      '  appearance: none;',
      '  border: 0;',
      '  background: transparent;',
      '  padding: 0;',
      '  margin: 0;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  gap: 4px;',
      '  color: #FFFFFF;',
      '  font-size: 12.5px;',
      '  font-weight: 600;',
      '  cursor: pointer;',
      '  text-align: left;',
      '  width: fit-content;',
      '}',
      '.ntx-lt-view-btn:hover .ntx-lt-view-text { opacity: 0.85; }',
      '.ntx-lt-view-text {',
      '  border-bottom: 1.5px dashed rgba(255, 255, 255, 0.82);',
      '  padding-bottom: 1px;',
      '  line-height: 1.2;',
      '}',
      '.ntx-lt-view-chev {',
      '  font-size: 14px;',
      '  line-height: 1;',
      '  font-weight: 700;',
      '  transform: translateY(-0.5px);',
      '}',
      '.ntx-lt-track-area {',
      '  position: relative;',
      '  height: 30px;',
      '  margin: 0 12px;',
      '}',
      '.ntx-lt-line-bg {',
      '  position: absolute;',
      '  left: 0;',
      '  right: 0;',
      '  top: 50%;',
      '  height: 3.5px;',
      '  transform: translateY(-50%);',
      '  background: #D3D3DE;',
      '  border-radius: 9999px;',
      '  overflow: hidden;',
      '}',
      '.ntx-lt-line-fill {',
      '  position: absolute;',
      '  left: 0;',
      '  top: 0;',
      '  bottom: 0;',
      '  width: 0%;',
      '  background: #008C5F;',
      '  border-radius: 9999px;',
      '  transition: width 1.15s cubic-bezier(0.22, 1, 0.36, 1);',
      '  overflow: hidden;',
      '}',
      '.ntx-lt-line-fill.is-danger { background: #E11D48; }',
      '.ntx-lt-line-fill.is-warn { background: #D97706; }',
      '.ntx-lt-line-fill.is-moving::after {',
      '  content: "";',
      '  position: absolute;',
      '  inset: 0;',
      '  background: linear-gradient(90deg, rgba(255,255,255,0) 0%, rgba(167,243,208,0.68) 50%, rgba(255,255,255,0) 100%);',
      '  width: 45%;',
      '  animation: ntxLineShimmer 2.1s linear infinite;',
      '}',
      '.ntx-lt-node {',
      '  position: absolute;',
      '  top: 50%;',
      '  width: 26px;',
      '  height: 26px;',
      '  border-radius: 9999px;',
      '  transform: translate(-50%, -50%);',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '  z-index: 5;',
      '  background: #D1D1DC;',
      '  box-shadow: 0 0 0 3px #FFFFFF;',
      '  transition: background-color 0.4s ease, transform 0.35s ease;',
      '}',
      '.ntx-lt-node.is-done { background: #008C5F; }',
      '.ntx-lt-node.is-danger { background: #E11D48; }',
      '.ntx-lt-node.is-warn { background: #D97706; }',
      '.ntx-lt-truck-wrap {',
      '  position: absolute;',
      '  top: 50%;',
      '  left: 0%;',
      '  transform: translate(-50%, -56%);',
      '  z-index: 12;',
      '  transition: left 1.15s cubic-bezier(0.22, 1, 0.36, 1);',
      '  pointer-events: none;',
      '  display: flex;',
      '  align-items: center;',
      '  justify-content: center;',
      '}',
      '.ntx-lt-truck-inner {',
      '  display: inline-flex;',
      '  align-items: center;',
      '  filter: drop-shadow(0 3px 4px rgba(37, 99, 235, 0.25));',
      '}',
      '.ntx-lt-truck-inner.is-moving {',
      '  animation: ntxTruckBounce 0.72s ease-in-out infinite;',
      '}',
      '.ntx-lt-truck-inner.is-reverse {',
      '  transform: scaleX(-1);',
      '}',
      '.ntx-lt-truck-inner.is-moving .ntx-wheel {',
      '  transform-box: fill-box;',
      '  transform-origin: center;',
      '  animation: ntxWheelSpin 0.65s linear infinite;',
      '}',
      '.ntx-lt-speed-lines {',
      '  position: absolute;',
      '  right: 100%;',
      '  top: 50%;',
      '  transform: translateY(-50%);',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 2.5px;',
      '  margin-right: 1px;',
      '}',
      '.ntx-lt-speed-lines span {',
      '  display: block;',
      '  height: 1.8px;',
      '  border-radius: 9999px;',
      '  background: rgba(74, 137, 243, 0.72);',
      '  animation: ntxSpeedStreak 0.9s ease-out infinite;',
      '}',
      '.ntx-lt-speed-lines span:nth-child(1) { width: 10px; animation-delay: 0s; }',
      '.ntx-lt-speed-lines span:nth-child(2) { width: 7px; animation-delay: 0.28s; }',
      '.ntx-lt-labels {',
      '  display: grid;',
      '  grid-template-columns: 1fr 1fr 1.15fr 0.9fr;',
      '  gap: 4px;',
      '  margin-top: 8px;',
      '}',
      '.ntx-lt-lbl-col { min-width: 0; }',
      '.ntx-lt-lbl-col.align-left { text-align: left; }',
      '.ntx-lt-lbl-col.align-center { text-align: center; }',
      '.ntx-lt-lbl-col.align-right { text-align: right; }',
      '.ntx-lt-lbl-title {',
      '  font-size: 11.5px;',
      '  line-height: 1.25;',
      '  font-weight: 700;',
      '  color: #242636;',
      '}',
      '@media (min-width: 420px) {',
      '  .ntx-lt-lbl-title { font-size: 12.5px; }',
      '}',
      '.ntx-lt-lbl-title.is-pending { color: #64697D; font-weight: 600; }',
      '.ntx-lt-lbl-date {',
      '  font-size: 11px;',
      '  line-height: 1.3;',
      '  font-weight: 500;',
      '  color: #6B6F82;',
      '  margin-top: 2px;',
      '}',
      '.ntx-lt-highlight-pulse {',
      '  animation: ntxTargetHighlight 1.6s ease-out;',
      '}',
      '@keyframes ntxLivePing {',
      '  0% { transform: scale(0.8); opacity: 0.85; }',
      '  75%, 100% { transform: scale(2.15); opacity: 0; }',
      '}',
      '@keyframes ntxTruckBounce {',
      '  0%, 100% { transform: translateY(0px); }',
      '  50% { transform: translateY(-1.8px); }',
      '}',
      '@keyframes ntxWheelSpin {',
      '  from { transform: rotate(0deg); }',
      '  to { transform: rotate(360deg); }',
      '}',
      '@keyframes ntxSpeedStreak {',
      '  0% { transform: translateX(3px); opacity: 0; }',
      '  35% { opacity: 0.9; }',
      '  100% { transform: translateX(-7px); opacity: 0; }',
      '}',
      '@keyframes ntxLineShimmer {',
      '  0% { transform: translateX(-110%); }',
      '  100% { transform: translateX(260%); }',
      '}',
      '@keyframes ntxBubblePop {',
      '  0% { opacity: 0; transform: translateY(8px) scale(0.94); }',
      '  100% { opacity: 1; transform: translateY(0) scale(1); }',
      '}',
      '@keyframes ntxBubbleFloat {',
      '  0%, 100% { transform: translateY(0px); }',
      '  50% { transform: translateY(-2.5px); }',
      '}',
      '@keyframes ntxBoxBreath {',
      '  0%, 100% { transform: translateY(0px); }',
      '  50% { transform: translateY(-1.5px); }',
      '}',
      '@keyframes ntxTargetHighlight {',
      '  0% { box-shadow: 0 0 0 0 rgba(0, 140, 95, 0.45); }',
      '  35% { box-shadow: 0 0 0 6px rgba(0, 140, 95, 0.22); }',
      '  100% { box-shadow: 0 0 0 0 rgba(0, 140, 95, 0); }',
      '}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function parseAnyDate(raw) {
    if (!raw) return null;
    if (raw instanceof Date && !isNaN(raw.getTime())) return raw;
    if (typeof raw === 'number' && isFinite(raw)) {
      var dNum = new Date(raw);
      return isNaN(dNum.getTime()) ? null : dNum;
    }
    var s = String(raw).trim();
    if (!s) return null;

    // Handle DD-MM-YYYY or DD/MM/YYYY (common in Indian courier APIs like ZipyPost/Delhivery)
    var dmy = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (dmy) {
      var dd = parseInt(dmy[1], 10);
      var mm = parseInt(dmy[2], 10) - 1;
      var yyyy = parseInt(dmy[3], 10);
      if (yyyy < 100) yyyy += 2000;
      if (mm >= 0 && mm <= 11 && dd >= 1 && dd <= 31) {
        var hh = dmy[4] ? parseInt(dmy[4], 10) : 12;
        var min = dmy[5] ? parseInt(dmy[5], 10) : 0;
        var parsedDmy = new Date(yyyy, mm, dd, hh, min, 0);
        if (!isNaN(parsedDmy.getTime())) return parsedDmy;
      }
    }

    // Handle YYYY-MM-DD
    var ymd = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (ymd && s.length <= 19) {
      var parsedYmd = new Date(parseInt(ymd[1], 10), parseInt(ymd[2], 10) - 1, parseInt(ymd[3], 10), 12, 0, 0);
      if (!isNaN(parsedYmd.getTime())) return parsedYmd;
    }

    var d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  function formatDayMonth(raw) {
    var d = parseAnyDate(raw);
    if (!d) return '';
    var day = String(d.getDate()).padStart(2, '0');
    return day + ' ' + MONTHS_SHORT[d.getMonth()];
  }

  function formatWeekdayDayMonth(raw) {
    var d = parseAnyDate(raw);
    if (!d) return '';
    var day = String(d.getDate()).padStart(2, '0');
    return DAYS_SHORT[d.getDay()] + ', ' + day + ' ' + MONTHS_SHORT[d.getMonth()];
  }

  function addDays(dateObj, days) {
    if (!dateObj) return null;
    var copy = new Date(dateObj.getTime());
    copy.setDate(copy.getDate() + days);
    return copy;
  }

  function cleanCityName(rawLocation) {
    var s = String(rawLocation || '').trim();
    if (!s) return '';
    // Strip trailing parenthetical state like "Nashik_Hub (Maharashtra)" -> "Nashik_Hub"
    s = s.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    // Split on comma and pick first meaningful segment
    var firstPart = s.split(',')[0].trim();
    // Clean underscores / warehouse suffixes like "_Central", "_Hub", "_GW", "_PC", "_DC"
    firstPart = firstPart
      .replace(/[_-]+/g, ' ')
      .replace(/\b(hub|gw|pc|dc|b2c|b2b|lmd|central|processing|center|centre|warehouse|facility|sorting|sort|branch|office|depot|gateway)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!firstPart) {
      firstPart = s.split(',')[0].replace(/[_-]+/g, ' ').trim();
    }
    if (firstPart.length > 22) {
      firstPart = firstPart.slice(0, 21).trim() + '…';
    }
    // Title-case ALL CAPS city names like "NASHIK" -> "Nashik"
    if (firstPart === firstPart.toUpperCase() && /[A-Z]/.test(firstPart)) {
      firstPart = firstPart.toLowerCase().replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
    }
    return firstPart;
  }

  function resolveStageInfo(opts) {
    var order = opts.order || {};
    var shipment = opts.shipment || {};
    var checkpoints = Array.isArray(shipment.checkpoints) ? shipment.checkpoints : [];
    var statusText = String(opts.status || shipment.currentStatus || order.status || 'Order Confirmed').trim();
    var liveStage = String(shipment.liveStage || '').toLowerCase();
    var low = statusText.toLowerCase();

    var isCancelled = Boolean(opts.isCancelled) || low.includes('cancel') || low.includes('reject');
    var isRto = Boolean(opts.isRto) || /\brto\b/.test(low) || low.includes('return to origin') || low.includes('returned');
    var isFailed = Boolean(opts.isDeliveryFailed) ||
      liveStage === 'delivery_failed' ||
      low.includes('delivery fail') ||
      low.includes('delivery_fail') ||
      low.includes('undeliver') ||
      low.includes('ndr') ||
      low.includes('attempt fail');

    // Determine canonical 0..4 step index if not explicitly supplied
    var stepIdx = typeof opts.stepIdx === 'number' && !isNaN(opts.stepIdx) ? opts.stepIdx : -1;
    if (stepIdx < 0) {
      if (isFailed) stepIdx = 3;
      else if (liveStage === 'delivered' || (low.includes('deliver') && !low.includes('out') && !low.includes('un'))) stepIdx = 4;
      else if (liveStage === 'out_for_delivery' || low.includes('out for delivery') || low.includes('out_for_delivery') || low === 'ofd') stepIdx = 3;
      else if (liveStage === 'in_transit' || low.includes('transit') || low.includes('ship') || low.includes('dispatch') || low.includes('hub') || low.includes('pick') || low.includes('on the way')) stepIdx = 2;
      else if (low.includes('process') || low.includes('prepar') || low.includes('pack') || low.includes('ready')) stepIdx = 1;
      else stepIdx = 0;
    }

    // 4 visual milestone completion states: [Ordered, Shipped, Out for Delivery, Delivery]
    var doneCount = 1; // Ordered is always done unless cancelled
    var truckPct = 10;
    var headline = 'Order Confirmed';
    var isMoving = false;
    var tone = 'emerald'; // emerald | danger | warn

    if (isCancelled) {
      doneCount = 0;
      truckPct = 0;
      headline = 'Order Cancelled';
      isMoving = false;
      tone = 'danger';
    } else if (isRto) {
      doneCount = 2;
      truckPct = 48;
      headline = 'Returning to Origin';
      isMoving = true;
      tone = 'warn';
    } else if (isFailed) {
      doneCount = 3;
      truckPct = 74;
      headline = 'Delivery Failed';
      isMoving = false;
      tone = 'danger';
    } else if (stepIdx >= 4) {
      doneCount = 4;
      truckPct = 100;
      headline = 'Delivered';
      isMoving = false;
      tone = 'emerald';
    } else if (stepIdx === 3) {
      doneCount = 3;
      truckPct = 82;
      headline = 'Out for Delivery';
      isMoving = true;
      tone = 'emerald';
    } else if (stepIdx === 2) {
      doneCount = 2;
      // Nudge truck slightly further along between Shipped (33.3%) and OFD (66.7%) as scans accumulate
      var scanBoost = Math.min(8, Math.max(0, checkpoints.length - 1) * 1.5);
      truckPct = Math.round((46 + scanBoost) * 10) / 10;
      headline = 'On the way';
      isMoving = true;
      tone = 'emerald';
    } else if (stepIdx === 1) {
      doneCount = 1;
      truckPct = 20;
      headline = 'Preparing order';
      isMoving = true;
      tone = 'emerald';
    } else {
      doneCount = 1;
      truckPct = 12;
      headline = 'Order Confirmed';
      isMoving = true;
      tone = 'emerald';
    }

    // Extract dates for the 4 milestone nodes
    var orderedDateObj = parseAnyDate(order.createdAt || order.timestamp);
    var orderedDateTxt = formatDayMonth(orderedDateObj) || 'Placed';

    // Find shipped scan date (earliest transit/pickup/manifested scan or shipment.pickupDate)
    var shippedDateObj = parseAnyDate(shipment.pickupDate);
    if (!shippedDateObj && checkpoints.length > 0) {
      for (var i = checkpoints.length - 1; i >= 0; i--) {
        var cpS = checkpoints[i] || {};
        var cpDate = parseAnyDate(cpS.scanDate || cpS.timestamp);
        if (cpDate) {
          shippedDateObj = cpDate;
          break;
        }
      }
    }
    if (!shippedDateObj && doneCount >= 2) {
      shippedDateObj = parseAnyDate(order.dispatchedAt || order.statusUpdatedAt) || orderedDateObj;
    }

    // Find Out for Delivery & Delivered scan dates if reached
    var ofdDateObj = null;
    var deliveredDateObj = null;
    for (var j = 0; j < checkpoints.length; j++) {
      var cp = checkpoints[j] || {};
      var cpLow = String(cp.status || cp.description || '').toLowerCase();
      var cpDt = parseAnyDate(cp.scanDate || cp.timestamp);
      if (!cpDt) continue;
      if (!deliveredDateObj && cpLow.includes('deliver') && !cpLow.includes('out') && !cpLow.includes('un') && !cpLow.includes('fail')) {
        deliveredDateObj = cpDt;
      }
      if (!ofdDateObj && (cpLow.includes('out for delivery') || cpLow.includes('out_for_delivery') || cpLow === 'ofd')) {
        ofdDateObj = cpDt;
      }
    }

    var hasAwb = Boolean(String(shipment.awb || order.trackingNumber || order.awb || '').trim());
    var isInstantFood = isInstantHealthyFoodOrder(order, shipment);
    var etaDateObj = parseAnyDate(shipment.expectedDelivery || order.expectedDelivery);
    var estBase = shippedDateObj || orderedDateObj;
    var ofdOrTodayObj = ofdDateObj || parseAnyDate(order.statusUpdatedAt) || new Date();
    var sameDayObj = orderedDateObj || ofdOrTodayObj || new Date();
    var sameDayTxt = formatDayMonth(sameDayObj) || 'Today';
    var fallbackEtaObj = isInstantFood
      ? sameDayObj
      : (etaDateObj || (estBase ? addDays(estBase, 4) : null));

    if (isInstantFood && !isCancelled && !isFailed && !isRto) {
      if (stepIdx === 1) headline = 'Preparing Fresh';
      else if (stepIdx === 2) headline = 'Packed & Ready';
    }

    var shippedDateTxt = isInstantFood
      ? (doneCount >= 2 ? (formatDayMonth(shippedDateObj || sameDayObj) || sameDayTxt) : sameDayTxt)
      : (shippedDateObj
          ? formatDayMonth(shippedDateObj)
          : (orderedDateObj ? formatDayMonth(addDays(orderedDateObj, 1)) : 'Soon'));

    var ofdDateTxt = isInstantFood
      ? (doneCount >= 3 ? (formatDayMonth(ofdDateObj || ofdOrTodayObj) || sameDayTxt) : 'Today')
      : (ofdDateObj
          ? formatDayMonth(ofdDateObj)
          : (doneCount >= 3 && order.statusUpdatedAt
              ? formatDayMonth(order.statusUpdatedAt)
              : (fallbackEtaObj ? formatDayMonth(fallbackEtaObj) : 'Expected')));

    var deliveryDateTxt = deliveredDateObj
      ? formatDayMonth(deliveredDateObj)
      : (doneCount >= 4 && order.statusUpdatedAt
          ? formatDayMonth(order.statusUpdatedAt)
          : (isInstantFood
              ? 'Today'
              : (!hasAwb && !etaDateObj && stepIdx === 3
                  ? (formatDayMonth(ofdOrTodayObj) || 'Today')
                  : (fallbackEtaObj ? formatDayMonth(fallbackEtaObj) : 'Expected'))));

    // Build top subtitle (Instant Food: 20-40 mins today; Local non-AWB OFD: Arriving today; Courier: Delivery by date)
    var subtitle = '';
    if (isCancelled) {
      subtitle = order.cancelReason ? String(order.cancelReason) : 'Order cancelled';
    } else if (isRto) {
      subtitle = shipment.deliveryFailReason || 'Returning to origin warehouse';
    } else if (isFailed) {
      subtitle = shipment.deliveryFailReason || order.deliveryFailReason || 'Delivery attempt failed — tap Support';
    } else if (doneCount >= 4) {
      var delFull = formatWeekdayDayMonth(deliveredDateObj || order.statusUpdatedAt);
      subtitle = delFull ? ('Delivered on ' + delFull) : 'Delivered successfully';
    } else if (isInstantFood) {
      if (stepIdx === 3) {
        subtitle = 'Instant Delivery • Arriving within 15–20 mins';
      } else if (stepIdx === 2) {
        subtitle = 'Freshly packed • Arriving in 15–25 mins';
      } else if (stepIdx === 1) {
        subtitle = 'Preparing fresh in kitchen • Est. 20–35 mins';
      } else {
        subtitle = 'Instant Delivery • Arriving in 25–40 mins';
      }
    } else if (!hasAwb && !etaDateObj && stepIdx === 3) {
      var ofdFull = formatWeekdayDayMonth(ofdOrTodayObj);
      subtitle = ofdFull ? ('Arriving today • ' + ofdFull) : 'Arriving today';
    } else if (etaDateObj) {
      subtitle = 'Delivery by ' + formatWeekdayDayMonth(etaDateObj);
    } else if (shipment.expectedDelivery && String(shipment.expectedDelivery).trim()) {
      subtitle = 'Delivery by ' + String(shipment.expectedDelivery).trim();
    } else if (fallbackEtaObj) {
      subtitle = 'Delivery by ' + formatWeekdayDayMonth(fallbackEtaObj);
    } else {
      subtitle = 'Estimated 3–5 Business Days';
    }

    // Determine real-time city / hub label for the floating dark bubble
    var addr = order.deliveryAddress || {};
    var latestLocation = '';
    for (var k = 0; k < checkpoints.length; k++) {
      var loc = cleanCityName(checkpoints[k] && checkpoints[k].location);
      if (loc) {
        latestLocation = loc;
        break;
      }
    }
    var bubbleCity = '';
    if (isCancelled) {
      bubbleCity = 'Order Cancelled';
    } else if (latestLocation) {
      bubbleCity = latestLocation;
    } else if (doneCount >= 4) {
      bubbleCity = cleanCityName(shipment.destination || addr.city) || 'Delivered';
    } else if (isInstantFood) {
      if (doneCount >= 3) {
        bubbleCity = cleanCityName(shipment.destination || addr.city) || 'Arriving Soon';
      } else {
        bubbleCity = 'Nutrolix Kitchen';
      }
    } else if (doneCount >= 3) {
      bubbleCity = cleanCityName(shipment.destination || addr.city) || 'Local Hub';
    } else if (doneCount === 2) {
      bubbleCity = cleanCityName(shipment.origin || addr.city) || 'In Transit';
    } else {
      bubbleCity = cleanCityName(shipment.origin) || 'Navi Mumbai Hub';
    }

    return {
      isCancelled: isCancelled,
      isRto: isRto,
      isFailed: isFailed,
      isInstantFood: isInstantFood,
      stepIdx: stepIdx,
      doneCount: doneCount,
      truckPct: truckPct,
      headline: headline,
      subtitle: subtitle,
      bubbleCity: bubbleCity,
      isMoving: isMoving,
      tone: tone,
      milestones: [
        { label: 'Ordered', date: orderedDateTxt, pos: 0, align: 'align-left' },
        { label: isInstantFood ? 'Preparing' : 'Shipped', date: shippedDateTxt, pos: 33.333, align: 'align-center' },
        { label: 'Out for Delivery', date: ofdDateTxt, pos: 66.666, align: 'align-center' },
        { label: isRto ? 'Returning' : 'Delivery', date: deliveryDateTxt, pos: 100, align: 'align-right' }
      ]
    };
  }

  function isInstantHealthyFoodOrder(order, shipment) {
    order = order || {};
    shipment = shipment || {};
    var hasAwb = Boolean(String(shipment.awb || order.trackingNumber || order.awb || '').trim());
    if (hasAwb) return false;
    if (order.isHealthyFood === true || order.isFoodOrder === true || order.instantDelivery === true) return true;
    var orderMeta = [
      order.orderType,
      order.category,
      order.fulfillmentType,
      order.deliveryType
    ].map(function (v) { return String(v || '').toLowerCase(); }).join(' ');
    if (/healthy.?food|fresh.?kitchen|kitchen|instant|meal|\bfood\b/.test(orderMeta)) return true;

    var items = Array.isArray(order.items) ? order.items : [];
    var foodCatRe = /healthy.?food|\bfood\b|\bmeal\b|kitchen|beverage|drink|breakfast|lunch|dinner|salad|bowl|dessert|kheer|smoothie|shake/;
    var foodTitleRe = /\b(kheer|talbeenah|talbina|salad|bowl|smoothie|milkshake|shake|sandwich|wrap|paratha|khichdi|soup|juice|oats|porridge|biryani|thali|paneer|omelette|poha|upma|idli|dosa|chilla|sprouts|chaat|lassi|buttermilk|drink|beverage|meal|fresh kitchen|ready.?to.?eat)\b/i;
    for (var i = 0; i < items.length; i++) {
      var it = items[i] || {};
      if (it.isFood === true || it.isHealthyFood === true || Boolean(it.mealId)) return true;
      var itType = String(it.type || it.source || '').toLowerCase();
      if (itType === 'food' || itType.indexOf('healthy') >= 0 || itType.indexOf('kitchen') >= 0) return true;
      var itVariant = String(it.variant || '').toLowerCase();
      if (itVariant.indexOf('fresh kitchen') >= 0) return true;
      var itCat = String(it.category || '').toLowerCase();
      if (itCat && foodCatRe.test(itCat)) return true;
      var itTitle = String(it.title || it.name || it.mealName || '');
      if (itTitle && foodTitleRe.test(itTitle)) return true;
    }
    return false;
  }

  function buildParcelBadgeSvg(info) {
    var badgeBg = '#008C5F';
    var badgeGlyph = '<path d="M10.2 14h6.8m0 0-2.6-2.6M17 14l-2.6 2.6" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
    if (info.tone === 'danger') {
      badgeBg = '#E11D48';
      badgeGlyph = '<path d="M13.6 10.6v3.7m0 2.6h.01" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round"/>';
    } else if (info.tone === 'warn') {
      badgeBg = '#D97706';
      badgeGlyph = '<path d="M16.8 14H10.5m0 0 2.5-2.5M10.5 14l2.5 2.5" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
    } else if (info.doneCount >= 4) {
      badgeBg = '#008C5F';
      badgeGlyph = '<path d="M10.4 14.2 12.6 16.4 17 11.8" stroke="#FFFFFF" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>';
    }

    return [
      '<svg width="42" height="42" viewBox="0 0 44 44" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">',
      '  <!-- Orange 3D Parcel Box -->',
      '  <rect x="13" y="16" width="23" height="22" rx="3.2" fill="#F59438"/>',
      '  <path d="M13 19.2C13 17.4 14.4 16 16.2 16H32.8C34.6 16 36 17.4 36 19.2V21.5H13V19.2Z" fill="#DF7722"/>',
      '  <path d="M22.2 16H26.8V24.8L24.5 23.3L22.2 24.8V16Z" fill="#C45D13"/>',
      '  <rect x="27.2" y="31.5" width="5.5" height="2.6" rx="1.2" fill="#D56C1B" opacity="0.85"/>',
      '  <!-- Overlapping Status Badge -->',
      '  <circle cx="13.6" cy="14" r="9.6" fill="#FFFFFF"/>',
      '  <circle cx="13.6" cy="14" r="8.1" fill="' + badgeBg + '"/>',
      '  ' + badgeGlyph,
      '</svg>'
    ].join('');
  }

  function buildBlueTruckSvg() {
    return [
      '<svg width="34" height="22" viewBox="0 0 36 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">',
      '  <!-- Cargo Body -->',
      '  <rect x="2" y="4" width="20.5" height="13.5" rx="2.2" fill="#4A89F3"/>',
      '  <rect x="2" y="14.2" width="20.5" height="3.3" rx="1" fill="#3B76DF"/>',
      '  <!-- Cab -->',
      '  <path d="M22.5 7.4H29.4C30.4 7.4 31.3 8 31.7 8.9L33.6 12.6C33.9 13.1 34 13.7 34 14.3V16.2C34 17 33.4 17.5 32.6 17.5H22.5V7.4Z" fill="#77AAFA"/>',
      '  <!-- Window -->',
      '  <path d="M24.4 9.2H29.1C29.5 9.2 29.9 9.4 30.1 9.8L31.4 12.4H24.4V9.2Z" fill="#EFF6FF"/>',
      '  <!-- Wheels -->',
      '  <g class="ntx-wheel">',
      '    <circle cx="8.8" cy="18.2" r="3.4" fill="#2A549E"/>',
      '    <circle cx="8.8" cy="18.2" r="1.4" fill="#DBEAFE"/>',
      '    <line x1="8.8" y1="15.4" x2="8.8" y2="21" stroke="#60A5FA" stroke-width="0.9"/>',
      '  </g>',
      '  <g class="ntx-wheel">',
      '    <circle cx="27.4" cy="18.2" r="3.4" fill="#2A549E"/>',
      '    <circle cx="27.4" cy="18.2" r="1.4" fill="#DBEAFE"/>',
      '    <line x1="27.4" y1="15.4" x2="27.4" y2="21" stroke="#60A5FA" stroke-width="0.9"/>',
      '  </g>',
      '</svg>'
    ].join('');
  }

  function buildNodeGlyphSvg(isDanger) {
    if (isDanger) {
      return '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 4.2v4.6m0 2.7h.01" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round"/></svg>';
    }
    return '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.6 8.3 6.6 11.3 12.5 5.2" stroke="#FFFFFF" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  function render(container, opts) {
    if (!container) return null;
    injectStyles();

    var options = opts || {};
    var info = resolveStageInfo(options);

    // Clamp bubble anchor horizontally so it never clips off narrow 360px mobile screens
    var clampedBubblePct = Math.max(22, Math.min(78, info.truckPct));
    // Shift pointer triangle slightly inside the bubble so it aims accurately at the truck
    var arrowDeltaPct = info.truckPct - clampedBubblePct;
    var arrowLeftPct = Math.max(16, Math.min(84, 50 + arrowDeltaPct * 1.9));

    var dotToneClass = info.tone === 'danger' ? ' is-danger' : (info.tone === 'warn' ? ' is-warn' : '');
    var fillToneClass = info.tone === 'danger' ? ' is-danger' : (info.tone === 'warn' ? ' is-warn' : '');
    var movingClass = info.isMoving ? ' is-moving' : '';
    var reverseClass = info.isRto ? ' is-reverse' : '';

    var nodesHtml = info.milestones.map(function (ms, idx) {
      var isDone = idx < info.doneCount;
      var isFailedNode = info.isFailed && idx === 2;
      var isWarnNode = info.isRto && idx === 1;
      var nodeCls = 'ntx-lt-node' + (isFailedNode ? ' is-danger' : (isWarnNode ? ' is-warn' : (isDone ? ' is-done' : '')));
      return '<div class="' + nodeCls + '" style="left: ' + ms.pos + '%;">' + buildNodeGlyphSvg(isFailedNode) + '</div>';
    }).join('');

    var labelsHtml = info.milestones.map(function (ms, idx) {
      var isDone = idx < info.doneCount;
      return [
        '<div class="ntx-lt-lbl-col ' + ms.align + '">',
        '  <div class="ntx-lt-lbl-title' + (isDone ? '' : ' is-pending') + '">' + escapeHtml(ms.label) + '</div>',
        '  <div class="ntx-lt-lbl-date">' + escapeHtml(ms.date) + '</div>',
        '</div>'
      ].join('');
    }).join('');

    var showTruck = !info.isCancelled && info.doneCount < 4;
    var showBubble = !info.isCancelled;

    container.innerHTML = [
      '<div class="ntx-lt-card" data-live-stage="' + escapeHtml(info.headline) + '">',
      '  <!-- Top Status Row -->',
      '  <div class="ntx-lt-header">',
      '    <div class="ntx-lt-icon-box' + movingClass + '">' + buildParcelBadgeSvg(info) + '</div>',
      '    <div style="min-width:0;">',
      '      <h3 class="ntx-lt-title">' + escapeHtml(info.headline) + '</h3>',
      '      <p class="ntx-lt-subtitle">' + escapeHtml(info.subtitle) + '</p>',
      '    </div>',
      '  </div>',
      '  <!-- Floating Callout Bubble + Animated Progress Track -->',
      '  <div class="ntx-lt-stage-wrap"' + (showBubble ? '' : ' style="padding-top:12px;"') + '>',
      showBubble ? [
        '    <div class="ntx-lt-bubble-anchor" data-target-left="' + clampedBubblePct + '" style="left: 14%;">',
        '      <div class="ntx-lt-bubble' + movingClass + '">',
        '        <span class="ntx-lt-dot-wrap">',
        info.isMoving ? ('          <span class="ntx-lt-dot-ping' + dotToneClass + '"></span>') : '',
        '          <span class="ntx-lt-dot-core' + dotToneClass + '"></span>',
        '        </span>',
        '        <div class="ntx-lt-bubble-body">',
        '          <div class="ntx-lt-city" title="' + escapeHtml(info.bubbleCity) + '">' + escapeHtml(info.bubbleCity) + '</div>',
        '          <button type="button" class="ntx-lt-view-btn" data-action="view-details">',
        '            <span class="ntx-lt-view-text">View Details</span>',
        '            <span class="ntx-lt-view-chev" aria-hidden="true">&#8250;</span>',
        '          </button>',
        '        </div>',
        '        <span class="ntx-lt-bubble-arrow" style="left: ' + arrowLeftPct + '%;"></span>',
        '      </div>',
        '    </div>'
      ].join('') : '',
      '    <div class="ntx-lt-track-area">',
      '      <div class="ntx-lt-line-bg">',
      '        <div class="ntx-lt-line-fill' + fillToneClass + movingClass + '" data-target-width="' + info.truckPct + '" style="width: 0%;"></div>',
      '      </div>',
      '      ' + nodesHtml,
      showTruck ? [
        '      <div class="ntx-lt-truck-wrap" data-target-left="' + info.truckPct + '" style="left: 0%;">',
        '        <div class="ntx-lt-truck-inner' + movingClass + reverseClass + '">',
        info.isMoving ? '          <div class="ntx-lt-speed-lines"><span></span><span></span></div>' : '',
        '          ' + buildBlueTruckSvg(),
        '        </div>',
        '      </div>'
      ].join('') : '',
      '    </div>',
      '    <div class="ntx-lt-labels">' + labelsHtml + '</div>',
      '  </div>',
      '</div>'
    ].join('');

    // Wire "View Details >" smooth-scroll handler
    var btn = container.querySelector('[data-action="view-details"]');
    if (btn && typeof options.onViewDetails === 'function') {
      btn.addEventListener('click', function () {
        options.onViewDetails(info);
      });
    }

    // Trigger smooth glide-in animation on next animation frame
    var triggerGlide = function () {
      var fillEl = container.querySelector('.ntx-lt-line-fill');
      var truckEl = container.querySelector('.ntx-lt-truck-wrap');
      var bubbleEl = container.querySelector('.ntx-lt-bubble-anchor');
      if (fillEl) fillEl.style.width = info.truckPct + '%';
      if (truckEl) truckEl.style.left = info.truckPct + '%';
      if (bubbleEl) bubbleEl.style.left = clampedBubblePct + '%';
    };

    if (typeof global.requestAnimationFrame === 'function') {
      global.requestAnimationFrame(function () {
        global.requestAnimationFrame(triggerGlide);
      });
    } else {
      triggerGlide();
    }

    return info;
  }

  function highlightAndScrollTo(targetEl) {
    if (!targetEl) return;
    if (targetEl.classList && targetEl.classList.contains('hidden')) {
      targetEl.classList.remove('hidden');
    }
    try {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (_) {
      try { targetEl.scrollIntoView(true); } catch (__) {}
    }
    if (targetEl.classList) {
      targetEl.classList.remove('ntx-lt-highlight-pulse');
      // Force reflow so pulse restarts cleanly on repeat clicks
      void targetEl.offsetWidth;
      targetEl.classList.add('ntx-lt-highlight-pulse');
      setTimeout(function () {
        targetEl.classList.remove('ntx-lt-highlight-pulse');
      }, 1700);
    }
  }

  global.NutrolixLiveTrackingGraphic = {
    render: render,
    highlightAndScrollTo: highlightAndScrollTo,
    isInstantHealthyFoodOrder: isInstantHealthyFoodOrder,
    _resolveStageInfo: resolveStageInfo,
    _cleanCityName: cleanCityName,
    _formatDayMonth: formatDayMonth,
    _formatWeekdayDayMonth: formatWeekdayDayMonth
  };
})(typeof window !== 'undefined' ? window : globalThis);
