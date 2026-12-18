// Local fakes only. Run with node tests/usage-regression.cjs
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const core = require('../lib/nutrolix-core');
const {mergeLegacyCustomerAccount: merge} = require('../lib/nutrolix-customer-sync');
async function run() {
  let count = 0, complete = true, legacy = false, addressReads = 0;
  let phone = '9876543210';
  const customer = () => ({ uid: 'phone_'+phone, phone, _docId: 'phone_'+phone });
  const sync = (opts={}) => merge({ canonicalUid:customer().uid, phone, backgroundHydration:true, ...opts });
  Object.assign(core, {
    BOTH_DB_IDS:['mock'],
    firestoreGetDocument:async path=>path.endsWith('/'+customer().uid)?customer():null,
    firestoreListAllDocuments:async col=>{
      count++;
      const docs=col==='users'?[customer()]:col==='orders'&&legacy?[{id:'old',customerPhone:phone,uid:'other'}]:[];
      return {docs,complete};
    },
    firestorePatchDocument:async()=>true,
    firestorePatchBothDbs:async()=>({anySuccess:true}),
    firestoreListDocuments:async()=>{addressReads++;return []}
  });
  await sync();await sync();
  assert.equal(count,4);
  assert.equal(addressReads,2);
  await sync({allowProfileOverride:true});assert.equal(count,8);
  await sync({backgroundHydration:false});assert.equal(count,12);
  phone='9876543211';complete=false;
  await sync();await sync();assert.equal(count,20);
  complete=true;legacy=true;
  assert.equal((await sync()).migratedOrdersCount,1);
  await sync();assert.equal(count,28);
  legacy=false;await sync();
  const now=Date.now;
  try{Date.now=()=>now()+121000;await sync()}finally{Date.now=now}
  assert.equal(count,36);
  const js=fs.readFileSync(__dirname+'/../public/assets/nutrolix-notifications.js','utf8');
  let sent=0;
  const send=vm.runInNewContext(js.slice(js.indexOf('const pendingRegistrations'),js.indexOf('async function registerDeviceOnce'))+';sendSubscriptionToBackend',{
    getCustomerInfo:customer,registerDeviceOnce:async()=>++sent
  });
  await Promise.all(['A','A','B'].map(fcmToken=>send(null,{fcmToken})));
  assert.equal(sent,2);
  await send(null,{fcmToken:'A'});assert.equal(sent,3);
  console.log('PASS fresh addresses, account isolation, expiry, legacy migration, partial scans, token deduplication');
}
run().catch(e=>{console.error(e);process.exitCode=1});
