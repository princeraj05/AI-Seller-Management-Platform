/**
 * Test Suite: Phase 03.5.2a — Store ID BSON Compatibility and Upsert Isolation
 *
 * Verifies:
 * 1. buildStoreQueryFilter handles store-less tenants ($or: null, missing, empty string)
 * 2. buildStoreQueryFilter handles 24-hex ObjectId strings ($in: [string, ObjectId])
 * 3. buildStoreQueryFilter handles non-ObjectId arbitrary strings without converting to ObjectId
 * 4. matchStoreIdInMemory symmetric matching across string, ObjectId, and store-less values
 * 5. MarketplaceListingSubmission compound unique index includes storeId
 * 6. MongoDB Atlas / In-Memory Upsert Isolation:
 *    - Store-bound submission is NOT overwritten by store-less upsert for same seller/SKU
 *    - Store-less submission is NOT overwritten by store-bound upsert for same seller/SKU
 *    - Store-bound update with same store updates the existing record
 *    - Query with string storeId matches BSON ObjectId submission record
 *    - Query with store-less context never returns store-bound submissions
 * 7. Controller Endpoints (Submissions list, Submission by ID, Status Summary):
 *    - Enforce store isolation on DB queries and in-memory fallbacks
 */

import assert from 'assert';
import mongoose from 'mongoose';
import {
  buildStoreQueryFilter,
  matchStoreIdInMemory,
  createOrUpdateAmazonListingSubmission,
  getAmazonListingSubmissions,
  getAmazonListingSubmissionById,
  getMarketplaceListingStatusSummary,
  validateAmazonListing,
} from '../src/modules/channels/channel.controller.js';
import {
  MarketplaceListingSubmission,
  inMemorySubmissionsMap,
} from '../src/modules/channels/marketplaceListingSubmission.model.js';
import { Product } from '../src/modules/products/product.model.js';
import { inMemoryProductsMap } from '../src/modules/products/product.service.js';
import { config } from '../src/config/env.js';

let passed = 0;
let failed = 0;

async function runTest(testName, fn) {
  try {
    await fn();
    console.log(`  ✅ [PASS] ${testName}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ [FAIL] ${testName}`);
    console.error(`     Error: ${err.message}`);
    failed++;
  }
}

// Helper mock response
function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
}

async function runSuite() {
  console.log('========================================================================');
  console.log('PHASE 03.5.2a: STORE ID BSON COMPATIBILITY & UPSERT ISOLATION TEST SUITE');
  console.log('========================================================================\n');

  // Connect to MongoDB if configured
  const mongoUri = config.mongoUri || process.env.MONGODB_URI;
  let mongoConnected = false;
  if (mongoUri && mongoose.connection.readyState === 0) {
    try {
      await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 5000 });
      mongoConnected = true;
      console.log('  [INFO] Connected to MongoDB for live database assertions.\n');
    } catch (e) {
      console.log('  [INFO] MongoDB offline; running with in-memory assertions.\n');
    }
  } else if (mongoose.connection.readyState === 1) {
    mongoConnected = true;
    console.log('  [INFO] Using active MongoDB connection for live assertions.\n');
  }

  // ---------------------------------------------------------------------------
  // 1. UNIT TESTS: buildStoreQueryFilter
  // ---------------------------------------------------------------------------
  console.log('--- SECTION 1: buildStoreQueryFilter Unit Verification ---');

  await runTest('1.1 Store-less tenant (null) returns explicit null/missing/empty filter', () => {
    const filter = buildStoreQueryFilter(null);
    assert.deepStrictEqual(filter, {
      $or: [{ storeId: null }, { storeId: { $exists: false } }, { storeId: '' }],
    });
  });

  await runTest('1.2 Store-less tenant (undefined or empty string) returns explicit null/missing/empty filter', () => {
    const filterUndef = buildStoreQueryFilter(undefined);
    assert.deepStrictEqual(filterUndef, {
      $or: [{ storeId: null }, { storeId: { $exists: false } }, { storeId: '' }],
    });

    const filterEmpty = buildStoreQueryFilter('');
    assert.deepStrictEqual(filterEmpty, {
      $or: [{ storeId: null }, { storeId: { $exists: false } }, { storeId: '' }],
    });

    const filterSpaces = buildStoreQueryFilter('   ');
    assert.deepStrictEqual(filterSpaces, {
      $or: [{ storeId: null }, { storeId: { $exists: false } }, { storeId: '' }],
    });
  });

  await runTest('1.3 Valid 24-hex ObjectId string matches both String and BSON ObjectId via $in', () => {
    const hexId = '65b8f1a23c4d5e6f7a8b9c0d';
    const filter = buildStoreQueryFilter(hexId);

    assert.ok(filter.storeId, 'Filter must target storeId');
    assert.ok(Array.isArray(filter.storeId.$in), 'Filter must use $in');
    assert.strictEqual(filter.storeId.$in.length, 2);
    assert.strictEqual(filter.storeId.$in[0], hexId);
    assert.ok(filter.storeId.$in[1] instanceof mongoose.Types.ObjectId);
    assert.strictEqual(filter.storeId.$in[1].toString(), hexId);
  });

  await runTest('1.4 BSON ObjectId object input matches both String and BSON ObjectId', () => {
    const oid = new mongoose.Types.ObjectId();
    const filter = buildStoreQueryFilter(oid);

    assert.ok(filter.storeId);
    assert.ok(Array.isArray(filter.storeId.$in));
    assert.strictEqual(filter.storeId.$in[0], oid.toString());
    assert.strictEqual(filter.storeId.$in[1].toString(), oid.toString());
  });

  await runTest('1.5 Arbitrary non-ObjectId string is NOT converted to ObjectId', () => {
    const customStoreId = 'store-mumbai-flagship-01';
    const filter = buildStoreQueryFilter(customStoreId);

    assert.deepStrictEqual(filter, { storeId: customStoreId });

    // 12-byte string that might trick naive ObjectId.isValid
    const twelveByteStr = '123456789012';
    const filter12 = buildStoreQueryFilter(twelveByteStr);
    assert.deepStrictEqual(filter12, { storeId: twelveByteStr });
  });

  // ---------------------------------------------------------------------------
  // 2. UNIT TESTS: matchStoreIdInMemory
  // ---------------------------------------------------------------------------
  console.log('\n--- SECTION 2: matchStoreIdInMemory Unit Verification ---');

  await runTest('2.1 String vs String store matching', () => {
    assert.strictEqual(matchStoreIdInMemory('store-1', 'store-1'), true);
    assert.strictEqual(matchStoreIdInMemory('store-1', 'store-2'), false);
  });

  await runTest('2.2 String vs BSON ObjectId symmetric matching', () => {
    const hexId = '65b8f1a23c4d5e6f7a8b9c0d';
    const oid = new mongoose.Types.ObjectId(hexId);

    // Candidate is ObjectId, Target is String
    assert.strictEqual(matchStoreIdInMemory(oid, hexId), true);
    // Candidate is String, Target is ObjectId
    assert.strictEqual(matchStoreIdInMemory(hexId, oid), true);
    // Candidate is ObjectId, Target is ObjectId
    assert.strictEqual(matchStoreIdInMemory(oid, oid), true);
  });

  await runTest('2.3 Store-less symmetric matching (null, undefined, empty string)', () => {
    assert.strictEqual(matchStoreIdInMemory(null, null), true);
    assert.strictEqual(matchStoreIdInMemory(undefined, null), true);
    assert.strictEqual(matchStoreIdInMemory('', null), true);
    assert.strictEqual(matchStoreIdInMemory(null, undefined), true);
    assert.strictEqual(matchStoreIdInMemory(null, ''), true);
  });

  await runTest('2.4 Cross-store and store-less isolation rejection', () => {
    // Store-bound candidate vs store-less target
    assert.strictEqual(matchStoreIdInMemory('store-1', null), false);
    assert.strictEqual(matchStoreIdInMemory('store-1', undefined), false);
    assert.strictEqual(matchStoreIdInMemory('store-1', ''), false);

    // Store-less candidate vs store-bound target
    assert.strictEqual(matchStoreIdInMemory(null, 'store-1'), false);
    assert.strictEqual(matchStoreIdInMemory(undefined, 'store-1'), false);
    assert.strictEqual(matchStoreIdInMemory('', 'store-1'), false);

    // ObjectId candidate vs store-less target
    const oid = new mongoose.Types.ObjectId();
    assert.strictEqual(matchStoreIdInMemory(oid, null), false);
  });

  // ---------------------------------------------------------------------------
  // 3. SCHEMA & INDEX DEFINITION
  // ---------------------------------------------------------------------------
  console.log('\n--- SECTION 3: Schema Index Verification ---');

  await runTest('3.1 MarketplaceListingSubmission compound unique index includes storeId', () => {
    const indexes = MarketplaceListingSubmission.schema.indexes();
    const has5FieldCompoundIndex = indexes.some(([fields, options]) => {
      return (
        fields.sellerId === 1 &&
        fields.storeId === 1 &&
        fields.marketplaceId === 1 &&
        fields.sellerSku === 1 &&
        fields.environment === 1 &&
        options?.unique === true
      );
    });

    assert.strictEqual(
      has5FieldCompoundIndex,
      true,
      'Schema must define compound unique index on { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }'
    );
  });

  // ---------------------------------------------------------------------------
  // 4. IN-MEMORY UPSERT & RETRIEVAL ISOLATION
  // ---------------------------------------------------------------------------
  console.log('\n--- SECTION 4: In-Memory Upsert Isolation Verification ---');

  await runTest('4.1 In-memory store-bound submission is NOT overwritten by store-less upsert for same SKU', async () => {
    const sellerId = 'seller-mem-iso-01';
    const sku = 'SKU-MEM-ISO-01';
    const storeId = 'store-alpha';

    // Seed master product in memory
    const productId = 'prod-mem-iso-01';
    inMemoryProductsMap.set(productId, {
      _id: productId,
      id: productId,
      sellerId,
      sku,
      title: 'Store Alpha Handloom Scarf',
      status: 'Active',
      aiApproved: true,
      productType: 'SCARF',
      storeId,
    });

    // 1. Create store-bound submission in memory
    const req1 = {
      tenant: { sellerId, storeId },
      body: {
        productId,
        productType: 'SCARF',
        sellerSku: sku,
        marketplaceId: 'A21TJRUUN4KGV',
      },
    };
    const res1 = createMockRes();

    // Force db error to exercise in-memory fallback
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    MarketplaceListingSubmission.findOneAndUpdate = async () => {
      throw new Error('Forced DB offline for in-memory test');
    };

    try {
      await createOrUpdateAmazonListingSubmission(req1, res1);
      assert.strictEqual(res1.statusCode, 201);
      const sub1 = res1.body.data.submission;
      assert.strictEqual(sub1.storeId, 'store-alpha');
      assert.strictEqual(sub1.sellerSku, sku);

      // 2. Now seed store-less product for store-less tenant
      const prodIdStoreLess = 'prod-mem-iso-nostore';
      inMemoryProductsMap.set(prodIdStoreLess, {
        _id: prodIdStoreLess,
        id: prodIdStoreLess,
        sellerId,
        sku,
        title: 'Global Handloom Scarf',
        status: 'Active',
        aiApproved: true,
        productType: 'SCARF',
        storeId: null,
      });

      // Store-less tenant upserts with same SKU
      const req2 = {
        tenant: { sellerId, storeId: null },
        body: {
          productId: prodIdStoreLess,
          productType: 'SCARF',
          sellerSku: sku,
          marketplaceId: 'A21TJRUUN4KGV',
        },
      };
      const res2 = createMockRes();
      await createOrUpdateAmazonListingSubmission(req2, res2);
      assert.strictEqual(res2.statusCode, 201);
      const sub2 = res2.body.data.submission;
      assert.strictEqual(sub2.storeId, null);
      assert.strictEqual(sub2.sellerSku, sku);
      assert.notStrictEqual(sub1._id, sub2._id, 'Must create separate submissions in memory');

      // 3. Verify original store-bound submission remains untouched in memory
      const storedSub1 = inMemorySubmissionsMap.get(String(sub1._id));
      assert.ok(storedSub1, 'Original store-bound submission must still exist');
      assert.strictEqual(storedSub1.storeId, 'store-alpha');
      assert.strictEqual(storedSub1.productId, productId);

      // 4. Update store-bound submission with new attributes -> should update in-place
      const req3 = {
        tenant: { sellerId, storeId },
        body: {
          productId,
          productType: 'SCARF',
          sellerSku: sku,
          mappedAttributes: { color: 'Blue' },
          marketplaceId: 'A21TJRUUN4KGV',
        },
      };
      const res3 = createMockRes();
      await createOrUpdateAmazonListingSubmission(req3, res3);
      assert.strictEqual(res3.statusCode, 201);
      const sub3 = res3.body.data.submission;
      assert.strictEqual(sub3._id, sub1._id, 'Same store upsert must update existing entry');
      assert.strictEqual(sub3.mappedAttributes.color, 'Blue');
    } finally {
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  await runTest('4.2 In-memory retrieval endpoints strictly respect store isolation', async () => {
    const sellerId = 'seller-mem-query-01';
    const storeA = 'store-A';
    const storeB = 'store-B';

    const subA = {
      _id: 'sub-mem-test-a',
      id: 'sub-mem-test-a',
      sellerId,
      storeId: storeA,
      marketplaceId: 'A21TJRUUN4KGV',
      sellerSku: 'SKU-A',
      status: 'READY',
      updatedAt: new Date(),
    };
    const subNoStore = {
      _id: 'sub-mem-test-nostore',
      id: 'sub-mem-test-nostore',
      sellerId,
      storeId: null,
      marketplaceId: 'A21TJRUUN4KGV',
      sellerSku: 'SKU-NOSTORE',
      status: 'READY',
      updatedAt: new Date(),
    };
    inMemorySubmissionsMap.set(subA._id, subA);
    inMemorySubmissionsMap.set(subNoStore._id, subNoStore);

    // Store B tenant queries submissions list -> neither subA nor subNoStore should appear
    const reqListB = { tenant: { sellerId, storeId: storeB }, query: {} };
    const resListB = createMockRes();

    const origFind = MarketplaceListingSubmission.find;
    MarketplaceListingSubmission.find = () => { throw new Error('Forced offline'); };
    try {
      await getAmazonListingSubmissions(reqListB, resListB);
      assert.strictEqual(resListB.body.data.submissions.length, 0);

      // Store A tenant queries submissions list -> only subA appears
      const reqListA = { tenant: { sellerId, storeId: storeA }, query: {} };
      const resListA = createMockRes();
      await getAmazonListingSubmissions(reqListA, resListA);
      assert.strictEqual(resListA.body.data.submissions.length, 1);
      assert.strictEqual(resListA.body.data.submissions[0]._id, 'sub-mem-test-a');

      // Store-less tenant queries submissions list -> only subNoStore appears
      const reqListNoStore = { tenant: { sellerId, storeId: null }, query: {} };
      const resListNoStore = createMockRes();
      await getAmazonListingSubmissions(reqListNoStore, resListNoStore);
      assert.strictEqual(resListNoStore.body.data.submissions.length, 1);
      assert.strictEqual(resListNoStore.body.data.submissions[0]._id, 'sub-mem-test-nostore');

      // Store-less tenant queries subA by ID -> 404
      const reqGetById = { tenant: { sellerId, storeId: null }, params: { id: 'sub-mem-test-a' } };
      const resGetById = createMockRes();
      await getAmazonListingSubmissionById(reqGetById, resGetById);
      assert.strictEqual(resGetById.statusCode, 404);

      // Store A tenant queries subA by ID -> 200
      const reqGetByIdA = { tenant: { sellerId, storeId: storeA }, params: { id: 'sub-mem-test-a' } };
      const resGetByIdA = createMockRes();
      await getAmazonListingSubmissionById(reqGetByIdA, resGetByIdA);
      assert.strictEqual(resGetByIdA.statusCode, 200);
      assert.strictEqual(resGetByIdA.body.data.submission._id, 'sub-mem-test-a');
    } finally {
      MarketplaceListingSubmission.find = origFind;
    }
  });

  // ---------------------------------------------------------------------------
  // 5. LIVE MONGODB ASSERTIONS (WHEN CONNECTED)
  // ---------------------------------------------------------------------------
  if (mongoConnected) {
    console.log('\n--- SECTION 5: Live MongoDB BSON Compatibility & Upsert Isolation ---');

    const testSellerId = 'seller-live-iso-' + Date.now();
    const testSku = 'SKU-LIVE-ISO-01';
    const storeObjectId = new mongoose.Types.ObjectId();
    const storeObjectIdStr = storeObjectId.toString();

    // Cleanup helper
    const cleanupLive = async () => {
      await MarketplaceListingSubmission.deleteMany({ sellerId: testSellerId });
      await Product.deleteMany({ sellerId: testSellerId });
    };

    await runTest('5.1 Live MongoDB: Store-bound and store-less submissions for same SKU coexist cleanly', async () => {
      await cleanupLive();

      // Create store-bound Product
      const prodStoreBound = await Product.create({
        sellerId: testSellerId,
        title: 'Live Brass Diya Store-Bound',
        sku: testSku,
        status: 'Active',
        masterPrice: 999,
        stock: 10,
        images: ['https://example.com/diya.jpg'],
        productType: 'HOME',
        storeId: storeObjectId,
      });

      // Create store-less Product with unique SKU for product model uniqueness
      const prodStoreLess = await Product.create({
        sellerId: testSellerId,
        title: 'Live Brass Diya Store-Less',
        sku: testSku + '-GLOBAL',
        status: 'Active',
        masterPrice: 999,
        stock: 10,
        images: ['https://example.com/diya.jpg'],
        productType: 'HOME',
        storeId: null,
      });

      // 1. Create store-bound submission with string representation of ObjectId storeId
      const req1 = {
        tenant: { sellerId: testSellerId, storeId: storeObjectIdStr },
        body: {
          productId: prodStoreBound._id.toString(),
          productType: 'HOME',
          sellerSku: testSku,
          marketplaceId: 'A21TJRUUN4KGV',
        },
      };
      const res1 = createMockRes();
      await createOrUpdateAmazonListingSubmission(req1, res1);
      assert.strictEqual(res1.statusCode, 201);
      const sub1Id = res1.body.data.submission._id;

      // Verify in DB that store-bound record exists
      const doc1 = await MarketplaceListingSubmission.findById(sub1Id).lean();
      assert.ok(doc1);
      assert.strictEqual(doc1.sellerSku, testSku);

      // 2. Create store-less submission for the same seller and same SKU
      const req2 = {
        tenant: { sellerId: testSellerId, storeId: null },
        body: {
          productId: prodStoreLess._id.toString(),
          productType: 'HOME',
          sellerSku: testSku,
          marketplaceId: 'A21TJRUUN4KGV',
        },
      };
      const res2 = createMockRes();
      await createOrUpdateAmazonListingSubmission(req2, res2);
      assert.strictEqual(res2.statusCode, 201);
      const sub2Id = res2.body.data.submission._id;

      // Submissions must be distinct documents!
      assert.notStrictEqual(String(sub1Id), String(sub2Id), 'Store-bound and store-less submissions must be distinct');

      // Verify both exist in DB simultaneously without duplicate key error
      const allSubs = await MarketplaceListingSubmission.find({ sellerId: testSellerId, sellerSku: testSku }).lean();
      assert.strictEqual(allSubs.length, 2, 'Both submissions must coexist for same seller & SKU');

      // Verify doc1 remained store-bound and was NOT overwritten
      const doc1After = await MarketplaceListingSubmission.findById(sub1Id).lean();
      assert.strictEqual(String(doc1After.productId), String(prodStoreBound._id));
      assert.strictEqual(doc1After.storeId, storeObjectIdStr);

      // Verify doc2 is store-less
      const doc2After = await MarketplaceListingSubmission.findById(sub2Id).lean();
      assert.strictEqual(String(doc2After.productId), String(prodStoreLess._id));
      assert.strictEqual(doc2After.storeId, null);

      await cleanupLive();
    });

    await runTest('5.2 Live MongoDB: String storeId matches legacy BSON ObjectId storeId in database', async () => {
      await cleanupLive();

      const legacyStoreOid = new mongoose.Types.ObjectId();
      const legacyStoreStr = legacyStoreOid.toString();

      // Directly insert legacy record with storeId as BSON ObjectId
      const legacyDoc = await MarketplaceListingSubmission.create({
        sellerId: testSellerId,
        tenantId: testSellerId,
        storeId: legacyStoreOid, // BSON ObjectId
        channelConnectionId: 'conn-test-legacy',
        provider: 'AMAZON',
        marketplaceId: 'A21TJRUUN4KGV',
        environment: 'sandbox',
        productId: new mongoose.Types.ObjectId(),
        sellerSku: 'LEGACY-BSON-SKU-01',
        productType: 'HOME',
        status: 'READY',
      });

      // Query using buildStoreQueryFilter with String representation
      const filter = {
        sellerId: testSellerId,
        ...buildStoreQueryFilter(legacyStoreStr),
      };

      const found = await MarketplaceListingSubmission.findOne(filter).lean();
      assert.ok(found, 'String storeId must locate legacy BSON ObjectId document');
      assert.strictEqual(found._id.toString(), legacyDoc._id.toString());

      // Query with different storeId must NOT find it
      const differentStoreStr = new mongoose.Types.ObjectId().toString();
      const notFound = await MarketplaceListingSubmission.findOne({
        sellerId: testSellerId,
        ...buildStoreQueryFilter(differentStoreStr),
      }).lean();
      assert.strictEqual(notFound, null, 'Different storeId must NOT find legacy record');

      // Store-less query must NOT find it
      const notFoundStoreLess = await MarketplaceListingSubmission.findOne({
        sellerId: testSellerId,
        ...buildStoreQueryFilter(null),
      }).lean();
      assert.strictEqual(notFoundStoreLess, null, 'Store-less query must NOT find store-bound legacy record');

      await cleanupLive();
    });

    await runTest('5.3 Live MongoDB: getMarketplaceListingStatusSummary correctly handles BSON ObjectId and store-less products', async () => {
      await cleanupLive();

      const storeOid = new mongoose.Types.ObjectId();
      const storeStr = storeOid.toString();

      // Product 1: Store-bound with BSON ObjectId
      const p1 = await Product.create({
        sellerId: testSellerId,
        title: 'Store Bound Product',
        sku: 'STATUS-P1',
        status: 'Active',
        productType: 'HOME',
        masterPrice: 500,
        stock: 5,
        storeId: storeOid,
      });

      // Product 2: Store-less
      const p2 = await Product.create({
        sellerId: testSellerId,
        title: 'Store Less Product',
        sku: 'STATUS-P2',
        status: 'Active',
        productType: 'HOME',
        masterPrice: 600,
        stock: 8,
        storeId: null,
      });

      // Submissions for both
      await MarketplaceListingSubmission.create({
        sellerId: testSellerId,
        tenantId: testSellerId,
        storeId: storeStr,
        channelConnectionId: 'conn-test-status',
        provider: 'AMAZON',
        marketplaceId: 'A21TJRUUN4KGV',
        environment: 'sandbox',
        productId: p1._id,
        sellerSku: 'STATUS-P1',
        productType: 'HOME',
        status: 'SANDBOX_SUBMITTED',
      });

      // Request as store-bound tenant (using string representation of ObjectId)
      const reqStoreBound = {
        tenant: { sellerId: testSellerId, storeId: storeStr },
        query: { productIds: `${p1._id},${p2._id}` },
      };
      const resStoreBound = createMockRes();
      await getMarketplaceListingStatusSummary(reqStoreBound, resStoreBound);

      assert.strictEqual(resStoreBound.statusCode, 200);
      const summary = resStoreBound.body.data.statuses;
      // p1 must be authorized and found
      assert.ok(summary[p1._id.toString()]);
      assert.strictEqual(summary[p1._id.toString()].submissions.AMAZON.status, 'SANDBOX_SUBMITTED');
      // p2 belongs to store-less, so must NOT be authorized for store-bound tenant
      assert.strictEqual(summary[p2._id.toString()], undefined, 'Store-less product must not leak to store-bound tenant');

      // Request as store-less tenant
      const reqStoreLess = {
        tenant: { sellerId: testSellerId, storeId: null },
        query: { productIds: `${p1._id},${p2._id}` },
      };
      const resStoreLess = createMockRes();
      await getMarketplaceListingStatusSummary(reqStoreLess, resStoreLess);

      assert.strictEqual(resStoreLess.statusCode, 200);
      const summaryLess = resStoreLess.body.data.statuses;
      // p2 is store-less, authorized
      assert.ok(summaryLess[p2._id.toString()]);
      // p1 belongs to store, must NOT be authorized for store-less tenant
      assert.strictEqual(summaryLess[p1._id.toString()], undefined, 'Store-bound product must not leak to store-less tenant');

      await cleanupLive();
    });
  }

  console.log('\n========================================================================');
  console.log(`STORE ISOLATION SUITE RESULTS: ${passed} PASSED | ${failed} FAILED (TOTAL: ${passed + failed})`);
  console.log('========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().then(() => {
  if (mongoose.connection.readyState !== 0) {
    return mongoose.disconnect();
  }
}).catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
