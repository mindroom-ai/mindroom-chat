// @vitest-environment jsdom
import { use, type ContextType } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { act as domAct } from 'react';
import { createRoot } from 'react-dom/client';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { MatrixEvent, type IContent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLongTextSource, hydrateLongTextSource } from '../../matrix/protocol/longText';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import type { PluginEvent } from '../../plugins/messageRenderers';
import type { MessageDecorationProps } from '../../plugins/messageDecoration';
import * as attachmentRepository from '../../event-store/cache/attachmentRepository';
import { RenderMessageContent } from './RenderMessageContent';
import { FileDownloadButton } from './FileHeader';
import { PasteAttachmentsContext } from '../pasteAttachments';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../html/react-custom-html-parser';

const mocks = vi.hoisted(() => ({
  reportBoundaryError: vi.fn(),
  chartRenders: vi.fn(),
  decoratedEvent: vi.fn<(event: MessageDecorationProps['event']) => void>(),
}));
vi.mock('../../bug-reports/error-reporting/errorReporting', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportBoundaryError: mocks.reportBoundaryError,
}));

// Plugins as a build lists them: one renders greetings, one fails on what it matches, and one fails
// on a chart until the chart has its series, as a reply that streams in does.
vi.mock('../../plugins/pluginEntries', () => {
  const pending = new Promise<never>(() => undefined);
  const Decorate = ({ event, children, canReplaceWholeAnswer }: MessageDecorationProps) => {
    mocks.decoratedEvent(event);
    if (event.content.decoration === 'throw') throw new Error('Failed decoration');
    if (event.content.decoration === 'wait') return use(pending);
    return (
      <>
        {event.content.decoration === 'alternate' && children ? 'Alternate prose' : children}
        <span
          data-effective-event-id={event.effectiveEventId}
          data-proof={event.revisionProof}
          data-can-replace-whole-answer={canReplaceWholeAnswer}
        >
          Reading detail for {event.eventId}
        </span>
      </>
    );
  };
  const greeting = ({ event }: { event: PluginEvent }) =>
    `plugin:${String(event.content['com.example.greeting'])} from ${event.sender} in ${String(
      event.roomId
    )} (${String(event.eventId)}, ${String(event.type)})`;
  return {
    pluginEntries: [
      {
        id: 'example',
        version: '1.0.0',
        plugin: {
          messageDecoration: [Decorate],
          messageRenderers: [
            {
              match: (event: PluginEvent) =>
                typeof event.content['com.example.greeting'] === 'string',
              Component: greeting,
            },
          ],
        },
      },
      {
        id: 'broken',
        version: '0.1.0',
        plugin: {
          messageRenderers: [
            {
              match: (event: PluginEvent) => event.content.explode === true,
              Component: () => {
                throw new Error('boom');
              },
            },
            {
              // Throws something that is not an Error.
              match: (event: PluginEvent) => event.content.explode === 'string',
              Component: () => {
                // eslint-disable-next-line @typescript-eslint/only-throw-error
                throw 'not an error';
              },
            },
            {
              // Throws a value with no text form at all.
              match: (event: PluginEvent) => event.content.explode === 'opaque',
              Component: () => {
                throw Object.create(null);
              },
            },
          ],
        },
      },
      {
        id: 'chart',
        version: '2.0.0',
        plugin: {
          messageRenderers: [
            {
              match: (event: PluginEvent) => typeof event.content['com.example.chart'] === 'object',
              Component: ({ event }: { event: PluginEvent }) => {
                mocks.chartRenders();
                const { series } = event.content['com.example.chart'] as { series?: string };
                if (!series) throw new Error('no series yet');
                return `chart:${series}`;
              },
            },
          ],
        },
      },
    ],
  };
});

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const PERSON = '@person:example.org';

const text = (fields: IContent): IContent => ({
  msgtype: 'm.text',
  body: 'Fallback body',
  ...fields,
});

describe('RenderMessageContent with client plugins', () => {
  let renderer: ReactTestRenderer | undefined;
  const mx = {
    getUserId: () => VIEWER,
    getSafeUserId: () => VIEWER,
    getHomeserverUrl: () => 'https://matrix.example.org',
  } as unknown as MatrixClient;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mocks.reportBoundaryError.mockReset();
    mocks.decoratedEvent.mockClear();
  });

  const encrypted = async (eventId: string, content: IContent, edited = false) => {
    const event = new MatrixEvent({
      event_id: eventId,
      room_id: '!room:example.org',
      sender: AGENT,
      type: 'm.room.encrypted',
      content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
    });
    await event.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: {
          type: 'm.room.message',
          content: {
            ...content,
            'io.mindroom.event_nonce': Buffer.alloc(32, edited ? 1 : 0).toString('base64url'),
            ...(edited && { 'm.new_content': content }),
          },
        },
      }),
    } as Pick<CryptoBackend, 'decryptEvent'> as CryptoBackend);
    return event;
  };

  /** The message's body: `content` is what the app shows, `original` the event's own. */
  const message = (
    sender: string,
    content: IContent,
    {
      config = {},
      original = content,
      groupedAttachment,
      attachmentEdit,
      pasteContext,
      timelineAnswer = false,
      passive = false,
      event,
      editedEvent,
      client = mx,
      threadId,
    }: {
      config?: ClientConfig;
      original?: IContent;
      groupedAttachment?: boolean;
      attachmentEdit?: MatrixEvent;
      pasteContext?: ContextType<typeof PasteAttachmentsContext>;
      timelineAnswer?: boolean;
      passive?: boolean;
      event?: MatrixEvent;
      editedEvent?: MatrixEvent;
      client?: MatrixClient;
      threadId?: string;
    } = {}
  ) => {
    const mEvent =
      event ??
      new MatrixEvent({
        type: 'm.room.message',
        room_id: '!room:example.org',
        event_id: '$message',
        sender,
        origin_server_ts: 1,
        content: original,
      });
    return (
      <PasteAttachmentsContext value={pasteContext}>
        <MatrixClientProvider value={client}>
          <ClientConfigProvider value={config}>
            <RenderMessageContent
              {...(timelineAnswer && {
                messageConversation: {
                  threadId,
                  latestEventId: '$message',
                  isLatestInConversation: true,
                },
              })}
              passive={passive}
              editedEvent={editedEvent}
              mEvent={mEvent}
              displayName="Sender"
              msgType={String(content.msgtype)}
              groupedAttachment={groupedAttachment}
              attachmentEdit={attachmentEdit}
              mediaAutoLoad={false}
              eventType="m.room.message"
              ts={1}
              getContent={(() => content) as never}
              urlPreview={false}
              htmlReactParserOptions={
                timelineAnswer
                  ? getReactCustomHtmlParser(mx, mEvent.getRoomId(), { linkifyOpts: LINKIFY_OPTS })
                  : {}
              }
              linkifyOpts={LINKIFY_OPTS}
            />
          </ClientConfigProvider>
        </MatrixClientProvider>
      </PasteAttachmentsContext>
    );
  };

  /** What the message renders as. */
  const render = (...args: Parameters<typeof message>): string => {
    act(() => {
      renderer = create(message(...args));
    });
    return JSON.stringify(renderer!.toJSON());
  };

  /** What the same rendered message shows once its props change, as when it is edited. */
  const update = (...args: Parameters<typeof message>): string => {
    act(() => renderer!.update(message(...args)));
    return JSON.stringify(renderer!.toJSON());
  };

  it('decorates only trusted full timeline text and preserves native prose when it fails', async () => {
    const content = text({ decoration: 'append' });
    const appended = render(AGENT, content, { timelineAnswer: true });
    expect(appended).toContain('Reading detail for ');
    expect(appended).toContain('Fallback body');
    expect(appended).toContain('"data-can-replace-whole-answer":true');
    await act(async () => {
      renderer!.update(message(AGENT, text({ decoration: 'wait' }), { timelineAnswer: true }));
    });
    expect(JSON.stringify(renderer!.toJSON())).toContain('Fallback body');
    expect(JSON.stringify(renderer!.toJSON())).not.toContain('Reading detail');
    for (const output of [
      update(AGENT, text({ decoration: 'throw' }), { timelineAnswer: true }),
      update(AGENT, content),
      update(AGENT, content, { timelineAnswer: true, passive: true }),
      update(PERSON, content, { timelineAnswer: true }),
      update(AGENT, content, {
        timelineAnswer: true,
        config: { plugins: { example: { enabled: false } } } as ClientConfig,
      }),
    ]) {
      expect(output).toContain('Fallback body');
      expect(output).not.toContain('Reading detail');
    }
  });

  it('can replace trailing answer prose without replacing tool controls or native links', () => {
    const content = text({
      decoration: 'alternate',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>🔧 <code>shell</code> [1]</p><p><a href="https://example.org">Source</a></p><p>Native answer</p>',
      'io.mindroom.tool_trace': {
        version: 2,
        events: [{ type: 'tool_call_completed', tool_name: 'shell' }],
      },
    });
    const output = render(AGENT, content, { timelineAnswer: true });
    expect(output).toContain('Alternate prose');
    expect(output).not.toContain('Native answer');
    expect(output).toContain('Source');
    expect(output).toContain('"data-can-replace-whole-answer":false');
    expect(renderer!.root.findAllByType('button')).not.toHaveLength(0);
  });

  const renderAlternateHtml = (formatted_body: string) =>
    render(
      AGENT,
      text({ decoration: 'alternate', format: 'org.matrix.custom.html', formatted_body }),
      { timelineAnswer: true }
    );

  it('keeps a native checklist even when the decorator replaces prose', () => {
    const shown = renderAlternateHtml(
      '<ul><li>[x] Done</li><li>[ ] Next</li></ul><p>Checklist complete.</p>'
    );
    expect(shown).toContain('Done');
    expect(shown).toContain('Next');
    expect(shown).toContain('checkbox');
    expect(shown).toContain('Alternate prose');
    expect(shown).toContain('"data-can-replace-whole-answer":false');
  });

  it('retries a failed decorator on a corrected revision', () => {
    const original = text({ decoration: 'throw' });
    expect(render(AGENT, original, { timelineAnswer: true })).toContain('Fallback body');
    const fixed = update(AGENT, text({ decoration: 'append' }), {
      timelineAnswer: true,
      original,
      editedEvent: new MatrixEvent({ event_id: '$edit' }),
    });
    expect(fixed).toContain('Reading detail');
  });

  it('keeps a link the native renderer makes from a bare URL while replacing trailing prose', () => {
    const url = 'https://example.org/field-guide';
    const shown = renderAlternateHtml(
      `<p>Read the <strong>guide at ${url}</strong></p><p>Native answer</p>`
    );
    expect(shown).toContain('Alternate prose');
    expect(shown).not.toContain('Native answer');
    expect(
      renderer!.root.findAllByType('a').map((link) => (link.props as { href: string }).href)
    ).toContain(url);
  });

  it.each([
    ['<a href="https://example.org">the guide</a>', ''],
    ['<code>the index</code>', ''],
    ['<a href="https://example.org">the guide</a>', '<p>Separate answer.</p>'],
  ])('keeps an inline run containing %s intact before %j', (control, trailing) => {
    const shown = renderAlternateHtml(`See ${control} for details.${trailing}`);
    expect(shown).toContain(' for details.');
    expect(shown).not.toContain('Separate answer.');
    if (trailing) expect(shown).toContain('Alternate prose');
    else expect(shown).not.toContain('Alternate prose');
    expect(shown).toContain('Reading detail');
    expect(shown).toContain('"data-can-replace-whole-answer":false');
  });

  it.each([
    ['alternate', 'Plain hydrated prose'],
    ['throw', 'Plain hydrated prose'],
    ['wait', 'Plain hydrated prose'],
    ['alternate', 'Read https://example.org/guide for details.'],
  ] as const)('handles a hydrated body-only sidecar with %s: %s', async (decoration, body) => {
    const preview = {
      msgtype: 'm.file',
      body: 'Preview response',
      decoration,
      url: `mxc://example.org/${decoration}-${body.startsWith('Read') ? 'link' : 'plain'}`,
      info: { mimetype: 'application/json' },
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    };
    await hydrateLongTextSource(
      getLongTextSource(preview)!,
      async () => JSON.stringify(text({ body })),
      mx
    );
    await act(async () => {
      renderer = create(message(AGENT, preview, { timelineAnswer: true }));
    });
    const shown = JSON.stringify(renderer!.toJSON());
    const link = body.startsWith('Read');
    expect(shown).not.toContain('Preview response');
    if (decoration === 'alternate' && !link) {
      expect(shown).toContain('Alternate prose');
      expect(shown).not.toContain(body);
    } else {
      expect(shown).not.toContain('Alternate prose');
      expect(shown).toContain(link ? ' for details.' : body);
    }
    if (link) {
      expect(
        renderer!.root.findAllByType('a').map((item) => (item.props as { href: string }).href)
      ).toContain('https://example.org/guide');
    }
  });

  it.each([false, true])(
    'passes hydrated prose and only missing extension metadata to the decoration (HTML: %s)',
    async (html) => {
      const preview = {
        msgtype: 'm.file',
        body: 'Outer preview',
        format: 'org.matrix.custom.html',
        formatted_body: '<p>Outer preview</p>',
        url: `mxc://example.org/hydrated-answer-${html}`,
        info: { mimetype: 'application/json' },
        decoration: 'append',
        'com.example.label': null,
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      };
      const full = text({
        body: 'Full sidecar answer',
        decoration: 'alternate',
        'com.example.label': 'Sidecar does not override this',
        'com.example.reading_aid': {
          notes: ['Sidecar description', { 'io.mindroom.event_nonce': 'nested nonce' }],
        },
        sidecarFlag: true,
        'm.extra': true,
        'org.matrix.extra': true,
        'io.mindroom.extra': true,
        'com.mindroom.extra': true,
        'chat.mindroom.extra': true,
        'io.mindroom.event_nonce': 'sidecar value is not an event nonce',
        ...(html && {
          format: 'org.matrix.custom.html',
          formatted_body: '<p>Full <b>sidecar answer</b></p>',
        }),
      });
      await hydrateLongTextSource(
        getLongTextSource(preview)!,
        async () => JSON.stringify(full),
        mx
      );
      await act(async () => {
        renderer = create(message(AGENT, preview, { timelineAnswer: true }));
      });
      const event = mocks.decoratedEvent.mock.lastCall?.[0];
      expect(event).toMatchObject({
        eventId: '$message',
        effectiveEventId: '$message',
        content: { body: full.body, decoration: 'append', 'com.example.label': null },
      });
      expect(event?.content['com.example.reading_aid']).toEqual({
        notes: ['Sidecar description', {}],
      });
      for (const key of [
        'sidecarFlag',
        'm.extra',
        'org.matrix.extra',
        'io.mindroom.extra',
        'com.mindroom.extra',
        'chat.mindroom.extra',
      ]) {
        expect(Object.hasOwn(event!.content, key)).toBe(false);
      }
      expect(event?.content.msgtype).toBe('m.file');
      expect(full['com.example.reading_aid']).toEqual({
        notes: ['Sidecar description', { 'io.mindroom.event_nonce': 'nested nonce' }],
      });
      expect(event?.content.format).toBe(full.format);
      expect(event?.content.formatted_body).toBe(full.formatted_body);
      if (!html) {
        expect(event?.content).not.toHaveProperty('format');
        expect(event?.content).not.toHaveProperty('formatted_body');
      }
      expect(event?.content).not.toHaveProperty('io.mindroom.event_nonce');
      const shown = JSON.stringify(renderer!.toJSON());
      expect(shown).not.toContain('Alternate prose');
      expect(shown).toContain('"data-can-replace-whole-answer":true');
    }
  );

  it.each([false, true])(
    'withdraws decoration during sidecar replacement (encrypted: %s)',
    async (sealed) => {
      const preview = (revision: string) => ({
        msgtype: 'm.file',
        body: `Preview ${revision}`,
        url: `mxc://example.org/reading-${revision}`,
        info: { mimetype: 'application/json' },
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      });
      const first = preview('first');
      const second = { ...preview('second'), body: '' };
      const fullFirst = text({
        body: 'First full response',
        'com.example.reading_aid': 'First metadata',
        format: 'org.matrix.custom.html',
        formatted_body: '<p>First full response</p>',
      });
      await hydrateLongTextSource(
        getLongTextSource(first)!,
        async () => JSON.stringify(fullFirst),
        mx
      );
      let finish!: (content: IContent) => void;
      const pending = new Promise<IContent>((resolve) => {
        finish = resolve;
      });
      vi.spyOn(attachmentRepository, 'hydrateCachedLongText').mockImplementation((_mx, source) =>
        source.mxcUri === second.url ? pending : Promise.resolve(fullFirst)
      );

      const event = sealed ? await encrypted('$message', first) : undefined;
      const editedEvent = sealed
        ? await encrypted('$edit', second, true)
        : new MatrixEvent({ event_id: '$edit' });
      const digest = vi.fn(async () => new ArrayBuffer(32));
      vi.stubGlobal('crypto', { subtle: { digest } });
      render(AGENT, first, { timelineAnswer: true, event });
      await act(async () => {});
      expect(digest).toHaveBeenCalledTimes(sealed ? 1 : 0);
      const shown = JSON.stringify(renderer!.toJSON());
      expect(shown).toContain('First full response');
      expect(shown).toContain('Reading detail');
      expect(mocks.decoratedEvent.mock.lastCall?.[0].content['com.example.reading_aid']).toBe(
        'First metadata'
      );

      const waiting = update(AGENT, second, {
        timelineAnswer: true,
        original: first,
        event,
        editedEvent,
      });
      expect(waiting).toContain('First full response');
      expect(waiting).not.toContain('Reading detail');
      expect(digest).toHaveBeenCalledTimes(sealed ? 1 : 0);

      await act(async () =>
        finish(text({ body: 'Second full response', 'com.example.reading_aid': 'Edited metadata' }))
      );
      expect(mocks.decoratedEvent.mock.lastCall?.[0].content['com.example.reading_aid']).toBe(
        'Edited metadata'
      );
      const updated = JSON.stringify(renderer!.toJSON());
      expect(updated).toContain('Second full response');
      expect(updated).not.toContain('First full response');
      expect(updated).toContain('Reading detail');
      expect(renderer!.root.findByProps({ 'data-effective-event-id': '$edit' })).toBeTruthy();
      expect(digest).toHaveBeenCalledTimes(sealed ? 2 : 0);
    }
  );

  it('withdraws a proof before repainting an edit or another account or scope, retaining native focus', async () => {
    const content = text({
      format: 'org.matrix.custom.html',
      formatted_body:
        '<details open><summary>Source notes</summary>Native notes</details><p>Answer.</p>',
    });
    const event = await encrypted('$message', content);
    const edit = await encrypted('$edit', content, true);
    const finishes: Array<(data: ArrayBuffer) => void> = [];
    const digest = vi.fn(() => new Promise<ArrayBuffer>((resolve) => finishes.push(resolve)));
    vi.stubGlobal('crypto', { subtle: { digest } });
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const render = (editedEvent?: MatrixEvent, client = mx, threadId?: string) =>
      domAct(() => {
        root.render(
          message(AGENT, content, {
            timelineAnswer: true,
            event,
            editedEvent,
            client,
            threadId,
          })
        );
      });
    const finish = (index: number) =>
      domAct(async () => {
        finishes[index]?.(new Uint8Array(32).fill(index).buffer);
      });
    const proof = () => container.querySelector<HTMLElement>('[data-proof]')?.dataset.proof;
    try {
      domAct(() => {
        root.render(
          message(AGENT, content, {
            timelineAnswer: true,
            event,
            config: { plugins: { example: { enabled: false } } } as unknown as ClientConfig,
          })
        );
      });
      expect(digest).not.toHaveBeenCalled();
      render();
      const summary = container.querySelector('summary')!;
      summary.tabIndex = 0;
      summary.focus();
      expect(document.activeElement).toBe(summary);
      expect(container.querySelector('[data-effective-event-id]')).toBeNull();
      await finish(0);
      expect(proof()).toBe(Buffer.alloc(32).toString('base64url'));
      expect(container.querySelector('[data-can-replace-whole-answer="false"]')).not.toBeNull();

      render(edit);
      expect(container.querySelector('[data-effective-event-id]')).toBeNull();
      const account = { ...mx, getUserId: () => '@other:example.org' } as MatrixClient;
      render(edit, account);
      await finish(1);
      expect(proof()).toBeUndefined();
      await finish(2);
      expect(proof()).toBe(Buffer.alloc(32, 2).toString('base64url'));
      render(edit, account, '$thread');
      expect(proof()).toBeUndefined();
      expect(container.querySelector('summary')).toBe(summary);
      expect(document.activeElement).toBe(summary);
      expect(container.textContent).toContain('Answer.');
    } finally {
      domAct(() => root.unmount());
      await finish(3);
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it('keeps the native disclosure mounted when a streaming notice becomes a decorated answer', () => {
    const content = text({
      format: 'org.matrix.custom.html',
      formatted_body:
        '<details><summary>Source notes</summary>Native notes</details><p>Answer.</p>',
    });
    const original = { ...content, msgtype: 'm.notice', 'io.mindroom.stream_status': 'streaming' };
    expect(render(AGENT, original, { timelineAnswer: true })).not.toContain('Reading detail');
    const disclosure = renderer!.root.findByType('details');
    const paused = { ...content, 'io.mindroom.stream_status': 'approval_pending' };
    expect(update(AGENT, paused, { timelineAnswer: true })).not.toContain('Reading detail');
    const shown = update(
      AGENT,
      { ...content, 'io.mindroom.stream_status': 'completed' },
      {
        timelineAnswer: true,
        original,
      }
    );
    expect(shown).toContain('Reading detail');
    expect(renderer!.root.findByType('details') === disclosure).toBe(true);
  });

  it("renders an agent's message through the plugin that matches it", () => {
    const shown = render(AGENT, text({ 'com.example.greeting': 'Hello' }), {
      timelineAnswer: true,
    });
    expect(shown).toContain(
      `plugin:Hello from ${AGENT} in !room:example.org ($message, m.room.message)`
    );
    expect(shown).not.toContain('Fallback body');
    expect(shown).not.toContain('Reading detail');
  });

  it('gives the plugin the content the app shows, such as the latest edit', () => {
    const shown = render(AGENT, text({ 'com.example.greeting': 'Edited' }), {
      original: text({ 'com.example.greeting': 'Original' }),
    });
    expect(shown).toContain('plugin:Edited');
    expect(shown).not.toContain('Original');
  });

  it("renders a person's message with the same content as core does", () => {
    const shown = render(PERSON, text({ 'com.example.greeting': 'Hello' }));
    expect(shown).toContain('Fallback body');
    expect(shown).not.toContain('plugin:');
  });

  it('renders core when config.json turns the plugin off', () => {
    const config = { plugins: { example: { enabled: false } } } as unknown as ClientConfig;
    const shown = render(AGENT, text({ 'com.example.greeting': 'Hello' }), { config });
    expect(shown).toContain('Fallback body');
    expect(shown).not.toContain('plugin:');
  });

  it.each([
    ['m.image', 'scan.png', 'image/png'],
    ['m.video', 'scan.mp4', 'video/mp4'],
    ['m.file', 'scan.zip', 'application/zip'],
  ])('keeps host actions when a plugin replaces a grouped %s body', (msgtype, body, mimetype) => {
    const media = { msgtype, body, info: { mimetype }, url: 'mxc://example.org/scan' };
    const shown = render(
      AGENT,
      { ...media, 'com.example.greeting': 'Preview' },
      { groupedAttachment: true }
    );
    expect(shown).toContain('plugin:Preview');
    expect(shown).toContain(`"aria-label":"Copy Link: ${body}"`);
    expect(shown).toContain(`"aria-label":"Download ${body}"`);

    // If the plugin fails, only core renders the controls.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const recovered = update(AGENT, { ...media, explode: true }, { groupedAttachment: true });
    expect(recovered.split(`"aria-label":"Copy Link: ${body}"`)).toHaveLength(2);
    expect(recovered.split(`"aria-label":"Download ${body}"`)).toHaveLength(2);
  });

  it('keeps links to folded pastes when a plugin replaces their caption', () => {
    const ids = ['111111', '222222', '333333'];
    const pasteContext = {
      autoPreview: false,
      hiddenEventIds: new Set(['$111111', '$222222']),
      pastes: new Map(
        ids.map((hex) => {
          const id = `paste-${hex}`;
          const event = new MatrixEvent({
            room_id: '!room:example.org',
            event_id: `$${hex}`,
            type: 'm.room.message',
            sender: AGENT,
            content: { msgtype: 'm.file' },
          });
          return [
            id,
            {
              event,
              attachment: {
                id,
                fileName: `mindroom-${id}.txt`,
                mxcUri: `mxc://example.org/${id}`,
                mimeType: 'text/plain',
              },
            },
          ];
        })
      ),
    };
    const shown = render(AGENT, text({ 'com.example.greeting': 'Different caption' }), {
      pasteContext,
    });
    expect(shown).toContain('plugin:Different caption');
    expect(shown.split('"aria-label":"Copy Link: mindroom-paste-111111.txt"')).toHaveLength(2);
    expect(shown.split('"aria-label":"Copy Link: mindroom-paste-222222.txt"')).toHaveLength(2);
    expect(shown).not.toContain('mindroom-paste-333333.txt');

    // If the plugin throws, core alone renders the caption and can show its own inline previews.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const recovered = update(AGENT, text({ explode: true }), { pasteContext });
    expect(recovered).toContain('Fallback body');
    expect(recovered).not.toContain('Copy Link: mindroom-paste-');
  });

  it('uses the shown attachment revision for grouped plugin downloads', () => {
    const original = { msgtype: 'm.file', body: 'old.zip', url: 'mxc://example.org/old' };
    const content = {
      ...original,
      body: 'new.zip',
      url: 'mxc://example.org/new',
      'com.example.greeting': 'Preview',
    };
    const attachmentEdit = new MatrixEvent({
      type: 'm.room.message',
      room_id: '!room:example.org',
      event_id: '$edit',
      sender: AGENT,
      origin_server_ts: 2,
      content: {
        'm.new_content': content,
        'm.relates_to': { rel_type: 'm.replace', event_id: '$message' },
      },
    });
    const shown = render(AGENT, content, { original, attachmentEdit, groupedAttachment: true });
    expect(shown).toContain('plugin:Preview');
    expect(renderer!.root.findByType(FileDownloadButton).props).toMatchObject({
      filename: 'new.zip',
      url: content.url,
      owner: { eventId: '$message', revisionId: '$edit', revisionTs: 2 },
    });
  });

  it('keeps member controls when a built-in summary card replaces the file body', () => {
    const content = {
      msgtype: 'm.file',
      body: 'notes.zip',
      url: 'mxc://example.org/notes',
      'io.mindroom.thread_summary': { version: 1, summary: 'Survey summary' },
    };
    const standalone = render(PERSON, content);
    expect(standalone).toContain('Survey summary');
    expect(standalone).not.toContain('Download notes.zip');
    const grouped = update(PERSON, content, { groupedAttachment: true });
    expect(grouped).toContain('Survey summary');
    expect(grouped.split('"aria-label":"Copy Link: notes.zip"')).toHaveLength(2);
    expect(grouped.split('"aria-label":"Download notes.zip"')).toHaveLength(2);
  });

  it('decorates the native fallback when a renderer throws and reports the failure under its tag', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const shown = render(AGENT, text({ explode: true }), { timelineAnswer: true });
    expect(shown).toContain('Fallback body');
    expect(shown).toContain('Reading detail');
    expect(mocks.reportBoundaryError).toHaveBeenCalledTimes(1);
    expect(mocks.reportBoundaryError).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Error', message: '[plugin broken@0.1.0] boom' }),
      expect.any(String)
    );
    expect(
      logged.mock.calls.some(([first]) => String(first).includes('[plugin broken@0.1.0]'))
    ).toBe(true);
  });

  it('lets another plugin render a message an earlier plugin failed on, once it takes the message', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(render(AGENT, text({ explode: true }))).toContain('Fallback body');
    // An edit that the failed plugin no longer matches and another plugin does.
    const shown = update(AGENT, text({ 'com.example.greeting': 'Edited' }));
    expect(shown).toContain('plugin:Edited');
  });

  it.each([
    ['something not an Error', 'string', 'not an error'],
    ['a value with no text form', 'opaque', 'a value that cannot be shown as text'],
  ])(
    'falls back to core and reports under the tag when a plugin throws %s',
    (_, explode, message) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(render(AGENT, text({ explode }))).toContain('Fallback body');
      expect(mocks.reportBoundaryError).toHaveBeenCalledWith(
        expect.objectContaining({ message: `[plugin broken@0.1.0] ${message}` }),
        expect.any(String)
      );
    }
  );

  it('tries a plugin that failed on a message again once the message changes, as it streams in', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(render(AGENT, text({ 'com.example.chart': {} }))).toContain('Fallback body');
    expect(update(AGENT, text({ 'com.example.chart': { series: '1,2' } }))).toContain('chart:1,2');
  });

  it('does not try a failed plugin again while the message stays the same', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(AGENT, text({ 'com.example.chart': {} }));
    const tries = mocks.chartRenders.mock.calls.length;
    // Drawn again with new objects of the same content, as the timeline draws an edited message.
    expect(update(AGENT, text({ 'com.example.chart': {} }))).toContain('Fallback body');
    expect(mocks.chartRenders.mock.calls.length).toBe(tries);
  });

  it('lets another plugin render the same message once a refreshed config.json hands it over', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const both = text({ explode: true, 'com.example.greeting': 'Hello' });
    const exampleOff = { plugins: { example: { enabled: false } } } as unknown as ClientConfig;
    expect(render(AGENT, both, { config: exampleOff })).toContain('Fallback body');
    expect(update(AGENT, both, { config: {} })).toContain('plugin:Hello');
  });
});
