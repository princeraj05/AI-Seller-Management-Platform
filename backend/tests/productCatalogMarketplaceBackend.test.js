/**
 * Test Suite: Product Catalog Marketplace Status Backend Integration
 * Phase 03.5.2b: Marketplace Status Aggregation & Tenant Isolation
 *
 * Verifies:
 * 1. Batch status query returns status summary for multiple products
 * 2. Product without marketplace submission returns amazon: null with authentic eligibility
 * 3. Product with active Amazon submission returns exact latest submission data
 * 4. Ineligible product (e.g. Draft or AI-unapproved) truthfully reports isEligible: false with reason
 * 5. Deterministic newest submission selection: when multiple submissions exist, latest is returned
 * 6. Maximum 100 IDs limit is enforced (rejects 101 IDs with EXCEEDED_MAX_PRODUCT_IDS)
 * 7. Empty productIds is rejected with MISSING_PRODUCT_IDS
 * 8. Cross-tenant isolation: Seller B cannot query Seller A products
 * 9. Symmetric store isolation: Store B tenant cannot view Store A product submissions
 */

import assert from 'assert';
import mongoose from 'mongoose';
import {
  getMarketplaceListingStatusSummary,
  buildStoreQueryFilter,
} from '../src/modules/channels/channel.controller.js';
import {
  MarketplaceListingSubmission,
  inMemorySubmissionsMap,
} from '../src/modules/channels/marketplaceListingSubmission.model.js';
import { Product } from '../src/modules/products/product.model.js';
import { inMemoryProductsMap } from '../src/modules/products/product.service.js';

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
  console.log('PHASE 03.5.2b: BACKEND MARKETPLACE STATUS INTEGRATION TEST SUITE');
  console.log('========================================================================\n');

  const testSellerId = 'seller-catalog-test';
  const testStoreId = 'store-catalog-test';

  const prod1Id = new mongoose.Types.ObjectId().toString();
  const prod2Id = new mongoose.Types.ObjectId().toString();
  const prod3DraftId = new mongoose.Types.ObjectId().toString();
  const prod4AiUnapprovedId = new mongoose.Types.ObjectId().toString();

  // Seed authoritative products in memory
  inMemoryProductsMap.set(prod1Id, {
    _id: prod1Id,
    id: prod1Id,
    sellerId: testSellerId,
    storeId: testStoreId,
    sku: 'SKU-AMZ-ACTIVE-01',
    title: 'Brass Pooja Diya',
    status: 'Active',
    aiGenerated: false,
    aiApproved: false,
  });

  inMemoryProductsMap.set(prod2Id, {
    _id: prod2Id,
    id: prod2Id,
    sellerId: testSellerId,
    storeId: testStoreId,
    sku: 'SKU-AMZ-NOSUB-02',
    title: 'Handmade Wooden Coaster Set',
    status: 'Active',
    aiGenerated: true,
    aiApproved: true,
  });

  inMemoryProductsMap.set(prod3DraftId, {
    _id: prod3DraftId,
    id: prod3DraftId,
    sellerId: testSellerId,
    storeId: testStoreId,
    sku: 'SKU-DRAFT-03',
    title: 'Incomplete Ceramic Mug',
    status: 'Draft',
    aiGenerated: false,
    aiApproved: false,
  });

  inMemoryProductsMap.set(prod4AiUnapprovedId, {
    _id: prod4AiUnapprovedId,
    id: prod4AiUnapprovedId,
    sellerId: testSellerId,
    storeId: testStoreId,
    sku: 'SKU-AI-PENDING-04',
    title: 'AI Generated Pashmina Shawl',
    status: 'Active',
    aiGenerated: true,
    aiApproved: false,
    aiJobId: 'job-unapproved-101',
  });

  // Seed submissions for prod1 (older + newer)
  const olderDate = new Date('2026-11-20T10:00:00Z');
  const newerDate = new Date('2026-11-21T15:00:00Z');

  inMemorySubmissionsMap.set('sub-prod1-old', {
    _id: 'sub-prod1-old',
    id: 'sub-prod1-old',
    sellerId: testSellerId,
    storeId: testStoreId,
    productId: prod1Id,
    provider: 'AMAZON',
    status: 'DRAFT',
    productType: 'HOME',
    createdAt: olderDate,
    updatedAt: olderDate,
  });

  inMemorySubmissionsMap.set('sub-prod1-new', {
    _id: 'sub-prod1-new',
    id: 'sub-prod1-new',
    sellerId: testSellerId,
    storeId: testStoreId,
    productId: prod1Id,
    provider: 'AMAZON',
    status: 'SANDBOX_SUBMITTED',
    productType: 'HOME',
    amazonSubmissionId: 'amzn-sub-8899',
    createdAt: newerDate,
    updatedAt: newerDate,
  });

  // 1. Batch status query returns status summary for multiple products
  await runTest('1. Batch status query returns status summary for multiple products', async () => {
    const req = {
      tenant: { sellerId: testSellerId, storeId: testStoreId },
      query: { productIds: `${prod1Id},${prod2Id}` },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.success, true);
    const statuses = res.body.data.statuses;
    assert.ok(statuses[prod1Id]);
    assert.ok(statuses[prod2Id]);
  });

  // 2. Product without marketplace submission returns amazon: null with authentic eligibility
  await runTest('2. Product without marketplace submission returns amazon: null with authentic eligibility', async () => {
    const req = {
      tenant: { sellerId: testSellerId, storeId: testStoreId },
      query: { productIds: prod2Id },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 200);
    const prod2Status = res.body.data.statuses[prod2Id];
    assert.strictEqual(prod2Status.amazon, null);
    assert.deepStrictEqual(prod2Status.submissions, {});
    assert.strictEqual(prod2Status.eligibility.isEligible, true);
  });

  // 3. Product with active Amazon submission returns exact latest submission data
  await runTest('3. Product with active Amazon submission returns exact latest submission data', async () => {
    const req = {
      tenant: { sellerId: testSellerId, storeId: testStoreId },
      query: { productIds: prod1Id },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 200);
    const prod1Status = res.body.data.statuses[prod1Id];
    assert.ok(prod1Status.amazon);
    assert.strictEqual(prod1Status.amazon.status, 'SANDBOX_SUBMITTED');
    assert.strictEqual(prod1Status.amazon.amazonSubmissionId, 'amzn-sub-8899');
    assert.strictEqual(prod1Status.amazon.submissionId, 'sub-prod1-new');
  });

  // 4. Ineligible product truthfully reports isEligible: false with reason
  await runTest('4. Ineligible products (Draft and AI-unapproved) truthfully report isEligible: false', async () => {
    const req = {
      tenant: { sellerId: testSellerId, storeId: testStoreId },
      query: { productIds: `${prod3DraftId},${prod4AiUnapprovedId}` },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 200);
    const draftStatus = res.body.data.statuses[prod3DraftId];
    assert.strictEqual(draftStatus.eligibility.isEligible, false);
    assert.ok(draftStatus.eligibility.reason.includes('Draft'));

    const aiStatus = res.body.data.statuses[prod4AiUnapprovedId];
    assert.strictEqual(aiStatus.eligibility.isEligible, false);
    assert.ok(aiStatus.eligibility.reason.includes('approval'));
  });

  // 5. Deterministic newest submission selection
  await runTest('5. Deterministic newest submission selection selects newest updated record', async () => {
    const req = {
      tenant: { sellerId: testSellerId, storeId: testStoreId },
      query: { productIds: prod1Id },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 200);
    const amazon = res.body.data.statuses[prod1Id].amazon;
    assert.strictEqual(amazon.submissionId, 'sub-prod1-new');
    assert.strictEqual(amazon.status, 'SANDBOX_SUBMITTED');
  });

  // 6. Maximum 100 IDs limit is enforced
  await runTest('6. Maximum 100 IDs limit rejects request exceeding 100 IDs with HTTP 400', async () => {
    const manyIds = Array.from({ length: 101 }, () => new mongoose.Types.ObjectId().toString());
    const req = {
      tenant: { sellerId: testSellerId, storeId: testStoreId },
      query: { productIds: manyIds.join(',') },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.code, 'EXCEEDED_MAX_PRODUCT_IDS');
  });

  // 7. Empty productIds is rejected with MISSING_PRODUCT_IDS
  await runTest('7. Empty productIds is rejected with HTTP 400 (MISSING_PRODUCT_IDS)', async () => {
    const req = {
      tenant: { sellerId: testSellerId, storeId: testStoreId },
      query: { productIds: '' },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body.code, 'MISSING_PRODUCT_IDS');
  });

  // 8. Cross-tenant isolation: Seller B cannot query Seller A products
  await runTest('8. Cross-tenant isolation: Seller B query for Seller A product yields empty map', async () => {
    const req = {
      tenant: { sellerId: 'seller-other-tenant', storeId: testStoreId },
      query: { productIds: prod1Id },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.data.statuses[prod1Id], undefined);
  });

  // 9. Symmetric store isolation: Store B tenant cannot view Store A product submissions
  await runTest('9. Symmetric store isolation: Mismatched store cannot access store-bound product', async () => {
    const req = {
      tenant: { sellerId: testSellerId, storeId: 'store-other-mismatch' },
      query: { productIds: prod1Id },
    };
    const res = createMockRes();
    await getMarketplaceListingStatusSummary(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.data.statuses[prod1Id], undefined);
  });

  console.log('\n========================================================================');
  console.log(`BACKEND STATUS SUITE: ${passed} PASSED | ${failed} FAILED (TOTAL: ${passed + failed})`);
  console.log('========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Fatal Test Suite Error:', err);
  process.exit(1);
});
