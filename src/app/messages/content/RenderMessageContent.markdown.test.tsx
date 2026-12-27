import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { KnownMembership, MatrixEvent, type IContent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { Editor, Transforms } from 'slate';
import { createComposerEditor } from '../../editor/Editor';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { ScrollableTable } from '../../rich-text/ScrollableTable';
import { MathInline } from '../../rich-text/matrixMath.css';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../html/react-custom-html-parser';
import { getEditedContent, getEditorDocument } from '../edit/editorContent';
import { buildForwardContent } from '../forward/forwardContent';
import { resolveMessageCopyTexts } from '../messageCopyText';
import { ChronologicalRoom } from '../layout/chronologicalRoom';
import { RenderMessageContent } from './RenderMessageContent';

const renderedText = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(renderedText).join('');

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const PERSON = '@person:example.org';
const ROOM = '!room:example.org';
const DESTINATION = '!catalog:example.org:8448';
const EVENT = '$OrchardReference01';

// A finished agent reply whose edit carries only the Markdown body, as MindRoom sometimes sends.
const BODY = [
  '🔧 `run_shell_command` [1]',
  '',
  '**Summary**',
  '',
  '- first point',
  '- second point',
].join('\n');

const plainBodyContent = (): IContent => ({
  msgtype: 'm.text',
  body: BODY,
  'io.mindroom.stream_status': 'completed',
});

const TABLE_BODY = '| Fruit | Crates |\n| --- | --- |\n| Pear | 2 |';
const tableReply = { ...plainBodyContent(), msgtype: 'm.text', body: TABLE_BODY };
const tablePreview = {
  ...tableReply,
  msgtype: 'm.file',
  url: 'mxc://example.org/fruit-inventory',
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
};

describe('RenderMessageContent with a plain body', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  const render = (sender: string, content = plainBodyContent(), chronological = false) => {
    const mEvent = new MatrixEvent({
      type: 'm.room.message',
      room_id: ROOM,
      event_id: '$reply',
      sender,
      origin_server_ts: 1,
      content,
    });
    const mx = {
      getUserId: () => VIEWER,
      getRoom: (id: string) =>
        id === DESTINATION
          ? {
              name: 'Catalog',
              getMyMembership: () => KnownMembership.Join,
            }
          : null,
    } as unknown as MatrixClient;
    const matrixReferences = { client: mx, roomId: ROOM };
    act(() => renderer?.unmount());
    act(() => {
      renderer = create(
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={{}}>
            <ChronologicalRoom value={chronological}>
              <RenderMessageContent
                mEvent={mEvent}
                displayName="Helper"
                msgType={content.msgtype ?? 'm.text'}
                ts={1}
                getContent={(() => content) as never}
                urlPreview={false}
                hydrateLongText={false}
                htmlReactParserOptions={getReactCustomHtmlParser(mx, mEvent.getRoomId(), {
                  linkifyOpts: LINKIFY_OPTS,
                  matrixReferences,
                })}
                linkifyOpts={LINKIFY_OPTS}
                matrixReferences={matrixReferences}
              />
            </ChronologicalRoom>
          </ClientConfigProvider>
        </MatrixClientProvider>
      );
    });
    return renderer!.root;
  };

  it("renders a MindRoom agent's Markdown body without formatted_body as Markdown", () => {
    const root = render(AGENT);

    expect(root.findAllByType('strong')).toHaveLength(1);
    expect(root.findAllByType('li')).toHaveLength(2);
    const rendered = JSON.stringify(renderer!.toJSON());
    expect(rendered).toContain('Summary');
    expect(rendered).not.toContain('**Summary**');
  });

  it('renders standalone imported link paragraphs as a real list without absorbing prose', () => {
    const content = {
      msgtype: 'm.text',
      body: 'Reference links\n- Map\n- Guide\n- The guide has details',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<p>Reference links</p><p>- <a href="https://example.org/map">Map</a></p>\n' +
        '<p>- <a href="https://example.org/guide">Guide</a></p>' +
        '<p>- The <a href="https://example.org/guide">guide</a> has details</p>',
    };
    expect(render(PERSON, content).findAllByType('ul')).toHaveLength(0);
    const root = render(PERSON, content, true);
    const items = root.findByType('ul').findAllByType('li');
    expect(items.map((item) => item.findByType('a').props.href)).toEqual([
      'https://example.org/map',
      'https://example.org/guide',
    ]);
    expect(root.findAllByType('p')).toHaveLength(2);
  });

  const mentions = () => renderer!.root.findAllByProps({ 'data-room-mention': '' });

  it.each(['plain', 'html', 'agent Markdown'] as const)(
    'renders references in %s without rewriting the copied body or linking protected text',
    (kind) => {
      const pair = `${EVENT} (room ${DESTINATION})`;
      const url = `https://example.org/${DESTINATION}`;
      const body = `@here check ${pair}, not \`${DESTINATION}\` or ${url}.`;
      const content = {
        msgtype: 'm.text',
        body,
        'm.mentions': { room: true },
        ...(kind === 'html'
          ? {
              format: 'org.matrix.custom.html',
              formatted_body:
                `<p>@room check ${pair}, not <code>${DESTINATION}</code> or <a href="${url}">${DESTINATION}</a>.</p>` +
                `<pre>${DESTINATION}</pre><span data-mx-maths="\\notAValidCommand">${DESTINATION}</span>`,
            }
          : {}),
      };
      const root = render(kind === 'agent Markdown' ? AGENT : PERSON, content, true);
      const pills = root.findAllByType('a').filter((node) => node.props['data-mention-id']);
      expect(pills.map((pill) => pill.props['data-mention-event-id'])).toEqual([EVENT]);
      expect(renderedText(pills[0]!)).toBe('Message in #Catalog');
      expect(mentions().map(renderedText)).toEqual([kind === 'html' ? '@room' : '@here']);
      expect(resolveMessageCopyTexts(content, content, undefined, false)?.text).toBe(body);
    }
  );

  it.each([
    ['@all', '@all, check $x+1$ in the calendar.'],
    ['@here', 'Check $x+1$, then tell @here about the calendar.'],
  ])('restores an original %s alongside inline math', (label, body) => {
    const html = body.replace(label, '@room').replace('calendar', '<strong>calendar</strong>');
    const content = Object.freeze({
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body: `<p>${html}</p>`,
      'm.mentions': Object.freeze({ room: true }),
    });
    const root = render(PERSON, content, true);
    expect(mentions().map(renderedText)).toEqual([label]);
    expect(content.formatted_body).toContain('@room');
    expect(
      root.findAll((node) => node.type === 'span' && node.props.className === MathInline)
    ).toHaveLength(1);
  });

  it.each([
    ['Bring a pencil', 'Bring a pencil'],
    ['Bring a pencil', '<p>Bring a pencil</p>'],
    ['Bring a pencil\n> Bring a ruler', '<p>Bring a pencil<br>Bring a ruler</p>'],
  ])('restores @here above a quote of %s', (body, quote) => {
    const root = render(
      PERSON,
      {
        msgtype: 'm.text',
        body: `@here\n> ${body}`,
        format: 'org.matrix.custom.html',
        formatted_body: `<p>@room</p><blockquote>${quote}</blockquote>`,
        'm.mentions': { room: true },
      },
      true
    );
    expect(mentions().map(renderedText)).toEqual(['@here']);
    expect(renderedText(root.findByType('blockquote'))).toBe(body.replaceAll('\n> ', ''));
  });

  it.each([
    ['@here\n> Bring a pen', '<blockquote>Bring a pencil</blockquote>'],
    ['@here\n> Bring a pencil', '<p>Bring a pencil</p>'],
    ['@here > Bring a pencil', '<blockquote>Bring a pencil</blockquote>'],
    ['@here\n> @room', '<blockquote>@room</blockquote>'],
    [
      '@here\n> Bring a pencil\n> Bring a ruler',
      '<blockquote>Bring a pencil</blockquote><p>Bring a ruler</p>',
    ],
  ])('does not infer a quote alias from %s and %s', (body, quote) => {
    render(
      PERSON,
      {
        msgtype: 'm.text',
        body,
        format: 'org.matrix.custom.html',
        formatted_body: `<p>@room</p>${quote}`,
        'm.mentions': { room: true },
      },
      true
    );
    expect(mentions().map(renderedText)).not.toContain('@here');
  });

  it('restores the prose mention without restyling a Matrix ID split by inline markup', () => {
    const root = render(
      PERSON,
      {
        msgtype: 'm.text',
        body: '@here contact @room:example.org and person@room',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p><em>@room</em> contact <strong>@room</strong>:example.org and person<b>@room</b></p>',
        'm.mentions': { room: true },
      },
      true
    );
    expect(mentions().map(renderedText)).toEqual(['@here']);
    expect(renderedText(root.findByType('p'))).toBe(
      '@here contact @room:example.org and person@room'
    );
  });

  it('keeps ambiguous aliases, links, code and identifiers unchanged', () => {
    render(
      PERSON,
      {
        msgtype: 'm.text',
        body: 'Ask @here and @all about @room:example.org',
        format: 'org.matrix.custom.html',
        formatted_body:
          '<p>Ask @room and <a href="https://example.org">@room</a> about @room:example.org</p>' +
          '<pre><code>@room</code></pre><p><code>@all</code> or `@here`</p>',
        'm.mentions': { room: true },
      },
      true
    );
    expect(mentions().map(renderedText)).toEqual(['@room']);
    expect(renderer!.root.findByType('a').children.join('')).toBe('@room');
    const [prose] = renderer!.root.findAllByType('p');
    expect(prose && renderedText(prose)).toContain('@room:example.org');
  });

  it.each([
    '@room see `@room` and https://example.org/@room',
    '@room:www.example.org please @room',
  ])('requires room-wide metadata and highlights only the prose token in %s', (body) => {
    const plain = { msgtype: 'm.text', body };
    render(PERSON, plain, true);
    expect(mentions()).toHaveLength(0);
    render(PERSON, { ...plain, 'm.mentions': { room: true } }, true);
    expect(mentions().map(renderedText)).toEqual(['@room']);
  });

  it("keeps a person's plain body as plain text", () => {
    const root = render(PERSON);

    expect(root.findAllByType('strong')).toHaveLength(0);
    expect(JSON.stringify(renderer!.toJSON())).toContain('**Summary**');
  });

  it('keeps indentation, aligned text and blank lines in a forwarded plain-text quote', () => {
    const lines = ['Items   Count', '  Pear      2', '', '\tPlum      3'];
    const content = buildForwardContent(
      { kind: 'text', msgtype: 'm.text', content: { body: lines.join('\n') } },
      { sourceEncrypted: false }
    );
    const quote = render(PERSON, content).findByType('blockquote');
    const [span] = quote.findAllByType('span');
    expect(span?.props.style).toMatchObject({ whiteSpace: 'pre-wrap' });
    expect(quote.findAllByType('br')).toHaveLength(3);
    const rendered = JSON.stringify(renderer!.toJSON());
    for (const line of lines.filter(Boolean)) expect(rendered).toContain(JSON.stringify(line));
  });

  it('keeps a forwarded literal alert marker and its blank line inside the blockquote', () => {
    const content = buildForwardContent(
      { kind: 'text', msgtype: 'm.text', content: { body: '[!WARNING]\n\nCheck the label' } },
      { sourceEncrypted: false }
    );
    const root = render(PERSON, content);
    expect(root.findAllByType('aside')).toHaveLength(0);
    const quote = root.findByType('blockquote');
    expect(quote.findAllByType('br')).toHaveLength(2);
    const rendered = JSON.stringify(renderer!.toJSON());
    expect(rendered).toContain('[!WARNING]');
    expect(rendered).toContain('Check the label');
  });

  const openForwardEdit = (body: string, markdown: boolean, note?: string) => {
    const forwarded = buildForwardContent(
      { kind: 'text', msgtype: 'm.text', content: { body } },
      { sourceEncrypted: false, note }
    );
    const editor = createComposerEditor();
    editor.children = getEditorDocument(forwarded, markdown);
    return editor;
  };

  it.each([false, true])(
    'keeps quote line breaks when editing only the note (Markdown: %s)',
    (markdown) => {
      const lines = ['First line', '', '  Second line', '\tThird line'];
      const editor = openForwardEdit(lines.join('\n'), markdown, 'Original note');
      Transforms.insertText(editor, 'Updated note', { at: Editor.range(editor, [0]) });

      const edited = getEditedContent(editor, markdown, 'm.text');
      expect(edited?.body).toMatch(/^Updated note\n/);
      expect(edited?.body.split('\n').slice(-lines.length)).toEqual(
        lines.map((line) => `> ${line}`)
      );
      if (markdown) {
        // The Markdown serializer turns the blank line into a paragraph boundary.
        expect(edited?.formatted_body).toMatch(
          /<blockquote>\s*<p>First line<\/p>\s*<p>Second line<br\s*\/?>\s*Third line<\/p>\s*<\/blockquote>/
        );
      } else {
        expect(edited).not.toHaveProperty('formatted_body');
      }
    }
  );

  it('keeps a forwarded indented code line intact when editing its note in Markdown mode', () => {
    const editor = openForwardEdit('    return my_value', true, 'Original note');
    Transforms.insertText(editor, 'Updated note', { at: Editor.range(editor, [0]) });

    const edited = getEditedContent(editor, true, 'm.text');
    expect(edited?.body).toBe('Updated note\n\n>     return my_value');
    expect(edited?.formatted_body).toContain('<pre><code>return my_value\n</code></pre>');
  });

  it.each(['  aligned\n[!WARNING]\nWatch out', '[!WARNING]\n  aligned\nWatch out'])(
    'keeps alignment and alert markers literal on a plain note edit: %j',
    (body) => {
      const editor = openForwardEdit(body, false, 'Original note');
      Transforms.insertText(editor, 'Updated note', { at: Editor.range(editor, [0]) });

      const edited = getEditedContent(editor, false, 'm.text');
      expect(edited?.body).toBe(
        `Updated note\n\n${body
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n')}`
      );
      expect(edited).not.toHaveProperty('formatted_body');
      expect(render(PERSON, edited).findAllByType('aside')).toHaveLength(0);
      const rendered = JSON.stringify(renderer!.toJSON());
      expect(rendered).toContain('  aligned');
      expect(rendered).toContain('[!WARNING]');
    }
  );

  it('renders Markdown and keeps a spoiler hidden in text appended to a forward', () => {
    const editor = openForwardEdit('Friday', true);
    Transforms.select(editor, Editor.end(editor, []));
    editor.insertBreak();
    editor.insertBreak();
    Transforms.insertText(editor, 'See **Bob** ||ending||');

    const html = getEditedContent(editor, true, 'm.text')?.formatted_body;
    expect(html).toContain('<strong>Bob</strong>');
    expect(html).toMatch(/<span data-mx-spoiler(?:="")?>ending<\/span>/);
    expect(html).not.toContain('**Bob**');
    expect(html).not.toContain('||ending||');
  });

  it('renders Markdown when replacing a forward note containing consecutive spaces', () => {
    const editor = openForwardEdit('Friday', true, 'Original  note');
    Transforms.insertText(editor, '**Updated** note', { at: Editor.range(editor, [0]) });

    expect(getEditedContent(editor, true, 'm.text')?.formatted_body).toContain(
      '<strong>Updated</strong> note'
    );
  });

  const tableCases = [
    ['body-only reply', tableReply],
    ['long_text preview', tablePreview],
  ] as const;

  it.each(tableCases)("wraps the agent's %s table in ScrollableTable", (_name, content) => {
    const table = render(AGENT, content).findByType(ScrollableTable).findByType('table');

    expect(table.findByType('thead').findAllByType('th')).toHaveLength(2);
    expect(table.findByType('tbody').findAllByType('td')).toHaveLength(2);
  });

  it.each(tableCases)("keeps a person's %s table literal", (_name, content) => {
    expect(render(PERSON, content).findAllByType('table')).toHaveLength(0);
    expect(JSON.stringify(renderer!.toJSON())).toContain('| Fruit | Crates |');
  });
});
