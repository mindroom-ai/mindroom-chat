import { expect, it } from 'vitest';
import { distinctThreadLinkJumps, type ThreadLinkJump } from './threadLinkJumps';

it.each([true, false])(
  'keeps both directions in one reference jump (outgoing first: %s)',
  (first) => {
    const make = (outgoing: boolean): ThreadLinkJump => ({
      other: { roomId: '!room:example.org', threadId: '$other' },
      item: { kind: 'reference', here: outgoing ? '$reply' : '$root', there: '$other', outgoing },
    });
    expect(distinctThreadLinkJumps([make(first), make(!first), make(first)])).toMatchObject([
      { item: { there: '$other' }, directions: [true, false], ordinal: undefined },
    ]);
  }
);
