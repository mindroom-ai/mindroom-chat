// @vitest-environment jsdom
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useRoomEventOpenController,
  useRoomEventRouteOpenController,
} from './roomEventOpenController';

type ControllerOptions = Parameters<typeof useRoomEventOpenController>[0];

describe('useRoomEventOpenController thread jumps', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
  });

  const mount = (mountedTarget: HTMLElement | null, eventId?: string) => {
    const room = { roomId: '!room:example.org', findEventById: () => undefined };
    const threadId = '$root';
    const scrollEl = document.createElement('div');
    if (mountedTarget) scrollEl.appendChild(mountedTarget);
    const setFocusItem = vi.fn();
    const queueTarget = vi.fn();
    const scroll = {
      scrollToElement: vi.fn(() => true),
      scrollThreadEventIntoView: vi.fn(() => true),
    };
    let controller!: ReturnType<typeof useRoomEventOpenController>;

    function Probe({ eventId }: { eventId?: string }) {
      controller = useRoomEventOpenController({
        alive: () => true,
        effectiveViewMode: 'compact',
        hideMembershipEvents: false,
        hideNickAvatarEvents: false,
        ignoredUsersSet: new Set(),
        mx: {},
        room,
        roomThreadListThreads: [],
        overviewThreadRootIds: [],
        scrollRef: { current: scrollEl },
        ...scroll,
        scrollToItem: vi.fn(() => true),
        setFocusItem,
        setTimeline: vi.fn(),
        threadEventIndexMapRef: { current: new Map([['$m1', 1]]) },
        threadFilteredEvents: [],
        threadId,
        threadTargets: { queue: queueTarget },
      } as unknown as ControllerOptions);
      useRoomEventRouteOpenController({
        effectiveViewMode: 'compact',
        eventId,
        openRoomEventRoute: controller.openRoomEventRoute,
        roomId: room.roomId,
        roomOverviewOrderActive: false,
        threadId,
      });
      return null;
    }

    act(() => {
      renderer = create(createElement(Probe, { eventId }));
    });
    const updateRoute = (eventId?: string) =>
      act(() => renderer?.update(createElement(Probe, { eventId })));
    return { updateRoute, controller, scrollEl, setFocusItem, queueTarget, ...scroll };
  };

  it('leaves a cold root permalink to the opener but still queues an in-thread jump', async () => {
    const { controller, queueTarget } = mount(null);
    await act(async () => {
      await controller.openRoomEventRoute('$root', () => true, false);
    });
    expect(queueTarget).not.toHaveBeenCalled();
    await act(async () => {
      await controller.handleOpenEvent('$root');
    });
    expect(queueTarget).toHaveBeenCalledExactlyOnceWith({
      threadId: '$root',
      eventId: '$root',
      highlight: true,
      onScroll: undefined,
    });
  });

  it('applies instant, stopInView: false, and updateFocus: false for mounted and virtualized thread targets', async () => {
    const mounted = document.createElement('div');
    mounted.setAttribute('data-message-id', '$m1');
    const { controller, setFocusItem, scrollToElement } = mount(mounted);

    await act(() =>
      controller.handleOpenEvent('$m1', false, undefined, {
        behavior: 'instant',
        stopInView: false,
        updateFocus: false,
      })
    );
    expect(setFocusItem).not.toHaveBeenCalled();
    expect(scrollToElement).toHaveBeenCalledWith(mounted, {
      behavior: 'instant',
      align: 'center',
      stopInView: false,
    });

    // Default options still update focus and scroll smoothly with stopInView: true.
    await act(() => controller.handleOpenEvent('$m1', false));
    expect(setFocusItem).toHaveBeenCalledWith({
      eventId: '$m1',
      index: 1,
      scrollTo: false,
      highlight: false,
    });
    expect(scrollToElement).toHaveBeenLastCalledWith(mounted, {
      behavior: 'smooth',
      align: 'center',
      stopInView: true,
    });

    act(() => renderer?.unmount());
    renderer = undefined;

    // Virtualized retry target also forwards scrub options without touching focus.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const retry = mount(null);
    await act(() =>
      retry.controller.handleOpenEvent('$m1', false, undefined, {
        behavior: 'instant',
        stopInView: false,
        updateFocus: false,
      })
    );
    expect(retry.setFocusItem).not.toHaveBeenCalled();
    expect(retry.scrollThreadEventIntoView).toHaveBeenCalledWith('$m1');

    const laterTarget = document.createElement('div');
    laterTarget.setAttribute('data-message-id', '$m1');
    retry.scrollEl.appendChild(laterTarget);
    act(() => {
      frames.shift()?.(0);
    });
    expect(retry.scrollToElement).toHaveBeenCalledWith(laterTarget, {
      behavior: 'instant',
      align: 'center',
      stopInView: false,
    });
  });

  it.each(['current', 'cleared', 'missing reply'])('retries only a current route (%s)', (route) => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const retry = mount(null, '$m1');
    expect(retry.scrollThreadEventIntoView).toHaveBeenCalledExactlyOnceWith('$m1');
    expect(frames).toHaveLength(1);

    const row = document.createElement('div');
    row.setAttribute('data-message-id', '$m1');
    if (route === 'cleared') retry.updateRoute();
    if (route === 'missing reply') {
      // The replacement is missing, so it does not start a new indexed jump.
      retry.updateRoute('$missing');
      retry.scrollEl.appendChild(row);
    }

    act(() => frames.shift()?.(0));
    expect(retry.scrollToElement).not.toHaveBeenCalled();
    const current = route === 'current';
    expect(retry.scrollThreadEventIntoView).toHaveBeenCalledTimes(current ? 2 : 1);
    expect(frames).toHaveLength(current ? 1 : 0);
    if (!current) return;

    retry.scrollEl.appendChild(row);
    act(() => frames.shift()?.(0));
    expect(retry.scrollToElement).toHaveBeenCalledExactlyOnceWith(row, {
      behavior: 'smooth',
      align: 'center',
      stopInView: true,
    });
  });
});
