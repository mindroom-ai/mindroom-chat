/**
 * Wire formats of Mac Computer Access pairing. The agent events and the controller key mirror
 * the MindRoom backend (`src/mindroom/desktop/protocol.py`, `command_journal.py`); the three relay
 * events and the account data travel only between this account's own Chat devices.
 */
import { normalizeHomeserverUrl } from '../lib/desktopAccountKey';
import { isRecord } from '../lib/isRecord';
import { sha256 } from '../lib/sha256';

export const DESKTOP_SETUP_REQUEST_EVENT = 'io.mindroom.desktop.setup_request.v1';
export const DESKTOP_SETUP_OFFER_EVENT = 'io.mindroom.desktop.setup_offer.v1';
export const DESKTOP_PAIRING_CONFIRM_EVENT = 'io.mindroom.desktop.pairing_confirm.v1';
export const DESKTOP_PAIRING_CONFIRMED_EVENT = 'io.mindroom.desktop.pairing_confirmed.v1';
export const DESKTOP_DISCONNECT_REQUEST_EVENT = 'io.mindroom.desktop.disconnect_request.v1';
export const DESKTOP_DISCONNECT_CONFIRMED_EVENT = 'io.mindroom.desktop.disconnect_confirmed.v1';
export const DESKTOP_COMPUTERS_REQUEST_EVENT = 'io.mindroom.desktop.computers_request.v1';
export const DESKTOP_COMPUTERS_RESULT_EVENT = 'io.mindroom.desktop.computers_result.v1';
export const DESKTOP_DISCONNECT_REQUEST_V2_EVENT = 'io.mindroom.desktop.disconnect_request.v2';
export const DESKTOP_DISCONNECT_CONFIRMED_V2_EVENT = 'io.mindroom.desktop.disconnect_confirmed.v2';
export const DESKTOP_DEVICE_UPDATE_REQUEST_EVENT = 'io.mindroom.desktop.device_update_request.v1';
export const DESKTOP_DEVICE_UPDATE_CONFIRMED_EVENT =
  'io.mindroom.desktop.device_update_confirmed.v1';
export const DESKTOP_MAC_DEVICES_ACCOUNT_DATA = 'io.mindroom.desktop.mac_devices';
export const DESKTOP_PAIR_INVITE_EVENT = 'io.mindroom.desktop.pair_invite.v1';
export const DESKTOP_PAIR_INVITE_RESULT_EVENT = 'io.mindroom.desktop.pair_invite_result.v1';
export const DESKTOP_PAIR_INVITE_CONFIRMED_EVENT = 'io.mindroom.desktop.pair_invite_confirmed.v1';

/** One Matrix device pinned by its signing key, as the helper stores its controllers. */
export type PinnedDevice = { user_id: string; device_id: string; ed25519: string };
type Failed = { ok: false; error: string };
type OptionalPairingMetadata = { label?: string; hostname?: string; platform?: string };

export type DesktopAgentRequest<V extends 1 | 2 = 1> = { v: V; nonce: string; agent_name: string };
export type DesktopSetupOffer = DesktopAgentRequest &
  (
    | { eligible: true; homeserver: string; user_id: string; code: string; error: null }
    | {
        eligible: false;
        homeserver: string | null;
        user_id: string | null;
        code: null;
        error: string;
      }
  ) & { cloudflare_access: boolean; multi_computer?: boolean };
export type DesktopPairingConfirm = {
  v: 1;
  nonce: string;
  token: string;
  verification: string;
  device_id: string;
  device_ed25519: string;
  multi_computer?: boolean;
} & OptionalPairingMetadata;
export type DesktopAgentStatus = DesktopAgentRequest & ({ ok: true; error: null } | Failed);
export type DesktopComputerTarget = { device_id: string; pairing_ref: string };
export type DesktopDisconnectRequestV2 = DesktopAgentRequest<2> & DesktopComputerTarget;
export type DesktopDeviceUpdateRequest = DesktopAgentRequest &
  DesktopComputerTarget & { label: string | null };
export type DesktopPairedComputer = DesktopComputerTarget & {
  device_user_id: string;
  paired_at_ms: number;
  updated_at_ms: number;
  label: string | null;
  hostname: string | null;
  platform: string | null;
};

/** Matrix device IDs are unique only within a user's account. */
export const matchesDesktopComputer = (
  computer: DesktopPairedComputer,
  userId: string | null | undefined,
  deviceId: string | null | undefined
): boolean => computer.device_user_id === userId && computer.device_id === deviceId;

type RosterFailure = Failed & { code?: string };
type RosterOutcome = { ok: true; error: null } | RosterFailure;
export type DesktopDisconnectConfirmedV2 = DesktopAgentRequest<2> & RosterOutcome;
export type DesktopDeviceUpdateConfirmed = DesktopAgentRequest & RosterOutcome;
export type DesktopComputersRequest = DesktopAgentRequest;
export type DesktopComputersResult = DesktopAgentRequest &
  (
    | { ok: true; error: null; multi_computer: true; computers: DesktopPairedComputer[] }
    | RosterFailure
  );
export type MacDeviceEntry = { device_id: string; label: string; updated_at: number };
export type MacDevicesAccountData = { v: 1; devices: MacDeviceEntry[] };
export type DesktopPairInvite = Omit<DesktopAgentRequest, 'v'> & {
  v: 1 | 2 | 3;
  agent_user_id: string;
  controller: PinnedDevice;
  homeserver: string;
  user_id: string;
  code: string;
  cloudflare_access: boolean;
  requester_label: string;
  sas_code: string;
};
type Claimed = { device_id: string; device_ed25519: string; verification: string };
export type DesktopPairInviteResult = { v: 1; nonce: string } & (
  ({ ok: true; error: null } & Claimed & OptionalPairingMetadata) | Failed
);
export type DesktopPairInviteConfirmed = { v: 1; nonce: string } & (
  { ok: true; error: null } | Failed
);

type Fields = Record<string, unknown>;

/** The object of a version 1 event, or null. */
const fields = (raw: unknown): Fields | null => (isRecord(raw) && raw.v === 1 ? raw : null);

/** The named fields as non-blank strings within their length limits, or null if one is not. */
const strings = <K extends string>(
  content: unknown,
  limits: Record<K, number>
): Record<K, string> | null => {
  if (!isRecord(content)) return null;
  const found = {} as Record<K, string>;
  for (const key of Object.keys(limits) as K[]) {
    const value = content[key];
    if (typeof value !== 'string' || !value.trim() || value.length > limits[key]) return null;
    found[key] = value;
  }
  return found;
};

const DESKTOP_COMPUTER_LABEL_LIMIT = 128;
const METADATA_KEYS = ['label', 'hostname', 'platform'] as const;
// The agent reserves this prefix for pairing references.
const isReservedComputerLabel = (label: string) => /^pair:/i.test(label);

/** Omit unknown metadata and bound values from the OS or the registered Mac picker. */
export const desktopPairingMetadata = (
  metadata: OptionalPairingMetadata
): OptionalPairingMetadata => {
  const result: OptionalPairingMetadata = {};
  for (const key of METADATA_KEYS) {
    const value = [...(metadata[key]?.trim() ?? '')]
      .slice(0, DESKTOP_COMPUTER_LABEL_LIMIT)
      .join('')
      .trimEnd();
    if (value && isPrintable(value) && (key !== 'label' || !isReservedComputerLabel(value)))
      result[key] = value;
  }
  return result;
};

// As on the backend, spaces are the only printable characters in Unicode category Z.
const isPrintable = (value: string): boolean => !/[\p{C}\p{Z}]/u.test(value.replaceAll(' ', ''));

const metadataText = (raw: unknown, limit = DESKTOP_COMPUTER_LABEL_LIMIT): string | undefined =>
  typeof raw === 'string' && [...raw].length <= limit && isPrintable(raw) && raw.trim()
    ? raw.trim()
    : undefined;

/** Prepare an editable label for the wire: blank clears it, undefined means invalid. */
export const normalizeDesktopComputerLabel = (label: string | null): string | null | undefined => {
  const value = label?.trim();
  if (!value) return null;
  return isReservedComputerLabel(value) ? undefined : metadataText(value);
};

const parseOptionalMetadata = (
  content: Fields,
  invalid: 'reject' | 'omit'
): OptionalPairingMetadata | null => {
  const result: OptionalPairingMetadata = {};
  for (const key of METADATA_KEYS) {
    if (!Object.hasOwn(content, key)) continue;
    const value = metadataText(content[key]);
    if (value !== undefined) result[key] = value;
    else if (invalid === 'reject') return null;
  }
  return result;
};

/** A plain https URL, or http on this computer: nothing may disguise the host the helper signs in to. */
const isSetupHomeserver = (url: string): boolean => {
  const authority = /^https?:\/\/([^/?#]*)/i.exec(url)?.[1];
  if (authority === undefined || authority.includes('@') || !/^[\x21-\x7e]+$/.test(url))
    return false;
  try {
    const { protocol, hostname } = new URL(url);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    return hostname !== '' && (protocol === 'https:' || (protocol === 'http:' && local));
  } catch {
    return false;
  }
};

/** The optional `cloudflare_access` flag: false when absent, null when not a boolean. */
const cloudflareOf = ({ cloudflare_access: flag = false }: Fields): boolean | null =>
  typeof flag === 'boolean' ? flag : null;

/** `{ ok, error }` where a success carries no error and a failure carries one; null if broken. */
const outcome = ({ ok, error }: Fields): { ok: true; error: null } | Failed | null => {
  if (typeof ok !== 'boolean') return null;
  if (error === undefined || error === null) return ok ? { ok, error: null } : null;
  return !ok && strings({ error }, { error: 1024 }) ? { ok, error: error as string } : null;
};

/** Nonces are 16 to 128 characters without whitespace, as the backend takes. */
const readNonce = (raw: unknown): string | null => {
  const nonce = strings(raw, { nonce: 128 })?.nonce;
  return nonce && nonce.length >= 16 && !/\s/.test(nonce) ? nonce : null;
};

const nonceOf = (raw: unknown): string | null => readNonce(fields(raw));

const parseVersionedRequest = <V extends 1 | 2>(
  raw: unknown,
  v: V
): DesktopAgentRequest<V> | null => {
  if (!isRecord(raw) || raw.v !== v) return null;
  const nonce = readNonce(raw);
  const named = strings(raw, { agent_name: 128 });
  return nonce && named ? { v, nonce, ...named } : null;
};

const parseAgentRequest = (raw: unknown) => parseVersionedRequest(raw, 1);

const parseAgentStatus = (raw: unknown): DesktopAgentStatus | null => {
  const request = parseAgentRequest(raw);
  const result = request && outcome(raw as Fields);
  return request && result ? { ...request, ...result } : null;
};

export const parseDesktopSetupRequest = parseAgentRequest;
export const parseDesktopDisconnectRequest = parseAgentRequest;
export const parseDesktopPairingConfirmed = parseAgentStatus;
export const parseDesktopDisconnectConfirmed = parseAgentStatus;
export const parseDesktopComputersRequest = parseAgentRequest;

const TARGET_FIELDS = { device_id: 256, pairing_ref: 256 };

const parseTargetedRequest = <V extends 1 | 2>(raw: unknown, v: V) => {
  const request = parseVersionedRequest(raw, v);
  const target = strings(raw, TARGET_FIELDS);
  return request && target ? { ...request, ...target } : null;
};

export const parseDesktopDisconnectRequestV2 = (raw: unknown): DesktopDisconnectRequestV2 | null =>
  parseTargetedRequest(raw, 2);

export const parseDesktopDeviceUpdateRequest = (
  raw: unknown
): DesktopDeviceUpdateRequest | null => {
  const request = parseTargetedRequest(raw, 1);
  if (!request) return null;
  const { label } = raw as Fields;
  const parsed = label === null ? null : metadataText(label);
  return parsed !== undefined ? { ...request, label: parsed } : null;
};

const parseRosterReply = <V extends 1 | 2>(
  raw: unknown,
  v: V
): (DesktopAgentRequest<V> & RosterOutcome) | null => {
  const request = parseVersionedRequest(raw, v);
  if (!request) return null;
  const content = raw as Fields;
  const status = outcome(content);
  if (!status) return null;
  // PR 5064 shares the pairing status serializer, which omits null errors on the wire.
  if (status.ok || !Object.hasOwn(content, 'code')) return { ...request, ...status };
  const code = strings(content, { code: 128 });
  return code ? { ...request, ...status, ...code } : null;
};

export const parseDesktopDisconnectConfirmedV2 = (
  raw: unknown
): DesktopDisconnectConfirmedV2 | null => parseRosterReply(raw, 2);

export const parseDesktopDeviceUpdateConfirmed = (
  raw: unknown
): DesktopDeviceUpdateConfirmed | null => parseRosterReply(raw, 1);

const parsePairedComputer = (raw: unknown): DesktopPairedComputer | null => {
  const target = strings(raw, { ...TARGET_FIELDS, device_user_id: 512 });
  if (!target) return null;
  const { paired_at_ms, updated_at_ms, ...content } = raw as Fields;
  if (
    typeof paired_at_ms !== 'number' ||
    !Number.isFinite(paired_at_ms) ||
    paired_at_ms < 0 ||
    typeof updated_at_ms !== 'number' ||
    !Number.isFinite(updated_at_ms) ||
    updated_at_ms < paired_at_ms
  )
    return null;
  // New helpers can submit metadata directly to the backend with its own (larger) limit.
  const [label, hostname, platform] = METADATA_KEYS.map((key) =>
    content[key] === null ? null : metadataText(content[key], 255)
  );
  return label !== undefined && hostname !== undefined && platform !== undefined
    ? { ...target, paired_at_ms, updated_at_ms, label, hostname, platform }
    : null;
};

export const parseDesktopComputersResult = (raw: unknown): DesktopComputersResult | null => {
  const reply = parseRosterReply(raw, 1);
  if (!reply?.ok) return reply;
  const { multi_computer, computers } = raw as Fields;
  if (multi_computer !== true || !Array.isArray(computers)) return null;
  const rows: DesktopPairedComputer[] = [];
  for (const computer of computers as unknown[]) {
    const row = parsePairedComputer(computer);
    if (!row) return null;
    rows.push(row);
  }
  return { ...reply, multi_computer, computers: rows };
};

export const parseDesktopSetupOffer = (raw: unknown): DesktopSetupOffer | null => {
  const request = parseAgentRequest(raw);
  if (!request) return null;
  const content = raw as Fields;
  const cloudflare = cloudflareOf(content);
  const multi = Object.hasOwn(content, 'multi_computer') ? content.multi_computer : false;
  if (cloudflare === null || typeof multi !== 'boolean') return null;
  const base = { ...request, cloudflare_access: cloudflare, multi_computer: multi };
  if (content.eligible === true) {
    // An eligible offer names where the helper signs in, as whom, and its one-time code.
    const target = strings(content, { homeserver: 2048, user_id: 512, code: 256 });
    if (!target || !isSetupHomeserver(target.homeserver) || content.error != null) return null;
    return { ...base, eligible: true, ...target, error: null };
  }
  const failure = strings(content, { error: 1024 });
  if (content.eligible !== false || !failure || content.code != null) return null;
  const optional = (key: 'homeserver' | 'user_id', max: number): string | null | undefined =>
    content[key] == null ? null : strings(content, { [key]: max })?.[key];
  const homeserver = optional('homeserver', 2048);
  const userId = optional('user_id', 512);
  if (homeserver === undefined || userId === undefined) return null;
  if (homeserver !== null && !isSetupHomeserver(homeserver)) return null;
  return { ...base, ...failure, eligible: false, homeserver, user_id: userId, code: null };
};

const CLAIMED = { device_id: 256, device_ed25519: 256, verification: 64 };

export const parseDesktopPairingConfirm = (raw: unknown): DesktopPairingConfirm | null => {
  const nonce = nonceOf(raw);
  const found = strings(raw, { token: 256, ...CLAIMED });
  if (!nonce || !found) return null;
  const content = raw as Fields;
  const metadata = parseOptionalMetadata(content, 'reject');
  if (!metadata) return null;
  if (!Object.hasOwn(content, 'multi_computer')) return { v: 1, nonce, ...found, ...metadata };
  const { multi_computer } = content;
  return typeof multi_computer === 'boolean'
    ? { v: 1, nonce, ...found, ...metadata, multi_computer }
    : null;
};

export const parseMacDevicesAccountData = (raw: unknown): MacDevicesAccountData | null => {
  const listed = fields(raw)?.devices;
  if (!Array.isArray(listed) || listed.length > 64) return null;
  const devices: MacDeviceEntry[] = [];
  for (const entry of listed as unknown[]) {
    const found = strings(entry, { device_id: 256, label: 256 });
    const at = (entry as Fields | null)?.updated_at;
    if (!found || typeof at !== 'number' || !Number.isFinite(at)) return null;
    devices.push({ ...found, updated_at: at });
  }
  return { v: 1, devices };
};

export const parseDesktopPairInvite = (raw: unknown): DesktopPairInvite | null => {
  if (!isRecord(raw) || (raw.v !== 1 && raw.v !== 2 && raw.v !== 3)) return null;
  const nonce = readNonce(raw);
  const cloudflare = cloudflareOf(raw);
  const controller = strings(raw.controller, { user_id: 512, device_id: 256, ed25519: 256 });
  const found = strings(raw, {
    agent_name: 128,
    agent_user_id: 512,
    homeserver: 2048,
    user_id: 512,
    code: 256,
    requester_label: 256,
    sas_code: 6,
  });
  if (!nonce || !controller || !found || cloudflare === null) return null;
  if (!isSetupHomeserver(found.homeserver) || !/^\d{6}$/.test(found.sas_code)) return null;
  return { v: raw.v, nonce, ...found, controller, cloudflare_access: cloudflare };
};

export const parseDesktopPairInviteConfirmed = (
  raw: unknown
): DesktopPairInviteConfirmed | null => {
  const nonce = nonceOf(raw);
  const result = nonce && outcome(raw as Fields);
  return nonce && result ? { v: 1, nonce, ...result } : null;
};

export const parseDesktopPairInviteResult = (raw: unknown): DesktopPairInviteResult | null => {
  const confirmed = parseDesktopPairInviteConfirmed(raw);
  if (!confirmed || !confirmed.ok) return confirmed;
  const claimed = strings(raw, CLAIMED);
  if (!claimed) return null;
  // Display metadata must not hold up the relay of a valid helper claim.
  return { ...confirmed, ...claimed, ...parseOptionalMetadata(raw as Fields, 'omit') };
};

/** A fresh 32-character nonce that ties a reply to its request. */
export const createPairingNonce = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');

/**
 * The six digits both screens show for one browser-to-Mac invite. They bind the invite's nonce and
 * pairing code to the browser device that sent it, so the Mac refuses an invite another device replays.
 */
export const derivePairInviteSas = async (
  nonce: string,
  code: string,
  browserDeviceId: string
): Promise<string> => {
  const digest = await sha256(new TextEncoder().encode(`${nonce}\0${code}\0${browserDeviceId}`));
  const number = new DataView(digest.buffer, digest.byteOffset).getUint32(0) % 1_000_000;
  return String(number).padStart(6, '0');
};

/** Python's `json.dumps` of one string: ASCII only, as the helper writes its controller keys. */
const pythonJsonString = (value: string): string =>
  JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );

/** The helper's key of a controller: `controller_journal_key` of `command_journal.py`, verbatim. */
export const controllerKeyOf = ({ user_id, device_id, ed25519 }: PinnedDevice): string =>
  `[${[user_id, device_id, ed25519].map(pythonJsonString).join(', ')}]`;

/** Whether two homeserver URLs name the same server, whatever their trailing slashes. */
export const sameHomeserver = (a: string, b: string): boolean => {
  try {
    return normalizeHomeserverUrl(a) === normalizeHomeserverUrl(b);
  } catch {
    return false;
  }
};
