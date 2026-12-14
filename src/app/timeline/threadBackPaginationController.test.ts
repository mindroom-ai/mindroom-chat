import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { createBottomFollowOwner, requestBottomPin } from './bottomFollowOwner';
import type { ThreadPaginationRequest } from '../threads/open/threadSessionTypes';
import {
  useThreadBackPaginationController,
  type ThreadBackPaginationController,
} from './threadBackPaginationController';

const request: ThreadPaginationRequest = {
  lease: { roomId: '!room:test', threadId: '$thread', generation: 0 },
  direction: 'backward',
  requestId: 1,
};

type HarnessProps = {
  onRender: (controller: ThreadBackPaginationController) => void;
};

function Harness({ onRender }: HarnessProps) {
  onRender(useThreadBackPaginationController());
  return null;
}

const renderController = (): {
  getController: () => ThreadBackPaginationController;
  renderer: ReactTestRenderer;
} => {
  let controller: ThreadBackPaginationController | undefined;
  let renderer: ReactTestRenderer | undefined;

  act(() => {
    renderer = create(
      React.createElement(Harness, {
        onRender: (nextController) => {
          controller = nextController;
        },
      })
    );
  });

  return {
    getController: () => controller as ThreadBackPaginationController,
    renderer: renderer as ReactTestRenderer,
  };
};

describe('useThreadBackPaginationController', () => {
  it('begins back pagination by taking over from the opening pin', () => {
    const { getController, renderer } = renderController();

    act(() => {
      expect(getController().begin(request)).toBe(true);
    });

    expect(getController().owns(request)).toBe(true);
    expect(getController().isOpenBottomPinSuppressed()).toBe(true);

    renderer.unmount();
  });

  it('suppresses only future opening requests, leaving the explicit command applicable', () => {
    const { getController, renderer } = renderController();
    const controller = getController();
    const pins = { current: { count: 4, smooth: true } };
    const bottomFollow = createBottomFollowOwner(() => pins.current.count);

    expect(controller.requestOpenBottomPin(pins)).toBe(true);
    expect(pins.current).toEqual({ count: 5, smooth: false });
    bottomFollow.arm();
    requestBottomPin(pins, true);
    controller.suppressOpenBottomPin();
    expect(controller.requestOpenBottomPin(pins)).toBe(false);
    expect(pins.current).toEqual({ count: 6, smooth: true });
    expect(bottomFollow.shouldApply(6)).toBe(true);
    expect(bottomFollow.isArmed()).toBe(true);

    renderer.unmount();
  });

  it('allows future opening pins after a reset without reviving a canceled command', () => {
    const { getController, renderer } = renderController();
    const controller = getController();
    const pins = { current: { count: 1, smooth: false } };
    const bottomFollow = createBottomFollowOwner(() => pins.current.count);

    expect(controller.requestOpenBottomPin(pins)).toBe(true);
    bottomFollow.disarm();
    controller.suppressOpenBottomPin();
    expect(bottomFollow.shouldApply(2)).toBe(false);
    expect(controller.requestOpenBottomPin(pins)).toBe(false);

    controller.reset();
    expect(controller.isOpenBottomPinSuppressed()).toBe(false);
    expect(bottomFollow.shouldApply(2)).toBe(false);
    expect(controller.requestOpenBottomPin(pins)).toBe(true);
    expect(pins.current.count).toBe(3);
    expect(bottomFollow.shouldApply(3)).toBe(true);

    renderer.unmount();
  });
});

describe('backward request fencing', () => {
  it('refuses a second begin while a request owns back pagination', () => {
    const { getController, renderer } = renderController();
    getController().begin(request);
    expect(getController().begin({ ...request, requestId: 2 })).toBe(false);
    expect(getController().owns(request)).toBe(true);
    renderer.unmount();
  });
  it('an old finish cannot release a replacement request with a reused thread ID', () => {
    const { getController, renderer } = renderController();
    getController().begin(request);
    getController().reset();
    const next = { ...request, requestId: 2, lease: { ...request.lease, generation: 2 } };
    getController().begin(next);
    getController().finish(request);
    expect(getController().owns(next)).toBe(true);
    renderer.unmount();
  });
  it('finish releases back pagination for the next begin', () => {
    const { getController, renderer } = renderController();
    getController().begin(request);
    getController().finish(request);
    expect(getController().owns(request)).toBe(false);
    expect(getController().begin({ ...request, requestId: 2 })).toBe(true);
    renderer.unmount();
  });
});
