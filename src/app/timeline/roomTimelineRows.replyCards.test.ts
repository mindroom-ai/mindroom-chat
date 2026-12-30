import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { isTimelineRowHidden, plannedHiddenTimelineRowIds } from './roomTimelineRows';

const NONE = new Set<string>();
const hidden = (id: string, replyCardIds?: Set<string>) =>
  isTimelineRowHidden(new MatrixEvent({ event_id: id, type: 'm.room.message' }), {
    messageData: {
      approvalTimeline: { hiddenEventIds: NONE },
      replyCards: replyCardIds && { hiddenEventIds: replyCardIds },
    },
    ignoredUsersSet: NONE,
    showHiddenEvents: false,
  });

describe('a canvas notice drawn as a card under its reply', () => {
  it('has no row of its own; every other notice keeps its row', () => {
    expect(hidden('$canvas', new Set(['$canvas']))).toBe(true);
    expect(hidden('$other', new Set(['$canvas']))).toBe(false);
    expect(hidden('$canvas')).toBe(false);
  });
});

it('reuses approval-only hidden IDs and applies the same paste exception to sizing and mounted rows', () => {
  const anchor = new MatrixEvent({ event_id: '$send', type: 'm.room.message' });
  const approvalIds = new Set(['$approval']);
  const plans = {
    approvalTimeline: { hiddenEventIds: approvalIds },
    pasteAttachments: { hiddenEventIds: new Set(['$send']) },
    attachmentSends: {
      hiddenEventIds: NONE,
      byAnchor: new Map([['$send', { anchor, caption: undefined, members: [anchor] }]]),
    },
  };
  expect(plannedHiddenTimelineRowIds(plans)).toBe(approvalIds);
  plans.pasteAttachments.hiddenEventIds.add('$paste');
  const ids = plannedHiddenTimelineRowIds(plans);
  expect(ids).toEqual(new Set(['$approval', '$paste']));
  expect(approvalIds).toEqual(new Set(['$approval']));
  for (const id of ['$send', '$approval', '$paste']) {
    expect(
      isTimelineRowHidden(new MatrixEvent({ event_id: id, type: 'm.room.message' }), {
        messageData: plans,
        ignoredUsersSet: NONE,
        showHiddenEvents: false,
      })
    ).toBe(ids.has(id));
  }
});
