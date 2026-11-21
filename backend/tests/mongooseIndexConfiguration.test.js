/**
 * Automated Test Suite: Mongoose Index Configuration & Administrative Reconciliation Safeguards
 *
 * Verifies:
 * 1. Environment-dependent autoIndex configuration (Production disables autoIndex, Development/Test enable it).
 *    Uses isolated child processes to ensure zero ESM module cache leakage.
 * 2. MarketplaceListingSubmission schema index declaration (only 5-field compound unique declared; 4-field absent).
 * 3. Administrative reconciliation logic safeguards using mocked collection operations:
 *    - Dry-run performs zero writes.
 *    - Duplicate keys halt reconciliation safely before index creation.
 *    - Non-unique replacement index triggers mismatch guard and halts without drops.
 *    - Strict order of operations: replacement created & verified before legacy drop.
 *    - Creation failure protects legacy index from being dropped.
 *    - Specific targeting: only sellerId_1_marketplaceId_1_sellerSku_1_environment_1 is dropped; unrelated 4-field indexes preserved.
 *    - Idempotence: missing legacy index handled cleanly without errors.
 *    - Document count conservation: collection documents never modified.
 */

import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { MarketplaceListingSubmission } from '../src/modules/channels/marketplaceListingSubmission.model.js';
import {
  runIndexReconciliation,
  isExact5FieldKey,
  isExact4FieldLegacyKey,
  maskMongoUri,
  LEGACY_INDEX_NAME,
} from '../scripts/reconcile_marketplace_indexes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');

// Test tracking
let passedTests = 0;
let failedTests = 0;

function assert(condition, testName, details = '') {
  if (condition) {
    passedTests++;
    console.log(`  ✅ PASS: ${testName}`);
  } else {
    failedTests++;
    console.error(`  ❌ FAIL: ${testName}`);
    if (details) console.error(`     Details: ${details}`);
  }
}

/**
 * Creates a mocked MongoDB collection interface for testing reconciliation logic.
 */
function createMockCollection({
  initialIndexes = [],
  initialDocCount = 5,
  duplicates = [],
  createIndexError = null,
  dropIndexError = null,
} = {}) {
  const indexesList = JSON.parse(JSON.stringify(initialIndexes));
  let docCount = initialDocCount;
  const calls = {
    createIndex: [],
    dropIndex: [],
    aggregate: [],
    indexes: 0,
    countDocuments: 0,
    writes: 0,
  };

  return {
    calls,
    indexes: async () => {
      calls.indexes++;
      return JSON.parse(JSON.stringify(indexesList));
    },
    countDocuments: async () => {
      calls.countDocuments++;
      return docCount;
    },
    aggregate: (pipeline) => {
      calls.aggregate.push(pipeline);
      return {
        toArray: async () => JSON.parse(JSON.stringify(duplicates)),
      };
    },
    createIndex: async (key, options) => {
      calls.createIndex.push({ key, options });
      calls.writes++;
      if (createIndexError) throw createIndexError;
      indexesList.push({
        name: options.name || Object.keys(key).join('_1_') + '_1',
        key,
        unique: options.unique,
      });
      return options.name;
    },
    dropIndex: async (indexName) => {
      calls.dropIndex.push(indexName);
      calls.writes++;
      if (dropIndexError) throw dropIndexError;
      const idx = indexesList.findIndex((i) => i.name === indexName);
      if (idx !== -1) indexesList.splice(idx, 1);
      return { ok: 1 };
    },
  };
}

const silentLogger = {
  log: () => {},
  error: () => {},
  warn: () => {},
};

async function runAllTests() {
  console.log(`\n============================================================`);
  console.log(`=== MONGOOSE INDEX CONFIGURATION & SAFEGUARD TEST SUITE ===`);
  console.log(`============================================================\n`);

  // =========================================================================
  // Section 1: Isolated Environment-Dependent autoIndex Configuration
  // =========================================================================
  console.log(`--- Section 1: Isolated Environment-Dependent autoIndex Configuration ---`);

  const runIsolatedEnvCheck = (nodeEnv) => {
    const code = `
      import { getDbConnectionOptions } from './src/config/db.js';
      import { isProductionEnv } from './src/config/storage.js';
      const isProd = isProductionEnv();
      const opts = getDbConnectionOptions(isProd);
      console.log(JSON.stringify({ isProd, autoIndex: opts.autoIndex }));
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: backendRoot,
      env: {
        ...process.env,
        NODE_ENV: nodeEnv,
        AI_SERVICE_SECRET: 'production-safe-dummy-secret-at-least-32-chars!',
      },
      encoding: 'utf-8',
    });
    if (res.status !== 0) {
      throw new Error(`Subprocess failed for NODE_ENV=${nodeEnv}: ${res.stderr}`);
    }
    return JSON.parse(res.stdout.trim());
  };

  // Test 1.1: Production disables autoIndex
  const prodCheck = runIsolatedEnvCheck('production');
  assert(
    prodCheck.isProd === true && prodCheck.autoIndex === false,
    'Production (NODE_ENV=production) disables autoIndex (autoIndex === false)',
    JSON.stringify(prodCheck)
  );

  // Test 1.2: Development enables autoIndex
  const devCheck = runIsolatedEnvCheck('development');
  assert(
    devCheck.isProd === false && devCheck.autoIndex === true,
    'Development (NODE_ENV=development) enables autoIndex (autoIndex === true)',
    JSON.stringify(devCheck)
  );

  // Test 1.3: Test environment enables autoIndex
  const testCheck = runIsolatedEnvCheck('test');
  assert(
    testCheck.isProd === false && testCheck.autoIndex === true,
    'Test environment (NODE_ENV=test) enables autoIndex (autoIndex === true)',
    JSON.stringify(testCheck)
  );

  // Test 1.4: Fallback (unset NODE_ENV) defaults to development and enables autoIndex
  const defaultCheck = runIsolatedEnvCheck('');
  assert(
    defaultCheck.isProd === false && defaultCheck.autoIndex === true,
    'Unset/empty NODE_ENV defaults to non-production and enables autoIndex',
    JSON.stringify(defaultCheck)
  );

  // =========================================================================
  // Section 2: Schema Index Declarations
  // =========================================================================
  console.log(`\n--- Section 2: Schema Index Declarations ---`);

  const declaredIndexes = MarketplaceListingSubmission.schema.indexes();

  // Test 2.1: Exactly one compound unique index declared on schema
  const fiveFieldIndex = declaredIndexes.find(([key, opts]) => {
    return isExact5FieldKey(key) && opts?.unique === true;
  });
  assert(
    Boolean(fiveFieldIndex),
    'Schema declares 5-field compound unique index { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }',
    JSON.stringify(declaredIndexes)
  );

  // Test 2.2: Legacy 4-field index is completely absent from schema
  const legacyDeclared = declaredIndexes.find(([key]) => isExact4FieldLegacyKey(key));
  assert(
    !legacyDeclared,
    'Legacy 4-field index { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 } is ABSENT from schema',
    JSON.stringify(legacyDeclared)
  );

  // =========================================================================
  // Section 3: Reconciliation Logic Safeguards (Mocked Database, 0 Live Writes)
  // =========================================================================
  console.log(`\n--- Section 3: Reconciliation Logic Safeguards (Mocked Collection) ---`);

  // Test 3.1: Dry-run performs zero writes
  {
    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        { name: LEGACY_INDEX_NAME, key: { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }, unique: true },
      ],
      initialDocCount: 10,
    });
    const result = await runIndexReconciliation({
      collection: mock,
      isLive: false,
      logger: silentLogger,
    });
    assert(
      result.success === true && mock.calls.writes === 0 && mock.calls.createIndex.length === 0 && mock.calls.dropIndex.length === 0,
      'Dry-run mode performs ZERO database writes (0 createIndex, 0 dropIndex)',
      `writes: ${mock.calls.writes}`
    );
  }

  // Test 3.2: Duplicate key pre-check halts safely without creating index or dropping legacy index
  {
    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        { name: LEGACY_INDEX_NAME, key: { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }, unique: true },
      ],
      initialDocCount: 8,
      duplicates: [
        {
          _id: { sellerId: 's1', storeId: 'st1', marketplaceId: 'm1', sellerSku: 'sku1', environment: 'sandbox' },
          count: 2,
          docIds: ['id1', 'id2'],
        },
      ],
    });
    const result = await runIndexReconciliation({
      collection: mock,
      isLive: true,
      logger: silentLogger,
    });
    assert(
      result.success === false &&
        result.reason === 'DUPLICATE_KEYS_FOUND' &&
        mock.calls.writes === 0 &&
        mock.calls.dropIndex.length === 0,
      'Duplicate keys detected under 5-field tuple safely halts reconciliation before any writes',
      `result reason: ${result.reason}, writes: ${mock.calls.writes}`
    );
  }

  // Test 3.3: Replacement index mismatch guard (exists but unique: false)
  {
    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'misconfigured_5_field',
          key: { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 },
          unique: false, // MISCONFIGURED
        },
        { name: LEGACY_INDEX_NAME, key: { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }, unique: true },
      ],
      initialDocCount: 5,
    });
    const result = await runIndexReconciliation({
      collection: mock,
      isLive: true,
      logger: silentLogger,
    });
    assert(
      result.success === false &&
        result.reason === 'MISCONFIGURED_REPLACEMENT_INDEX' &&
        mock.calls.writes === 0 &&
        mock.calls.dropIndex.length === 0,
      'Replacement index existing with unique: false triggers mismatch guard and halts without drops',
      `reason: ${result.reason}`
    );
  }

  // Test 3.4: Order of operations: missing 5-field index is created & verified BEFORE dropping legacy index
  {
    let createCalledBeforeDrop = false;
    let verifiedBeforeDrop = false;

    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        { name: LEGACY_INDEX_NAME, key: { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }, unique: true },
      ],
      initialDocCount: 5,
    });

    const origDrop = mock.dropIndex;
    mock.dropIndex = async (name) => {
      createCalledBeforeDrop = mock.calls.createIndex.length === 1;
      const currentList = await mock.indexes();
      verifiedBeforeDrop = currentList.some((idx) => isExact5FieldKey(idx.key) && idx.unique === true);
      return origDrop(name);
    };

    const result = await runIndexReconciliation({
      collection: mock,
      isLive: true,
      logger: silentLogger,
    });

    assert(
      result.success === true &&
        createCalledBeforeDrop === true &&
        verifiedBeforeDrop === true &&
        mock.calls.dropIndex.includes(LEGACY_INDEX_NAME),
      'Order of operations enforced: 5-field index created and verified BEFORE legacy index is dropped',
      `createCalledBeforeDrop: ${createCalledBeforeDrop}, verifiedBeforeDrop: ${verifiedBeforeDrop}`
    );
  }

  // Test 3.5: Creation failure protects legacy index from being dropped
  {
    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        { name: LEGACY_INDEX_NAME, key: { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }, unique: true },
      ],
      initialDocCount: 5,
      createIndexError: new Error('Simulated index build lock error'),
    });

    const result = await runIndexReconciliation({
      collection: mock,
      isLive: true,
      logger: silentLogger,
    });

    assert(
      result.success === false &&
        result.reason === 'CREATE_INDEX_FAILED' &&
        mock.calls.dropIndex.length === 0,
      'Index creation failure cleanly aborts and never touches legacy index',
      `reason: ${result.reason}, dropCalls: ${mock.calls.dropIndex.length}`
    );
  }

  // Test 3.6: Specific legacy target matching: unrelated 4-field index is preserved
  {
    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'sellerId_1_storeId_1_marketplaceId_1_sellerSku_1_environment_1',
          key: { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 },
          unique: true,
        },
        { name: LEGACY_INDEX_NAME, key: { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }, unique: true },
        {
          name: 'unrelated_4_field_index',
          key: { sellerId: 1, marketplaceId: 1, status: 1, environment: 1 },
          unique: true,
        },
      ],
      initialDocCount: 5,
    });

    const result = await runIndexReconciliation({
      collection: mock,
      isLive: true,
      logger: silentLogger,
    });

    const finalIndexes = await mock.indexes();
    const unrelatedStillExists = finalIndexes.some((idx) => idx.name === 'unrelated_4_field_index');
    const legacyStillExists = finalIndexes.some((idx) => idx.name === LEGACY_INDEX_NAME);

    assert(
      result.success === true &&
        legacyStillExists === false &&
        unrelatedStillExists === true &&
        mock.calls.dropIndex.length === 1 &&
        mock.calls.dropIndex[0] === LEGACY_INDEX_NAME,
      'Specific targeting drops ONLY sellerId_1_marketplaceId_1_sellerSku_1_environment_1; preserves unrelated 4-field indexes',
      `dropped: ${JSON.stringify(mock.calls.dropIndex)}`
    );
  }

  // Test 3.7: Idempotence: legacy index already absent succeeds cleanly without errors
  {
    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'sellerId_1_storeId_1_marketplaceId_1_sellerSku_1_environment_1',
          key: { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 },
          unique: true,
        },
      ],
      initialDocCount: 5,
    });

    const result = await runIndexReconciliation({
      collection: mock,
      isLive: true,
      logger: silentLogger,
    });

    assert(
      result.success === true && result.legacyDropped === false && mock.calls.dropIndex.length === 0,
      'Reconciliation is idempotent: already-reconciled collection succeeds with zero drops',
      `legacyDropped: ${result.legacyDropped}`
    );
  }

  // Test 3.8: Document conservation: initial document count equals final document count
  {
    const mock = createMockCollection({
      initialIndexes: [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'sellerId_1_storeId_1_marketplaceId_1_sellerSku_1_environment_1',
          key: { sellerId: 1, storeId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 },
          unique: true,
        },
        { name: LEGACY_INDEX_NAME, key: { sellerId: 1, marketplaceId: 1, sellerSku: 1, environment: 1 }, unique: true },
      ],
      initialDocCount: 15,
    });

    const result = await runIndexReconciliation({
      collection: mock,
      isLive: true,
      logger: silentLogger,
    });

    assert(
      result.success === true && result.initialDocCount === result.finalDocCount && result.finalDocCount === 15,
      'Document conservation verified: collection document count preserved exactly throughout reconciliation',
      `initial: ${result.initialDocCount}, final: ${result.finalDocCount}`
    );
  }

  // =========================================================================
  // Section 4: Utility Safeguards
  // =========================================================================
  console.log(`\n--- Section 4: Utility & Masking Safeguards ---`);

  const sampleUri = 'mongodb+srv://admin_user:P%40ssw0rd123@cluster0.wvt6mt2.mongodb.net/ai_seller_management?retryWrites=true&w=majority';
  const masked = maskMongoUri(sampleUri);
  assert(
    !masked.includes('admin_user') && !masked.includes('P%40ssw0rd123') && masked.includes('//***:***@cluster0.wvt6mt2.mongodb.net'),
    'Credential masking removes username and password from connection URI',
    masked
  );

  // Final Summary
  console.log(`\n============================================================`);
  console.log(`=== TEST SUMMARY: ${passedTests} PASSED | ${failedTests} FAILED ===`);
  console.log(`============================================================\n`);

  if (failedTests > 0) {
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Unhandled test suite error:', err);
  process.exit(1);
});
