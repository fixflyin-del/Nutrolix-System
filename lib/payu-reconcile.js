const crypto = require('crypto');
const https = require('https');
const querystring = require('querystring');

function getCustomerSessionSecret() {
  const base = String(
    process.env.CUSTOMER_SESSION_SECRET ||
    process.env.ADMIN_SESSION_SECRET ||
    process.env.FAST2SMS_API_KEY ||
    process.env.PAYU_MERCHANT_SALT ||
    ''
  ).trim();
  if (!base) {
    if (!getCustomerSessionSecret._ephemeral) {
      getCustomerSessionSecret._ephemeral = crypto.randomBytes(32).toString('hex');
    }
    return getCustomerSessionSecret._ephemeral;
  }
  return crypto.createHash('sha256').update('nutrolix_customer_otp_session_v1:' + base).digest('hex');
}

function clean10IndianPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length >= 10) {
    const last10 = digits.slice(-10);
    if (/^[6-9]\d{9}$/.test(last10)) return last10;
  }
  return '';
}

function signCustomerOtpSessionToken(uid, phone, ttlSeconds = 90 * 24 * 3600) {
  const cleanPhone = clean10IndianPhone(phone);
  if (!cleanPhone) return '';
  const cleanUid = String(uid || ('phone_' + cleanPhone)).trim() || ('phone_' + cleanPhone);
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1,
    uid: cleanUid,
    phone: cleanPhone,
    iat: nowSec,
    exp: nowSec + Math.max(300, Number(ttlSeconds) || 86400)
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getCustomerSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyCustomerOtpSessionToken(token, expectedPhone = '') {
  try {
    const raw = String(token || '').trim().replace(/^Bearer\s+/i, '').trim();
    const parts = raw.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const [encoded, receivedSig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', getCustomerSessionSecret())
      .update(encoded)
      .digest('base64url');
    const a = Buffer.from(receivedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!parsed.exp || nowSec > Number(parsed.exp)) return null;
    const tokenPhone = clean10IndianPhone(parsed.phone || '');
    if (!tokenPhone) return null;
    const cleanExpected = clean10IndianPhone(expectedPhone);
    if (cleanExpected && tokenPhone !== cleanExpected) return null;
    return {
      uid: String(parsed.uid || ('phone_' + tokenPhone)),
      phone: tokenPhone,
      iat: Number(parsed.iat || 0),
      exp: Number(parsed.exp || 0)
    };
  } catch (_) {
    return null;
  }
}

function safeTimingEqualHex(aRaw, bRaw) {
  const aStr = String(aRaw || '').trim().toLowerCase();
  const bStr = String(bRaw || '').trim().toLowerCase();
  if (!aStr || !bStr || aStr.length !== bStr.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(aStr, 'utf8'), Buffer.from(bStr, 'utf8'));
  } catch (_) {
    return false;
  }
}

/**
 * Computes and verifies PayU India reverse SHA-512 hash.
 * Official PayU India formula:
 * - Without additionalCharges:
 *     salt|status|udf10|udf9|udf8|udf7|udf6|udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key
 * - With additionalCharges (non-empty):
 *     additionalCharges|salt|status|udf10|udf9|udf8|udf7|udf6|udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key
 */
function verifyPayuReverseHash(params, key, salt) {
  const receivedHash = String((params && params.hash) || '').trim().toLowerCase();
  if (!receivedHash || !key || !salt) {
    return { valid: false, matchedVariant: null };
  }

  const s = (v) => (v == null ? '' : String(v));
  const status = s(params.status).trim();
  const email = s(params.email);
  const firstname = s(params.firstname);
  const productinfo = s(params.productinfo);
  const amount = s(params.amount);
  const txnid = s(params.txnid);
  const additionalCharges = s(params.additionalCharges).trim();
  const udf10 = s(params.udf10);
  const udf9 = s(params.udf9);
  const udf8 = s(params.udf8);
  const udf7 = s(params.udf7);
  const udf6 = s(params.udf6);
  const udf5 = s(params.udf5);
  const udf4 = s(params.udf4);
  const udf3 = s(params.udf3);
  const udf2 = s(params.udf2);
  const udf1 = s(params.udf1);

  const baseCore = `${salt}|${status}|${udf10}|${udf9}|${udf8}|${udf7}|${udf6}|${udf5}|${udf4}|${udf3}|${udf2}|${udf1}|${email}|${firstname}|${productinfo}|${amount}|${txnid}|${key}`;
  const candidates = [
    { name: 'standard', raw: baseCore }
  ];
  if (additionalCharges) {
    candidates.unshift({
      name: 'additionalCharges',
      raw: `${additionalCharges}|${baseCore}`
    });
  }
  const splitInfo = s(params.splitInfo).trim();
  if (splitInfo) {
    candidates.push({
      name: 'splitInfo',
      raw: `${splitInfo}|${baseCore}`
    });
  }

  for (const cand of candidates) {
    const digest = crypto.createHash('sha512').update(cand.raw).digest('hex').toLowerCase();
    if (safeTimingEqualHex(receivedHash, digest)) {
      return { valid: true, matchedVariant: cand.name };
    }
  }
  return { valid: false, matchedVariant: null };
}

function isPayuAmountMatch(expectedAmount, receivedAmount, tolerance = 0.05) {
  const exp = Number(expectedAmount);
  const rec = Number(receivedAmount);
  if (!Number.isFinite(exp) || exp <= 0 || !Number.isFinite(rec) || rec <= 0) return false;
  if (exp.toFixed(2) === rec.toFixed(2)) return true;
  return Math.abs(exp - rec) <= tolerance;
}

function isPayuGatewayRecordPaid(rec) {
  if (!rec || typeof rec !== 'object') return false;
  const status = String(rec.status || '').trim().toLowerCase();
  const unmapped = String(rec.unmappedstatus || '').trim().toLowerCase();
  if (status !== 'success') return false;
  if (unmapped && (unmapped.includes('cancel') || unmapped.includes('fail') || unmapped.includes('drop') || unmapped.includes('bounced'))) {
    return false;
  }
  return true;
}

function getPayuVerifyEndpoint(paymentUrl = '') {
  return String(paymentUrl || '').toLowerCase().includes('test.payu.in')
    ? 'https://test.payu.in/merchant/postservice.php?form=2'
    : 'https://info.payu.in/merchant/postservice.php?form=2';
}

/**
 * Authoritative Server-to-Server PayU India `verify_payment` API call.
 * Accepts 1 or more txnids (batched up to 40 per request) and returns a map of
 * txnid -> { found, isPaid, status, unmappedstatus, mihpayid, amount, netAmountDebit, mode, bankRefNum, errorMessage, addedon, raw }.
 */
async function verifyPayuTransactionsFromGateway(txnids, { key, salt, paymentUrl = '', timeoutMs = 12000 } = {}) {
  const cleanTxnids = Array.from(new Set(
    (Array.isArray(txnids) ? txnids : [txnids])
      .map(t => String(t || '').trim())
      .filter(t => /^[A-Za-z0-9_-]{4,64}$/.test(t))
  ));
  if (!cleanTxnids.length || !key || !salt) {
    return { ok: false, error: 'Missing txnid or PayU credentials', transactions: {} };
  }

  const endpoint = getPayuVerifyEndpoint(paymentUrl);
  const transactions = {};
  const batchSize = 30;

  for (let i = 0; i < cleanTxnids.length; i += batchSize) {
    const batch = cleanTxnids.slice(i, i + batchSize);
    const var1 = batch.join('|');
    const command = 'verify_payment';
    const hash = crypto
      .createHash('sha512')
      .update(`${key}|${command}|${var1}|${salt}`)
      .digest('hex')
      .toLowerCase();

    const postBody = querystring.stringify({
      key,
      command,
      var1,
      hash
    });

    const parsed = await new Promise((resolve, reject) => {
      const req = https.request(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json',
          'Content-Length': Buffer.byteLength(postBody)
        },
        timeout: timeoutMs
      }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode || 500, data: JSON.parse(raw || '{}') });
          } catch (_) {
            reject(new Error(`PayU verify_payment returned non-JSON (HTTP ${res.statusCode})`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('PayU verify_payment request timed out')));
      req.on('error', reject);
      req.write(postBody);
      req.end();
    });

    const details = parsed && parsed.data && parsed.data.transaction_details && typeof parsed.data.transaction_details === 'object'
      ? parsed.data.transaction_details
      : {};

    for (const tid of batch) {
      const rec = details[tid];
      if (!rec || typeof rec !== 'object' || String(rec.status || '').toLowerCase() === 'not found') {
        transactions[tid] = {
          txnid: tid,
          found: false,
          isPaid: false,
          status: 'not_found',
          unmappedstatus: '',
          mihpayid: '',
          amount: 0,
          netAmountDebit: 0,
          mode: '',
          bankRefNum: '',
          errorMessage: String((rec && (rec.error_Message || rec.field9)) || 'Transaction not found on PayU'),
          addedon: ''
        };
        continue;
      }
      const paid = isPayuGatewayRecordPaid(rec);
      const amtNum = Number(rec.amt || rec.amount || 0);
      const netDebitNum = Number(rec.net_amount_debit || rec.amt || rec.amount || 0);
      transactions[tid] = {
        txnid: tid,
        found: true,
        isPaid: paid,
        status: String(rec.status || '').trim().toLowerCase(),
        unmappedstatus: String(rec.unmappedstatus || '').trim(),
        mihpayid: String(rec.mihpayid || '').trim(),
        amount: Number.isFinite(amtNum) ? amtNum : 0,
        netAmountDebit: Number.isFinite(netDebitNum) ? netDebitNum : 0,
        mode: String(rec.mode || '').trim(),
        bankRefNum: String(rec.bank_ref_num || '').trim(),
        errorMessage: String(rec.error_Message || rec.field9 || '').trim(),
        addedon: String(rec.addedon || '').trim(),
        phone: clean10IndianPhone(rec.phone || ''),
        productinfo: String(rec.productinfo || '').trim(),
        firstname: String(rec.firstname || '').trim()
      };
    }
  }

  return { ok: true, transactions };
}

module.exports = {
  clean10IndianPhone,
  signCustomerOtpSessionToken,
  verifyCustomerOtpSessionToken,
  verifyPayuReverseHash,
  isPayuAmountMatch,
  isPayuGatewayRecordPaid,
  getPayuVerifyEndpoint,
  verifyPayuTransactionsFromGateway
};
