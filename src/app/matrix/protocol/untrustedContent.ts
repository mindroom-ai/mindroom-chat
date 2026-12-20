import { MatrixEvent, type IContent } from 'matrix-js-sdk';
import { isMindroomAgentUserId, isMindroomAgentUserIdForViewer } from './agentIdentity';
import { isRecord } from '../../lib/isRecord';
import { eventTrustContext, getAgentTrustVersion, isTrustedMindroomAgent } from './agentTrustStore';
import { EVENT_NONCE_KEY, withoutEventNonce } from './eventNonce';
import { hasToolPositions, withToolMarkersRestored } from './toolPositions';

/**
 * Message content keys only MindRoom's agents send: the run details (model chip, Reply details),
 * the streaming status (the streaming dots, the thinking placeholder, finished-reply
 * notifications), the tool trace, the reasoning, the history compactions, the live reply state,
 * a voice call's transcript, which shows other members' names and avatars beside its turns, and a
 * call's row and transcript message. Any member can write them into a message, so they count only
 * from an agent account.
 */
export const AGENT_ONLY_CONTENT_KEYS: readonly string[] = [
  'io.mindroom.ai_run',
  'io.mindroom.stream_status',
  'io.mindroom.stream_status_ts',
  'io.mindroom.tool_trace',
  'io.mindroom.reasoning',
  'io.mindroom.compactions',
  'io.mindroom.live_reasoning',
  'io.mindroom.live_reasoning_segments',
  'io.mindroom.live_compactions',
  'io.mindroom.live_activity',
  'io.mindroom.live_checkpoint',
  'io.mindroom.warmup_suffix',
  'io.mindroom.call_transcript',
  'io.mindroom.call',
  'io.mindroom.call_notes',
];

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === 'string';

// Test fixtures with synthetic events and no Matrix client can still supply a prefix-only viewer.
const fixtureViewers = new Set<string>();
const senderTrust = new Map<string, { version: number; trusted: boolean }>();
let checkingTrust = false;

export const trustAgentsOfViewer = (userId: string): void => {
  fixtureViewers.add(userId);
  senderTrust.clear();
};

export const isTrustedAgentSender = (sender: unknown, roomId?: string): boolean => {
  if (typeof sender !== 'string' || checkingTrust) return false;
  const version = getAgentTrustVersion(roomId);
  const key = `${roomId ?? ''}\0${sender}`;
  const cached = senderTrust.get(key);
  if (cached?.version === version) return cached.trusted;
  checkingTrust = true;
  try {
    const context = eventTrustContext(roomId);
    const trusted = context
      ? isTrustedMindroomAgent(sender, ...context)
      : [...fixtureViewers].some((viewer) => isMindroomAgentUserIdForViewer(sender, viewer));
    if (senderTrust.size >= 2048) senderTrust.clear();
    senderTrust.set(key, { version, trusted });
    return trusted;
  } finally {
    checkingTrust = false;
  }
};

/**
 * `m.relates_to` as the specification shapes it, or undefined. A relation whose type, target or
 * key is not a string is dropped whole, so nothing treats the event as related; a reply target
 * that is not an object with a string event ID is dropped alone.
 */
export const sanitizeRelation = (relation: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(relation)) return undefined;
  if (
    !isOptionalString(relation.rel_type) ||
    !isOptionalString(relation.event_id) ||
    !isOptionalString(relation.key)
  ) {
    return undefined;
  }
  const replyTo = relation['m.in_reply_to'];
  if (replyTo === undefined || (isRecord(replyTo) && typeof replyTo.event_id === 'string')) {
    return relation;
  }
  const rest = { ...relation };
  delete rest['m.in_reply_to'];
  return rest;
};

const hasAgentKeys = (content: Record<string, unknown>): boolean => {
  for (const key of AGENT_ONLY_CONTENT_KEYS) if (key in content) return true;
  return false;
};

const withoutAgentKeys = (content: Record<string, unknown>): Record<string, unknown> => {
  if (!hasAgentKeys(content)) return content;
  const rest = { ...content };
  AGENT_ONLY_CONTENT_KEYS.forEach((key) => delete rest[key]);
  return rest;
};

type Layer = (content: Record<string, unknown>) => Record<string, unknown>;

/** `content` in the shapes the app reads, `read` applied to it and to its `m.new_content`. */
const sanitizeLayers = (content: unknown, read: Layer): IContent => {
  if (!isRecord(content)) return {};
  let result = content;
  const edit = (key: string, value: unknown) => {
    if (result === content) result = { ...content };
    if (value === undefined) delete result[key];
    else result[key] = value;
  };
  if ('m.relates_to' in content) {
    const relation = sanitizeRelation(content['m.relates_to']);
    if (relation !== content['m.relates_to']) edit('m.relates_to', relation);
  }
  if ('m.new_content' in content) {
    const newContent = content['m.new_content'];
    if (!isRecord(newContent)) edit('m.new_content', undefined);
    else {
      const readContent = read(newContent);
      if (readContent !== newContent) edit('m.new_content', readContent);
    }
  }
  return read(result);
};

/**
 * Content in the shapes the app reads: an object, a well-formed `m.relates_to` or none, an object
 * `m.new_content` or none, without the agent-only keys unless `fromAgent`, and an agent's tool
 * markers back in its text (`withToolMarkersRestored`). Returns `content` itself when nothing
 * changes.
 *
 * MindRoom takes the markers out of the text of every account `namedAsAgent` (a `mindroom_`
 * localpart on any homeserver), so the text of one whose keys do not count gets them back before
 * its keys go: a guest on another homeserver reads the text that was written.
 */
const sanitizeReadableContent = (
  content: unknown,
  fromAgent: boolean,
  namedAsAgent: boolean
): IContent => {
  if (!namedAsAgent)
    return sanitizeLayers(content, fromAgent ? (layer) => layer : withoutAgentKeys);
  const restored = withToolMarkersRestored(sanitizeLayers(content, (layer) => layer));
  return fromAgent ? restored : sanitizeLayers(restored, withoutAgentKeys);
};

export const sanitizeContent = (
  content: unknown,
  fromAgent: boolean,
  namedAsAgent = fromAgent
): IContent =>
  sanitizeReadableContent(
    isRecord(content) ? withoutEventNonce(content) : content,
    fromAgent,
    namedAsAgent
  );

export const sanitizeContentForSender = (
  content: unknown,
  sender: unknown,
  trusted: boolean
): IContent => sanitizeContent(content, trusted, isMindroomAgentUserId(sender));

/** Whether the content needs no change, checked without copying: the common case. */
const isClean = (content: unknown, event: MatrixEvent, stripNonce: boolean): boolean => {
  if (!isRecord(content) || (stripNonce && Object.hasOwn(content, EVENT_NONCE_KEY))) return false;
  const relation = content['m.relates_to'];
  if (relation !== undefined && sanitizeRelation(relation) !== relation) return false;
  const newContent = content['m.new_content'];
  if (
    newContent !== undefined &&
    (!isRecord(newContent) || (stripNonce && Object.hasOwn(newContent, EVENT_NONCE_KEY)))
  )
    return false;
  if (!hasAgentKeys(content) && !(isRecord(newContent) && hasAgentKeys(newContent))) return true;
  const positions =
    hasToolPositions(content) || (isRecord(newContent) && hasToolPositions(newContent));
  return (
    (!positions || !isMindroomAgentUserId(event.getSender())) &&
    isTrustedAgentSender(event.getSender(), getEventTrustRoomId(event))
  );
};

type Sanitized = { source: unknown; version: number; result: IContent };

/** One sanitized copy per event and source, so readers keep getting the same object. */
const memo = (
  cache: WeakMap<MatrixEvent, Sanitized>,
  event: MatrixEvent,
  source: unknown,
  sanitize: () => IContent
): IContent => {
  const version = getAgentTrustVersion();
  const cached = cache.get(event);
  if (cached && cached.source === source && cached.version === version) {
    return cached.result;
  }
  const result = sanitize();
  cache.set(event, { source, version, result });
  return result;
};

const wireCache = new WeakMap<MatrixEvent, Sanitized>();
const originalCache = new WeakMap<MatrixEvent, Sanitized>();
const replacementRoomIds = new WeakMap<MatrixEvent, string>();
/** Bundled edits may omit room_id; trust checks use the room of their target. */
export const getEventTrustRoomId = (event: MatrixEvent): string | undefined =>
  event.getRoomId?.() ?? replacementRoomIds.get(event);
const inheritRoom = (target: MatrixEvent, edit: MatrixEvent) => {
  const roomId = getEventTrustRoomId(target);
  if (!roomId || edit.getRoomId() || replacementRoomIds.get(edit) === roomId) return;
  replacementRoomIds.set(edit, roomId);
  originalCache.delete(edit);
};
let installed = false;
let sdkReplacingEvent: ((this: MatrixEvent) => MatrixEvent | null) | undefined;
let sdkOriginalContent: typeof MatrixEvent.prototype.getOriginalContent | undefined;

/** Reads original room document JSON for Developer Tools, or undefined without clear content. */
export const readRoomDocumentContent = (
  event: MatrixEvent
): Record<string, unknown> | undefined => {
  if (event.isEncrypted()) {
    if (event.isRedacted() || event.isDecryptionFailure()) return undefined;
    const clear: unknown = event.getClearContent();
    return isRecord(clear) ? clear : undefined;
  }
  // The SDK hides locally redacted content but keeps fields that survive server redaction.
  const content: unknown = (sdkOriginalContent ?? event.getOriginalContent).call(event);
  return isRecord(content) ? content : {};
};

/** The SDK needs unsanitized wire content; agent metadata readers must apply the guard here. */
export const canReadAgentWireMetadata = (sender: string | undefined, roomId?: string): boolean =>
  !installed || isTrustedAgentSender(sender, roomId);

/**
 * Whether an edit can replace its message: its content is not readable yet (still encrypted), or
 * it has an object `m.new_content`. An edit without one is ignored, as the specification says.
 */
export const isUsableEdit = (edit: MatrixEvent): boolean => {
  if (
    sdkOriginalContent &&
    edit.getContent === MatrixEvent.prototype.getContent &&
    edit.getOriginalContent === MatrixEvent.prototype.getOriginalContent &&
    edit.replacingEvent === MatrixEvent.prototype.replacingEvent &&
    !sdkReplacingEvent?.call(edit)
  ) {
    if (!edit.isRedacted()) {
      const content: unknown = sdkOriginalContent.call(edit);
      if (isRecord(content) && isRecord(content['m.new_content'])) return true;
    }
    return edit.isEncrypted() && edit.getClearContent() === null;
  }
  return (
    isRecord(edit.getContent()['m.new_content']) ||
    (edit.isEncrypted() && edit.getClearContent() === null)
  );
};

/**
 * The edit the SDK applied to `event`, usable or not. Once the guard is installed,
 * `replacingEvent()` answers only a usable one; an edit that could not be decrypted is still
 * worth knowing about, to say that a newer version exists.
 */
export const getAppliedEdit = (event: MatrixEvent): MatrixEvent | null =>
  sdkReplacingEvent && event.replacingEvent === MatrixEvent.prototype.replacingEvent
    ? sdkReplacingEvent.call(event)
    : event.replacingEvent();

/**
 * Checks the shape of every event's content where the app reads it out of the SDK's events: the
 * content an event shows (`getContent`, `getOriginalContent`) and the content it was sent with
 * (`getWireContent`, which the SDK reads relations and thread IDs from). Events from the network
 * are untrusted, so a member can send any JSON; with this, the app sees only the shapes above,
 * and an edit whose `m.new_content` is unusable leaves the message as it was. Installed once,
 * before any client starts.
 */
export const installEventContentGuard = (): void => {
  if (installed) return;
  installed = true;
  const proto = MatrixEvent.prototype;
  const sdkGetSender = proto.getSender;
  const sdkGetWireContent = proto.getWireContent;
  const sdkGetOriginalContent = proto.getOriginalContent;
  const sdkGetContent = proto.getContent;
  const sdkReplacing = proto.replacingEvent;
  const sdkMakeReplaced = proto.makeReplaced;
  sdkReplacingEvent = sdkReplacing;
  sdkOriginalContent = sdkGetOriginalContent;

  proto.getSender = function getSender(this: MatrixEvent): string | undefined {
    const sender = sdkGetSender.call(this);
    return typeof sender === 'string' ? sender : undefined;
  };

  proto.getWireContent = function getWireContent(this: MatrixEvent): IContent {
    const content: unknown = sdkGetWireContent.call(this);
    if (isRecord(content)) {
      const relation = content['m.relates_to'];
      if (relation === undefined || sanitizeRelation(relation) === relation) return content;
    }
    // The SDK reads relations here, so the shapes are mended and the text stays as it was sent.
    return memo(wireCache, this, content, () => sanitizeLayers(content, (layer) => layer));
  };

  proto.getOriginalContent = function getOriginalContent<T = IContent>(this: MatrixEvent): T {
    const content: unknown = sdkGetOriginalContent.call(this);
    // Account data has no timeline event ID, even if its type matches a message.
    const stripNonce =
      !this.isState() &&
      typeof this.getId() === 'string' &&
      (this.isEncrypted() || this.getType() === 'm.room.message');
    if (isClean(content, this, stripNonce)) return content as T;
    const sender = this.getSender();
    return memo(originalCache, this, content, () =>
      sanitizeReadableContent(
        stripNonce && isRecord(content) ? withoutEventNonce(content) : content,
        isTrustedAgentSender(sender, getEventTrustRoomId(this)),
        isMindroomAgentUserId(sender)
      )
    ) as T;
  };

  // An edit without usable content is no edit: the message shows as it was, without "(edited)".
  proto.replacingEvent = function replacingEvent(this: MatrixEvent): MatrixEvent | null {
    const replacement = sdkReplacing.call(this);
    return replacement && isUsableEdit(replacement) ? replacement : null;
  };

  // `replacingEvent` hides an edit that could not be decrypted, so code that applies the newest
  // edit it sees (the event cache, history loads) puts back a fresh copy of that same edit from the
  // message's bundle, and nothing decrypts the copy: the message would never learn that its edit
  // failed, and its note would go. A copy of the applied edit replaces it once the copy is decrypted.
  proto.makeReplaced = function makeReplaced(this: MatrixEvent, newEvent?: MatrixEvent): void {
    const applied = sdkReplacing.call(this);
    const undecryptedCopy =
      !!applied &&
      !!newEvent &&
      newEvent !== applied &&
      newEvent.getId?.() === applied.getId() &&
      !!newEvent.shouldAttemptDecryption?.() &&
      !applied.shouldAttemptDecryption();
    if (!undecryptedCopy) {
      if (newEvent) inheritRoom(this, newEvent);
      sdkMakeReplaced.call(this, newEvent);
    }
  };

  proto.getContent = function getContent<T extends IContent = IContent>(this: MatrixEvent): T {
    const replacement = sdkReplacing.call(this);
    if (replacement) inheritRoom(this, replacement);
    if (replacement && !this.isRedacted() && !isUsableEdit(replacement)) {
      return this.getOriginalContent<T>();
    }
    return sdkGetContent.call(this) as T;
  };
};
