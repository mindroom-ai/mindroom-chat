import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, extname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  calledIdentifierNames,
  memberAccesses,
  moduleDependencies,
  resolvedDependencies,
} from '../../../../test/architecture';

/**
 * ISSUE-207 P3.3 architecture guards. Anchor the post-strip boundary
 * so future edits cannot silently reintroduce dual-write:
 *
 *   1. `persistThreadEventCacheSnapshot`,
 *      `persistRoomEventCacheSnapshot`, and
 *      `persistThreadCacheFromRoomEventsSnapshot` (the three write
 *      entry points on `eventRepository`) are consumed ONLY by
 *      `engine/**` modules — no rendering-side consumer. The single
 *      allowlisted non-engine file is `eventRepository.ts` itself,
 *      which is where the functions are defined.
 *   2. `roomLiveRenderController` (the render-only successor to the
 *      pre-strip `roomLiveEventController`) does not import any
 *      persist entry point and does not import `cacheStore/` (the
 *      cache-write layer). Rendering owns paint, not persistence.
 *   3. Engine modules must not import from `RoomTimeline` —
 *      the engine is a client-level singleton and must not depend on
 *      the mounted room component.
 */

const thisDir = dirname(fileURLToPath(import.meta.url));
const engineRoot = dirname(thisDir); // src/app/event-store/engine
const treeRoot = dirname(dirname(engineRoot)); // src/app

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const st = statSync(abs);
    if (st.isDirectory()) {
      walk(abs, out);
    } else if (st.isFile()) {
      out.push(abs);
    }
  }
  return out;
};

const isProductionSourceFile = (path: string): boolean =>
  (path.endsWith('.ts') || path.endsWith('.tsx')) &&
  !path.endsWith('.test.ts') &&
  !path.endsWith('.test.tsx') &&
  !path.endsWith('.d.ts') &&
  !path.includes(`${'/__tests__/'}`) &&
  !path.includes(`${'/test-utils/'}`);

const engineModulePaths = () => walk(engineRoot).filter(isProductionSourceFile);
const tsFiles = () => walk(treeRoot).filter(isProductionSourceFile);

const PERSIST_ENTRY_POINT_NAMES = [
  'persistThreadEventCacheSnapshot',
  'persistRoomEventCacheSnapshot',
  'persistThreadCacheFromRoomEventsSnapshot',
];

describe('ISSUE-207 P3.3 engine boundary architecture', () => {
  it('persist entry points are consumed only by engine/** modules (allowlist: engine + eventRepository itself)', () => {
    const files = tsFiles();
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(treeRoot, file).replace(/\\/g, '/');
      if (rel.startsWith('event-store/engine/')) continue;
      if (rel === 'event-store/cache/eventRepository.ts') continue;
      const source = readFileSync(file, 'utf8');
      for (const name of PERSIST_ENTRY_POINT_NAMES) {
        if (source.includes(name)) {
          offenders.push(`${rel}: mentions ${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('roomLiveRenderController does not import any persist entry point and does not import cacheStore', () => {
    const renderControllerPath = join(treeRoot, 'timeline/roomLiveRenderController.ts');
    const source = readFileSync(renderControllerPath, 'utf8');
    for (const name of PERSIST_ENTRY_POINT_NAMES) {
      expect(source, `roomLiveRenderController must not import ${name}`).not.toContain(name);
    }
    // Any cache/db import path (the barrel or a module in it) is forbidden
    // — the render-only controller must not touch the cache-write layer.
    expect(source).not.toMatch(/from ['"][^'"]*\/cache\/db(?:['"/])/);
    // The two pre-strip persist controllers are gone; guard against
    // reintroducing them under any name.
    expect(source).not.toContain('threadCachePersistenceController');
    expect(source).not.toContain('roomCacheLifecycleController');
  });

  it('engine modules do not import RoomTimeline', () => {
    const files = engineModulePaths();
    const offenders: string[] = [];
    // Match only actual import statements — comment/docstring references
    // to the file are fine (the write-through file header cites the
    // pre-strip controller by name).
    const importRegex = /from\s+['"][^'"]*\/RoomTimeline['"]/;
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      if (importRegex.test(source)) {
        offenders.push(relative(treeRoot, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  // ISSUE-207 P5.1 Commit 2: `/relations` fetch boundary. The
  // engine-owned `fetchAllThreadRelations` helper is the ONLY page-
  // through-relations fetcher; the `mx.fetchRelations` boundary is
  // limited to the bounded SDK adapter and the explicitly scoped probes below.
  it('fetchAllThreadRelations is defined in engine/, and imported only within engine/**', () => {
    const files = tsFiles();
    const definers: string[] = [];
    const nonEngineImporters: string[] = [];
    for (const file of files) {
      const rel = relative(treeRoot, file).replace(/\\/g, '/');
      const source = readFileSync(file, 'utf8');
      if (source.includes('export async function fetchAllThreadRelations')) {
        definers.push(rel);
      }
      if (rel.startsWith('event-store/engine/')) continue;
      // Only match import statements, not comments.
      if (/from\s+['"][^'"]*['"];?\s*$/m.test(source)) {
        const importsFromEngine =
          /import\s+\{[^}]*fetchAllThreadRelations[^}]*\}\s+from\s+['"][^'"]*engine['"]/.test(
            source
          );
        if (importsFromEngine) {
          nonEngineImporters.push(rel);
        }
        // Non-engine files that import the symbol from
        // anywhere else trip the guard too.
        const importsFromNonEngine =
          /import\s+\{[^}]*fetchAllThreadRelations[^}]*\}\s+from\s+['"](?!.*engine)/.test(source);
        if (importsFromNonEngine) {
          nonEngineImporters.push(`${rel}: imports fetchAllThreadRelations from non-engine`);
        }
      }
    }
    expect(definers).toEqual(['event-store/engine/threadRelationsFetcher.ts']);
    // ISSUE-207 P5 review (greptile P1: dedup returns void):
    // `threadOverviewResumeController.ts` no longer imports
    // `fetchAllThreadRelations` directly — it routes through
    // `enqueueThreadBackfillJob` (via `threadContentPrefetch.ts`,
    // shared with the prewarm band) so the scheduler
    // `(roomId, threadId, 'thread-backfill')` key resolves to a
    // consistent `Promise<ThreadBackfillResult>` for every producer.
    // The thread-OPEN path no longer enqueues this kind at all — the
    // 2026-07-06 consolidation deleted its backfill leg. The
    // nonEngineImporters assertion below pins this ownership boundary.
    // No non-engine importers should remain.
    //
    // NOTE: `notifications/readReceipts.ts` uses `mx.fetchRelations`
    // directly with a `RelationType.Thread` limit-1 receipt probe —
    // that's receipts-domain, not thread-history backfill, and does
    // NOT import `fetchAllThreadRelations`. Excluded from this guard
    // by scope: the guard checks for `fetchAllThreadRelations`
    // specifically.
    expect(nonEngineImporters).toEqual([]);
  });

  it('limits relation requests outside the engine to named SDK adapters and probes', () => {
    // Parse only the files that name a relations call: parsing all of src/app is slow.
    const files = tsFiles().filter((file) => readFileSync(file, 'utf8').includes('Relations'));
    const perFileCounts: Record<string, number> = {};
    for (const file of files) {
      const rel = relative(treeRoot, file).replace(/\\/g, '/');
      // The engine owns relation paging (the fetchAllThreadRelations guard above).
      if (rel.startsWith('event-store/engine/')) continue;
      const matches = memberAccesses(file).filter(
        (access) => access.name === 'fetchRelations' && access.kind === 'call'
      );
      if (matches.length > 0) perFileCounts[rel] = matches.length;
    }
    const linkHistory = 'event-store/thread-links/threadLinkHistory.ts';
    expect(perFileCounts).toEqual({
      'event-store/sdk/threadBootstrapSdk.ts': 1,
      // One m.reference page for explicit link markers, not thread-reply paging.
      [linkHistory]: 1,
      // At most three pages to recover an encrypted mention, detached from thread history.
      'matrix/client/threadMentionRecovery.ts': 1,
      // The receipts limit-1 probe noted in the fetchAllThreadRelations guard above.
      'notifications/readReceipts.ts': 1,
      // Jump to Time in a thread: a lookup of one reply by time, which pages back only until a
      // reply is older than the time and keeps no events; not thread-history backfill.
      'timeline/jump-to-time/findEventAtTime.ts': 1,
    });
    expect(readFileSync(join(treeRoot, linkHistory), 'utf8')).toMatch(
      /\bfetchRelations\(\s*room\.roomId,\s*threadId,\s*RelationType\.Reference,/
    );
    const callers: Record<string, number> = {};
    for (const file of files) {
      const rel = relative(treeRoot, file).replace(/\\/g, '/');
      if (rel === 'event-store/sdk/threadBootstrapSdk.ts') continue;
      const matches = calledIdentifierNames(file).filter(
        (name) => name === 'fetchThreadBootstrapRelations'
      );
      if (matches.length > 0) callers[rel] = matches.length;
    }
    expect(callers).toEqual({ 'threads/open/threadOpenSdkBootstrap.ts': 2 });
  });

  it('keeps brittle timeline SDK mutations out of the previous controllers', () => {
    for (const name of ['roomCacheHydrationController', 'roomPaginationCommandController']) {
      const path = join(treeRoot, 'timeline', `${name}.ts`);
      const accessedMembers = memberAccesses(path).map((access) => access.name);
      const forbiddenCalls = new Set([
        'addLiveEvents',
        'addEventsToTimeline',
        'partitionThreadedEvents',
        'processAggregatedTimelineEvents',
        'processThreadRoots',
      ]);
      expect(accessedMembers.filter((name) => forbiddenCalls.has(name))).toEqual([]);
      const source = readFileSync(path, 'utf8');
      expect(source).not.toMatch(
        /\b(?:hydrateCachedEvents|reconcileRelationEventsWithAggregation|decryptAllTimelineEvent)\(/
      );
    }
    const forbiddenAccesses = new Set([
      'createThread',
      'addEvents',
      'fetchRelations',
      'initialEventsFetched',
      'replayEvents',
    ]);
    expect(
      memberAccesses(join(treeRoot, 'threads/open/threadOpenSdkBootstrap.ts')).filter((access) =>
        forbiddenAccesses.has(access.name)
      )
    ).toEqual([]);
  });

  it('keeps the SDK compatibility modules free of UI and data-layer ownership', () => {
    for (const name of ['roomTimelineSdk', 'threadBootstrapSdk']) {
      const path = join(treeRoot, 'event-store/sdk', `${name}.ts`);
      const forbidden = moduleDependencies(path)
        .map((dependency) => dependency.specifier)
        .filter((specifier) =>
          /(?:react|jotai|Controller|cacheStore|cache\/db|eventRepository|cacheProbe|timelineDebug|engine)/.test(
            specifier
          )
        );
      expect(forbidden).toEqual([]);
    }
  });
});

/**
 * Engine framework-agnostic boundary.
 *
 * The engine is domain logic layered over matrix-js-sdk. It must stay
 * React-free so it can be reasoned about — and one day lifted into a
 * standalone package — independent of the app's render tree. These guards
 * pin that property so a stray `useEffect` or a sideways import into the
 * render/adapter layer fails CI instead of silently coupling the engine
 * to the UI.
 *
 * The SOLE allowed React seam is `engineContext.tsx`, the thin
 * Provider/hook wrapper that hands the singleton engine to the tree.
 * The engine may still reach DOWN to pure, React-free primitives/types
 * that happen to live under `threads/` (cacheStore, cacheProbe,
 * eventRepository, eventCacheEditUtils, timelineDebug, preloadSettings,
 * types) — those are the cache layer, not the render layer. What it must
 * not do is reach SIDEWAYS into `threads/*Controller*` hooks or `.tsx`
 * components. `HydratedThreadCachePage` was moved to `threads/types.ts`
 * exactly so the reconciler stopped importing the
 * `threadOpenCacheController` hook module for its type.
 */
describe('engine framework-agnostic boundary (library-extraction guard)', () => {
  const REACT_SEAM_ALLOWLIST = ['engineContext.tsx'];

  const isReactSpecifier = (spec: string): boolean =>
    spec === 'react' ||
    spec === 'react-dom' ||
    spec.startsWith('react/') ||
    spec.startsWith('react-dom/');

  const engineReactImporters = (): string[] => {
    const importers: string[] = [];
    for (const file of engineModulePaths()) {
      const rel = relative(engineRoot, file).replace(/\\/g, '/');
      if (moduleDependencies(file).some(({ specifier }) => isReactSpecifier(specifier))) {
        importers.push(rel);
      }
    }
    return importers;
  };

  it('no engine/** module imports react except the engineContext.tsx seam', () => {
    const offenders = engineReactImporters().filter((rel) => !REACT_SEAM_ALLOWLIST.includes(rel));
    expect(offenders).toEqual([]);
  });

  it('engineContext.tsx is the only engine react seam (allowlist stays intentional)', () => {
    // If the engine ever legitimately needs a second React seam, add it
    // to REACT_SEAM_ALLOWLIST deliberately — do not let one appear by
    // accident. Equality (not subset) keeps the allowlist honest.
    expect(engineReactImporters()).toEqual(REACT_SEAM_ALLOWLIST);
  });

  it('no engine/** module imports a React adapter (a .tsx component or a *Controller*/*View* hook)', () => {
    // Engine may reach DOWN to pure primitives/types under threads/
    // (cacheStore, cacheProbe, eventRepository, eventCacheEditUtils,
    // timelineDebug, preloadSettings, types) — but never SIDEWAYS into
    // the render/adapter layer. We resolve each relative import to its
    // real file: a `.tsx` target is a component; a basename ending in
    // Controller/View is an adapter hook (these are `.ts` files in this
    // repo, so name — not extension — is the signal).
    const adapterName = /(?:Controller|View)$/;
    const offenders: string[] = [];
    for (const file of engineModulePaths()) {
      const rel = relative(engineRoot, file).replace(/\\/g, '/');
      for (const resolved of resolvedDependencies(file)) {
        // The barrel (index.ts) legitimately re-exports the Provider/hook
        // from the engineContext.tsx seam — allow importing that one
        // allowlisted `.tsx`, forbid every other component.
        const resolvedRel = resolved
          ? relative(engineRoot, resolved).replace(/\\/g, '/')
          : undefined;
        const isSeam = resolvedRel !== undefined && REACT_SEAM_ALLOWLIST.includes(resolvedRel);
        const specBase = basename(resolved, extname(resolved));
        const isTsxComponent = (resolved?.endsWith('.tsx') ?? false) && !isSeam;
        const isAdapterHook = adapterName.test(specBase);
        if (isTsxComponent || isAdapterHook) {
          offenders.push(`${rel}: imports ${relative(treeRoot, resolved)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
