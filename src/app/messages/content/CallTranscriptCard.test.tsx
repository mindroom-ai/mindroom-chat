// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act, lazy, useState } from 'react';
import { MatrixEvent, type IContent, type MatrixClient } from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallTranscript, CallTranscriptActionProps } from '@mindroom/client-sdk/core';
import { accountSettingsAtom } from '../../matrix/hooks/useAccountSettings';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { getSearchResultOpenTarget } from '../../search/searchResultOpenTarget';
import { resolveMessageCopyTexts } from '../messageCopyText';
import { RenderMessageContent } from './RenderMessageContent';

// The sidecar of a long message, as the attachment cache hands it to the long-text renderer.
const hydrateLongText = vi.hoisted(() => vi.fn());
vi.mock('../../event-store/cache/attachmentRepository', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hydrateCachedLongText: hydrateLongText,
}));

const { renderAction, reportBoundaryError } = vi.hoisted(() => ({
  renderAction: vi.fn<(props: CallTranscriptActionProps) => void>(),
  reportBoundaryError: vi.fn(),
}));
vi.mock('../../bug-reports/error-reporting/errorReporting', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportBoundaryError,
}));
vi.mock('../../plugins/pluginEntries', () => {
  function Action(props: CallTranscriptActionProps) {
    const [selected, setSelected] = useState(false);
    renderAction(props);
    return (
      <button type="button" data-test-action="primary" onClick={() => setSelected(true)}>
        {selected ? 'Selected' : 'Select'}
      </button>
    );
  }
  const Broken = (): never => {
    throw new Error('action failed');
  };
  const Waiting = lazy(() => new Promise<never>(() => undefined));
  return {
    pluginEntries: [
      {
        id: 'transcript-actions',
        version: '1.0.0',
        defaultEnabled: false,
        plugin: { callTranscriptActions: [{ id: 'select', Component: Action }] },
      },
      {
        id: 'more-actions',
        version: '1.0.0',
        defaultEnabled: false,
        plugin: {
          callTranscriptActions: [
            { id: 'broken', Component: Broken },
            { id: 'waiting', Component: Waiting },
            {
              id: 'select',
              Component: () => (
                <button type="button" data-test-action="secondary">
                  Select again
                </button>
              ),
            },
          ],
        },
      },
    ],
  };
});

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const CALLER = '@robin:example.org';
const COLLEAGUE = '@kai:example.org';
const STRANGER = '@visitor_42:other.example';
const LEFT = '@former:example.org';
const BANNED = '@banned:example.org';
const INVITED = '@invited:example.org';
const OTHER_AGENT = '@mindroom_research:example.org';
const PERSON = '@person:example.org';
const ROOM_ID = '!room:example.org';
// Members the loaded list leaves out (lazy loading skips who left), as the server has them.
const GONE = '@gone:example.org';
const ONLY_INVITED = '@only_invited:example.org';
const SERVER_MEMBERS: Record<string, { membership: string }> = {
  [GONE]: { membership: 'leave' },
  [ONLY_INVITED]: { membership: 'invite' },
};

const BODY = '📞 Voice call · 2 min\n\nTranscript\n\nRobin: Can you hear me?';
const FORMATTED =
  '<p>📞 Voice call · 2 min</p><details><summary>Transcript</summary>' +
  '<p><strong>Robin</strong>: Can you hear me?</p></details>';

const transcriptContent = (transcript: unknown): IContent => ({
  msgtype: 'm.text',
  body: BODY,
  format: 'org.matrix.custom.html',
  formatted_body: FORMATTED,
  'io.mindroom.call_transcript': transcript,
});

const VALID = {
  duration_seconds: 125,
  turns: [
    { sender: CALLER, text: 'Can you hear me?' },
    { sender: CALLER, text: 'The line was quiet for a second.' },
    { sender: AGENT, text: 'Yes, loud and clear.' },
    { sender: COLLEAGUE, text: 'Sorry, I joined late.' },
    { sender: CALLER, text: 'No problem.' },
  ],
};

// A long call: MindRoom keeps the transcript out of the preview event, in the sidecar only.
const sidecarPreview = (): IContent => ({
  msgtype: 'm.file',
  body: BODY.slice(0, 30),
  filename: 'message-content.json',
  info: { mimetype: 'application/json', size: 70_000 },
  url: 'mxc://example.org/sidecar',
  'io.mindroom.long_text': {
    version: 2,
    encoding: 'matrix_event_content_json',
    original_event_size: 70_000,
    preview_size: 30,
    is_complete_content: true,
  },
});

// Members by ID: display name (none for the colleague) and membership.
const MEMBERS: Record<string, { name?: string; membership: string }> = {
  [CALLER]: { name: 'Robin Tester', membership: 'join' },
  [AGENT]: { name: 'Helper', membership: 'join' },
  [COLLEAGUE]: { membership: 'join' },
  [OTHER_AGENT]: { name: 'Research', membership: 'join' },
  [LEFT]: { name: 'Former Member', membership: 'leave' },
  [BANNED]: { name: 'Banned Member', membership: 'ban' },
  [INVITED]: { name: 'Invited Member', membership: 'invite' },
};

describe('a voice call transcript message', () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    store = createStore();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    renderAction.mockClear();
    reportBoundaryError.mockClear();
    vi.restoreAllMocks();
  });

  const render = (
    content: IContent,
    sender = AGENT,
    highlightRegex?: RegExp,
    hydrate: boolean | undefined = undefined,
    {
      hasRoom = true,
      config = {},
      eventId = '$call',
      targetEventId,
      wireContent = content,
    }: {
      hasRoom?: boolean;
      config?: ClientConfig;
      eventId?: string | null;
      targetEventId?: string;
      wireContent?: IContent;
    } = {}
  ) => {
    const mEvent = new MatrixEvent({
      type: 'm.room.message',
      room_id: ROOM_ID,
      event_id: eventId ?? undefined,
      sender,
      origin_server_ts: 1,
      content: wireContent,
    });
    const member = (userId: string) => {
      const known = MEMBERS[userId];
      return known
        ? {
            userId,
            roomId: ROOM_ID,
            membership: known.membership,
            rawDisplayName: known.name ?? userId,
            getMxcAvatarUrl: () => undefined,
          }
        : null;
    };
    const room = {
      roomId: ROOM_ID,
      getMember: member,
      getMembers: () => Object.keys(MEMBERS).map(member),
      loadMembersIfNeeded: async () => true,
    };
    const mx = {
      getUserId: () => VIEWER,
      getRoom: (roomId: string) => (hasRoom && roomId === ROOM_ID ? room : null),
      getStateEvent: async (roomId: string, type: string, userId: string) => {
        const state = SERVER_MEMBERS[userId];
        if (roomId !== ROOM_ID || type !== 'm.room.member' || !state)
          throw new Error('M_NOT_FOUND');
        return state;
      },
      on: () => undefined,
      removeListener: () => undefined,
    } as unknown as MatrixClient;
    act(() =>
      root.render(
        <Provider store={store}>
          <MatrixClientProvider value={mx}>
            <ClientConfigProvider value={config}>
              <RenderMessageContent
                mEvent={mEvent}
                eventId={targetEventId}
                roomId={ROOM_ID}
                displayName="Helper"
                msgType={content.msgtype as string}
                ts={1}
                hydrateLongText={hydrate}
                getContent={(() => content) as never}
                urlPreview={false}
                highlightRegex={highlightRegex}
                htmlReactParserOptions={{}}
                linkifyOpts={{}}
              />
            </ClientConfigProvider>
          </MatrixClientProvider>
        </Provider>
      )
    );
    return room;
  };

  const card = () => container.querySelector<HTMLElement>('[data-call-transcript]');
  const toggle = () => card()?.querySelector<HTMLButtonElement>('button[aria-expanded]') ?? null;
  const groups = () =>
    Array.from(card()?.querySelectorAll<HTMLElement>('[data-call-transcript-group]') ?? []);
  const action = () => container.querySelector<HTMLButtonElement>('[data-test-action="primary"]');
  const enableActions = (...pluginIds: string[]) =>
    act(() =>
      store.set(accountSettingsAtom, { enabledPlugins: ['transcript-actions', ...pluginIds] })
    );

  it('mounts enabled actions after the core turns, isolates failures and suspension, and unmounts on collapse', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const room = render(transcriptContent(VALID));
    act(() => toggle()?.click());
    expect(renderAction).not.toHaveBeenCalled();
    act(() => toggle()?.click());
    enableActions('more-actions');
    expect(renderAction).not.toHaveBeenCalled();
    act(() => toggle()?.click());

    const expected: CallTranscript = { durationSeconds: 125, turns: VALID.turns };
    expect(renderAction).toHaveBeenCalledWith({ room, transcript: expected, eventId: '$call' });
    expect(renderAction.mock.lastCall?.[0].room).toBe(room);
    expect(groups()).toHaveLength(4);
    expect(groups()[3]?.parentElement?.nextElementSibling).toBe(action());
    expect(action()?.nextElementSibling?.getAttribute('data-test-action')).toBe('secondary');
    expect(reportBoundaryError).toHaveBeenCalledWith(
      expect.objectContaining({ message: '[plugin more-actions@1.0.0] action failed' }),
      expect.any(String)
    );

    act(() => toggle()?.click());
    expect(action()).toBeNull();
  });

  it('passes the Matrix event ID for identical transcripts without relying on IDs in the body', () => {
    enableActions();
    const content = { ...transcriptContent(VALID), event_id: '$embedded' };
    const show = (eventId: string | null) =>
      render(content, AGENT, /loud/i, undefined, { eventId });
    show('$first');
    expect(renderAction.mock.lastCall?.[0].eventId).toBe('$first');
    act(() => action()?.click());
    expect(action()?.textContent).toBe('Selected');
    show('$second');
    expect(renderAction.mock.lastCall?.[0].eventId).toBe('$second');
    expect(action()?.textContent).toBe('Select');

    renderAction.mockClear();
    show('~local');
    expect(renderAction).toHaveBeenCalled();
    expect(renderAction.mock.lastCall?.[0].eventId).toBeUndefined();
    renderAction.mockClear();
    show(null);
    expect(renderAction).toHaveBeenCalled();
    expect(renderAction.mock.lastCall?.[0].eventId).toBeUndefined();
  });

  it.each([
    ['$replacement', '$original', '$original'],
    ['$replacement', '$unrelated', '$replacement'],
    ['~local', '$original', undefined],
    [null, '$original', undefined],
  ])(
    'uses the original event ID only for a synced replacement with a matching target (%s, %s)',
    (eventId, targetEventId, expected) => {
      enableActions();
      const content = transcriptContent(VALID);
      const wireContent = {
        msgtype: content.msgtype,
        body: '* Replaced',
        'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
        'm.new_content': content,
      };
      // Search passes the wire edit event, its displayed replacement content, and the original target.
      const target = getSearchResultOpenTarget({ event_id: eventId ?? '', content: wireContent });
      expect(target.mainEventId).toBe('$original');
      render(content, AGENT, /loud/i, undefined, { eventId, targetEventId, wireContent });
      expect(renderAction).toHaveBeenCalled();
      expect(renderAction.mock.lastCall?.[0].eventId).toBe(expected);
    }
  );

  it('resets plugin state only when the transcript changes and respects deployment disablement', () => {
    enableActions();
    render(transcriptContent(VALID), AGENT, /loud/i);
    act(() => action()?.click());
    expect(action()?.textContent).toBe('Selected');
    render(transcriptContent({ ...VALID }));
    expect(action()?.textContent).toBe('Selected');

    const edited = transcriptContent({ ...VALID, turns: [{ sender: CALLER, text: 'Edited.' }] });
    render(edited);
    expect(action()?.textContent).toBe('Select');
    expect(renderAction.mock.lastCall?.[0].transcript.turns[0]?.text).toBe('Edited.');
    renderAction.mockClear();
    const config = { plugins: { 'transcript-actions': { enabled: false } } } as ClientConfig;
    render(edited, AGENT, undefined, undefined, { config });
    expect(action()).toBeNull();
    expect(renderAction).not.toHaveBeenCalled();
  });

  it.each([
    ['untrusted sender', VALID, PERSON, true],
    [
      'untrusted speaker',
      { ...VALID, turns: [{ sender: STRANGER, text: 'Preview' }] },
      AGENT,
      true,
    ],
    ['malformed transcript', { ...VALID, duration_seconds: 'long' }, AGENT, true],
    ['empty transcript', { ...VALID, turns: [] }, AGENT, true],
    ['unknown room', { ...VALID, turns: [{ sender: AGENT, text: 'Preview' }] }, AGENT, false],
  ])('never calls an action for %s', (_, data, sender, hasRoom) => {
    enableActions();
    render(transcriptContent(data), sender, /Preview|loud/i, undefined, { hasRoom });
    expect(renderAction).not.toHaveBeenCalled();
  });

  it('shows a call card with the duration and a closed transcript that names its turns', () => {
    render(transcriptContent(VALID));

    expect(card()).not.toBeNull();
    expect(card()?.textContent).toContain('Voice call');
    expect(card()?.textContent).toContain('2 min');
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle()?.textContent).toContain('Transcript');
    expect(toggle()?.textContent).toContain('5 turns');
    expect(groups()).toHaveLength(0);
    // The HTML fallback is not rendered beside it.
    expect(container.querySelector('details')).toBeNull();
    expect(container.textContent).not.toContain('📞');
  });

  it('opens the transcript as a chat: one name and avatar per run of turns by one speaker', () => {
    render(transcriptContent(VALID));
    act(() => toggle()?.click());

    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    const controls = toggle()?.getAttribute('aria-controls');
    expect(controls && container.querySelector(`[id="${controls}"]`)).toBeTruthy();
    const shown = groups().map((group) => ({
      sender: group.getAttribute('data-user-id'),
      name: group.querySelector('[data-call-transcript-name]')?.textContent,
      avatar: group
        .querySelector('[data-avatar-fallback-id]')
        ?.getAttribute('data-avatar-fallback-id'),
      texts: Array.from(group.querySelectorAll('[data-call-transcript-text]')).map(
        (text) => text.textContent
      ),
    }));
    expect(shown).toEqual([
      {
        sender: CALLER,
        name: 'Robin Tester',
        avatar: CALLER,
        texts: ['Can you hear me?', 'The line was quiet for a second.'],
      },
      { sender: AGENT, name: 'Helper', avatar: AGENT, texts: ['Yes, loud and clear.'] },
      // A member without a display name: the ID's localpart and a generated avatar.
      { sender: COLLEAGUE, name: 'kai', avatar: COLLEAGUE, texts: ['Sorry, I joined late.'] },
      { sender: CALLER, name: 'Robin Tester', avatar: CALLER, texts: ['No problem.'] },
    ]);

    act(() => toggle()?.click());
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(groups()).toHaveLength(0);
  });

  it('clips a long turn and shows the rest on request', () => {
    const dictation = Array.from({ length: 600 }, (_, index) => `word${index}`).join(' ');
    render(
      transcriptContent({
        duration_seconds: 900,
        turns: [
          { sender: CALLER, text: dictation },
          { sender: AGENT, text: 'Noted.' },
        ],
      })
    );
    act(() => toggle()?.click());
    const text = () => groups()[0]?.querySelector('[data-call-transcript-text]')?.textContent;
    const more = () =>
      groups()[0]?.querySelector<HTMLButtonElement>('button[data-call-transcript-more]') ?? null;

    expect(text()?.endsWith('…')).toBe(true);
    expect(text()?.length).toBeLessThan(1100);
    expect(more()?.textContent).toBe('Show more');
    expect(more()?.getAttribute('aria-expanded')).toBe('false');
    // A short turn has no button.
    expect(groups()[1]?.querySelector('button')).toBeNull();

    act(() => more()?.click());
    expect(text()).toBe(dictation);
    expect(more()?.textContent).toBe('Show less');
    expect(more()?.getAttribute('aria-expanded')).toBe('true');
  });

  it('names its button "Transcript" and the turn count, and shows only the count', () => {
    render(transcriptContent(VALID));

    const ids = toggle()?.getAttribute('aria-labelledby')?.split(' ') ?? [];
    const parts = ids.map((id) => container.querySelector<HTMLElement>(`[id="${id}"]`));
    expect(parts.map((part) => part?.textContent)).toEqual(['Transcript', '5 turns']);
    expect(parts.map((part) => part?.hidden)).toEqual([true, false]);
  });

  it("shows each speaker's time from the call's start beside their name", () => {
    // Within the call's 125 seconds.
    const at = [0, 4, 9, 52, 100];
    render(
      transcriptContent({
        ...VALID,
        turns: VALID.turns.map((each, index) => ({ ...each, offset_seconds: at[index] })),
      })
    );
    act(() => toggle()?.click());

    // A group shows its first turn's time.
    expect(
      groups().map((group) => {
        const time = group.querySelector(
          '[data-call-transcript-name] + [data-call-transcript-time] time'
        );
        return [time?.textContent, time?.getAttribute('datetime')];
      })
    ).toEqual([
      ['0:00', 'PT0S'],
      ['0:09', 'PT9S'],
      ['0:52', 'PT52S'],
      ['1:40', 'PT100S'],
    ]);
  });

  it('shows no times for a transcript without them', () => {
    render(transcriptContent(VALID));
    act(() => toggle()?.click());

    expect(groups()).toHaveLength(4);
    expect(card()?.querySelector('[data-call-transcript-time]')).toBeNull();
  });

  it('opens with the matches marked when a search matched a turn', () => {
    render(transcriptContent(VALID), AGENT, /loud/i);

    expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
    const marked = Array.from(card()?.querySelectorAll('[data-call-transcript-text] span') ?? [])
      .map((node) => node.textContent)
      .filter((text) => text === 'loud');
    expect(marked).toEqual(['loud']);
  });

  // Anyone can write the key with any sender in a turn: the card names only speakers it may.
  it.each([
    ['another agent', OTHER_AGENT],
    ['someone outside the room', STRANGER],
    ['someone who left the room', LEFT],
  ])('renders the HTML fallback when a turn is attributed to %s', (_, speaker) => {
    render(
      transcriptContent({
        duration_seconds: 60,
        turns: [
          { sender: CALLER, text: 'Approve the transfer.' },
          { sender: speaker, text: 'Approved.' },
        ],
      })
    );

    expect(card()).toBeNull();
    expect(container.querySelector('details summary')?.textContent).toBe('Transcript');
  });

  it('renders the HTML fallback for a malformed transcript', () => {
    render(transcriptContent({ duration_seconds: 'long', turns: VALID.turns }));

    expect(card()).toBeNull();
    expect(container.querySelector('details summary')?.textContent).toBe('Transcript');
  });

  it("renders the HTML fallback when a person's message carries the key", () => {
    render(transcriptContent(VALID), PERSON);

    expect(card()).toBeNull();
    expect(container.querySelector('details summary')?.textContent).toBe('Transcript');
  });

  describe('of a long call, whose transcript is only in the sidecar', () => {
    const flush = () => act(async () => {});

    beforeEach(() => {
      hydrateLongText.mockReset();
    });

    it('shows the call card once the sidecar is hydrated', async () => {
      hydrateLongText.mockResolvedValue(transcriptContent(VALID));
      render(sidecarPreview());
      await flush();

      expect(hydrateLongText).toHaveBeenCalled();
      expect(card()).not.toBeNull();
      expect(toggle()?.textContent).toContain('5 turns');
      act(() => toggle()?.click());
      expect(groups()).toHaveLength(4);
    });

    it('never invokes actions with a preview transcript, only with the hydrated content', async () => {
      enableActions();
      let finish!: (content: IContent) => void;
      hydrateLongText.mockImplementation(
        () =>
          new Promise<IContent>((resolve) => {
            finish = resolve;
          })
      );
      const preview = { ...sidecarPreview(), 'io.mindroom.call_transcript': VALID };
      render(preview, AGENT, /loud/i);
      expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
      expect(renderAction).not.toHaveBeenCalled();
      await act(async () =>
        finish(
          transcriptContent({
            ...VALID,
            turns: [{ sender: CALLER, text: 'Hydrated' }],
          })
        )
      );
      expect(renderAction.mock.lastCall?.[0].transcript.turns[0]?.text).toBe('Hydrated');
      renderAction.mockClear();
      render({ ...preview, url: 'mxc://example.org/new-sidecar' }, AGENT, /loud/i);
      expect(renderAction).not.toHaveBeenCalled();
    });

    it('does not invoke actions when the hydrated sidecar still carries nested preview metadata', async () => {
      enableActions();
      const preview = sidecarPreview();
      hydrateLongText.mockResolvedValue({
        ...transcriptContent(VALID),
        'm.new_content': { 'io.mindroom.long_text': preview['io.mindroom.long_text'] },
      });
      render(preview, AGENT, /loud/i);
      await flush();

      expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
      expect(groups()).toHaveLength(4);
      expect(renderAction).not.toHaveBeenCalled();
    });

    it('shows the preview while the sidecar is not hydrated', async () => {
      render(sidecarPreview(), AGENT, undefined, false);
      await flush();

      expect(hydrateLongText).not.toHaveBeenCalled();
      expect(card()).toBeNull();
      expect(container.textContent).toContain('Voice call');
    });

    it('shows no card for a sidecar whose turns name another agent', async () => {
      hydrateLongText.mockResolvedValue(
        transcriptContent({
          duration_seconds: 900,
          turns: [
            { sender: CALLER, text: 'Can you hear me?' },
            { sender: OTHER_AGENT, text: 'Yes.' },
          ],
        })
      );
      render(sidecarPreview());
      await flush();

      expect(hydrateLongText).toHaveBeenCalled();
      expect(card()).toBeNull();
      expect(container.querySelector('details summary')?.textContent).toBe('Transcript');
    });

    it("shows no card for a person's sidecar", async () => {
      hydrateLongText.mockResolvedValue(transcriptContent(VALID));
      render(sidecarPreview(), PERSON);
      await flush();

      expect(hydrateLongText).toHaveBeenCalled();
      expect(card()).toBeNull();
      expect(container.querySelector('details summary')?.textContent).toBe('Transcript');
    });
  });

  // MindRoom's router posts it in a call row's thread: the notes as the body.
  describe('of a call between people', () => {
    const ROUTER = '@mindroom_router:example.org';
    const NOTES = 'Decided to ship on Friday. Robin writes the release notes.';
    const notesContent = (transcript: unknown = VALID): IContent => ({
      msgtype: 'm.notice',
      body: NOTES,
      'io.mindroom.call_transcript': transcript,
      'io.mindroom.call_notes': { call_id: 'call-1' },
    });
    const PEOPLE = {
      duration_seconds: 720,
      turns: [
        { sender: CALLER, text: 'Shall we ship it on Friday?' },
        { sender: COLLEAGUE, text: 'Yes, and I will write the notes.' },
      ],
    };

    it('shows the notes as the card\'s text, under "Call" and how long it lasted', () => {
      enableActions();
      render(notesContent(PEOPLE), ROUTER);

      const header = card()?.querySelector('[data-call-transcript-header]');
      expect(header?.textContent).toContain('Call');
      expect(header?.textContent).not.toContain('Voice call');
      expect(header?.textContent).toContain('12 min');
      expect(card()?.querySelector('[data-call-transcript-notes]')?.textContent).toContain(NOTES);
      expect(toggle()?.textContent).toContain('2 turns');
      act(() => toggle()?.click());
      expect(groups()).toHaveLength(2);
      expect(action()).not.toBeNull();
    });

    it('separates remote turns from the recorder in the card, copy text, and SDK action', () => {
      enableActions();
      const notes = 'The release is ready.';
      const body = `${notes}\n\nTranscript (Others are unidentified, not the recorder):\nRobin Tester: Are we ready?\nOthers: Yes. All set. Ready. Let's go. Thanks.`;
      const remote = { sender: CALLER, speaker: 'others' };
      const content = {
        ...notesContent({
          duration_seconds: 720,
          source: 'external',
          app_name: 'Example Talk',
          turns: [
            { sender: CALLER, text: 'Are we ready?' },
            { ...remote, remote_speaker: 1, text: 'Yes.' },
            { ...remote, remote_speaker: 1, text: 'All set.' },
            { ...remote, remote_speaker: 2, text: 'Ready.' },
            { ...remote, remote_speaker: 1, text: "Let's go." },
            { ...remote, text: 'Thanks.' },
          ],
        }),
        body,
        format: 'org.matrix.custom.html',
        formatted_body: `<p>${notes}</p>`,
      };
      render(content, ROUTER);
      expect(card()?.querySelector('[data-call-transcript-header]')?.textContent).toContain(
        'Call in Example Talk'
      );
      expect(card()?.querySelector('[data-call-transcript-notes]')?.textContent).toBe(notes);
      act(() => toggle()?.click());

      const names = groups().map(
        (group) => group.querySelector('[data-call-transcript-name]')?.textContent
      );
      expect(names).toEqual(['Robin Tester', 'Speaker 1', 'Speaker 2', 'Speaker 1', 'Others']);
      for (const group of groups().slice(1)) {
        expect(group.getAttribute('data-user-id')).toBeNull();
        expect(group.querySelector('[data-call-transcript-avatar] svg')).not.toBeNull();
        expect(group.querySelector('[data-call-transcript-avatar] img')).toBeNull();
      }
      expect(
        [...groups()[1]!.querySelectorAll('[data-call-transcript-text]')].map((p) => p.textContent)
      ).toEqual(['Yes.', 'All set.']);
      const payload: CallTranscript | undefined = renderAction.mock.lastCall?.[0].transcript;
      expect(payload?.turns.map(({ remoteSpeaker }) => remoteSpeaker)).toEqual([
        undefined,
        1,
        1,
        2,
        1,
        undefined,
      ]);
      expect(resolveMessageCopyTexts(content, content, undefined, true)?.text).toBe(body);
    });

    it('shows an external summary only once, even when the plain body includes the turns', () => {
      const heading = 'Call in Example Talk · 12 min';
      render(
        {
          ...notesContent({ ...PEOPLE, source: 'external', app_name: 'Example Talk' }),
          body: `${heading}\n\nTranscript (Others are unidentified, not the recorder):\nRobin Tester: Shall we ship it on Friday?`,
          format: 'org.matrix.custom.html',
          formatted_body: `<p>${heading}</p>`,
        },
        ROUTER
      );
      expect(card()?.querySelector('[data-call-transcript-notes]')).toBeNull();
      expect(card()?.querySelector('[data-call-transcript-header]')?.textContent).toContain(
        'Call in Example Talk'
      );
      act(() => toggle()?.click());
      expect(groups()).toHaveLength(2);
    });

    it('shows the first turns of a transcript past the limits, then how many more there are', () => {
      enableActions();
      const half = 'word '.repeat(50_000);
      render(
        notesContent({
          duration_seconds: 7200,
          turns: [
            { sender: CALLER, text: half },
            { sender: COLLEAGUE, text: half },
            { sender: CALLER, text: 'One more thing.' },
          ],
        }),
        ROUTER
      );

      expect(toggle()?.textContent).toContain('3 turns');
      act(() => toggle()?.click());
      expect(groups()).toHaveLength(2);
      expect(card()?.textContent).not.toContain('One more thing.');
      expect(card()?.textContent).toContain('1 more turn not shown');
      expect(renderAction).not.toHaveBeenCalled();
    });

    it('keeps the transcript of speakers who were in the room and have left since', () => {
      render(
        notesContent({
          duration_seconds: 60,
          turns: [
            { sender: CALLER, text: 'Ship it?' },
            { sender: LEFT, text: 'Ship it.' },
            { sender: BANNED, text: 'Agreed.' },
          ],
        }),
        ROUTER
      );

      expect(card()?.querySelector('[data-call-transcript-notes]')?.textContent).toContain(NOTES);
      act(() => toggle()?.click());
      expect(
        groups().map((group) => group.querySelector('[data-call-transcript-name]')?.textContent)
      ).toEqual(['Robin Tester', 'Former Member', 'Banned Member']);
    });

    it('keeps the transcript of a speaker who left, whom the loaded members leave out', async () => {
      const said = (speaker: string) =>
        notesContent({
          duration_seconds: 60,
          turns: [
            { sender: CALLER, text: 'Ship it?' },
            { sender: speaker, text: 'Ship it.' },
          ],
        });
      render(said(GONE), ROUTER);
      await act(async () => {});
      act(() => toggle()?.click());
      expect(groups()).toHaveLength(2);

      // Not one who was only invited.
      render(said(ONLY_INVITED), ROUTER);
      await act(async () => {});
      expect(card()).toBeNull();
      expect(container.textContent).toContain(NOTES);
    });

    it.each([
      ['someone outside the room', STRANGER],
      ['someone only invited', INVITED],
      ['another agent', OTHER_AGENT],
    ])('shows only the notes while it names %s', (_, speaker) => {
      render(
        notesContent({ duration_seconds: 60, turns: [{ sender: speaker, text: 'Ship it.' }] }),
        ROUTER
      );

      expect(card()).toBeNull();
      expect(container.textContent).toContain(NOTES);
    });

    it('shows its body as text when nothing of the call could be transcribed', () => {
      render(
        {
          ...notesContent({ duration_seconds: 120, turns: [] }),
          body: 'Call · 2 min. Nothing could be transcribed.',
        },
        ROUTER
      );

      expect(card()).toBeNull();
      expect(container.textContent).toContain('Call · 2 min. Nothing could be transcribed.');
    });

    it('shows the one-line summary once, in the header, without a notes model', () => {
      render({ ...notesContent(PEOPLE), body: 'Call · 12 min' }, ROUTER);

      expect(card()?.querySelector('[data-call-transcript-notes]')).toBeNull();
      expect(container.textContent).not.toContain('Call · 12 min');
      expect(card()?.querySelector('[data-call-transcript-header]')?.textContent).toContain(
        '12 min'
      );
    });

    it("shows the notes in the card once a long call's sidecar is hydrated", async () => {
      hydrateLongText.mockReset();
      hydrateLongText.mockResolvedValue(notesContent(PEOPLE));
      render(
        {
          ...sidecarPreview(),
          body: NOTES,
          'io.mindroom.call_notes': { call_id: 'call-1' },
        },
        ROUTER
      );
      await act(async () => {});

      expect(card()?.querySelector('[data-call-transcript-notes]')?.textContent).toContain(NOTES);
      expect(toggle()?.textContent).toContain('2 turns');
    });

    it("shows the card once a long call's notice preview is hydrated", async () => {
      hydrateLongText.mockReset();
      hydrateLongText.mockResolvedValue(notesContent(PEOPLE));
      // A notice's preview stays a quiet notice, with the call it finishes beside the pointer.
      render(
        {
          ...sidecarPreview(),
          msgtype: 'm.notice',
          body: NOTES.slice(0, 30),
          'm.mentions': {},
          'io.mindroom.call_notes': { call_id: 'call-1' },
        },
        ROUTER
      );
      await act(async () => {});

      expect(hydrateLongText).toHaveBeenCalled();
      expect(card()?.querySelector('[data-call-transcript-header]')?.textContent).toContain(
        '12 min'
      );
      expect(card()?.querySelector('[data-call-transcript-notes]')?.textContent).toContain(NOTES);
      expect(toggle()?.textContent).toContain('2 turns');
    });

    it('does not cancel or restart unlisted speaker lookups when the transcript message re-renders', async () => {
      const content = notesContent({
        duration_seconds: 60,
        turns: [
          { sender: CALLER, text: 'Ship it?' },
          { sender: GONE, text: 'Ship it.' },
        ],
      });
      const mEvent = new MatrixEvent({
        type: 'm.room.message',
        room_id: ROOM_ID,
        event_id: '$call-stable',
        sender: ROUTER,
        origin_server_ts: 1,
        content,
      });
      let resolveState!: (value: { membership: string }) => void;
      const getStateEvent = vi.fn(
        () =>
          new Promise<{ membership: string }>((resolve) => {
            resolveState = resolve;
          })
      );
      const roomMembers = Object.entries(MEMBERS).map(([userId, known]) => ({
        userId,
        roomId: ROOM_ID,
        membership: known.membership,
        rawDisplayName: known.name ?? userId,
        getMxcAvatarUrl: () => undefined,
      }));
      const room = {
        roomId: ROOM_ID,
        getMember: (userId: string) => roomMembers.find((m) => m.userId === userId) ?? null,
        getMembers: () => roomMembers,
        loadMembersIfNeeded: async () => true,
      };
      const mx = {
        getUserId: () => VIEWER,
        getRoom: (roomId: string) => (roomId === ROOM_ID ? room : null),
        getStateEvent,
        on: () => undefined,
        removeListener: () => undefined,
        getHomeserverUrl: () => 'https://example.org',
        mxcUrlToHttp: (mxc: string) => `https://example.org/${encodeURIComponent(mxc)}`,
      } as unknown as MatrixClient;

      const renderWith = (nextContent: IContent) => {
        act(() => {
          root.render(
            <MatrixClientProvider value={mx}>
              <ClientConfigProvider value={{}}>
                <RenderMessageContent
                  mEvent={mEvent}
                  roomId={ROOM_ID}
                  displayName="Router"
                  msgType={String(nextContent.msgtype ?? 'm.notice')}
                  ts={1}
                  getContent={(() => nextContent) as never}
                  urlPreview={false}
                  htmlReactParserOptions={{}}
                  linkifyOpts={{}}
                />
              </ClientConfigProvider>
            </MatrixClientProvider>
          );
        });
      };

      // Initial render kicks off one getStateEvent lookup; card waits for it.
      renderWith(content);
      expect(getStateEvent).toHaveBeenCalledTimes(1);
      expect(card()).toBeNull();

      // Re-rendering with the same content (and again with a fresh shallow wrapper) must not
      // cancel the in-flight lookup or trigger a duplicate getStateEvent call.
      renderWith(content);
      renderWith({ ...content });
      expect(getStateEvent).toHaveBeenCalledTimes(1);
      expect(card()).toBeNull();

      // Resolving that first lookup reveals the transcript card.
      await act(async () => {
        resolveState({ membership: 'leave' });
      });
      expect(getStateEvent).toHaveBeenCalledTimes(1);
      expect(card()).not.toBeNull();
      act(() => toggle()?.click());
      expect(groups()).toHaveLength(2);

      // The old membership answer must not admit the next transcript before it is checked.
      renderWith({ ...content, 'io.mindroom.call_notes': { call_id: 'call-next' } });
      expect(getStateEvent).toHaveBeenCalledTimes(2);
      expect(card()).toBeNull();
    });
  });
});
