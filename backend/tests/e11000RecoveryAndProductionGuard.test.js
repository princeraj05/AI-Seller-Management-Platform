/**
 * Test Suite: Phase 03.5.2a — E11000 Race Recovery & Production Database Guard
 *
 * Verifies:
 * 1. Simulated E11000 during initial upsert triggers exactly one bounded retry
 * 2. Retry uses { new: true } without upsert: true and preserves exact filter
 * 3. Retry successfully updates and returns the existing MongoDB document (HTTP 201)
 * 4. Retry returns null -> fails safely (HTTP 503 in prod, 409 in dev; never reports false 201)
 * 5. Retry throws database error -> fails safely (HTTP 503 in prod, 500 in dev; never reports false 201)
 * 6. Production ordinary database failure returns HTTP 503 (no in-memory leak)
 * 7. Production E11000 recovery failure returns HTTP 503
 * 8. Zero production paths report successful in-memory persistence
 * 9. Non-production behavior remains compatible with existing intended memory fallback
 * 10. Both store-bound and store-less tenants behave symmetrically
 */

import assert from 'assert';
import mongoose from 'mongoose';
import {
  createOrUpdateAmazonListingSubmission,
  buildStoreQueryFilter,
} from '../src/modules/channels/channel.controller.js';
import {
  MarketplaceListingSubmission,
  inMemorySubmissionsMap,
} from '../src/modules/channels/marketplaceListingSubmission.model.js';
import { Product } from '../src/modules/products/product.model.js';
import { ChannelConnection } from '../src/modules/channels/channelConnection.model.js';
import { inMemoryProductsMap } from '../src/modules/products/product.service.js';
import { inMemoryChannelsMap } from '../src/modules/channels/channel.service.js';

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
  console.log('PHASE 03.5.2a: E11000 RACE RECOVERY & PRODUCTION GUARD TEST SUITE');
  console.log('========================================================================\n');

  const testSellerId = 'seller-e11000-test';
  const testStoreId = 'store-e11000-test';
  const testSku = 'SKU-E11000-01';
  const testProdId = 'prod-e11000-01';

  // Seed product and channel in memory for validation
  inMemoryProductsMap.set(testProdId, {
    _id: testProdId,
    id: testProdId,
    sellerId: testSellerId,
    storeId: testStoreId,
    sku: testSku,
    title: 'Handcrafted Brass Lamp',
    status: 'Active',
    aiApproved: true,
    productType: 'HOME',
    masterPrice: 1500,
    stock: 20,
    images: ['https://example.com/lamp.jpg'],
  });

  inMemoryChannelsMap.set('conn-e11000', {
    _id: 'conn-e11000',
    id: 'conn-e11000',
    sellerId: testSellerId,
    provider: 'AMAZON',
    status: 'CONNECTED',
  });

  const baseReq = {
    tenant: { sellerId: testSellerId, storeId: testStoreId },
    body: {
      productId: testProdId,
      productType: 'HOME',
      sellerSku: testSku,
      marketplaceId: 'A21TJRUUN4KGV',
      mappedAttributes: { color: 'Gold' },
    },
  };

  // ---------------------------------------------------------------------------
  // 1. BOUNDED E11000 RETRY EXECUTION & OPTIONS
  // ---------------------------------------------------------------------------
  console.log('--- SECTION 1: Bounded E11000 Retry Mechanics ---');

  await runTest('1.1 Initial E11000 error triggers exactly one retry without upsert: true', async () => {
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    const calls = [];

    MarketplaceListingSubmission.findOneAndUpdate = async (filter, update, options) => {
      calls.push({ filter, update, options });
      if (calls.length === 1) {
        const err = new Error('E11000 duplicate key error dup key: { sellerSku: "SKU-E11000-01" }');
        err.code = 11000;
        err.name = 'MongoServerError';
        throw err;
      }
      return {
        _id: 'sub-recovered-01',
        sellerId: testSellerId,
        storeId: testStoreId,
        sellerSku: testSku,
        status: 'READY',
      };
    };

    try {
      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(calls.length, 2, 'Must perform exactly 2 calls (initial + 1 bounded retry)');
      // Call 1 (initial) must have upsert: true
      assert.strictEqual(calls[0].options?.upsert, true, 'Initial call must specify upsert: true');
      // Call 2 (retry) must NOT have upsert: true and MUST have new: true
      assert.strictEqual(calls[1].options?.upsert, undefined, 'Retry call must NOT specify upsert: true');
      assert.strictEqual(calls[1].options?.new, true, 'Retry call must specify new: true');

      // Filters must be strictly identical across both calls
      assert.deepStrictEqual(calls[0].filter, calls[1].filter, 'Retry filter must be identical to initial filter');
      assert.strictEqual(res.statusCode, 201, 'Should return HTTP 201 on recovered retry');
      assert.strictEqual(res.body.data.submission._id, 'sub-recovered-01');
    } finally {
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  await runTest('1.2 Successful retry returns persisted MongoDB record and updates memory cache', async () => {
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    let retried = false;

    MarketplaceListingSubmission.findOneAndUpdate = async (filter, update, options) => {
      if (!retried) {
        retried = true;
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      return {
        _id: 'sub-db-recovered-99',
        sellerId: testSellerId,
        storeId: testStoreId,
        sellerSku: testSku,
        mappedAttributes: update.$set.mappedAttributes,
        status: 'READY',
      };
    };

    try {
      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.body.data.submission._id, 'sub-db-recovered-99');
      assert.strictEqual(res.body.data.submission.mappedAttributes.color, 'Gold');
      // Must be synced to inMemorySubmissionsMap
      const cached = inMemorySubmissionsMap.get('sub-db-recovered-99');
      assert.ok(cached, 'Recovered document must be synced to inMemorySubmissionsMap');
      assert.strictEqual(cached._id, 'sub-db-recovered-99');
    } finally {
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  await runTest('1.3 Retry returning null fails safely (does NOT falsely report 201)', async () => {
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    let callCount = 0;

    MarketplaceListingSubmission.findOneAndUpdate = async () => {
      callCount++;
      if (callCount === 1) {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      return null; // Document unexpectedly not found on retry
    };

    try {
      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(callCount, 2);
      assert.notStrictEqual(res.statusCode, 201, 'Must NOT return HTTP 201 when retry yields null');
      assert.strictEqual(res.statusCode, 409, 'Non-production should return HTTP 409 conflict on recovery failure');
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(res.body.code, 'DUPLICATE_KEY_RECOVERY_FAILED');
    } finally {
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  await runTest('1.4 Retry throwing secondary database error fails safely (does NOT falsely report 201)', async () => {
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    let callCount = 0;

    MarketplaceListingSubmission.findOneAndUpdate = async () => {
      callCount++;
      if (callCount === 1) {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      throw new Error('MongoNetworkError: connection closed during retry');
    };

    try {
      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(callCount, 2);
      assert.notStrictEqual(res.statusCode, 201, 'Must NOT return HTTP 201 when retry throws error');
      assert.strictEqual(res.statusCode, 500);
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(res.body.code, 'DATABASE_RETRY_ERROR');
    } finally {
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  // ---------------------------------------------------------------------------
  // 2. PRODUCTION DATABASE FAILURE GUARDS
  // ---------------------------------------------------------------------------
  console.log('\n--- SECTION 2: Production Database Failure Guards ---');

  const mockProductFinder = (query) => ({
    lean: async () => ({
      _id: query._id || testProdId,
      sellerId: query.sellerId || testSellerId,
      storeId: query.storeId || testStoreId,
      sku: testSku,
      title: 'Production Guard Product',
      status: 'Active',
      aiApproved: true,
      productType: 'HOME',
      images: ['https://example.com/lamp.jpg'],
    }),
  });

  const mockChannelFinder = () => ({
    lean: async () => ({
      _id: 'conn-e11000',
      sellerId: testSellerId,
      storeId: testStoreId,
      provider: 'AMAZON',
      status: 'active',
    }),
  });

  await runTest('2.1 Production mode returns HTTP 503 on ordinary database failure (connection drop/timeout)', async () => {
    const prevEnv = process.env.NODE_ENV;
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    const origProductFindOne = Product.findOne;
    const origChannelFindOne = ChannelConnection.findOne;
    try {
      process.env.NODE_ENV = 'production';
      Product.findOne = mockProductFinder;
      ChannelConnection.findOne = mockChannelFinder;

      MarketplaceListingSubmission.findOneAndUpdate = async () => {
        throw new Error('MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017');
      };

      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(res.statusCode, 503, 'Production DB failure must return HTTP 503');
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(res.body.message, 'Marketplace submission persistence is temporarily unavailable.');
      assert.strictEqual(res.body.code, 'DATABASE_UNAVAILABLE');
    } finally {
      process.env.NODE_ENV = prevEnv;
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
      Product.findOne = origProductFindOne;
      ChannelConnection.findOne = origChannelFindOne;
    }
  });

  await runTest('2.2 Production mode returns HTTP 503 when E11000 retry returns null', async () => {
    const prevEnv = process.env.NODE_ENV;
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    const origProductFindOne = Product.findOne;
    const origChannelFindOne = ChannelConnection.findOne;
    try {
      process.env.NODE_ENV = 'production';
      Product.findOne = mockProductFinder;
      ChannelConnection.findOne = mockChannelFinder;
      let callCount = 0;

      MarketplaceListingSubmission.findOneAndUpdate = async () => {
        callCount++;
        if (callCount === 1) {
          const err = new Error('E11000 duplicate key error');
          err.code = 11000;
          throw err;
        }
        return null;
      };

      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(callCount, 2);
      assert.strictEqual(res.statusCode, 503, 'Production unrecovered E11000 must return HTTP 503');
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(res.body.message, 'Marketplace submission persistence is temporarily unavailable.');
    } finally {
      process.env.NODE_ENV = prevEnv;
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
      Product.findOne = origProductFindOne;
      ChannelConnection.findOne = origChannelFindOne;
    }
  });

  await runTest('2.3 Production mode returns HTTP 503 when E11000 retry throws database error', async () => {
    const prevEnv = process.env.NODE_ENV;
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    const origProductFindOne = Product.findOne;
    const origChannelFindOne = ChannelConnection.findOne;
    try {
      process.env.NODE_ENV = 'production';
      Product.findOne = mockProductFinder;
      ChannelConnection.findOne = mockChannelFinder;
      let callCount = 0;

      MarketplaceListingSubmission.findOneAndUpdate = async () => {
        callCount++;
        if (callCount === 1) {
          const err = new Error('E11000 duplicate key error');
          err.code = 11000;
          throw err;
        }
        throw new Error('MongoTimeoutError: operation timed out');
      };

      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(callCount, 2);
      assert.strictEqual(res.statusCode, 503, 'Production retry failure must return HTTP 503');
      assert.strictEqual(res.body.success, false);
      assert.strictEqual(res.body.message, 'Marketplace submission persistence is temporarily unavailable.');
    } finally {
      process.env.NODE_ENV = prevEnv;
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
      Product.findOne = origProductFindOne;
      ChannelConnection.findOne = origChannelFindOne;
    }
  });

  await runTest('2.4 Production mode NEVER creates or updates inMemorySubmissionsMap on DB failure', async () => {
    const prevEnv = process.env.NODE_ENV;
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    const origProductFindOne = Product.findOne;
    const origChannelFindOne = ChannelConnection.findOne;
    const initialMemorySize = inMemorySubmissionsMap.size;

    try {
      process.env.NODE_ENV = 'production';
      Product.findOne = mockProductFinder;
      ChannelConnection.findOne = mockChannelFinder;

      MarketplaceListingSubmission.findOneAndUpdate = async () => {
        throw new Error('Database unreachable');
      };

      const uniqueSkuReq = {
        tenant: { sellerId: 'seller-prod-strict', storeId: 'store-prod-strict' },
        body: {
          productId: testProdId,
          productType: 'HOME',
          sellerSku: 'STRICT-PROD-SKU-99',
          marketplaceId: 'A21TJRUUN4KGV',
        },
      };

      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(uniqueSkuReq, res);

      assert.strictEqual(res.statusCode, 503);
      assert.strictEqual(
        inMemorySubmissionsMap.size,
        initialMemorySize,
        'inMemorySubmissionsMap must NOT have any new items added in production on DB failure'
      );
      assert.strictEqual(inMemorySubmissionsMap.has('STRICT-PROD-SKU-99'), false);
    } finally {
      process.env.NODE_ENV = prevEnv;
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
      Product.findOne = origProductFindOne;
      ChannelConnection.findOne = origChannelFindOne;
    }
  });

  // ---------------------------------------------------------------------------
  // 3. STORE-BOUND VS STORE-LESS SYMMETRY
  // ---------------------------------------------------------------------------
  console.log('\n--- SECTION 3: Store-Bound vs Store-Less Symmetry ---');

  await runTest('3.1 Store-less tenant E11000 recovery uses explicit null/missing/empty filter on retry', async () => {
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;
    const calls = [];

    // Seed store-less product
    inMemoryProductsMap.set('prod-storeless-e11000', {
      _id: 'prod-storeless-e11000',
      id: 'prod-storeless-e11000',
      sellerId: testSellerId,
      storeId: null,
      sku: 'SKU-STORELESS-E11000',
      status: 'Active',
      aiApproved: true,
      productType: 'HOME',
      images: ['https://example.com/item.jpg'],
    });

    const storelessReq = {
      tenant: { sellerId: testSellerId, storeId: null },
      body: {
        productId: 'prod-storeless-e11000',
        productType: 'HOME',
        sellerSku: 'SKU-STORELESS-E11000',
        marketplaceId: 'A21TJRUUN4KGV',
      },
    };

    MarketplaceListingSubmission.findOneAndUpdate = async (filter, update, options) => {
      calls.push({ filter, update, options });
      if (calls.length === 1) {
        const err = new Error('E11000 duplicate key');
        err.code = 11000;
        throw err;
      }
      return {
        _id: 'sub-storeless-recovered',
        sellerId: testSellerId,
        storeId: null,
        sellerSku: 'SKU-STORELESS-E11000',
        status: 'READY',
      };
    };

    try {
      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(storelessReq, res);

      assert.strictEqual(calls.length, 2);
      // Verify retry filter has store-less $or condition
      assert.ok(Array.isArray(calls[1].filter.$or), 'Retry filter must preserve store-less $or');
      assert.strictEqual(calls[1].filter.$or.length, 3);
      assert.strictEqual(calls[1].options?.upsert, undefined, 'Retry must not use upsert');
      assert.strictEqual(calls[1].options?.new, true);
      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.body.data.submission.storeId, null);
    } finally {
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  await runTest('3.2 Non-production mode cleanly falls back to in-memory on ordinary DB failure', async () => {
    const prevEnv = process.env.NODE_ENV;
    const origFindOneAndUpdate = MarketplaceListingSubmission.findOneAndUpdate;

    try {
      process.env.NODE_ENV = 'development';

      MarketplaceListingSubmission.findOneAndUpdate = async () => {
        throw new Error('Local MongoDB offline in dev');
      };

      const res = createMockRes();
      await createOrUpdateAmazonListingSubmission(baseReq, res);

      assert.strictEqual(res.statusCode, 201, 'Non-production must preserve memory fallback for dev/tests');
      assert.ok(res.body.data.submission);
      assert.strictEqual(res.body.data.submission.sellerSku, testSku);
      assert.strictEqual(res.body.data.submission.storeId, testStoreId);
    } finally {
      process.env.NODE_ENV = prevEnv;
      MarketplaceListingSubmission.findOneAndUpdate = origFindOneAndUpdate;
    }
  });

  console.log('\n========================================================================');
  console.log(`E11000 & PRODUCTION GUARD SUITE: ${passed} PASSED | ${failed} FAILED (TOTAL: ${passed + failed})`);
  console.log('========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
