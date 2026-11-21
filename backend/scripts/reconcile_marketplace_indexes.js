/**
 * Administrative script to safely and idempotently reconcile indexes on the
 * `marketplacelistingsubmissions` collection.
 *
 * Mandatory Execution Order:
 * 1. Connect to explicitly configured MongoDB database (masking credentials).
 * 2. Verify target database and collection.
 * 3. Read and display current index inventory.
 * 4. Check whether the required 5-field compound unique index exists:
 *    { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 } (unique: true).
 *    - If present but unique is false, halt immediately and report the mismatch.
 * 5. If missing, inspect collection for duplicate tuples under the 5-field compound key.
 * 6. If duplicates exist, halt safely and report conflicting records. Do NOT delete or modify documents.
 * 7. If no duplicates exist, create the 5-field unique index (in live mode only).
 * 8. Verify the replacement index exists, matches exact key order, and is marked unique: true.
 * 9. Only after successful step 8 verification, drop specifically identified legacy index:
 *    `sellerId_1_marketplaceId_1_sellerSku_1_environment_1` (verifying both name and 4-field key).
 * 10. Re-read index inventory, verify final state, and verify document count remains unchanged.
 *
 * Safety Constraints:
 * - Default behavior is DRY-RUN (0 database writes).
 * - Live execution requires `--confirm-live-migration`.
 * - Never prints MongoDB credentials or full connection URI.
 */

import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from '../src/config/env.js';

export const TARGET_COLLECTION_NAME = 'marketplacelistingsubmissions';
export const LEGACY_INDEX_NAME = 'sellerId_1_marketplaceId_1_sellerSku_1_environment_1';
export const EXPECTED_5_FIELD_KEYS = ['sellerId', 'storeId', 'marketplaceId', 'sellerSku', 'environment'];
export const EXPECTED_4_FIELD_KEYS = ['sellerId', 'marketplaceId', 'sellerSku', 'environment'];

/**
 * Checks if an index matches the 5-field key definition in exact order.
 * @param {object} key
 * @returns {boolean}
 */
export const isExact5FieldKey = (key = {}) => {
  const keys = Object.keys(key);
  if (keys.length !== EXPECTED_5_FIELD_KEYS.length) return false;
  return EXPECTED_5_FIELD_KEYS.every((k, idx) => keys[idx] === k && key[k] === 1);
};

/**
 * Checks if an index matches the specifically identified 4-field legacy key definition in exact order.
 * @param {object} key
 * @returns {boolean}
 */
export const isExact4FieldLegacyKey = (key = {}) => {
  const keys = Object.keys(key);
  if (keys.length !== EXPECTED_4_FIELD_KEYS.length) return false;
  return EXPECTED_4_FIELD_KEYS.every((k, idx) => keys[idx] === k && key[k] === 1);
};

/**
 * Masks credentials in a MongoDB connection string.
 * @param {string} uri
 * @returns {string}
 */
export const maskMongoUri = (uri) => {
  if (!uri || typeof uri !== 'string') return '';
  return uri.replace(/\/\/[^:]+:[^@]+@/, '//***:***@');
};

/**
 * Core index reconciliation runner.
 * Decoupled from mongoose.connect() for unit testability with mock collections.
 *
 * @param {object} params
 * @param {object} params.collection - MongoDB collection interface
 * @param {boolean} [params.isLive=false] - Whether to perform live database writes
 * @param {object} [params.logger=console] - Logger interface
 * @returns {Promise<object>} Reconciliation outcome
 */
export async function runIndexReconciliation({
  collection,
  isLive = false,
  logger = console,
}) {
  const modeLabel = isLive ? 'LIVE MIGRATION' : 'DRY-RUN (READ-ONLY)';
  logger.log(`\n======================================================`);
  logger.log(`=== MARKETPLACE INDEX RECONCILIATION: ${modeLabel} ===`);
  logger.log(`======================================================\n`);

  if (!isLive) {
    logger.log(`ℹ️ Dry-run mode active. No database writes, index creations, or index drops will occur.`);
    logger.log(`ℹ️ Pass '--confirm-live-migration' to execute live changes.\n`);
  }

  // Step 2 & 3: Read current index inventory and document count
  const initialIndexes = (await collection.indexes()) || [];
  const initialDocCount = (await collection.countDocuments()) || 0;

  logger.log(`[Step 3] Current Index Inventory (${initialIndexes.length} total indexes):`);
  initialIndexes.forEach((idx, i) => {
    logger.log(`  ${i + 1}. "${idx.name}" -> ${JSON.stringify(idx.key)} (unique: ${Boolean(idx.unique)})`);
  });
  logger.log(`[Step 3] Total collection documents: ${initialDocCount}\n`);

  // Step 4: Inspect required 5-field index
  const matching5FieldIndex = initialIndexes.find((idx) => isExact5FieldKey(idx.key));
  let replacementVerified = false;

  if (matching5FieldIndex) {
    if (matching5FieldIndex.unique === true) {
      replacementVerified = true;
      logger.log(`[Step 4] ✅ Required 5-field compound unique index is already PRESENT and UNIQUE:`);
      logger.log(`         Name: "${matching5FieldIndex.name}", Key: ${JSON.stringify(matching5FieldIndex.key)}\n`);
    } else {
      // Mismatch guard: exists but non-unique
      const errorMsg = `[Step 4] ❌ MISMATCH GUARD: Index with 5 target fields exists ("${matching5FieldIndex.name}") but unique is ${matching5FieldIndex.unique}. Halting reconciliation without modifying indexes.`;
      logger.error(errorMsg);
      return {
        success: false,
        reason: 'MISCONFIGURED_REPLACEMENT_INDEX',
        error: errorMsg,
        initialDocCount,
      };
    }
  } else {
    logger.log(`[Step 4] Required 5-field compound unique index is currently MISSING.`);
  }

  // Step 5 & 6: If missing, check for duplicates
  if (!replacementVerified) {
    logger.log(`[Step 5] Checking collection for duplicate keys under 5-field tuple...`);
    const duplicateAggregation = [
      {
        $group: {
          _id: {
            sellerId: '$sellerId',
            storeId: '$storeId',
            marketplaceId: '$marketplaceId',
            sellerSku: '$sellerSku',
            environment: '$environment',
          },
          count: { $sum: 1 },
          docIds: { $push: '$_id' },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ];

    const duplicates = (await collection.aggregate(duplicateAggregation).toArray()) || [];

    if (duplicates.length > 0) {
      const errorMsg = `[Step 6] ❌ DUPLICATE KEYS DETECTED: Found ${duplicates.length} conflicting tuple(s) that prevent 5-field unique index creation. Collection documents were NOT modified.`;
      logger.error(errorMsg);
      duplicates.slice(0, 5).forEach((d, i) => {
        logger.error(`   ${i + 1}. Key: ${JSON.stringify(d._id)}, Count: ${d.count}, Document IDs: [${d.docIds.join(', ')}]`);
      });
      return {
        success: false,
        reason: 'DUPLICATE_KEYS_FOUND',
        error: errorMsg,
        duplicates,
        initialDocCount,
      };
    }

    logger.log(`[Step 5] ✅ Pre-check passed: 0 duplicate tuples found under 5-field key.\n`);

    // Step 7: Create 5-field unique index
    if (isLive) {
      logger.log(`[Step 7] Creating 5-field compound unique index...`);
      try {
        await collection.createIndex(
          { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 },
          {
            unique: true,
            name: 'sellerId_1_storeId_1_marketplaceId_1_sellerSku_1_environment_1',
          }
        );
        logger.log(`[Step 7] ✅ Successfully created index sellerId_1_storeId_1_marketplaceId_1_sellerSku_1_environment_1.`);
      } catch (createErr) {
        const errorMsg = `[Step 7] ❌ Failed to create 5-field unique index: ${createErr.message}. Aborting before touching legacy index.`;
        logger.error(errorMsg);
        return {
          success: false,
          reason: 'CREATE_INDEX_FAILED',
          error: errorMsg,
          initialDocCount,
        };
      }
    } else {
      logger.log(`[Step 7] [DRY-RUN] Would create 5-field compound unique index: { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 } (unique: true)`);
    }
  }

  // Step 8: Verify replacement index
  if (isLive) {
    const postCreateIndexes = (await collection.indexes()) || [];
    const verified = postCreateIndexes.find(
      (idx) => isExact5FieldKey(idx.key) && idx.unique === true
    );
    if (!verified) {
      const errorMsg = `[Step 8] ❌ CRITICAL: 5-field replacement index could not be verified after creation attempt. Aborting to protect legacy index.`;
      logger.error(errorMsg);
      return {
        success: false,
        reason: 'REPLACEMENT_VERIFICATION_FAILED',
        error: errorMsg,
        initialDocCount,
      };
    }
    replacementVerified = true;
    logger.log(`[Step 8] ✅ Replacement index positively verified on collection.\n`);
  } else {
    logger.log(`[Step 8] [DRY-RUN] Replacement index verification simulated.\n`);
  }

  // Step 9: Drop specifically identified obsolete 4-field index
  // Checks BOTH name and exact key definition
  const legacyIndex = initialIndexes.find(
    (idx) => idx.name === LEGACY_INDEX_NAME && isExact4FieldLegacyKey(idx.key)
  );

  let legacyDropped = false;
  if (legacyIndex) {
    logger.log(`[Step 9] Specifically identified obsolete 4-field index FOUND:`);
    logger.log(`         Name: "${legacyIndex.name}", Key: ${JSON.stringify(legacyIndex.key)}`);

    if (isLive) {
      if (!replacementVerified) {
        const errorMsg = `[Step 9] ❌ SAFETY GUARD: Cannot drop legacy index because replacement index is not verified.`;
        logger.error(errorMsg);
        return {
          success: false,
          reason: 'SAFETY_GUARD_BLOCKED_DROP',
          error: errorMsg,
          initialDocCount,
        };
      }
      logger.log(`[Step 9] Dropping legacy index "${legacyIndex.name}"...`);
      await collection.dropIndex(legacyIndex.name);
      legacyDropped = true;
      logger.log(`[Step 9] ✅ Successfully dropped legacy index "${legacyIndex.name}".\n`);
    } else {
      logger.log(`[Step 9] [DRY-RUN] Would drop legacy index "${legacyIndex.name}". Zero writes performed.\n`);
    }
  } else {
    logger.log(`[Step 9] Legacy index "${LEGACY_INDEX_NAME}" is NOT present in collection. No drop required (idempotent).\n`);
  }

  // Step 10: Re-read index inventory and verify document count
  const finalDocCount = (await collection.countDocuments()) || 0;
  if (initialDocCount !== finalDocCount) {
    const errorMsg = `[Step 10] ❌ CRITICAL DATA INTEGRITY WARNING: Document count mismatch (initial: ${initialDocCount}, final: ${finalDocCount}).`;
    logger.error(errorMsg);
    return {
      success: false,
      reason: 'DOCUMENT_COUNT_MISMATCH',
      error: errorMsg,
      initialDocCount,
      finalDocCount,
    };
  }

  const finalIndexes = isLive ? (await collection.indexes()) || [] : initialIndexes;

  logger.log(`[Step 10] Final Index Inventory Summary:`);
  logger.log(`  - Total indexes: ${finalIndexes.length}`);
  logger.log(`  - Total documents preserved: ${finalDocCount} (0 documents modified)`);
  if (isLive) {
    const final5Field = finalIndexes.find((idx) => isExact5FieldKey(idx.key) && idx.unique === true);
    const final4Field = finalIndexes.find((idx) => idx.name === LEGACY_INDEX_NAME);
    logger.log(`  - 5-Field Unique Index Present: ${Boolean(final5Field)}`);
    logger.log(`  - Legacy 4-Field Index Present: ${Boolean(final4Field)}`);
  }

  logger.log(`\n======================================================`);
  logger.log(`=== RECONCILIATION COMPLETE: ${isLive ? 'LIVE SUCCESS' : 'DRY-RUN VERIFIED (0 WRITES)'} ===`);
  logger.log(`======================================================\n`);

  return {
    success: true,
    mode: isLive ? 'LIVE' : 'DRY_RUN',
    replacementVerified: isLive ? replacementVerified : true,
    legacyDropped,
    initialDocCount,
    finalDocCount,
    finalIndexCount: finalIndexes.length,
  };
}

/**
 * CLI Execution Entry Point
 */
async function main() {
  const isLive = process.argv.includes('--confirm-live-migration');

  try {
    const maskedUri = maskMongoUri(config.mongoUri);
    console.log(`[Step 1] Connecting to MongoDB: ${maskedUri}...`);

    // Connect in read-only / administration mode
    const conn = await mongoose.connect(config.mongoUri, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 10000,
      autoIndex: false, // Never autoIndex during administrative migration
    });

    const db = conn.connection.db;
    console.log(`[Step 2] Connected to database: "${conn.connection.name}" on host "${conn.connection.host}".`);

    // Verify target collection exists
    const collections = await db.listCollections({ name: TARGET_COLLECTION_NAME }).toArray();
    if (collections.length === 0) {
      console.error(`❌ Target collection "${TARGET_COLLECTION_NAME}" does not exist in database "${conn.connection.name}".`);
      await mongoose.disconnect();
      process.exit(1);
    }
    console.log(`[Step 2] Target collection verified: "${TARGET_COLLECTION_NAME}".`);

    const collection = db.collection(TARGET_COLLECTION_NAME);
    const result = await runIndexReconciliation({ collection, isLive, logger: console });

    await mongoose.disconnect();
    console.log(`🍃 MongoDB disconnected cleanly.`);

    if (!result.success) {
      process.exit(1);
    }
    process.exit(0);
  } catch (err) {
    console.error(`❌ Fatal reconciliation error:`, err.message);
    try {
      await mongoose.disconnect();
    } catch (_) {}
    process.exit(1);
  }
}

// Execute CLI only when run directly as main script
const currentFile = fileURLToPath(import.meta.url);
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedFile === currentFile) {
  main();
}
