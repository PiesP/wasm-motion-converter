// SPDX-License-Identifier: MIT
// Copyright (c) 2026 PiesP

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test } from 'vite-plus/test';

import {
  LEGACY_WEBP_DEPLOYMENT,
  RETIRED_WEBP_CALLERS,
  RETIRED_WEBP_EXECUTABLES,
  RETIRED_WEBP_SHIM,
} from '../../scripts/test/retired-webp-assets.ts';
import { hasLegacyWebpInRetiredBuild } from '../../scripts/test/retired-webp-worker.ts';
import {
  assertPredecessorCacheSettlement,
  assertRemovalUpgradeEvidence,
  assertWorkerUpdateOutcome,
  hasLegacyWebpLoader,
  selectCachedRetiredExecutableKeys,
  selectGraceWorkerVersion,
  selectPipelineDependency,
  selectPredecessorAssetSet,
  softwareWebpInventory,
} from '../../validation/windows/offline-recovery.ts';
import { startStaticServer } from '../../validation/windows/profile.ts';

const prior = 'a'.repeat(64);
const current = 'b'.repeat(64);

const owned = { path: 'assets/owned-vp8-BKNGl6BO.wasm', size: 20, sha256: current };
const legacy = {
  path: 'assets/webp-wasm-DhoM6Y9t.wasm',
  size: 20,
  sha256: '4d438a73dfe550d608d6b89eee34ea9374d58d3ffa0355218766281fc9a76c22',
};
const demux = { path: 'assets/owned-demux-vJnqndga.wasm', size: 20, sha256: prior };

test('retirement origin rejects unverified caller bytes and records the requested aliases', async () => {
  const bundle = await mkdtemp(join(tmpdir(), 'wmc-retirement-origin-'));
  try {
    await mkdir(join(bundle, 'dist'));
    await writeFile(
      join(bundle, 'dist', '_headers'),
      "/*\n  Content-Security-Policy: default-src 'self'\n  Cross-Origin-Opener-Policy: same-origin\n  Cross-Origin-Embedder-Policy: require-corp\n"
    );
    const started = await startStaticServer(bundle, { recordRetirementOrigin: true });
    try {
      await mkdir(join(bundle, 'archive', 'assets'), { recursive: true });
      for (const caller of RETIRED_WEBP_CALLERS) {
        await writeFile(join(bundle, 'archive', caller.path), new Uint8Array(caller.size));
      }
      await assert.rejects(started.setArchivedOrigin('archive', RETIRED_WEBP_CALLERS), {
        name: 'AssertionError',
        expected: /^[0-9a-f]{64}$/,
      });
      assert.deepEqual(started.archivedOriginSnapshot(true).requests, []);
      const callerAlias = '/' + RETIRED_WEBP_CALLERS[0].path + '?known=1';
      const callerResponse = await fetch(started.url + callerAlias);
      assert.equal(callerResponse.status, 404);
      await callerResponse.text();
      const callers = started.archivedOriginSnapshot('callers');
      assert.equal(callers.requests.length, 1);
      assert.equal(callers.requests[0]?.target, callerAlias);
      assert.equal(callers.requests[0]?.disposition, 'finished');
      assert.deepEqual(started.archivedOriginSnapshot(true).requests, []);
      const expected = [];
      for (const [index, asset] of [RETIRED_WEBP_SHIM, ...LEGACY_WEBP_DEPLOYMENT.files].entries()) {
        const path = '/' + asset.path;
        const target = `${path}?offline-acceptance=retired-alias`;
        const response = await fetch(`${started.url}${target}`, {
          headers: { 'cache-control': 'no-cache' },
        });
        assert.equal(response.status, 404);
        await response.text();
        expected.push({
          sequence: index + 1,
          path,
          target,
          method: 'GET',
          distribution: 'dist',
          requestCacheControl: 'no-cache',
          status: 404,
          contentType: response.headers.get('content-type') ?? '',
          cacheControl: response.headers.get('cache-control') ?? '',
          disposition: 'finished',
        });
      }
      const all = started.archivedOriginSnapshot(true);
      assert.equal(all.overflow, false);
      assert.deepEqual(
        all.paths,
        expected.map(({ path }) => path)
      );
      assert.deepEqual(all.requests, expected);
      const original = started.archivedOriginSnapshot(false);
      assert.deepEqual(original.paths, all.paths.slice(1));
      assert.deepEqual(
        original.requests,
        expected.slice(1).map((row, index) => ({ ...row, sequence: index + 1 }))
      );
      assert.deepEqual(started.archivedOriginSnapshot('callers'), callers);
    } finally {
      await new Promise<void>((resolve, reject) => {
        started.server.closeIdleConnections();
        started.server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  } finally {
    await rm(bundle, { recursive: true, force: true });
  }
});

test('predecessor inventory distinguishes absent assets, exact shared files and stable paths', () => {
  const oldCss = { path: 'assets/index.D-kAC8Cr.css', size: 21, sha256: prior };
  const oldDocument = { path: 'index.html', size: 31, sha256: prior };
  const priorAssets = [...RETIRED_WEBP_CALLERS, oldCss, oldDocument, demux];
  const replacement = { path: 'assets/worker-s9R4x7Qm.js', size: 10, sha256: current };
  assert.deepEqual(selectPredecessorAssetSet(priorAssets, [demux, replacement]), {
    oldOnly: [...RETIRED_WEBP_CALLERS, oldCss],
    shared: [demux],
  });
  assert.throws(
    () => selectPredecessorAssetSet(priorAssets, [{ ...demux, sha256: current }]),
    /Shared hashed path changed digest/
  );
  assert.throws(
    () => selectPredecessorAssetSet([oldCss, oldCss], []),
    /Duplicate predecessor hashed path/
  );
  assert.throws(
    () => selectPredecessorAssetSet(priorAssets, [demux, demux]),
    /Duplicate current hashed path/
  );
});

test('retirement preserves every resident shared key, or the current entry for disjoint builds', () => {
  const main = { path: 'assets/index.ABCDEFGH.js', size: 318, sha256: current };
  const key = { ...main, path: '/' + main.path, search: '', cache: 'dropconvert-static-demo' };
  const html = { ...key, path: '/', size: 123, sha256: 'c'.repeat(64) };
  const build = { main, indexSha256: html.sha256 };
  const shared = {
    ...demux,
    path: '/' + demux.path,
    search: '?warm=1',
    cache: 'dropconvert-dynamic-demo',
  };
  type Snapshot = Parameters<typeof assertPredecessorCacheSettlement>[0];
  const snapshot: Snapshot = {
    cacheNames: [key.cache, shared.cache],
    oldKeys: [],
    sharedKeys: [],
    currentEntryKeys: [key],
    navigation: [html],
  };
  const overlap = selectPredecessorAssetSet([demux, legacy], [demux, main]);
  const withShared = { ...snapshot, sharedKeys: [shared] };
  assertPredecessorCacheSettlement(withShared, withShared, overlap, prior, build);
  assert.throws(
    () => assertPredecessorCacheSettlement(snapshot, snapshot, overlap, prior, build),
    /shared asset/
  );
  const both = { ...withShared, sharedKeys: [shared, { ...shared, search: '' }] };
  assert.throws(
    () => assertPredecessorCacheSettlement(withShared, both, overlap, prior, build),
    /changed or disappeared/
  );

  const disjoint = selectPredecessorAssetSet([...RETIRED_WEBP_CALLERS, legacy], [main, owned]);
  assert.deepEqual(disjoint.shared, []);
  const check = (after: Snapshot, before = snapshot) =>
    assertPredecessorCacheSettlement(after, before, disjoint, prior, build);
  check(snapshot);
  for (const fields of [
    { path: '/unrelated.js' },
    { cache: 'dropconvert-dynamic-demo' },
    { cache: 'dropconvert-static-stale' },
    { search: '?other' },
    { search: '?' },
    { size: key.size + 1 },
    { sha256: prior },
  ]) {
    const wrong = { ...snapshot, currentEntryKeys: [{ ...key, ...fields }] };
    assert.throws(() => check(wrong, wrong), /current entry/);
    assert.throws(() => check(wrong), /changed or disappeared/);
  }
  const missing = { ...snapshot, currentEntryKeys: [] };
  assert.throws(() => check(missing, missing), /current entry/);
  assert.throws(() => check(missing), /changed or disappeared/);
  assert.throws(() => check({ ...snapshot, oldKeys: [key] }), /archived-only key/);
  assert.throws(() => check({ ...snapshot, navigation: [] }), /offline shell/);
  const moved = { ...html, cache: 'dropconvert-static-stale' };
  assert.throws(() => check({ ...snapshot, navigation: [moved] }), /offline shell/);
  assert.throws(
    () => check({ ...snapshot, navigation: [html, { ...html, sha256: prior }] }),
    /archived document/
  );
});

test('software WebP inventory distinguishes legacy, retained legacy and owned-only builds', () => {
  assert.equal(softwareWebpInventory([legacy, demux]).family, 'wasm-webp');
  const transitional = softwareWebpInventory([legacy, owned, demux]);
  assert.equal(transitional.family, 'owned-vp8');
  assert.equal(transitional.ownedOnly, false);
  const removed = softwareWebpInventory([owned, demux]);
  assert.equal(removed.ownedOnly, true);
  assert.equal(removed.asset, owned);
});

test('unrelated WASM cannot substitute for VP8 or hide a duplicate or renamed legacy module', () => {
  assert.throws(() => softwareWebpInventory([demux]), /No inventoried software WebP/);
  assert.throws(
    () => softwareWebpInventory([owned, { ...owned, path: 'assets/other--abcdefgh.wasm' }]),
    /more than once/
  );
  const renamed = { ...legacy, path: 'assets/codec.abcdefgh.wasm' };
  const inventory = softwareWebpInventory([owned, renamed]);
  assert.equal(inventory.ownedOnly, false);
  assert.deepEqual(inventory.legacyExecutables, [renamed]);
});

test('retirement cache evidence retains canonical and query keys in the app cache only', () => {
  const cache = 'dropconvert-dynamic-v20261008-documents';
  const origin = 'http://127.0.0.1';
  const wasm = '/assets/webp-wasm-DhoM6Y9t.wasm';
  const shim = '/assets/__vite-browser-external-Cz17a1zo.js';
  const alias = '?offline-acceptance=retired-alias';
  assert.deepEqual(
    selectCachedRetiredExecutableKeys([
      { cache, request: origin + wasm },
      { cache, request: origin + wasm + alias },
      { cache, request: origin + shim + alias },
      { cache, request: origin + '/assets/owned-vp8-BKNGl6BO.wasm' },
      { cache: 'unrelated', request: origin + wasm },
    ]),
    [
      { cache, path: shim, search: alias },
      { cache, path: wasm, search: '' },
      { cache, path: wasm, search: alias },
    ]
  );
});

test('grace worker selection binds an activated running registration to both retained page targets', () => {
  const scriptURL = 'http://127.0.0.1/service-worker.js';
  const targets = ['old-result', 'old-conversion'];
  const candidate = {
    versionId: '42',
    registrationId: '15',
    scriptURL,
    status: 'activated',
    runningStatus: 'running',
    controlledClients: targets,
  };
  const wrong = { ...candidate, versionId: '32', registrationId: 'other' };
  const stopped = { ...candidate, runningStatus: 'stopped' };
  const orphan = { ...candidate, versionId: '41', controlledClients: [targets[0] ?? ''] };
  assert.equal(
    selectGraceWorkerVersion([wrong, orphan, stopped, candidate], '15', scriptURL, targets),
    candidate
  );
  assert.equal(
    selectGraceWorkerVersion([wrong, orphan, stopped], '15', scriptURL, targets),
    undefined
  );
  assert.equal(
    selectGraceWorkerVersion([candidate, { ...candidate }], '15', scriptURL, targets),
    undefined
  );
  assert.equal(
    selectGraceWorkerVersion([candidate], '15', scriptURL, [targets[0] ?? '', targets[0] ?? '']),
    undefined
  );
});

test('exclusive removal requires witnessed grace restart and all other upgrade evidence', () => {
  assert.throws(
    () => assertRemovalUpgradeEvidence(true, { ownedOnlyAfterUpgrade: true }),
    /restart evidence is missing/
  );
  assert.throws(
    () =>
      assertRemovalUpgradeEvidence(true, {
        ownedOnlyAfterUpgrade: true,
        graceWorkerRestart: {
          status: 'unverified',
          reason: 'ServiceWorker.stopWorker unavailable',
        },
      }),
    /restart unverified \(ServiceWorker\.stopWorker unavailable\)/
  );
  const passed = { status: 'passed' } as const;
  assert.throws(
    () =>
      assertRemovalUpgradeEvidence(true, {
        ownedOnlyAfterUpgrade: false,
        graceWorkerRestart: passed,
      }),
    /upgrade evidence is incomplete/
  );
  assert.doesNotThrow(() =>
    assertRemovalUpgradeEvidence(true, {
      ownedOnlyAfterUpgrade: true,
      graceWorkerRestart: passed,
    })
  );
  assert.doesNotThrow(() => assertRemovalUpgradeEvidence(false, { ownedOnlyAfterUpgrade: false }));
});

test('legacy runtime audit distinguishes module references and compiled loader markers from attribution', () => {
  assert.equal(hasLegacyWebpLoader(Buffer.from('import("./webp-wasm-ABCDEFGH.js")')), true);
  assert.equal(
    hasLegacyWebpLoader(Buffer.from('const deps=["assets/wasm-webp.Wg4Zhl1L.js"];')),
    true
  );
  assert.equal(
    hasLegacyWebpLoader(Buffer.from('const deps=["assets/owned-vp8.Wg4Zhl1L.wasm"];')),
    false
  );
  assert.equal(
    hasLegacyWebpLoader(Buffer.from('emscripten_resize_heap wasmMemory __wasm_call_ctors')),
    true
  );
  assert.equal(
    hasLegacyWebpLoader(Buffer.from('MIT; https://github.com/nieyuyao/webp-wasm')),
    false
  );
});

test('legacy scanner recognizes the exact Vite shim in emitted sibling and root references', () => {
  const name = RETIRED_WEBP_SHIM.path.slice('assets/'.length);
  for (const source of [
    `import{n as e}from\`./${name}\`;`,
    `load('./${name}?retired=1#alias')`,
    `new URL('/${RETIRED_WEBP_SHIM.path}#release',import.meta.url)`,
    `new URL('${name}',import.meta.url)`,
  ])
    assert.equal(hasLegacyWebpLoader(Buffer.from(source)), true, source);
  for (const source of [
    'import{n as e}from`./__vite-browser-external.leW0L_I9.js`;',
    `load('./prefix-${name}')`,
    `load('./${name}.map')`,
    `load('./${name}on')`,
    `load('./${name}/nested')`,
  ])
    assert.equal(hasLegacyWebpLoader(Buffer.from(source)), false, source);
});

test('only the exact emitted root may carry four inert archived executable identities', () => {
  const rows = RETIRED_WEBP_EXECUTABLES.map(
    ({ path, size, sha256 }) => `[\`/${path}\`,${size},\`${sha256}\`]`
  );
  const table = `[${rows.join(',')}]`;
  const projection = 'return row&&{size:row[1],sha256:row[2]}';
  const metadata = `var lookup=(()=>{let assets=${table};return pathname=>{
    let row=assets.find(([path])=>path===pathname);${projection}
  }})();`;
  const consumers = `function verify(url,length){return lookup(url.pathname)?.size===length}`;
  const candidates = {
    'loader reference after metadata': `${metadata}fetch('/${RETIRED_WEBP_SHIM.path}');${consumers}`,
    'direct path extraction': metadata.replace(projection, 'return fetch(row[0])') + consumers,
    'descriptor escapes lookup': metadata.replace(projection, 'return row') + consumers,
    'table escapes lookup': metadata.replace(projection, 'return assets') + consumers,
    'import with a computed specifier': `${metadata}${consumers}import(String.fromCharCode(47));`,
    'fifth row': metadata.replace(table, `[${rows.join(',')},${rows[0]}]`) + consumers,
    'changed QName': metadata.replace('wasm-webp.Wg4Zhl1L.js', 'wasm-webp.Wg4Zhl1X.js') + consumers,
    'changed projection': metadata.replace('size:row[1]', 'size:row[0]') + consumers,
    'changed comparator':
      metadata.replace('path===pathname', 'path.startsWith(pathname)') + consumers,
    'changed hash': metadata.replace(RETIRED_WEBP_SHIM.sha256, 'a'.repeat(64)) + consumers,
    'escaped literal': metadata.replace('wasm-webp', '\\x77asm-webp') + consumers,
    'comment in tuple': metadata.replace(',51996,', ',/* retained */ 51996,') + consumers,
    'unscoped table': `var assets=${table};${consumers}`,
    'malformed JavaScript': metadata + 'function broken(',
    'oversized worker': metadata + consumers + ' '.repeat(64 * 1024),
  };
  const valid = Buffer.from(metadata + consumers);
  const ordinary = { requireRetirementMetadata: false };
  const older = Buffer.from('self.addEventListener("fetch", () => {});');
  assert.equal(hasLegacyWebpLoader(valid), true);
  assert.equal(hasLegacyWebpInRetiredBuild('service-worker.js', valid), false);
  assert.equal(hasLegacyWebpInRetiredBuild('service-worker.js', valid, ordinary), false);
  assert.equal(hasLegacyWebpInRetiredBuild('service-worker.js', older, ordinary), false);
  assert.equal(hasLegacyWebpInRetiredBuild('service-worker.js', older), true);
  for (const path of ['assets/service-worker.js', './service-worker.js', '/service-worker.js']) {
    assert.equal(hasLegacyWebpInRetiredBuild(path, valid), true, path);
    assert.equal(hasLegacyWebpInRetiredBuild(path, valid, ordinary), true, path);
  }
  for (const [reason, source] of Object.entries(candidates))
    assert.equal(
      hasLegacyWebpInRetiredBuild('service-worker.js', Buffer.from(source)),
      true,
      reason
    );
  const modified = Buffer.from(candidates['direct path extraction']);
  assert.equal(hasLegacyWebpInRetiredBuild('service-worker.js', modified, ordinary), true);
  assert.equal(hasLegacyWebpInRetiredBuild('assets/app.js', Buffer.from('fetch("owned")')), false);
});

test('first-pipeline expectations preserve historical GIF preload and verify the owned demux family', () => {
  const gifenc = { ...legacy, path: 'assets/gifenc.abcdefgh.js' };
  const snapshot = { ...demux, path: 'assets/owned-demux-index-snapshot.C5u6Fa5D.js' };
  assert.deepEqual(selectPipelineDependency([gifenc]), { asset: gifenc, firstConversion: true });
  assert.deepEqual(selectPipelineDependency([snapshot]), {
    asset: snapshot,
    firstConversion: false,
  });
  assert.throws(() => selectPipelineDependency([owned, demux]), /one known first-pipeline preload/);
});

test('byte-identical update keeps both old tabs on their actual controllers', () => {
  assert.equal(
    assertWorkerUpdateOutcome(prior, prior, {
      resultControllerChanged: false,
      activeControllerChanged: false,
    }),
    'byte-identical-kept-controller'
  );
  assert.throws(
    () =>
      assertWorkerUpdateOutcome(prior, prior, {
        resultControllerChanged: false,
        activeControllerChanged: true,
      }),
    /Active conversion tab controller/
  );
  assert.throws(
    () =>
      assertWorkerUpdateOutcome(prior, prior, {
        resultControllerChanged: true,
        activeControllerChanged: false,
      }),
    /Retained result tab controller/
  );
});

test('changed worker must claim both old tabs', () => {
  assert.equal(
    assertWorkerUpdateOutcome(prior, current, {
      resultControllerChanged: true,
      activeControllerChanged: true,
    }),
    'changed-worker-claimed'
  );
  assert.throws(
    () =>
      assertWorkerUpdateOutcome(prior, current, {
        resultControllerChanged: false,
        activeControllerChanged: false,
      }),
    /Retained result tab controller/
  );
  assert.throws(
    () =>
      assertWorkerUpdateOutcome(prior, current, {
        resultControllerChanged: true,
        activeControllerChanged: false,
      }),
    /Active conversion tab controller/
  );
});
