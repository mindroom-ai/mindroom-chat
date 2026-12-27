// @vitest-environment jsdom
import { ClientConfigProvider } from '../../config/useClientConfig';
import { color } from 'folds';
import { createClient, KnownMembership, MatrixEvent, Room, RoomEvent } from 'matrix-js-sdk';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { responseTargetKeys } from '../../lib/mindroomHttp';
import { computerServiceStorageKey } from '../../preferences/accountStorageKeys';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { putSession, removeSession } from '../../matrix/session/sessions';
import * as recallFeature from '../../search/RecallFeature';
import { RecallFeature, rememberRecallProvider } from '../../search/RecallFeature';
import {
  getRecallSettings,
  recallSessionId,
  setRecallSettings,
  type RecallApproval,
} from '../../search/recallSettings';
import { KitButton } from '../../ui/kit/Button';
import { Select, type SelectProps } from '../../ui/kit/Select';
import { TextField } from '../../ui/kit/TextField';
import { RecallSettings } from './RecallSettings';

const origin = 'https://search.example.test';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../matrix/openidAudience', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/openidAudience')>()),
  readOpenIdBinding: async () => true,
}));
vi.mock('../../search/recallWorkerClient', () => ({
  createRecallWorker: () => ({ send: vi.fn(), stop: vi.fn() }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mountSettings = (accessRoom = false, approval?: RecallApproval) => {
  const userId = '@reader:example.test';
  const login = {
    baseUrl: 'https://matrix.example.test',
    userId,
    deviceId: 'TEST',
    accessToken: 'fixture',
  };
  const mx = createClient({ ...login });
  const session = recallSessionId(mx)!;
  if (accessRoom) {
    const roomId = '!search:example.test';
    const agent = '@mindroom_fixture:example.test';
    const room = new Room(roomId, mx, userId);
    room.updateMyMembership(KnownMembership.Join);
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.member',
        room_id: roomId,
        state_key: agent,
        sender: agent,
        content: { membership: KnownMembership.Join },
      }),
      new MatrixEvent({
        type: 'io.mindroom.server',
        room_id: roomId,
        state_key: agent,
        sender: agent,
        content: { api_origin: origin },
      }),
    ]);
    mx.store.storeRoom(room);
  }
  if (approval) {
    putSession(login);
    setRecallSettings(session, { mode: 'meaning', approval });
  }
  let rendered!: ReturnType<typeof create>;
  act(() => {
    rendered = create(
      createElement(
        MatrixClientProvider,
        { value: mx },
        createElement(
          ClientConfigProvider,
          { value: { mindroom: { computers: { apiUrl: origin } } } },
          approval ? createElement(MemoryRouter, null, createElement(RecallFeature)) : null,
          createElement(RecallSettings)
        )
      )
    );
  });
  const serviceKey = computerServiceStorageKey(userId);
  const picker = (label: string) =>
    rendered.root
      .findAllByType(Select)
      .map((node) => node.props as SelectProps)
      .find((props) => props.ariaLabel === label);
  const kitButton = (label: string) =>
    rendered.root.findAllByType(KitButton).find((b) => b.props.children === label);
  return {
    session,
    picker,
    kitButton,
    loseRoute: () =>
      act(() => {
        localStorage.setItem(serviceKey, JSON.stringify(''));
        window.dispatchEvent(new StorageEvent('storage', { key: serviceKey }));
      }),
    leaveRoom: () =>
      act(async () => {
        const room = mx.getRooms()[0]!;
        room.updateMyMembership(KnownMembership.Leave);
        mx.emit(RoomEvent.MyMembership, room, KnownMembership.Leave, KnownMembership.Join);
        // Room routing coalesces membership events until the next task.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }),
    click: async (label: string) => {
      const button = kitButton(label);
      expect(button).toBeDefined();
      await act(async () => {
        (button!.props.onClick as () => void)();
      });
    },
    chooseServer: async () => {
      await act(async () => picker('recall.provider')!.onChange(origin));
    },
    enterText: (label: string, value: string) => {
      const field = rendered.root
        .findAllByType(TextField)
        .find((node) => node.props.label === label);
      expect(field).toBeDefined();
      act(() => {
        (field!.props.onChange as (event: { currentTarget: { value: string } }) => void)({
          currentTarget: { value },
        });
      });
    },
    shows: (key: string) => JSON.stringify(rendered.toJSON()).includes(`"${key}"`),
    findAlert: (key: string) =>
      rendered.root
        .findAllByProps({ role: 'alert' })
        .find(({ type, children }) => typeof type === 'string' && children.includes(key)),
    close: () => {
      act(() => rendered.unmount());
      localStorage.removeItem(serviceKey);
      if (approval) removeSession(session);
      setRecallSettings(session, { mode: 'off' });
    },
  };
};

const serverResponse = (response: Response) => {
  responseTargetKeys.set(response, origin);
  return response;
};

it.each<{
  cause: string;
  response: Response;
  key: string;
  accessRoom?: boolean;
  custom?: boolean;
}>([
  { cause: 'disabled status', response: Response.json({ enabled: false }), key: 'setupDisabled' },
  { cause: '404', response: new Response(null, { status: 404 }), key: 'setupDisabled' },
  {
    cause: '403 with no access room',
    response: new Response(null, { status: 403 }),
    key: 'setupForbidden',
  },
  {
    cause: '403 with an access room',
    response: new Response(null, { status: 403 }),
    key: 'setupForbiddenWithRoom',
    accessRoom: true,
  },
  { cause: '401 from MindRoom', response: new Response(null, { status: 401 }), key: 'setupFailed' },
  { cause: '503', response: new Response(null, { status: 503 }), key: 'setupFailed' },
  ...[403, 404].map((status) => ({
    cause: `${status} from a custom endpoint`,
    response: new Response(null, { status }),
    key: 'setupFailed',
    custom: true,
  })),
])(
  'explains $cause without reporting keyword matches',
  async ({ response, key, accessRoom, custom }) => {
    const request = custom
      ? vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
      : vi
          .spyOn(MindroomTransport.prototype, 'send')
          .mockResolvedValueOnce(serverResponse(response));
    const view = mountSettings(accessRoom);
    try {
      await view.click('recall.meaning');
      if (custom) {
        view.enterText('recall.endpoint', 'https://embeddings.example.test/v1/embeddings');
        view.enterText('recall.model', 'fixture');
      } else {
        await view.chooseServer();
      }
      expect(!!view.picker('recall.admissionRoom')).toBe(accessRoom ?? false);
      await view.click('recall.test');
      expect(request).toHaveBeenCalledTimes(1);
      const alert = view.findAlert(`recall.${key}`);
      expect(alert).toBeDefined();
      expect(alert?.props.style).toMatchObject({ color: color.Critical.Main });
      expect(view.shows('recall.unavailable')).toBe(false);
      expect(view.shows('recall.paused')).toBe(false);
      expect(view.shows('recall.approve')).toBe(false);
    } finally {
      view.close();
    }
  }
);

it('keeps an approved provider’s unavailable status visible when setup reopens', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.spyOn(MindroomTransport.prototype, 'send').mockResolvedValueOnce(
    serverResponse(Response.json({ enabled: false }))
  );
  const view = mountSettings(false, {
    kind: 'mindroom',
    destination: origin,
    model: 'fixture',
    provider: 'compatible',
    tags: [],
    signature: 'v1',
    dimensions: 2,
  });
  try {
    await act(async () => {});
    expect(view.shows('recall.approved')).toBe(true);
    expect(view.shows('recall.unavailable')).toBe(true);
    await view.click('recall.meaning');
    expect(view.picker('recall.provider')).toBeDefined();
    expect(view.shows('recall.unavailable')).toBe(true);
  } finally {
    view.close();
  }
});

it('opens provider setup without a setup hint when meaning search is already automatic', async () => {
  vi.spyOn(recallFeature, 'useRecallRuntime').mockReturnValue({
    revision: 0,
    runtime: {
      automatic: origin,
      history: { coverage: vi.fn() },
      meaning: { status: () => ({ ready: true }) },
    } as unknown as recallFeature.RecallRuntime,
  });
  const view = mountSettings();
  try {
    await view.click('recall.keywords');
    await view.click('recall.meaning');
    expect(view.picker('recall.provider')).toBeDefined();
    expect(view.shows('recall.automaticNotice')).toBe(true);
    expect(view.shows('recall.setupHint')).toBe(false);
  } finally {
    view.close();
  }
});

const setupActions = ['approve', 'leave the room', 'lose the route'] as const;
const testProviderSetup = async (next: (typeof setupActions)[number]) => {
  vi.spyOn(MindroomTransport.prototype, 'send')
    .mockResolvedValueOnce(
      serverResponse(
        Response.json({
          enabled: true,
          model: 'fixture',
          provider: 'compatible',
          tags: [],
          signature: 'v1',
          dimensions: 2,
          maxTextsPerRequest: 1,
          maxCharsPerText: 2000,
          maxRequestBytes: 131072,
          maxResponseBytes: 262144,
        })
      )
    )
    .mockResolvedValueOnce(
      serverResponse(
        Response.json({
          signature: 'v1',
          dimensions: 2,
          vectors: ['AACAPwAAAAA='],
        })
      )
    );
  const view = mountSettings(next === 'leave the room');
  try {
    expect(view.shows('recall.setupHint')).toBe(false);
    await view.click('recall.meaning');
    expect(view.shows('recall.setupHint')).toBe(true);
    await view.click('recall.keywords');
    expect(view.shows('recall.setupHint')).toBe(false);
    await view.click('recall.meaning');
    await view.chooseServer();
    if (next === 'leave the room')
      await act(async () => view.picker('recall.admissionRoom')!.onChange('!search:example.test'));
    await view.click('recall.test');
    expect(view.shows('recall.approve')).toBe(true);
    expect(view.shows('recall.setupHint')).toBe(true);
    expect(getRecallSettings(view.session).mode).toBe('keywords');
    if (next !== 'approve') {
      if (next === 'leave the room') await view.leaveRoom();
      else view.loseRoute();
      expect(view.kitButton('recall.test')?.props.disabled).toBe(true);
      expect(view.kitButton('recall.approve')).toBeUndefined();
      return;
    }
    await view.click('recall.approve');
    expect(getRecallSettings(view.session).mode).toBe('meaning');
    expect(view.shows('recall.setupHint')).toBe(false);
    await view.click('recall.meaning');
    expect(view.shows('recall.setupHint')).toBe(false);
  } finally {
    view.close();
  }
};
it.each(setupActions)('handles a successful provider test then %s', testProviderSetup);

it.each([
  { cause: 'history index', limited: true, cacheLimited: false },
  { cause: 'meaning cache', limited: false, cacheLimited: true },
  { cause: 'neither', limited: false, cacheLimited: false },
])('says when this device limits search: $cause', ({ limited, cacheLimited }) => {
  const runtime = {
    history: { coverage: () => ({ rooms: 1, titles: 1, passages: 1, limited }) },
    meaning: { status: () => ({ count: 1, cacheLimited }) },
  } as unknown as ReturnType<typeof recallFeature.useRecallRuntime>['runtime'];
  vi.spyOn(recallFeature, 'useRecallRuntime').mockReturnValue({ runtime } as ReturnType<
    typeof recallFeature.useRecallRuntime
  >);
  const view = mountSettings();
  try {
    expect(view.shows('recall.coverage')).toBe(true);
    expect(view.shows('recall.limited')).toBe(limited || cacheLimited);
    expect(view.findAlert('recall.limited')).toBeUndefined();
  } finally {
    view.close();
  }
});

it('asks for the key only when the exact approval has no retained provider offline', () => {
  const offline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const mx = createClient({ baseUrl: 'https://matrix.example', userId: '@reader:example.org' });
  const session = recallSessionId(mx)!;
  const info = {
    destination: 'https://provider.example',
    model: 'test',
    provider: 'custom',
    tags: [],
    signature: 'v1',
    dimensions: 2,
  };
  const approval: RecallApproval = {
    ...info,
    kind: 'custom',
    settings: {
      endpoint: info.destination,
      model: info.model,
      queryPrefix: '',
      documentPrefix: '',
      needsKey: true,
    },
  };
  setRecallSettings(session, { mode: 'meaning', approval });
  const view = () =>
    createElement(MatrixClientProvider, { value: mx }, createElement(RecallSettings));
  let rendered!: ReturnType<typeof create>;
  act(() => {
    rendered = create(view());
  });
  const hasHint = () => JSON.stringify(rendered.toJSON()).includes('recall.keyExpired');
  try {
    expect(hasHint()).toBe(true);
    rememberRecallProvider(mx, approval, { ...info, maxBatch: 1, embed: vi.fn() });
    act(() => rendered.update(view()));
    expect(hasHint()).toBe(false);
    act(() => setRecallSettings(session, { mode: 'meaning', approval: { ...approval } }));
    expect(hasHint()).toBe(true);
  } finally {
    act(() => rendered.unmount());
    setRecallSettings(session, { mode: 'off' });
    offline.mockRestore();
  }
});

it('tests and approves an existing keyed custom provider without a key', async () => {
  const destination = 'https://embeddings.example.test/v1/embeddings';
  const approval: RecallApproval = {
    kind: 'custom',
    destination,
    model: 'fixture',
    provider: 'OpenAI-compatible',
    tags: [],
    signature: 'previous',
    dimensions: 2,
    settings: {
      endpoint: destination,
      model: 'fixture',
      queryPrefix: '',
      documentPrefix: '',
      needsKey: true,
    },
  };
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const request = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0] }] }));
  const view = mountSettings(false, approval);
  try {
    await view.click('recall.meaning');
    view.enterText('recall.key', 'temporary-fixture');
    view.enterText('recall.key', '');
    await view.click('recall.test');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe(destination);
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).has('Authorization')).toBe(false);
    await view.click('recall.approve');
    expect(getRecallSettings(view.session)).toMatchObject({
      mode: 'meaning',
      approval: { destination, settings: { needsKey: false } },
    });
  } finally {
    view.close();
  }
});
