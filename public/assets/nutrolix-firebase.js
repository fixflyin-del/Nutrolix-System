/**
 * Nutrolix Cloud Database Bridge (Firebase Firestore v10 + Compat)
 * Connects Customer Web App, Mobile App, Android APK, and Admin Terminal to live Firebase Firestore.
 */
(function() {
  if (typeof window.NUTROLIX_API_HOST === 'undefined') {
    window.NUTROLIX_API_HOST = (window.location && (window.location.protocol === 'file:' || window.location.hostname === 'nutrolixweb.vercel.app'))
      ? 'https://nutrolix.in'
      : '';
  }

  const firebaseConfig = {
    apiKey: "AIzaSyBuhfsAcQYge5kp71vHA4qgQhpA7ryur-A",
    authDomain: "com-aistudio-nutrolix-fo-56ac8.firebaseapp.com",
    projectId: "com-aistudio-nutrolix-fo-56ac8",
    storageBucket: "com-aistudio-nutrolix-fo-56ac8.firebasestorage.app",
    messagingSenderId: "836516139018",
    appId: "1:836516139018:android:6ec9886f508ace4b1f4ff3"
  };

  let firestoreDb = null;

  function initDb() {
    try {
      if (typeof firebase !== 'undefined') {
        if (!firebase.apps || !firebase.apps.length) {
          firebase.initializeApp(firebaseConfig);
        }
        if (typeof firebase.firestore === 'function') {
          firestoreDb = firebase.firestore();
        }
      }
    } catch (err) {
      console.warn('Firebase init warning:', err.message);
    }
    return firestoreDb;
  }

  initDb();

  function cleanPhone(p) {
    if (!p) return '';
    return String(p).replace(/\D/g, '').slice(-10);
  }

  function isPaidCustomerOrder(order) {
    if (!order) return false;
    const method = String(order.paymentMethod || '').toLowerCase();
    const paymentStatus = String(order.paymentStatus || '').trim().toLowerCase();
    const isOnlinePayment = Boolean(order.txnid) ||
      /payu|online|upi|card|net.?bank/i.test(method);
    if (!isOnlinePayment) return true; // COD and other offline orders remain valid.
    return /^(paid|success|successful|completed|captured)(\b|\s)/i.test(paymentStatus);
  }

  function canonicalUid(uid, phone) {
    const cleanP = cleanPhone(phone);
    if (cleanP.length === 10 && /^[6-9]\d{9}$/.test(cleanP)) {
      return 'phone_' + cleanP;
    }
    return String(uid || '').trim();
  }

  function hashTokenId(str) {
    let h = 0;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) - h) + s.charCodeAt(i);
      h |= 0;
    }
    return 'tok_' + Math.abs(h).toString(36) + '_' + s.length;
  }

  window.NutrolixFirebase = {
    config: firebaseConfig,
    getDb: function() {
      if (!firestoreDb) initDb();
      return firestoreDb;
    },

    // 1. ORDERS REAL-TIME SYNC
    saveOrder: async function(orderData) {
      const db = this.getDb();
      const skipApi = Boolean(orderData && orderData._skipApi);
      const cleanOrder = { ...(orderData || {}) };
      delete cleanOrder._skipApi;

      if (!cleanOrder.orderId) {
        cleanOrder.orderId = cleanOrder.id || ('ORD-' + Math.floor(100000 + Math.random() * 900000));
      }
      if (!cleanOrder.id) cleanOrder.id = cleanOrder.orderId;
      if (!cleanOrder.idempotencyKey) cleanOrder.idempotencyKey = cleanOrder.orderId;
      if (!cleanOrder.createdAt) cleanOrder.createdAt = new Date().toISOString();
      if (!cleanOrder.timestamp) cleanOrder.timestamp = Date.now();
      if (!cleanOrder.orderTimeMillis) cleanOrder.orderTimeMillis = cleanOrder.timestamp;

      const phoneDigits = cleanPhone(
        cleanOrder.verifiedPhone || cleanOrder.customerPhone || (cleanOrder.customer && (cleanOrder.customer.verifiedPhone || cleanOrder.customer.phone)) || ''
      );
      if (phoneDigits.length === 10) {
        cleanOrder.verifiedPhone = phoneDigits;
        cleanOrder.customerPhone = phoneDigits;
      }

      const authUid = (typeof firebase !== 'undefined' && firebase.auth && firebase.auth().currentUser)
        ? firebase.auth().currentUser.uid
        : '';
      cleanOrder.uid = canonicalUid(cleanOrder.uid || authUid, phoneDigits);

      let apiOrder = null;
      if (!skipApi) {
        const host = window.NUTROLIX_API_HOST || '';
        const authHeaders = (typeof window.getNutrolixCustomerAuthHeaders === 'function')
          ? await window.getNutrolixCustomerAuthHeaders().catch(() => ({}))
          : {};
        const custToken = (typeof window.getNutrolixCustomerToken === 'function') ? window.getNutrolixCustomerToken() : '';
        const apiBody = custToken ? { ...cleanOrder, customerSessionToken: custToken } : cleanOrder;
        const resp = await fetch(host + '/api/nutrition-orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(apiBody)
        });
        const respJson = await resp.json().catch(() => ({}));
        if (!resp.ok || respJson.success !== true) {
          const apiErr = new Error(respJson.error || 'Unable to confirm order on server. Please retry.');
          apiErr.code = respJson.code || '';
          throw apiErr;
        }
        apiOrder = respJson.order || cleanOrder;
      }

      const authoritativeOrder = apiOrder || cleanOrder;

      if (db && authoritativeOrder.uid) {
        // The API has already confirmed the authoritative order write.
        // This client-side mirror is best-effort only and must never block
        // the checkout success screen if the browser Firestore SDK stalls.
        db.collection('orders').doc(authoritativeOrder.orderId)
          .set(authoritativeOrder, { merge: true })
          .catch((e) => console.warn('Firestore direct order mirror notice:', e.message));
      }

      // Sync customer summary profile under canonical UID
      if (authoritativeOrder.uid) {
        const summaryUpdate = {
          uid: authoritativeOrder.uid,
          id: authoritativeOrder.uid,
          phone: phoneDigits || '',
          whatsappNumber: authoritativeOrder.whatsappNumber || (authoritativeOrder.customer && authoritativeOrder.customer.whatsappNumber) || phoneDigits || '',
          email: (authoritativeOrder.customer && authoritativeOrder.customer.email) || authoritativeOrder.customerEmail || '',
          lastAddress: authoritativeOrder.deliveryAddress
            ? [authoritativeOrder.deliveryAddress.address1, authoritativeOrder.deliveryAddress.city, authoritativeOrder.deliveryAddress.pincode].filter(Boolean).join(', ')
            : '',
          lastOrderId: authoritativeOrder.orderId,
          lastOrderAmount: Number(authoritativeOrder.grandTotal || authoritativeOrder.total || 0),
          updatedAt: authoritativeOrder.createdAt
        };
        const candidateName = String((authoritativeOrder.customer && authoritativeOrder.customer.name) || authoritativeOrder.customerName || '').trim();
        if (candidateName && !['nutrolix customer', 'customer', 'guest'].includes(candidateName.toLowerCase())) {
          summaryUpdate.name = candidateName;
        }
        this.saveUserProfile(authoritativeOrder.uid, summaryUpdate).catch(() => {});
      }

      try {
        const local = JSON.parse(localStorage.getItem('nutrolix_customer_orders') || '[]')
          .filter(o => (o.id || o.orderId) !== authoritativeOrder.orderId);
        local.unshift(authoritativeOrder);
        localStorage.setItem('nutrolix_customer_orders', JSON.stringify(local.slice(0, 60)));
      } catch (_) {}

      return authoritativeOrder;
    },

    // Admin global listener
    subscribeOrders: function(onData, onError) {
      const db = this.getDb();
      if (!db) return null;
      try {
        return db.collection('orders').limit(200).onSnapshot(
          snapshot => {
            const orders = [];
            snapshot.forEach(doc => {
              const data = doc.data() || {};
              const oid = data.orderId || data.id || doc.id;
              const normalizedOrder = { ...data, id: oid, orderId: oid };
              if (isPaidCustomerOrder(normalizedOrder)) orders.push(normalizedOrder);
            });
            orders.sort((a, b) => {
              const ta = Number(a.timestamp || a.orderTimeMillis || Date.parse(a.createdAt || a.orderTime || 0) || 0);
              const tb = Number(b.timestamp || b.orderTimeMillis || Date.parse(b.createdAt || b.orderTime || 0) || 0);
              return tb - ta;
            });
            onData(orders.slice(0, 200));
          },
          err => { if (onError) onError(err); }
        );
      } catch (e) {
        return null;
      }
    },

    // Customer-scoped UID order listener (strictly compliant with zero-trust rules)
    subscribeUserOrders: function(uid, onData, onError) {
      const db = this.getDb();
      if (!db || !uid) return null;
      try {
        return db.collection('orders').where('uid', '==', uid).limit(50).onSnapshot(
          snapshot => {
            const orders = [];
            snapshot.forEach(doc => {
              const data = doc.data() || {};
              const oid = data.orderId || data.id || doc.id;
              orders.push({ ...data, id: oid, orderId: oid });
            });
            orders.sort((a, b) => {
              const ta = Number(a.timestamp || a.orderTimeMillis || Date.parse(a.createdAt || a.orderTime || 0) || 0);
              const tb = Number(b.timestamp || b.orderTimeMillis || Date.parse(b.createdAt || b.orderTime || 0) || 0);
              return tb - ta;
            });
            onData(orders);
          },
          err => { if (onError) onError(err); }
        );
      } catch (e) {
        return null;
      }
    },

    // 2. CUSTOMER PROFILES & ADDRESS BOOK
    saveUserProfile: async function(uid, userData) {
      const db = this.getDb();
      const targetUid = String(uid || (userData && userData.uid) || '').trim();
      if (!db || !targetUid) return null;
      const payload = {
        ...(userData || {}),
        uid: targetUid,
        id: targetUid,
        updatedAt: new Date().toISOString(),
        updatedAtMillis: Date.now()
      };
      try {
        await db.collection('users').doc(targetUid).set(payload, { merge: true });
      } catch (e) {
        console.warn('Firestore saveUserProfile notice:', e.message);
      }
      return payload;
    },

    fetchUserProfile: async function(uid) {
      const db = this.getDb();
      if (!db || !uid) return null;
      try {
        const doc = await db.collection('users').doc(uid).get();
        return doc.exists ? { uid: doc.id, id: doc.id, ...doc.data() } : null;
      } catch (e) {
        return null;
      }
    },

    saveUser: async function(userData) {
      const db = this.getDb();
      if (!db || !userData) return null;
      const key = String(userData.uid || userData.id || userData.phone || userData.email || '').trim();
      if (!key) return null;
      const payload = {
        ...userData,
        id: key,
        updatedAt: userData.updatedAt || new Date().toISOString(),
        updatedAtMillis: Date.now()
      };
      try {
        await db.collection('users').doc(key).set(payload, { merge: true });
      } catch (e) {
        console.warn('Firestore saveUser notice:', e.message);
      }
      return payload;
    },

    subscribeUsers: function(onData, onError) {
      const db = this.getDb();
      if (!db) return null;
      try {
        return db.collection('users').limit(200).onSnapshot(
          snapshot => {
            const users = [];
            snapshot.forEach(doc => users.push({ id: doc.id, ...doc.data() }));
            users.sort((a, b) => {
              const ta = Number(a.updatedAtMillis || Date.parse(a.updatedAt || a.lastLoginAt || 0) || 0);
              const tb = Number(b.updatedAtMillis || Date.parse(b.updatedAt || b.lastLoginAt || 0) || 0);
              return tb - ta;
            });
            onData(users);
          },
          err => { if (onError) onError(err); }
        );
      } catch (e) {
        return null;
      }
    },

    _withTimeout: function(promise, ms, fallbackVal = null) {
      return Promise.race([
        Promise.resolve(promise),
        new Promise((resolve) => setTimeout(() => resolve(fallbackVal), ms))
      ]);
    },

    _fetchWithTimeout: async function(url, options = {}, timeoutMs = 7000) {
      if (typeof AbortController === 'function') {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          return await fetch(url, { ...options, signal: ctrl.signal });
        } finally {
          clearTimeout(timer);
        }
      }
      return await this._withTimeout(fetch(url, options), timeoutMs, null);
    },

    _addressHeaders: async function() {
      const headers = { 'Content-Type': 'application/json' };
      try {
        const fbUser = (typeof firebase !== 'undefined' && firebase.auth) ? firebase.auth().currentUser : null;
        if (fbUser && typeof fbUser.getIdToken === 'function') {
          const tok = await this._withTimeout(fbUser.getIdToken().catch(() => ''), 2000, '');
          if (tok) headers.Authorization = 'Bearer ' + tok;
        }
      } catch (_) {}
      return headers;
    },

    saveUserAddress: async function(uid, addressObj) {
      const db = this.getDb();
      if (!addressObj) return null;
      const cleanAddr = {
        ...addressObj,
        id: addressObj.id || ('addr_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6)),
        uid: uid || '',
        updatedAt: new Date().toISOString(),
        updatedAtMillis: Date.now()
      };
      const clientPromise = (db && uid)
        ? this._withTimeout(
            db.collection('users').doc(uid).collection('addresses').doc(cleanAddr.id).set(cleanAddr, { merge: true }).catch((e) => {
              console.warn('Firestore saveUserAddress notice:', e.message);
            }),
            2200,
            null
          )
        : Promise.resolve(null);

      let serverAddr = null;
      if (uid && typeof fetch === 'function') {
        try {
          const host = (typeof window !== 'undefined' && window.NUTROLIX_API_HOST) ? window.NUTROLIX_API_HOST : '';
          const phone = String(uid).startsWith('phone_') ? String(uid).slice(6) : (cleanAddr.phone || '');
          const headers = await this._addressHeaders();
          const [res] = await Promise.all([
            this._fetchWithTimeout(host + '/api/users/addresses/save', {
              method: 'POST',
              headers,
              body: JSON.stringify({ uid, phone, address: cleanAddr })
            }, 7000),
            clientPromise
          ]);
          if (res && res.ok) {
            const data = await res.json().catch(() => null);
            if (data && data.address) serverAddr = data.address;
          }
        } catch (e) {
          console.warn('Server saveUserAddress notice:', e.message);
        }
      } else {
        await clientPromise;
      }
      return serverAddr || cleanAddr;
    },

    fetchUserAddresses: async function(uid) {
      if (!uid) return [];
      // Prefer authoritative dual-DB backend endpoint when online
      if (typeof fetch === 'function') {
        try {
          const host = (typeof window !== 'undefined' && window.NUTROLIX_API_HOST) ? window.NUTROLIX_API_HOST : '';
          const phone = String(uid).startsWith('phone_') ? String(uid).slice(6) : '';
          const headers = await this._addressHeaders();
          const res = await this._fetchWithTimeout(host + '/api/users/addresses/list', {
            method: 'POST',
            headers,
            body: JSON.stringify({ uid, phone })
          }, 6000);
          if (res && res.ok) {
            const data = await res.json().catch(() => null);
            if (data && data.success && Array.isArray(data.addresses)) {
              return data.addresses;
            }
          }
        } catch (_) {}
      }
      const db = this.getDb();
      if (!db) return [];
      try {
        const snap = await this._withTimeout(db.collection('users').doc(uid).collection('addresses').get(), 3500, null);
        if (!snap) return [];
        const list = [];
        snap.forEach(doc => list.push({ id: doc.id, ...doc.data() }));
        list.sort((a, b) => Number(b.updatedAtMillis || 0) - Number(a.updatedAtMillis || 0));
        return list;
      } catch (e) {
        return [];
      }
    },

    setDefaultUserAddress: async function(uid, addrId) {
      if (!uid || !addrId) return null;
      const db = this.getDb();
      const clientPromise = db
        ? this._withTimeout(
            (async () => {
              const snap = await db.collection('users').doc(uid).collection('addresses').get();
              const batch = db.batch ? db.batch() : null;
              if (batch) {
                snap.forEach((doc) => {
                  batch.set(doc.ref, { isDefault: doc.id === addrId }, { merge: true });
                });
                await batch.commit();
              } else {
                await db.collection('users').doc(uid).collection('addresses').doc(addrId).set({ isDefault: true }, { merge: true });
              }
            })().catch(() => {}),
            2200,
            null
          )
        : Promise.resolve(null);

      if (typeof fetch === 'function') {
        try {
          const host = (typeof window !== 'undefined' && window.NUTROLIX_API_HOST) ? window.NUTROLIX_API_HOST : '';
          const phone = String(uid).startsWith('phone_') ? String(uid).slice(6) : '';
          const headers = await this._addressHeaders();
          const [res] = await Promise.all([
            this._fetchWithTimeout(host + '/api/users/addresses/default', {
              method: 'POST',
              headers,
              body: JSON.stringify({ uid, phone, addressId: addrId })
            }, 6500),
            clientPromise
          ]);
          if (res && res.ok) {
            const data = await res.json().catch(() => null);
            if (data && Array.isArray(data.addresses)) return data.addresses;
          }
        } catch (_) {}
      } else {
        await clientPromise;
      }
      return null;
    },

    deleteUserAddress: async function(uid, addrId, addressKey = '') {
      if (!uid || !addrId) return false;
      const db = this.getDb();
      let clientOk = false;
      const clientDeletePromise = db
        ? this._withTimeout(
            db.collection('users').doc(uid).collection('addresses').doc(addrId).delete()
              .then(() => { clientOk = true; return true; })
              .catch((e) => {
                console.warn('Firestore deleteUserAddress notice:', e.message);
                return false;
              }),
            2000,
            false
          )
        : Promise.resolve(false);

      if (typeof fetch === 'function') {
        try {
          const host = (typeof window !== 'undefined' && window.NUTROLIX_API_HOST) ? window.NUTROLIX_API_HOST : '';
          const phone = String(uid).startsWith('phone_') ? String(uid).slice(6) : '';
          const headers = await this._addressHeaders();
          const [res] = await Promise.all([
            this._fetchWithTimeout(host + '/api/users/addresses/delete', {
              method: 'POST',
              headers,
              body: JSON.stringify({ uid, phone, addressId: addrId, addressKey })
            }, 7000),
            clientDeletePromise
          ]);
          if (res && res.ok) {
            const data = await res.json().catch(() => null);
            if (data && data.success) return data;
          }
        } catch (e) {
          console.warn('Server deleteUserAddress notice:', e.message);
        }
      } else {
        await clientDeletePromise;
      }
      return clientOk;
    },

    mergeAccountDataToUid: async function(oldUid, newUid, extraProfile = {}) {
      const db = this.getDb();
      if (!db || !newUid) return;
      try {
        if (oldUid && oldUid !== newUid) {
          const oldProfileDoc = await db.collection('users').doc(oldUid).get().catch(() => null);
          const oldData = (oldProfileDoc && oldProfileDoc.exists) ? oldProfileDoc.data() : {};
          const merged = {
            ...oldData,
            ...extraProfile,
            uid: newUid,
            id: newUid,
            linkedFromUid: oldUid,
            updatedAt: new Date().toISOString(),
            updatedAtMillis: Date.now()
          };
          await db.collection('users').doc(newUid).set(merged, { merge: true });
        } else {
          await this.saveUserProfile(newUid, extraProfile);
        }
      } catch (e) {
        console.warn('mergeAccountDataToUid notice:', e.message);
      }
    },

    // 3. FCM TOKENS & USER NOTIFICATION HISTORY
    saveFcmToken: async function(uid, tokenObj) {
      const db = this.getDb();
      if (!db || !uid || !tokenObj) return false;
      const subObj = tokenObj.subscription && tokenObj.subscription.endpoint ? tokenObj.subscription : null;
      const rawTok = tokenObj.fcmToken || tokenObj.token || (subObj && subObj.endpoint) || tokenObj.endpoint;
      if (!rawTok) return false;
      const docId = hashTokenId(rawTok);
      try {
        await db.collection('users').doc(uid).collection('fcmTokens').doc(docId).set({
          uid,
          token: rawTok,
          fcmToken: tokenObj.fcmToken || (subObj ? '' : rawTok),
          endpoint: (subObj && subObj.endpoint) || tokenObj.endpoint || rawTok,
          subscriptionJson: subObj ? JSON.stringify(subObj) : (tokenObj.subscriptionJson || ''),
          platform: tokenObj.platform || 'web',
          ...(tokenObj.deviceId ? { deviceId: tokenObj.deviceId } : {}),
          customerPhone: cleanPhone(tokenObj.customerPhone || tokenObj.phone || ''),
          customerEmail: String(tokenObj.customerEmail || tokenObj.email || '').toLowerCase().trim(),
          updatedAt: new Date().toISOString(),
          updatedAtMillis: Date.now()
        }, { merge: true });
        return true;
      } catch (e) {
        return false;
      }
    },

    subscribeUserNotifications: function(uid, onData, onError) {
      const db = this.getDb();
      if (!db || !uid) return null;
      try {
        return db.collection('users').doc(uid).collection('notifications').limit(50).onSnapshot(
          snap => {
            const list = [];
            snap.forEach(doc => list.push({ id: doc.id, ...doc.data() }));
            list.sort((a, b) => {
              const ta = Date.parse(a.timestamp || 0) || 0;
              const tb = Date.parse(b.timestamp || 0) || 0;
              return tb - ta;
            });
            onData(list.slice(0, 50));
          },
          err => { if (onError) onError(err); }
        );
      } catch (e) {
        return null;
      }
    },

    markNotificationRead: async function(uid, notifId) {
      const db = this.getDb();
      if (!db || !uid || !notifId) return;
      try {
        await db.collection('users').doc(uid).collection('notifications').doc(notifId).set({ read: true }, { merge: true });
      } catch (_) {}
    },

    updateOrderStatus: async function(orderId, statusData) {
      const db = this.getDb();
      let apiResult = null;
      try {
        const host = window.NUTROLIX_API_HOST || '';
        const res = await fetch(host + '/api/nutrition-orders/status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId, ...statusData })
        });
        apiResult = await res.json().catch(() => ({}));
      } catch (e) {
        console.warn('Order status endpoint notice:', e.message);
      }
      if (db) {
        try {
          await db.collection('orders').doc(orderId).set({
            ...statusData,
            statusUpdatedAt: statusData.statusUpdatedAt || new Date().toISOString()
          }, { merge: true });
        } catch (e) {
          console.warn('Firestore update order status fallback:', e.message);
        }
      }
      return apiResult || { success: true };
    },

    // 4. PRODUCTS REAL-TIME SYNC
    saveProduct: async function(productData) {
      const db = this.getDb();
      if (!productData.id) productData.id = 'prod_' + Date.now().toString(36);
      productData.updatedAt = new Date().toISOString();

      if (db) {
        try { await db.collection('products').doc(productData.id).set(productData, { merge: true }); } catch (_) {}
      }
      try {
        const host = window.NUTROLIX_API_HOST || '';
        await fetch(host + '/api/nutrition-products', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(productData)
        });
      } catch (_) {}
      return productData;
    },

    deleteProduct: async function(productId) {
      const db = this.getDb();
      if (db) {
        try { await db.collection('products').doc(productId).delete(); } catch (_) {}
      }
      try {
        const host = window.NUTROLIX_API_HOST || '';
        await fetch(host + '/api/nutrition-products/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: productId })
        });
      } catch (_) {}
    },

    subscribeProducts: function(onData) {
      const db = this.getDb();
      if (!db) return null;
      try {
        return db.collection('products').onSnapshot(
          snapshot => {
            if (!snapshot.empty) {
              const prods = [];
              snapshot.forEach(doc => prods.push({ id: doc.id, ...doc.data() }));
              if (prods.length > 0) {
                window.nutroProducts = prods;
                onData(prods);
              }
            }
          },
          err => console.warn('Products sync notice:', err.message)
        );
      } catch (e) {
        return null;
      }
    },

    // 5. STORE SETTINGS & PAYU CONFIG
    saveStoreSettings: async function(settings) {
      const db = this.getDb();
      if (db) {
        try { await db.collection('settings').doc('store').set(settings, { merge: true }); } catch (_) {}
      }
      try {
        localStorage.setItem('nutrolix_store_settings', JSON.stringify(settings));
        const host = window.NUTROLIX_API_HOST || '';
        await fetch(host + '/api/store-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settings)
        });
      } catch (_) {}
    },

    subscribeStoreSettings: function(onData) {
      const db = this.getDb();
      if (!db) return null;
      try {
        return db.collection('settings').doc('store').onSnapshot(
          doc => {
            if (doc.exists) {
              const data = doc.data();
              try { localStorage.setItem('nutrolix_store_settings', JSON.stringify(data)); } catch (_) {}
              onData(data);
            }
          },
          err => console.warn('Store settings sync notice:', err.message)
        );
      } catch (e) {
        return null;
      }
    },

    // 6. BLOGS REAL-TIME SYNC
    saveBlog: async function(blogData) {
      const db = this.getDb();
      if (!blogData.id) blogData.id = 'blog_' + Date.now().toString(36);
      if (db) {
        try { await db.collection('blogs').doc(blogData.id).set(blogData, { merge: true }); } catch (_) {}
      }
      try {
        const host = window.NUTROLIX_API_HOST || '';
        await fetch(host + '/api/blogs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(blogData)
        });
      } catch (_) {}
      return blogData;
    },

    deleteBlog: async function(blogId) {
      const db = this.getDb();
      if (db) {
        try { await db.collection('blogs').doc(blogId).delete(); } catch (_) {}
      }
      try {
        const host = window.NUTROLIX_API_HOST || '';
        await fetch(host + '/api/blogs/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: blogId })
        });
      } catch (_) {}
    },

    subscribeBlogs: function(onData) {
      const db = this.getDb();
      if (!db) return null;
      try {
        return db.collection('blogs').onSnapshot(
          snapshot => {
            if (!snapshot.empty) {
              const blogs = [];
              snapshot.forEach(doc => blogs.push({ id: doc.id, ...doc.data() }));
              window.nutroBlogs = blogs;
              onData(blogs);
            }
          },
          err => console.warn('Blogs sync notice:', err.message)
        );
      } catch (e) {
        return null;
      }
    }
  };
})();
