import { EventType, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLocalizedThreadMessagePreviewText } from '../threads/threadMessagePreview';
import * as htmlParser from '../../rich-text/parseHtml';
import { readCitationReferences, readLinkEvidence } from './threadLinkEvidence';

const readReferences = (formatted_body: string) => {
  const content = {
    body: 'https://matrix.to/#/!room:example.org/$fallback',
    msgtype: 'm.text',
    format: 'org.matrix.custom.html',
    formatted_body,
  };
  const event = new MatrixEvent({
    type: EventType.RoomMessage,
    sender: '@author:example.org',
    event_id: '$source',
    room_id: '!room:example.org',
    content,
  });
  return readLinkEvidence(event, readCitationReferences(content))?.refs;
};

afterEach(() => vi.restoreAllMocks());

describe('CRLF reply fallback', () => {
  const quoted = '> <@author:example.org> https://matrix.to/#/!room:example.org/$quoted\r\n\r\n';

  it('does not treat the quoted link as a citation in a plain reply', () => {
    expect(readCitationReferences({ body: `${quoted}plain` })).toEqual([]);
  });

  it('still cites the reply’s own link', () => {
    const body = `${quoted}See https://matrix.to/#/!room:example.org/$own`;
    expect(readCitationReferences({ body })).toContainEqual({
      roomIdOrAlias: '!room:example.org',
      eventId: '$own',
    });
  });
});

describe('formatted message references', () => {
  it.each([
    '<a href="https&#58;//matrix.to/#/!room/$target">Jump</a>',
    '<a href="matrix&colon;roomid/room/e/target">Jump</a>',
    '<a href="matrix&#x3a;roomid/room/e/target">Jump</a>',
    '<p>mat<strong>rix</strong>:roomid/room/e/target</p>',
  ])('reads the rendered destination, not the plain fallback: %s', (html) => {
    expect(readReferences(html)).toEqual([{ roomIdOrAlias: '!room', eventId: '$target' }]);
  });

  it('skips parsing large formatted nonlink bodies even if the plain fallback has a link', () => {
    const parse = vi.spyOn(htmlParser, 'parseHtmlToDom');
    expect(
      readReferences('<p><strong>Ordinary text.</strong> This &amp; that.</p>'.repeat(1_000))
    ).toBeUndefined();
    expect(parse).not.toHaveBeenCalled();
  });
});

it.each(['think', 'debug', 'system', 'plan', 'analysis', 'research'])(
  'excludes collapsed <%s> text and destinations even without native details',
  (tag) => {
    const visible = 'https://matrix.to/#/!room/$visible';
    const hidden = 'https://matrix.to/#/!room/$hidden';
    const content = {
      msgtype: 'm.text',
      format: 'org.matrix.custom.html',
      body: `<${tag}>Internal work ${hidden}</${tag}>\nPublic prose`,
      formatted_body: `<${tag}><a href="${hidden}">Internal work</a></${tag}><p><a href="${visible}">Public prose</a></p>`,
    };
    expect(readCitationReferences(content)).toEqual([
      { roomIdOrAlias: '!room', eventId: '$visible' },
    ]);
    expect(getLocalizedThreadMessagePreviewText(content, undefined, 'linked-thread')).toBe(
      'Public prose'
    );
  }
);

it('keeps only the visible post-tool answer when agent blocks and native details are mixed', () => {
  const visible = 'https://matrix.to/#/!room/$visible';
  const hidden = 'https://matrix.to/#/!room/$hidden';
  const content = {
    msgtype: 'm.text',
    format: 'org.matrix.custom.html',
    'io.mindroom.ai_run': { version: 1, status: 'completed', tools: { count: 1 } },
    body: `<think>Private notes</think>\n<plan>Private plan ${hidden}</plan>\nPre-tool progress\n🔧 \`look\` [1]\nFinal answer ${visible}\nSummary Hidden detail\nOpen body`,
    formatted_body:
      `<think>Private notes</think><plan><a href="${hidden}">Private plan</a></plan>` +
      `<p>Pre-tool progress</p><p>🔧 <code>look</code> [1]</p><p><a href="${visible}">Final answer</a></p>` +
      `<details><summary>Summary</summary>Hidden detail</details><details open>Open body</details>`,
  };
  expect(getLocalizedThreadMessagePreviewText(content, undefined, 'linked-thread')).toBe(
    'Final answer Summary Open body'
  );
  expect(readCitationReferences(content)).toEqual([
    { roomIdOrAlias: '!room', eventId: '$visible' },
  ]);
  // If HTML loses the tool boundary, neither that text nor the raw fallback is safe.
  expect(
    getLocalizedThreadMessagePreviewText(
      {
        ...content,
        formatted_body: content.formatted_body.replace('<code>look</code>', 'look'),
      },
      undefined,
      'linked-thread'
    )
  ).toBeUndefined();
});
