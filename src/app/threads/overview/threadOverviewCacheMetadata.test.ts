import React from 'react';
import { act, create } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { MatrixClient, Room } from 'matrix-js-sdk';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import {
  applyThreadOverviewCachedMetadataUpdates,
  useThreadOverviewCachedMetadata,
  type ThreadOverviewCachedMetadataController,
} from './threadOverviewCacheMetadata';

const mx = new MatrixClient({ baseUrl: 'https://server', userId: '@alice:server' });
const makeRoom = (roomId: string) => new Room(roomId, mx, '@alice:server');

describe('useThreadOverviewCachedMetadata', () => {
  it('publishes one initial snapshot and clears metadata and attempts when the room changes', async () => {
    const firstRoom = makeRoom('!first:server');
    const snapshots: ThreadOverviewCachedMetadataController[] = [];
    const Harness = ({ room }: { room: Room }) => {
      snapshots.push(useThreadOverviewCachedMetadata(room, 'overview'));
      return null;
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Harness, { room: firstRoom }));
    });
    const first = snapshots.at(-1)!;
    expect(new Set(snapshots.map((snapshot) => snapshot.rows)).size).toBe(1);
    await act(async () => {
      first.applyUpdates([
        { rootId: '$root', root: { eventId: '$root', text: 'cached first room' }, activity: 42 },
      ]);
      first.compactRootPreviewAttemptCountsRef.current.set('$root', 1);
    });
    const populated = snapshots.at(-1)!;
    await act(async () => {
      renderer.update(React.createElement(Harness, { room: firstRoom }));
    });
    expect(snapshots.at(-1)).toBe(populated);
    expect(populated.rows.get('$root')?.root?.text).toBe('cached first room');
    expect(populated.compactRootPreviewAttemptCountsRef.current.get('$root')).toBe(1);
    await act(async () => {
      renderer.update(React.createElement(Harness, { room: makeRoom('!second:server') }));
    });
    const next = snapshots.at(-1)!;
    expect(next.rows.size).toBe(0);
    expect(next.compactRootPreviewAttemptCountsRef.current.size).toBe(0);
    await act(async () => renderer.unmount());
  });

  it('ignores metadata updates from work started before the trust change', async () => {
    const room = makeRoom('!trust:server');
    let current!: ThreadOverviewCachedMetadataController;
    const Harness = () => {
      current = useThreadOverviewCachedMetadata(room, 'overview');
      return null;
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Harness));
    });
    const untrusted = current;
    untrusted.compactRootPreviewAttemptCountsRef.current.set('$root', 2);
    untrusted.inheritedRootIdsRef.current.add('$root');
    try {
      await act(async () => {
        setKnownMindroomAgents(room.myUserId, new Set(['@helper:server']));
      });
      expect(current.compactRootPreviewAttemptCountsRef.current.size).toBe(0);
      expect(current.inheritedRootIdsRef.current.size).toBe(0);
      await act(async () => {
        untrusted.applyUpdates([
          { rootId: '$root', reply: { eventId: '$reply', text: 'old preview' } },
        ]);
      });
      expect(current.rows.size).toBe(0);
    } finally {
      await act(async () => renderer.unmount());
      setKnownMindroomAgents(room.myUserId, new Set());
    }
  });

  it('starts a room mounted again from what its last mount read, as on the way back from a thread', async () => {
    // Opening a thread unmounts the room's list. The cache's metadata (a reply the SDK has not
    // applied yet, a newer activity time) must not drop out for the first renders after going
    // back, or the cards sort without it and trade places again once the cache is read.
    const room = makeRoom('!back:server');
    let shown: ThreadOverviewCachedMetadataController | undefined;
    const Harness = () => {
      shown = useThreadOverviewCachedMetadata(room, 'overview');
      return null;
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Harness));
    });
    await act(async () => {
      shown?.applyUpdates([
        { rootId: '$root', activity: 42, reply: { eventId: '$reply', text: 'reply' } },
      ]);
    });
    await act(async () => renderer.unmount());

    let first: ThreadOverviewCachedMetadataController | undefined;
    const Again = () => {
      const metadata = useThreadOverviewCachedMetadata(room, 'overview');
      first ??= metadata;
      return null;
    };
    await act(async () => {
      renderer = create(React.createElement(Again));
    });
    expect(first?.rows.get('$root')?.activity).toBe(42);
    expect(first?.rows.get('$root')?.reply?.text).toBe('reply');
    // A room the list never showed starts empty.
    const otherRoom = makeRoom('!other:server');
    let other: ThreadOverviewCachedMetadataController | undefined;
    const Other = () => {
      other = useThreadOverviewCachedMetadata(otherRoom, 'overview');
      return null;
    };
    await act(async () => {
      renderer.update(React.createElement(Other));
    });
    expect(other?.rows.size).toBe(0);
    await act(async () => renderer.unmount());
  });

  it('discards a retained snapshot if trust changed while the room was unmounted', async () => {
    const room = makeRoom('!trust-remount:server');
    const snapshots: ThreadOverviewCachedMetadataController[] = [];
    const Harness = () => {
      snapshots.push(useThreadOverviewCachedMetadata(room, 'overview'));
      return null;
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Harness));
    });
    await act(async () => {
      snapshots
        .at(-1)
        ?.applyUpdates([{ rootId: '$root', reply: { eventId: '$reply', text: 'old preview' } }]);
    });
    await act(async () => renderer.unmount());
    snapshots.length = 0;

    try {
      setKnownMindroomAgents(room.myUserId, new Set(['@helper:server']));
      await act(async () => {
        renderer = create(React.createElement(Harness));
      });
      expect(snapshots[0]?.rows.size).toBe(0);
    } finally {
      await act(async () => renderer.unmount());
      setKnownMindroomAgents(room.myUserId, new Set());
    }
  });
});

describe('applyThreadOverviewCachedMetadataUpdates', () => {
  const room = makeRoom('!history:server');
  const apply = applyThreadOverviewCachedMetadataUpdates;
  const rootId = '$root';
  const root = { eventId: rootId, text: 'Draft' };
  const reply = { eventId: '$reply', text: 'Answer', ts: 15, senderId: '@writer:server' };
  const coverage = { eventCount: 3, relationSnapshotComplete: true, tailLoaded: true };

  it('keeps coverage and untouched observations, reusing equal rows and snapshots', () => {
    const rows = apply(room, new Map(), [
      { rootId, root, reply, activity: 15, messageCount: 3, coverage },
    ]);
    expect(apply(room, rows, [{ rootId, reply: { ...reply }, coverage: { ...coverage } }])).toBe(
      rows
    );
    const other = apply(room, rows, [{ rootId: '$other', activity: 20 }]);
    expect(other.get(rootId)).toBe(rows.get(rootId));
    const next = apply(room, rows, [
      { rootId, activity: 10, messageCount: 1 },
      { rootId, activity: 30 },
    ]);
    expect(next.get(rootId)).toEqual({ root, reply, activity: 30, messageCount: 3, coverage });
  });

  it.each([true, false])('uses event IDs to break edit ties (clear first: %s)', (first) => {
    const clear = { ...reply, edit: { eventId: '$clear', ts: 40 }, text: undefined };
    const old = { ...reply, edit: { eventId: '$before', ts: 40 } };
    const edits = first ? [clear, old] : [old, clear];
    const rows = apply(
      room,
      new Map(),
      edits.map((reply) => ({ rootId, reply }))
    );
    expect(rows.get(rootId)?.reply).toEqual(clear);
    // A different reply is ordered by activity, not by edit time.
    const newer = { ...reply, eventId: '$later', ts: 20, text: 'Thinking…' };
    expect(apply(room, rows, [{ rootId, reply: newer }]).get(rootId)?.reply).toEqual(newer);
  });

  it('rejects an edit by another sender and stops using a removed observation', () => {
    const edited = { ...reply, edit: { eventId: '$removed', ts: 20 } };
    const rows = apply(room, new Map(), [{ rootId, reply: edited }]);
    const foreign = { ...reply, senderId: '@other:server', edit: { eventId: '$bad', ts: 30 } };
    expect(apply(room, rows, [{ rootId, reply: foreign }])).toBe(rows);
    room.redactedBundledEdits.add('$removed');
    expect(apply(room, rows, [{ rootId, reply }]).get(rootId)?.reply).toEqual(reply);
  });
});
