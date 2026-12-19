import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { readChatUiAction, type ChatUiAction } from '../../matrix/protocol/chatUiProtocol';

type CanvasAction = Extract<ChatUiAction, { action: 'show_canvas' }>;

/** Only the member who asked for a trusted inline canvas sees its page instead of the notice. */
export const readInlineCanvasAction = (event: MatrixEvent, viewerId: string, room: Room) => {
  const action = readChatUiAction(event, viewerId, room);
  return action?.action === 'show_canvas' && action.inline && action.requesterId === viewerId
    ? action
    : undefined;
};

export const isFramedInlineCanvas = (canvas: Pick<CanvasAction['canvas'], 'raw' | 'width'>) =>
  canvas.raw === true || canvas.width !== undefined;
