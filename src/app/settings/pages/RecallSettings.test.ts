// @vitest-environment jsdom
import { createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { responseTargetKeys } from '../../lib/mindroomHttp';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { rememberRecallProvider } from '../../search/RecallFeature';
import {
  getRecallSettings,
  recallSessionId,
  setRecallSettings,
  type RecallApproval,
} from '../../search/recallSettings';
import { KitButton } from '../../ui/kit/Button';
import { Select, type SelectProps } from '../../ui/kit/Select';
import { RecallSettings } from './RecallSettings';

const origin = 'https://search.example.test';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({ urls: [origin], pending: false }),
}));
vi.mock('../../matrix/openidAudience', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../matrix/openidAudience')>()),
  readOpenIdBinding: async () => true,
}));

afterEach(() => vi.restoreAllMocks());

const mountSettings = (accessRoom = false) => {
  const userId = '@reader:example.test';
  const mx = createClient({ baseUrl: 'https://matrix.example.test', userId });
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
  let rendered!: ReturnType<typeof create>;
  act(() => {
    rendered = create(
      createElement(MatrixClientProvider, { value: mx }, createElement(RecallSettings))
    );
  });
  const picker = (label: string) =>
    rendered.root
      .findAllByType(Select)
      .map((node) => node.props as SelectProps)
      .find((props) => props.ariaLabel === label);
  return {
    session,
    picker,
    click: async (label: string) => {
      const button = rendered.root.findAllByType(KitButton).find((b) => b.props.children === label);
      expect(button).toBeDefined();
      await act(async () => {
        (button!.props.onClick as () => void)();
      });
    },
    chooseServer: async () => {
      await act(async () => picker('recall.provider')!.onChange(origin));
    },
    shows: (key: string) => JSON.stringify(rendered.toJSON()).includes(`"${key}"`),
    close: () => {
      act(() => rendered.unmount());
      setRecallSettings(session, { mode: 'off' });
    },
  };
};

const serverResponse = (response: Response) => {
  responseTargetKeys.set(response, origin);
  return response;
};

it.each([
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
  { cause: '503', response: new Response(null, { status: 503 }), key: 'setupFailed' },
])(
  'explains a failed test from $cause without reporting keyword matches',
  async ({ response, key, accessRoom }) => {
    vi.spyOn(MindroomTransport.prototype, 'send').mockResolvedValueOnce(serverResponse(response));
    const view = mountSettings(accessRoom);
    try {
      await view.click('recall.meaning');
      await view.chooseServer();
      expect(!!view.picker('recall.admissionRoom')).toBe(accessRoom ?? false);
      await view.click('recall.test');
      expect(view.shows(`recall.${key}`)).toBe(true);
      expect(view.shows('recall.unavailable')).toBe(false);
      expect(view.shows('recall.paused')).toBe(false);
      expect(view.shows('recall.approve')).toBe(false);
    } finally {
      view.close();
    }
  }
);

it('shows the setup hint until approval, not merely until a successful test', async () => {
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
  const view = mountSettings();
  try {
    expect(view.shows('recall.setupHint')).toBe(false);
    await view.click('recall.meaning');
    expect(view.shows('recall.setupHint')).toBe(true);
    await view.click('recall.keywords');
    expect(view.shows('recall.setupHint')).toBe(false);
    await view.click('recall.meaning');
    await view.chooseServer();
    await view.click('recall.test');
    expect(view.shows('recall.approve')).toBe(true);
    expect(view.shows('recall.setupHint')).toBe(true);
    expect(getRecallSettings(view.session).mode).toBe('keywords');
    await view.click('recall.approve');
    expect(getRecallSettings(view.session).mode).toBe('meaning');
    expect(view.shows('recall.setupHint')).toBe(false);
    await view.click('recall.meaning');
    expect(view.shows('recall.setupHint')).toBe(false);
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
