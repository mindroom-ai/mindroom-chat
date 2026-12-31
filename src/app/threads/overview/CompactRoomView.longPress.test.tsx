// @vitest-environment jsdom
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';
import { LONG_PRESS_MS } from '../../lib/hooks/useLongPress';
import { standInForListMotion } from '../../ui/__tests__/listMotionStandIn';
import { CompactRoomView } from './CompactRoomView';

const ROOM_ID = '!room:example.org';

const { menuProps, setResolved } = vi.hoisted(() => ({
  menuProps: vi.fn(),
  setResolved: vi.fn(),
}));

const viewModel = (threadRootId: string): CompactThreadCardViewModel => ({
  id: { roomId: ROOM_ID, threadRootId },
  titleText: threadRootId,
  displayTitleText: threadRootId,
  previewText: 'No replies yet',
  messageCount: 0,
  messageCountLabel: '0 replies',
  messageCountText: '0',
  attentionState: 'idle',
  attentionStatusText: 'Idle',
  participants: [],
  tags: [],
  isResolved: false,
  isUnread: false,
  isStreaming: false,
});

vi.mock('./compactThreadCardViewModel', () => ({
  useCompactThreadCardViewModels: ({ threadRootIds }: { threadRootIds: string[] }) =>
    threadRootIds.map(viewModel),
}));
vi.mock('../tags/useRoomThreadTags', () => ({
  useToggleThreadResolution: () => ({
    canToggle: true,
    setResolved,
    updatingThreadRootIds: new Set(),
    error: undefined,
  }),
}));
vi.mock('../../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({
    canPin: true,
    pinnedEventIds: [],
    setPinned: vi.fn(),
    updating: false,
    error: undefined,
  }),
}));
vi.mock('../useInitializeShownThread', () => ({ useInitializeShownThread: () => undefined }));
vi.mock('./useThreadRootLiveCallRow', () => ({ useThreadRootLiveCallRow: () => undefined }));
vi.mock('./ThreadCardBadges', () => ({ ThreadCardBadges: () => null }));
vi.mock('./ThreadCardDetails', () => ({ ThreadCardDetails: () => null }));
vi.mock('./useCompactThreadSections', () => ({ useCompactThreadSections: () => undefined }));
vi.mock('../../ui/InsetScrollbar', () => ({ InsetScrollbar: () => null }));
vi.mock('../ThreadActionsMenu', () => ({
  ThreadActionsMenu: (props: unknown) => {
    menuProps(props);
    return null;
  },
}));
vi.mock('../../i18n/useRelativeTime', () => ({ useRelativeTime: () => '' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));

const roots = new Map(
  ['$a', '$b'].map((id) => [
    id,
    new MatrixEvent({
      type: 'm.room.message',
      event_id: id,
      room_id: ROOM_ID,
      origin_server_ts: 1,
      content: { msgtype: 'm.text', body: id },
    }),
  ])
);
const room = {
  roomId: ROOM_ID,
  getThread: () => undefined,
  findEventById: (id: string) => roots.get(id),
} as unknown as Room;
const list = (threadRootIds: string[], onThreadClick = vi.fn(), filterScopeKey?: string) => (
  <CompactRoomView
    room={room}
    threadRootIds={threadRootIds}
    threadRecordMap={new Map()}
    onThreadClick={onThreadClick}
    filterScopeKey={filterScopeKey}
    compactRoomScrollStateRef={{ current: new Map() }}
  />
);

const finger = (x: number, y: number) => ({ clientX: x, clientY: y, identifier: 1 });

beforeEach(() => {
  vi.useFakeTimers();
  menuProps.mockClear();
  setResolved.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const mockIOSPlatform = () => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone');
const cardFor = (id = '$a') =>
  document.querySelector<HTMLButtonElement>(`[data-thread-root-id="${id}"]`)!;
const touchPointer = (pointerId: number) => ({ pointerId, pointerType: 'touch', isPrimary: true });
const beginTouch = (target: Node, touch: ReturnType<typeof finger>, pointerId?: number) => {
  if (pointerId !== undefined) fireEvent.pointerDown(target, touchPointer(pointerId));
  fireEvent.touchStart(target, { touches: [touch] });
};
const liftTouch = (target: Node, touch: ReturnType<typeof finger>) =>
  fireEvent.touchEnd(target, { touches: [], changedTouches: [touch] });
const advanceLongPress = () => act(() => void vi.advanceTimersByTime(LONG_PRESS_MS));

it('opens the Compact thread once when an unrelated button appears under a stationary tap', () => {
  mockIOSPlatform();
  const onThreadClick = vi.fn();
  const view = (arrival: boolean) => (
    <>
      {list(['$a'], onThreadClick)}
      <div>{arrival && <button type="button">Unrelated live action</button>}</div>
    </>
  );
  const { rerender } = render(view(false));
  const leaf = cardFor().querySelector('[title="$a"]')!;
  const text = leaf.lastChild!;
  expect(text).toBeInstanceOf(Text);
  const clicks = vi.fn();
  leaf.addEventListener('click', clicks);
  const touch = finger(40, 60);
  beginTouch(text, touch, 7);
  rerender(view(true));
  expect(cardFor()).toContain(text);
  expect(liftTouch(text, touch)).toBe(false);
  expect(onThreadClick).toHaveBeenCalledExactlyOnceWith('$a', undefined, ['$a']);
  expect(clicks).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      target: leaf,
      detail: 1,
      pointerType: 'touch',
      pointerId: 7,
      clientX: 40,
      clientY: 60,
    })
  );
  leaf.addEventListener('click', (event) => event.stopPropagation(), { once: true });
  beginTouch(leaf, touch);
  expect(liftTouch(leaf, touch)).toBe(false);
  expect(clicks).toHaveBeenCalledTimes(2);
  expect(clicks).toHaveBeenLastCalledWith(expect.objectContaining({ pointerId: -1 }));
  expect(onThreadClick).toHaveBeenCalledTimes(1);
});

it.each(['touch lift', 'compatibility click'])(
  'opens the same Compact thread after a filter update via %s',
  (activation) => {
    mockIOSPlatform();
    const onThreadClick = vi.fn();
    const { rerender } = render(list(['$a'], onThreadClick, 'before'));
    const card = cardFor();
    const leaf = card.querySelector('[title="$a"]')!;
    const touch = finger(40, 60);
    const pointerId = -37;
    beginTouch(leaf, touch, pointerId);

    rerender(list(['$a'], onThreadClick, 'after'));
    expect(cardFor()).toBe(card);
    expect(cardFor().querySelector('[title="$a"]')).toBe(leaf);

    if (activation === 'touch lift') {
      liftTouch(leaf, touch);
    } else {
      fireEvent(
        card,
        new PointerEvent('click', {
          bubbles: true,
          cancelable: true,
          detail: 1,
          pointerId,
          pointerType: 'mouse',
        })
      );
    }
    expect(onThreadClick).toHaveBeenCalledExactlyOnceWith('$a', undefined, ['$a']);
  }
);

it('does not open another Compact thread when the pressed card is filtered out before lift', () => {
  mockIOSPlatform();
  const onThreadClick = vi.fn();
  const { rerender } = render(list(['$a', '$b'], onThreadClick));
  const original = cardFor();
  const touch = finger(40, 60);
  const pointerId = -37;
  beginTouch(original, touch, pointerId);

  rerender(list(['$b'], onThreadClick));
  expect(original.isConnected).toBe(false);
  const remaining = cardFor('$b');
  // WebKit can omit touchend and send a mouse compatibility click with the touch pointer ID.
  expect(
    fireEvent(
      remaining,
      new PointerEvent('click', {
        bubbles: true,
        cancelable: true,
        detail: 1,
        pointerId,
        pointerType: 'mouse',
      })
    )
  ).toBe(false);
  expect(onThreadClick).not.toHaveBeenCalled();

  beginTouch(remaining, touch, pointerId);
  expect(liftTouch(remaining, touch)).toBe(false);
  expect(onThreadClick).toHaveBeenCalledExactlyOnceWith('$b', undefined, ['$b']);
});

it('resumes the Compact row glides when a stationary tap dismisses a parked tray', () => {
  mockIOSPlatform();
  const motion = standInForListMotion();
  const onThreadClick = vi.fn();
  const { rerender } = render(list(['$a', '$b'], onThreadClick));
  const card = cardFor();
  const row = card.closest<HTMLElement>('[data-motion-row]')!;
  const track = card.closest<HTMLElement>('[data-compact-card-swipe="track"]')!;
  const pointer = (type: string, clientX: number, pointerId: number) =>
    fireEvent(
      card,
      new PointerEvent(type, {
        bubbles: true,
        clientX,
        clientY: 60,
        ...touchPointer(pointerId),
      })
    );

  pointer('pointerdown', 250, 7);
  pointer('pointermove', 240, 7);
  pointer('pointermove', 140, 7);
  pointer('pointerup', 140, 7);
  act(() => {
    vi.advanceTimersByTime(0);
  });
  expect(track.style.transform).not.toBe('');
  expect(row.querySelector('[data-parked="true"]')).not.toBeNull();

  rerender(list(['$b', '$a'], onThreadClick));
  expect(motion.glided()).toEqual(['$b', '$a']);
  const touch = finger(150, 60);
  // jsdom does not interpolate the in-flight translate.
  const computed = window.getComputedStyle.bind(window);
  const showing = vi
    .spyOn(window, 'getComputedStyle')
    .mockImplementation((element, pseudo) =>
      element.hasAttribute('data-motion-row')
        ? ({ translate: '0px 40px' } as CSSStyleDeclaration)
        : computed(element, pseudo)
    );
  pointer('pointerdown', 150, 9);
  showing.mockRestore();
  beginTouch(card, touch);
  expect(row.style.transition).toBe('none');
  pointer('pointerup', 150, 9);
  expect(row.style.transition).toBe('none');
  expect(liftTouch(card, touch)).toBe(false);
  expect(track.style.transform).toBe('');
  expect(onThreadClick).not.toHaveBeenCalled();
  expect(motion.glided()).toEqual(['$b', '$a']);
});

it('does not open a Compact thread after moving away and back or a browser pan', () => {
  mockIOSPlatform();
  const onThreadClick = vi.fn();
  render(list(['$a'], onThreadClick));
  const card = cardFor();
  const touch = finger(40, 60);
  const lift = () => liftTouch(card, touch);
  beginTouch(card, touch);
  fireEvent.touchMove(card, { touches: [finger(40, 90)] });
  fireEvent.touchMove(card, { touches: [touch] });
  expect(lift()).toBe(true);
  beginTouch(card, touch);
  fireEvent.pointerCancel(card, { pointerType: 'touch', isPrimary: true });
  expect(lift()).toBe(true);
  expect(onThreadClick).not.toHaveBeenCalled();
});

describe('a long press on a compact thread card', () => {
  it("opens the thread's menu at the finger after a long press on its card, and the lift opens no thread", async () => {
    mockIOSPlatform();
    const onThreadClick = vi.fn();
    render(list(['$a'], onThreadClick));
    const card = cardFor();
    const touch = finger(40, 60);
    beginTouch(card, touch);
    advanceLongPress();
    await act(async () => {}); // the menu is lazy
    expect(menuProps).toHaveBeenLastCalledWith(
      expect.objectContaining({ rootId: '$a', anchor: { x: 40, y: 60, width: 0, height: 0 } })
    );
    expect(liftTouch(card, touch)).toBe(false);
    expect(onThreadClick).not.toHaveBeenCalled();
  });

  it('opens no menu for a finger that swipes the card sideways', () => {
    render(list(['$a']));
    const shell = document.querySelector<HTMLElement>('[data-scroll-anchor="$a"]')!;
    fireEvent.touchStart(shell, { touches: [finger(40, 60)] });
    fireEvent.touchMove(shell, { touches: [finger(70, 60)] });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_MS);
    });
    expect(menuProps).not.toHaveBeenCalled();
  });

  it('keeps the native sideways swipe working while cancelling the long press', () => {
    const onThreadClick = vi.fn();
    render(list(['$a'], onThreadClick));
    const track = document.querySelector<HTMLElement>('[data-compact-card-swipe="track"]')!;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 100));
    track.setPointerCapture = vi.fn();
    const pointer = (type: string, x: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 60 });
      Object.assign(event, touchPointer(1));
      fireEvent(track, event);
    };

    pointer('pointerdown', 300);
    expect(fireEvent.touchStart(track, { touches: [finger(300, 60)] })).toBe(true);
    expect(fireEvent.touchMove(track, { touches: [finger(295, 60)] })).toBe(true);
    pointer('pointermove', 290);
    pointer('pointermove', 90);
    expect(track.style.transform).toBe('translateX(-210px)');
    // Only an active sideways swipe makes the list's native listener prevent default.
    // That must not stop the row's bubbling handler from cancelling the long press.
    expect(fireEvent.touchMove(track, { touches: [finger(90, 60)] })).toBe(false);
    advanceLongPress();
    expect(menuProps).not.toHaveBeenCalled();
    pointer('pointerup', 90);
    expect(fireEvent.touchEnd(track, { touches: [] })).toBe(true);
    expect(setResolved).toHaveBeenCalledWith('$a', true);
    expect(track.style.transform).toBe('');
    fireEvent.click(track.querySelector<HTMLButtonElement>('[data-thread-root-id]')!, {
      detail: 1,
    });
    expect(onThreadClick).not.toHaveBeenCalled();
  });
});

describe('a menu owns the compact card gesture', () => {
  it.each(['held finger', 'new swipe'])(
    'does not resolve beneath an open long-press menu with a %s',
    async (gesture) => {
      render(list(['$a']));
      const track = document.querySelector<HTMLElement>('[data-compact-card-swipe="track"]')!;
      vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 100));
      track.setPointerCapture = vi.fn();
      const pointer = (type: string, x: number) => {
        const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 60 });
        Object.assign(event, { pointerId: 1, pointerType: 'touch', isPrimary: true });
        fireEvent(track, event);
      };
      pointer('pointerdown', 300);
      fireEvent.touchStart(track, { touches: [finger(300, 60)] });
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_MS);
      });
      await act(async () => {});
      expect(menuProps).toHaveBeenCalled();
      if (gesture === 'new swipe') {
        pointer('pointerup', 300);
        fireEvent.touchEnd(track, { touches: [] });
        pointer('pointerdown', 300);
      }
      pointer('pointermove', 290);
      pointer('pointermove', 170);
      pointer('pointerup', 170);
      expect(setResolved).not.toHaveBeenCalled();
      expect(track.style.transform).toBe('');
    }
  );
});

it('releases the touch order hold when a long press consumes the click and its menu closes', async () => {
  const matches = HTMLElement.prototype.matches;
  vi.spyOn(HTMLElement.prototype, 'matches').mockImplementation(function (
    this: HTMLElement,
    selector: string
  ) {
    return selector === ':focus-visible' ? false : matches.call(this, selector);
  });
  const { rerender } = render(list(['$a', '$b']));
  const card = document.querySelector<HTMLElement>('[data-thread-root-id="$a"]')!;
  const pointer = (type: string) => {
    const event = new MouseEvent(type, { bubbles: true, clientX: 100, clientY: 60 });
    Object.assign(event, { pointerId: 1, pointerType: 'touch', isPrimary: true });
    fireEvent(card, event);
  };
  pointer('pointerdown');
  fireEvent.touchStart(card, { touches: [finger(100, 60)] });
  act(() => {
    vi.advanceTimersByTime(LONG_PRESS_MS);
  });
  await act(async () => {});
  expect(menuProps).toHaveBeenCalled();
  rerender(list(['$b', '$a']));
  const order = () =>
    [...document.querySelectorAll('[data-scroll-anchor]')].map((node) =>
      node.getAttribute('data-scroll-anchor')
    );
  expect(order()).toEqual(['$a', '$b']); // The open menu still holds the order.
  pointer('pointerup');
  pointer('pointerout');
  expect(fireEvent.touchEnd(card, { touches: [] })).toBe(false); // No click follows.
  const props = menuProps.mock.lastCall?.[0] as { onClose: () => void };
  act(() => props.onClose()); // Escape and other menu dismissals share this callback.
  expect(order()).toEqual(['$b', '$a']);
});

it('keeps another card swipeable while the pressed card menu is open', async () => {
  render(list(['$a', '$b']));
  const first = document.querySelector<HTMLElement>('[data-scroll-anchor="$a"]')!;
  fireEvent.touchStart(first, { touches: [finger(100, 60)] });
  act(() => {
    vi.advanceTimersByTime(LONG_PRESS_MS);
  });
  await act(async () => {});
  expect(menuProps).toHaveBeenLastCalledWith(expect.objectContaining({ rootId: '$a' }));
  fireEvent.touchEnd(first, { touches: [] });

  const track = document.querySelector<HTMLElement>(
    '[data-scroll-anchor="$b"] [data-compact-card-swipe="track"]'
  )!;
  vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 100));
  track.setPointerCapture = vi.fn();
  const pointer = (type: string, x: number) => {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 60 });
    Object.assign(event, { pointerId: 2, pointerType: 'touch', isPrimary: true });
    fireEvent(track, event);
  };
  pointer('pointerdown', 300);
  pointer('pointermove', 290);
  pointer('pointermove', 90);
  pointer('pointerup', 90);
  expect(setResolved).toHaveBeenCalledWith('$b', true);
});
