import { createContainer, globalStyle, type GlobalStyleRule } from '@vanilla-extract/css';

/**
 * The container of a room's or a thread's area (`RoomView.css.ts` `RoomArea`). It answers its
 * own height: a phone's keyboard shrinks the area, while media queries read the layout viewport,
 * which keeps its height under Safari's keyboard.
 */
export const roomArea = createContainer();

/** Shorter than the header, the composer and a couple of rows together. */
export const shortRoomArea = `${roomArea} (max-height: 240px)`;

/** Narrow or short room area where Jump to Latest uses its compact circular arrow. */
export const compactJumpArea = `${roomArea} ((width < 37.5rem) or (height <= 240px))`;

// The stage's height excludes the top safe area but includes both bars. Budget for normal chrome
// plus several lines of conversation; test the stage so hiding bars cannot undo the decision.
export const phoneStageSelector = '[data-phone-stage]';
const phoneStage = createContainer();
globalStyle(phoneStageSelector, { containerType: 'size', containerName: phoneStage });
// Ignore the marker as soon as the pane becomes inactive, even before the viewport owner runs.
export const phoneThreadReply = '[data-conversation-pane="active"][data-phone-thread-reply]';
export const crampedPhoneReply = (rule: GlobalStyleRule) => ({
  '@container': {
    [`${phoneStage} (height < 27rem)`]: {
      '@media': { '(pointer: coarse)': rule },
    },
  },
});
