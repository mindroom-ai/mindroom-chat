// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Room } from 'matrix-js-sdk';
import i18n from '../../../i18n/i18n';
import ar from '../../../i18n/locales/additions/ar.json';
import { localDigits } from '../../../lib/localDigits';
import { getMatrixToRoom, getMatrixToRoomEvent } from '../../../matrix/matrix-to';
import { getMemberDisplayName } from '../../../matrix/room';
import { MAX_EVENT_CONTENT_BYTES } from '../../../matrix/protocol/longText';
import {
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
} from '../../../messages/html/react-custom-html-parser';
import { parseHtml } from '../../../rich-text/parseHtml';
import { getHomeRoomPath, getSpaceRoomPath } from '../../../routes/pathUtils';
import { excerptSpeakerResolver, formatExcerpt, needsLongTextSidecar } from './formatExcerpt';
import { createInitialDrafts } from './segments';
import {
  AGENT,
  ME,
  SOURCE,
  addSpeaker,
  makeClient,
  makeRoom,
  seedState,
  transcript,
} from './testFixtures';

const draft = { title: 'Call excerpt', note: '', selectedIndices: new Set([2, 0, 1]) };
const formatNote = (note: string, room: Room) =>
  formatExcerpt(i18n.t, room, transcript, { ...draft, note, selectedIndices: new Set() });
const eventHash = `$${'Ab0+/'.repeat(8)}abc`;
const roomHash = `!${'Ab0_-'.repeat(8)}abc`;
const standaloneIds = [
  '$legacy:example.org',
  '$legacy:server',
  '$another:[::1]:8448',
  '$local:localhost',
  eventHash,
  eventHash.replaceAll('+', '-').replaceAll('/', '_'),
  '@robin:server',
  '!room:server',
  '@robin:server:8448',
  '!room:server:8448',
];

describe('excerpt formatting', () => {
  it('names speakers without duplicate-name disambiguators and renders a single canonical payload', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    addSpeaker(room, AGENT, 'Reader');
    expect(getMemberDisplayName(room, ME)).toContain(ME);
    const result = formatExcerpt(i18n.t, room, transcript, draft);
    expect(result).toEqual({
      msgtype: 'm.text',
      body: '### Call excerpt\n\nCall duration: 2 min\n\n**Reader (0:00):** Opening point\n\n**Reader:** Follow-up detail\n\n**Reader (1:00):** Discussion point',
      format: 'org.matrix.custom.html',
      formatted_body:
        '<h3>Call excerpt</h3>\n<p>Call duration: 2 min</p>\n<p><strong>Reader (0:00):</strong> Opening point</p>\n<p><strong>Reader:</strong> Follow-up detail</p>\n<p><strong>Reader (1:00):</strong> Discussion point</p>',
      'm.mentions': {},
    });
  });

  it('shares the Arabic title and duration without isolates, leaving spoken text intact', () => {
    const locale = i18n.cloneInstance({ forkResourceStore: true });
    locale.addResourceBundle('ar', 'translation', ar);
    const t = locale.getFixedT('ar');
    const mx = makeClient();
    const room = makeRoom(mx, SOURCE, 'Private planning room');
    const text = 'Spoken \u2068aside\u2069';
    const result = formatExcerpt(
      t,
      room,
      { durationSeconds: 180, turns: [{ sender: ME, text }] },
      createInitialDrafts(t, 1)[0]!,
      'ar'
    );
    const title = `المقتطف ${localDigits('1', 'ar')}`;
    const minutes = new Intl.NumberFormat('ar', { style: 'unit', unit: 'minute' }).format(3);
    const duration = `مدة المكالمة: ${minutes}`;
    expect(result.body).toBe(`### ${title}\n\n${duration}\n\n**Reader:** ${text}`);

    const options = getReactCustomHtmlParser(mx, room.roomId, { linkifyOpts: LINKIFY_OPTS });
    const markup = renderToStaticMarkup(parseHtml(result.formatted_body, options));
    const rendered = new DOMParser().parseFromString(markup, 'text/html');
    expect(rendered.querySelector('h3')?.textContent).toBe(title);
    expect(Array.from(rendered.querySelectorAll('p'), ({ textContent }) => textContent)).toEqual([
      duration,
      'Reader: Spoken <U+2068>aside<U+2069>',
    ]);
  });

  it('scrubs source metadata, standalone identifiers and permalinks from all editable and spoken content', () => {
    const room = makeRoom(makeClient(), '!opaqueSource', 'Private planning room');
    seedState(room, 'm.room.canonical_alias', {
      alias: '#build:example.org',
      alt_aliases: ['#extra:example.org'],
    });
    addSpeaker(room, AGENT, 'Helper @extra:example.org');
    const words =
      'Ask (@extra:example.org), !other:server.test, #build:example.org, #extra:example.org, !opaqueSource or https://matrix.to/#/%40reader%3Aexample.org from Private planning room. Email work_call+notes@example.org.';
    const result = formatExcerpt(
      i18n.t,
      room,
      { ...transcript, turns: [{ sender: AGENT, text: words }] },
      {
        title: 'From Private planning room',
        note: 'Follow up with @another:[::1]:8448',
        selectedIndices: new Set([0]),
      }
    );
    for (const value of [result.body, result.formatted_body]) {
      expect(value).not.toMatch(/Private planning room|!opaqueSource|[@!#][\w-]+:|matrix\.to/);
      expect(value).toContain('work_call+notes@example.org');
      expect(value).toContain('Helper');
      expect(value).toContain('redacted');
    }
  });

  it('redacts Copy Link and address-bar URLs, plus encoded IDs, without changing normal emails', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    const alias = '#planning:example.org';
    seedState(room, 'm.room.canonical_alias', { alias });
    const origin = window.location.origin;
    const copyLink = getMatrixToRoom(alias);
    const eventLink = getMatrixToRoomEvent(SOURCE, '$copied-event');
    const addressBar = `${origin}${getHomeRoomPath(SOURCE)}?threadId=%24private-thread`;
    const spaceRoute = `${origin}${getSpaceRoomPath('!space:example.org', alias)}`;
    const encodedUser = encodeURIComponent('@reader:example.org');
    const encodedRoom = encodeURIComponent(SOURCE);
    const email = 'work_call+notes@example.org';
    const publicUrl = 'https://docs.example.org/guide';
    const result = formatExcerpt(
      i18n.t,
      room,
      {
        ...transcript,
        turns: [
          { sender: ME, text: `${spaceRoute}, ${encodedUser}, ${encodedRoom}, ${publicUrl}` },
        ],
      },
      {
        ...draft,
        title: `From ${copyLink}`,
        note: `See ${addressBar} or ${eventLink}. Email ${email}.`,
      }
    );
    expect(copyLink).toContain('%23planning');
    expect(addressBar).toContain('%3Aexample.org');
    for (const value of [result.body, result.formatted_body]) {
      expect(value).not.toMatch(/planning|!source|private-thread|copied-event|%40reader|%3a/iu);
      expect(value).not.toContain(origin);
      expect(value).toContain(email);
      expect(value).toContain(publicUrl);
    }
  });

  it('redacts parenthesized aliases both in speech and in copied room links', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    const alias = '#design(review):example.org';
    const copyLink = getMatrixToRoom(alias, ['example.org']);
    expect(copyLink).toContain('/%23design(review):example.org');
    const text = 'See #notes(review):example.org or ask work_call+notes@example.org.';
    const result = formatExcerpt(
      i18n.t,
      room,
      { ...transcript, turns: [{ sender: ME, text }] },
      { ...draft, note: `See (${copyLink}).` }
    );
    for (const value of [result.body, result.formatted_body]) {
      expect(value).not.toMatch(/design|notes\(review\)|via=|%23/);
      expect(value).toContain('work_call+notes@example.org');
    }
    expect(result.body).toContain(String.raw`See \(\[redacted\]\).`);
    expect(result.formatted_body).toContain('<p>See ([redacted]).</p>');
  });

  it('redacts copied links for both source and other aliases with commas', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    const alias = '#handoff,confidential-team:example.org';
    seedState(room, 'm.room.canonical_alias', { alias });
    const copyLink = getMatrixToRoom(alias);
    const otherLink = getMatrixToRoom('#handoff,team:example.org');
    expect(copyLink).toContain('/%23handoff,confidential-team:example.org');
    const note = `See ${copyLink} or ${otherLink},team@example.org.`;
    const result = formatNote(note, room);
    expect(result.body).toContain(String.raw`See \[redacted\] or \[redacted\],team@example.org.`);
    expect(result.formatted_body).toContain(
      '<p>See [redacted] or [redacted],team@example.org.</p>'
    );
  });

  it('redacts semicolons in copied aliases but preserves adjacent prose', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    const copyLink = getMatrixToRoom('#handoff;confidential-team:example.org');
    expect(copyLink).toContain('/%23handoff;confidential-team:example.org');
    const note = `See ${copyLink} or https://matrix.to/#/${SOURCE};next or ${encodeURIComponent(copyLink)},team@example.org.`;
    const result = formatNote(note, room);
    expect(result.body).toContain(
      String.raw`See \[redacted\] or \[redacted\];next or \[redacted\],team@example.org.`
    );
    expect(result.formatted_body).toContain(
      '<p>See [redacted] or [redacted];next or [redacted],team@example.org.</p>'
    );
  });

  it('keeps comma-separated routing servers but stops before comma-separated prose', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    const route = `${window.location.origin}${getHomeRoomPath(SOURCE)}?viaServers=foo.org,matrix.to`;
    const relayed = `${route},relay.example.org`;
    const encoded = encodeURIComponent(`${relayed}&threadId=$private,event`);
    const note = `See ${relayed},then email team@example.org. See ${route}. See ${encoded};next.`;
    const result = formatNote(note, room);
    expect(result.body).toContain(
      String.raw`See \[redacted\],then email team@example.org. See \[redacted\]. See \[redacted\];next.`
    );
    expect(result.formatted_body).toContain(
      '<p>See [redacted],then email team@example.org. See [redacted]. See [redacted];next.</p>'
    );
  });

  const publicLinks = 'https://example.com/page,'.repeat(3_000);
  it.each([
    ['public links', publicLinks, publicLinks],
    ['Matrix links', `https://matrix.to/#/${SOURCE},`.repeat(3_000), '[redacted],'.repeat(3_000)],
    ['bare Matrix hosts', 'matrix.to,'.repeat(8_000), '[redacted],'.repeat(8_000)],
    [
      'routing servers',
      `https://matrix.to/#/${SOURCE}?viaServers=a.b${',a.b'.repeat(30_000)}`,
      '[redacted]',
    ],
  ])('scans comma-separated %s without quadratic slowdown', (_, note, expected) => {
    const room = makeRoom(makeClient(), SOURCE);
    const start = performance.now();
    const result = formatNote(note, room);
    // Allow for slower CI runners while catching the old multi-second loop.
    expect(performance.now() - start).toBeLessThan(500);
    expect(result.formatted_body.endsWith(`<p>${expected}</p>`)).toBe(true);
  });

  it.each([
    [
      'raw and encoded standalone IDs',
      standaloneIds.flatMap((id) => [id, encodeURIComponent(id).replace('!', '%21')]).join(', '),
      standaloneIds.flatMap(() => ['[redacted]', '[redacted]']).join(', '),
    ],
    [
      'qualified aliases with ampersands, but not spoken hashtags',
      'See #research&design:example.org, %23research%26design%3Aexample.org, https://other.example.org/%23research&design:example.org or https://other.example.org/%23research%26design:example.org. Keep #research&design and #research&design:unknown.',
      'See [redacted], [redacted], [redacted] or [redacted]. Keep #research&design and #research&design:unknown.',
    ],
    [
      'ampersands in both a copied alias and its query',
      'See https://other.example.org/%23research&design:example.org?viaServers=example.org,relay.example.org&threadId=$private,then return.',
      'See [redacted],then return.',
    ],
    [
      'currency, spoken tags, and strings that are not bounded opaque IDs',
      `Pay $25, $100.50, $5:30 or $25:00. Keep #tag:word #1/#2:abc Wow!!!:lol, ${roomHash}x and ${eventHash}x.`,
      `Pay $25, $100.50, $5:30 or $25:00. Keep #tag:word #1/#2:abc Wow!!!:lol, ${roomHash}x and ${eventHash}x.`,
    ],
    [
      'times, Matrix IDs and emails with Latin localparts',
      'Meet @3:30pm or @10:00am. Keep $5:30pm and müller@example.org and user@example.org:443. Ask @robin:server in !room:server about $legacy:server.',
      'Meet @3:30pm or @10:00am. Keep $5:30pm and müller@example.org and user@example.org:443. Ask [redacted] in [redacted] about [redacted].',
    ],
    [
      'emphasized opaque IDs',
      `See _${roomHash}_ and _${eventHash}_.`,
      'See _[redacted]_ and _[redacted]_.',
    ],
    [
      'encoded IDs inside literal Markdown delimiters',
      `Read **%40lia%3Aexample.org**, _%40lia%3Aexample.org_, *%40lia%3Aexample.org*, ~~%40lia%3Aexample.org~~, %40user_name%3Aexample.org and _%21${'a'.repeat(42)}__.`,
      'Read **[redacted]**, _[redacted]_, *[redacted]*, ~~[redacted]~~, [redacted] and _[redacted]_.',
    ],
    [
      'Matrix IDs and links next to CJK prose and punctuation',
      '联系人是@alice:example.org。Go to https://matrix.to/#/!source:server。请确认。次はhttps://matrix.to/#/!source:server、こちらは「%40lia%3Aexample.org」。続いてmatrix.to。',
      '联系人是[redacted]。Go to [redacted]。请确认。次は[redacted]、こちらは「[redacted]」。続いて[redacted]。',
    ],
    [
      'raw user IDs with trailing CJK prose',
      '担当は@alice:example.orgです。',
      '担当は[redacted]です。',
    ],
    [
      'encoded user IDs with trailing CJK prose',
      '向%40alice%3Aexample.org确认。 %40alice%3Aexample.org谢谢',
      '向[redacted]确认。 [redacted]谢谢',
    ],
    ['opaque room IDs with trailing CJK prose', `ID是${roomHash}吧`, 'ID是[redacted]吧'],
    [
      'whole encoded permalinks, without decoding surrounding text',
      `See ${[
        'https://matrix.to/#/!source:example.org/$copied-event',
        'https://chat.example.org/#/room/!source:example.org',
        'matrix:roomid/source:example.org/e/copied-event',
      ]
        .map(encodeURIComponent)
        .join(' or ')}. Keep this%20text.`,
      'See [redacted] or [redacted] or [redacted]. Keep this%20text.',
    ],
    [
      'a link followed by a comma and an email address',
      'See https://matrix.to/#/!source:example.org,team@example.org.',
      'See [redacted],team@example.org.',
    ],
    [
      'an app route with comma-separated routing servers',
      `See ${window.location.origin}${getHomeRoomPath(SOURCE)}?viaServers=example.org,relay.example.org.`,
      'See [redacted].',
    ],
    [
      'routing servers followed by a comma and an email address',
      `See ${window.location.origin}${getHomeRoomPath(SOURCE)}?viaServers=example.org,relay.example.org,team@example.org.`,
      'See [redacted],team@example.org.',
    ],
    [
      'a whole encoded route URL followed by another address',
      `See ${encodeURIComponent(`https://chat.example.org${getHomeRoomPath(SOURCE)}?viaServers=example.org,relay.example.org`)},!other:example.org.`,
      'See [redacted],[redacted].',
    ],
    [
      'a link followed by a comma and another link',
      `See https://matrix.to/#/${SOURCE},https://matrix.to/#/!other:example.org.`,
      'See [redacted],[redacted].',
    ],
    [
      'an event permalink with routing parameters followed by a semicolon',
      'See https://matrix.to/#/!source:example.org/$copied-event?via=example.org&via=other.org;next.',
      'See [redacted];next.',
    ],
    [
      'a closing parenthesis and em dash followed by prose',
      'See (https://matrix.to/#/!source:example.org)\u2014not approved.',
      'See ([redacted])\u2014not approved.',
    ],
    [
      'paired IPv6 brackets followed by an unmatched square bracket',
      'Read [matrix:u/another:[::1]:8448]first.',
      'Read [[redacted]]first.',
    ],
    [
      'a bare Matrix link inside braces followed by an en dash',
      'Review {matrix.to/#/!source:example.org}\u2013then decide.',
      'Review {[redacted]}\u2013then decide.',
    ],
    [
      'an em dash without an enclosing bracket',
      'See https://matrix.to/#/!source:example.org\u2014only if needed.',
      'See [redacted]\u2014only if needed.',
    ],
    [
      'straight and curly quotes',
      `Say "https://matrix.to/#/!source:example.org", 'matrix:r/notes:example.org', or \u201cmatrix.to/#/!source:example.org\u201d.`,
      `Say "[redacted]", '[redacted]', or \u201c[redacted]\u201d.`,
    ],
    [
      'French guillemets',
      'Voir «https://matrix.to/#/!source:example.org» puis revenez.',
      'Voir «[redacted]» puis revenez.',
    ],
    [
      'French guillemets around a bare Matrix host and an encoded ID',
      'Voir «matrix.to» ou «%21source%3Aexample.org».',
      'Voir «[redacted]» ou «[redacted]».',
    ],
    [
      'bare Matrix hosts and encoded path delimiters',
      'See matrix.to,WWW.MATRIX.TO;matrix.to%2F%23%2F%21source%3Aexample.org matrix.to%23foo matrix.to%3Ffoo.',
      'See [redacted],[redacted];[redacted] [redacted] [redacted].',
    ],
    [
      'a run of trailing prose punctuation',
      'See https://matrix.to/#/!source:example.org.,;:!?',
      'See [redacted].,;:!?',
    ],
    [
      'an encoded ID next to an email address',
      '%40reader%3Aexample.org,work_call+notes@example.org;@reader%3Aexample.org;work_call+notes@example.org',
      '[redacted],work_call+notes@example.org;[redacted];work_call+notes@example.org',
    ],
    [
      'encoded IDs adjacent to unmatched brackets and punctuation',
      'Ask (%40another%3A%5B%3A%3A1%5D%3A8448)then %23notes(review)%3Aexample.org!?',
      'Ask ([redacted])then [redacted]!?',
    ],
    [
      'real server names and ordinary spoken punctuation',
      'Wow!!!:lol #1/#2:abc #tag:single @another:[::1]:8448 #notes(review):example.org:8448 @reader:localhost.',
      'Wow!!!:lol #1/#2:abc #tag:single [redacted] [redacted] [redacted].',
    ],
  ])('preserves exact prose around %s', (_, note, expected) => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    const result = formatNote(note, room);
    const html = new DOMParser().parseFromString(result.formatted_body, 'text/html');
    expect(Array.from(html.body.children, (child) => child.textContent)).toEqual([
      'Call excerpt',
      'Call duration: 2 min',
      expected,
    ]);
    const unescapedBody = result.body.replace(/\\([()[\]{}#$_*~&])/gu, '$1');
    expect(unescapedBody).toBe(`### Call excerpt\n\nCall duration: 2 min\n\n${expected}`);
  });

  it('redacts aliases on the homeservers of the source ID and its canonical and alternate aliases', () => {
    const room = makeRoom(makeClient(), '!source:server');
    seedState(room, 'm.room.canonical_alias', {
      alias: '#source:primary:8448',
      alt_aliases: ['#source:backup'],
    });
    const note =
      'Follow #finance:server and %23finance%3Aserver, *%23finance%3Aserver*, #dev:primary:8448 and #research&design:backup. Keep #tag:word and #1/#2:abc.';
    const result = formatNote(note, room);
    expect(result.body).toContain(
      String.raw`Follow \[redacted\] and \[redacted\], \*\[redacted\]\*, \[redacted\] and \[redacted\]. Keep \#tag:word and \#1/\#2:abc.`
    );
    expect(result.formatted_body).toContain(
      '<p>Follow [redacted] and [redacted], *[redacted]*, [redacted] and [redacted]. Keep #tag:word and #1/#2:abc.</p>'
    );
  });

  it('redacts a source room ID and a same-server alias next to CJK prose', () => {
    const room = makeRoom(makeClient(), '!source:server');
    const note = '在!source:server里问一下。 #finance:serverで話す。';
    const result = formatNote(note, room);
    expect(result.body).toContain(String.raw`在\[redacted\]里问一下。 \[redacted\]で話す。`);
    expect(result.formatted_body).toContain('<p>在[redacted]里问一下。 [redacted]で話す。</p>');
  });

  it('finds another copied link immediately after a closing bracket or dash', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private planning room');
    const copyLink = getMatrixToRoomEvent(SOURCE, '$copied-event', ['example.org']);
    const note = `See (${copyLink})${copyLink}\u2014${copyLink}.`;
    const result = formatNote(note, room);
    expect(result.formatted_body).toContain('<p>See ([redacted])[redacted]\u2014[redacted].</p>');
  });

  it('keeps the speaker and speech in a DM whose display name is generated from the member', () => {
    const room = makeRoom(makeClient(), SOURCE);
    addSpeaker(room, AGENT, 'Helper');
    room.recalculate();
    expect(room.name).toBe('Helper');
    const result = formatExcerpt(
      i18n.t,
      room,
      { ...transcript, turns: [{ sender: AGENT, text: 'Ask Helper to check the notes.' }] },
      draft
    );
    expect(result.body).toContain('**Helper:** Ask Helper to check the notes.');
    expect(result.formatted_body).toContain(
      '<strong>Helper:</strong> Ask Helper to check the notes.'
    );
  });

  it('redacts emphasized identifiers and exact room titles without redacting ordinary words or emails', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Design');
    seedState(room, 'm.room.canonical_alias', { alias: '#desk:example.org' });
    const result = formatExcerpt(
      i18n.t,
      room,
      {
        ...transcript,
        turns: [
          {
            sender: ME,
            text: 'A design review for _#desk:example.org_ in _Design_. Keep Redesign and Designer.',
          },
        ],
      },
      {
        ...draft,
        title: 'From _Design_ (_!source:example.org_)',
        note: 'Ask _@reader:example.org_ or email Design_team+notes@example.org.',
      }
    );
    for (const value of [result.body, result.formatted_body]) {
      expect(value).not.toMatch(/[@!#][\w-]+:|_Design_/);
      expect(value).toContain('A design review');
      expect(value).toContain('Design_team+notes@example.org');
      expect(value).toContain('Keep Redesign and Designer.');
    }
    expect(result.body).toContain(String.raw`in \_\[redacted\]\_.`);
    expect(result.formatted_body).toContain('in _[redacted]_.');
  });

  it.each([
    ['Project Juniper', 'project juniper', '[redacted]'],
    ['Project Juniper', 'project   juniper', '[redacted]'],
    ['Project  Juniper', 'project juniper', '[redacted]'],
    ['Design', 'design', 'design'],
  ])('matches room %j when it is spoken as %j', (name, spoken, expected) => {
    const room = makeRoom(makeClient(), SOURCE, name);
    const text = `We discussed the rollout in ${spoken} yesterday`;
    const result = formatExcerpt(
      i18n.t,
      room,
      { ...transcript, turns: [{ sender: ME, text }] },
      draft
    );
    const markdown = expected.replace('[redacted]', String.raw`\[redacted\]`);
    expect(result.body).toContain(`We discussed the rollout in ${markdown} yesterday`);
    expect(result.formatted_body).toContain(`We discussed the rollout in ${expected} yesterday`);
  });

  it('redacts an exact source room title next to a hyphen, leaving the compound and email intact', () => {
    const room = makeRoom(makeClient(), '!opaqueId', 'Project Juniper');
    const note =
      'Budget for Project Juniper-related travel. Keep project.juniper@example.org. See _!opaqueId_.';
    const result = formatNote(note, room);
    expect(result.body).toContain(
      String.raw`Budget for \[redacted\]-related travel. Keep project.juniper@example.org. See \_\[redacted\]\_.`
    );
    expect(result.formatted_body).toContain(
      '<p>Budget for [redacted]-related travel. Keep project.juniper@example.org. See _[redacted]_.</p>'
    );
  });

  it('redacts a Latin room title and an exact source ID next to CJK prose', () => {
    const room = makeRoom(makeClient(), '!opaqueId', 'Project Juniper');
    const note = '请在Project Juniper讨论。 在!opaqueId里问一下。';
    const result = formatNote(note, room);
    expect(result.body).toContain(String.raw`请在\[redacted\]讨论。 在\[redacted\]里问一下。`);
    expect(result.formatted_body).toContain('<p>请在[redacted]讨论。 在[redacted]里问一下。</p>');
  });

  it('redacts a CJK room title next to CJK prose', () => {
    const room = makeRoom(makeClient(), SOURCE, '项目计划');
    const note = '请在项目计划讨论。';
    const result = formatNote(note, room);
    expect(result.body).toContain(String.raw`请在\[redacted\]讨论。`);
    expect(result.formatted_body).toContain('<p>请在[redacted]讨论。</p>');
  });

  it('removes hidden name disguises and falls back to a localpart, never a full ID', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private room');
    addSpeaker(room, AGENT, '\u200b@someone:example.org');
    const speaker = excerptSpeakerResolver(i18n.t, room);
    expect(speaker(AGENT)).toBe('mindroom_helper');
    expect(speaker('@former:example.org')).toBe('former');
  });

  it('treats HTML, markup and link syntax in notes, titles, names and speech as literal text', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private room');
    addSpeaker(room, AGENT, '*Helper* <b>');
    const result = formatExcerpt(
      i18n.t,
      room,
      {
        durationSeconds: 7,
        turns: [{ sender: AGENT, text: '**bold**\n<img src=x onerror=alert(1)>\n- item\n$$x$$' }],
      },
      {
        title: '# <i>Title</i>',
        note: '[click](javascript:alert(1)) &lt;b&gt;',
        selectedIndices: new Set([0]),
      }
    );
    expect(result.formatted_body).not.toMatch(/<(?:img|script|i|b|a|ul)\b|data-mx-maths/);
    expect(result.formatted_body).toContain('<h3># &lt;i&gt;Title&lt;/i&gt;</h3>');
    expect(result.formatted_body).toContain('<strong>*Helper* &lt;b&gt;:</strong> **bold**');
    expect(result.formatted_body).toContain('[click](javascript:alert(1))');
    expect(result.formatted_body).toContain('&amp;lt;b&amp;gt;');
    expect(result.formatted_body).toContain('- item');
  });

  it('keeps full speech and indicates when the serialized event needs a sidecar', () => {
    const room = makeRoom(makeClient(), SOURCE, 'Private room');
    expect(needsLongTextSidecar(formatExcerpt(i18n.t, room, transcript, draft))).toBe(false);
    const text = `${'é'.repeat(MAX_EVENT_CONTENT_BYTES / 4)} final words`;
    const full = formatExcerpt(
      i18n.t,
      room,
      { ...transcript, turns: [{ sender: ME, text }] },
      draft
    );
    expect(full.body).toContain(text);
    expect(full.formatted_body).toContain(text);
    expect(needsLongTextSidecar(full)).toBe(true);
  });
});
