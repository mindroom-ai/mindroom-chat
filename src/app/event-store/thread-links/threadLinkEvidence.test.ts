import { EventType, MatrixEvent } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
