import i18n from '../i18n/i18n';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import {
  createClient,
  MatrixClient,
  MatrixEvent,
  Room,
  type EventTimelineSet,
  type IPreviewUrlResponse,
} from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import * as roomUtils from '../matrix/room';
import { buildPollEditContent, buildPollStartContent } from '../event-store/polls/pollProtocol';
import { findPollObserver } from '../event-store/polls/pollHydration';
import { derivePollResults } from '../event-store/polls/pollTally';
import type { PollDraft } from '../event-store/polls/pollTypes';
import { CHAT_UI_ACTION_KEY } from '../matrix/protocol/chatUiProtocol';
import { INTERACTIVE_INSTRUCTION_TEXT } from '../matrix/protocol/interactiveQuestion';
import { getLongTextSource, hydrateLongTextSource } from '../matrix/protocol/longText';
import { THREAD_SUMMARY_METADATA_KEY } from '../matrix/protocol/threadSummary';
import { MINDROOM_TRANSCRIBING_PLACEHOLDER_BODY } from '../matrix/protocol/transcribingPlaceholder';
import { buildCanvasResponseContent } from '../messages/canvas/canvasMessages';
import * as blocks from '../messages/html/blocks';
import { fetchUrlPreview } from '../messages/url-preview/urlPreviewCache';
import {
  columnWrapCharsForWidth,
  estimateRoomRowHeight,
  estimateThreadRowHeight,
  resolveTimelineLayoutMetrics,
} from './timelineRowEstimate';

import { projectTimelineReply } from './timelineReply';

trustAgentsOfViewer('@viewer:example.org');

const BASE_TS = 1_700_000_000_000;
const USER = '@alice:example.org';
const AGENT = '@mindroom_helper:example.org';
const FINE = { compact: false, coarsePointer: false } as const;
const COARSE = { compact: false, coarsePointer: true } as const;
const PHONE = { ...COARSE, wrapChars: 38 } as const;
const SHOW_TOOLS = { compact: false, showToolCalls: true } as const;
const AI_RUN = {
  version: 1,
  status: 'completed',
  model: { config: 'sonnet', id: 'claude-sonnet-4', provider: 'anthropic' },
};

const seq = (n: number, fn: (i: number) => string, sep = '\n') =>
  Array.from({ length: n }, (_, i) => fn(i)).join(sep);
const text = (body: string, extra?: Record<string, unknown>) => ({
  msgtype: 'm.text',
  body,
  ...extra,
});
const html = (formattedBody: string, body = 'rich', extra?: Record<string, unknown>) => ({
  msgtype: 'm.text',
  body,
  format: 'org.matrix.custom.html',
  formatted_body: formattedBody,
  ...extra,
});

type EventOpts = {
  id?: string;
  sender?: string;
  ts?: number;
  type?: string;
  content?: Record<string, unknown>;
  stateKey?: string;
};
const ev = ({
  id = '$e',
  sender = USER,
  ts = BASE_TS,
  type = 'm.room.message',
  content = text('hello'),
  stateKey,
}: EventOpts = {}) =>
  new MatrixEvent({
    content,
    event_id: id,
    origin_server_ts: ts,
    room_id: '!r:x',
    sender,
    type,
    ...(stateKey === undefined ? {} : { state_key: stateKey }),
  });
const agentEv = (id: string, content: Record<string, unknown>, ts = BASE_TS) =>
  ev({ id, sender: AGENT, content, ts });
const rx = (id: string, targetId: string, key: string, sender = USER, ts = BASE_TS + 1_000) =>
  ev({
    id,
    sender,
    ts,
    type: 'm.reaction',
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: targetId, key } },
  });
const editEv = (
  id: string,
  targetId: string,
  newContent: Record<string, unknown>,
  extra?: { sender?: string; ts?: number; outer?: Record<string, unknown> }
) =>
  ev({
    id,
    sender: extra?.sender ?? USER,
    ts: extra?.ts ?? BASE_TS + 2_000,
    content: text(`* ${String(newContent.body ?? '')}`, {
      'm.new_content': newContent,
      'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
      ...extra?.outer,
    }),
  });

type ThreadOpts = Parameters<typeof estimateThreadRowHeight>[2];
type RoomOpts = Parameters<typeof estimateRoomRowHeight>[2];
const collapse = { collapse: true };
const continuedH = (e: MatrixEvent, o: ThreadOpts = { compact: false }) =>
  estimateThreadRowHeight(e, projectTimelineReply(e), { ...o, ...collapse });
const threadH = (e: MatrixEvent, a?: MatrixEvent, o: ThreadOpts = { compact: false }) =>
  estimateThreadRowHeight(e, projectTimelineReply(e, a?.getId()), o);
const roomH = (e: MatrixEvent, a?: MatrixEvent, o?: RoomOpts) =>
  estimateRoomRowHeight(e, projectTimelineReply(e, a?.getId()), o);

const relSet = (targetId: string, relType: string, eventType: string, list: MatrixEvent[]) => {
  const bucket = { getRelations: () => list };
  return {
    relations: {
      getChildEventsForEvent: (id: string, rel: string, type: string) =>
        id === targetId && rel === relType && type === eventType ? bucket : undefined,
    },
  } as unknown as Pick<EventTimelineSet, 'relations'>;
};

const redact = (target: MatrixEvent, id: string) =>
  target.makeRedacted(
    new MatrixEvent({
      type: 'm.room.redaction',
      redacts: target.getId(),
      event_id: id,
      sender: USER,
      content: {},
    }),
    new Room('!r:x', {} as MatrixClient, USER)
  );

const pollDraft = (count = 2): PollDraft => ({
  question: 'Where should we meet?',
  answers: Array.from({ length: count }, (_, i) => ({ id: String(i), text: `Place ${i + 1}` })),
  kind: 'disclosed',
  maxSelections: 1,
});

describe('native poll row estimation', () => {
  it.each(['m.poll.start', 'org.matrix.msc3381.poll.start'] as const)(
    'prices %s as an unfolded room or thread card with the appropriate header',
    (type) => {
      const two = ev({ type, content: buildPollStartContent(pollDraft(), type) });
      const ten = ev({ type, content: buildPollStartContent(pollDraft(10), type) });
      const tenPx = 254 + 8 * (42 + 7);
      expect(continuedH(two)).toBe(254);
      expect(threadH(ten)).toBe(tenPx + 38);
      expect(roomH(ten)).toBe(tenPx + 38);
      expect(threadH(ten, undefined, { ...PHONE, compact: true })).toBe(tenPx - 2);

      const readingLayout = true;
      const reading = {
        ...PHONE,
        readingLayout,
        ...resolveTimelineLayoutMetrics(390, true, { readingLayout }),
      };
      expect(threadH(ten, undefined, reading)).toBe(tenPx + 68);
      expect(roomH(ten, undefined, reading)).toBe(tenPx + 68);
    }
  );

  it('re-estimates cached poll copy after a language change', async () => {
    const type = 'm.poll.start';
    const malformed = ev({ type, content: {} });
    const hidden = ev({
      type,
      content: buildPollStartContent({ ...pollDraft(), kind: 'undisclosed' }, type),
    });
    const estimate = () => [continuedH(malformed, PHONE), continuedH(hidden, PHONE)];
    const language = i18n.language;
    const english = estimate();
    const longText = 'Lange lokalisierte Hinweismeldung. '.repeat(8);
    i18n.addResourceBundle('de', 'translation', {
      featureUi: { polls: { unavailable: longText, hiddenResults: longText } },
    });
    try {
      await i18n.changeLanguage('de');
      const [warning, status] = estimate();
      expect(warning).toBeGreaterThan(english[0]!);
      expect(status).toBeGreaterThan(english[1]!);
      expect(estimate()).toEqual([warning, status]);
    } finally {
      await i18n.changeLanguage(language);
      i18n.removeResourceBundle('de', 'translation');
    }
    expect(estimate()).toEqual(english);
  });

  it('wraps the question and options using the card width, capped at 34rem', () => {
    const draft = pollDraft();
    draft.question = `${'Where '.repeat(18).trim()}?\nChoose one.`;
    draft.answers = draft.answers.map(({ id }) => ({ id, text: `${'Place '.repeat(15)}${id}` }));
    const poll = ev({
      type: 'm.poll.start',
      content: buildPollStartContent(draft, 'm.poll.start'),
    });
    const desktopPx = 254 + 2 * 24 + 2 * 20; // Three question lines and two lines per option.
    expect(continuedH(poll, { ...FINE, wrapChars: 68 })).toBe(desktopPx);
    expect(continuedH(poll, { ...FINE, wrapChars: 110 })).toBe(desktopPx);
    expect(continuedH(poll, PHONE)).toBe(254 + 4 * 24 + 2 * (18 + 5 * 22 - 42));
  });

  it('matches the tally when cached closes and ballots change, without fetching relations', async () => {
    const type = 'm.poll.start';
    const parsedStart = { ...pollDraft(), kind: 'undisclosed' } as const;
    const poll = ev({ type, content: buildPollStartContent(parsedStart, type) });
    const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
    const fetchRelations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const room = new Room('!r:x', mx, USER);
    const moderator = '@moderator:example.org';
    vi.spyOn(room.currentState, 'maySendRedactionForEvent').mockImplementation(
      (event, sender) => event === poll && sender === moderator
    );
    const timelineSet = room.getUnfilteredTimelineSet();
    const opts = { ...FINE, timelineSet };
    const candidateEvents: MatrixEvent[] = [];
    const check = (height: number, isEnded: boolean, myAnswers: string[] = []) => {
      expect(continuedH(poll, opts)).toBe(height);
      expect(
        derivePollResults({ parsedStart, rootEvent: poll, room, candidateEvents, viewerId: USER })
      ).toMatchObject({
        isEnded,
        myAnswers,
        totalVoters: Number(!!myAnswers.length),
        winnerIds: isEnded ? myAnswers : [],
      });
    };
    const add = async (
      id: string,
      type: string,
      offset: number,
      answers?: string[],
      sender = USER
    ) => {
      const event = ev({
        type,
        id,
        sender,
        ts: BASE_TS + offset,
        content: {
          [type]: { answers },
          'm.relates_to': { rel_type: 'm.reference', event_id: '$e' },
        },
      });
      candidateEvents.push(event);
      await timelineSet.relations.aggregateChildEvent(event, timelineSet, poll);
      expect(threadH(event)).toBe(0);
      expect(roomH(event)).toBe(0);
      return event;
    };

    const openPx = 254 + 9 + 18;
    const noVotesPx = 218;
    check(openPx, false);
    await add('$unauthorized', 'm.poll.end', 2, undefined, '@bob:example.org');
    check(openPx, false);
    const laterEnd = await add('$later', 'org.matrix.msc3381.poll.end', 6, undefined, moderator);
    const end = await add('$end', 'm.poll.end', 4);
    await add('$late', 'm.poll.response', 5, ['1']);
    const spoiled = await add('$z', 'org.matrix.msc3381.poll.response', 4, ['0', 'unknown']);
    const vote = await add('$a', 'org.matrix.msc3381.poll.response', 4, ['0']);
    check(noVotesPx, true);
    redact(spoiled, '$redact-spoiled');
    check(254, true, ['0']);
    const retraction = await add('$zz', 'm.poll.response', 4, []);
    check(noVotesPx, true);
    redact(retraction, '$redact-retraction');
    check(254, true, ['0']);
    redact(vote, '$redact-vote');
    check(noVotesPx, true);
    expect(
      derivePollResults({ parsedStart, rootEvent: poll, room, candidateEvents, viewerId: USER })
        .hasResponses
    ).toBe(true); // The only remaining response is after the cutoff.
    redact(end, '$redact-end');
    check(254, true, ['1']);
    redact(laterEnd, '$redact-later-end');
    check(openPx, false, ['1']);
    expect(findPollObserver(room, '$e')).toBeUndefined();
    expect(fetchRelations).not.toHaveBeenCalled();
  });

  it('reprices edited questions, options and visibility using m.new_content', () => {
    const type = 'org.matrix.msc3381.poll.start';
    const poll = ev({ type, content: buildPollStartContent(pollDraft(), type) });
    const edits: MatrixEvent[] = [];
    const opts = { ...FINE, timelineSet: relSet('$e', 'm.replace', type, edits) };
    expect(continuedH(poll, opts)).toBe(254);
    const content = buildPollEditContent(type, '$e', {
      ...pollDraft(3),
      question: 'Where should we meet?\nPick a place.',
      kind: 'undisclosed',
    });
    const edit = ev({ type, id: '$edit', content, ts: BASE_TS + 1_000 });
    edits.push(edit);
    expect(threadH(edit)).toBe(0);
    expect(continuedH(poll, opts)).toBe(254 + 24 + 42 + 7 + 9 + 18);
    redact(edit, '$redact-edit');
    expect(continuedH(poll, opts)).toBe(254);
  });

  it('keeps the original poll height until an applied bundled edit decrypts', async () => {
    const type = 'm.poll.start';
    const original = ev({ type, content: buildPollStartContent(pollDraft(10), type) });
    const editContent = buildPollEditContent(type, '$e', pollDraft());
    const encryptedEdit = ev({
      type: 'm.room.encrypted',
      id: '$edit',
      ts: BASE_TS + 1_000,
      content: { ciphertext: 'sample', 'm.relates_to': editContent['m.relates_to'] },
    });
    const client = createClient({ baseUrl: 'https://example.org', userId: USER });
    const poll = client.getEventMapper({ decrypt: false })({
      ...original.event,
      unsigned: { 'm.relations': { 'm.replace': encryptedEdit.event } },
    });

    expect(poll.getContent()).toEqual({});
    expect(continuedH(poll)).toBe(continuedH(original));
    await poll.replacingEvent()!.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: { type, content: editContent } }),
    } as never);
    expect(continuedH(poll)).toBe(254);
  });

  it('estimates an unavailable warning or a single line until a poll is readable', async () => {
    const type = 'm.poll.start';
    const malformed = ev({ type, content: text('Fallback text') });
    expect(continuedH(malformed)).toBe(8 + 42 + 38 + 18);
    expect(continuedH(malformed, { ...PHONE, wrapChars: 24 })).toBe(8 + 42 + 38 + 2 * 18);
    redact(malformed, '$redact-poll');
    expect(continuedH(malformed)).toBe(8 + 22);

    const sealed = ev({ type: 'm.room.encrypted', content: { ciphertext: 'sample' } });
    expect(continuedH(sealed)).toBe(8 + 22);
    await sealed.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: { type, content: buildPollStartContent(pollDraft(), type) },
      }),
    } as never);
    expect(continuedH(sealed)).toBe(254);
    const failure = vi.spyOn(sealed, 'isDecryptionFailure').mockReturnValue(true);
    expect(continuedH(sealed)).toBe(8 + 22);
    failure.mockRestore();
    expect(continuedH(sealed)).toBe(254);
  });
});

describe('formatted HTML body estimation', () => {
  it('omits extra blank lines only for top-level paragraph breaks in open threads', () => {
    const thread = { ...FINE, compactRhythm: true };
    const paragraphs = ev({ content: html('<p>one</p>\n<p>two</p>') });
    const breaks = ev({ content: html('<p>one</p><br>\n<br/><br><p>two</p>') });
    const roomHeight = continuedH(paragraphs) + 2 * 22;

    // The same event must be priced correctly when moving from room to thread and back.
    expect(continuedH(breaks)).toBe(roomHeight);
    expect(continuedH(breaks, thread)).toBe(continuedH(paragraphs, thread));
    expect(continuedH(breaks)).toBe(roomHeight);
    expect(continuedH(breaks, { ...FINE, chronologicalRoom: true })).toBe(roomHeight - 4);

    const withAttributes = ev({ content: html('<p>one</p><br><br><br class="x"><p>two</p>') });
    expect(continuedH(withAttributes)).toBe(roomHeight - 22);
    expect(continuedH(withAttributes, thread)).toBe(continuedH(paragraphs, thread));

    const inline = ev({ content: html('<p>one<br><br>two</p>') });
    expect(continuedH(inline, thread)).toBe(4 + 3 * 22);
    const nested = ev({ content: html('<blockquote><p>one</p><br><br><p>two</p></blockquote>') });
    expect(continuedH(nested, thread)).toBe(continuedH(nested) - 4);
  });

  it('falls back to plain body for empty HTML and prices inline HTML from visible text (not URLs)', () => {
    expect(continuedH(agentEv('$plain', text('plain')))).toBe(8 + 22);
    expect(continuedH(agentEv('$empty-html', html('   ', 'plain')))).toBe(8 + 22);
    expect(continuedH(agentEv('$inline', html('<p>one <strong>bold</strong> word</p>')))).toBe(
      8 + 22
    );

    const urls = Array.from(
      { length: 9 },
      (_, i) => `https://docs.example.org/services/alpha/shard-${i}/runbook-details-and-reference`
    );
    const mdBody = `Sources: ${urls.map((u, i) => `[${i + 1}](${u})`).join(' ')}`;
    const linkHtml = `<p>Sources: ${urls.map((u, i) => `<a href="${u}">${i + 1}</a>`).join(' ')}</p>`;
    expect(mdBody.length).toBeGreaterThan(700);
    // Visible HTML text is 1 line ("Sources: 1 ... 9"), NOT 19 lines of raw Markdown URLs.
    expect(continuedH(agentEv('$links', html(linkHtml, mdBody)), PHONE)).toBe(8 + 22);
  });

  it('prices code blocks (short, wrapped, >16-line collapsed), lists, and tables accurately', () => {
    const codeAndList = html(
      '<p>Reply <strong>1</strong></p><pre><code>function step() {\n  return 1;\n}</code></pre>' +
        '<ul><li>first point</li><li>second point</li></ul>'
    );
    expect(continuedH(agentEv('$code-list', codeAndList))).toBe(
      8 + Math.round(52 + 3 * 19.5 + (3 + 0.8) * 22)
    );

    const tenWrapped = html(
      `<pre><code>${seq(10, (i) => `const item_${i} = computeSummaryValue(input_${i}, option_${i});`)}</code></pre>`
    );
    const tenEv = agentEv('$ten-wrapped', tenWrapped);
    const narrowCoarse = continuedH(tenEv, PHONE);
    expect(narrowCoarse).toBeGreaterThan(continuedH(tenEv, { ...FINE, wrapChars: 110 }));
    expect(narrowCoarse).toBe(8 + Math.round(71 + 20 * 19.5));

    const fortyEv = agentEv(
      '$forty',
      html(`<pre><code>${seq(40, (i) => `line ${i}`)}</code></pre>`)
    );
    expect(continuedH(fortyEv, { ...FINE, wrapChars: 48 })).toBe(8 + 36 + 270);
    expect(continuedH(fortyEv, PHONE)).toBe(8 + 53 + 270);

    const simpleEv = agentEv(
      '$simple-table',
      html('<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>')
    );
    expect(continuedH(simpleEv, { ...FINE, wrapChars: 48 })).toBe(8 + 2 * (17 + 22));

    const wideEv = agentEv(
      '$wide-table',
      html(
        '<table><tr><th>Stage</th><th>Target</th><th>Status</th></tr>' +
          '<tr><td>Phase 1</td><td>Service X</td><td>Verified and rolled out across all nodes</td></tr></table>'
      )
    );
    expect(continuedH(wideEv, { ...FINE, wrapChars: 38 })).toBe(
      continuedH(wideEv, { ...FINE, wrapChars: 110 }) + 66
    );
  });
});

describe('message row estimation', () => {
  it.each([
    [7, 154],
    [8, 176],
    [9, 176],
  ] as const)(
    'estimates a %i-line human message in both room and thread history',
    (lines, bodyPx) => {
      const message = ev({ content: text(seq(lines, (i) => `line ${i + 1}`)) });
      // The body is capped by 11em at the default 16px font. The toggle overlays it.
      expect(roomH(message, undefined, collapse)).toBe(8 + bodyPx);
      expect(continuedH(message)).toBe(8 + bodyPx);
    }
  );

  it.each([8, 9])('prices %i saturated lines at the current fold, even on cache hits', (lines) => {
    const message = ev({ content: text(seq(lines, (i) => `line ${i + 1}`)) });
    for (const foldedBodyPx of [176, 220, 132, 176]) {
      const layout = { ...FINE, foldedBodyPx };
      expect(continuedH(message, layout)).toBe(8 + foldedBodyPx);
    }
  });

  it('does not enlarge unsaturated text or agent replies with the fold', () => {
    const layout = { ...FINE, foldedBodyPx: 220 };
    expect(continuedH(ev({ content: text(seq(7, () => 'line')) }), layout)).toBe(8 + 154);
    expect(continuedH(agentEv('$long', text(seq(12, () => 'line'))), layout)).toBe(8 + 264);
  });

  it('prices only the closed canvas receipt, but prices an edited body that no longer validates', () => {
    const above = ev({ id: '$canvas', ts: BASE_TS - 1_000 });
    const content = buildCanvasResponseContent(
      { eventId: '$canvas', revisionEventId: '$canvas', agentUserId: AGENT, agentName: 'Guide' },
      { data: { answer: 'line '.repeat(200) }, label: 'Saved' }
    );
    const message = ev({ content });
    const full = { ...collapse, manualExpanded: true, wrapChars: 38 };
    expect(roomH(message, above, full)).toBe(8 + 22);
    expect(roomH(message, above, collapse)).toBe(8 + 22);

    const body = seq(12, (i) => `ordinary line ${i + 1}`);
    message.makeReplaced(
      editEv('$edit', '$e', { ...content, body, format: undefined, formatted_body: undefined })
    );
    expect(roomH(message, above, full)).toBe(8 + 12 * 22);
  });

  it('handles plain text, edits, reactions, folded human vs full agent replies, and media', () => {
    const short = ev({ id: '$short', content: text('hello') });
    expect(continuedH(short)).toBe(8 + 22);
    expect(threadH(short, undefined, { compact: true })).toBe(6 + 22);

    const plain = ev({ content: text('one\ntwo\nthree') });
    expect(continuedH(plain)).toBe(8 + 3 * 22);
    expect(threadH(editEv('$ed', '$e', text('a')))).toBe(0);
    expect(threadH(rx('$rx', '$e', '👍'))).toBe(0);

    expect(continuedH(ev({ id: '$long-human', content: text('x'.repeat(2000)) }))).toBe(8 + 176);
    const twenty = seq(20, (i) => `line ${i + 1}`);
    expect(continuedH(ev({ content: text(twenty) }))).toBe(8 + 176);
    expect(continuedH(agentEv('$a20', text(twenty)))).toBe(8 + 20 * 22);
    const foreignAgent = ev({
      id: '$foreign-agent',
      sender: '@mindroom_dev:elsewhere.org',
      content: text(twenty),
    });
    expect(continuedH(foreignAgent)).toBe(8 + 176);

    const sixtyFive = seq(65, (i) => `Step ${i + 1}: verify Service X`);
    expect(continuedH(agentEv('$a65', text(sixtyFive)))).toBe(8 + 65 * 22);

    const longAgentBody = seq(
      120,
      (i) => `Item ${i + 1}: Service X passed verification check with nominal latency.`
    );
    expect(longAgentBody.length).toBeGreaterThan(4096);
    expect(
      continuedH(agentEv('$a-long', text(longAgentBody)), { compact: false, wrapChars: 38 })
    ).toBe(8 + 240 * 22);

    const summaryText = 'Service X rollout summary\n'.repeat(4);
    const summaryMarker = ev({
      id: '$summary-marker',
      content: {
        body: summaryText,
        msgtype: 'm.notice',
        [THREAD_SUMMARY_METADATA_KEY]: { version: 1, summary: summaryText, message_count: 21 },
      },
    });
    expect(threadH(summaryMarker)).toBe(8 + 22);

    const legacySummary = ev({
      id: '$legacy-summary',
      content: text(
        seq(10, (i) => `answer line ${i}`),
        { [THREAD_SUMMARY_METADATA_KEY]: true }
      ),
    });
    expect(continuedH(legacySummary)).toBe(8 + 10 * 22);

    const hugeLegacy = ev({
      id: '$huge-legacy',
      content: text('x\n'.repeat(10_000), { [THREAD_SUMMARY_METADATA_KEY]: true }),
    });
    expect(continuedH(hugeLegacy)).toBe(8 + 240 * 22);

    const sixty = html(
      `<ul>${seq(60, (i) => `<li>Item ${i + 1}: verify Service X</li>`, '')}</ul>`,
      seq(60, (i) => `- Item ${i + 1}: verify Service X`)
    );
    expect(continuedH(agentEv('$a60', sixty))).toBe(8 + 60 * 22);

    const longCode = html(`<pre><code>${seq(30, (n) => `line ${n}`)}</code></pre>`);
    expect(continuedH(ev({ content: longCode }))).toBe(8 + 176);
    expect(continuedH(agentEv('$ac', longCode))).toBe(8 + 36 + 270);

    const img = ev({ content: { msgtype: 'm.image', body: 'a.png', info: { w: 800, h: 400 } } });
    const thumbnail = { msgtype: 'm.image', info: { w: 20, h: 20 } };
    const thumb = ev({
      id: '$t',
      content: { ...thumbnail, body: '1\n2\n3\n4\n5\n6' },
    });
    expect(continuedH(img)).toBe(8 + 200);
    expect(continuedH(thumb)).toBe(8 + 6 * 22);
    expect(continuedH(ev({ content: { ...thumbnail, body: twenty } }))).toBe(8 + 9 * 22);
  });

  it.each([
    ['desktop', { ...FINE, wrapChars: 110 }, 86],
    ['phone', PHONE, 152],
  ] as const)('estimates a body-only agent table like an HTML table on %s', (_name, layout, px) => {
    const body = '| Fruit | Crates | Stage |\n| --- | --- | --- |\n| Pear | 2 | Packed |';
    const formatted =
      '<table><thead><tr><th>Fruit</th><th>Crates</th><th>Stage</th></tr></thead>' +
      '<tbody><tr><td>Pear</td><td>2</td><td>Packed</td></tr></tbody></table>';
    const formattedPx = continuedH(agentEv('$html-table', html(formatted, body)), layout);

    expect(formattedPx).toBe(px);
    expect(continuedH(agentEv('$plain-table', text(body)), layout)).toBe(formattedPx);
    expect(continuedH(ev({ content: text(body) }), layout)).toBe(8 + 3 * 22);
  });

  it('matches formatMarkdownTextBodyAsHtml parity on fences and inline-marker budget fallback', () => {
    const eighty = seq(80, (i) => `const step_${i} = runStage(${i});`);
    const htmlPx = continuedH(
      agentEv('$h80', html(`<pre><code>${eighty}</code></pre>`, eighty)),
      PHONE
    );
    expect(htmlPx).toBe(8 + 53 + 270);
    // Unindented backticks collapse via formatMarkdownTextBodyAsHtml; tilde, indented, unclosed do not.
    expect(continuedH(agentEv('$bt', text(`\`\`\`ts\n${eighty}\n\`\`\``)), PHONE)).toBe(htmlPx);
    expect(continuedH(agentEv('$ti', text(`~~~ts\n${eighty}\n~~~`)), PHONE)).toBe(8 + 82 * 22);
    expect(continuedH(agentEv('$in', text(`   \`\`\`ts\n${eighty}\n   \`\`\``)), PHONE)).toBe(
      8 + 82 * 22
    );
    expect(continuedH(agentEv('$op', text(`\`\`\`ts\n${eighty}`)), PHONE)).toBe(8 + 81 * 22);

    // ~6 KB body-only Python snippet with >512 underscores exceeds formatMarkdownTextBodyAsHtml's
    // inline-marker budget (returns '') and prices in full, NOT collapsed to 331 px.
    const heavyPy = seq(
      90,
      (i) => `val_a_b_c_d_e_${i} = run_stage_check_value(${i}, max_retries_count)`
    );
    expect(heavyPy.length).toBeGreaterThan(5_000);
    expect(
      continuedH(agentEv('$bud', text(`\`\`\`python\n${heavyPy}\n\`\`\``)), PHONE)
    ).toBeGreaterThan(3_000);

    const ten = seq(10, (i) => `const check_${i} = verifyServiceHealth("service-${i}", timeout);`);
    expect(continuedH(agentEv('$m10', text(`\`\`\`ts\n${ten}\n\`\`\``)), PHONE)).toBe(
      continuedH(agentEv('$h10', html(`<pre><code>${ten}</code></pre>`, ten)), PHONE)
    );
  });

  it('sanitizes hydrated v3 long_text sidecars so restored tool markers fold finished work', async () => {
    const owner = {};
    const preview = {
      msgtype: 'm.file',
      body: 'Checking Service X...',
      url: 'mxc://example.org/sidecar-v3-folded',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      'io.mindroom.ai_run': AI_RUN,
      'io.mindroom.stream_status': 'completed',
    };
    const head = Array.from({ length: 20 }, (_, i) => `Step ${i + 1}: checking shard ${i + 1}.`);
    const sidecarJson = JSON.stringify({
      ...html(
        `${head.map((l) => `<p>${l}</p>`).join('\n')}\n<p>All checks passed.</p>`,
        `${head.join('\n')}\n\nAll checks passed.`
      ),
      'io.mindroom.tool_trace': {
        version: 3,
        events: [{ type: 'tool_call_completed', tool_name: 'shell', body_line: 21, at: 20 }],
      },
    });
    const message = agentEv('$v3', preview);
    const opts = { ...PHONE, longTextCacheOwner: owner };
    const coldPx = threadH(message, undefined, opts);
    await hydrateLongTextSource(getLongTextSource(preview)!, async () => sidecarJson, owner);
    expect(threadH(message, undefined, opts)).toBe(8 + 28 + 22 + 60);
    expect(coldPx).not.toBe(8 + 28 + 22 + 60);
  });

  it('folds finished work even when tool calls are shown', () => {
    const checklist = seq(
      40,
      (i) => `<li>Check ${i + 1}: verify Service X shard ${i + 1}</li>`,
      ''
    );
    const reply = agentEv(
      '$folded-checklist',
      html(
        `<ul>${checklist}</ul><p>🔧 <code>shell</code> [1]</p><p>All checks passed.</p>`,
        'done',
        {
          'io.mindroom.ai_run': AI_RUN,
          'io.mindroom.stream_status': 'completed',
          'io.mindroom.reasoning': { text: 'Planning checks.', duration_ms: 2100 },
        }
      )
    );
    expect(threadH(reply, undefined, { compact: false, showToolCalls: false })).toBe(
      8 + 28 + 22 + 38
    );
    expect(threadH(reply, undefined, SHOW_TOOLS)).toBe(8 + 28 + 22 + 38);
  });

  it('prices Reasoning, standalone ToolCallsFold cog, and consecutive vs separated visible tool runs', () => {
    // Two-line answer clears the 94 px ModelBadge floor so fine-pointer assertions stay sensitive to the 26 px cog.
    const atStart = html(
      '<p>🔧 <code>read_file</code> [1]</p><p>🔧 <code>shell</code> [2]</p><p>Summary ready.<br/>All clear.</p>',
      '🔧 `read_file` [1]\n🔧 `shell` [2]\nSummary ready.\nAll clear.',
      { 'io.mindroom.ai_run': AI_RUN, 'io.mindroom.stream_status': 'completed' }
    );
    const noReason = agentEv('$t-only', atStart);
    expect(threadH(noReason, undefined, { ...FINE, showToolCalls: false })).toBe(8 + 26 + 44 + 38);
    expect(threadH(noReason, undefined, { ...COARSE, showToolCalls: false })).toBe(
      8 + 36 + 44 + 60
    );
    expect(threadH(noReason, undefined, SHOW_TOOLS)).toBe(8 + 38 + 44 + 38);

    const live = { 'io.mindroom.ai_run': AI_RUN, 'io.mindroom.stream_status': 'streaming' };
    const twelve = agentEv(
      '$t12',
      html(
        `${seq(12, (i) => `<p>🔧 <code>s_${i + 1}</code> [${i + 1}]</p>`, '')}<p>Done.</p>`,
        'Done.',
        live
      )
    );
    const twoHtml = agentEv(
      '$t2h',
      html(
        '<p>🔧 <code>read_file</code> [1]</p><p>🔧 <code>grep</code> [2]</p><p>Checking.</p><p>🔧 <code>shell</code> [3]</p>',
        'Checking.',
        live
      )
    );
    const onePlain = agentEv(
      '$t1p',
      text('🔧 `read_file` [1]\n🔧 `grep` [2]\n\n🔧 `shell` [3]\nSummary.', live)
    );
    const twoPlain = agentEv('$t2p', text('🔧 `read_file` [1]\nChecking.\n🔧 `shell` [2]', live));
    expect(threadH(twelve, undefined, SHOW_TOOLS)).toBe(8 + 38 + 22 + 38);
    expect(threadH(twoHtml, undefined, SHOW_TOOLS)).toBe(8 + 2 * 38 + 22 + 38);
    expect(threadH(onePlain, undefined, SHOW_TOOLS)).toBe(8 + 38 + 22 + 38);
    expect(threadH(twoPlain, undefined, SHOW_TOOLS)).toBe(8 + 2 * 38 + 22 + 38);

    const withReason = agentEv('$t-reason', {
      ...atStart,
      'io.mindroom.reasoning': { text: 'Check', duration_ms: 1200 },
    });
    expect(threadH(withReason, undefined, { ...COARSE, showToolCalls: false })).toBe(
      8 + 28 + 44 + 60
    );
  });

  it('strips 80-line Matrix reply fallbacks and adds quote height only when a reply quote renders', () => {
    const quoted = Array.from({ length: 80 }, (_, i) => `Quoted line ${i + 1} for Service X.`);
    const fbBody = `> <${USER}> ${quoted[0]}\n${quoted
      .slice(1)
      .map((l) => `> ${l}`)
      .join('\n')}\n\nDone.`;
    const fbHtml = `<mx-reply><blockquote><a href="https://matrix.to/#/!r/$t">In reply to</a> <a href="https://matrix.to/#/${USER}">${USER}</a><br/>${quoted.join('<br/>')}</blockquote></mx-reply>Done.`;
    const target = ev({ id: '$target' });
    const other = ev({ id: '$other', sender: '@bob:example.org', ts: BASE_TS + 1000 });
    const inReply = { 'm.relates_to': { 'm.in_reply_to': { event_id: '$target' } } };

    const genuine = agentEv('$rh', html(fbHtml, fbBody, inReply), BASE_TS + 2000);
    expect(threadH(genuine, agentEv('$target', text('hi')), { ...FINE, ...collapse })).toBe(30);
    expect(threadH(genuine, other)).toBe(8 + 22 + 24 + 38);
    expect(threadH(genuine, target)).toBe(68);

    const bodyOnly = agentEv('$rp', text(fbBody, inReply), BASE_TS + 3000);
    expect(threadH(bodyOnly, other)).toBe(8 + 22 + 24 + 38);

    const nestedReply = '> <@a:example.org> one\n\n> <@b:example.org> two\n\nanswer';
    expect(continuedH(ev({ id: '$nested-plain', content: text(nestedReply) }))).toBe(8 + 3 * 22);
    expect(
      continuedH(
        ev({
          id: '$nested-media',
          content: { msgtype: 'm.image', body: nestedReply, info: { w: 100, h: 40 } },
        })
      )
    ).toBe(8 + 3 * 22);
    const toolWithReplyTail = agentEv(
      '$tool-reply-tail',
      html('<p>fallback</p>', 'Checking.\n🔧 `shell` [1]\n> <@a:example.org> one\n\nanswer', {
        'io.mindroom.ai_run': AI_RUN,
        'io.mindroom.stream_status': 'completed',
      })
    );
    expect(threadH(toolWithReplyTail)).toBe(8 + 28 + 22 + 38);

    const threadFb = agentEv(
      '$rt',
      html(fbHtml, fbBody, {
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$target',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$target' },
        },
      }),
      BASE_TS + 4000
    );
    expect(threadH(threadFb, other)).toBe(68);
  });

  it('prices unanswered vs answered QuestionCards and invalidates cache on answer arrival or retraction', () => {
    const qText = 'Which cluster should run the rollout?';
    const labels = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta'];
    const keys = labels.map((_, i) => `${i + 1}\uFE0F\u20E3`);
    const interactive = {
      version: 1,
      question_text: qText,
      options: Object.fromEntries(keys.map((k, i) => [k, labels[i]!.toLowerCase()])),
      option_labels: Object.fromEntries(keys.map((k, i) => [k, labels[i]!])),
    };

    const plainQ = agentEv('$q6', text(qText, { 'io.mindroom.interactive': interactive }));
    const rxs = [
      rx('$seed', '$q6', keys[0]!, AGENT, BASE_TS + 1000),
      rx('$like', '$q6', '👍', USER, BASE_TS + 2000),
    ];
    const opts = {
      compact: false,
      wrapChars: 48,
      timelineSet: relSet('$q6', 'm.annotation', 'm.reaction', rxs),
    };
    const unanswered = continuedH(plainQ, opts);
    expect(unanswered).toBe(8 + 22 + 30 + 6 * 42);

    // Swap 👍 -> answer reaction (active count stays 2) to verify exact answer-state invalidation.
    redact(rxs[1]!, '$r-like');
    const answer = rx('$ans', '$q6', keys[1]!, USER, BASE_TS + 3_000);
    rxs.push(answer);
    const answered = continuedH(plainQ, opts);
    expect(answered).toBe(8 + 22 + 30 + 42);
    expect(unanswered - answered).toBe(5 * 42);

    redact(answer, '$r-ans');
    expect(continuedH(plainQ, opts)).toBe(unanswered);

    const fbBaseContent = html(
      `<p>${qText}</p><ol>${keys.map((k, i) => `<li>${k} ${labels[i]}</li>`).join('')}</ol><p>${INTERACTIVE_INSTRUCTION_TEXT}</p>`,
      `${qText}\n${labels.map((l, i) => `${i + 1}. ${l}`).join('\n')}\n${INTERACTIVE_INSTRUCTION_TEXT}`
    );
    const fbQ = agentEv('$q6-fb', { ...fbBaseContent, 'io.mindroom.interactive': interactive });
    const fbRxs: MatrixEvent[] = [];
    const fbOpts = {
      compact: false,
      wrapChars: 48,
      timelineSet: relSet('$q6-fb', 'm.annotation', 'm.reaction', fbRxs),
    };
    const fbBasePx = continuedH(agentEv('$q6-fb-plain', fbBaseContent), {
      compact: false,
      wrapChars: 48,
    });
    const unansweredFb = continuedH(fbQ, fbOpts);
    expect(unansweredFb).toBe(fbBasePx + 6 * 20);

    fbRxs.push(rx('$fb-ans', '$q6-fb', keys[2]!, USER, BASE_TS + 4_000));
    const answeredFb = continuedH(fbQ, fbOpts);
    expect(answeredFb).toBe(fbBasePx + 20 - 5 * 22);
    expect(unansweredFb - answeredFb).toBe(5 * (20 + 22));
  });
});

describe('row estimate reuse and edit awareness', () => {
  it('reuses two Markdown body prices on row misses, but drops them on parser fallback', () => {
    const content = text(`**Report:** ${'Verified each item in the review. '.repeat(8)}`);
    const estimate = (event: MatrixEvent, wrapChars: number) =>
      continuedH(event, { ...FINE, wrapChars, matchMessageLink: () => undefined });
    const message = agentEv('$report', content);
    const narrow = estimate(agentEv('$cold', content), 24);
    const middle = estimate(agentEv('$cold', content), 48);
    const wide = estimate(agentEv('$cold', content), 72);
    expect(narrow).toBeGreaterThan(middle);
    expect(middle).toBeGreaterThan(wide);
    const format = vi.spyOn(blocks, 'formatMarkdownTextBodyAsHtml');
    try {
      expect([24, 48, 24, 48].map((width) => estimate(message, width))).toEqual([
        narrow,
        middle,
        narrow,
        middle,
      ]);
      expect(format).toHaveBeenCalledTimes(2);
      expect(estimate(message, 72)).toBe(wide);
      expect(estimate(message, 48)).toBe(middle);
      expect(format).toHaveBeenCalledTimes(3);
      expect(estimate(message, 24)).toBe(narrow);
      expect(format).toHaveBeenCalledTimes(4);

      format.mockReturnValueOnce('');
      estimate(message, 48);
      expect(estimate(message, 24)).toBe(narrow);
      expect(format).toHaveBeenCalledTimes(6);
    } finally {
      format.mockRestore();
    }
  });

  it('reprices the same Markdown when tool controls, reasoning, or completion change', () => {
    const body = `**Plan:** ${'Check the ridge. '.repeat(8)}\n\n🔧 \`shell\` [1]\n\nDone.`;
    const content = text(body, {
      'io.mindroom.ai_run': AI_RUN,
      'io.mindroom.stream_status': 'streaming',
    });
    const message = agentEv('$report', content);
    const check = (opts: ThreadOpts = FINE) => {
      const px = continuedH(message, opts);
      expect(px).toBe(continuedH(agentEv('$cold', message.getContent()), opts));
      return px;
    };
    const streaming = check();
    expect(check(COARSE)).toBeGreaterThan(streaming);
    expect(check()).toBe(streaming);
    expect(check(SHOW_TOOLS)).toBeGreaterThan(streaming);
    expect(check()).toBe(streaming);
    message.getContent()['io.mindroom.reasoning'] = { text: 'Reviewing.' };
    const reasoning = check();
    expect(reasoning).toBeGreaterThan(streaming);
    const finished = { ...message.getContent(), 'io.mindroom.stream_status': 'completed' };
    message.makeReplaced(editEv('$edit', '$report', finished, { sender: AGENT }));
    expect(check()).toBeLessThan(reasoning);
  });

  it('reuses WeakMap entries until content, edits, metadata, or redaction change', () => {
    const reply = ev({ content: text('one\ntwo') });
    const relation = vi.spyOn(reply, 'getRelation');
    expect(continuedH(reply)).toBe(8 + 2 * 22);
    const reads = relation.mock.calls.length;
    expect(continuedH(reply)).toBe(8 + 2 * 22);
    expect(relation.mock.calls.length).toBe(reads);
    expect(continuedH(reply, { compact: true })).toBe(6 + 2 * 22);

    const twelve = seq(12, (i) => `line ${i + 1}`);
    reply.makeReplaced(editEv('$edit', '$e', text(twelve)));
    expect(continuedH(reply)).toBe(8 + 176);

    reply.getContent()[THREAD_SUMMARY_METADATA_KEY] = true;
    expect(continuedH(reply)).toBe(8 + 12 * 22);

    redact(reply, '$redaction');
    expect(continuedH(reply)).toBe(8 + 22);
    expect(continuedH(reply)).not.toBe(8 + 12 * 22);
  });

  it('resolves unapplied m.replace edits once and invalidates on in-place mutation or newer edit', () => {
    const target = agentEv(
      '$think',
      text('Thinking...', {
        'io.mindroom.ai_run': AI_RUN,
        'io.mindroom.stream_status': 'streaming',
      })
    );
    const fifteen = seq(15, (i) => `Line ${i + 1}: short result.`);
    const done = { 'io.mindroom.ai_run': AI_RUN, 'io.mindroom.stream_status': 'completed' };
    const edit = editEv('$e1', '$think', text(fifteen, done), {
      sender: AGENT,
      outer: { 'io.mindroom.ai_run': AI_RUN },
    });
    const edits = [edit];
    const opts = { ...PHONE, timelineSet: relSet('$think', 'm.replace', 'm.room.message', edits) };
    const editedSpy = vi.spyOn(roomUtils, 'getEditedEvent');
    const latestSpy = vi.spyOn(roomUtils, 'getLatestMessageContent');
    try {
      const firstPx = threadH(target, undefined, opts);
      expect(firstPx).toBe(8 + 15 * 22 + 60);
      for (let i = 0; i < 4; i += 1) expect(threadH(target, undefined, opts)).toBe(firstPx);
      expect(editedSpy).toHaveBeenCalledTimes(1);
      expect(latestSpy).toHaveBeenCalledTimes(1);

      (edit.getContent()['m.new_content'] as Record<string, unknown>)['io.mindroom.reasoning'] = {
        text: 'Added.',
      };
      expect(threadH(target, undefined, opts)).toBe(firstPx + 28);
      expect(editedSpy).toHaveBeenCalledTimes(2);

      edits.push(
        editEv('$e2', '$think', text('Short final', done), { sender: AGENT, ts: BASE_TS + 4_000 })
      );
      expect(threadH(target, undefined, opts)).toBe(8 + 28 + 22 + 60);
      expect(editedSpy).toHaveBeenCalledTimes(3);
    } finally {
      editedSpy.mockRestore();
      latestSpy.mockRestore();
    }
  });
});

describe('columnWrapCharsForWidth', () => {
  it.each([
    [390, 38, 44],
    [960, 110, 116],
    [200, 24, 24],
    [undefined, 48, 48],
  ] as const)(
    'wraps a %s px column at %i chars by default and %i in reading layout',
    (width, normal, reading) => {
      expect(columnWrapCharsForWidth(width)).toBe(normal);
      expect(columnWrapCharsForWidth(width, { readingLayout: false })).toBe(normal);
      expect(columnWrapCharsForWidth(width, { readingLayout: true })).toBe(reading);
    }
  );
});

describe('resolveTimelineLayoutMetrics', () => {
  it('uses the wider body to wrap phone reading rows', () => {
    expect(resolveTimelineLayoutMetrics(390, true, { readingLayout: true }).wrapChars).toBe(44);
    expect(resolveTimelineLayoutMetrics(390, true).wrapChars).toBe(38);
  });
});

describe('estimateThreadRowHeight and estimateRoomRowHeight', () => {
  const first = ev({ id: '$first' });

  it('applies author headers, coarse SenderLine, ModelBadge floor, compact mode, and badges', () => {
    expect(threadH(first, undefined, FINE)).toBe(68);
    expect(threadH(first, undefined, COARSE)).toBe(90);
    expect(threadH(first, undefined, { compact: true, coarsePointer: true })).toBe(6 + 22);

    const agentShort = agentEv(
      '$a-short',
      text('ok', { 'io.mindroom.ai_run': AI_RUN }),
      BASE_TS + 1_000
    );
    expect(threadH(agentShort, first, FINE)).toBe(94);
    expect(threadH(agentShort, first, COARSE)).toBe(114);
    expect(threadH(agentShort, first, { ...COARSE, compactRhythm: true })).toBe(102);

    expect(roomH(first, undefined, { chronologicalRoom: true })).toBe(60);
    expect(roomH(first, undefined, { threadBadge: true })).toBe(68 + 31);
  });

  it('handles room group continuation, agent ownRun separation, column width wrapping, and state events', () => {
    expect(roomH(ev({ id: '$3', content: text('a\nb\nc') }))).toBe(8 + 3 * 22 + 38);
    const next = ev({ id: '$next', ts: BASE_TS + 1_000 });
    expect(roomH(next, first)).toBe(68);
    expect(roomH(next, first, collapse)).toBe(30);

    const ownRun = ev({
      id: '$run',
      ts: BASE_TS + 1_000,
      content: text('hi', { 'io.mindroom.ai_run': { version: 1, status: 'completed' } }),
    });
    const stream = agentEv(
      '$stream',
      text('hi', { 'io.mindroom.stream_status': 'streaming' }),
      BASE_TS + 1_000
    );
    expect(roomH(ownRun, first, collapse)).toBe(68);
    expect(roomH(stream, undefined, collapse)).toBe(68);

    const four = agentEv(
      '$step',
      text('Step 1/3 for Item A: inspecting Service X rollout diagnostics.\n'.repeat(4))
    );
    const phoneC = roomH(four, first, { wrapChars: 38, coarsePointer: true });
    const deskF = roomH(four, first, { wrapChars: 110, coarsePointer: false });
    expect(phoneC - deskF).toBe(4 * 22 + (60 - 38));

    expect(
      roomH(ev({ type: 'm.room.member', stateKey: USER, content: { membership: 'join' } }))
    ).toBe(28);
    expect(roomH(ev({ type: 'm.room.power_levels', stateKey: '', content: {} }))).toBe(0);
    expect(roomH(ev({ type: 'm.call.invite', content: {} }), first)).toBe(0);
  });
});

describe('phone reading layout row estimates', () => {
  const reading = { readingLayout: true };
  const readingPhone = { ...COARSE, ...reading, wrapChars: columnWrapCharsForWidth(390, reading) };
  const first = ev({ id: '$first' });
  const shortRun = agentEv('$short-run', text('ok', { 'io.mindroom.ai_run': AI_RUN }));
  const line = 'Review the final notes before we ship it.';

  it.each([
    ['fine', false, 64],
    ['coarse', true, 68],
  ] as const)(
    'fits the inline model badge in the %s header track',
    (_pointer, coarsePointer, header) => {
      const opts = { ...readingPhone, coarsePointer };
      const height = 8 + 22 + header;
      expect(threadH(first, undefined, opts)).toBe(height);
      expect(threadH(shortRun, first, opts)).toBe(height);
      expect(roomH(first, undefined, opts)).toBe(height);
      expect(roomH(shortRun, first, opts)).toBe(height);
    }
  );

  it('wraps follow-ups at full width without adding a header or grid gap', () => {
    const followUp = ev({ id: '$next', ts: BASE_TS + 1_000, content: text(line) });
    expect(threadH(followUp, first, { ...PHONE, ...collapse })).toBe(8 + 2 * 22);
    expect(threadH(followUp, first, { ...readingPhone, ...collapse })).toBe(8 + 22);
    expect(roomH(followUp, first, { ...readingPhone, ...collapse })).toBe(8 + 22);
  });

  it('estimates fewer wrapped lines in a list report at 390 px', () => {
    const item = `<li>${line}</li>`;
    const report = ev({ content: html(`<ul>${item.repeat(4)}</ul>`) });
    expect(threadH(report, undefined, PHONE)).toBe(8 + 8 * 22 + 60);
    expect(threadH(report, undefined, readingPhone)).toBe(8 + 4 * 22 + 68);
  });

  it('wraps code at 42 chars in the wider body, not the full prose width', () => {
    const code = `${'x'.repeat(42)}\n${'x'.repeat(43)}\n`.repeat(3);
    const block = agentEv('$code', html(`<pre><code>${code}</code></pre>`));
    expect(threadH(block, undefined, PHONE)).toBe(8 + 71 + 12 * 19.5 + 60);
    expect(threadH(block, undefined, readingPhone)).toBe(8 + Math.round(71 + 9 * 19.5) + 68);
  });

  it('keeps Compact, Bubble and desktop coarse estimates on their existing geometry', () => {
    expect(threadH(first, undefined, { ...PHONE, compact: true })).toBe(6 + 22);
    expect(threadH(shortRun, first, { ...PHONE, readingLayout: false })).toBe(114);
    expect(roomH(shortRun, first, { ...COARSE, wrapChars: columnWrapCharsForWidth(960) })).toBe(
      114
    );
  });
});

describe('cached URL preview estimates', () => {
  const guide = 'https://example.org/guide';
  const film = 'https://youtu.be/ExAmplE_0-1';
  const post = 'https://x.com/scout/status/42';
  const banner = {
    'og:title': 'Field guide',
    'og:description': 'Notes from the ridge.',
    'og:image': 'mxc://example.org/ridge',
    'og:image:width': 960,
    'og:image:height': 540,
  };
  const social = {
    'io.mindroom.preview': {
      version: 1,
      kind: 'post',
      platform: 'x',
      author: { name: 'Scout' },
      text: 'Field notes',
      media: [
        { kind: 'image', url: 'mxc://example.org/ridge' },
        { kind: 'image', url: 'mxc://example.org/trail' },
      ],
      quote: {
        author: { name: 'Ranger' },
        text: 'Trail is open.',
        url: 'https://example.org/notes',
        media_thumbnail: 'mxc://example.org/trail',
      },
    },
  };
  // The homeserver can return partial OG fields and structured post metadata.
  const setup = () => {
    const mx = { getUrlPreview: vi.fn<() => Promise<IPreviewUrlResponse>>() };
    const cache = (url: string, raw: Record<string, unknown>) => {
      mx.getUrlPreview.mockResolvedValueOnce(raw as IPreviewUrlResponse);
      return fetchUrlPreview(mx, url, BASE_TS);
    };
    return { cache, opts: { ...PHONE, urlPreviewCacheOwner: mx } };
  };

  it.each([
    ['empty response', guide, {}, 0],
    ['title-only response', guide, { 'og:title': 'Field guide' }, 0],
    ['banner', guide, banner, 258],
    ['YouTube player and link', film, banner, 278],
    ['post with two media tiles and a quote', post, social, 330],
  ] as const)(
    'adds the height for a cached %s, but never guesses while cold',
    async (_kind, url, raw, px) => {
      const { cache, opts } = setup();
      const message = ev({ content: text(url) });
      const noPreview = continuedH(message, PHONE);
      expect(continuedH(message, opts)).toBe(noPreview);
      await cache(url, raw);
      expect(continuedH(message, opts)).toBe(noPreview + px);
      expect(continuedH(message, PHONE)).toBe(noPreview);
    }
  );

  it('estimates a text-only card below 96px for an HTML link with no URL in the plain body', async () => {
    const { cache, opts } = setup();
    const message = ev({ content: html(`<a href="${guide}">Field guide</a>`, 'Field guide') });
    const noPreview = continuedH(message, opts);
    await cache(guide, { 'og:title': 'Field guide', 'og:description': 'Notes from the ridge.' });
    expect(continuedH(message, opts)).toBe(noPreview + 8 + 80);
  });

  it('adds no preview height for a cached URL that appears only inside HTML code', async () => {
    const { cache, opts } = setup();
    await cache(guide, banner);
    const message = ev({ content: html(`<pre><code>${guide}</code></pre>`, guide) });
    expect(continuedH(message, opts)).toBe(continuedH(message, PHONE));
  });

  it('ignores a warm URL preview in a poll fallback body', async () => {
    const { cache, opts } = setup();
    await cache(guide, banner);
    const type = 'm.poll.start';
    const poll = ev({
      type,
      content: { ...buildPollStartContent(pollDraft(), type), ...text(guide) },
    });
    const matchMessageLink = vi.fn();
    expect(continuedH(poll, { ...opts, matchMessageLink })).toBe(254);
    expect(matchMessageLink).not.toHaveBeenCalled();
  });

  it('adds only the tallest compact card, including when the other link is still cold', async () => {
    const { cache, opts } = setup();
    const message = ev({ content: text(`${guide} ${film}`) });
    const noPreview = continuedH(message, PHONE);
    expect(continuedH(message, opts)).toBe(noPreview);
    await cache(guide, banner);
    expect(continuedH(message, opts)).toBe(noPreview + 8 + 96);
    await cache(film, {
      ...banner,
      'og:description': 'A view of the ridge from the annotated footpath on the reserve.',
    });
    expect(continuedH(message, opts)).toBe(noPreview + 8 + 98);
    const pluginLink = { tag: 'test', Component: () => null };
    expect(
      continuedH(message, {
        ...opts,
        matchMessageLink: (url) => (url === film ? pluginLink : undefined),
      })
    ).toBe(noPreview + 258);
  });

  it('reuses edited Markdown but reprices previews and checks the latest body', async () => {
    const { cache, opts } = setup();
    await cache(guide, banner);
    const pluginLink = { tag: 'test', Component: () => null };
    const filtered = { ...opts, matchMessageLink: () => pluginLink };
    const body = `**Notes** ${'ridge '.repeat(5)}\n${guide}`;
    const changed = body.replaceAll('ridge ', 'ridge\n');
    const custom = html('<p>Short.</p>', changed);
    const previewPx = continuedH(agentEv('$cold', text(body)), opts);
    const filteredPx = continuedH(agentEv('$cold', text(body)), filtered);
    const editedPx = continuedH(agentEv('$cold', text(changed)), filtered);
    const customPx = continuedH(agentEv('$cold', custom), filtered);
    expect(changed).toHaveLength(body.length);
    expect(previewPx).toBeGreaterThan(filteredPx);
    expect(editedPx).not.toBe(filteredPx);
    expect(customPx).not.toBe(editedPx);

    const message = agentEv('$report', text('Draft.'));
    const edit = (id: string, content: Record<string, unknown>) =>
      message.makeReplaced(editEv(id, '$report', content, { sender: AGENT }));
    const format = vi.spyOn(blocks, 'formatMarkdownTextBodyAsHtml');
    try {
      edit('$first', text(body));
      expect(continuedH(message, opts)).toBe(previewPx);
      expect(continuedH(message, filtered)).toBe(filteredPx);
      expect(format).toHaveBeenCalledTimes(1);

      edit('$second', text(changed));
      expect(continuedH(message, filtered)).toBe(editedPx);
      expect(format).toHaveBeenCalledTimes(2);
      edit('$custom', custom);
      expect(continuedH(message, filtered)).toBe(customPx);
      edit('$plain', text(changed));
      expect(continuedH(message, filtered)).toBe(editedPx);
      expect(format).toHaveBeenCalledTimes(3);
    } finally {
      format.mockRestore();
    }
  });

  it.each([21, 240])(
    'keeps a warm banner inside the sidecar height cap for %i lines of text',
    async (lines) => {
      const { cache, opts } = setup();
      const body = `${guide}\n${seq(lines - 1, (i) => `line ${i + 1}`)}`;
      const hydrated = html(`<p>${body.replaceAll('\n', '<br>')}</p>`, body);
      const sidecar = {
        msgtype: 'm.file',
        body: 'Field guide continues in the attachment.',
        url: 'mxc://example.org/guide-sidecar',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      };
      const longTextCacheOwner = {};
      await hydrateLongTextSource(
        getLongTextSource(sidecar)!,
        async () => JSON.stringify(hydrated),
        longTextCacheOwner
      );
      await cache(guide, banner);

      const message = ev({ content: sidecar });
      const warm = { ...opts, longTextCacheOwner };
      const expandedPx = 8 + Math.min(lines * 22 + 258, 240 * 22);
      expect(continuedH(message, warm)).toBe(8 + 176);
      expect(continuedH(message, { ...warm, manualExpanded: true })).toBe(expandedPx);
      expect(continuedH(agentEv('$sidecar', sidecar), warm)).toBe(expandedPx);
      expect(continuedH(ev({ content: hydrated }), opts)).toBe(8 + 176 + 258);
      expect(continuedH(agentEv('$ordinary', hydrated), opts)).toBe(8 + lines * 22 + 258);
    }
  );

  it.each([
    [
      'canvas receipt',
      buildCanvasResponseContent(
        {
          eventId: '$canvas',
          revisionEventId: '$canvas',
          agentUserId: AGENT,
          agentName: 'Guide',
        },
        { data: {}, label: guide }
      ),
    ],
    [
      'transcribing placeholder',
      html(`<a href="${guide}">Field guide</a>`, MINDROOM_TRANSCRIBING_PLACEHOLDER_BODY, {
        'com.mindroom.visible_router_voice_echo': true,
      }),
    ],
    [
      'action notice',
      text(guide, { msgtype: 'm.notice', [CHAT_UI_ACTION_KEY]: { action: 'show_canvas' } }),
    ],
  ])('does not price URL previews on the %s', async (_kind, content) => {
    const { cache, opts } = setup();
    await cache(guide, banner);
    const message = ev({ content });
    expect(continuedH(message, opts)).toBe(continuedH(message, PHONE));
  });

  it('keeps the preview below the text fold and omits it while an agent streams', async () => {
    const { cache, opts } = setup();
    await cache(guide, banner);
    const folded = ev({ content: text(`${guide}\n${seq(20, (i) => `line ${i + 1}`)}`) });
    expect(continuedH(folded, opts)).toBe(8 + 176 + 258);
    const streaming = agentEv(
      '$streaming',
      text(guide, { 'io.mindroom.stream_status': 'streaming' })
    );
    expect(threadH(streaming, undefined, opts)).toBe(threadH(streaming, undefined, PHONE));
  });
});
