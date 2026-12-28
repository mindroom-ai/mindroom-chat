// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientEvent, MatrixEvent, SyncState } from 'matrix-js-sdk';
import {
  ChatUiActionContext,
  useChatUiActions,
  type ChatUiActionOptions,
} from './ChatUiActionProvider';
import { ChatUiActionButton } from './ChatUiActionButton';
import { atom, getDefaultStore } from 'jotai';
import { makeUiEvent, makeUiRoom } from './testUtils';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options: { defaultValue?: string }) => options?.defaultValue ?? key,
  }),
}));
// Whether the viewer may post in the room, and whether it was upgraded.
const posting = vi.hoisted(() => ({ allowed: true, tombstone: false }));
vi.mock('../matrix/hooks/useRoom', () => ({
  useRoom: () => ({ client: { getSafeUserId: () => '@alice:example.org' } }),
}));
vi.mock('../matrix/hooks/usePowerLevels', () => ({ usePowerLevelsContext: () => ({}) }));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({ event: () => posting.allowed }),
}));
vi.mock('../matrix/hooks/useStateEvent', () => ({
  useStateEvent: () => (posting.tombstone ? {} : undefined),
}));
const copyToClipboard = vi.hoisted(() => vi.fn(async (_text: string) => true));
vi.mock('../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/dom')>()),
  copyToClipboard,
}));

type HarnessProps = React.PropsWithChildren<ChatUiActionOptions>;
function Harness({ children, ...options }: HarnessProps) {
  const actions = useChatUiActions(options);
  return <ChatUiActionContext value={actions}>{children}</ChatUiActionContext>;
}

describe('Chat UI request buttons', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, 'mindroomDesktop');
    vi.restoreAllMocks();
  });

  const setup = (event = makeUiEvent()) => {
    const { mx, room } = makeUiRoom();
    vi.spyOn(room, 'findTimelineEventById').mockReturnValue(event);
    vi.spyOn(mx, 'isInitialSyncComplete').mockReturnValue(true);
    vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
    const perform = vi.fn();
    const navigate = vi.fn();
    let props: HarnessProps = {
      mx,
      room,
      threadId: '$thread',
      autoOpenFromHomeservers: ['example.org'],
      ready: true,
      hasUnsavedWork: () => false,
      perform,
      navigate,
      unavailable: () => undefined,
      children: <ChatUiActionButton event={event} />,
    };
    const render = (overrides: Partial<HarnessProps> = {}) => {
      props = { ...props, ...overrides };
      act(() =>
        root.render(
          <React.Suspense fallback={<span>Loading</span>}>
            <Harness {...props} />
          </React.Suspense>
        )
      );
    };
    render();
    return { mx, room, perform, navigate, render };
  };

  it('opens an inline canvas only when its button is activated', async () => {
    const event = makeUiEvent({
      action: 'show_canvas',
      inline: true,
      canvas: { title: 'Preview', html: '<p>Mockup</p>' },
    });
    const { mx, perform } = setup(event);
    event.event.origin_server_ts = Date.now();
    await act(() => mx.emit(ClientEvent.Event, event));
    expect(perform).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')!.click());
    expect(perform).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'show_canvas', inline: true })
    );
  });

  it('renders history passively, then opens it on an explicit click', async () => {
    const { perform } = setup();
    expect(perform).not.toHaveBeenCalled();
    expect(container.querySelector('button')?.textContent).toBe(
      'mindroomUi.threads.mindroomRoomViewHeader.showComputer'
    );
    await act(async () => container.querySelector('button')!.click());
    expect(perform).toHaveBeenCalledWith(expect.objectContaining({ action: 'show_computer' }));
  });

  it('routes a historical button to its own thread before executing', async () => {
    const { perform, navigate, render } = setup();
    render({ threadId: '$another' });
    await act(async () => container.querySelector('button')!.click());
    expect(navigate).toHaveBeenCalledWith('$thread');
    expect(perform).not.toHaveBeenCalled();
    render({ threadId: '$thread' });
    expect(perform).toHaveBeenCalledTimes(1);
    render();
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it('does not navigate or queue a historical button when departure is blocked', async () => {
    const { perform, navigate, render } = setup();
    const blockDeparture = vi.fn(() => true);
    render({ threadId: '$another', blockDeparture });
    expect(container.querySelector('button')?.disabled).toBe(false);
    await act(async () => container.querySelector('button')!.click());
    expect(blockDeparture).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    render({ threadId: '$thread' });
    expect(perform).not.toHaveBeenCalled();

    blockDeparture.mockReturnValue(false);
    render({ threadId: '$another' });
    await act(async () => container.querySelector('button')!.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith('$thread');
    render({ threadId: '$thread' });
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it('revalidates membership at click time instead of trusting previously rendered content', async () => {
    const { room, perform } = setup();
    room.currentState.setStateEvents([
      new MatrixEvent({
        event_id: '$left',
        type: 'm.room.member',
        room_id: room.roomId,
        sender: '@mindroom_helper:example.org',
        state_key: '@mindroom_helper:example.org',
        content: { membership: 'leave' },
      }),
    ]);
    await act(async () => container.querySelector('button')!.click());
    expect(perform).not.toHaveBeenCalled();
  });

  it('keeps an unavailable or human-controlled computer passive and explains why', () => {
    const { render, perform } = setup();
    render({ unavailable: () => 'Release computer control before opening another view.' });
    expect(container.querySelector('button')!.disabled).toBe(true);
    expect(container.textContent).toContain('Release computer control');
    expect(perform).not.toHaveBeenCalled();
  });

  it.each([{ inline: false }, { inline: true }])(
    'opens a canvas made for another member only when its button is activated (%j)',
    async ({ inline }) => {
      const event = makeUiEvent({
        action: 'show_canvas',
        inline,
        requester_id: '@bob:example.org',
        canvas: { title: 'Chapter 1', html: '<p>Once</p>' },
      });
      const { mx, perform } = setup(event);
      event.event.origin_server_ts = Date.now();
      await act(() => mx.emit(ClientEvent.Event, event));
      expect(perform).not.toHaveBeenCalled();
      expect(container.querySelector('button')?.textContent).toBe('Open canvas');
      await act(async () => container.querySelector('button')!.click());
      expect(perform).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'show_canvas', requesterId: '@bob:example.org' })
      );
    }
  );

  it('never offers another user any other action button', () => {
    setup(makeUiEvent({ requester_id: '@bob:example.org' }));
    expect(container.querySelector('button')).toBeNull();
  });

  it('keeps an unlisted homeserver passive while allowing the explicit button', async () => {
    const event = makeUiEvent();
    const { mx, perform, render } = setup(event);
    render({ autoOpenFromHomeservers: ['elsewhere.org'] });
    event.event.origin_server_ts = Date.now();
    await act(() => mx.emit(ClientEvent.Event, event));
    expect(perform).not.toHaveBeenCalled();
    expect(container.querySelector('button')!.disabled).toBe(false);
    await act(async () => container.querySelector('button')!.click());
    expect(perform).toHaveBeenCalledWith(expect.objectContaining({ action: 'show_computer' }));
  });

  it('does not auto-run a live request while the desktop window is hidden even if document.hasFocus() is true', async () => {
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { isWindowFocused: () => false },
    });
    const event = makeUiEvent();
    const { mx, perform } = setup(event);
    event.event.origin_server_ts = Date.now();
    await act(() => mx.emit(ClientEvent.Event, event));
    expect(perform).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')!.click());
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it('executes a fresh request once without executing the card during rerender', async () => {
    const event = makeUiEvent({}, { origin_server_ts: Date.now() + 5 });
    const { mx, perform, render } = setup(event);
    event.event.origin_server_ts = Date.now();
    await act(() => mx.emit(ClientEvent.Event, event));
    expect(perform).toHaveBeenCalledTimes(1);
    render();
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it.each([{ action: 'open_destination', destination: 'page/usage' }, { action: 'show_computer' }])(
    'keeps a live $action request passive if the conversation is not ready',
    async (metadata) => {
      const event = makeUiEvent(metadata);
      const { mx, perform, render } = setup(event);
      render({ ready: false });
      event.event.origin_server_ts = Date.now();
      await act(() => mx.emit(ClientEvent.Event, event));
      render({ ready: true });
      expect(perform).not.toHaveBeenCalled();
      await act(async () => container.querySelector('button')!.click());
      expect(perform).toHaveBeenCalledWith(expect.objectContaining(metadata));
    }
  );

  it('keeps a live panel request passive while a pane has unsaved work', async () => {
    const event = makeUiEvent();
    const { mx, perform, render } = setup(event);
    render({ hasUnsavedWork: () => true });
    event.event.origin_server_ts = Date.now();
    await act(() => mx.emit(ClientEvent.Event, event));
    expect(perform).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')!.click());
    expect(perform).toHaveBeenCalledWith(expect.objectContaining({ action: 'show_computer' }));
  });

  it.each([false, true])(
    'uses committed callbacks while a replacement render suspends (blocked: %s)',
    async (blocked) => {
      const event = makeUiEvent();
      const { mx, perform, render } = setup(event);
      const uncommittedPerform = vi.fn();
      const suspended = new Promise<void>(() => {
        // Keep the replacement render suspended while the committed listener receives an event.
      });
      let attemptedReplacement = false;
      function Suspend(): never {
        attemptedReplacement = true;
        throw suspended;
      }
      await act(async () => {
        React.startTransition(() => {
          render({
            perform: uncommittedPerform,
            unavailable: () => (blocked ? 'Replacement view is blocked' : undefined),
            children: <Suspend />,
          });
        });
      });
      expect(attemptedReplacement).toBe(true);
      expect(container.querySelector('button')?.textContent).toBe(
        'mindroomUi.threads.mindroomRoomViewHeader.showComputer'
      );
      event.event.origin_server_ts = Date.now();
      await act(() => mx.emit(ClientEvent.Event, event));
      expect(perform).toHaveBeenCalledTimes(1);
      expect(uncommittedPerform).not.toHaveBeenCalled();
    }
  );

  describe('a canvas while canvases are off in this app', () => {
    const canvasEvent = () =>
      makeUiEvent({
        action: 'show_canvas',
        canvas: { title: 'Weekly planning', html: '<p>Plan</p>' },
      });
    const status = () => container.querySelector('[role="status"]')?.textContent;
    const button = () => container.querySelector('button')!;

    // The composer's state as Room derives it; a test sets it as the user would change the draft.
    const composer = atom<'empty' | 'offered' | 'busy'>('empty');
    const offOptions = () => {
      const fill = vi.fn(() => getDefaultStore().set(composer, 'offered'));
      return { fill, textRequest: { offer: () => composer, fill } };
    };
    afterEach(() => {
      act(() => getDefaultStore().set(composer, 'empty'));
      Object.assign(posting, { allowed: true, tombstone: false });
    });

    it('says so beside the title and asks for a text version in the draft, sending nothing', async () => {
      const { fill, textRequest } = offOptions();
      const { render, perform } = setup(canvasEvent());
      render({
        textRequest,
      });
      expect(container.textContent).toContain('mindroomUi.uiActions.canvasOff');
      expect(button().textContent).toBe('mindroomUi.uiActions.askForText');
      expect(status()).toBe('mindroomUi.uiActions.askForTextStatus.hint');
      await act(async () => button().click());
      expect(fill).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: '$thread',
          canvas: expect.objectContaining({ title: 'Weekly planning' }),
        }),
        'mindroomUi.uiActions.textVersionRequest'
      );
      expect(status()).toBe('mindroomUi.uiActions.askForTextStatus.added');
      expect(perform).not.toHaveBeenCalled();
    });

    it('copies instead while the composer holds work, and asks again once it is empty', async () => {
      const { fill, textRequest } = offOptions();
      act(() => getDefaultStore().set(composer, 'busy'));
      const { render } = setup(canvasEvent());
      render({ textRequest });
      expect(status()).toBe('mindroomUi.uiActions.askForTextStatus.kept');
      expect(button().textContent).toBe('mindroomUi.uiActions.copyRequest');
      await act(async () => button().click());
      expect(fill).not.toHaveBeenCalled();
      expect(copyToClipboard).toHaveBeenCalledWith('mindroomUi.uiActions.textVersionRequest');
      expect(status()).toBe('mindroomUi.uiActions.askForTextStatus.copied');
      act(() => getDefaultStore().set(composer, 'empty'));
      expect(button().textContent).toBe('mindroomUi.uiActions.askForText');
      expect(status()).toBe('mindroomUi.uiActions.askForTextStatus.hint');
    });

    it.each([
      { allowed: false, tombstone: false },
      { allowed: true, tombstone: true },
    ])('offers no request where no composer shows (%j), and still says why', (state) => {
      Object.assign(posting, state);
      const { render } = setup(canvasEvent());
      render({ textRequest: offOptions().textRequest });
      expect(container.querySelector('button')).toBeNull();
      expect(container.textContent).toBe('mindroomUi.uiActions.canvasOff');
    });

    it('keeps Open canvas with its reason while it is only blocked for now (a call)', () => {
      const { render } = setup(canvasEvent());
      render({
        unavailable: () => 'End the call to open interactive panels.',
      });
      expect(button().textContent).toBe('Open canvas');
      expect(button().disabled).toBe(true);
      expect(container.textContent).toContain('End the call');
      expect(container.textContent).not.toContain('canvasOff');
    });
  });
});
