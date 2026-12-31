#!/usr/bin/env node
// Measure how faithfully an anonymized bundle (anonymize.mjs) reproduces its source, and what leaked.
//
// Deliberately shares no code with anonymize.mjs, so a mistake there cannot hide itself here.
// Prints JSON paths and numbers only. `--kept <file>` writes the surviving source words for a private audit.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  faviconUrl,
  lookupPreviewKey,
  messageLinks,
  messageTime,
  messageTimes,
} from './capture.mjs';

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const WORD = /\p{L}[\p{L}\p{M}]*|\p{N}+/gu;
const isToken = (value) => [...value].length >= 3 || /^\p{N}+$/u.test(value);
const set = (v) => new Set(v.trim().split(/\s+/));
// Only public schema names may appear in diagnostics. Everything else gets a wildcard path.
const schema = set(`
  manifest snapshot previews live sidecar initialSync rooms join invite leave knock threadRelations threads
  messagesTail members account_data presence ephemeral timeline state events content unsigned redacted_because
  event_id room_id sender type state_key origin_server_ts next_batch prev_batch tauMs response capturedAt
  version capturedAtMs homeserver userId viewerDomain primaryRoomId primaryRoomName focusedRoomIds durationMs
  stats liveEntries blobs blobsSkipped blobsTooLarge blobIndex contentType bytes body formatted_body html
  msgtype format membership join_rule history_visibility guest_access rel_type status state kind stage phase
  mode outcome decision action operation role encoding v model id provider config display_name summary_model
  mimetype alg kty key_ops iv key k hashes ext sha256 url avatar_url thumbnail_url thumbnail_file file info
  og:title og:description og:site_name og:image og:video og:url og:type og:image:width og:image:height
  og:image:type og:video:type matrix:image:size twitter:card sender displayname user_ids meta source task_id
  revision owner name title result_preview workflow schedule_type execute_at scheduled_at created_at updated_at
  created_by cron_schedule cron_timezone minute hour day month weekday new_thread source_event_id thread_id
  snapshot delta sid seq reply run root parent pending_mid_turn tools md reasoning activity tool tool_name
  tool_call_id job_id subagent_id background_job_id result args_preview chars width height size w h duration
  approval_id args arguments full_arguments requested_at expires_at resolved_at granted_at approved_at revoked_at scheduled_for
  m.relates_to m.new_content m.relations m.thread m.replace m.reference m.annotation m.in_reply_to
  m.mentions m.direct m.receipt m.read m.read.private io.mindroom.long_text io.mindroom.stream_status
  io.mindroom.inline_media io.mindroom.ai_run io.mindroom.tool_trace io.mindroom.paste_attachment
`);
// Argument names read by src/app/messages/agent-run/LiveStepRow.tsx and subagentJobHints.ts.
const ARGUMENT =
  /(?:^|, )(command|args|path|file_path|file_name|query|pattern|url|question|prompt|task|title|model|agent_name|minimal|background_after)=/g;
const argumentNames = (preview) => [...preview.matchAll(ARGUMENT)].map(([, name]) => name).join();
const enumField = set(`
  type msgtype format membership join_rule history_visibility guest_access rel_type status state kind stage
  phase mode outcome decision action operation role encoding schedule_type mimetype alg kty v key_ops
  og:type og:image:type og:video:type twitter:card io.mindroom.stream_status
`);
const publicEnums = set(`
  join invite leave ban knock public private restricted knock_restricted joined invited shared world_readable
  can_join forbidden pending running waiting streaming completed failed cancelled canceled paused active inactive
  denied approved resolved expired queued steering stopped success succeeded saved error complete finished
  started tool workflow foreach session subagent delta snapshot text image video audio file delegate once cron
  compact threads thread classic room auto automatic created updated deleted create update delete skip skipped
  low medium high attachment caption utf8 json matrix_event_content_json encrypt decrypt oct A256CTR v2
  summary summary_large_image article website image/png image/jpeg image/gif image/webp audio/ogg video/mp4
  m.room.message m.room.encrypted m.room.redaction m.room.member m.room.name m.room.create m.room.power_levels
  m.room.history_visibility m.room.join_rules m.room.topic m.room.avatar m.space m.space.child m.space.parent
  m.text m.image m.notice m.emote m.file m.video m.audio m.sticker m.mentions m.reaction m.receipt m.typing
  m.in_reply_to m.thread m.replace m.reference m.annotation org.matrix.custom.html
  com.mindroom.scheduled.slot com.mindroom.scheduled.task io.mindroom.live io.mindroom.subagents
  tool_call_started tool_call_completed tool_call_ended
`);
const htmlNames =
  set(`a b i u s em strong sup sub span font p div blockquote h1 h2 h3 h4 h5 h6 br hr
  section ol ul li table caption tbody tfoot thead tr th td dl dt dd pre code img summary details
  mx-reply think debug plan system research analysis`);
const htmlAttrs =
  set(`href src alt title style class start value name id height width align open dir
  data-mx-color data-mx-bg-color data-mx-spoiler data-mx-maths data-mx-emoticon data-md data-label
  data-mindroom-paste-marker data-mindroom-paste-id data-mindroom-paste-chars data-mindroom-paste-file`);
// Audit release names as complete IDs: a known family followed by deployment components is private.
const modelFamilies =
  /^(\w+[/:])?(?:gpt|chatgpt|claude|gemini|deepseek|mistral|qwen|grok|llama|codex|mixtral|codestral|devstral|magistral|kimi|minimax|sonnet|opus|haiku|r1|v3|o1|o3|o4|phi|command)(?![a-z])/i;
const publicProviders = set(
  'openai anthropic google xai meta deepseek mistral qwen alibaba ollama openrouter azure bedrock vertex groq together cohere'
);
function publicModelId(value) {
  const [family, qualified, rest] = value.toLowerCase().split(/[/:]/);
  if (rest !== undefined || (qualified && !publicProviders.has(family))) return false;
  if (!qualified && publicProviders.has(family)) return true;
  const name = qualified ?? family;
  return [
    /^(?:o[134](?:-mini|-pro)?|gpt-(?:3\.5-turbo|4(?:-turbo|o(?:-mini)?|\.1(?:-mini|-nano)?)?|5(?:\.[1-5])?(?:-mini|-nano|-pro)?))$/,
    /^claude-(?:3(?:-[57])?-(?:opus|sonnet|haiku)|(?:opus|sonnet|haiku)-4(?:-\d)?)$/,
    /^gemini-(?:1\.5|2\.[05]|3(?:\.1)?)-(?:pro|flash(?:-lite)?)(?:-preview)?$/,
    /^(?:deepseek-(?:r1|v3|chat|reasoner)|grok-(?:[234](?:-mini|-fast)?|4\.1-fast))$/,
    /^qwen-?(?:2(?:\.5)?|3(?:\.[123])?)-(?:0\.5|1\.5|3|4|7|8|14|30|32|72|235)b(?:-instruct|-a3b|-a22b)?$/,
    /^llama-?(?:2|3(?:\.[123])?)-(?:1|3|7|8|11|13|70|90|405)b(?:-instruct|-chat)?$/,
  ].some((pattern) => pattern.test(name));
}
const publicHosts =
  /\b(?:github\.com|gist\.github\.com|raw\.githubusercontent\.com|matrix\.to|youtube(?:-nocookie)?\.com|youtu\.be|x\.com|twitter\.com|localhost|127\.0\.0\.1|example\.(?:com|org|net)|wikipedia\.org)\b|(?<=[a-z\d])\.zz\b(?![.-])/gi;
const publicModelField =
  /\.model(?:\.(?:id|config|provider|display_name))?$|\.(?:summary_model|fallback_from)$/;
const publicNumeric =
  /(?:^|\.)(?:og:(?:image|video):(?:width|height)|matrix:image:size|capturedAt|execute_at|scheduled_at|created_at|updated_at|requested_at|expires_at|resolved_at|granted_at|approved_at|revoked_at|scheduled_for|minute|hour|day|month|weekday)$/;
const keyName = (where) => where.slice(where.lastIndexOf('.') + 1).replace(/\[\]$/, '');
const isEnum = (where) =>
  enumField.has(keyName(where)) ||
  where.endsWith('.io.mindroom.stream_status') ||
  where.endsWith('.meta.source');
function readProtocolJson(value, where) {
  if (
    !/\.(?:workflow|result_preview|result|state_key)$/.test(where) ||
    !/^\s*(?:\[|\{)/.test(value)
  )
    return;
  try {
    const parsed = JSON.parse(value);
    if (
      /\.(?:workflow|state_key)$/.test(where) ||
      (isRecord(parsed) && typeof (parsed.job_id ?? parsed.subagent_id) === 'string')
    )
      return parsed;
  } catch {
    // Malformed JSON still goes through the text audit.
  }
}
const IDENTIFIER = /^(?:[@!$#][^\s:]+(?::[^\s]+)?|mxc:\/\/\S+)$/;
// Advance widths of ASCII 32-126 in units of 2048 per em, from inter-latin-wght-normal.woff2 at weight 400.
const INTER = JSON.parse(
  fs.readFileSync(new URL('./interAdvanceWidths.json', import.meta.url), 'utf8')
);
const EM = 2048;
const FONT_PX = 16;
/** Text column widths of a phone and of a desktop thread, for the simulated wrapping. */
const COLUMNS_PX = [340, 720];

const charPx = (ch) => ((INTER[ch] ?? EM) * FONT_PX) / EM;
const textPx = (text) => [...text].reduce((sum, ch) => sum + charPx(ch), 0);

/** Lines a paragraph takes when wrapped greedily at spaces, breaking words wider than the column. */
export function wrappedLines(text, columnPx) {
  let lines = 0;
  for (const paragraph of text.split('\n')) {
    lines += 1;
    let used = 0;
    for (const token of paragraph.split(/(?<= )/)) {
      const visible = textPx(token.trimEnd());
      if (used > 0 && used + visible > columnPx) {
        lines += 1;
        used = 0;
      }
      if (visible > columnPx) lines += Math.ceil(visible / columnPx) - 1;
      used += visible > columnPx ? visible % columnPx : textPx(token);
    }
  }
  return lines;
}

const htmlTags = (html) => html.match(/<[^>]*>/g) ?? [];
const tagShape = (tag) => tag.replace(/\s([\w-]+)=("[^"]*"|'[^']*')/g, ' $1');
function auditText(text, where) {
  if (publicNumeric.test(where) && /^[\d:/TZW.,+*-]+$/i.test(text)) return '';
  if (isEnum(where) && publicEnums.has(text)) return '';
  if (where.endsWith('.sid') && /^\d{13}-[a-f\d]{8}$/.test(text)) text = text.slice(14);
  if (publicModelField.test(where)) {
    if (publicModelId(text)) return '';
    const date = /-(?:20\d{2}-?)?\d{2}-?\d{2}$/.exec(text);
    if (date && publicModelId(text.slice(0, date.index))) return date[0];
    text = text.replace(modelFamilies, '$1 ');
  }
  text = text.replace(/🔧[^\S\n]*(?:`[^`]*`|<code>[^<]*<\/code>)\s*\[(\d+)\]/gu, (marker) =>
    marker.replace(/\[\d+\]$/, '')
  );
  text = text.replace(/<\/?([\w:-]+)([^<>]*)>/g, (_, tag, tail) => {
    const attrs = tail.replace(
      /(\s)([\w:-]+)(?:=("[^"]*"|'[^']*'))?/g,
      (raw, space, name, val = '') =>
        htmlAttrs.has(name)
          ? name === 'start' || name === 'data-mindroom-paste-chars'
            ? ' '
            : `${space}${val}`
          : raw
    );
    return `${htmlNames.has(tag) ? ' ' : tag}${attrs}`;
  });
  return text
    .replace(/(?:%[a-f\d]{2})+/gi, (val) => {
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    })
    .replace(/&#(x[\da-f]+|\d+);/gi, (raw, n) => {
      const cp = /^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
    })
    .replace(/\\(?:u([a-f\d]{4})|x([a-f\d]{2}))/gi, (_, u, x) =>
      String.fromCharCode(Number.parseInt(u ?? x, 16))
    )
    .replace(publicHosts, ' ')
    .replace(/^\d+_(?=https?:\/\/)/, '')
    .replace(
      /\b(?:https?|mxc|ftp):\/\/|\b(?:mailto:|www\.)|(?<=\.)\b(?:jpg|jpeg|png|gif|webp|svg|mp4|mp3|txt|md|json|csv|pdf)\b/gi,
      ' '
    )
    .replace(
      /(?<=@)mindroom_router(?=:)|(?<=@)mindroom_|\[\[mindroom-paste:|mindroom-paste-(?=[a-f\d]{6}\.txt)/gi,
      ' '
    )
    .replace(/^(\s*(?:>\s*)*)\d{1,9}(?=[.)][ \t])/gm, '$1');
}
const htmlText = (html) =>
  html.replace(/<br\s*\/?>|<\/(?:p|li|h\d|tr|pre|div)>/g, '\n').replace(/<[^>]*>/g, '');

function loadBundle(dir) {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const has = (name) => fs.existsSync(path.join(dir, name));
  const live = has('live.jsonl') ? fs.readFileSync(path.join(dir, 'live.jsonl'), 'utf8') : '';
  return {
    dir,
    manifest: read('manifest.json'),
    snapshot: read('snapshot.json'),
    previews: has('previews.json') ? read('previews.json') : {},
    live: live
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

function readBlob(bundle, mxc) {
  const key = mxc?.slice(6).split(/[?#]/)[0].split('/').slice(0, 2).join('/');
  const entry = bundle.manifest.blobIndex?.[key];
  if (!entry || !/^[\da-f]{64}$/.test(entry.file)) return null;
  const file = path.join(bundle.dir, 'blobs', entry.file);
  if (
    !fs.existsSync(file) ||
    !fs.lstatSync(file).isFile() ||
    fs.lstatSync(path.dirname(file)).isSymbolicLink()
  )
    return null;
  return { ...entry, data: fs.readFileSync(file) };
}

/** Decrypt an attachment and check the hash the event declares for it. */
function openAttachment(blob, file) {
  if (!file?.key) return blob.data;
  const hash = crypto.createHash('sha256').update(blob.data).digest();
  if (!hash.equals(Buffer.from(file.hashes.sha256, 'base64')))
    throw new Error('attachment hash mismatch');
  const decipher = crypto.createDecipheriv(
    'aes-256-ctr',
    Buffer.from(file.key.k, 'base64url'),
    Buffer.from(file.iv, 'base64')
  );
  return Buffer.concat([decipher.update(blob.data), decipher.final()]);
}

function probeMedia(blob) {
  if (!/^(?:(?:image|video|audio)\/|application\/ogg$)/.test(blob.contentType)) return null;
  try {
    const out = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'pipe',
        '-format_whitelist',
        'mov,matroska,ogg,mp3,wav,png_pipe,jpeg_pipe,gif,webp_pipe,ico',
        '-show_entries',
        'stream=codec_type,codec_name,width,height:format=duration',
        '-of',
        'json',
        '-i',
        'pipe:0',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'], input: blob.data, timeout: 10_000 }
    );
    const { streams = [], format = {} } = JSON.parse(out);
    return {
      streams: streams.map((s) =>
        [s.codec_type, s.codec_name, s.width ?? 0, s.height ?? 0].join(':')
      ),
      seconds: Math.round(Number(format.duration ?? 0) * 10) / 10,
    };
  } catch {
    return { unreadable: true };
  }
}

function reactionGroups(...trees) {
  const events = new Map();
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (
      value.type === 'm.reaction' &&
      typeof value.event_id === 'string' &&
      (value.unsigned?.redacted_because || !events.has(value.event_id))
    )
      events.set(value.event_id, value);
    for (const child of Object.values(value)) visit(child);
  }
  visit(trees);
  const targets = new Map();
  for (const event of events.values()) {
    const rel = event.content?.['m.relates_to'];
    if (
      event.unsigned?.redacted_because ||
      rel?.rel_type !== 'm.annotation' ||
      typeof rel.event_id !== 'string' ||
      typeof rel.key !== 'string'
    )
      continue;
    if (!targets.has(rel.event_id)) targets.set(rel.event_id, new Map());
    const groups = targets.get(rel.event_id);
    groups.set(rel.key, (groups.get(rel.key) ?? 0) + 1);
  }
  return new Map(
    [...targets].map(([id, groups]) => [id, [...groups.values()].sort((a, b) => a - b).join(',')])
  );
}

/** Compare two bundles field by field. Returns numbers and JSON paths only, plus the private `kept` audit list. */
export function compareBundles(sourceDir, cloneDir) {
  const source = loadBundle(sourceDir);
  const clone = loadBundle(cloneDir);
  const bundles = [source, clone];
  const times = bundles.map((bundle) => messageTimes([bundle.snapshot, bundle.live]));
  const differences = new Map();
  const totals = { values: 0, strings: 0, numbers: 0, keys: 0, renamedKeys: 0, sidecars: 0 };
  const text = {
    strings: 0,
    lines: 0,
    widthErrorPx: 0,
    maxLineErrorPx: 0,
    rewrapped: {},
    wrappedLines: {},
  };
  const html = { strings: 0, tags: 0, changedStrings: 0 };
  const fields = { source: new Map(), clone: new Map() };
  const aliases = { forward: new Map(), backward: new Map(), conflicts: 0 };
  const words = { source: 0, keptSamePlace: 0, runs3: 0, longestRun: 0 };
  const kept = new Map();
  const vocabulary = new Set();
  const cloneWords = [];
  const attachments = new Map();
  for (const px of COLUMNS_PX) {
    text.rewrapped[px] = 0;
    text.wrappedLines[px] = [0, 0];
  }

  const differ = (kind, where) => {
    const key = `${kind} ${where}`;
    differences.set(key, (differences.get(key) ?? 0) + 1);
  };
  // Pair the canonical entries first; recognize appended copies only through matched links.
  const clonePreviewKeys = Object.keys(clone.previews);
  const primaryPreview = new Map(
    Object.keys(source.previews).map((key, i) => [key, clonePreviewKeys[i]])
  );
  const extraPreviews = new Set(clonePreviewKeys.slice(primaryPreview.size));
  const bareHosts = new Map();
  const previewHost = /^(?:\d+_)?https?:\/\/(www\.[^/:]+)/;
  const samePreview = (a, b) => isDeepStrictEqual(clone.previews[a], clone.previews[b]);
  function checkPreview(left, right, where) {
    if (!left) return;
    if (!right) return differ('preview missing', where);
    const expected = primaryPreview.get(left);
    if (right === expected) return;
    const host = previewHost.exec(expected)?.[1];
    const bare = previewHost.exec(right)?.[1];
    if (
      host?.endsWith('.zz') &&
      bare?.endsWith('.example.com') &&
      extraPreviews.has(right) &&
      (bareHosts.get(bare) ?? host) === host &&
      right.replace(bare, host) === expected &&
      samePreview(expected, right)
    )
      bareHosts.set(bare, host);
    else differ('preview wrong', where);
  }
  const isBarePreview = (key) => {
    const host = previewHost.exec(key)?.[1];
    return (
      extraPreviews.has(key) &&
      bareHosts.has(host) &&
      samePreview(key.replace(host, bareHosts.get(host)), key)
    );
  };
  const countField = (side, where) => fields[side].set(where, (fields[side].get(where) ?? 0) + 1);

  function audit(value, side, where) {
    if (typeof value === 'number' && /\.(?:args|arguments|full_arguments)(?=\.|\[|$)/.test(where)) {
      for (const [digits] of String(value).matchAll(/\d{4,}/g))
        audit(digits, side, `${where}.*number`);
    } else if (typeof value === 'string') {
      const parsed = readProtocolJson(value, where);
      if (parsed !== undefined) return audit(parsed, side, where);
      for (const [word] of auditText(value, where).matchAll(WORD)) {
        const folded = word.toLowerCase();
        if (!isToken(word)) continue;
        if (side === 'source') vocabulary.add(folded);
        else cloneWords.push({ word, folded, where });
      }
    } else if (Array.isArray(value)) {
      for (const item of value) audit(item, side, `${where}[]`);
    } else if (isRecord(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (!schema.has(key) || /(?:blobIndex|previews)$/.test(where))
          audit(key, side, `${where}.*key`);
        audit(
          child,
          side,
          `${where}.${schema.has(key) && !/(?:blobIndex|previews)$/.test(where) ? key : '*'}`
        );
      }
    }
  }

  const compareWords = (a, b, where) => {
    const tokens = (v) => (auditText(v, where).match(WORD) ?? []).filter(isToken);
    const left = tokens(a);
    const right = tokens(b);
    let run = 0;
    left.forEach((word, i) => {
      words.source += 1;
      if (word.toLowerCase() !== right[i]?.toLowerCase()) {
        run = 0;
        return;
      }
      words.keptSamePlace += 1;
      run += 1;
      words.longestRun = Math.max(words.longestRun, run);
      if (run === 3) words.runs3 += 1;
    });
  };

  const compareLayout = (a, b) => {
    text.strings += 1;
    const left = a.split('\n');
    const right = b.split('\n');
    left.forEach((line, i) => {
      const error = Math.abs(textPx(line) - textPx(right[i] ?? ''));
      text.lines += 1;
      text.widthErrorPx += error;
      text.maxLineErrorPx = Math.max(text.maxLineErrorPx, error);
      for (const px of COLUMNS_PX) {
        const counts = [wrappedLines(line, px), wrappedLines(right[i] ?? '', px)];
        text.wrappedLines[px][0] += counts[0];
        text.wrappedLines[px][1] += counts[1];
        if (counts[0] !== counts[1]) text.rewrapped[px] += 1;
      }
    });
  };

  const compareStrings = (a, b, where) => {
    totals.strings += 1;
    if (a.length !== b.length) differ('string length', where);
    if (a.split('\n').length !== b.split('\n').length) differ('line count', where);
    if (a !== b && isEnum(where)) differ('protocol enum', where);
    if (where.endsWith('.args_preview') && argumentNames(a) !== argumentNames(b))
      differ('argument name', where);
    if (IDENTIFIER.test(a)) {
      const known = aliases.forward.get(a) ?? b;
      const origin = aliases.backward.get(b) ?? a;
      if (known !== b || origin !== a) {
        aliases.conflicts += 1;
        differ('identifier alias', where);
      }
      aliases.forward.set(a, b);
      aliases.backward.set(b, a);
      if (a.startsWith('mxc://') && !attachments.has(a)) attachments.set(a, { b, where });
      return;
    }
    const isHtml = /(?:^|\.)formatted_body$/.test(where);
    compareWords(a, b, where);
    if (isHtml) {
      const left = htmlTags(a).map(tagShape);
      const right = htmlTags(b).map(tagShape);
      html.strings += 1;
      html.tags += left.length;
      if (left.join('') !== right.join('')) {
        html.changedStrings += 1;
        differ('html tags', where);
      }
      compareLayout(htmlText(a), htmlText(b));
    } else if (/(?:^|\.)body$/.test(where)) compareLayout(a, b);
  };

  const compareSidecar = (a, b, where, stamps) => {
    const [left, right] = [a, b].map((content, i) => {
      const bundle = i === 0 ? source : clone;
      try {
        const blob = readBlob(bundle, content.file?.url ?? content.url);
        return blob && JSON.parse(openAttachment(blob, content.file).toString('utf8'));
      } catch {
        return undefined; // A damaged file counts as missing.
      }
    });
    if (!left && !right) return;
    if (!left || !right) differ('sidecar missing', where);
    else {
      totals.sidecars += 1;
      compare(left, right, 'sidecar', stamps);
      audit(left, 'source', 'sidecar');
      audit(right, 'clone', 'sidecar');
    }
  };

  function compare(a, b, where, stamps = [undefined, undefined]) {
    totals.values += 1;
    countField('source', where);
    if (b !== undefined) countField('clone', where);
    if (typeOf(a) !== typeOf(b)) {
      differ('type', where);
      return;
    }
    if (Array.isArray(a)) {
      if (a.length !== b.length) differ('array length', where);
      a.forEach((item, i) => i < b.length && compare(item, b[i], `${where}[]`, stamps));
    } else if (isRecord(a)) {
      const bundled = where.endsWith('.m.replace');
      stamps = [a, b].map((obj, i) => messageTime(obj, times[i], stamps[i], bundled));
      // Protocol fields pair by name, while dynamic map entries pair by insertion order.
      const dynamic = where === 'previews' || where === 'manifest.blobIndex';
      const left = Object.keys(a);
      const right = Object.keys(b).filter((key) => where !== 'previews' || !isBarePreview(key));
      const named = (key) => !dynamic && schema.has(key);
      const mapKeys = right.filter((key) => !named(key));
      totals.keys += left.length;
      if (left.length !== right.length) differ('key count', where);
      for (const key of left) {
        const alias = named(key) ? (Object.hasOwn(b, key) ? key : undefined) : mapKeys.shift();
        const field = `${where}.${named(key) ? key : '*'}`;
        if (alias === undefined) {
          differ('missing field', field);
          continue;
        }
        if (key !== alias) totals.renamedKeys += 1;
        if (where !== 'previews' && (dynamic || !named(key))) {
          const prefix = where === 'manifest.blobIndex' ? 'mxc://' : '';
          compareStrings(prefix + key, prefix + alias, `${where}.*key`);
        }
        compare(a[key], b[alias], field, stamps);
      }
      if (mapKeys.length || right.some((key) => named(key) && !Object.hasOwn(a, key)))
        differ('extra field', where);
      for (const [files, mimeTypes, field] of [
        [[a, b], [a.mimetype, b.mimetype], `${where}.url`],
        [[a.file, b.file], [a.info?.mimetype, b.info?.mimetype], `${where}.file.url`],
        [
          [a.thumbnail_file, b.thumbnail_file],
          [a.thumbnail_info?.mimetype, b.thumbnail_info?.mimetype],
          `${where}.thumbnail_file.url`,
        ],
      ]) {
        if (!files[0]?.key?.k || typeof files[0].url !== 'string') continue;
        const ref = attachments.get(files[0].url);
        if (!ref) continue;
        ref.files = files;
        ref.where = field;
        ref.mimeTypes = mimeTypes.map((mime, i) => mime ?? ref.mimeTypes?.[i]);
      }
      if (isRecord(a['io.mindroom.long_text']) && (a.file?.url || a.url))
        compareSidecar(a, b, where, stamps);
    } else if (typeof a === 'string') {
      compareStrings(a, b, where);
      if (/\.(?:body|formatted_body)$/.test(where)) {
        const html = where.endsWith('.formatted_body');
        const right = messageLinks(b, html);
        for (const [i, link] of messageLinks(a, html).entries()) {
          for (const [url, alias, ts, cloneTs] of [
            [link, right[i], stamps[0] ?? 0, stamps[1] ?? 0],
            [faviconUrl(link), faviconUrl(right[i])],
          ])
            checkPreview(
              lookupPreviewKey(source.previews, url, ts),
              lookupPreviewKey(clone.previews, alias, cloneTs),
              where
            );
        }
      }
      const decoded = readProtocolJson(a, where);
      if (decoded !== undefined) compare(decoded, readProtocolJson(b, where), where);
    } else {
      totals.numbers += 1;
      if (a !== b) differ('value', where);
    }
  }

  const comparable = ({ manifest, snapshot, live, previews }) => {
    const { anonymized, ...originalFields } = manifest;
    return { manifest: originalFields, snapshot, live, previews };
  };
  const [leftBundle, rightBundle] = [comparable(source), comparable(clone)];
  for (const key of Object.keys(leftBundle)) {
    compare(leftBundle[key], rightBundle[key], key);
    audit(leftBundle[key], 'source', key);
    audit(rightBundle[key], 'clone', key);
  }

  const media = {
    compared: 0,
    missingInBoth: 0,
    sameBytes: 0,
    probed: 0,
    byteRatio: [Infinity, 0],
  };
  for (const [mxc, { b, where, files = [], mimeTypes = [] }] of attachments) {
    const blobs = [readBlob(source, mxc), readBlob(clone, b)];
    const [left, right] = blobs;
    if (!left && !right) media.missingInBoth += 1;
    else if (!left || !right) differ('blob missing', where);
    else {
      let plain;
      try {
        plain = blobs.map((blob, i) => ({
          contentType: mimeTypes[i] ?? files[i]?.mimetype ?? blob.contentType,
          data: openAttachment(blob, files[i]),
        }));
      } catch {
        differ('blob decryption', where);
        continue;
      }
      media.compared += 1;
      if (plain[0].data.equals(plain[1].data)) media.sameBytes += 1;
      if (left.contentType !== right.contentType) differ('blob type', where);
      for (const [i, blob] of plain.entries()) {
        if (
          /^(?:text\/|image\/svg\+xml|application\/(?:[\w.+-]+\+json|json|(?:x-)?ndjson|(?:x-)?javascript|xml|x-sh|x-python|x-yaml|toml))/.test(
            blob.contentType
          )
        )
          audit(blob.data.toString('utf8'), i === 0 ? 'source' : 'clone', `${where}.file`);
      }
      const ratio = plain[1].data.length / Math.max(1, plain[0].data.length);
      media.byteRatio = [Math.min(media.byteRatio[0], ratio), Math.max(media.byteRatio[1], ratio)];
      const probes = plain.map(probeMedia);
      if (probes.every((probe) => probe && !probe.unreadable)) media.probed += 1;
      if (JSON.stringify(probes[0]) !== JSON.stringify(probes[1])) differ('media shape', where);
    }
  }
  const [leftGroups, rightGroups] = bundles.map(({ snapshot, live }) =>
    reactionGroups(snapshot, live)
  );
  for (const [target, sizes] of leftGroups) {
    const alias = aliases.forward.get(target) ?? target;
    if (rightGroups.get(alias) !== sizes) differ('reaction groups', 'snapshot');
    rightGroups.delete(alias);
  }
  rightGroups.forEach(() => differ('reaction groups', 'snapshot'));

  const surviving = cloneWords.filter(({ folded }) => vocabulary.has(folded));
  for (const { word, where } of surviving) {
    const entry = `${where}\t${word}`;
    kept.set(entry, (kept.get(entry) ?? 0) + 1);
  }

  const fieldCounts = [...new Set([...fields.source.keys(), ...fields.clone.keys()])].filter(
    (where) => fields.source.get(where) !== fields.clone.get(where)
  );
  return {
    totals,
    fields: { compared: fields.source.size, withDifferentCounts: fieldCounts.length },
    identifiers: {
      mapped: aliases.forward.size,
      conflicts: aliases.conflicts,
      unchanged: [...aliases.forward].filter(([a, b]) => a === b).length,
    },
    html,
    text: { ...text, meanLineErrorPx: text.lines ? text.widthErrorPx / text.lines : 0 },
    media,
    words: {
      ...words,
      surviving: surviving.length,
      sourceWordsElsewhere: Math.max(0, surviving.length - words.keptSamePlace),
    },
    differences: Object.fromEntries([...differences].sort((x, y) => y[1] - x[1])),
    kept: [...kept].sort((x, y) => y[1] - x[1]),
  };
}

function main(argv) {
  const option = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const source = option('--source');
  const clone = option('--clone');
  if (!source || !clone) {
    console.error('Usage: fidelity.mjs --source <bundle> --clone <bundle> [--kept <private file>]');
    process.exit(2);
  }
  const { kept, ...report } = compareBundles(source, clone);
  if (option('--kept')) {
    fs.writeFileSync(option('--kept'), kept.map(([entry, n]) => `${n}\t${entry}\n`).join(''), {
      mode: 0o600,
      flag: 'wx',
    });
  }
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch {
    console.error(JSON.stringify({ errors: 1 }));
    process.exitCode = 1;
  }
}
