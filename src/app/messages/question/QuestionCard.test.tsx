// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { EventEmitter } from 'events';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  Room,
  type IContent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { RelationsEvent } from 'matrix-js-sdk/lib/models/relations';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { aggregateSyncedQuestionAnswers } from '../../matrix/client/clientSyncPolicy';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { collectPaneFindRanges } from '../../timeline/find/timelineFindHighlights';
import { RenderMessageContent } from '../content/RenderMessageContent';
import { MarkPop, OptionFace, OptionSlot, optionPulse } from './QuestionCard.css';

const answerQuestion = vi.hoisted(() => vi.fn());
vi.mock('../reactions/answerQuestion', () => ({ answerQuestion }));

const VIEWER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const COLLEAGUE = '@kai:example.org';
const ROOM_ID = '!room:example.org';

const QUESTION_HTML =
  '<p>Which color?</p>\n<ol>\n<li>🔴 Red</li>\n<li>🟢 Green</li>\n</ol>\n' +
  '<p>React with an emoji or type the number to respond.</p>';

const questionContent = (formattedBody: string, recommendedKey?: string): IContent => ({
  msgtype: 'm.text',
  body: 'Which color?',
  format: 'org.matrix.custom.html',
  formatted_body: formattedBody,
  'io.mindroom.interactive': {
    question_text: 'Which color?',
    options: { '🔴': 'red', '1': 'red', '🟢': 'green', '2': 'green' },
    option_labels: { '🔴': 'Red', '1': 'Red', '🟢': 'Green', '2': 'Green' },
    ...(recommendedKey === undefined ? {} : { recommended_key: recommendedKey }),
  },
});

const reaction = (sender: string, key: string) =>
  new MatrixEvent({
    event_id: `$${key}${sender}`,
    sender,
    type: 'm.reaction',
    origin_server_ts: 2,
    content: { 'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$q', key } },
  });

describe('QuestionCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    const row = document.createElement('div');
    row.dataset.messageId = '$q';
    row.append(container);
    document.body.append(row);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.parentElement?.remove();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  const render = (
    content: IContent,
    reactions: MatrixEvent[] = [],
    {
      sender = AGENT,
      readOnly = false,
      recommendationShortcut,
      relationsOf,
      liveRoom,
      registerQuestion,
      originalContent = content,
    }: {
      sender?: string;
      readOnly?: boolean;
      recommendationShortcut?: boolean;
      relationsOf?: () => unknown;
      liveRoom?: Room;
      registerQuestion?: (event: MatrixEvent) => void;
      originalContent?: IContent;
    } = {}
  ) => {
    const mEvent = new MatrixEvent({
      type: 'm.room.message',
      room_id: ROOM_ID,
      event_id: '$q',
      sender,
      origin_server_ts: 1,
      content: originalContent,
    });
    const relations = {
      getRelations: () => reactions,
      on: () => undefined,
      removeListener: () => undefined,
    };
    if (registerQuestion) registerQuestion(mEvent);
    else liveRoom?.getUnfilteredTimelineSet().addLiveEvent(mEvent, { addToState: false });
    const room = liveRoom ?? {
      roomId: ROOM_ID,
      getMember: (userId: string) =>
        userId === COLLEAGUE ? { userId, roomId: ROOM_ID, rawDisplayName: 'Kai' } : null,
      getThread: () => null,
      getUnfilteredTimelineSet: () => ({
        getTimelineForEvent: (id: string) => (id === mEvent.getId() ? {} : undefined),
        isTimelineInLiveChain: () => true,
        relations: {
          getChildEventsForEvent: relationsOf ?? (() => (reactions.length ? relations : undefined)),
        },
      }),
    };
    if (liveRoom) liveRoom.client.store.storeRoom(liveRoom);
    const mx = liveRoom?.client ?? ({
      getUserId: () => VIEWER,
      getRoom: (roomId: string) => (roomId === ROOM_ID ? room : null),
      on: () => undefined,
      removeListener: () => undefined,
    } as unknown as MatrixClient);
    act(() =>
      root.render(
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={{}}>
            <RenderMessageContent
              mEvent={mEvent}
              roomId={ROOM_ID}
              threadId="$root"
              displayName="Helper"
              msgType="m.text"
              ts={1}
              getContent={(() => content) as never}
              urlPreview={false}
              htmlReactParserOptions={{}}
              linkifyOpts={{}}
              readOnly={readOnly}
              recommendationShortcut={recommendationShortcut}
              wrapTextBody={(body) => <div data-find-searchable="body">{body}</div>}
            />
          </ClientConfigProvider>
        </MatrixClientProvider>
      )
    );
    return mEvent;
  };

  const card = () => container.querySelector<HTMLElement>('[data-question-card]');
  const buttons = () => Array.from(card()?.querySelectorAll('button') ?? []);

  it('takes the place of the question text, between the text around it', () => {
    render(questionContent(`<p>Before.</p>\n${QUESTION_HTML}\n<p>After.</p>`));
    expect(card()?.dataset.questionCard).toBe('waiting');
    expect(card()?.textContent).toContain('Waiting for you');
    expect(card()?.textContent).toContain('Which color?');
    expect(buttons().map((button) => button.textContent)).toEqual(['🔴Red', '🟢Green']);
    expect(container.querySelector('ol')).toBeNull();
    expect(container.textContent).not.toContain('React with an emoji');
    const text = container.textContent ?? '';
    expect(text.indexOf('Before.')).toBeLessThan(text.indexOf('Which color?'));
    expect(text.indexOf('Green')).toBeLessThan(text.indexOf('After.'));
    const find = (query: string) =>
      collectPaneFindRanges(document.body, query, undefined).all.map(String);
    expect(find('Which color?')).toEqual(['Which color?']);
    expect(find('Waiting for you')).toEqual([]);
    expect(find('Green')).toEqual([]);
  });

  it.each(['🔴', '🟢'])(
    'suggests the non-first option but sends only the chosen key %s',
    async (key) => {
      answerQuestion.mockResolvedValue(undefined);
      const content = questionContent(QUESTION_HTML, '🟢');
      render(content, [], { recommendationShortcut: true });
      expect(buttons().map((button) => button.getAttribute('data-question-recommended'))).toEqual([
        null,
        '',
      ]);
      expect(buttons()[1]?.hasAttribute('aria-keyshortcuts')).toBe(true);
      expect(buttons()[1]?.querySelector('kbd')).not.toBeNull();
      expect(buttons()).toHaveLength(2);
      expect(answerQuestion).not.toHaveBeenCalled();
      await act(async () => buttons()[key === '🔴' ? 0 : 1]?.click());
      expect(answerQuestion).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ roomId: ROOM_ID }),
        '$root',
        expect.objectContaining({ revision: expect.objectContaining({ eventId: '$q' }) }),
        key
      );
      render(content, [reaction(VIEWER, key)]);
      expect(buttons()).toHaveLength(1);
      expect(buttons()[0]?.textContent).toContain(`${key}${key === '🔴' ? 'Red' : 'Green'}`);
      expect(buttons()[0]?.hasAttribute('data-question-recommended')).toBe(false);
    }
  );

  it('keeps previews clickable and labels the recommendation without a shortcut', async () => {
    answerQuestion.mockResolvedValue(undefined);
    render(questionContent(QUESTION_HTML, '🟢'));
    const green = buttons()[1]!;
    expect(green.textContent).toContain('Recommended');
    expect(green.hasAttribute('aria-keyshortcuts')).toBe(false);
    expect(green.querySelector('kbd')).toBeNull();
    expect(card()?.hasAttribute('data-question-answerable')).toBe(false);
    await act(async () => green.click());
    expect(answerQuestion).toHaveBeenCalledOnce();
  });

  it('leaves the original question options, but not the shortcut, after an edit drops the payload', () => {
    const originalContent = questionContent(QUESTION_HTML, '🟢');
    render({ msgtype: 'm.text', body: 'Please pick a color.' }, [], {
      originalContent,
      recommendationShortcut: true,
    });
    expect(buttons().map((button) => button.textContent)).toEqual(['🔴Red', '🟢Green']);
    expect(card()?.querySelector('[aria-keyshortcuts]')).toBeNull();
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it('answers with the option reaction and waits for it, and tells when it failed', async () => {
    let fail: (error: Error) => void = () => undefined;
    answerQuestion.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    render(questionContent(QUESTION_HTML));
    const slot = buttons()[1]?.querySelector<HTMLElement>(`:scope > .${OptionSlot}`);
    expect(slot?.querySelector(`:scope > .${OptionFace}`)?.textContent).toBe('🟢Green');
    act(() => slot?.click());
    expect(answerQuestion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ roomId: ROOM_ID }),
      '$root',
      expect.objectContaining({ revision: expect.objectContaining({ eventId: '$q' }) }),
      '🟢'
    );
    expect(buttons().every((button) => button.disabled)).toBe(true);
    await act(async () => fail(new Error('refused')));
    expect(card()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(buttons().some((button) => button.disabled)).toBe(false);
  });

  it("marks a person's answer, not the agent's own option reactions", () => {
    render(questionContent(QUESTION_HTML), [reaction(AGENT, '🔴'), reaction(COLLEAGUE, '🟢')]);
    expect(card()?.dataset.questionCard).toBe('answered');
    expect(card()?.textContent).toContain('Answered');
    expect(buttons()).toHaveLength(1);
    const [green] = buttons() as [HTMLButtonElement];
    expect(green.getAttribute('aria-pressed')).toBe('true');
    expect(green.textContent).toContain('Kai chose');

    render(questionContent(QUESTION_HTML), [reaction(VIEWER, '🔴')]);
    expect(buttons()[0]?.textContent).toContain('You chose');
  });

  it('offers every option while it waits', () => {
    render(questionContent(QUESTION_HTML));
    expect(buttons().map((button) => button.getAttribute('aria-pressed'))).toEqual([
      'false',
      'false',
    ]);
    expect(buttons().some((button) => button.hasAttribute('aria-expanded'))).toBe(false);
    expect(buttons().some((button) => button.disabled)).toBe(false);
  });

  it('shows an answered question with its chosen option, and the others on a click', () => {
    render(questionContent(QUESTION_HTML), [reaction(VIEWER, '🟢')]);
    expect(card()?.textContent).toContain('Which color?');
    expect(buttons().map((button) => button.textContent)).toEqual(['🟢GreenYou chose']);
    const chosen = buttons()[0];
    expect(chosen?.getAttribute('aria-expanded')).toBe('false');

    act(() => chosen?.click());
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(chosen?.getAttribute('aria-expanded')).toBe('true');
    const [red, green] = buttons() as [HTMLButtonElement, HTMLButtonElement];
    expect(red.textContent).toBe('🔴Red');
    expect(red.disabled).toBe(true);
    expect(green).toBe(chosen);

    act(() => chosen?.click());
    expect(buttons()).toEqual([chosen]);
  });

  it('does not retarget an original card to a newer edit that reuses its choices', async () => {
    const { answerQuestion: realAnswer } = await vi.importActual<
      typeof import('../reactions/answerQuestion')
    >('../reactions/answerQuestion');
    answerQuestion.mockImplementationOnce(realAnswer);
    const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
    const room = new Room(ROOM_ID, mx, VIEWER);
    const send = vi.spyOn(mx, 'sendEvent').mockResolvedValue({ event_id: '$sent' });
    const content = questionContent(QUESTION_HTML);
    render(content, [], {
      liveRoom: room,
      registerQuestion: (event) => {
        room.addKnownEvent(event);
        // The held SDK message got an edit, but this row still displays the original.
        event.makeReplaced(new MatrixEvent({
          ...event.event,
          event_id: '$new-revision',
          origin_server_ts: 2,
          content: {
            'm.new_content': content,
            'm.relates_to': { rel_type: RelationType.Replace, event_id: '$q' },
          },
        }));
      },
    });
    await act(async () => buttons()[1]?.click());
    expect(send).not.toHaveBeenCalled();
    expect(card()?.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('updates on the first committed reference and keeps its choice over a losing reaction', async () => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
    const room = new Room(ROOM_ID, mx, VIEWER);
    const content = questionContent(QUESTION_HTML);
    // Both options have the same value. Selection 2 must identify the green label.
    const prompt = {
      question_text: 'Which color?',
      options: { '🔴': 'same', '1': 'same', '🟢': 'same', '2': 'same' },
      option_labels: { '🔴': 'Red', '1': 'Red', '🟢': 'Green', '2': 'Green' },
    };
    render({ ...content, 'io.mindroom.interactive': prompt }, [], { liveRoom: room });
    expect(card()?.dataset.questionCard).toBe('waiting');
    const winner = new MatrixEvent({
      event_id: '$winner',
      room_id: ROOM_ID,
      sender: AGENT,
      type: 'io.mindroom.interactive_answer',
      origin_server_ts: 3,
      content: {
        version: 1,
        'm.relates_to': { rel_type: RelationType.Reference, event_id: '$q' },
        revision_event_id: '$q',
        selection_key: '2',
        answerer_user_id: VIEWER,
        'io.mindroom.suppress_push': true,
      },
    });
    await act(async () => room.addLiveEvents([winner], { addToState: false }));
    expect(card()?.dataset.questionCard).toBe('answered');
    expect(buttons().map((button) => button.textContent)).toEqual(['🟢GreenYou chose']);
    await act(async () => room.addLiveEvents([reaction(COLLEAGUE, '🔴')], { addToState: false }));
    expect(buttons().map((button) => button.textContent)).toEqual(['🟢GreenYou chose']);
  });

  it.each([true, false])(
    'live encrypted reference reaches mounted card (SDK has question: %s)',
    async (loaded) => {
      const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const room = new Room(ROOM_ID, mx, VIEWER);
      onTestFinished(aggregateSyncedQuestionAnswers(mx));
      room.currentState.setStateEvents([new MatrixEvent({
        event_id: '$create',
        room_id: ROOM_ID,
        sender: VIEWER,
        type: 'm.room.create',
        state_key: '',
        content: { room_version: '11' },
      })]);
      const rootEvent = new MatrixEvent({
        event_id: '$root',
        room_id: ROOM_ID,
        sender: VIEWER,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Root' },
      });
      room.getUnfilteredTimelineSet().addLiveEvent(rootEvent, { addToState: false });
      const thread = room.createThread('$root', rootEvent, [], false);
      const content = {
        ...questionContent(QUESTION_HTML),
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      };
      render(content, [], {
        liveRoom: room,
        registerQuestion: (event) => {
          if (loaded) thread.timelineSet.addLiveEvent(event, { addToState: false });
        },
      });
      expect(!!room.findEventById('$q')).toBe(loaded);
      const malformed = new MatrixEvent({
        event_id: '$malformed',
        room_id: ROOM_ID,
        sender: AGENT,
        type: 'io.mindroom.interactive_answer',
        content: { 'm.relates_to': { rel_type: RelationType.Reference, event_id: 'error' } },
      });
      expect(() => mx.emit(ClientEvent.Event, malformed)).not.toThrow();
      const relation = { rel_type: RelationType.Reference, event_id: '$q' };
      const sealed = mx.getEventMapper({ decrypt: false })({
        event_id: '$winner',
        room_id: ROOM_ID,
        sender: AGENT,
        type: 'm.room.encrypted',
        origin_server_ts: 3,
        content: {
          'm.relates_to': relation,
          'io.mindroom.suppress_push': true,
          ciphertext: 'opaque',
        },
      });
      await act(async () => {
        await room.addLiveEvents([sealed], { addToState: false });
        mx.emit(ClientEvent.Event, sealed);
      });
      expect(card()?.dataset.questionCard).toBe('waiting');
      await act(async () =>
        sealed.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: {
              type: 'io.mindroom.interactive_answer',
              content: {
                version: 1,
                'm.relates_to': relation,
                revision_event_id: '$q',
                selection_key: '2',
                answerer_user_id: VIEWER,
                'io.mindroom.suppress_push': true,
              },
            },
          }),
        } as never)
      );
      expect(room.relations.getAllChildEventsForEvent('$q')).toContain(sealed);
      expect(card()?.dataset.questionCard).toBe('answered');
      const withdraw = (sender: string) => room.addLiveEvents([new MatrixEvent({
        event_id: `$redaction-${sender}`,
        room_id: ROOM_ID,
        sender,
        type: 'm.room.redaction',
        origin_server_ts: 4,
        content: { redacts: '$winner' },
      })], { addToState: false });
      await act(async () => withdraw('@outsider:elsewhere.org'));
      expect(card()?.dataset.questionCard).toBe('answered');
      await act(async () => withdraw(AGENT));
      expect(card()?.dataset.questionCard).toBe('waiting');
    }
  );

  it('follows reactions as they come and go, from the first one on', () => {
    // None until the first reaction creates them, as the SDK does.
    const held: { relations?: EventEmitter & { getRelations: () => MatrixEvent[] } } = {};
    const mEvent = render(questionContent(QUESTION_HTML), [], {
      relationsOf: () => held.relations,
    });
    expect(card()?.dataset.questionCard).toBe('waiting');

    const answer = reaction(COLLEAGUE, '🟢');
    held.relations = Object.assign(new EventEmitter(), { getRelations: () => [answer] });
    act(() => {
      mEvent.emit(MatrixEventEvent.RelationsCreated, RelationType.Annotation, 'm.reaction');
    });
    expect(card()?.dataset.questionCard).toBe('answered');

    vi.spyOn(answer, 'isRedacted').mockReturnValue(true);
    act(() => {
      held.relations?.emit(RelationsEvent.Redaction, answer);
    });
    expect(card()?.dataset.questionCard).toBe('waiting');
  });

  it.each(['height transitions', 'the fallback'] as const)(
    'folds the other options after an incoming answer and finishes via %s',
    (completion) => {
      vi.useFakeTimers();
      const held: { relations?: EventEmitter & { getRelations: () => MatrixEvent[] } } = {};
      const content = {
        ...questionContent(QUESTION_HTML.replace('</ol>', '<li>🟡 Yellow</li>\n</ol>')),
        'io.mindroom.interactive': {
          question_text: 'Which color?',
          options: { '🔴': 'red', '🟢': 'green', '🟡': 'yellow' },
          option_labels: { '🔴': 'Red', '🟢': 'Green', '🟡': 'Yellow' },
        },
      };
      const mEvent = render(content, [], { relationsOf: () => held.relations });
      const box = card()!;
      const [red, green, yellow] = buttons() as [
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
      ];
      Object.defineProperty(box, 'offsetWidth', { value: 336 });
      for (const row of [red, yellow]) Object.defineProperty(row, 'offsetHeight', { value: 32 });

      const answer = reaction(COLLEAGUE, '🟢');
      held.relations = Object.assign(new EventEmitter(), { getRelations: () => [answer] });
      act(() => {
        mEvent.emit(MatrixEventEvent.RelationsCreated, RelationType.Annotation, 'm.reaction');
      });
      expect(box.style.width).toBe('336px');
      expect(green.hasAttribute('data-question-pulse')).toBe(true);
      expect(red.style.opacity).toBe('0.35');
      expect(red.style.height).toBe('32px');

      act(() => {
        vi.advanceTimersByTime(220);
      });
      for (const row of [red, yellow]) {
        expect(row.style.overflow).toBe('hidden');
        const properties = Array.from(
          row.style.transition.matchAll(/\b([a-z-]+) \d+ms/g),
          (m) => m[1]
        );
        expect(properties).toEqual(['height', 'opacity']);
        expect(row.style.height).toBe('0px');
        expect(row.style.opacity).toBe('0');
      }
      if (completion === 'height transitions') {
        const end = (row: HTMLButtonElement, propertyName: string) =>
          act(() => {
            row.dispatchEvent(Object.assign(new Event('transitionend'), { propertyName }));
          });
        end(red, 'opacity');
        end(yellow, 'height');
        expect(buttons()).toEqual([red, green, yellow]);
        end(red, 'height');
      } else {
        act(() => {
          vi.advanceTimersByTime(780);
        });
      }
      expect(buttons()).toEqual([green]);
      expect(box.style.width).toBe('');
      expect(green.hasAttribute('data-question-pulse')).toBe(false);
      expect(red.style.cssText).toBe('');
    }
  );

  it('keeps the checkmark pop while a single option pulses, without locking the card width', () => {
    const held: { relations?: EventEmitter & { getRelations: () => MatrixEvent[] } } = {};
    const content = {
      ...questionContent(QUESTION_HTML.replace('<li>🔴 Red</li>\n', '')),
      'io.mindroom.interactive': {
        question_text: 'Which color?',
        options: { '🟢': 'green' },
        option_labels: { '🟢': 'Green' },
      },
    };
    const mEvent = render(content, [], { relationsOf: () => held.relations });
    const box = card()!;
    Object.defineProperty(box, 'offsetWidth', { value: 336 });
    const [green] = buttons();
    held.relations = Object.assign(new EventEmitter(), {
      getRelations: () => [reaction(COLLEAGUE, '🟢')],
    });
    act(() => {
      mEvent.emit(MatrixEventEvent.RelationsCreated, RelationType.Annotation, 'm.reaction');
    });

    expect(buttons()).toEqual([green]);
    expect(box.style.width).toBe('');
    expect(green?.hasAttribute('data-question-pulse')).toBe(true);
    expect(box.querySelector(`.${MarkPop}`)).not.toBeNull();
    act(() => {
      green?.dispatchEvent(
        Object.assign(new Event('animationend'), { animationName: optionPulse })
      );
    });
    expect(green?.hasAttribute('data-question-pulse')).toBe(false);
    expect(box.querySelector(`.${MarkPop}`)).toBeNull();
  });

  it("moves focus from an option someone else's answer removes to the chosen one", () => {
    const held: { relations?: EventEmitter & { getRelations: () => MatrixEvent[] } } = {};
    const mEvent = render(questionContent(QUESTION_HTML), [], {
      relationsOf: () => held.relations,
    });
    act(() => buttons()[0]?.focus());
    expect(document.activeElement?.textContent).toBe('🔴Red');

    const answer = reaction(COLLEAGUE, '🟢');
    held.relations = Object.assign(new EventEmitter(), { getRelations: () => [answer] });
    act(() => {
      mEvent.emit(MatrixEventEvent.RelationsCreated, RelationType.Annotation, 'm.reaction');
    });
    expect(buttons()).toHaveLength(1);
    expect(document.activeElement).toBe(buttons()[0]);
  });

  it('takes the place of the block in a reply that has only its Markdown body', () => {
    // Most agent replies: the client formats the body itself, as inline text with line breaks.
    const { format: _format, formatted_body: _html, ...rest } = questionContent('');
    const block =
      'Which color?\n\n1. 🔴 Red\n2. 🟢 Green\n\nReact with an emoji or type the number to respond.';
    render({ ...rest, body: `The choice:\n\n${block}\n\n**Note:** after.` });
    expect(container.querySelectorAll('[data-question-card]')).toHaveLength(1);
    expect(card()?.textContent).toContain('Which color?');
    expect(container.querySelector('ol')).toBeNull();
    expect(container.textContent).not.toContain('React with an emoji');
    const text = container.textContent ?? '';
    expect(text.indexOf('The choice:')).toBeLessThan(text.indexOf('Which color?'));
    expect(text.indexOf('Green')).toBeLessThan(text.indexOf('Note: after.'));
  });

  it('keeps a copy of the block in a code fence as code, with the card for the real one', () => {
    const { format: _format, formatted_body: _html, ...rest } = questionContent('');
    const block =
      'Which color?\n\n1. 🔴 Red\n2. 🟢 Green\n\nReact with an emoji or type the number to respond.';
    render({ ...rest, body: `${block}\n\nAs text:\n\n\`\`\`text\n${block}\n\`\`\`` });
    expect(container.querySelectorAll('[data-question-card]')).toHaveLength(1);
    expect(container.querySelector('pre code')?.textContent).toBe(`${block}\n`);
    expect(container.textContent).not.toContain('```');
    const text = container.textContent ?? '';
    expect(text.indexOf('Green')).toBeLessThan(text.indexOf('As text:'));
  });

  it('adds only its buttons under a reply that does not show the question as written', () => {
    render(questionContent('<p>Pick one: red or green.</p>'));
    expect(container.textContent).toContain('Pick one: red or green.');
    expect(card()?.textContent).not.toContain('Which color?');
    expect(buttons()).toHaveLength(2);
  });

  it('adds its buttons under a reply whose body yields no HTML', () => {
    // Past the Markdown parser's marker budget the body renders as plain text, with no HTML.
    const body = `Which color?\n\n${'*a* '.repeat(300)}`;
    const { format: _format, formatted_body: _html, ...rest } = questionContent('');
    render({ ...rest, body });
    expect(container.textContent).toContain('*a* *a*');
    expect(card()?.textContent).not.toContain('Which color?');
    expect(buttons()).toHaveLength(2);
  });

  it('shows one card where the real question is when the reply folds its work', () => {
    const example = `<p>For example:</p>\n${QUESTION_HTML}`;
    const html = `${example}\n<p>🔧 <code>read_file</code> [1]</p>\n<p>Now:</p>\n${QUESTION_HTML}`;
    render({
      ...questionContent(html),
      'io.mindroom.tool_trace': {
        version: 2,
        events: [{ type: 'tool_call_completed', tool_name: 'read_file' }],
      },
      'io.mindroom.ai_run': { version: 1, status: 'completed' },
    });
    const cards = () => container.querySelectorAll('[data-question-card]');
    expect(cards()).toHaveLength(1);
    expect(container.textContent).toContain('Now:');
    expect(container.textContent).not.toContain('For example:');

    const worked = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.startsWith('Worked')
    );
    act(() => worked?.click());
    expect(cards()).toHaveLength(1);
    expect(container.textContent).toContain('For example:');
    // The example stays as the reply wrote it.
    expect(container.querySelectorAll('ol')).toHaveLength(1);
    const text = container.textContent ?? '';
    expect(text.indexOf('For example:')).toBeLessThan(text.indexOf('Now:'));
  });

  it('offers no answer where it is read-only, and renders no card for anyone but an agent', () => {
    render(questionContent(QUESTION_HTML), [], { readOnly: true });
    expect(buttons().every((button) => button.disabled)).toBe(true);
    expect(card()?.textContent).not.toContain('Waiting for you');

    render(questionContent(QUESTION_HTML), [], { sender: COLLEAGUE });
    expect(card()).toBeNull();
    expect(container.querySelector('ol')).not.toBeNull();
  });
});
