import { describe, expect, it, vi } from 'vitest';
import type { MatrixClient } from 'matrix-js-sdk';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { commitSidebarReorder } from '../../spaces/sidebarReorder';
import {
  getPinnedSidebarItems,
  pinSpaceToSidebar,
  type SidebarFolder,
} from '../../navigation/sidebarSpaces';

const ALPHA = '!alpha:example.org';
const BRAVO = '!bravo:example.org';
const CHARLIE = '!charlie:example.org';
const DELTA = '!delta:example.org';

const makeMatrixClient = (sidebar: unknown): MatrixClient =>
  ({
    getAccountData: vi.fn(() => ({
      getContent: () => ({
        existing: true,
        sidebar,
      }),
    })),
    setAccountData: vi.fn(async () => ({})),
  }) as unknown as MatrixClient;

const joined = (...ids: string[]) => {
  const set = new Set(ids);
  return (roomId: string) => set.has(roomId);
};

describe('SpaceTabs sidebar reorder persistence', () => {
  it('writes io.mindroom.spaces account data for plain top-level space reorders', () => {
    const mx = makeMatrixClient([ALPHA, BRAVO]);

    const result = commitSidebarReorder({
      mx,
      savedItems: [ALPHA, BRAVO],
      item: ALPHA,
      containerItem: BRAVO,
      instructionType: 'reorder-below',
    });

    expect(result.items).toEqual([BRAVO, ALPHA]);
    expect(result.changed).toBe(true);
    expect(result.save).toBeDefined();
    expect(mx.setAccountData).toHaveBeenCalledWith(AccountDataEvent.MindroomSpaces, {
      existing: true,
      sidebar: [BRAVO, ALPHA],
    });
  });

  it('writes io.mindroom.spaces account data for top-level folder reorders', () => {
    const folder: SidebarFolder = { id: 'folder-1', content: [ALPHA] };
    const mx = makeMatrixClient([folder, BRAVO]);

    const result = commitSidebarReorder({
      mx,
      savedItems: [folder, BRAVO],
      item: { folder },
      containerItem: BRAVO,
      instructionType: 'reorder-below',
    });

    expect(result.items).toEqual([BRAVO, folder]);
    expect(result.changed).toBe(true);
    expect(mx.setAccountData).toHaveBeenCalledWith(AccountDataEvent.MindroomSpaces, {
      existing: true,
      sidebar: [BRAVO, folder],
    });
  });

  it('writes io.mindroom.spaces account data for in-folder content reorders', () => {
    const folder: SidebarFolder = { id: 'folder-1', content: [ALPHA, BRAVO] };
    const mx = makeMatrixClient([folder, CHARLIE]);

    const result = commitSidebarReorder({
      mx,
      savedItems: [folder, CHARLIE],
      item: { folder, spaceId: ALPHA },
      containerItem: { folder, spaceId: BRAVO },
      instructionType: 'reorder-below',
    });

    const expected = [{ id: 'folder-1', content: [BRAVO, ALPHA] }, CHARLIE];
    expect(result.items).toEqual(expected);
    expect(result.changed).toBe(true);
    expect(mx.setAccountData).toHaveBeenCalledWith(AccountDataEvent.MindroomSpaces, {
      existing: true,
      sidebar: expected,
    });
  });

  it('writes io.mindroom.spaces account data and notifies onEmptyFolder when ungrouping the last space', () => {
    const folder: SidebarFolder = { id: 'folder-1', content: [ALPHA] };
    const mx = makeMatrixClient([folder, BRAVO]);
    const onEmptyFolder = vi.fn();

    const result = commitSidebarReorder({
      mx,
      savedItems: [folder, BRAVO],
      item: { folder, spaceId: ALPHA },
      containerItem: BRAVO,
      instructionType: 'reorder-below',
      onEmptyFolder,
    });

    expect(result.items).toEqual([BRAVO, ALPHA]);
    expect(result.changed).toBe(true);
    expect(onEmptyFolder).toHaveBeenCalledWith('folder-1');
    expect(mx.setAccountData).toHaveBeenCalledWith(AccountDataEvent.MindroomSpaces, {
      existing: true,
      sidebar: [BRAVO, ALPHA],
    });
  });

  it('round-trips plain reorders, dragging a folder below the lowest space, and dragging the lowest space above the folder', () => {
    const isJoinedSpace = joined(ALPHA, BRAVO, CHARLIE);
    const mx = makeMatrixClient([ALPHA, BRAVO, CHARLIE]);

    // Plain-space reorder: move Charlie above Alpha.
    const afterPlain = commitSidebarReorder({
      mx,
      savedItems: [ALPHA, BRAVO, CHARLIE],
      item: CHARLIE,
      containerItem: ALPHA,
      instructionType: 'reorder-above',
    });
    expect(getPinnedSidebarItems({ saved: afterPlain.items, isJoinedSpace })).toEqual([
      CHARLIE,
      ALPHA,
      BRAVO,
    ]);

    // Group Alpha onto Charlie into a folder, leaving Bravo as the lowest standalone space.
    const afterGroup = commitSidebarReorder({
      mx,
      savedItems: afterPlain.items,
      item: ALPHA,
      containerItem: CHARLIE,
      instructionType: 'make-child',
    });
    const folder = afterGroup.items[0];
    expect(folder && typeof folder !== 'string' ? folder.content : undefined).toEqual([
      CHARLIE,
      ALPHA,
    ]);
    if (!folder || typeof folder === 'string') throw new Error('Expected created folder');
    expect(getPinnedSidebarItems({ saved: afterGroup.items, isJoinedSpace })).toEqual([
      folder,
      BRAVO,
    ]);

    // Drag the folder below the lowest space.
    const afterFolderBelow = commitSidebarReorder({
      mx,
      savedItems: afterGroup.items,
      item: { folder },
      containerItem: BRAVO,
      instructionType: 'reorder-below',
    });
    expect(getPinnedSidebarItems({ saved: afterFolderBelow.items, isJoinedSpace })).toEqual([
      BRAVO,
      folder,
    ]);

    // Move the folder back to the top, then drag the lowest space above the folder.
    const afterFolderAbove = commitSidebarReorder({
      mx,
      savedItems: afterFolderBelow.items,
      item: { folder },
      containerItem: BRAVO,
      instructionType: 'reorder-above',
    });
    expect(getPinnedSidebarItems({ saved: afterFolderAbove.items, isJoinedSpace })).toEqual([
      folder,
      BRAVO,
    ]);

    const afterSpaceAbove = commitSidebarReorder({
      mx,
      savedItems: afterFolderAbove.items,
      item: BRAVO,
      containerItem: { folder },
      instructionType: 'reorder-above',
    });
    expect(getPinnedSidebarItems({ saved: afterSpaceAbove.items, isJoinedSpace })).toEqual([
      BRAVO,
      folder,
    ]);
  });

  it('preserves unjoined spaces in saved data when dragging a folder below the lowest joined space', () => {
    const folder: SidebarFolder = { id: 'folder-1', content: [ALPHA, BRAVO] };
    const saved = [folder, CHARLIE, DELTA];
    const isJoinedSpace = joined(ALPHA, BRAVO, CHARLIE);
    const mx = makeMatrixClient(saved);

    const result = commitSidebarReorder({
      mx,
      savedItems: saved,
      item: { folder },
      containerItem: CHARLIE,
      instructionType: 'reorder-below',
    });

    expect(result.changed).toBe(true);
    expect(result.items).toEqual([CHARLIE, folder, DELTA]);
    expect(mx.setAccountData).toHaveBeenCalledWith(AccountDataEvent.MindroomSpaces, {
      existing: true,
      sidebar: [CHARLIE, folder, DELTA],
    });
    expect(getPinnedSidebarItems({ saved: result.items, isJoinedSpace })).toEqual([
      CHARLIE,
      folder,
    ]);
  });

  it('returns changed: false without writing account data on a no-op drag', () => {
    const mx = makeMatrixClient([ALPHA, BRAVO]);
    const onEmptyFolder = vi.fn();

    const result = commitSidebarReorder({
      mx,
      savedItems: [ALPHA, BRAVO],
      item: ALPHA,
      containerItem: BRAVO,
      instructionType: 'reorder-above',
      onEmptyFolder,
    });

    expect(result).toEqual({ items: [ALPHA, BRAVO], changed: false });
    expect(mx.setAccountData).not.toHaveBeenCalled();
    expect(onEmptyFolder).not.toHaveBeenCalled();
  });

  it('cannot reorder an unpinned space or use it as a target', () => {
    const savedItems = [ALPHA, BRAVO];
    const mx = makeMatrixClient(savedItems);
    for (const [item, containerItem] of [
      [CHARLIE, ALPHA],
      [BRAVO, CHARLIE],
    ] as const) {
      expect(
        commitSidebarReorder({
          mx,
          savedItems,
          item,
          containerItem,
          instructionType: 'reorder-above',
        })
      ).toEqual({ items: savedItems, changed: false });
    }
    expect(mx.setAccountData).not.toHaveBeenCalled();
  });

  it('treats dropping a sole space inside a folder onto its own folder header as make-child as a no-op', () => {
    const folder: SidebarFolder = { id: 'folder-1', content: [ALPHA] };
    const isJoinedSpace = joined(ALPHA, BRAVO);
    const mx = makeMatrixClient([folder, BRAVO]);
    const onEmptyFolder = vi.fn();

    const result = commitSidebarReorder({
      mx,
      savedItems: [folder, BRAVO],
      item: { folder, spaceId: ALPHA },
      containerItem: { folder },
      instructionType: 'make-child',
      onEmptyFolder,
    });

    expect(result).toEqual({ items: [folder, BRAVO], changed: false });
    expect(mx.setAccountData).not.toHaveBeenCalled();
    expect(onEmptyFolder).not.toHaveBeenCalled();
    expect(getPinnedSidebarItems({ saved: result.items, isJoinedSpace })).toEqual([folder, BRAVO]);
  });

  it('moves the first space of a multi-child folder to the end when dropped onto its own folder header as make-child', () => {
    const folder: SidebarFolder = { id: 'folder-1', content: [ALPHA, BRAVO] };
    const isJoinedSpace = joined(ALPHA, BRAVO, CHARLIE);
    const mx = makeMatrixClient([folder, CHARLIE]);

    const result = commitSidebarReorder({
      mx,
      savedItems: [folder, CHARLIE],
      item: { folder, spaceId: ALPHA },
      containerItem: { folder },
      instructionType: 'make-child',
    });

    const expected = [{ id: 'folder-1', content: [BRAVO, ALPHA] }, CHARLIE];
    expect(result.changed).toBe(true);
    expect(result.items).toEqual(expected);
    expect(mx.setAccountData).toHaveBeenCalledWith(AccountDataEvent.MindroomSpaces, {
      existing: true,
      sidebar: expected,
    });
    expect(getPinnedSidebarItems({ saved: result.items, isJoinedSpace })).toEqual(expected);
  });

  it('treats dragging an open folder onto its own child as a no-op', () => {
    const folder: SidebarFolder = { id: 'folder-1', content: [ALPHA, BRAVO] };
    const isJoinedSpace = joined(ALPHA, BRAVO, CHARLIE);
    const mx = makeMatrixClient([folder, CHARLIE]);

    const result = commitSidebarReorder({
      mx,
      savedItems: [folder, CHARLIE],
      item: { folder },
      containerItem: { folder, spaceId: ALPHA },
      instructionType: 'reorder-below',
    });

    expect(result).toEqual({ items: [folder, CHARLIE], changed: false });
    expect(mx.setAccountData).not.toHaveBeenCalled();
    expect(getPinnedSidebarItems({ saved: result.items, isJoinedSpace })).toEqual([
      folder,
      CHARLIE,
    ]);
  });

  it('serializes quick undo writes so the second save waits for the first echo and is not skipped', async () => {
    let stored: Record<string, unknown> = { existing: true, sidebar: [ALPHA, BRAVO] };
    const sent: unknown[] = [];
    const gates: Array<() => void> = [];
    const mx = {
      getAccountData: vi.fn(() => ({ getContent: () => stored })),
      setAccountData: vi.fn((_type: string, content: Record<string, unknown>) => {
        // Mirror matrix-js-sdk's deepCompare check against the current local store.
        if (JSON.stringify(stored) === JSON.stringify(content)) return Promise.resolve({});
        sent.push(content.sidebar);
        return new Promise<Record<string, never>>((resolve) => {
          gates.push(() => {
            stored = content;
            resolve({});
          });
        });
      }),
    } as unknown as MatrixClient;

    // Move Bravo above Alpha, then immediately undo before the first save settles.
    const first = commitSidebarReorder({
      mx,
      savedItems: [ALPHA, BRAVO],
      item: BRAVO,
      containerItem: ALPHA,
      instructionType: 'reorder-above',
    });
    const second = commitSidebarReorder({
      mx,
      savedItems: first.items,
      item: BRAVO,
      containerItem: ALPHA,
      instructionType: 'reorder-below',
    });

    if (!first.changed || !second.changed) throw new Error('Expected both reorders to change');
    expect(mx.setAccountData).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([[BRAVO, ALPHA]]);

    // Echo the first write, then allow the queued undo write to resolve.
    gates.shift()?.();
    await first.save;
    await vi.waitFor(() => expect(mx.setAccountData).toHaveBeenCalledTimes(2));
    expect(sent).toEqual([
      [BRAVO, ALPHA],
      [ALPHA, BRAVO],
    ]);

    gates.shift()?.();
    await second.save;
    expect(stored).toEqual({ existing: true, sidebar: [ALPHA, BRAVO] });
  });

  it('runs a queued write even if the previous in-flight write rejects', async () => {
    let rejectFirst!: (error: Error) => void;
    const setAccountData = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
          })
      )
      .mockResolvedValueOnce({});
    const mx = {
      getAccountData: vi.fn(() => ({ getContent: () => ({ existing: true }) })),
      setAccountData,
    } as unknown as MatrixClient;

    const first = commitSidebarReorder({
      mx,
      savedItems: [ALPHA, BRAVO, CHARLIE],
      item: BRAVO,
      containerItem: ALPHA,
      instructionType: 'reorder-above',
    });
    const second = commitSidebarReorder({
      mx,
      savedItems: first.items,
      item: CHARLIE,
      containerItem: BRAVO,
      instructionType: 'reorder-above',
    });

    if (!first.changed || !second.changed) throw new Error('Expected both reorders to change');
    expect(setAccountData).toHaveBeenCalledTimes(1);
    rejectFirst(new Error('network'));

    await expect(first.save).rejects.toThrow('network');
    await second.save;
    expect(setAccountData).toHaveBeenCalledTimes(2);
    expect(setAccountData).toHaveBeenLastCalledWith(AccountDataEvent.MindroomSpaces, {
      existing: true,
      sidebar: [CHARLIE, BRAVO, ALPHA],
    });
  });

  it('reorders shortcuts without overwriting a pending pin', async () => {
    let stored: Record<string, unknown> = { sidebar: [ALPHA, BRAVO] };
    let echoPin!: () => void;
    const setAccountData = vi
      .fn()
      .mockImplementationOnce(
        (_type, content: Record<string, unknown>) =>
          new Promise((resolve) => {
            echoPin = () => {
              stored = content;
              resolve({});
            };
          })
      )
      .mockResolvedValueOnce({});
    const mx = {
      getAccountData: () => ({ getContent: () => stored }),
      setAccountData,
    } as unknown as MatrixClient;
    const pin = pinSpaceToSidebar(mx, CHARLIE);
    const reorder = commitSidebarReorder({
      mx,
      savedItems: [ALPHA, BRAVO],
      item: BRAVO,
      containerItem: ALPHA,
      instructionType: 'reorder-above',
    });
    expect(setAccountData).toHaveBeenCalledTimes(1);
    echoPin();
    await pin;
    await reorder.save;
    expect(setAccountData).toHaveBeenLastCalledWith(AccountDataEvent.MindroomSpaces, {
      sidebar: [BRAVO, ALPHA, CHARLIE],
    });
  });
});
