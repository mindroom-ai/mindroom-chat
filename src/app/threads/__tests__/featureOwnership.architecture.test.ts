import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_ROOT,
  appFile,
  appRelativePath,
  findDependencyCycles,
  type MemberAccess,
  memberAccesses,
  moduleSpecifiers,
  parseSourceFile,
  pathExists,
  resolvedDependencies,
  walkProductionSources,
} from '../../../test/architecture';

const THREAD_TIMELINE = appFile('timeline/ThreadTimeline.tsx');
const ROOM_SURFACE = appFile('timeline/RoomSurface.tsx');
const TIMELINE_SURFACES = [
  appFile('timeline/RoomTimeline.tsx'),
  THREAD_TIMELINE,
  ROOM_SURFACE,
  appFile('timeline/CompactRoomSurface.tsx'),
  appFile('timeline/RoomRowsTimeline.tsx'),
  appFile('timeline/TimelineViewport.tsx'),
  appFile('timeline/timelineLiveEnd.ts'),
  appFile('timeline/timelineListShrink.ts'),
];
const THREAD_SESSION = appFile('threads/open/useThreadSession.ts');
const THREAD_PAGINATION = appFile('threads/open/useThreadPagination.ts');
const THREAD_VIEWPORT = appFile('timeline/useThreadPrependViewport.ts');
const THREAD_LIFECYCLE_INSTALLER = appFile('threads/open/threadOpenLifecycleController.ts');
const THREAD_SEED_SCHEDULER = appFile('threads/open/threadSeedPrewarmController.ts');
const ROOM_SDK_OWNER = appFile('event-store/sdk/roomTimelineSdk.ts');
const THREAD_SDK_OWNER = appFile('event-store/sdk/threadBootstrapSdk.ts');

const fixtureDirectories: string[] = [];
const createFixtureDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'guards-ownership-'));
  fixtureDirectories.push(directory);
  return directory;
};

afterEach(() => {
  fixtureDirectories.splice(0).forEach((directory) => rmSync(directory, { recursive: true }));
});

const dependencyViolations = (path: string, forbidden: ReadonlySet<string>): string[] =>
  [...resolvedDependencies(path)].filter((dependency) => forbidden.has(dependency));

type OwnershipEntry = { file: string; accesses: MemberAccess[] };

const memberOwnership = (files: string[]) => {
  const threadState: OwnershipEntry[] = [];
  const roomOperations: OwnershipEntry[] = [];
  const timelineInsertion: OwnershipEntry[] = [];
  for (const file of files) {
    const accesses = memberAccesses(file);
    const record = (group: OwnershipEntry[], names: string[]) => {
      const matches = accesses.filter((access) => names.includes(access.name));
      if (matches.length > 0) group.push({ file: appRelativePath(file), accesses: matches });
    };
    record(threadState, ['initialEventsFetched', 'replayEvents']);
    record(roomOperations, [
      'addLiveEvents',
      'partitionThreadedEvents',
      'processAggregatedTimelineEvents',
      'processThreadRoots',
    ]);
    record(timelineInsertion, ['addEventsToTimeline']);
  }
  return { threadState, roomOperations, timelineInsertion };
};

describe('feature ownership architecture', () => {
  // It walks every production source file too: 5.08 s in a full CI run, over Vitest's 5 s default,
  // so the same 16 s budget as the ownership test below.
  it('keeps the complete MindRoom runtime dependency graph acyclic', () => {
    const cycles = findDependencyCycles(walkProductionSources(APP_ROOT));
    // The one cycle, each file listed once: emoji/emojiData.ts loads emoji/emoji.ts on first use
    // with import(), and emoji.ts hands its tables back through provideEmojiData, whoever loaded it.
    expect(cycles.map((cycle) => [...new Set(cycle.map(appRelativePath))].sort())).toEqual([
      ['emoji/emoji.ts', 'emoji/emojiData.ts'],
    ]);
  }, 16_000);

  it('keeps raw standalone discovery out of the All and Space list lifecycles', () => {
    const owner = appFile('threads/all/standaloneThreadEntries.ts');
    const violations = walkProductionSources(APP_ROOT).flatMap((file) => {
      if (file === owner) return [];
      const source = parseSourceFile(file);
      // Reject named imports, re-exports, aliases and namespace accesses, including computed names.
      const raw = new Set(['scanStandaloneThreadEntries', 'scanUnretainedStandaloneRoom']);
      let usesRawScan = false;
      const visit = (node: ts.Node) => {
        if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && raw.has(node.text))
          usesRawScan = true;
        ts.forEachChild(node, visit);
      };
      visit(source);
      return usesRawScan ? [appRelativePath(file)] : [];
    });
    expect(violations).toEqual([]);

    // Projection may validate a listed root by ID, but the screen and checkpoint adapters
    // cannot replace demand with a timeline walk.
    for (const file of [
      'threads/all/useAllThreadsRooms.ts',
      'threads/all/useAllThreadsController.ts',
      'threads/all/useAllThreadsCheckpoint.ts',
      'threads/all/AllThreadsView.tsx',
      'threads/all/AllThreadsList.tsx',
      'shell/AllThreadsStage.tsx',
    ]) {
      const enumeration =
        /^(?:getEvents|getLiveTimeline|getLinkedTimelines|getTimelines|getTimelineForEvent|timeline)$/;
      expect(
        memberAccesses(appFile(file)).filter(({ name }) => enumeration.test(name)),
        file
      ).toEqual([]);
    }
    expect(
      moduleSpecifiers(owner).filter((name) =>
        /^(?:react(?:-|\/|$)|jotai|react-dom)|(?:^|\/)(?:navigation|routes|ui|shell|dom)(?:\/|$)|scroll/i.test(
          name
        )
      )
    ).toEqual([]);
    const globals =
      /^(?:window|document|HTMLElement|Element|Node|MutationObserver|ResizeObserver)$/;
    const domReferences: string[] = [];
    const checkDOM = (node: ts.Node) => {
      if (ts.isIdentifier(node) && globals.test(node.text)) domReferences.push(node.text);
      ts.forEachChild(node, checkDOM);
    };
    checkDOM(parseSourceFile(owner));
    expect(domReferences).toEqual([]);
  }, 16_000);

  it('requires every reviewed owner and makes parent composition explicit', () => {
    const owners = [
      THREAD_SESSION,
      THREAD_PAGINATION,
      THREAD_VIEWPORT,
      THREAD_LIFECYCLE_INSTALLER,
      THREAD_SEED_SCHEDULER,
      ROOM_SDK_OWNER,
      THREAD_SDK_OWNER,
    ];
    expect(owners.filter((path) => !pathExists(path))).toEqual([]);

    const threadTimelineDependencies = resolvedDependencies(THREAD_TIMELINE, {
      includeTypeOnly: false,
    });
    expect([...threadTimelineDependencies]).toEqual(
      expect.arrayContaining([
        THREAD_SESSION,
        THREAD_PAGINATION,
        THREAD_VIEWPORT,
        THREAD_LIFECYCLE_INSTALLER,
      ])
    );
    expect([...resolvedDependencies(ROOM_SURFACE, { includeTypeOnly: false })]).toContain(
      THREAD_SEED_SCHEDULER
    );
  });

  it('does not accept a type-only edge as runtime owner consumption', () => {
    const directory = createFixtureDirectory();
    const owner = join(directory, 'owner.ts');
    const consumer = join(directory, 'consumer.ts');
    writeFileSync(owner, 'export type Owner = string;');
    writeFileSync(consumer, "import type { Owner } from './owner';");

    expect(resolvedDependencies(consumer)).toContain(owner);
    expect(resolvedDependencies(consumer, { includeTypeOnly: false })).not.toContain(owner);
  });

  it('detects a forbidden import fixture and keeps migrated thread internals behind session owners', () => {
    const directory = createFixtureDirectory();
    const owner = join(directory, 'owner.ts');
    const violator = join(directory, 'violator.ts');
    writeFileSync(owner, 'export const owner = true;');
    writeFileSync(violator, "import './owner';");
    expect(dependencyViolations(violator, new Set([owner]))).toEqual([owner]);

    const forbiddenParentDependencies = new Set([
      appFile('threads/open/threadOpenCacheController.ts'),
      appFile('threads/open/threadOpenCacheFirst.ts'),
      appFile('threads/open/threadOpenSdkBootstrap.ts'),
      appFile('threads/open/threadOpenTargetEvent.ts'),
      appFile('threads/open/threadOpenSeedController.ts'),
      THREAD_SDK_OWNER,
    ]);
    for (const surface of TIMELINE_SURFACES) {
      expect(
        [...resolvedDependencies(surface, { includeTypeOnly: false })].filter((dependency) =>
          forbiddenParentDependencies.has(dependency)
        )
      ).toEqual([]);
    }

    const forbiddenSessionDependencies = new Set(
      walkProductionSources(appFile('timeline/message-rendering')).concat(TIMELINE_SURFACES)
    );
    expect(dependencyViolations(THREAD_SESSION, forbiddenSessionDependencies)).toEqual([]);
    expect(dependencyViolations(THREAD_PAGINATION, forbiddenSessionDependencies)).toEqual([]);

    const engineDependencies = walkProductionSources(appFile('event-store/engine')).flatMap(
      (file) => [...resolvedDependencies(file)]
    );
    expect(engineDependencies).not.toContain(THREAD_SESSION);
    expect(engineDependencies).not.toContain(THREAD_PAGINATION);
  });

  // The full-app scan needs headroom above Vitest's 5 s default on shared runners.
  it('detects dot and bracket ownership violations and confines brittle SDK operations', () => {
    const directory = createFixtureDirectory();
    const violator = join(directory, 'violator.ts');
    writeFileSync(
      violator,
      "thread.initialEventsFetched = true; thread['replayEvents'] = null; room['addLiveEvents']([]);"
    );
    const fixture = memberOwnership([violator]);
    expect(fixture.threadState).toEqual([
      {
        file: appRelativePath(violator),
        accesses: [
          { name: 'initialEventsFetched', kind: 'write' },
          { name: 'replayEvents', kind: 'write' },
        ],
      },
    ]);
    expect(fixture.roomOperations).toEqual([
      { file: appRelativePath(violator), accesses: [{ name: 'addLiveEvents', kind: 'call' }] },
    ]);
    expect(fixture.timelineInsertion).toEqual([]);

    const { threadState, roomOperations, timelineInsertion } = memberOwnership(
      walkProductionSources(APP_ROOT)
    );
    expect(threadState).toEqual([
      {
        file: 'event-store/sdk/threadBootstrapSdk.ts',
        accesses: [
          { name: 'initialEventsFetched', kind: 'read' },
          { name: 'initialEventsFetched', kind: 'write' },
          { name: 'replayEvents', kind: 'write' },
        ],
      },
      // The client's fixes for unopened threads (matrix/client/) read this state and never write it.
      {
        file: 'matrix/client/threadListGaps.ts',
        accesses: [{ name: 'initialEventsFetched', kind: 'read' }],
      },
      {
        file: 'matrix/client/threadReplyCounts.ts',
        accesses: [{ name: 'initialEventsFetched', kind: 'read' }],
      },
      {
        file: 'matrix/client/unopenedThreadEdits.ts',
        accesses: [
          { name: 'replayEvents', kind: 'read' },
          { name: 'initialEventsFetched', kind: 'read' },
          { name: 'replayEvents', kind: 'read' },
          { name: 'initialEventsFetched', kind: 'read' },
          { name: 'initialEventsFetched', kind: 'read' },
        ],
      },
    ]);
    expect(roomOperations.map((entry) => entry.file)).toEqual([
      'event-store/sdk/roomHistoryPageSdk.ts',
      'event-store/sdk/roomTimelineSdk.ts',
    ]);
    expect(timelineInsertion.map((entry) => entry.file)).toEqual([
      'event-store/sdk/roomHistoryPageSdk.ts',
      'event-store/sdk/roomTimelineSdk.ts',
      'event-store/sdk/threadBootstrapSdk.ts',
    ]);
  }, 16_000);
});
