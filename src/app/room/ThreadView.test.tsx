// @vitest-environment jsdom
import {
  Activity,
  useEffect,
  type ComponentProps,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { createStore, getDefaultStore, Provider } from 'jotai';
import { Link, MemoryRouter, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, EventStatus, MatrixEvent, Room, type RoomMember } from 'matrix-js-sdk';
import type { Descendant } from 'slate';
import { Editable, ReactEditor, Slate } from 'slate-react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ThreadApprovalProvider } from '../approvals/ThreadApprovalProvider';
import { ComposerActionsMenu } from '../composer/ComposerActionsMenu';
import type { RoomInputProps } from '../composer/RoomInput';
import * as uploadPreparation from '../matrix/send/roomInputUploadPreparation';
import { ClientConfigProvider } from '../config/useClientConfig';
import { AutoDiscoveryInfoProvider } from '../matrix/hooks/useAutoDiscoveryInfo';
import {
  appThreadDraftsAtom,
  composerReplyDraftAtom,
  composersHoldUnsavedWork,
  composerUploadItemsAtom,
  getRoomInputDraftKey,
  roomIdToMsgDraftAtomFamily,
  captionBoardAtomFamily,
  roomIdToReplyDraftAtomFamily,
} from '../composer/roomInputDrafts';
import { adoptUploadDraft } from '../composer/uploadDraftOffers';
import { usePowerLevelsContext } from '../matrix/hooks/usePowerLevels';
import {
  shownConversationViewsAtom,
  useConversationDraftView,
  useConversationHidden,
  type ConversationDraftView,
} from '../navigation/conversationView';
import { useDestinationNavigator } from '../navigation/destinationContext';
import { RoutedDestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import type { RoomTimelineProps } from '../timeline/RoomTimeline';
import { PanelFrameProvider } from '../ui/panels/panelFrameContext';
import { ThreadView } from './ThreadView';

const baseUrl = 'https://matrix.example.org';
const mx = createClient({ baseUrl, userId: '@alice:example.org' });
const room = new Room('!room:example.org', mx, '@alice:example.org');
const THREAD = '$root';
type ApprovalProps = ComponentProps<typeof ThreadApprovalProvider>;

const LEVELS = vi.hoisted(() => ({ users_default: 0 }));
const SOURCE_LEVELS = vi.hoisted(() => ({ users_default: 10 }));
const state = vi.hoisted(() => ({
  mayPost: true,
  tombstone: false,
  members: [] as RoomMember[],
  timeline: undefined as RoomTimelineProps | undefined,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  timelineLevels: undefined as unknown,
  dropTarget: undefined as HTMLElement | null | undefined,
  composerViews: [] as (ConversationDraftView | undefined)[],
  replyWriter: undefined as ReturnType<typeof composerReplyDraftAtom> | undefined,
  replyReader: undefined as ReturnType<typeof composerReplyDraftAtom> | undefined,
  composerHidden: undefined as boolean | undefined,
  showActionsMenu: false,
  realComposer: false,
  approvals: undefined as Omit<ApprovalProps, 'children'> | undefined,
  composer: undefined as
    | {
        room?: Room;
        roomId?: string;
        threadId?: string;
        forkFrom?: { roomId?: string; threadId: string; eventId: string };
        onRoomMessageSent?: (eventId: string) => boolean | void;
        onPollOpenerChange?: RoomInputProps['onPollOpenerChange'];
      }
    | undefined,
  navigateRoomThread: vi.fn(),
}));

// jsdom lays nothing out, so the menu's focus trap would find no control to hold.
vi.mock('focus-trap-react', () => {
  const FocusTrap = ({ children }: { children?: unknown }) => children;
  return { default: FocusTrap, FocusTrap };
});
vi.mock('../matrix/hooks/useMatrixClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/hooks/useMatrixClient')>()),
  useMatrixClient: () => mx,
}));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoomThread: state.navigateRoomThread }),
}));
vi.mock('../matrix/hooks/useRoomMembers', () => ({
  useRoomMembers: () => state.members,
}));
vi.mock('../matrix/hooks/usePowerLevels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/hooks/usePowerLevels')>()),
  usePowerLevels: (r: Room) => (r.roomId === '!alpha:example.org' ? SOURCE_LEVELS : LEVELS),
}));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({
    event: (type: string, userId: string) =>
      state.mayPost && type === 'm.room.message' && userId === '@alice:example.org',
  }),
}));
vi.mock('../matrix/hooks/useStateEvent', () => ({
  useStateEvent: () => (state.tombstone ? {} : undefined),
}));
vi.mock('../timeline/RoomTimeline', () => ({
  RoomTimeline: (props: RoomTimelineProps) => {
    state.timeline = props;
    state.replyWriter = composerReplyDraftAtom(props.room.roomId, useConversationDraftView());
    state.timelineLevels = usePowerLevelsContext();
    return <div data-testid="timeline">{props.threadHeader}</div>;
  },
}));
vi.mock('../approvals/ThreadApprovalProvider', () => ({
  ThreadApprovalProvider: ({ children, ...props }: ApprovalProps) => {
    state.approvals = props;
    return children;
  },
}));
vi.mock('../approvals/ThreadApprovalControls', () => ({
  ThreadApprovalQueue: () => <div data-testid="approvals" />,
}));
vi.mock('../timeline/typing/RoomViewTyping', () => ({
  RoomViewTyping: ({ threadId }: { threadId?: string }) => (
    <div data-testid="typing" data-thread={threadId} />
  ),
}));
vi.mock('../timeline/RoomViewFollowing', () => ({
  RoomViewFollowing: ({ threadId }: { threadId?: string }) => (
    <div data-testid="following" data-thread={threadId} />
  ),
}));
vi.mock('../background-jobs/BackgroundJobsBar', () => ({
  BackgroundJobsBar: ({ threadId }: { threadId: string | null }) => (
    <div data-testid="jobs" data-thread={threadId ?? undefined} />
  ),
}));
vi.mock('../messages/FailedSendActions', () => ({
  FailedSendActions: ({ event }: { event: MatrixEvent }) => (
    <div data-testid="failed-root">{event.getId()}</div>
  ),
}));
vi.mock('./RoomTombstone', () => ({
  RoomTombstone: () => <div data-testid="tombstone" />,
}));
// Most tests only need the composer's Slate text box.
vi.mock('../composer/RoomInput', async (importOriginal) => {
  const { RoomInput } = await importOriginal<typeof import('../composer/RoomInput')>();
  const SlateComposer = ({
    room: inputRoom,
    roomId: inputRoomId,
    editor,
    threadId,
    forkFrom,
    onRoomMessageSent,
    onPollOpenerChange,
    stackNotice,
    fileDropContainerRef,
  }: RoomInputProps) => {
    state.composer = {
      room: inputRoom,
      roomId: inputRoomId,
      threadId,
      forkFrom,
      onRoomMessageSent,
      onPollOpenerChange,
    };
    const view = useConversationDraftView();
    state.replyReader = composerReplyDraftAtom(inputRoomId, view);
    const hidden = useConversationHidden();
    useEffect(() => {
      state.dropTarget = fileDropContainerRef.current;
      state.composerViews.push(view);
      state.composerHidden = hidden;
    });
    const noop = () => undefined;
    return (
      <>
        {stackNotice}
        {state.showActionsMenu && (
          <ComposerActionsMenu
            formattingOpen={false}
            onAttach={noop}
            onAttachAppLogs={noop}
            onToggleFormatting={noop}
            onEmoji={noop}
          />
        )}
        <Slate editor={editor} initialValue={[{ type: 'paragraph', children: [{ text: '' }] }]}>
          <Editable aria-label={`Reply in ${threadId ?? 'the room'}`} />
        </Slate>
      </>
    );
  };
  return {
    RoomInput: (props: RoomInputProps) =>
      state.realComposer ? <RoomInput {...props} /> : <SlateComposer {...props} />,
  };
});

beforeEach(() => {
  state.mayPost = true;
  state.tombstone = false;
  state.members = [];
  state.timeline = undefined;
  state.timelineLevels = undefined;
  state.dropTarget = undefined;
  state.composerViews = [];
  state.replyWriter = undefined;
  state.replyReader = undefined;
  state.composerHidden = undefined;
  state.showActionsMenu = false;
  state.realComposer = false;
  state.approvals = undefined;
  state.composer = undefined;
  state.navigateRoomThread.mockReset();
});
afterEach(cleanup);

const composer = () => screen.queryByRole('textbox', { name: `Reply in ${THREAD}` });

it("shows the thread's root and replies, its approvals under them and the reply box under those", () => {
  render(<ThreadView room={room} threadId={THREAD} />);
  expect(state.timeline).toMatchObject({
    room,
    threadId: THREAD,
    viewMode: 'threaded',
    hasMindroomAgents: false,
  });
  expect(state.timeline?.summaryMap.size).toBe(0);
  expect(state.approvals).toMatchObject({ room, threadId: THREAD });
  const [timeline, approvals, reply] = [
    screen.getByTestId('timeline'),
    screen.getByTestId('approvals'),
    composer(),
  ];
  expect(
    timeline.compareDocumentPosition(approvals) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(
    reply && approvals.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});

it('shares one editor between the timeline and the reply box, which an approval focuses', () => {
  render(<ThreadView room={room} threadId={THREAD} />);
  state.approvals?.focusConversation?.();
  expect(document.activeElement).toBe(composer());
  expect(state.timeline?.editor).toBeDefined();
});

it('tells the timeline whether a MindRoom agent is in the room', () => {
  state.members = [{ userId: '@mindroom_helper:example.org', membership: 'join' } as RoomMember];
  render(<ThreadView room={room} threadId={THREAD} />);
  expect(state.timeline?.hasMindroomAgents).toBe(true);
});

it('shows no reply box where the account may not post, nor in an upgraded room', () => {
  state.mayPost = false;
  const { rerender } = render(<ThreadView room={room} threadId={THREAD} />);
  expect(screen.getByTestId('timeline')).toBeDefined();
  expect(composer()).toBeNull();
  state.mayPost = true;
  state.tombstone = true;
  rerender(<ThreadView room={room} threadId={THREAD} />);
  expect(composer()).toBeNull();
});

it('loads a saved root without showing a composer or registering the conversation as read', () => {
  const onThreadHistoryUnavailable = vi.fn();
  const store = getDefaultStore();
  const props = { room, threadId: THREAD, onThreadHistoryUnavailable };
  const { rerender } = render(<ThreadView {...props} loadingRoot />);
  expect(screen.getByTestId('timeline')).toBeDefined();
  expect(state.timeline?.onThreadHistoryUnavailable).toBe(onThreadHistoryUnavailable);
  expect(composer()).toBeNull();
  expect(store.get(shownConversationViewsAtom)).toEqual([]);
  rerender(<ThreadView {...props} />);
  expect(composer()).not.toBeNull();
  expect(store.get(shownConversationViewsAtom)).toMatchObject([
    { roomId: room.roomId, threadId: THREAD },
  ]);
});

it('forwards the poll opener observer only for the visible thread composer', () => {
  const onPollOpenerChange = vi.fn();
  const props = { room, threadId: THREAD, onPollOpenerChange };
  const { rerender } = render(<ThreadView {...props} />);
  expect(state.composer?.onPollOpenerChange).toBe(onPollOpenerChange);
  rerender(<ThreadView {...props} passive />);
  expect(state.composer?.onPollOpenerChange).toBeUndefined();
  rerender(<ThreadView {...props} hidden />);
  expect(state.composer?.onPollOpenerChange).toBeUndefined();
});

it('lets an Escape the reply box leaves bubble out of it', () => {
  const heard = vi.fn((event: KeyboardEvent) => event.defaultPrevented);
  render(
    <div onKeyDown={heard}>
      <ThreadView room={room} threadId={THREAD} />
    </div>
  );
  fireEvent.keyDown(composer() as HTMLElement, { key: 'Escape' });
  expect(heard).toHaveReturnedWith(false);
});

it("gives the timeline its room's power levels, also outside that room's page, and takes files dropped anywhere on it", () => {
  const { container } = render(<ThreadView room={room} threadId={THREAD} />);
  expect(state.timelineLevels).toBe(LEVELS);
  expect(state.dropTarget).toBe(container.firstElementChild);
});

it('takes the files dropped on the element the page names instead, as the thread column does', () => {
  const column = document.createElement('div');
  render(<ThreadView room={room} threadId={THREAD} fileDropContainerRef={{ current: column }} />);
  expect(state.dropTarget).toBe(column);
});

it("shows typing, read receipts and the thread's background jobs", () => {
  render(<ThreadView room={room} threadId={THREAD} />);
  ['typing', 'following', 'jobs'].forEach((part) =>
    expect(screen.getByTestId(part).dataset.thread).toBe(THREAD)
  );
});

it('offers Retry and Delete for its unsent root', () => {
  const root = new MatrixEvent({ event_id: '~!room:example.org:m1.1', type: 'm.room.message' });
  root.setStatus(EventStatus.NOT_SENT);
  const find = vi.spyOn(room, 'findEventById').mockReturnValue(root);
  render(<ThreadView room={room} threadId="~!room:example.org:m1.1" />);
  expect(screen.getByTestId('failed-root').textContent).toBe('~!room:example.org:m1.1');
  find.mockRestore();
});

it('tells an upgraded room or a missing permission where the composer would be', () => {
  state.tombstone = true;
  const { rerender } = render(<ThreadView room={room} threadId={THREAD} />);
  expect(screen.getByTestId('tombstone')).toBeDefined();
  expect(composer()).toBeNull();
  state.tombstone = false;
  state.mayPost = false;
  rerender(<ThreadView room={room} threadId={`${THREAD}-2`} />);
  expect(screen.queryByTestId('tombstone')).toBeNull();
  expect(screen.getByText('You do not have permission to post in this room')).toBeDefined();
});

it('shows the room header it is given in its floating header', () => {
  let headerRef: RefObject<HTMLDivElement | null> | undefined;
  render(
    <ThreadView
      room={room}
      threadId={THREAD}
      roomHeader={(ref) => {
        headerRef = ref;
        return <b>Room header</b>;
      }}
    />
  );
  expect(headerRef?.current?.dataset.glassFlat).toBe('true');
  expect(headerRef?.current?.contains(screen.getByText('Room header'))).toBe(true);
});

it("shares the thread's summaries with the page that gives it its map", () => {
  const summaryMap = new Map([['$root', { summaryText: 'Title' }]]);
  const onStoreThreadSummary = vi.fn();
  render(
    <ThreadView
      room={room}
      threadId={THREAD}
      summaryMap={summaryMap as never}
      onStoreThreadSummary={onStoreThreadSummary}
    />
  );
  expect(state.timeline?.summaryMap).toBe(summaryMap);
  expect(state.timeline?.onStoreThreadSummary).toBe(onStoreThreadSummary);
});

it('keeps the composer while its unsent root waits for the server', () => {
  render(<ThreadView room={room} threadId="~!room:example.org:m1.1" />);
  expect(screen.getByRole('textbox', { name: 'Reply in ~!room:example.org:m1.1' })).toBeDefined();
});

it('keeps Retry and Delete for its unsent root after losing permission to post', () => {
  state.mayPost = false;
  const root = new MatrixEvent({ event_id: '~!room:example.org:m1.1', type: 'm.room.message' });
  root.setStatus(EventStatus.NOT_SENT);
  const find = vi.spyOn(room, 'findEventById').mockReturnValue(root);
  render(<ThreadView room={room} threadId="~!room:example.org:m1.1" />);
  expect(screen.getByTestId('failed-root')).toBeDefined();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('You do not have permission to post in this room')).toBeNull();
  find.mockRestore();
});

it('focuses the composer only as a thread opens or changes', () => {
  const focus = vi.spyOn(ReactEditor, 'focus');
  const { rerender } = render(<ThreadView room={room} threadId={THREAD} autoFocus={false} />);
  rerender(<ThreadView room={room} threadId={THREAD} autoFocus />);
  expect(focus).not.toHaveBeenCalled();
  rerender(<ThreadView room={room} threadId="$other" autoFocus />);
  expect(focus).toHaveBeenCalledTimes(1);
  focus.mockRestore();
});

it.each(['$reply', THREAD])(
  'keeps an SDK Reply to %s with the selected thread',
  async (eventId) => {
    const store = getDefaultStore();
    const read = () => store.get(state.replyReader!);
    const select = (eventId: string) => {
      const reply = { userId: '@bob:example.org', eventId, body: eventId };
      act(() => store.set(state.replyWriter!, reply));
      return reply;
    };
    const props = { room, pluginView: true };
    const view = (threadId: string) => <ThreadView {...props} threadId={threadId} />;
    const { rerender, unmount } = render(view(THREAD));
    const editor = state.timeline?.editor;
    const x = select(eventId);
    const xReply = state.replyReader;
    rerender(<ThreadView {...props} threadId={THREAD} eventId={eventId} />);
    expect(read()).toBe(x);

    rerender(view('$other'));
    expect(state.timeline?.editor).toBe(editor);
    expect(state.replyReader).not.toBe(xReply);
    expect(read()).toBeUndefined();
    const y = select('$other-reply');
    expect(read()).toBe(y);
    rerender(view(THREAD));
    expect(read()).toBe(x);
    rerender(view('$other'));
    expect(read()).toBe(y);

    const yReply = state.replyReader;
    await act(async () => unmount());
    const replies = [...roomIdToReplyDraftAtomFamily.getParams()].map(roomIdToReplyDraftAtomFamily);
    expect(replies).not.toContain(xReply);
    expect(replies).not.toContain(yReply);
  }
);

it.each(['visible', 'hidden'] as const)(
  'keeps an adopted SDK board through Activity and forgets it on %s close',
  async (closing) => {
    const store = getDefaultStore();
    const onUnmount = vi.fn();
    const views = (mode: 'visible' | 'hidden', threadId = THREAD) => (
      <>
        <Activity mode={mode}>
          <ThreadView pluginView room={room} threadId={threadId} onUnmount={onUnmount} />
        </Activity>
        <ThreadView pluginView room={room} threadId={THREAD} />
      </>
    );
    const { unmount, rerender } = render(views('visible'));
    const [first, second] = state.composerViews;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);

    const reply = { userId: '@bob:example.org', eventId: '$reply', body: 'Reply' };
    const file = new File(['x'], 'notes.txt');
    const item = {
      file,
      originalFile: file,
      encInfo: undefined,
      metadata: { markedAsSpoiler: false },
    };
    const key = getRoomInputDraftKey(mx.getSafeUserId(), room.roomId, THREAD);
    const board = composerUploadItemsAtom(room.roomId, first);
    const binding = captionBoardAtomFamily(key);
    const caption: Descendant[] = [{ type: 'paragraph', children: [{ text: 'With notes' }] }];
    act(() => {
      store.set(composerReplyDraftAtom(room.roomId, first), reply);
      adoptUploadDraft(store, board, { key, items: [item], fragment: caption }, first!);
    });
    expect(store.get(binding)).toBe(board);
    expect(store.get(composerReplyDraftAtom(room.roomId, second))).toBeUndefined();
    rerender(views('visible', '$other'));
    expect(composerUploadItemsAtom(room.roomId, state.composerViews.at(-2))).toBe(board);
    rerender(views('hidden'));
    expect.soft(onUnmount).not.toHaveBeenCalled();
    expect.soft(store.get(binding)).toBe(board);
    rerender(views('visible'));
    expect.soft(composerUploadItemsAtom(room.roomId, first)).toBe(board);
    expect.soft(store.get(board)).toEqual([item]);
    expect.soft(store.get(binding)).toBe(board);
    if (closing === 'hidden') rerender(views('hidden'));
    await act(async () => unmount());
    expect(onUnmount).toHaveBeenCalledExactlyOnceWith(THREAD);
    expect(store.get(binding)).toBeUndefined();
    expect(store.get(composerReplyDraftAtom(room.roomId, first))).toBeUndefined();
    expect(store.get(composerUploadItemsAtom(room.roomId, first))).toEqual([]);
    expect(store.get(board)).toEqual([item]); // A send can still hold the retired board.
    store.set(roomIdToMsgDraftAtomFamily(key), []);
  }
);

it('counts its thread as on screen for notifications while it is mounted', () => {
  const store = getDefaultStore();
  const { unmount } = render(<ThreadView room={room} threadId={THREAD} />);
  expect(store.get(shownConversationViewsAtom)).toMatchObject([
    { roomId: room.roomId, threadId: THREAD },
  ]);
  unmount();
  expect(store.get(shownConversationViewsAtom)).toEqual([]);
});

it('counts its thread as off screen while the side panel it is in is folded', () => {
  const store = getDefaultStore();
  const frame = (layout: 'beside' | 'folded') => ({ label: 'Thread', layout, setLayout: vi.fn() });
  const { rerender } = render(
    <PanelFrameProvider value={frame('folded')}>
      <ThreadView room={room} threadId={THREAD} />
    </PanelFrameProvider>
  );
  expect(store.get(shownConversationViewsAtom)).toEqual([]);
  rerender(
    <PanelFrameProvider value={frame('beside')}>
      <ThreadView room={room} threadId={THREAD} />
    </PanelFrameProvider>
  );
  expect(store.get(shownConversationViewsAtom)).toMatchObject([
    { roomId: room.roomId, threadId: THREAD },
  ]);
});

it('counts its thread as off screen while hidden', () => {
  const store = getDefaultStore();
  const { rerender } = render(<ThreadView room={room} threadId={THREAD} hidden />);
  expect(store.get(shownConversationViewsAtom)).toEqual([]);
  rerender(<ThreadView room={room} threadId={THREAD} />);
  expect(store.get(shownConversationViewsAtom)).toMatchObject([
    { roomId: room.roomId, threadId: THREAD },
  ]);
});

it('tells onUnmount the thread it showed last, and the page its load errors', async () => {
  const onThreadLoadError = vi.fn();
  const onUnmount = vi.fn();
  const props = { room, onThreadLoadError, onUnmount };
  const { rerender, unmount } = render(<ThreadView {...props} threadId={THREAD} />);
  expect(state.timeline?.onThreadLoadError).toBe(onThreadLoadError);
  rerender(<ThreadView {...props} threadId="$other" />);
  expect(onUnmount).not.toHaveBeenCalled();
  await act(async () => unmount());
  expect(onUnmount).toHaveBeenCalledOnce();
  expect(onUnmount).toHaveBeenCalledWith('$other');
});

it('keeps the SDK Reply and leaves focus alone when the root gets its own ID', () => {
  const store = getDefaultStore();
  const focus = vi.spyOn(ReactEditor, 'focus');
  const confirmed = vi.spyOn(room, 'getEventForTxnId').mockReturnValue(undefined);
  const view = (threadId: string) => (
    <ThreadView pluginView room={room} threadId={threadId} autoFocus />
  );
  const { rerender } = render(view('~!room:example.org:m1.1'));
  expect(focus).toHaveBeenCalledTimes(1);
  const selected = { userId: '@bob:example.org', eventId: '$reply', body: 'Reply' };
  act(() => store.set(state.replyWriter!, selected));

  confirmed.mockImplementation((txnId) =>
    txnId === 'm1.1' ? new MatrixEvent({ event_id: '$confirmed' }) : undefined
  );
  rerender(view('$confirmed'));
  expect(focus).toHaveBeenCalledTimes(1);
  expect(store.get(state.replyReader!)).toBe(selected);
  rerender(view('$another'));
  expect(focus).toHaveBeenCalledTimes(2);
  // Another thread after an unsent root takes the focus too.
  rerender(view('~!room:example.org:m2.1'));
  rerender(view('$unrelated'));
  expect(focus).toHaveBeenCalledTimes(4);
  focus.mockRestore();
  confirmed.mockRestore();
});

it("hands the page its composer's focus while it is mounted", () => {
  const focusRef: { current: (() => void) | undefined } = { current: undefined };
  const { unmount } = render(<ThreadView room={room} threadId={THREAD} focusRef={focusRef} />);
  act(() => focusRef.current?.());
  expect(document.activeElement).toBe(composer());
  unmount();
  expect(focusRef.current).toBeUndefined();
});

it('asks for the focus with no reply box to take it, and nothing breaks', () => {
  state.mayPost = false;
  render(<ThreadView room={room} threadId={THREAD} autoFocus />);
  expect(composer()).toBeNull();
  expect(screen.getByTestId('timeline')).toBeDefined();
});

it('asks for no approvals of a thread whose root the server has not confirmed', () => {
  render(<ThreadView room={room} threadId="~!room:example.org:m1.1" />);
  expect(state.approvals).toMatchObject({ room, threadId: undefined });
  expect(state.timeline?.threadId).toBe('~!room:example.org:m1.1');
});

it("puts the room page's header above the thread and opens it at the event its address names", () => {
  const header = <b>Banner</b>;
  render(<ThreadView room={room} threadId={THREAD} eventId="$reply" header={header} />);
  expect(state.timeline).toMatchObject({ threadId: THREAD, eventId: '$reply' });
  expect(screen.getByTestId('timeline').textContent).toBe('Banner');
});

it('takes the focus to its reply box as it opens only when asked to', () => {
  const { unmount } = render(<ThreadView room={room} threadId={THREAD} />);
  expect(document.activeElement).toBe(document.body);
  unmount();
  render(<ThreadView room={room} threadId={THREAD} autoFocus />);
  expect(document.activeElement).toBe(composer());
});

describe('a fork draft', () => {
  it('keeps view-local attachments at their fork point until the view unmounts', async () => {
    state.realComposer = true;
    vi.spyOn(mx, 'uploadContent').mockResolvedValue({ content_uri: 'mxc://example.org/notes' });
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const view = (forkAt?: string) => (
      <MemoryRouter>
        <ClientConfigProvider value={{}}>
          <AutoDiscoveryInfoProvider value={{ 'm.homeserver': { base_url: baseUrl } }}>
            <ThreadView room={room} threadId={THREAD} forkAt={forkAt} />
          </AutoDiscoveryInfoProvider>
        </ClientConfigProvider>
      </MemoryRouter>
    );
    const { container, rerender, unmount } = render(view('$point-a'));
    const show = (point?: string) => act(async () => rerender(view(point)));
    const attach = (name: string) =>
      act(async () => {
        fireEvent.drop(container.firstElementChild!, {
          dataTransfer: { types: ['Files'], files: [new File(['Notes'], name)] },
        });
      });
    await attach('notes.txt');
    expect(screen.getByTitle('notes.txt')).toBeDefined();

    let finishPreparation!: () => void;
    const prepared = new Promise<void>((resolve) => {
      finishPreparation = resolve;
    });
    const original = uploadPreparation.createRoomUploadItems;
    const prepare = vi
      .spyOn(uploadPreparation, 'createRoomUploadItems')
      .mockImplementationOnce(async (...args) => {
        await prepared;
        return original(...args);
      });
    await attach('late.txt');
    expect(prepare).toHaveBeenCalledOnce();
    await show();
    expect.soft(screen.queryByTitle('notes.txt')?.textContent).toBeUndefined();
    await show('$point-b');
    await act(async () => finishPreparation());
    expect.soft(screen.queryByTitle('notes.txt')?.textContent).toBeUndefined();
    expect.soft(screen.queryByTitle('late.txt')?.textContent).toBeUndefined();
    const store = getDefaultStore();
    expect(composersHoldUnsavedWork(store)).toBe(true);
    await show('$point-a');
    expect(screen.getByTitle('notes.txt')).toBeDefined();
    expect(screen.getByTitle('late.txt')).toBeDefined();
    await show();
    await act(async () => unmount());
    expect(composersHoldUnsavedWork(store)).toBe(false);
  });

  it.each(['same-room', 'cross-room'] as const)(
    'restores staged files to an app-owned %s fork after visiting a page link',
    async (scope) => {
      state.realComposer = true;
      const store = createStore();
      const sourceRoom =
        scope === 'cross-room' ? new Room('!alpha:example.org', mx, '@alice:example.org') : undefined;
      vi.spyOn(mx, 'uploadContent').mockResolvedValue({ content_uri: 'mxc://example.org/notes' });
      onTestFinished(() => {
        for (const draft of store.get(appThreadDraftsAtom).values()) draft.dispose();
        vi.restoreAllMocks();
      });
      function ForkPoint() {
        const { point } = useParams();
        const { openHref } = useDestinationNavigator();
        return (
          <>
            <button type="button" onClick={() => openHref('mindroom://ui/page/usage')}>
              Read Usage
            </button>
            <Link to="/fork/b">Other fork point</Link>
            <ThreadView
              appOwned
              room={room}
              sourceRoom={sourceRoom}
              threadId={THREAD}
              forkAt={`$${point}`}
            />
          </>
        );
      }
      function HistoryBack() {
        const navigate = useNavigate();
        return <button type="button" onClick={() => void navigate(-1)}>Back</button>;
      }
      render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/fork/a']}>
            <RoutedDestinationTestProvider>
              <ClientConfigProvider value={{}}>
                <AutoDiscoveryInfoProvider value={{ 'm.homeserver': { base_url: baseUrl } }}>
                  <HistoryBack />
                  <Routes>
                    <Route path="/fork/:point" element={<ForkPoint />} />
                    <Route path="/usage/" element={<p>Usage page</p>} />
                  </Routes>
                </AutoDiscoveryInfoProvider>
              </ClientConfigProvider>
            </RoutedDestinationTestProvider>
          </MemoryRouter>
        </Provider>
      );
      const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
      const attach = (name: string) =>
        act(async () => {
          fireEvent.drop(screen.getByTestId('timeline'), {
            dataTransfer: { types: ['Files'], files: [new File(['Notes'], name)] },
          });
        });
      await attach('notes.txt');
      expect(screen.getByTitle('notes.txt')).toBeTruthy();

      let finishPreparation!: () => void;
      const prepared = new Promise<void>((resolve) => {
        finishPreparation = resolve;
      });
      const original = uploadPreparation.createRoomUploadItems;
      const prepare = vi
        .spyOn(uploadPreparation, 'createRoomUploadItems')
        .mockImplementationOnce(async (...args) => {
          await prepared;
          return original(...args);
        });
      await attach('late.txt');
      expect(prepare).toHaveBeenCalledOnce();
      click('Read Usage');
      expect(screen.getByText('Usage page')).toBeTruthy();
      await act(async () => finishPreparation());
      expect.soft(composersHoldUnsavedWork(store)).toBe(true);
      expect(store.get(appThreadDraftsAtom).size).toBe(1);

      click('Back');
      expect.soft(screen.queryByTitle('notes.txt')).not.toBeNull();
      expect.soft(screen.queryByTitle('late.txt')).not.toBeNull();
      fireEvent.click(screen.getByRole('link', { name: 'Other fork point' }));
      expect(screen.queryByTitle('notes.txt')).toBeNull();
      expect(screen.queryByTitle('late.txt')).toBeNull();
      click('Back');
      const cancel = { name: 'Cancel Upload' };
      for (const remaining of [2, 1]) {
        const buttons = screen.getAllByRole('button', cancel);
        expect(buttons).toHaveLength(remaining);
        await act(async () => fireEvent.click(buttons[0]!));
        expect(screen.queryAllByRole('button', cancel)).toHaveLength(remaining - 1);
      }
      expect(screen.queryByTitle('notes.txt')).toBeNull();
      expect(screen.queryByTitle('late.txt')).toBeNull();
      click('Read Usage');
      await act(async () => {});
      expect(composersHoldUnsavedWork(store)).toBe(false);
      expect(store.get(appThreadDraftsAtom).size).toBe(0);
    }
  );

  it('shows the thread up to the fork point, then a focused composer that starts a new thread there', () => {
    const focus = vi.spyOn(ReactEditor, 'focus');
    const header = <b>Banner</b>;
    render(<ThreadView room={room} threadId={THREAD} forkAt="$point" header={header} />);
    expect(state.timeline).toMatchObject({ threadId: THREAD, forkAt: '$point' });
    expect(screen.getByTestId('timeline').textContent).toBe('Banner');
    // From the start: text typed while the thread loads belongs to the draft, never to the thread.
    expect(state.composer).toMatchObject({
      threadId: undefined,
      forkFrom: { threadId: THREAD, eventId: '$point' },
    });
    expect(focus).toHaveBeenCalledTimes(1);

    // The sent message opens its thread in the draft's place.
    let opened: boolean | void = false;
    act(() => {
      opened = state.composer?.onRoomMessageSent?.('$fork');
    });
    expect(opened).toBe(true);
    expect(state.navigateRoomThread).toHaveBeenCalledWith(room.roomId, '$fork', undefined, {
      replace: true,
    });
    focus.mockRestore();
  });

  it('uses the fork kind from the route owner rather than the router location', () => {
    const view = (forkKind?: 'side') => (
      <MemoryRouter initialEntries={['/?forkKind=side']}>
        <ThreadView room={room} threadId={THREAD} forkAt="$point" forkKind={forkKind} />
      </MemoryRouter>
    );
    const { rerender } = render(view());
    expect(state.composer?.forkFrom).toEqual({ threadId: THREAD, eventId: '$point' });
    rerender(view('side'));
    expect(state.composer?.forkFrom).toEqual({ threadId: THREAD, eventId: '$point', kind: 'side' });
  });

  it('asks the timeline for no draft at a point the server has not confirmed', () => {
    render(<ThreadView room={room} threadId={THREAD} forkAt="~!room:example.org:m1.1" />);

    expect(state.timeline?.forkAt).toBeUndefined();
    expect(state.composer).toMatchObject({ threadId: THREAD, forkFrom: undefined });
  });

  it("follows the fork point, and goes back to the thread's composer when the draft closes", () => {
    const { rerender } = render(<ThreadView room={room} threadId={THREAD} forkAt="$point" />);
    expect(state.composer?.forkFrom).toEqual({ threadId: THREAD, eventId: '$point' });

    rerender(<ThreadView room={room} threadId={THREAD} forkAt="$other" />);
    expect(state.composer?.forkFrom).toEqual({ threadId: THREAD, eventId: '$other' });

    // Closing the draft leaves the thread on screen, with its composer at once.
    rerender(<ThreadView room={room} threadId={THREAD} />);
    expect(state.composer).toMatchObject({ threadId: THREAD, forkFrom: undefined });
  });

  it('splits read scope (sourceRoom + sourcePowerLevels) from send scope (targetRoom) in a cross-room fork draft', () => {
    const sourceRoom = new Room('!alpha:example.org', mx, '@alice:example.org');
    render(<ThreadView room={room} sourceRoom={sourceRoom} threadId={THREAD} forkAt="$point" />);

    // The timeline uses the source room and its power levels, with the target room for the divider.
    expect(state.timeline).toMatchObject({
      room: sourceRoom,
      threadId: THREAD,
      eventId: '$point',
      forkAt: '$point',
      forkTargetRoom: room,
    });
    expect(state.timelineLevels).toBe(SOURCE_LEVELS);
    expect(state.timeline?.threadHeader).toBeUndefined();

    // Composer sends to targetRoom with cross-room forkFrom ref.
    expect(state.composer).toMatchObject({
      room,
      roomId: room.roomId,
      threadId: undefined,
      forkFrom: { roomId: sourceRoom.roomId, threadId: THREAD, eventId: '$point' },
    });

    // Sending navigates to the new fork in targetRoom.
    act(() => {
      state.composer?.onRoomMessageSent?.('$newFork');
    });
    expect(state.navigateRoomThread).toHaveBeenCalledWith(room.roomId, '$newFork', undefined, {
      replace: true,
    });
  });

  it('registers a visible cross-room fork draft under its view without claiming targetRoom/threadId and keeps composer menus open', () => {
    const store = getDefaultStore();
    const sourceRoom = new Room('!alpha:example.org', mx, '@alice:example.org');
    state.showActionsMenu = true;

    const { rerender } = render(
      <ThreadView room={room} sourceRoom={sourceRoom} threadId={THREAD} forkAt="$point" />
    );

    // Registered by pane only: neither roomId nor threadId is claimed on targetRoom or sourceRoom.
    const shown = store.get(shownConversationViewsAtom);
    expect(shown).toStrictEqual([{ view: expect.any(String) }]);
    expect(shown[0]?.view).not.toBe(state.composerViews.at(-1));
    expect(state.composerHidden).toBe(false);

    // Mobile More actions menu (Attach files, Formatting, Emoji) opens and stays open.
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menu')).toBeDefined();
    expect(screen.getByRole('menuitem', { name: 'Attach files' })).toBeDefined();

    // Hiding the draft unregisters the view and closes the open composer menu.
    rerender(
      <ThreadView room={room} sourceRoom={sourceRoom} threadId={THREAD} forkAt="$point" hidden />
    );
    expect(store.get(shownConversationViewsAtom)).toEqual([]);
    expect(state.composerHidden).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('suppresses draft compose prompts in the timeline and hides the composer when posting is denied', () => {
    state.mayPost = false;
    const sourceRoom = new Room('!alpha:example.org', mx, '@alice:example.org');
    render(<ThreadView room={room} sourceRoom={sourceRoom} threadId={THREAD} forkAt="$point" />);
    expect(state.timeline?.canCompose).toBe(false);
    expect(state.composer).toBeUndefined();
  });
});
