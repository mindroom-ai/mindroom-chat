#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  extractMxcReferences,
  isInsideGitRepo,
  isRecord,
  parseMxcUri,
  previewKey,
} from './capture.mjs';
import { collectWords, createTextScrubber } from './anonymize-text.mjs';

const set = (v) => new Set(v.trim().split(/\s+/));
// Matrix wire keys, capture keys and the MindRoom extensions read by src/app/matrix/protocol.
const keys = set(`
  manifest snapshot live previews anonymized initialSync threadRelations messagesTail members capturedAt capturedAtMs homeserver userId viewerDomain primaryRoomId primaryRoomName focusedRoomIds durationMs stats liveEntries blobs blobsSkipped blobsTooLarge blobIndex contentType bytes tauMs response
  account_data rooms join invite knock leave ephemeral presence to_device device_lists device_one_time_keys_count device_unused_fallback_key_types changed left next_batch prev_batch next_token prev_token start end limited timeline state events chunk notification_count highlight_count unread_notifications unread_thread_notifications summary m.heroes m.joined_member_count m.invited_member_count
  event_id origin_server_ts room_id sender type state_key unsigned age transaction_id replaces_state redacted_because auth_events prev_events depth origin content prev_content prev_sender redacts membership displayname avatar_url is_direct alias alt_aliases topic m.topic m.federate room_version predecessor creator guest_access join_rule history_visibility allow users users_default events_default state_default ban kick redact invite notifications pinned via ts thread_id m.fully_read m.receipt m.read m.read.private m.marked_unread m.direct m.tag m.ignored_user_list ignored_users tags canonical_alias
  m.audio m.in_reply_to m.mentions m.new_content m.relates_to m.relations m.replace m.thread m.reference m.annotation m.poll.start m.poll.response m.poll.end m.text m.image m.video m.file m.space.parent m.space.child latest_event current_user_participated is_falling_back rel_type user_ids key msgtype format reason body formatted_body name filename info file url thumbnail_url thumbnail_file thumbnail_info h w duration mimetype size v iv hashes sha256 key_ops kty k alg ext waveform org.matrix.msc1767.audio org.matrix.msc3245.voice org.matrix.msc1767.file org.matrix.msc1767.text org.matrix.msc3381.poll.start org.matrix.msc3381.poll.response org.matrix.msc3381.poll.end answers answer_ids max_selections question
  com.mindroom.acting_requester com.mindroom.attachment_ids com.mindroom.hook_source com.mindroom.original_sender com.mindroom.skip_mentions com.mindroom.source_kind com.mindroom.turn_restrictions com.mindroom.visible_router_voice_echo com.mindroom.voice_source_event_id com.mindroom.voice_transcript com.mindroom.voice_raw_audio_fallback com.mindroom.thread.tags com.mindroom.thread.pull_request com.mindroom.scheduled.task com.mindroom.scheduled.slot
  io.mindroom.ai_run io.mindroom.compactions io.mindroom.delivery_id io.mindroom.exact_mentions io.mindroom.interactive io.mindroom.live_checkpoint io.mindroom.long_text io.mindroom.mid_turn io.mindroom.model_selection io.mindroom.model_selection_result io.mindroom.reactive_trigger.dedupe_key io.mindroom.reactive_trigger.id io.mindroom.external_trigger.id io.mindroom.external_trigger.kind io.mindroom.external_trigger.event_id io.mindroom.reasoning io.mindroom.reply_id io.mindroom.scheduled_task_id io.mindroom.secret_request io.mindroom.skill_review io.mindroom.stream_status io.mindroom.suppress_push io.mindroom.thread_snooze io.mindroom.todo_poke io.mindroom.tool_trace io.mindroom.trigger_health io.mindroom.ui_action io.mindroom.wake_mentioned io.mindroom.workflow_run io.mindroom.paste_attachment io.mindroom.submission io.mindroom.thread_model io.mindroom.fork io.mindroom.pinned_canvases io.mindroom.thread_summary io.mindroom.tool_approval io.mindroom.inline_media io.mindroom.latest_reply io.mindroom.title io.mindroom.default_view_mode io.mindroom.thread_mode io.mindroom.background_jobs io.mindroom.active_runs io.mindroom.live io.mindroom.subagents
  action added after_tokens after_tool agent agent_user_id args_preview assigned_agent at attempt attempt_cost_usd before_tokens body_line branches cache_read_input_tokens cache_read_tokens cache_write_input_tokens cache_write_tokens cached canvas changes chars command_event_id compacted_run_count compaction completed config content_truncated context cost cost_unknown cost_usd count counts creator_agent decision delivery_id denied description detail diff diff_truncated disk display_name done duration_ms edges encoding ended_at ended_for env error error_code estimated_tokens event expires_at failed fallback fallback_from files graph group groups history_budget_tokens html id indeterminate inline input_tokens is_complete_content is_error items job job_id keep kept kind label large limit_tokens log memory messages mode model nodes omitted operation option_labels options order original_event_size outcome output_tokens output_tokens_per_second override parent path phase phases placeholder placeholder_body prepared_context preview preview_size principal priority projected_cost_usd provider question_text queued reasoning_tokens recommended_key removed replay_plan reply_id request_id request_tokens requester requester_id response_event_id result_preview retryable run run_id running runs_before runtime_device_id runtime_user_id segments seq session session_id sid skill source_event_id stage started_at status status_code subagents_usd summary summary_model text threads time_to_first_token title tokens tool_call_id tool_calls tool_name tools total total_count total_tokens trigger_id trigger_tokens truncated turns uncached_input_tokens until usage usd version waiting window_tokens workflows_usd
  updated_at ttl_ms jobs service set_by set_at marked_unread tags_by_thread auto_approval auto_approve_options approvable approved_by approved_at grant_id grant_card_event_id granted_by revoked_at resolved_at resolved_by resolution_reason scheduled_for scheduled_scope_options scheduled_window_seconds scheduled_task_id approver_user_id arguments arguments_truncated argument_labels requested_at full_arguments_file full_arguments_url entity_name invoking_agent mcp_server_id mcp_tool_name scope document mxc_url mxcUrl source_room_id source_thread_id root_event_id parent_event_id task_id schedule_id user_id owner message status_text enabled timezone cron scheduled_at next_run_at taken_at locked_at slot prompt agent_name executor payload index delete insert snapshot delta docs splices markdown prose reasoning tool_events member_count encryption_algorithm format_version
  io.mindroom.scheduled_run io.mindroom.silent_scheduled ended_at_ms prompt_preview started_at_ms trigger_event_id generated_at message_count tool m.voice subagent initial_enrichment_complete
  md activity ins del len set compactions doc job_ids source_type trigger triage scheduler_id workflow slot_id slot_room_id scheduled_for_ms execution_id queued_at queue_depth
  signed_curve25519 curve25519 canvases schedule_type execute_at created_by created_at cron_schedule cron_timezone cron_description minute hour day month weekday new_thread silent is_conditional pre_approved_call history_limit legacy_id revision
  meta root source caller caller_tool_call_id interrupted_by_restart pending_mid_turn task result reply
  approval_id approval_scope approval_provenance approval_target explicit_confirmation background_run_id granted_at duration_seconds scheduled_scope full_arguments full_arguments_info auto_approve_seconds args
  global override underride room sender content conditions pattern actions push_rules rule_id default profile_tag event_match contains_display_name room_member_count sender_notification_permission set_tweak value is
  from from_name to to_name sent_at more role xyz.amorgan.blurhash io.mindroom.conversation failure_reason code background_job_id io.mindroom.run_error_action com.mindroom.message_received_depth
  io.mindroom.preview og:title og:description og:site_name og:image og:image:alt og:image:height og:image:width og:image:type og:video og:video:type og:video:width og:video:height og:type og:url twitter:card matrix:image:size author handle media media_thumbnail media_type thumbnail quote width height bitrate layout thumbnail_width thumbnail_height
`);
const enumValues = {
  type: /^(?:m\.(?:room\.[a-z_]+|space\.(?:child|parent)|receipt|typing|presence|direct|tag|fully_read|ignored_user_list|push_rules|marked_unread|reaction|call\.[a-z_]+|sticker)|(?:io|com)\.mindroom\.[a-z_]+(?:\.[a-z_]+)?|org\.matrix\.msc\d+\.[a-z_.]+|tool_call_(?:started|ended|completed)|snapshot|delta|heartbeat|reset|text|image|video|audio|file)$/,
  msgtype:
    /^(?:m\.(?:text|notice|emote|image|video|audio|file|location|key\.verification\.request)|io\.mindroom\.tool_approval|org\.matrix\.msc\d+\.[a-z_.]+)$/,
  format: /^org\.matrix\.custom\.html$/,
  rel_type: /^(?:m\.(?:thread|replace|reference|annotation)|io\.mindroom\.[a-z_.]+)$/,
  membership: /^(?:join|leave|invite|ban|knock)$/,
  join_rule: /^(?:public|invite|restricted|knock|knock_restricted|private)$/,
  history_visibility: /^(?:invited|joined|shared|world_readable)$/,
  guest_access: /^(?:can_join|forbidden)$/,
  mimetype:
    /^(?:application|audio|font|image|text|video|model)\/[a-z0-9.+-]+(?:;\s*charset=[a-z0-9-]+)?$/i,
  alg: /^(?:A256CTR|m\.megolm\.v1\.aes-sha2|m\.olm\.v1\.curve25519-aes-sha2)$/,
  kty: /^oct$/,
  v: /^v\d+$/,
  key_ops: /^(?:encrypt|decrypt)$/,
  status:
    /^(?:ok|saved|applied|streaming|suppressed|error|queued|pending|running|waiting|completed|complete|failed|cancelled|canceled|active|inactive|paused|stopped|started|finished|in_progress|success|succeeded|expired|recovered|approved|declined|denied|accepted|awaiting_approval|indeterminate|skipped|cached|resolved|request|provided|received|revoked|ignored|no_change)$/,
  kind: /^(?:once|timed_grant|scheduled_approval|tool|foreach|session|subagent|runtime_error|sleep|value|turn|authentication_failed|stream_stalled|provider_unavailable|rate_limited|context_window|tokens_per_minute|safeguard_refusal|quota_exhausted|missing_api_key|tool_job|workflow|step|call|action|agent|group|serial|sequential|parallel|fanout|map|branch|loop|phase|python|code|function|async|sync|unknown|provider|api|rate_limit|timeout|cancelled|context_length|content_filter|message|event|trigger|scheduled|reactive|external|key|secret|text|image|video|audio|file|gif|photo|input|output|canvas|run|webhook|http|poll|event_match|event_property_is|event_property_contains|related_event_match|contains_display_name|room_member_count|sender_notification_permission)$/,
  set_tweak: /^(?:highlight|sound)$/,
  stage:
    /^(?:initial|placeholder|final|reply|progress|update|complete|start|end|source|draft|stream|error|followup|response|ack)$/,
  phase:
    /^(?:before|pre_turn|mid_turn|manual|notice|after|preflight|running|completed|prompt|response|pre_run|post_run|tool|stream|prose|reasoning)$/,
  decision: /^(?:skip|required|compact|defer|none|keep|run|maybe)$/,
  outcome:
    /^(?:skipped|no_report|suppressed|compacted|not_needed|failed|success|succeeded|none|completed|deferred|no_op)$/,
  source_kind:
    /^(?:scheduled|silent_scheduled|external_trigger|reactive_trigger|hook_dispatch|hook|trusted_internal|trusted_internal_replay|trusted_internal_relay|user|manual|trigger_health)$/,
  mode: /^(?:room|configured|limited|idle|thread|compact|threads|classic|automatic|auto|none|full|tail|replay|selective|compact|summary|incremental|steer|queue|interrupt|replace|append|new|existing|live|silent)$/,
  operation:
    /^(?:set|show|clear|select|reset|query|get|list|remove|create|update|delete|run|revoke|inspect)$/,
  priority: /^(?:low|normal|medium|high|urgent|critical|p[0-4])$/i,
  action:
    /^(?:add|show_canvas|continue|retry|compact|added|remove|removed|update|updated|modify|modified|delete|deleted|create|created|open|close|show|render|replace|respond|approve|deny|revoke_auto_approval|present|canvas)$/,
  encoding: /^(?:matrix_event_content_json|utf-8|utf8|json|base64)$/,
  'twitter:card': /^(?:summary|summary_large_image|app|player)$/,
  'og:type':
    /^(?:article|website|profile|video(?:\.(?:movie|episode|tv_show|other))?|music\.[a-z_]+|object)$/,
  'io.mindroom.stream_status':
    /^(?:streaming|completed|complete|final|failed|cancelled|running|error|interrupted|pending|done)$/,
  approval_target: /^scheduled_call$/,
  scheduled_scope: /^(?:exact|any)_arguments$/,
  scheduled_scope_options: /^(?:exact|any)_arguments$/,
  scope: /^(?:exact|any)_arguments$/,
  role: /^(?:attachment|caption)$/,
  state: /^(?:queued|steering)$/,
  schedule_type: /^(?:once|cron)$/,
  device_unused_fallback_key_types: /^(?:signed_curve25519|curve25519)$/,
  encryption_algorithm: /^(?:m\.megolm\.v1\.aes-sha2|m\.olm\.v1\.curve25519-aes-sha2)$/,
  'io.mindroom.mid_turn': /^(?:steer|queue|interrupt|new|drop|ignore|wait|queued|steered)$/,
};
const mimeKeys = set('contentType og:image:type og:video:type mime_type');
const modelKey = /^(?:id|config|display_name|provider|model|summary_model|fallback_from|override)$/;
const tagNames = set('resolved done snoozed ignored active unread todo waiting pinned followup');
const refKey =
  /(?:^id$|[_\x2e]id$|(?:Id|Ids)$|(?:_ids|\.attachment_ids)$|^(?:event|pinned|redacts|run|job|group|parent|root|subagent|sid|session|legacy_id|revision|reply|dedupe_key|next_batch|prev_batch|next_token|prev_token|sha256|iv|k)$)/;
const urls = /^(?:[a-z][a-z\d+.-]*:\/\/|mailto:|www\.)/i;
const number = /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const isoDate = /^\d{4}-\d{2}-\d{2}(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/i;
const numericKeys = set(
  'og:image:width og:image:height og:video:width og:video:height matrix:image:size'
);
const scheduleTypes = set('com.mindroom.scheduled.task com.mindroom.scheduled.slot');
const dateFields = set(
  'capturedAt execute_at scheduled_at created_at updated_at requested_at expires_at resolved_at granted_at approved_at revoked_at scheduled_for'
);
const argumentFields = set('args arguments full_arguments');
const argumentMaps = set('args arguments full_arguments argument_labels');
// Display order and contact captions in approvals/argumentFields.ts and approvalLabels.ts,
// plus the primary-argument and shell branches in messages/agent-run/LiveStepRow.tsx.
const layoutArgumentKeys = set(
  'to cc bcc recipient recipients room channel chat user target contact_id subject title name url method path file command args query file_path file_name pattern question prompt task'
);
const contactArgumentKeys = set('action target contact_id party reason');
const stopReactions = set('🛑 ⏹️ ⏹'); // matrix/protocol/stopReaction.ts
const literalArgumentKey = (key, tool) =>
  layoutArgumentKeys.has(key.toLowerCase()) ||
  (tool === 'contacts_write' && contactArgumentKeys.has(key));
const cron =
  /^(?:[\d*/,-]+|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun)|[-,])+$/i;
const timeZones = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);
const sidPattern = /^\d{13}-[\da-f]{8}$/;
const jsonObject = (value) => {
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};
const longText = 'io.mindroom.long_text';
const ptr = (parts) =>
  '/' + parts.map((v) => String(v).replace(/~/g, '~0').replace(/\//g, '~1')).join('/');
const reportPath = (parts) =>
  ptr(parts.map((p) => (keys.has(p.replace(/\[\d+\]$/, '')) ? p.replace(/\[\d+\]$/, '[]') : '*')));
const sha = (v) => crypto.createHash('sha256').update(v).digest();
const shaName = (v) => sha(v).toString('hex');
const mxcKey = (v) => parseMxcUri(v)?.mxcUri.slice(6);
const mimeBase = (v) => v?.split(';')[0].toLowerCase();
const textMime =
  /^(?:text\/|application\/(?:[\w.+-]+\+json|json|ndjson|x-ndjson|(?:x-)?javascript|xml|x-sh|x-python|x-yaml|toml))/;
const maxBuffer = 24 * 1024 * 1024;

/** Run bounded local media tools with only generated bytes or the supplied blob on stdin. */
function tool(command, args, input) {
  const run = spawnSync(command, args, {
    input,
    timeout: 120_000,
    maxBuffer,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return run.status === 0 ? run.stdout : undefined;
}
function probe(bytes, source) {
  const formats =
    'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mp3,ogg,wav,png_pipe,jpeg_pipe,gif,webp_pipe,image2,ico';
  const data = tool(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      source ? 'file' : 'pipe',
      '-format_whitelist',
      formats,
      '-show_entries',
      'stream=width,height,duration,nb_frames,r_frame_rate,sample_rate,channels:format=duration',
      '-of',
      'json',
      '-i',
      source ?? 'pipe:0',
    ],
    source ? undefined : bytes
  );
  const parsed = data ? JSON.parse(data) : {};
  const stream = parsed.streams?.find((x) => x.width && x.height) ?? parsed.streams?.[0];
  return { ...stream, duration: Number(stream?.duration ?? parsed.format?.duration) || undefined };
}
const ffmpeg = (args) =>
  tool('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-threads',
    '1',
    '-filter_threads',
    '1',
    ...args,
    '-threads',
    '1',
    'pipe:1',
  ]);
const imageFormats = {
  png: ['png', 'image2pipe'],
  jpeg: ['mjpeg', 'image2pipe'],
  gif: ['gif', 'gif'],
  webp: ['libwebp', 'webp'],
};
const mediaFormats = {
  'audio/mpeg': ['libmp3lame', 'mp3'],
  'audio/ogg': ['libopus', 'ogg'],
  'audio/opus': ['libopus', 'ogg'],
  'application/ogg': ['libopus', 'ogg'],
  'audio/wav': ['pcm_s16le', 'wav'],
  'audio/x-wav': ['pcm_s16le', 'wav'],
  'audio/webm': ['libopus', 'webm'],
  'audio/mp4': ['aac', 'mp4'],
  'audio/x-m4a': ['aac', 'mp4'],
  'video/mp4': ['libx264', 'mp4'],
  'video/webm': ['libvpx-vp9', 'webm'],
};
function makeMedia(mime, width, height, duration, sampleRate = 48000, channels = 1, rate = '25') {
  const input = (f) => ['-f', 'lavfi', '-i', f];
  const color = `nullsrc=s=${width}x${height}:r=${rate},format=rgb24,drawbox=c=0x547b9b:t=fill`;
  const image = imageFormats[mime.slice(6)];
  if (mime === 'image/svg+xml')
    return Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#547b9b"/></svg>`
    );
  if (/^image\/(?:x-icon|vnd.microsoft.icon)$/.test(mime) && width <= 256 && height <= 256) {
    const data = makeMedia('image/png', width, height, 0);
    if (!data) return undefined;
    const h = Buffer.alloc(22);
    h.writeUInt16LE(1, 2);
    h.writeUInt16LE(1, 4);
    h[6] = width % 256;
    h[7] = height % 256;
    h.writeUInt16LE(1, 10);
    h.writeUInt16LE(32, 12);
    h.writeUInt32LE(data.length, 14);
    h.writeUInt32LE(22, 18);
    return Buffer.concat([h, data]);
  }
  if (image && mime.startsWith('image/'))
    return ffmpeg([
      ...input(color),
      ...(duration && mime === 'image/gif' ? ['-t', String(duration)] : ['-frames:v', '1']),
      '-c:v',
      image[0],
      '-f',
      image[1],
    ]);
  const format = mediaFormats[mime];
  if (!format || !duration) return undefined;
  const isVideo = mime.startsWith('video/');
  const sampleTime = format[0] === 'aac' && format[1] === 'mp4' ? 1024 / sampleRate : 0;
  const silence = `anullsrc=r=${sampleRate}:cl=${channels === 2 ? 'stereo' : 'mono'}`;
  return ffmpeg([
    ...input(isVideo ? color : silence),
    '-t',
    String(Math.max(0.001, duration - sampleTime)),
    isVideo ? '-c:v' : '-c:a',
    format[0],
    // Browsers decode H.264 only as 4:2:0, which needs even sides.
    ...(mime === 'video/mp4'
      ? ['-preset', 'ultrafast', '-pix_fmt', width % 2 || height % 2 ? 'yuv444p' : 'yuv420p']
      : []),
    ...(format[1] === 'mp4' ? ['-movflags', 'frag_keyframe+empty_moov'] : []),
    '-f',
    format[1],
  ]);
}
// Padding keeps byte-sensitive preview and attachment paths exercising the same limits.
function padContainer(data, mime, size) {
  const gap = size - data.length;
  if (gap < 0) return data;
  if (mime === 'image/png' && gap >= 12 && data.subarray(-8, -4).toString() === 'IEND') {
    const chunk = Buffer.alloc(gap);
    chunk.writeUInt32BE(gap - 12);
    chunk.write('npAd', 4);
    let crc = -1;
    for (const byte of chunk.subarray(4, -4)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    chunk.writeUInt32BE(~crc >>> 0, gap - 4);
    return Buffer.concat([data.subarray(0, -12), chunk, data.subarray(-12)]);
  }
  if (gap >= 8 && /^(?:audio|video)\/(?:mp4|x-m4a)$/.test(mime)) {
    const chunk = Buffer.alloc(gap);
    chunk.writeUInt32BE(gap);
    chunk.write('free', 4);
    return Buffer.concat([data, chunk]);
  }
  if (gap >= 8 && mime === 'image/webp' && data.toString('latin1', 0, 4) === 'RIFF') {
    // Chunks have even lengths, so an odd gap leaves the file one byte short.
    const chunk = Buffer.alloc(gap - (gap % 2));
    chunk.write('npAd', 0);
    chunk.writeUInt32LE(chunk.length - 8, 4);
    const padded = Buffer.concat([data, chunk]);
    padded.writeUInt32LE(padded.length - 8, 4);
    return padded;
  }
  if (gap >= 4 && mime === 'image/jpeg') {
    // One segment holds at most 65537 bytes, and none may be shorter than its 4-byte header.
    const chunk = Buffer.alloc(gap);
    for (let at = 0; at < gap;) {
      const left = gap - at;
      const length = left <= 65537 ? left : Math.min(65537, left - 4);
      chunk.writeUInt16BE(0xffef, at);
      chunk.writeUInt16BE(length - 2, at + 2);
      at += length;
    }
    return Buffer.concat([data.subarray(0, 2), chunk, data.subarray(2)]);
  }
  return data;
}
function svgSize(data) {
  const open = /<svg\b[^>]*>/i.exec(data.toString('utf8', 0, 16384))?.[0] ?? '';
  const attr = (k) =>
    Number(new RegExp(`\\b${k}=["'](\\d+(?:\\.\\d+)?)(?:px)?["']`, 'i').exec(open)?.[1]);
  const viewBox = /viewBox=["']([^"']+)["']/i
    .exec(open)?.[1]
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  return {
    width: Math.round(attr('width') || viewBox?.[2] || 0),
    height: Math.round(attr('height') || viewBox?.[3] || 0),
  };
}
function pdfStandIn(source) {
  const scan = source.toString('latin1');
  const pages = [...scan.matchAll(/\d+\s+\d+\s+obj\b([^]*?)endobj/g)].map((m) => m[1]);
  const box = (v) => /\/MediaBox\s*\[([\d.\s+-]+)]/.exec(v)?.[1];
  const inherited = pages.map(box).find(Boolean);
  const sizes = pages.filter((v) => /\/Type\s*\/Page\b/.test(v)).map((v) => box(v) ?? inherited);
  const boxes = sizes.length ? sizes : [inherited];
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${boxes.length} /Kids [${boxes.map((_, i) => `${i + 3} 0 R`).join(' ')}] >>`,
    ...boxes.map(
      (size) =>
        `<< /Type /Page /Parent 2 0 R /MediaBox [${size ?? '0 0 612 792'}] /Resources <<>> >>`
    ),
  ];
  let out = '%PDF-1.4\n';
  const pos = objs.map((obj, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return start;
  });
  const data = Buffer.from(
    `${out}xref\n0 ${pos.length + 1}\n0000000000 65535 f \n${pos.map((v) => `${String(v).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${pos.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`
  );
  return { data, approximate: !sizes.length || sizes.some((v) => !v) };
}

function readInput(dir) {
  const read = (name, fallback) => {
    try {
      return fs.readFileSync(path.join(dir, name), 'utf8');
    } catch (error) {
      if (fallback !== undefined && error.code === 'ENOENT') return fallback;
      throw error;
    }
  };
  const previews = read('previews.json', '');
  return {
    manifest: JSON.parse(read('manifest.json')),
    snapshot: JSON.parse(read('snapshot.json')),
    live: read('live.jsonl')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line)),
    ...(previews && { previews: JSON.parse(previews) }),
  };
}
function encodeLike(bytes, like) {
  const base64 = bytes.toString(/[-_]/.test(like) ? 'base64url' : 'base64');
  if (like.endsWith('=')) return base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  return base64.replace(/=+$/, '');
}
function encrypted(data, descriptor, encrypt = false) {
  const cipher = (encrypt ? crypto.createCipheriv : crypto.createDecipheriv)(
    'aes-256-ctr',
    Buffer.from(descriptor.key.k, 'base64'),
    Buffer.from(descriptor.iv, 'base64')
  );
  return Buffer.concat([cipher.update(data), cipher.final()]);
}
function seeded(seed) {
  let n = sha(String(seed)).readUInt32LE() || 1;
  return () => {
    n ^= n << 13;
    n ^= n >>> 17;
    n ^= n << 5;
    return (n >>> 0) / 2 ** 32;
  };
}
const eventRoot = (v) =>
  v.content?.['m.relates_to']?.rel_type === 'm.replace'
    ? v.content['m.relates_to'].event_id
    : v.event_id;
const eventShape = (v) =>
  typeof v.type === 'string' && (typeof v.event_id === 'string' || typeof v.state_key === 'string');
const sidecarKey = /^<== (?:MAIN_EVENT|REPLACEMENT_EVENT_\d+) ==>$/;
const eventTypeKey =
  /^(?:m\.[a-z_.]+|(?:io|com)\.mindroom\.[a-z_.]+|org\.matrix\.msc\d+\.[a-z_.]+)$/;
const dynamicIdMaps = set(
  'join invite leave knock threadRelations users m.direct ignored_users m.receipt m.read m.read.private unread_thread_notifications'
);
const baseKey = (key) => key?.replace(/(?:\[\d+\])+$/, '');
/** Account data and room state come along with every room, and do not draw the thread. */
const besideThread = (loc) => {
  const section = loc[1] === 'rooms' ? loc[3] : loc[loc[2] === 'rooms' ? 5 : 2];
  return /^(?:account_data|state|members)$/.test(baseKey(section));
};
const nameAgent =
  /^(?:agent|agent_name|assigned_agent|creator_agent|invoking_agent|executor|caller)$/;

/** Write a private anonymized capture, or only a private diagnostics report on validation failure. */
export function anonymize({ in: input, out, seed, allowUnknown = false }) {
  if (isInsideGitRepo(out)) throw new Error('Anonymized output cannot be inside a Git worktree');
  fs.mkdirSync(out, { mode: 0o700 });
  fs.chmodSync(out, 0o700);
  const write = (name, text) =>
    fs.writeFileSync(path.join(out, name), text, { mode: 0o600, flag: 'wx' });
  const { manifest, snapshot, live, previews } = readInput(input);
  const report = {
    rules: {},
    widths: {},
    unknownKeys: [],
    enumFallbacks: [],
    attributes: {},
    blobs: [],
    summary: { encrypted: 0, sidecars: 0, written: 0, missing: 0, generatedMissing: 0 },
  };
  const rngBlock = Buffer.alloc(16 * 1024);
  let cursor = rngBlock.length;
  const rng =
    seed === undefined
      ? () => {
          if (cursor === rngBlock.length) {
            crypto.randomFillSync(rngBlock);
            cursor = 0;
          }
          const v = rngBlock.readUInt32LE(cursor);
          cursor += 4;
          return v / 2 ** 32;
        }
      : seeded(seed);
  const bytes = (n) => {
    if (seed === undefined) return crypto.randomBytes(n);
    const data = Buffer.alloc(n);
    for (let i = 0; i < n; i++) data[i] = Math.floor(rng() * 256);
    return data;
  };
  const vocabulary = new Set(),
    hostSizes = new Map();
  const collect = (value) => collectWords(value, vocabulary, hostSizes);
  const scrub = createTextScrubber(
    rng,
    vocabulary,
    manifest.viewerDomain ?? manifest.userId?.split(':').slice(1).join(':'),
    report,
    hostSizes
  );
  const reactions = new Map();
  const usedReactions = new Set(stopReactions);
  const annotation = (key) => {
    if (stopReactions.has(key)) return key;
    if (!reactions.has(key)) {
      let alias;
      const available = (candidate) => candidate !== key && !usedReactions.has(candidate);
      for (let i = 0; i < 32; i++) {
        alias = scrub.text(key, scrub.context());
        if (alias === key && /\p{Extended_Pictographic}/u.test(key))
          alias = scrub.emoji(key, scrub.context(), false);
        if (available(alias)) break;
      }
      for (let i = usedReactions.size; !available(alias); i++)
        alias = Array.from(String(i), (d) => [...'🔵🟢🟣🟠🔴🟡⚪⚫🟤🔶'][d]).join('');
      reactions.set(key, alias);
      usedReactions.add(alias);
    }
    return reactions.get(key);
  };
  const rootContexts = new Map(),
    enumFallbacks = new Map();
  const message = (root) => {
    if (!root) return scrub.context();
    if (!rootContexts.has(root)) rootContexts.set(root, scrub.context());
    return rootContexts.get(root);
  };
  const refs = new Map(),
    eventIds = new Set(),
    sids = new Set();
  function collectOrdering(key, value) {
    if (typeof value !== 'string') return;
    if (key === 'event_id' && value.startsWith('$')) eventIds.add(value);
    if (key === 'sid' && sidPattern.test(value)) sids.add(value);
  }
  function addRef(uri, metadata = {}, root, encryptedFile, sidecar = false) {
    const key = mxcKey(uri);
    if (!key) return;
    const ref = refs.get(key) ?? {};
    ref.root ??= root;
    ref.meta = {
      ...ref.meta,
      ...Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined)),
    };
    if (encryptedFile?.key?.k) ref.encryptedFile = encryptedFile;
    ref.sidecar ||= sidecar;
    refs.set(key, ref);
  }
  for (const { mxcUri } of extractMxcReferences(snapshot, live)) addRef(mxcUri);
  function scan(v, root) {
    if (Array.isArray(v)) {
      for (const item of v) scan(item, root);
      return;
    }
    if (typeof v === 'string') {
      for (const match of v.matchAll(/mxc:\/\/[\w.:[\]-]+\/[\w=-]+/g)) addRef(match[0], {}, root);
      return;
    }
    if (!isRecord(v)) return;
    if (v.type === 'm.room.encrypted' && isRecord(v.content))
      throw new Error('Cannot anonymize encrypted m.room.encrypted timeline events');
    if (eventShape(v)) root = eventRoot(v) ?? root;
    const enc = v.file?.key ? v.file : v.key?.k ? v : undefined;
    if (enc || v.url)
      addRef(
        enc?.url ?? v.url,
        { mimetype: v.mime_type, ...v.info, ...enc },
        root,
        enc,
        Boolean(v[longText])
      );
    if (v.avatar_url) addRef(v.avatar_url, v.info, root);
    if (v.info?.thumbnail_url || v.info?.thumbnail_file)
      addRef(
        v.info.thumbnail_file?.url ?? v.info.thumbnail_url,
        v.info.thumbnail_info,
        root,
        v.info.thumbnail_file
      );
    if (v['og:image'])
      addRef(v['og:image'], {
        w: v['og:image:width'],
        h: v['og:image:height'],
        size: v['matrix:image:size'],
        mimetype: v['og:image:type'],
      });
    if (v['og:video'])
      addRef(v['og:video'], {
        w: v['og:video:width'],
        h: v['og:video:height'],
        mimetype: v['og:video:type'],
      });
    for (const [key, child] of Object.entries(v)) {
      collectOrdering(key, child);
      scan(child, root);
    }
  }
  try {
    scan(snapshot);
    scan(live);
    scan(previews);
  } catch (error) {
    write('report.json', JSON.stringify(report, null, 2));
    throw error;
  }
  for (const v of [manifest, snapshot, live, previews]) collect(v);
  const prepared = new Map(),
    blobIndex = manifest.blobIndex ?? {};
  function prepareBlob(key) {
    const ref = refs.get(key) ?? {};
    const entry = blobIndex[key];
    const mime = mimeBase(ref.meta?.mimetype ?? entry?.contentType) ?? 'application/octet-stream';
    const filename = entry?.file;
    if (filename && !/^[a-f\d]{64}$/.test(filename))
      throw new Error('Invalid blob content-addressed filename');
    const source = filename && path.join(input, 'blobs', filename);
    let data;
    if (source && fs.existsSync(source)) {
      if (
        !fs.lstatSync(source).isFile() ||
        fs.lstatSync(path.join(input, 'blobs')).isSymbolicLink()
      )
        throw new Error('Blob path is not a regular file inside the source bundle');
      data = fs.readFileSync(source);
    }
    if (data && ref.encryptedFile) {
      try {
        if (!sha(data).equals(Buffer.from(ref.encryptedFile.hashes?.sha256 ?? '', 'base64')))
          throw new Error('Bad encrypted blob hash');
        data = encrypted(data, ref.encryptedFile);
      } catch {
        data = undefined;
        report.blobs.push({ index: prepared.size, reason: 'invalid_encrypted_blob' });
      }
    }
    let parsed;
    if (data && ref.sidecar) {
      try {
        parsed = JSON.parse(data);
      } catch {
        collect(data.toString('utf8'));
      }
      if (parsed !== undefined) {
        scan(parsed, ref.root);
        collect(parsed);
      }
    } else if (data && textMime.test(mime)) collect(data.toString('utf8'));
    prepared.set(key, {
      ref,
      entry,
      mime,
      data,
      parsed,
      source: ref.encryptedFile ? undefined : source,
    });
  }
  // Hydration can discover encrypted descriptors for entries already in the blob index.
  for (const [key, ref] of refs) if (ref.sidecar) prepareBlob(key);
  const blobKeys = new Set([...Object.keys(blobIndex), ...refs.keys()]);
  for (const key of blobKeys) if (!prepared.has(key)) prepareBlob(key);
  scrub.orderEvents(eventIds, bytes(5).readUIntBE(0, 5));
  const sidAliases = new Map();
  const orderedSids = [...sids].sort();
  let offset = bytes(4).readUInt32BE() >>> 1;
  while (orderedSids.some((sid, i) => Number.parseInt(sid.slice(14), 16) === offset + i)) offset++;
  for (const [i, sid] of orderedSids.entries())
    sidAliases.set(sid, `${sid.slice(0, 14)}${(offset + i).toString(16).padStart(8, '0')}`);

  const stands = new Map(),
    mediaCache = new Map();
  const issue = (key, reason, fields = {}) =>
    report.blobs.push({ blob: scrub.id(`mxc://${key}`), reason, ...fields });
  function addBlob(key, item, generated) {
    const { ref, entry } = item;
    let data = generated;
    const old = ref.encryptedFile;
    let newFile;
    if (old) {
      newFile = { iv: encodeLike(bytes(16), old.iv), key: { k: '' } };
      newFile.key.k = bytes(32).toString('base64url');
      data = encrypted(data, newFile, true);
      newFile.hashes = { sha256: encodeLike(sha(data), old.hashes?.sha256 ?? '') };
      report.summary.encrypted += 1;
    }
    stands.set(key, {
      data,
      newFile,
      file: shaName(data),
      contentType: entry?.contentType ?? ref.meta?.mimetype ?? 'application/octet-stream',
    });
    if (!item.data) report.summary.generatedMissing += 1;
    if (entry && data.length !== entry.bytes)
      issue(key, 'byte_size_changed', { sourceBytes: entry.bytes, cloneBytes: data.length });
  }
  function makeBlob(key, item) {
    const { ref, data, mime, parsed } = item;
    const ctx = message(ref.root);
    const media = /^(?:image|video|audio)\//.test(mime) || mime === 'application/ogg';
    const declared = ref.meta ?? {};
    let out;
    if (data && ref.sidecar) {
      const content =
        parsed !== undefined
          ? JSON.stringify(walk(parsed, ['sidecar'], ctx, ref.root))
          : scrub.text(data.toString('utf8'), ctx);
      out = Buffer.from(content);
      report.summary.sidecars += 1;
    } else if (media && (data || declared.size)) {
      const dimensions = data
        ? mime === 'image/svg+xml'
          ? svgSize(data)
          : probe(data, item.source)
        : {};
      const w = Number(dimensions.width || declared.w),
        h = Number(dimensions.height || declared.h);
      const d = dimensions.duration || Number(declared.duration) / 1000;
      const image = mime.startsWith('image/'),
        video = mime.startsWith('video/');
      const sized = (image || video) && w > 0 && h > 0 && w <= 8192 && h <= 8192;
      const timed = d > 0 && d <= 3600;
      if ((image && sized) || (video && sized && timed) || (!image && !video && timed)) {
        const sr = Number(dimensions.sample_rate) || 48000;
        const r =
          dimensions.r_frame_rate && /^[1-9]\d{0,4}\/[1-9]\d{0,4}$/.test(dimensions.r_frame_rate)
            ? dimensions.r_frame_rate
            : '25';
        const spec = JSON.stringify([mime, w, h, d, sr, dimensions.channels, r]);
        if (!mediaCache.has(spec))
          mediaCache.set(spec, makeMedia(mime, w, h, d, sr, dimensions.channels, r));
        out = mediaCache.get(spec);
      }
      if (!out) issue(key, 'media_format_or_geometry_unavailable');
    } else if (data && textMime.test(mime)) {
      const original = data.toString('utf8');
      out = Buffer.from(
        scrub.text(original, ctx, { code: /(?:json|javascript|python|shell)/.test(mime) })
      );
    } else if (data && mime === 'application/pdf') {
      const pdf = pdfStandIn(data);
      out = pdf.data;
      if (pdf.approximate) issue(key, 'pdf_page_geometry_unavailable');
    }
    if (!out && data && !ref.sidecar) {
      out = bytes(data.length);
      issue(key, 'opaque_byte_standin');
    }
    if (
      !out &&
      !data &&
      !media &&
      !ref.sidecar &&
      declared.mimetype &&
      Number.isSafeInteger(declared.size) &&
      declared.size >= 0 &&
      declared.size <= maxBuffer
    ) {
      out = bytes(declared.size);
      issue(key, 'opaque_byte_standin');
    }
    if (out) addBlob(key, item, data ? padContainer(out, mime, data.length) : out);
    else {
      report.summary.missing += 1;
      issue(
        key,
        ref.sidecar ? 'long_text_source_unavailable' : 'original_and_sufficient_metadata_missing'
      );
    }
  }

  const barePreviews = new Map();
  function fieldKey(key, parent, loc, ctx, inArgs, literalKeys) {
    const location = loc.slice(0, -1);
    const countKey = (v, rule) => {
      scrub.count(rule);
      return v;
    };
    if (literalKeys.has(key)) return key;
    if (inArgs)
      return key === '_summary' && parent === 'arguments'
        ? key
        : countKey(scrub.text(key, ctx), 'content_keys');
    if (parent === 'previews' && loc.length === 2) {
      const timed = /^(\d+)_([\s\S]+)$/.exec(key);
      const url = timed?.[2] ?? key;
      const ts = timed ? Number(timed[1]) : undefined;
      const alias = scrub.url(url);
      const canonical = previewKey(alias, ts) ?? alias;
      const bare = previewKey(scrub.url(url, true), ts);
      if (bare && bare !== canonical) barePreviews.set(bare, canonical);
      return countKey(canonical, 'url_keys');
    }
    if (parent === 'io.mindroom.inline_media' && key.startsWith('mxc://'))
      return countKey(scrub.id(key), 'mxc_keys');
    if (parent === 'blobIndex') return countKey(scrub.id(`mxc://${key}`).slice(6), 'mxc_keys');
    if (parent === 'options' || parent === 'option_labels')
      return countKey(/^\d+$/.test(key) ? key : scrub.text(key, ctx), 'option_keys');
    if (parent === 'changes' && loc.includes('io.mindroom.skill_review'))
      return countKey(scrub.alias(key), 'skill_keys');
    if (scrub.isId(key) || key === '@room') return countKey(scrub.id(key), 'id_keys');
    if (dynamicIdMaps.has(parent) && (parent !== 'join' || loc.includes('rooms')) && !keys.has(key))
      return countKey(scrub.id(key), 'id_keys');
    if (parent === 'tags' && tagNames.has(key)) return key;
    if (parent === 'tags' || parent === 'tags_by_thread' || parent === 'argument_labels')
      return countKey(scrub.text(key, ctx), 'content_keys');
    if (parent === 'events' && eventTypeKey.test(key)) return key;
    if (keys.has(key) || sidecarKey.test(key)) return key;
    const replacement = scrub.text(key, ctx);
    if (!besideThread(loc))
      report.unknownKeys.push({ key: replacement, path: reportPath([...location, key]) });
    return countKey(replacement, 'unknown_keys');
  }
  function scalar(value, key, loc, ctx, root, type) {
    const parent = loc.at(-2);
    if (parent === 'argument_labels') return scrub.text(value, ctx);
    if (key === 'viewerDomain') return scrub.viewerAlias;
    if (key === 'via') return scrub.server(value);
    if (key === 'sid' && sidAliases.has(value)) return sidAliases.get(value);
    if (key === 'workflow' && scheduleTypes.has(type)) {
      const decoded = jsonObject(value);
      if (decoded) return JSON.stringify(walk(decoded, loc, ctx, root, type));
    }
    if (
      key === 'result_preview' ||
      (key === 'result' &&
        loc.some((part) => baseKey(part) === 'tools' || part === 'io.mindroom.tool_trace'))
    ) {
      const handle = jsonObject(value);
      // toolJobHandle.ts and subagentJobHints.ts read these fields; the rest is untyped tool output.
      const fieldAliases = new Map();
      if (
        typeof handle?.job_id === 'string' &&
        handle.job_id &&
        typeof handle.tool === 'string' &&
        typeof handle.status === 'string'
      ) {
        fieldAliases.set('job_id', scrub.id(handle.job_id));
        fieldAliases.set('tool', scrub.tool(handle.tool));
        fieldAliases.set(
          'status',
          enumValues.status.test(handle.status) ? handle.status : scrub.text(handle.status, ctx)
        );
      }
      if (typeof handle?.subagent_id === 'string')
        fieldAliases.set('subagent_id', scrub.id(handle.subagent_id));
      if (fieldAliases.size)
        return scrub.text(value, ctx, { args: key === 'result_preview', fieldAliases });
    }
    if (/^(?:filename|body|file)$/.test(key) && /^mindroom-paste-[\da-f]{6}\.txt$/.test(value))
      return scrub.pasteName(value);
    const leaf = key.split('.').at(-1);
    const enumRe = Object.hasOwn(enumValues, key)
      ? enumValues[key]
      : Object.hasOwn(enumValues, leaf)
        ? enumValues[leaf]
        : mimeKeys.has(key)
          ? enumValues.mimetype
          : undefined;
    const inModel =
      loc.includes('model') ||
      loc.includes('io.mindroom.ai_run') ||
      loc.some((k) =>
        /^io\.mindroom\.(?:thread_model|model_selection(?:_result)?|workflow_run|compactions)$/.test(
          k
        )
      );
    if (
      enumRe?.test(value) ||
      (parent === 'meta' && key === 'source' && /^(?:delegate|workflow)$/.test(value)) ||
      (key === 'reason' &&
        loc.some((v) => v === 'compaction' || v === 'io.mindroom.compactions') &&
        /^[a-z][a-z_]{0,45}$/.test(value)) ||
      (key === 'code' && parent === 'error' && /^[a-z][a-z_]{0,45}$/.test(value)) ||
      (parent === 'tags' && tagNames.has(value))
    ) {
      scrub.count('enums');
      return value;
    }
    if (
      (numericKeys.has(key) && number.test(value)) ||
      (dateFields.has(key) && isoDate.test(value)) ||
      (parent === 'cron_schedule' && cron.test(value)) ||
      (key === 'cron_timezone' && timeZones.has(value))
    ) {
      scrub.count('times_and_numbers');
      return value;
    }
    if ((key === 'model' || inModel) && modelKey.test(key) && (key !== 'id' || parent === 'model'))
      return scrub.model(value, ctx);
    if (enumRe) {
      const location = reportPath(loc);
      enumFallbacks.set(location, (enumFallbacks.get(location) ?? 0) + 1);
    }
    if (key === 'xyz.amorgan.blurhash') {
      scrub.count('blurhash');
      return scrub.blurhash(value);
    }
    if (loc.includes('graph') && /^(?:from|to)(?:_name)?$/.test(key)) {
      if (value === 'script') return value;
      return key.endsWith('_name') ? scrub.text(value, ctx) : scrub.id(value);
    }
    if (key === 'formatted_body' || key === 'html') {
      scrub.count('html');
      return scrub.html(value, ctx);
    }
    if (key === 'args_preview' || key === 'result_preview') {
      scrub.count('trace_preview');
      return scrub.text(value, ctx, { args: true });
    }
    if (key === 'tool_name' || key === 'mcp_tool_name') {
      scrub.count('tools');
      return scrub.tool(value);
    }
    if (key === 'session_id' || key === 'session') {
      const p = /^(.*?):(\$.*)$/.exec(value);
      if (p) return `${scrub.id(p[1])}:${scrub.id(p[2])}`;
    }
    if (key === 'principal' && value.includes('@@')) {
      const parts = /^(.*?)@@(.*)$/.exec(value);
      return `${scrub.isId(parts[1]) ? scrub.id(parts[1]) : scrub.agent(parts[1])}@@${scrub.isId(parts[2]) ? scrub.id(parts[2]) : scrub.agent(parts[2])}`;
    }
    if (key === 'state_key' && /^\[/.test(value) && scrub.json(value, ctx) !== undefined) {
      return value.replace(/"(?:[^"\\]|\\[^])*"/g, (raw) => {
        const v = JSON.parse(raw);
        return JSON.stringify(scrub.isId(v) ? scrub.id(v) : tagNames.has(v) ? v : scrub.alias(v));
      });
    }
    if (
      (key === 'state_key' || /^(?:task_id|scheduled_task_id|slot|slot_id)$/.test(key)) &&
      /^(?:v1:|s1_)/.test(value)
    )
      return value.replace(/(?<=^v1:|^s1_|^s1_[A-Za-z0-9_-]{16}_)[A-Za-z0-9_-]{16}/g, scrub.alias);
    if (key !== 'body' && urls.test(value) && !/\s/.test(value)) {
      scrub.count('urls');
      return scrub.url(value);
    }
    if (scrub.isId(value) && !(key === 'body' && /\$$/.test(value))) {
      scrub.count('ids');
      return scrub.id(value);
    }
    if (nameAgent.test(key)) {
      scrub.count('agents');
      return scrub.agent(value);
    }
    if (refKey.test(key) || (scrub.isOpaque(value) && !/^\d+$/.test(value))) {
      scrub.count('opaque');
      return scrub.id(value);
    }
    if (key === 'skill' || key === 'state_key') return scrub.alias(value);
    if (key === 'filename') return scrub.pathPart(value);
    scrub.count('text');
    return scrub.text(value, ctx);
  }
  function rewriteReasoning(text, segments, cloned, ctx) {
    const starts =
      Array.isArray(segments) && Array.isArray(cloned)
        ? segments.map((segment) => segment?.start)
        : [];
    if (
      starts[0] !== 0 ||
      starts.some(
        (at, i) => !Number.isSafeInteger(at) || at > text.length || (i && at <= starts[i - 1])
      )
    )
      return scrub.text(text, ctx);
    // Reasoning renders in separate UTF-16 slices; preserve those boundaries after rewriting.
    let replacement = '';
    for (const [i, at] of starts.entries()) {
      cloned[i] = { ...cloned[i], start: replacement.length };
      replacement += scrub.text(text.slice(at, starts[i + 1]), ctx);
    }
    return replacement;
  }
  const liveDocs = new Map();
  function rewriteLiveSplices(event, cloned, ctx) {
    const c = event.content;
    if (!isRecord(c) || !sidPattern.test(c.sid)) return;
    const key = JSON.stringify([event.type, event.sender, c.reply ?? c.run, c.sid]);
    if (isRecord(c.snapshot)) {
      if (typeof c.snapshot.reasoning === 'string')
        cloned.snapshot.reasoning = rewriteReasoning(
          c.snapshot.reasoning,
          c.snapshot.segments,
          cloned.snapshot.segments,
          ctx
        );
      liveDocs.set(key, [{ ...c.snapshot }, { ...cloned.snapshot }]);
      return;
    }
    if (!isRecord(c.delta)) return;
    const [original, replacement] = liveDocs.get(key) ?? [{}, {}];
    original.segments = c.delta.segments ?? original.segments;
    for (const field of ['md', 'reasoning']) {
      const splice =
        c.delta[field] ??
        (field === 'reasoning' && c.delta.segments && typeof original.reasoning === 'string'
          ? { at: 0, del: 0, ins: '', len: original.reasoning.length }
          : undefined);
      if (!isRecord(splice) || typeof splice.ins !== 'string') continue;
      const { at, del, ins, len } = splice;
      const old = original[field] ?? (at === 0 && del === 0 ? '' : undefined);
      const was = replacement[field] ?? '';
      const next = typeof old === 'string' && old.slice(0, at) + ins + old.slice(at + del);
      if (typeof next !== 'string' || at + del > old.length || next.length !== len) {
        scrub.count('unmapped_live_splices');
        continue;
      }
      const segments = cloned.delta.segments ?? replacement.segments?.slice();
      const mapped =
        field === 'reasoning'
          ? rewriteReasoning(next, original.segments, segments, ctx)
          : scrub.text(next, ctx);
      if (field === 'reasoning' && segments)
        cloned.delta.segments = replacement.segments = segments;
      let start = 0,
        oldEnd = was.length,
        newEnd = mapped.length;
      while (start < Math.min(oldEnd, newEnd) && was[start] === mapped[start]) start++;
      while (oldEnd > start && newEnd > start && was[oldEnd - 1] === mapped[newEnd - 1]) {
        oldEnd--;
        newEnd--;
      }
      cloned.delta[field] = {
        at: start,
        del: oldEnd - start,
        ins: mapped.slice(start, newEnd),
        len: mapped.length,
      };
      original[field] = next;
      replacement[field] = mapped;
    }
    liveDocs.set(key, [original, replacement]);
  }

  function walk(v, loc, ctx, root, type, attachment, tool) {
    const key = baseKey(loc.at(-1));
    const inArgs = loc.some((part) => argumentFields.has(baseKey(part)));
    if (typeof v === 'string')
      return inArgs ? scrub.text(v, ctx) : scalar(v, key, loc, ctx, root, type);
    if (inArgs && typeof v === 'number') return scrub.number(v);
    if (Array.isArray(v))
      return v.map((child, i) =>
        walk(child, [...loc.slice(0, -1), `${key}[${i}]`], ctx, root, type, attachment, tool)
      );
    if (!isRecord(v)) return v;
    const liveType =
      !inArgs && (v.type === 'io.mindroom.live' || v.type === 'io.mindroom.subagents');
    if (liveType) {
      root =
        v.content?.reply ??
        v.content?.run ??
        v.content?.reply_id ??
        v.content?.event_id ??
        v.content?.thread_id ??
        root;
      ctx = message(root);
    }
    if (!inArgs && eventShape(v)) {
      root = eventRoot(v) ?? root;
      ctx = message(root);
      type = v.type;
    }
    if (!inArgs && typeof v.tool_name === 'string') tool = v.tool_name;
    const topArgs =
      argumentMaps.has(key) && !loc.slice(0, -1).some((part) => argumentFields.has(baseKey(part)));
    const literalKeys = new Set(
      topArgs ? Object.keys(v).filter((k) => literalArgumentKey(k, tool)) : []
    );
    let blob = !inArgs && stands.get(mxcKey(v.file?.url ?? v.url));
    if (!inArgs && !blob && attachment && /^(?:file|info|key|hashes|thumbnail_file)$/.test(key))
      blob = attachment;
    const map = new Map();
    for (const [k, value] of Object.entries(v)) {
      let alias = fieldKey(k, key, [...loc, k], ctx, inArgs, literalKeys);
      const taken = () => map.has(alias) || (alias !== k && literalKeys.has(alias));
      if (taken()) {
        let n = 0;
        do {
          alias = scrub.alias(`${alias}_${map.size}_${n++}`);
        } while (taken());
        scrub.count('key_collisions');
      }
      let result;
      if (
        k === 'size' &&
        typeof value === 'number' &&
        blob &&
        (v.url || /^(?:file|info|thumbnail_file)$/.test(key))
      )
        result = blob.data.length;
      else if (!inArgs && k === 'matrix:image:size' && stands.has(mxcKey(v['og:image'])))
        result = stands.get(mxcKey(v['og:image'])).data.length;
      else if (
        blob?.newFile &&
        (k === 'iv' || (k === 'k' && key === 'key') || (k === 'sha256' && key === 'hashes'))
      ) {
        result =
          k === 'iv'
            ? blob.newFile.iv
            : k === 'k'
              ? blob.newFile.key.k
              : blob.newFile.hashes.sha256;
      } else if (
        !inArgs &&
        k === 'key' &&
        key === 'm.relates_to' &&
        v.rel_type === 'm.annotation' &&
        typeof value === 'string'
      )
        result = annotation(value);
      else if (!inArgs && k === 'file' && key === 'blob_entry') result = value;
      else if (
        topArgs &&
        inArgs &&
        tool === 'contacts_write' &&
        k === 'action' &&
        (value === 'request' || value === 'accept')
      )
        result = value;
      else result = walk(value, [...loc, k], ctx, root, type, blob, tool);
      map.set(alias, result);
    }
    if (!inArgs && key === 'io.mindroom.reasoning' && typeof v.text === 'string')
      map.set('text', rewriteReasoning(v.text, v.segments, map.get('segments'), ctx));
    if (liveType && isRecord(map.get('content'))) rewriteLiveSplices(v, map.get('content'), ctx);
    return Object.fromEntries(map);
  }

  for (const [key, item] of prepared) if (!item.ref.sidecar) makeBlob(key, item);
  for (const [key, item] of prepared) if (item.ref.sidecar) makeBlob(key, item);
  const cloneSnapshot = walk(snapshot, ['snapshot'], message());
  const cloneLive = walk(live, ['live'], message());
  const clonePreviews = previews ? walk(previews, ['previews'], message()) : undefined;
  for (const [bare, canonical] of barePreviews) clonePreviews[bare] = clonePreviews[canonical];
  const cloneManifest = walk(
    { ...manifest, blobIndex: {}, anonymized: true },
    ['manifest'],
    message()
  );
  for (const key of blobKeys) {
    const item = prepared.get(key);
    const stand = stands.get(key);
    if (item.entry) {
      const entry = walk(item.entry, ['manifest', 'blobIndex', 'blob_entry'], message());
      cloneManifest.blobIndex[scrub.id(`mxc://${key}`).slice(6)] = {
        ...entry,
        file: stand?.file ?? scrub.alias(item.entry.file),
        bytes: stand?.data.length ?? item.entry.bytes,
      };
    } else if (stand) {
      cloneManifest.blobIndex[scrub.id(`mxc://${key}`).slice(6)] = {
        file: stand.file,
        contentType: stand.contentType,
        bytes: stand.data.length,
      };
    }
  }
  report.summary.written = stands.size;
  report.enumFallbacks = [...enumFallbacks].map(([path, count]) => ({ path, count }));
  write('report.json', JSON.stringify(report, null, 2));
  if (!allowUnknown && report.unknownKeys.length)
    throw new Error(
      `Unknown schema keys: ${report.unknownKeys.length}; see private report.json (or use --allow-unknown)`
    );
  fs.mkdirSync(path.join(out, 'blobs'), { mode: 0o700 });
  const stored = new Set();
  for (const stand of stands.values()) {
    if (!stored.has(stand.file)) write(`blobs/${stand.file}`, stand.data);
    stored.add(stand.file);
  }
  write('manifest.json', JSON.stringify(cloneManifest, null, 2) + '\n');
  write('snapshot.json', JSON.stringify(cloneSnapshot) + '\n');
  write('live.jsonl', cloneLive.map((row) => JSON.stringify(row) + '\n').join(''));
  if (clonePreviews) write('previews.json', JSON.stringify(clonePreviews) + '\n');
  return report;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--allow-unknown') options.allowUnknown = true;
    else if (/^--(?:in|out|seed)$/.test(flag) && argv[i + 1] && !argv[i + 1].startsWith('--'))
      options[flag.slice(2)] = argv[++i];
    else
      throw new Error(
        'Usage: anonymize.mjs --in <bundle> --out <fresh directory> [--seed <n>] [--allow-unknown]'
      );
  }
  if (!options.in || !options.out || (options.seed !== undefined && !/^-?\d+$/.test(options.seed)))
    throw new Error('Both --in and --out are required, and --seed must be an integer');
  return options;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { rules, widths, unknownKeys, enumFallbacks, summary } = anonymize(
      parseArgs(process.argv.slice(2))
    );
    console.log(
      JSON.stringify({
        rules,
        widths,
        summary,
        unknownKeys: unknownKeys.length,
        enumFallbacks: enumFallbacks.reduce((sum, item) => sum + item.count, 0),
      })
    );
  } catch (error) {
    console.error(
      error instanceof SyntaxError || error.code
        ? 'Could not read or write anonymized capture files'
        : error.message
    );
    process.exitCode = 1;
  }
}
