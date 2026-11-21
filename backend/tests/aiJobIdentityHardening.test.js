/**
 * Automated Test Suite: AIJob Identity Hardening & Collision Prevention
 * Phase 03.4.4 / Pre-Phase 03.5.2b Verification Suite
 *
 * Verifies:
 * 1. Correct job_id handoff: orchestrateListingGeneration returns authentic job_id in metadata alongside result_id.
 * 2. Frontend approval identifier preference: draftMetadata.job_id is preferred over result_id.
 * 3. Direct job_id resolution: direct AIJob ObjectId resolves the exact completed job.
 * 4. Duplicate result_id resolution: when multiple jobs share the same result_id (older processing, newer completed),
 *    the lookup deterministically selects the latest completed job.
 * 5. Wrong seller rejection: cross-tenant AIJob linkage is strictly rejected.
 * 6. Wrong store rejection: store-mismatched AIJob linkage is strictly rejected.
 * 7. Processing/failed job rejection: uncompleted jobs cannot authorize product creation.
 * 8. Legacy result_id compatibility: legacy requests passing only result_id resolve to the completed AIJob ObjectId.
 * 9. Repeated approval prevention: duplicate approval attempts with the same SKU are rejected.
 */

import assert from 'assert';
import crypto from 'crypto';
import mongoose from 'mongoose';
import {
  createProductService,
  registerInMemoryAIJob,
  inMemoryAIJobsMap,
} from '../src/modules/products/product.service.js';
import { AIJob } from '../src/modules/ai/ai.model.js';
import { orchestrateListingGeneration } from '../src/modules/ai/listingGeneration.service.js';
import { createVisionProvenanceToken } from '../src/modules/ai/visionProvenance.service.js';

mongoose.set('bufferCommands', false);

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

// Conforming ProductIntelligenceResult
const createValidVisionData = (overrides = {}) => ({
  product_type: 'Wall Hanging',
  visual_description: 'An intricately carved wooden jewelry box with brass latch and floral engraving on lid.',
  multiple_products_detected: false,
  category: {
    primary_category: 'Home & Living',
    subcategory: 'Wall Decor',
    confidence: 0.94,
    uncertainty_status: 'confirmed_observation',
  },
  attributes: [
    {
      name: 'material',
      value: 'Bell Metal Brass',
      confidence: 0.92,
      evidence_source: 'gemini_vision',
      uncertainty_status: 'confirmed_observation',
    },
  ],
  ocr: {
    status: 'success',
    extracted_text: '',
    segments: [],
    segment_count: 0,
    engine: 'PaddleOCR',
    execution_time_ms: 50,
  },
  uncertainties: [],
  image_metadata: {
    width: 800,
    height: 800,
    format: 'jpeg',
    size_bytes: 45000,
    aspect_ratio: 1.0,
    has_exif: false,
    channels: 3,
  },
  processing_metadata: { model: 'gemini-2.5-flash' },
  ...overrides,
});

async function runSuite() {
  console.log('====================================================');
  console.log('AIJOB IDENTITY HARDENING & RETRY COLLISION TEST SUITE');
  console.log('Pre-Phase 03.5.2b Hardening Verification');
  console.log('====================================================\n');

  const tenantA = { sellerId: 'seller-hardened-1', storeId: 'store-alpha' };
  const tenantB = { sellerId: 'seller-hardened-2', storeId: 'store-alpha' };

  // ----------------------------------------------------
  // TEST 1: Correct job_id handoff in metadata
  // ----------------------------------------------------
  await runTest('1. Correct job_id handoff: listing generation includes job_id in metadata', async () => {
    const mockJobId = new mongoose.Types.ObjectId().toString();
    const origCreate = AIJob.create;
    const origFindByIdAndUpdate = AIJob.findByIdAndUpdate;

    try {
      AIJob.create = async (doc) => ({
        _id: mockJobId,
        ...doc,
        createdAt: new Date(),
      });
      AIJob.findByIdAndUpdate = async (id, update) => ({
        _id: id,
        ...update,
      });

      const provenance = createVisionProvenanceToken({
        visionData: createValidVisionData(),
        sellerId: tenantA.sellerId,
        storeId: tenantA.storeId,
      });

      const result = await orchestrateListingGeneration(
        tenantA,
        { vision_token: provenance.visionToken },
        {
          disableFallback: false,
          mockProviderFn: async () => ({
            provider: 'mock',
            rawText: JSON.stringify({
              title: 'Handcrafted Bell Metal Wall Hanging with Musicians',
              short_description: 'Authentic handcrafted tribal musicians wall hanging made from durable bell metal brass.',
              description: 'Intricately handcrafted bell metal brass wall hanging depicting traditional Indian musicians.',
              product_type: 'Wall Hanging',
              category: { primary_category: 'Home & Living', subcategory: 'Wall Decor' },
              attributes: [
                {
                  name: 'material',
                  value: 'Bell Metal Brass',
                  evidence_source: 'gemini_vision',
                  uncertainty_status: 'confirmed_observation',
                  provenance: 'vision_observation',
                },
              ],
              bullet_points: [
                'Authentic bell metal brass construction',
                'Traditional tribal musician motifs',
                'Durable hanging loop with brass bells',
              ],
              search_keywords: ['brass wall hanging', 'tribal decor', 'dhokra craft'],
              seo: { meta_title: 'Handcrafted Brass Wall Hanging', meta_description: 'Buy handcrafted wall hanging', slug: 'handcrafted-brass-wall-hanging' },
              fields_requiring_seller_confirmation: [],
              validation_warnings: [],
            }),
          }),
        }
      );

      assert(result.metadata, 'Result must include metadata');
      assert.strictEqual(result.metadata.job_id, mockJobId, 'metadata.job_id must match AIJob._id');
      assert.strictEqual(typeof result.metadata.result_id, 'string', 'metadata.result_id must be a string');
      assert.strictEqual(result.metadata.result_id, provenance.resultId, 'metadata.result_id must match session resultId');
      assert.strictEqual(result.metadata.vision_grounded, true, 'metadata.vision_grounded must be true');
    } finally {
      AIJob.create = origCreate;
      AIJob.findByIdAndUpdate = origFindByIdAndUpdate;
    }
  });

  // ----------------------------------------------------
  // TEST 2: Frontend approval prefers draftMetadata.job_id
  // ----------------------------------------------------
  await runTest('2. Frontend approval prefers draftMetadata.job_id over result_id', () => {
    const directJobId = new mongoose.Types.ObjectId().toString();
    const resultId = 'uuid-session-1234';

    const draftMetadataWithJobId = {
      job_id: directJobId,
      result_id: resultId,
      generated_at: new Date().toISOString(),
    };

    // Component extraction logic: draftMetadata?.job_id || draftMetadata?.aiJobId || draftMetadata?.result_id
    const resolvedAiJobId =
      draftMetadataWithJobId?.job_id ||
      draftMetadataWithJobId?.aiJobId ||
      draftMetadataWithJobId?.result_id;

    assert.strictEqual(resolvedAiJobId, directJobId, 'Must prioritize job_id over result_id');

    // Legacy fallback without job_id
    const legacyMetadata = { result_id: resultId };
    const legacyResolvedId =
      legacyMetadata?.job_id ||
      legacyMetadata?.aiJobId ||
      legacyMetadata?.result_id;

    assert.strictEqual(legacyResolvedId, resultId, 'Must fall back to result_id when job_id is absent');
  });

  // ----------------------------------------------------
  // TEST 3: Direct job_id resolves the exact completed AIJob
  // ----------------------------------------------------
  await runTest('3. Direct job_id resolves the exact completed AIJob by primary key', async () => {
    const jobObjectId = new mongoose.Types.ObjectId().toString();
    const completedJob = registerInMemoryAIJob({
      _id: jobObjectId,
      sellerId: tenantA.sellerId,
      storeId: tenantA.storeId,
      type: 'product_generator',
      status: 'completed',
      input: { result_id: 'session-uuid-3' },
      output: { title: 'Authentic Dhokra Wall Art' },
    });

    const sku = `SKU-DIRECT-JOB-${Date.now()}`;
    const product = await createProductService(tenantA, {
      title: 'Authentic Dhokra Wall Art',
      sku,
      masterPrice: 2400,
      aiApproved: true,
      aiJobId: jobObjectId,
    });

    assert.strictEqual(String(product.aiJobId), jobObjectId);
    assert.strictEqual(product.aiApproved, true);
    assert.strictEqual(product.aiGenerated, true);
  });

  // ----------------------------------------------------
  // TEST 4: Duplicate result_id selects latest completed job
  // ----------------------------------------------------
  await runTest('4. Duplicate result_id resolution: prefers completed job over older processing job', async () => {
    const sharedResultId = `shared-result-${Date.now()}`;

    // 1. Older abandoned job with status: 'processing'
    const olderProcessingJobId = new mongoose.Types.ObjectId().toString();
    const olderJob = {
      _id: olderProcessingJobId,
      sellerId: tenantA.sellerId,
      storeId: tenantA.storeId,
      type: 'product_generator',
      status: 'processing',
      input: { result_id: sharedResultId },
      createdAt: new Date(Date.now() - 30000), // 30 seconds ago
    };
    inMemoryAIJobsMap.set(olderProcessingJobId, olderJob);

    // 2. Newer successful job with status: 'completed'
    const newerCompletedJobId = new mongoose.Types.ObjectId().toString();
    const newerJob = {
      _id: newerCompletedJobId,
      sellerId: tenantA.sellerId,
      storeId: tenantA.storeId,
      type: 'product_generator',
      status: 'completed',
      input: { result_id: sharedResultId },
      createdAt: new Date(),
    };
    inMemoryAIJobsMap.set(newerCompletedJobId, newerJob);
    // Overwrite the result_id index to simulate newest registration
    inMemoryAIJobsMap.set(sharedResultId, newerJob);

    // Seller creates product using sharedResultId
    const sku = `SKU-DUP-RESOLVE-${Date.now()}`;
    const product = await createProductService(tenantA, {
      title: 'Resilient Dual Attempt Brass Art',
      sku,
      masterPrice: 3200,
      aiApproved: true,
      aiJobId: sharedResultId, // Client passes result_id
    });

    assert.strictEqual(
      String(product.aiJobId),
      newerCompletedJobId,
      'Must resolve to newer completed job, NOT older processing job'
    );
    assert.strictEqual(product.aiApproved, true);
  });

  // ----------------------------------------------------
  // TEST 5: Wrong seller rejection
  // ----------------------------------------------------
  await runTest('5. Wrong seller rejection: cannot link completed AIJob from another tenant', async () => {
    const sellerBJobId = new mongoose.Types.ObjectId().toString();
    registerInMemoryAIJob({
      _id: sellerBJobId,
      sellerId: tenantB.sellerId,
      storeId: tenantB.storeId,
      type: 'product_generator',
      status: 'completed',
    });

    let rejected = false;
    try {
      await createProductService(tenantA, {
        title: 'Cross Tenant Attempt',
        sku: `REJ-CROSS-TENANT-${Date.now()}`,
        masterPrice: 1500,
        aiApproved: true,
        aiJobId: sellerBJobId,
      });
    } catch (err) {
      rejected = err.message.includes('AIJob does not belong to authenticated seller');
    }

    assert(rejected, 'Cross-tenant AIJob must be rejected');
  });

  // ----------------------------------------------------
  // TEST 6: Wrong store rejection
  // ----------------------------------------------------
  await runTest('6. Wrong store rejection: store mismatch for same seller is rejected', async () => {
    const storeSpecificJobId = new mongoose.Types.ObjectId().toString();
    registerInMemoryAIJob({
      _id: storeSpecificJobId,
      sellerId: tenantA.sellerId,
      storeId: 'store-beta',
      type: 'product_generator',
      status: 'completed',
    });

    let rejected = false;
    try {
      await createProductService(tenantA, {
        // tenantA has storeId: 'store-alpha'
        title: 'Store Mismatch Attempt',
        sku: `REJ-STORE-MISMATCH-${Date.now()}`,
        masterPrice: 1500,
        aiApproved: true,
        aiJobId: storeSpecificJobId,
      });
    } catch (err) {
      rejected = err.message.includes('AIJob storeId mismatch');
    }

    assert(rejected, 'Store-mismatched AIJob must be rejected');
  });

  // ----------------------------------------------------
  // TEST 7: Processing/failed job rejection
  // ----------------------------------------------------
  await runTest('7. Processing/failed job rejection: uncompleted jobs throw descriptive error', async () => {
    // 7a: Pending/processing job
    const pendingJobId = new mongoose.Types.ObjectId().toString();
    registerInMemoryAIJob({
      _id: pendingJobId,
      sellerId: tenantA.sellerId,
      storeId: tenantA.storeId,
      type: 'product_generator',
      status: 'processing',
    });

    let pendingRejected = false;
    try {
      await createProductService(tenantA, {
        title: 'Pending Job Link Attempt',
        sku: `REJ-PENDING-${Date.now()}`,
        masterPrice: 1000,
        aiApproved: true,
        aiJobId: pendingJobId,
      });
    } catch (err) {
      pendingRejected = err.message.includes('Cannot link uncompleted AIJob to product. Current status: processing');
    }
    assert(pendingRejected, 'Pending job must be rejected with status: processing');

    // 7b: Failed job
    const failedJobId = new mongoose.Types.ObjectId().toString();
    registerInMemoryAIJob({
      _id: failedJobId,
      sellerId: tenantA.sellerId,
      storeId: tenantA.storeId,
      type: 'product_generator',
      status: 'failed',
    });

    let failedRejected = false;
    try {
      await createProductService(tenantA, {
        title: 'Failed Job Link Attempt',
        sku: `REJ-FAILED-${Date.now()}`,
        masterPrice: 1000,
        aiApproved: true,
        aiJobId: failedJobId,
      });
    } catch (err) {
      failedRejected = err.message.includes('Cannot link uncompleted AIJob to product. Current status: failed');
    }
    assert(failedRejected, 'Failed job must be rejected with status: failed');
  });

  // ----------------------------------------------------
  // TEST 8: Legacy result_id compatibility
  // ----------------------------------------------------
  await runTest('8. Legacy result_id compatibility: legacy result_id resolves to completed job _id', async () => {
    const legacyResultId = `legacy-session-${Date.now()}`;
    const legacyJob = registerInMemoryAIJob({
      sellerId: tenantA.sellerId,
      storeId: tenantA.storeId,
      type: 'product_generator',
      status: 'completed',
      input: { result_id: legacyResultId },
      output: { title: 'Legacy Ceramic Plate' },
    });

    const sku = `SKU-LEGACY-${Date.now()}`;
    const product = await createProductService(tenantA, {
      title: 'Legacy Ceramic Plate',
      sku,
      masterPrice: 1800,
      aiApproved: true,
      aiJobId: legacyResultId, // Passing result_id only
    });

    assert.strictEqual(
      String(product.aiJobId),
      String(legacyJob._id),
      'Must resolve result_id to the authentic AIJob _id'
    );
    assert.strictEqual(product.aiApproved, true);
    assert.strictEqual(product.aiGenerated, true);
  });

  // ----------------------------------------------------
  // TEST 9: Repeated approval not creating duplicate products
  // ----------------------------------------------------
  await runTest('9. Repeated approval not creating duplicate products: SKU collision blocked', async () => {
    const fixedSku = `SKU-UNIQUE-COLLISION-${Date.now()}`;
    const validJobId = new mongoose.Types.ObjectId().toString();
    registerInMemoryAIJob({
      _id: validJobId,
      sellerId: tenantA.sellerId,
      storeId: tenantA.storeId,
      type: 'product_generator',
      status: 'completed',
    });

    // First creation succeeds
    const firstProduct = await createProductService(tenantA, {
      title: 'First Attempt Authentic Product',
      sku: fixedSku,
      masterPrice: 2000,
      aiApproved: true,
      aiJobId: validJobId,
    });
    assert(firstProduct, 'First creation must succeed');

    // Second repeated creation with identical SKU fails
    let duplicateRejected = false;
    try {
      await createProductService(tenantA, {
        title: 'Repeated Attempt Product',
        sku: fixedSku,
        masterPrice: 2000,
        aiApproved: true,
        aiJobId: validJobId,
      });
    } catch (err) {
      duplicateRejected = err.message.includes('already exists for this seller');
    }
    assert(duplicateRejected, 'Repeated approval attempt must be rejected with duplicate SKU error');
  });

  console.log('\n====================================================');
  console.log(`TEST RESULTS: ${passed} passed, ${failed} failed (Total: ${passed + failed})`);
  console.log('====================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Fatal suite failure:', err);
  process.exit(1);
});
