import {
  areDestinationParams,
  isDestinationPath,
  type DestinationParams,
} from '../../destinations/destinationUrl';
import type { DestinationRequest } from '../../destinations/destinationRegistry';
import { type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isTrustedMindroomAgent } from './agentTrustStore';
import type { IEncryptedFile } from '../types/common';
import { readEncryptedFile } from './encryptedFile';
import {
  isSettingsPageRequest,
  type SettingsPageRequest,
} from '../../preferences/settingsRegistry';

export const CHAT_UI_ACTION_KEY = 'io.mindroom.ui_action';
export const REPLY_ID_KEY = 'io.mindroom.reply_id';

export const readReplyId = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !/\s/.test(value)
    ? value
    : undefined;

// Any settings page id, or an earlier one such as `general` or `devices`, that the registry knows.
export type ChatUiSettingsSection = SettingsPageRequest;

type ChatUiTarget = {
  eventId: string;
  agentUserId: string;
  threadId?: string;
};

/** A page too large for the event, uploaded as (encrypted) Matrix media. */
export type ChatUiCanvasDocument = {
  mxcUrl: string;
  encryptedFile?: IEncryptedFile;
  size: number;
};

/**
 * How one revision of a page asks to be shown: exactly as written (`raw`), at a viewport this
 * many CSS pixels wide (`width`), which an inline frame scales down to fit, and with the libraries
 * Chat serves that it names (`libraries`; names this Chat does not know are kept, so the page can
 * report them).
 */
export type ChatUiCanvasPresentation = { raw?: true; width?: number; libraries?: string[] };

export type ChatUiCanvas = ChatUiCanvasPresentation &
  ({ title: string; html: string } | { title: string; document: ChatUiCanvasDocument });

export const MIN_CANVAS_WIDTH = 320;
export const MAX_CANVAS_WIDTH = 2560;

/** At most this many library names of at most this many characters; more makes no sense. */
const MAX_CANVAS_LIBRARIES = 16;
const MAX_CANVAS_LIBRARY_NAME_LENGTH = 64;

export const MAX_CANVAS_DOCUMENT_BYTES = 4 * 1024 * 1024;

export type ChatUiAction = ChatUiTarget &
  (
    | { action: 'show_computer' }
    | { action: 'open_destination'; destination: string; params?: DestinationParams }
    | { action: 'open_settings'; section: ChatUiSettingsSection }
    | { action: 'open_panel'; panel: 'members' }
    // The panel follows later edits of this request, so it keeps the event itself.
    | {
        action: 'show_canvas';
        canvas: ChatUiCanvas;
        revisionEventId: string;
        event: MatrixEvent;
        /**
         * Who asked for the canvas. Every joined member may open it, but only the requester's Chat
         * opens it on its own and shares its state; fixed by the request, so edits keep it.
         */
        requesterId: string;
        /** The agent may read what the requester does in the page; fixed by the request, so edits keep it. */
        shareState?: true;
        inline?: true;
        replyId?: string;
      }
  );

const MAX_CANVAS_TITLE_LENGTH = 200;
// The backend sizes canvases against the Matrix event limit; this only bounds hostile input.
const MAX_CANVAS_HTML_LENGTH = 128 * 1024;

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isMxc = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('mxc://');

const readCanvasDocument = (value: unknown): ChatUiCanvasDocument | undefined => {
  if (
    !record(value) ||
    value.mimetype !== 'text/html' ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    value.size <= 0 ||
    value.size > MAX_CANVAS_DOCUMENT_BYTES
  ) {
    return undefined;
  }
  if (value.file !== undefined) {
    const encryptedFile = readEncryptedFile(value.file);
    return encryptedFile && value.url === undefined
      ? { mxcUrl: encryptedFile.url, encryptedFile, size: value.size }
      : undefined;
  }
  return isMxc(value.url) ? { mxcUrl: value.url, size: value.size } : undefined;
};

const readLibraries = (value: unknown): { libraries?: string[] } => {
  if (!Array.isArray(value)) return {};
  const names = value
    .filter(
      (name): name is string =>
        typeof name === 'string' && name.length > 0 && name.length <= MAX_CANVAS_LIBRARY_NAME_LENGTH
    )
    .slice(0, MAX_CANVAS_LIBRARIES);
  return names.length > 0 ? { libraries: names } : {};
};

/** Presentation a client does not understand is left out, so the page still shows. */
const readPresentation = (value: Record<string, unknown>): ChatUiCanvasPresentation => ({
  ...(value.raw === true ? { raw: true as const } : {}),
  ...(typeof value.width === 'number' &&
  Number.isInteger(value.width) &&
  value.width >= MIN_CANVAS_WIDTH &&
  value.width <= MAX_CANVAS_WIDTH
    ? { width: value.width }
    : {}),
  ...readLibraries(value.libraries),
});

const readCanvas = (value: unknown): ChatUiCanvas | undefined => {
  if (!record(value) || typeof value.title !== 'string') return undefined;
  const title = value.title.trim();
  if (!title || title.length > MAX_CANVAS_TITLE_LENGTH) return undefined;
  if (typeof value.html === 'string') {
    return value.document === undefined && value.html.length <= MAX_CANVAS_HTML_LENGTH
      ? { title, html: value.html, ...readPresentation(value) }
      : undefined;
  }
  const document = readCanvasDocument(value.document);
  return document ? { title, document, ...readPresentation(value) } : undefined;
};

const readCanvasNoticeData = (content: Record<string, unknown>) => {
  const data = content[CHAT_UI_ACTION_KEY];
  return content.msgtype === 'm.notice' &&
    record(data) &&
    data.version === 1 &&
    data.action === 'show_canvas'
    ? data
    : undefined;
};

/**
 * The title of the canvas a notice shows. The notice's body is the fallback for other Matrix
 * clients ("Open it in MindRoom Chat"), so Chat names the canvas by its title instead.
 */
export const readCanvasNoticeTitle = (content: Record<string, unknown>): string | undefined =>
  readCanvas(readCanvasNoticeData(content)?.canvas)?.title;

const AUTHORITY_FIELDS = [
  'version',
  'action',
  'requester_id',
  'agent_user_id',
  'room_id',
  'thread_id',
  'share_state',
  'inline',
  'reply_id',
];

export type LatestCanvas = {
  canvas: ChatUiCanvas;
  /** The event whose content is shown: the applied edit, or the request itself. */
  revisionEventId: string;
};

/**
 * The canvas an edit shows, when it is a valid update of the request; otherwise undefined.
 * Canvas updates are edits by the original sender. The SDK applies only those, but callers also
 * pass edits read from the timeline, so this checks the sender too, and an edit may change only
 * the canvas itself; anything else keeps the original canvas.
 */
export const readCanvasEdit = (
  edit: MatrixEvent | null | undefined,
  sender: string,
  original: Record<string, unknown>
): LatestCanvas | undefined => {
  const editId = edit?.getId();
  if (!edit || !editId?.startsWith('$') || edit.getSender() !== sender || edit.isRedacted()) {
    return undefined;
  }
  const newContent = edit.getContent<Record<string, unknown>>()['m.new_content'];
  const updated = record(newContent) ? newContent[CHAT_UI_ACTION_KEY] : undefined;
  if (!record(updated) || AUTHORITY_FIELDS.some((field) => updated[field] !== original[field])) {
    return undefined;
  }
  const canvas = readCanvas(updated.canvas);
  return canvas ? { canvas, revisionEventId: editId } : undefined;
};

const readLatestCanvas = (
  eventId: string,
  sender: string,
  original: Record<string, unknown>,
  edit: MatrixEvent | null | undefined
): LatestCanvas | undefined => {
  const updated = readCanvasEdit(edit, sender, original);
  if (updated) return updated;
  const canvas = readCanvas(original.canvas);
  return canvas ? { canvas, revisionEventId: eventId } : undefined;
};

/** The canvas a message notice shows, without the viewer's open or auto-run permissions. */
export const readCanvasNoticeRevision = (
  event: MatrixEvent,
  edit: MatrixEvent | undefined
): LatestCanvas | undefined => {
  const eventId = event.getId();
  const sender = event.getSender();
  if (
    !eventId?.startsWith('$') ||
    !sender ||
    event.getType() !== 'm.room.message' ||
    event.getRelation()?.rel_type === 'm.replace' ||
    event.isRedacted() ||
    event.status
  )
    return undefined;
  const original = readCanvasNoticeData(event.getOriginalContent());
  if (!original) return undefined;
  const editedContent = edit?.getContent<Record<string, unknown>>()['m.new_content'];
  if (record(editedContent) && editedContent.msgtype !== 'm.notice') return undefined;
  return readLatestCanvas(eventId, sender, original, edit);
};

/**
 * One version of a canvas whose request `readChatUiAction` accepted: the request itself, or an
 * edit held to the same rules as the latest one.
 */
export const readCanvasVersion = (
  request: MatrixEvent,
  version: MatrixEvent
): LatestCanvas | undefined => {
  const eventId = request.getId();
  const sender = request.getSender();
  const original = request.getOriginalContent<Record<string, unknown>>()[CHAT_UI_ACTION_KEY];
  if (!eventId || !sender || !record(original)) return undefined;
  if (version.getId() === eventId) {
    const canvas = readCanvas(original.canvas);
    return canvas ? { canvas, revisionEventId: eventId } : undefined;
  }
  const relation = version.getWireContent()['m.relates_to'] as Record<string, unknown> | undefined;
  if (relation?.rel_type !== 'm.replace' || relation.event_id !== eventId) return undefined;
  return readCanvasEdit(version, sender, original);
};

/**
 * Read authority from the original Matrix event, never from rendered/edited message text. A canvas
 * opens for every joined member; any other action only for the member who asked for it.
 */
export const readChatUiAction = (
  event: MatrixEvent,
  viewerId: string,
  room: Pick<Room, 'roomId' | 'getMember' | 'myUserId' | 'currentState'>
): ChatUiAction | undefined => {
  const eventId = event.getId();
  const sender = event.getSender();
  if (
    !eventId?.startsWith('$') ||
    !sender ||
    event.getType() !== 'm.room.message' ||
    event.getRoomId() !== room.roomId ||
    event.isRedacted() ||
    event.status ||
    !isTrustedMindroomAgent(sender, viewerId, room) ||
    room.getMember(sender)?.membership !== 'join' ||
    room.getMember(viewerId)?.membership !== 'join'
  ) {
    return undefined;
  }

  const content = event.getOriginalContent<Record<string, unknown>>();
  const data = content[CHAT_UI_ACTION_KEY];
  if (
    content.msgtype !== 'm.notice' ||
    (record(content['m.relates_to']) && content['m.relates_to'].rel_type === 'm.replace') ||
    (!!event.replacingEventId() && (!record(data) || data.action !== 'show_canvas')) ||
    !record(data) ||
    data.version !== 1 ||
    typeof data.requester_id !== 'string' ||
    (data.requester_id !== viewerId && data.action !== 'show_canvas') ||
    data.agent_user_id !== sender ||
    data.room_id !== room.roomId
  ) {
    return undefined;
  }
  const relation = content['m.relates_to'];
  let threadId: string | undefined;
  if (data.thread_id === null) {
    if (record(relation) && relation.rel_type !== undefined) return undefined;
  } else if (
    typeof data.thread_id === 'string' &&
    data.thread_id.startsWith('$') &&
    record(relation) &&
    relation.rel_type === 'm.thread' &&
    relation.event_id === data.thread_id
  ) {
    threadId = data.thread_id;
  } else {
    return undefined;
  }

  const target: ChatUiTarget = {
    eventId,
    agentUserId: sender,
    threadId,
  };
  if (
    data.action === 'open_destination' &&
    isDestinationPath(data.destination) &&
    (data.params === undefined || areDestinationParams(data.params))
  ) {
    return {
      ...target,
      action: 'open_destination',
      destination: data.destination,
      params: data.params,
    };
  }
  if (data.action === 'show_computer') return { ...target, action: 'show_computer' };
  if (data.action === 'open_settings' && isSettingsPageRequest(data.section)) {
    return { ...target, action: 'open_settings', section: data.section };
  }
  if (data.action === 'open_panel' && data.panel === 'members') {
    return { ...target, action: 'open_panel', panel: 'members' };
  }
  if (data.action === 'show_canvas') {
    const latest = readLatestCanvas(eventId, sender, data, event.replacingEvent());
    if (!latest) return undefined;
    const shared = data.share_state === true ? { shareState: true as const } : {};
    const inline = data.inline === true;
    const requesterId = data.requester_id;
    const replyId = inline ? readReplyId(data.reply_id) : undefined;
    return {
      ...target,
      action: 'show_canvas',
      ...latest,
      event,
      requesterId,
      ...shared,
      ...(inline ? { inline: true as const } : {}),
      ...(replyId ? { replyId } : {}),
    };
  }
  return undefined;
};

/** Keep sender and conversation authority when translating legacy notices. */
export function chatUiActionToDestination(
  action: ChatUiAction,
  roomId?: string
): DestinationRequest {
  const authority = {
    initiator: 'agent' as const,
    senderAgentUserId: action.agentUserId,
    source: { roomId, threadId: action.threadId },
  };
  switch (action.action) {
    case 'show_canvas':
      return {
        ...authority,
        destination: 'room/panel/canvas',
        params: { eventId: action.eventId },
        canvasEvent: action.event,
      };
    case 'show_computer':
      return { ...authority, destination: 'room/panel/computer' };
    case 'open_panel':
      return { ...authority, destination: `room/panel/${action.panel}` };
    case 'open_settings':
      return {
        ...authority,
        destination: `settings/${action.section}`,
        settingsRequestId: action.eventId,
      };
    case 'open_destination':
      return {
        ...authority,
        destination: action.destination,
        params: action.params,
        settingsRequestId: action.eventId,
      };
  }
}
