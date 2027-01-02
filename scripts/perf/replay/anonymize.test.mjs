import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { find } from 'linkifyjs';
import { anonymize } from './anonymize.mjs';
import { collectWords, createTextScrubber } from './anonymize-text.mjs';
import { lookupPreviewKey, messageLinks } from './capture.mjs';
import { compareBundles, wrappedLines } from './fidelity.mjs';

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest();
const ids = {
  reader: '@reader:matrix.example.org',
  agent: '@mindroom_writer:matrix.example.org',
  router: '@mindroom_router:matrix.example.org',
  room: '!venue:matrix.example.org',
  root: '$Root_abcdefghijklmnop',
  edit: '$Edit_abcdefghijklmnop',
  other: '$Other_abcdefghijklmnop',
  sidecar: 'mxc://media.example.org/chapter_abcdefghijklmnop',
  attachment: 'mxc://media.example.org/notes_abcdefghijklmnop',
  png: 'mxc://media.example.org/icon_abcdefghijklmnop',
  missing: 'mxc://media.example.org/missing_abcdefghijklmnop',
  url: 'https://github.com/lantern-lab/moonlight/pull/274?sort=up#issuecomment-834',
  privateUrl: 'https://hidden-office.example.io/Museum/exhibit?q=Catalog',
};
const execution = 'wf-85e71449be9830ad6f09cd1012ba912a';
const advances = JSON.parse(fs.readFileSync(new URL('./interAdvanceWidths.json', import.meta.url)));
const width = (text) => [...text].reduce((sum, c) => sum + advances[c], 0);
const randomFrom = (seed) => () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const reportObject = () => ({ rules: {}, widths: {} });
const scrubber = (random, domain) => createTextScrubber(random, new Set(), domain, reportObject());
const writeJson = (dir, name, value) =>
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
const seal = (plain, key, iv) => {
  const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
};
/** Counter mode decrypts with the same operation. */
const unseal = (bytes, file) =>
  seal(bytes, Buffer.from(file.key.k, 'base64url'), Buffer.from(file.iv, 'base64'));
const empty = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anonymize-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const event = (id, content) => ({
  event_id: id,
  room_id: ids.room,
  type: 'm.room.message',
  sender: ids.agent,
  origin_server_ts: 1720000000000,
  content,
});
const reaction = (id, key) => ({
  ...event(id, { 'm.relates_to': { rel_type: 'm.annotation', event_id: ids.root, key } }),
  type: 'm.reaction',
});
const ref = { rel_type: 'm.replace', event_id: ids.root };
const sourceWords = 'Copper Lantern puzzles café 日本語 🌿\u200b ❤\ufe0f';
const toolName = 'scrutinize_custom_widget';
const toolCallId = 'toolu_Pn0t8RFyKm6B8j';
const jobId = 'tool-job:task_17f8a9652a';
const raw = String.raw;
const content = {
  msgtype: 'm.text',
  format: 'org.matrix.custom.html',
  body:
    `${sourceWords}\n${ids.url}\nlantern-lab/moonlight#274\n🔧 \`${toolName}\` [1]\n` +
    `\`\`\`javascript\nconst exclamation = true;\n\`\`\`\n\`\`\`mermaid\nflowchart LR\n  Alpha[Starlight] --> Beta[Garden]\n  Beta --> Alpha\n\`\`\`\n` +
    `\`\`\`json\n${raw`{"planet":"Moonlight\nOrchid\u0021"}`}\n\`\`\`\n${raw`$\frac{a}{b} \leq \sqrt{x}$`}\n` +
    '[Message continues in attached file]\nReact with an emoji or type the number to respond.',
  formatted_body:
    `<mx-reply><blockquote>Previously</blockquote></mx-reply><p data-mx-color="#abc" style="color: #ff0000; font-weight: 700">${sourceWords}</p>` +
    `<p><a href='${ids.url}' title="Moonlight">${ids.url}</a></p><p>🔧 <code>${toolName}</code> [1]</p>` +
    '<pre><code class="language-javascript">const exclamation = true;</code></pre><p>R&#x61;ven &amp; Oak</p>',
  'io.mindroom.interactive': {
    creator_agent: 'writer',
    options: { '🌿': 'Lantern', '🌙': 'Orchid' },
    option_labels: { '🌿': 'Copper', '🌙': 'Moonlight' },
    question_text: 'Copper Lantern',
    recommended_key: '🌿',
    source_event_id: ids.root,
  },
  'io.mindroom.tool_trace': {
    version: 3,
    events: [
      {
        type: 'tool_call_started',
        tool_name: toolName,
        tool_call_id: toolCallId,
        args_preview: raw`path="Meadow\nRaven", query={"query":"Orchid\u0021"}`,
        result_preview: '{"result":"Lantern","done":true}',
        body_line: 3,
        at: 2,
        truncated: false,
        is_error: false,
      },
      {
        type: 'tool_call_completed',
        tool_name: 'read_file',
        tool_call_id: toolCallId,
        body_line: 3,
        at: 2,
      },
    ],
  },
  'io.mindroom.workflow_run': {
    run: execution,
    job_id: jobId,
    status: 'running',
    agent: 'writer',
    title: 'Moonlight',
    graph: {
      nodes: [
        {
          id: 'custom_node',
          group: 'second_group',
          kind: 'tool_job',
          name: 'Build Garden',
          status: 'queued',
          run: execution,
        },
      ],
      groups: [{ id: 'second_group', total: 1 }],
    },
  },
  'm.mentions': { user_ids: [ids.reader, ids.agent, ids.router] },
};

function fixture(t, { extra, timelineType = 'm.room.message' } = {}) {
  const base = empty(t);
  const input = path.join(base, 'source');
  fs.mkdirSync(path.join(input, 'blobs'), { recursive: true });
  const index = {};
  const put = (uri, data, contentType) => {
    const file = digest(data).toString('hex');
    fs.writeFileSync(path.join(input, 'blobs', file), data);
    index[uri.slice(6)] = { file, contentType, bytes: data.length };
  };
  const plain = Buffer.from(JSON.stringify({ ...content, 'm.new_content': content }));
  const key = Buffer.alloc(32, 9);
  const iv = Buffer.alloc(16, 8);
  const ciphertext = seal(plain, key, iv);
  put(ids.sidecar, ciphertext, 'application/octet-stream');
  put(
    ids.attachment,
    Buffer.from('{"title":"Copper Lantern","description":"Orchid"}\n'),
    'application/json'
  );
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZsAAAAASUVORK5CYII=',
    'base64'
  );
  put(ids.png, png, 'image/png');
  const file = {
    v: 'v2',
    url: ids.sidecar,
    key: {
      kty: 'oct',
      alg: 'A256CTR',
      ext: true,
      key_ops: ['encrypt', 'decrypt'],
      k: key.toString('base64url'),
    },
    iv: iv.toString('base64'),
    hashes: { sha256: digest(ciphertext).toString('base64') },
    size: ciphertext.length,
    mimetype: 'application/json',
  };
  const preview = {
    msgtype: 'm.file',
    body: `${sourceWords}\n\n[Message continues in attached file]`,
    format: 'org.matrix.custom.html',
    formatted_body: `<p>${sourceWords}</p>`,
    file,
    info: { ...file },
    'io.mindroom.long_text': {
      version: 2,
      encoding: 'matrix_event_content_json',
      is_complete_content: true,
      original_event_size: plain.length,
      preview_size: 48,
    },
  };
  const edit = event(ids.edit, { ...content, 'm.relates_to': ref, 'm.new_content': preview });
  const root = {
    ...event(ids.root, { ...content, ...extra }),
    type: timelineType,
    unsigned: { 'm.relations': { 'm.replace': edit } },
  };
  const privateHost = new URL(ids.privateUrl).hostname;
  const page = {
    'og:title': 'Copper Lantern',
    'og:description': 'Puzzled gardens',
    'og:image': ids.png,
    'og:image:width': 1,
    'og:image:height': 1,
    'og:url': ids.url,
    'twitter:card': 'summary',
  };
  const state = [
    { type: 'm.room.name', state_key: '', content: { name: 'Moonlight' } },
    {
      type: 'm.room.member',
      state_key: ids.reader,
      sender: ids.reader,
      content: { membership: 'join', displayname: 'Copper Lantern' },
    },
    {
      type: 'com.mindroom.thread.tags',
      state_key: JSON.stringify([ids.root, 'resolved']),
      content: { set_by: ids.reader },
    },
    {
      type: 'com.mindroom.thread.pull_request',
      state_key: JSON.stringify([ids.root, ids.reader]),
      content: { url: ids.url, set_by: ids.reader },
    },
    {
      type: 'com.mindroom.scheduled.slot',
      state_key: 'v1:rAnd0mSlot000007',
      content: {
        slot: 'rAnd0mSlot000007',
        scheduled_task_id: 's1_rAnd0mSlot000007_xAnd0mSlot000001',
        room_id: ids.room,
      },
    },
  ];
  const pngSize = {
    'og:image': ids.png,
    'og:image:width': '1',
    'og:image:height': 1,
    'matrix:image:size': png.length,
  };
  const snapshot = {
    initialSync: {
      next_batch: 'some_batch_cursor',
      rooms: {
        join: {
          [ids.room]: {
            timeline: { events: [root] },
            state: { events: state },
            ephemeral: {
              events: [
                {
                  type: 'm.receipt',
                  content: {
                    [ids.root]: {
                      'm.read': { [ids.reader]: { ts: 1720000000001, thread_id: ids.root } },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    },
    rooms: {
      [ids.room]: {
        threads: [root],
        messagesTail: [edit],
        threadRelations: {
          [ids.root]: [
            event(ids.other, { msgtype: 'm.text', body: sourceWords }),
            event('$attach', {
              msgtype: 'm.file',
              body: 'Moonlight.json',
              filename: 'Moonlight.json',
              url: ids.attachment,
              info: { mimetype: 'application/json', size: 54 },
            }),
            event('$missing', {
              msgtype: 'm.file',
              body: 'Mystery.dat',
              url: ids.missing,
              info: { mimetype: 'application/octet-stream', size: 32 },
            }),
          ],
        },
        members: [],
      },
    },
  };
  const manifest = {
    version: 1,
    capturedAt: '2026-02-13T08:12:11Z',
    capturedAtMs: 1770970331000,
    homeserver: 'https://matrix.example.org',
    userId: ids.reader,
    viewerDomain: 'matrix.example.org',
    primaryRoomId: ids.room,
    primaryRoomName: 'Moonlight',
    focusedRoomIds: [ids.room],
    durationMs: 1000,
    stats: {
      rooms: 1,
      threads: 1,
      liveEntries: 1,
      blobs: Object.keys(index).length,
      blobsSkipped: 2,
      blobsTooLarge: 1,
    },
    blobIndex: index,
  };
  const wake = `@mindroom_writer:matrix.example.org\nReactive trigger context: trigger=tr_32f8e2bad, source=room, kind=event\n<untrusted_event_data>\n\`\`\`json\n{"kind":"build","source_type":"inventory","detail":"Moonlight"}\n\`\`\`\n</untrusted_event_data>`;
  const live = {
    tauMs: 987,
    response: {
      rooms: {
        join: {
          [ids.room]: {
            timeline: {
              events: [
                event('$wake', {
                  msgtype: 'm.text',
                  body: wake,
                  'io.mindroom.reactive_trigger.id': 'tr_32f8e2bad',
                }),
              ],
            },
          },
        },
      },
    },
  };
  fs.writeFileSync(path.join(input, 'live.jsonl'), `${JSON.stringify(live)}\n`);
  for (const [name, value] of Object.entries({
    manifest,
    snapshot,
    previews: {
      [ids.url]: page,
      [ids.privateUrl]: page,
      [`https://${privateHost}/favicon.ico`]: pngSize,
    },
  })) {
    writeJson(input, `${name}.json`, value);
  }
  return { base, input, key, iv, source: { snapshot, manifest }, out: path.join(base, 'output') };
}
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
/** The parts of a bundle that belong to its primary room. */
function readRoom(dir) {
  const { primaryRoomId } = readJson(dir, 'manifest.json');
  const { initialSync, rooms } = readJson(dir, 'snapshot.json');
  const room = rooms[primaryRoomId];
  const [replies] = Object.values(room.threadRelations);
  return { ...room, root: room.threads[0], replies, sync: initialSync.rooms.join[primaryRoomId] };
}
function readBlob(dir, manifest, uri) {
  const entry = manifest.blobIndex[uri.slice(6)];
  const bytes = fs.readFileSync(path.join(dir, 'blobs', entry.file));
  assert.equal(digest(bytes).toString('hex'), entry.file);
  assert.equal(bytes.length, entry.bytes);
  return bytes;
}

const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
test('clones edits, relations, encrypted sidecars, preview cards, live wakes, and media', (t) => {
  const { input, out, base, key, iv } = fixture(t);
  const report = anonymize({ in: input, out, seed: 45 });
  const m = readJson(out, 'manifest.json');
  const s = readJson(out, 'snapshot.json');
  const p = readJson(out, 'previews.json');
  assert.equal(m.anonymized, true);
  assert.equal(m.capturedAt, '2026-02-13T08:12:11Z');
  assert.notEqual(m.viewerDomain, 'matrix.example.org');
  assert.equal(m.viewerDomain.length, 'matrix.example.org'.length);
  assert.notEqual(m.userId, ids.reader);
  assert.notEqual(m.primaryRoomId, ids.room);
  assert.deepEqual(m.focusedRoomIds, [m.primaryRoomId]);
  assert.deepEqual(m.stats, readJson(input, 'manifest.json').stats);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  for (const file of fs.readdirSync(out).filter((name) => name !== 'blobs'))
    assert.equal(fs.statSync(path.join(out, file)).mode & 0o777, 0o600);
  const room = s.rooms[m.primaryRoomId];
  const [root] = room.threads;
  const edit = root.unsigned['m.relations']['m.replace'];
  const clone = root.content;
  assert.deepEqual(clone, s.initialSync.rooms.join[m.primaryRoomId].timeline.events[0].content);
  assert.equal(edit.content['m.relates_to'].event_id, root.event_id);
  assert.notEqual(root.event_id, ids.root);
  assert.equal(root.origin_server_ts, 1720000000000);
  assert.equal(
    root.sender,
    `@mindroom_${clone['io.mindroom.interactive'].creator_agent}:${m.viewerDomain}`
  );
  assert.deepEqual(clone['m.mentions'].user_ids, [
    m.userId,
    root.sender,
    `@mindroom_router:${m.viewerDomain}`,
  ]);
  const [other, attachment, absent] = room.threadRelations[root.event_id];
  assert.notEqual(other.content.body, clone.body.split('\n')[0]);
  assert.equal(clone.body.split('\n')[0].length, sourceWords.length);
  assert.equal(Buffer.byteLength(clone.body.split('\n')[0]), Buffer.byteLength(sourceWords));
  assert.equal(clone.body.split('\n').length, content.body.split('\n').length);
  const lines = clone.body.split('\n');
  assert.match(
    lines[1],
    /^https:\/\/github\.com\/[a-z-]+\/[a-z]+\/pull\/\d{3}\?[a-z]{4}=[a-z]{2}#issuecomment-\d{3}$/
  );
  assert.equal(
    `${new URL(lines[1]).pathname.split('/').slice(1, 3).join('/')}#${new URL(lines[1]).pathname.split('/').at(-1)}`,
    lines[2]
  );
  assert.match(
    clone.formatted_body,
    /data-mx-color="#abc" style="color: #ff0000; font-weight: 700"/
  );
  assert.ok(
    clone.formatted_body.includes(
      `<p data-mx-color="#abc" style="color: #ff0000; font-weight: 700">${lines[0]}</p>`
    )
  );
  assert.ok(clone.formatted_body.includes(`href='${lines[1]}'`));
  assert.match(clone.body, /```javascript\nconst [a-z]+ = true;\n```/);
  assert.match(
    clone.body,
    /```mermaid\nflowchart LR\n {2}([A-Za-z]+)\[[A-Za-z]+\] --> ([A-Za-z]+)\[[A-Za-z]+\]\n {2}\2 --> \1/
  );
  const json = /```json\n([^\n]+)\n```/.exec(clone.body)[1];
  assert.match(json, /\\n.*\\u0021/);
  assert.equal(Object.values(JSON.parse(json))[0].endsWith('!'), true);
  assert.ok(clone.body.includes(raw`\frac{`));
  assert.ok(clone.body.includes('[Message continues in attached file]'));
  assert.ok(clone.body.includes('React with an emoji or type the number to respond.'));
  const tool = clone['io.mindroom.tool_trace'].events[0];
  assert.notEqual(tool.tool_name, toolName);
  assert.ok(clone.body.includes(`🔧 \`${tool.tool_name}\` [1]`));
  assert.ok(clone.formatted_body.includes(`🔧 <code>${tool.tool_name}</code> [1]`));
  assert.equal(clone['io.mindroom.tool_trace'].events[1].tool_name, 'read_file');
  assert.equal(clone['io.mindroom.tool_trace'].events[1].tool_call_id, tool.tool_call_id);
  assert.notEqual(tool.tool_call_id, toolCallId);
  assert.match(tool.args_preview, /^path=.*?, query=\{"query":/);
  assert.deepEqual(Object.keys(JSON.parse(tool.result_preview)), ['result', 'done']);
  const question = clone['io.mindroom.interactive'];
  assert.equal(Object.keys(question.options)[0], question.recommended_key);
  assert.deepEqual(Object.keys(question.options), Object.keys(question.option_labels));
  assert.ok(lines[0].startsWith(`${question.question_text} `));
  const workflow = clone['io.mindroom.workflow_run'];
  assert.match(workflow.run, /^wf-[a-f\d]{32}$/);
  assert.notEqual(workflow.run, execution);
  assert.match(workflow.job_id, /^tool-job:/);
  assert.equal(workflow.run, workflow.graph.nodes[0].run);
  assert.equal(workflow.graph.groups[0].id, workflow.graph.nodes[0].group);
  const state = s.initialSync.rooms.join[m.primaryRoomId].state.events;
  assert.deepEqual(JSON.parse(state[2].state_key), [root.event_id, 'resolved']);
  assert.deepEqual(JSON.parse(state[3].state_key), [root.event_id, m.userId]);
  assert.equal(state[4].state_key, `v1:${state[4].content.slot}`);
  assert.equal(state[4].content.scheduled_task_id.slice(3, 19), state[4].content.slot);
  const receipts = s.initialSync.rooms.join[m.primaryRoomId].ephemeral.events[0].content;
  assert.equal(receipts[root.event_id]['m.read'][m.userId].thread_id, root.event_id);
  const sidecar = edit.content['m.new_content'];
  const file = sidecar.file;
  const bytes = readBlob(out, m, file.url);
  assert.notEqual(file.url, ids.sidecar);
  assert.equal(file.hashes.sha256, digest(bytes).toString('base64'));
  assert.notDeepEqual(Buffer.from(file.key.k, 'base64url'), key);
  assert.notDeepEqual(Buffer.from(file.iv, 'base64'), iv);
  assert.equal(sidecar.info.key.k, file.key.k);
  assert.equal(sidecar.info.size, bytes.length);
  assert.deepEqual(file.key.key_ops, ['encrypt', 'decrypt']);
  const hydrated = JSON.parse(unseal(bytes, file));
  assert.equal(hydrated.body, clone.body);
  assert.equal(hydrated['m.new_content'].formatted_body, clone.formatted_body);
  assert.ok(sidecar.body.startsWith(`${lines[0]}\n`));
  assert.equal(Object.keys(JSON.parse(readBlob(out, m, attachment.content.url))).length, 2);
  assert.equal(readBlob(out, m, absent.content.url).length, 32);
  assert.deepEqual(report.unknownKeys, []);
  assert.equal(report.summary.sidecars, 1);
  assert.equal(report.summary.generatedMissing, 1);
  const page = new URL(lines[1]);
  page.hash = '';
  assert.equal(p[page.href]['og:url'], lines[1]);
  assert.equal(p[page.href]['twitter:card'], 'summary');
  const al = Object.keys(p).find((v) => v.endsWith('/favicon.ico'));
  assert.match(al, /^https:\/\/[^/]+\.zz\/favicon\.ico$/);
  assert.ok(
    Object.keys(p).some((v) => new URL(v).host === new URL(al).host && !v.endsWith('/favicon.ico'))
  );
  const icon = readBlob(out, m, p[al]['og:image']);
  assert.equal(icon.length, p[al]['matrix:image:size']);
  if (ffmpeg) {
    assert.equal(icon.subarray(12, 16).toString(), 'IHDR');
    assert.equal(icon.readUInt32BE(16), 1);
    assert.equal(icon.readUInt32BE(20), 1);
  }
  const wake = readJson(out, 'live.jsonl').response.rooms.join[m.primaryRoomId].timeline.events[0]
    .content;
  assert.ok(
    wake.body.startsWith(
      `${root.sender}\nReactive trigger context: trigger=${wake['io.mindroom.reactive_trigger.id']}, source=`
    ),
    wake.body
  );
  const wakePayload = JSON.parse(/```json\n([^\n]+)\n```/.exec(wake.body)[1]);
  assert.match(wakePayload.kind, /^[a-z]{5}$/);
  assert.match(wakePayload.source_type, /^[a-z]{9}$/);
  assert.notEqual(wakePayload.kind, 'build');
  assert.notEqual(wakePayload.source_type, 'inventory');
  const again = path.join(base, 'repeated');
  anonymize({ in: input, out: again, seed: 45 });
  for (const file of [
    'manifest.json',
    'snapshot.json',
    'live.jsonl',
    'previews.json',
    'report.json',
  ]) {
    assert.deepEqual(
      fs.readFileSync(path.join(out, file)),
      fs.readFileSync(path.join(again, file))
    );
  }
});

test('unknown schema failures write no replay files, explicit opt-in scrubs the keys', (t) => {
  const { input, out, base } = fixture(t, { extra: { CanopyInvoice: 'Marigold' } });
  assert.throws(() => anonymize({ in: input, out, seed: 1 }), /Unknown schema keys/);
  assert.deepEqual(fs.readdirSync(out), ['report.json']);
  assert.equal(readJson(out, 'report.json').unknownKeys.length, 2);
  assert.doesNotMatch(
    fs.readFileSync(path.join(out, 'report.json'), 'utf8'),
    /CanopyInvoice|Marigold/
  );
  const accepted = path.join(base, 'accepted');
  anonymize({ in: input, out: accepted, seed: 1, allowUnknown: true });
  assert.doesNotMatch(
    fs.readFileSync(path.join(accepted, 'snapshot.json'), 'utf8'),
    /CanopyInvoice|Marigold/
  );
  assert.throws(() => anonymize({ in: input, out: accepted, seed: 1 }), /EEXIST/);
});

test('clones the account data, room state and redactions that a homeserver adds', (t) => {
  const { input, out, source } = fixture(t);
  const { snapshot } = source;
  const rule = {
    rule_id: '.m.rule.room_one_to_one',
    default: true,
    enabled: true,
    conditions: [{ kind: 'room_member_count', is: '2' }],
    actions: ['notify', { set_tweak: 'sound', value: 'default' }],
  };
  snapshot.initialSync.account_data = {
    events: [
      { type: 'm.push_rules', content: { global: { underride: [rule] } } },
      { type: 'com.example.diary', content: { CanopyInvoice: 'Marigold' } },
    ],
  };
  const room = snapshot.initialSync.rooms.join[ids.room];
  room.state.events.push({
    type: 'm.room.topic',
    state_key: '',
    content: { topic: 'Marigold', 'm.topic': { 'm.text': [{ body: 'Marigold' }] } },
  });
  snapshot.rooms[ids.room].messagesTail.push({
    ...event('$gone', {}),
    unsigned: {
      redacted_because: {
        ...event('$redaction', { redacts: '$gone' }),
        type: 'm.room.redaction',
        auth_events: [ids.root],
        prev_events: [ids.other],
        depth: 7,
        origin: 'matrix.example.org',
      },
    },
  });
  writeJson(input, 'snapshot.json', snapshot);
  anonymize({ in: input, out, seed: 1 });
  const clone = readJson(out, 'snapshot.json');
  const [push] = clone.initialSync.account_data.events;
  const [{ conditions, actions }] = push.content.global.underride;
  assert.equal(conditions[0].kind, 'room_member_count');
  assert.equal(actions[1].set_tweak, 'sound');
  const { event_id: root } = Object.values(clone.rooms)[0].threads[0];
  const { redacted_because: redaction } = Object.values(clone.rooms)[0].messagesTail.at(
    -1
  ).unsigned;
  assert.deepEqual(redaction.auth_events, [root]);
  assert.doesNotMatch(JSON.stringify(clone), /CanopyInvoice|Marigold|matrix\.example\.org/);
});

test('refuses encrypted timeline events and directories under a Git worktree', (t) => {
  const { input, out, base } = fixture(t, { timelineType: 'm.room.encrypted' });
  assert.throws(() => anonymize({ in: input, out }), /Cannot anonymize encrypted/);
  assert.deepEqual(fs.readdirSync(out), ['report.json']);
  fs.mkdirSync(path.join(base, '.git'));
  const linked = path.join(empty(t), 'linked');
  fs.symlinkSync(base, linked);
  assert.throws(() => anonymize({ in: input, out: path.join(linked, 'unsafe') }), /Git worktree/);
});

test('the CLI never prints schema values, and core text does not retain vocabulary', (t) => {
  const { input, out } = fixture(t);
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./anonymize.mjs', import.meta.url)),
      '--in',
      input,
      '--out',
      out,
      '--seed',
      '55',
    ],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).unknownKeys, 0);
  assert.doesNotMatch(result.stdout, /Moonlight|example|Canopy/);
  const vocabulary = new Set();
  const source = 'Butterflies CATALOG 012543 careful\t 日本語 🧑🏾‍🔬!';
  collectWords(source, vocabulary);
  const report = reportObject();
  const scrub = createTextScrubber(randomFrom(21), vocabulary, 'example.org', report);
  const ctx = scrub.context();
  const a = scrub.text(source, ctx);
  const b = scrub.text(source, ctx);
  assert.equal(a, b);
  assert.equal(a.length, source.length);
  assert.equal(Buffer.byteLength(a), Buffer.byteLength(source));
  assert.doesNotMatch(a, /Butterflies|CATALOG|012543|careful|日本語/u);
  assert.match(
    a,
    /^[A-Z][a-z]+ [A-Z]+ [0-9]+ [a-z]+\t \p{Script=Han}{3} \p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\p{Extended_Pictographic}!$/u
  );
  assert.ok(report.widths.under0_1px >= 3);
});

test('matches tool call display names, index and pending icon across nested markers', () => {
  const scrub = scrubber(Math.random, 'example.org');
  const ctx = scrub.context();
  const name = 'lantern_custom';
  const text = `- 🔧 \`${name}\` [2] ⏳\n> 🔧 \`${name}\` [9]\nA long line 🔧 \`${name}\` [10] ⏳ and 🔧 \`${name}\` [13]`;
  const html = `<ul><li>🔧 <code>${name}</code> [2] ⏳</li></ul><details><summary>🔧 <code>${name}</code> [9]</summary><p>🔧 <code>${name}</code> [10] ⏳ and 🔧 <code>${name}</code> [13]</p></details>`;
  const mapped = scrub.tool(name);
  assert.notEqual(mapped, name);
  assert.equal(scrub.tool('run_subagent'), 'run_subagent');
  assert.deepEqual(
    [...scrub.text(text, ctx).matchAll(/🔧 `([^`]+)` \[(\d+)\]( ⏳)?/gu)].map((m) => m.slice(1)),
    [
      [mapped, '2', ' ⏳'],
      [mapped, '9', undefined],
      [mapped, '10', ' ⏳'],
      [mapped, '13', undefined],
    ]
  );
  assert.deepEqual(
    [...scrub.html(html, ctx).matchAll(/🔧 <code>([^<]+)<\/code> \[(\d+)\]( ⏳)?/gu)].map((m) =>
      m.slice(1)
    ),
    [
      [mapped, '2', ' ⏳'],
      [mapped, '9', undefined],
      [mapped, '10', ' ⏳'],
      [mapped, '13', undefined],
    ]
  );
  const args = scrub.text(
    'command="Meadow", OrchidPhrase="Raven", args={"Marigold":true,"prompt":"Copper"}',
    ctx,
    { args: true }
  );
  assert.match(args, /^command=.*?, [\w]+="[\w]+", args=\{"[\w]+":true,"prompt":"[\w]+"\}$/);
  assert.doesNotMatch(args, /OrchidPhrase|Marigold|Meadow|Raven|Copper/);
});

test(
  'keeps the byte size and dimensions of pictures, and replaces their blurhash',
  { skip: !ffmpeg },
  (t) => {
    const { input, out } = fixture(t);
    const manifest = readJson(input, 'manifest.json');
    const snapshot = readJson(input, 'snapshot.json');
    const formats = { 'image/webp': 'webp', 'image/jpeg': 'mjpeg', 'image/png': 'png' };
    const blurhash = 'LKO2?U%2Tw=w]~RBVZRi};RPxuwH';
    const pictures = Object.entries(formats).map(([mimetype, codec], i) => {
      const { stdout } = spawnSync('ffmpeg', [
        ...['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x48', '-frames:v', '1'],
        ...['-c:v', codec, '-f', codec === 'webp' ? 'webp' : 'image2pipe', '-'],
      ]);
      // Far more padding than one JPEG segment holds.
      const bytes = Buffer.concat([stdout, Buffer.alloc(200_000)]);
      const file = digest(bytes).toString('hex');
      fs.writeFileSync(path.join(input, 'blobs', file), bytes);
      const uri = `mxc://media.example.org/picture_abcdefghijk${i}`;
      manifest.blobIndex[uri.slice(6)] = { file, contentType: mimetype, bytes: bytes.length };
      return event(`$picture${i}`, {
        msgtype: 'm.image',
        body: 'Garden',
        url: uri,
        info: { mimetype, size: bytes.length, w: 64, h: 48, 'xyz.amorgan.blurhash': blurhash },
      });
    });
    snapshot.rooms[ids.room].threadRelations[ids.root].push(...pictures);
    writeJson(input, 'manifest.json', manifest);
    writeJson(input, 'snapshot.json', snapshot);
    anonymize({ in: input, out, seed: 3 });
    const m = readJson(out, 'manifest.json');
    const { threadRelations } = readJson(out, 'snapshot.json').rooms[m.primaryRoomId];
    const clones = Object.values(threadRelations)[0].slice(-pictures.length);
    for (const [i, { content: clone }] of clones.entries()) {
      const { info } = pictures[i].content;
      const bytes = readBlob(out, m, clone.url);
      assert.ok(Math.abs(bytes.length - info.size) <= 1, `${info.mimetype} ${bytes.length}`);
      const probe = spawnSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-'],
        { input: bytes, encoding: 'utf8' }
      );
      assert.equal(probe.stdout.trim(), '64,48', probe.stderr);
      const hash = clone.info['xyz.amorgan.blurhash'];
      assert.equal(hash.length, blurhash.length);
      assert.equal(hash[0], blurhash[0]);
      assert.notEqual(hash, blurhash);
    }
  }
);

test('hides local server, private model tokens and visible integers while retaining parsed numbers', (t) => {
  const { input, out } = fixture(t, {
    extra: {
      body: '31415926 and 69\n37. A list\n🔧 `read_file` [42]\n2029-04-01T11:43:00Z\n```json\n{"someCount":31415926,"extra":0.01}\n```',
      created_at: '2029-04-01T11:43:00Z',
      formatted_body: '<p>31415926</p><ol start="37"><li>69</li></ol>',
      'io.mindroom.ai_run': {
        model: { id: 'gpt-5.2-OrchidInternal-20b-high', provider: 'openai', config: 'Canopy' },
        usage: { input_tokens: 31415926 },
      },
    },
  });
  anonymize({ in: input, out, seed: 45 });
  const m = readJson(out, 'manifest.json');
  const {
    threads: [root],
  } = readJson(out, 'snapshot.json').rooms[m.primaryRoomId];
  const c = root.content;
  assert.notEqual(m.viewerDomain, 'matrix.example.org');
  assert.equal(m.viewerDomain.length, 'matrix.example.org'.length);
  assert.ok(
    [m.userId, m.primaryRoomId, root.sender, ...c['m.mentions'].user_ids].every((id) =>
      id.endsWith(`:${m.viewerDomain}`)
    )
  );
  assert.equal(c['m.mentions'].user_ids.at(-1), `@mindroom_router:${m.viewerDomain}`);
  const { model, usage } = c['io.mindroom.ai_run'];
  assert.equal(model.provider, 'openai');
  assert.match(model.id, /^gpt-\d\.\d-[A-Z][a-z]{5}[A-Z][a-z]{7}-\d{2}[a-z]-[a-z]{4}$/);
  assert.doesNotMatch(JSON.stringify(model), /OrchidInternal|Canopy/i);
  assert.equal(usage.input_tokens, 31415926);
  assert.match(c.body, /^\d{8} [a-z]{3} [69]{2}\n37\. /);
  assert.doesNotMatch(c.body, /31415926|\b69\b/);
  assert.match(c.body, /🔧 `read_file` \[42\]\n/u);
  assert.doesNotMatch(c.body, /2029-04-01T11:43:00Z|31415926/);
  assert.equal(c.created_at, '2029-04-01T11:43:00Z');
  assert.ok(Object.values(JSON.parse(/```json\n([^\n]+)/.exec(c.body)[1])).every(Number.isFinite));
  assert.match(c.formatted_body, /<ol start="37">/);
  assert.doesNotMatch(c.formatted_body, /31415926/);
});

test('scrubs URL path and query content, media suffixes and unknown HTML names', () => {
  const scrub = scrubber(Math.random, 'viewer.example.test');
  const ctx = scrub.context();
  const url = 'https://page.example.test/花園/🪻/a%20b?OrchidProject=林&HiddenFlag#Private';
  const card = scrub.url(url);
  assert.doesNotMatch(decodeURIComponent(card), /花園|🪻|OrchidProject|林|HiddenFlag|Private/u);
  assert.match(card, /%20/);
  const video = new URL(
    scrub.url('https://www.youtube.com/watch?v=InventedABC&t=42s&Secret=stuff')
  );
  assert.match(video.searchParams.get('v'), /^[\w-]{11}$/);
  assert.equal(video.searchParams.get('t'), '42s');
  assert.equal(video.searchParams.has('Secret'), false);
  const mxc = scrub.id('mxc://viewer.example.test/MediaId/花園?Canopy=abc#Secret');
  assert.doesNotMatch(mxc, /花園|Canopy|Secret|viewer\.example\.test/u);
  const html = scrub.html(
    '<orchid-widget flag><p data-orchid-project="Tulip" orchid-flag data-mx-spoiler="Tulip">Example</p></orchid-widget>',
    ctx
  );
  assert.doesNotMatch(html, /orchid-widget|orchid-project|orchid-flag|\bflag\b|Tulip/);
  assert.match(html, /<p[^>]+data-mx-spoiler=/);
});

test('preserves schedule, job and paste contracts and aliases all their cross-references', (t) => {
  const paste = { v: 1, id: 'paste-a1b2c3', chars: 54321, file: 'mindroom-paste-a1b2c3.txt' };
  const marker = `[[mindroom-paste:${JSON.stringify(paste)}]]`;
  const { input, out } = fixture(t, {
    extra: {
      body: `Before ${marker} after`,
      formatted_body: `<p>Before <span data-mindroom-paste-marker="true" data-mindroom-paste-id="${paste.id}" data-mindroom-paste-chars="${paste.chars}" data-mindroom-paste-file="${paste.file}">${marker.replaceAll('"', '&quot;')}</span> after</p>`,
      'io.mindroom.tool_trace': {
        version: 3,
        events: [
          {
            type: 'tool_call_completed',
            tool_name: 'read_file',
            tool_call_id: 'call_abcdef',
            result_preview: JSON.stringify({
              job_id: 'internal_job',
              tool: 'read_file',
              status: 'running',
            }),
            background_job_id: 'internal_job',
          },
        ],
      },
    },
  });
  const s = readJson(input, 'snapshot.json');
  s.initialSync.rooms.join[ids.room].state.events.push({
    type: 'com.mindroom.scheduled.slot',
    state_key: 'v1:abc_defghijklmno',
    room_id: ids.room,
    content: {
      status: 'pending',
      task_id: 's1_abc_defghijklmno_ABC_DEFGHIJKLMNO',
      owner: ids.agent,
      revision: 'revision-private',
      workflow: JSON.stringify({
        schedule_type: 'cron',
        cron_schedule: { minute: '*/15', hour: '9-17', weekday: 'mon-fri' },
        message: 'Orchid',
        description: 'Canopy',
        created_by: ids.reader,
        room_id: ids.room,
        thread_id: ids.root,
        new_thread: false,
      }),
    },
  });
  s.rooms[ids.room].threadRelations[ids.root].push(
    event('$paste-attachment', {
      body: paste.file,
      filename: paste.file,
      msgtype: 'm.file',
      url: ids.attachment,
      'io.mindroom.paste_attachment': {
        version: 1,
        id: paste.id,
        chars: paste.chars,
        file: paste.file,
      },
    })
  );
  writeJson(input, 'snapshot.json', s);
  anonymize({ in: input, out, seed: 25 });
  const m = readJson(out, 'manifest.json');
  const snapshot = readJson(out, 'snapshot.json');
  const room = snapshot.rooms[m.primaryRoomId];
  const root = room.threads[0];
  const slot = snapshot.initialSync.rooms.join[m.primaryRoomId].state.events.at(-1);
  const workflow = JSON.parse(slot.content.workflow);
  assert.equal(slot.state_key, `v1:${slot.content.task_id.slice(3, 19)}`);
  assert.equal(slot.content.status, 'pending');
  assert.equal(workflow.schedule_type, 'cron');
  assert.deepEqual(workflow.cron_schedule, { minute: '*/15', hour: '9-17', weekday: 'mon-fri' });
  assert.equal(workflow.room_id, slot.room_id);
  assert.equal(workflow.created_by, m.userId);
  assert.equal(workflow.thread_id, root.event_id);
  assert.doesNotMatch(slot.content.workflow, /Orchid|Canopy/);
  const attachment = room.threadRelations[root.event_id].at(-1).content;
  const payload = JSON.parse(/\[\[mindroom-paste:(\{.*?\})\]\]/.exec(root.content.body)[1]);
  assert.equal(payload.v, 1);
  assert.equal(payload.chars, paste.chars);
  assert.match(payload.id, /^paste-[\da-f]{6}$/);
  assert.notEqual(payload.id, paste.id);
  assert.equal(payload.id, attachment['io.mindroom.paste_attachment'].id);
  assert.equal(payload.file, `mindroom-${payload.id}.txt`);
  assert.equal(payload.file, attachment['io.mindroom.paste_attachment'].file);
  assert.equal(payload.file, attachment.body);
  assert.equal(payload.file, attachment.filename);
  assert.ok(root.content.formatted_body.includes(`data-mindroom-paste-id="${payload.id}"`));
  assert.ok(root.content.formatted_body.includes(`data-mindroom-paste-file="${payload.file}"`));
  assert.ok(
    root.content.formatted_body
      .replaceAll('&quot;', '"')
      .includes(`[[mindroom-paste:${JSON.stringify(payload)}]]`)
  );
  const trace = root.content['io.mindroom.tool_trace'].events[0];
  assert.deepEqual(JSON.parse(trace.result_preview), {
    job_id: trace.background_job_id,
    tool: 'read_file',
    status: 'running',
  });
});

test('preserves publisher order, subagent metadata and event-ID order at equal timestamps', (t) => {
  const { input, out } = fixture(t);
  const s = readJson(input, 'snapshot.json');
  s.initialSync.device_one_time_keys_count = { signed_curve25519: 0 };
  const root = s.rooms[ids.room].threads[0];
  const originals = [`$zebra-${'t'.repeat(37)}`, '$Alpha-tie', '$beta-tie'];
  const replies = originals.map((id) =>
    event(id, { body: 'Orchid', 'm.relates_to': { rel_type: 'm.thread', event_id: root.event_id } })
  );
  s.rooms[ids.room].threadRelations[ids.root] = replies;
  const liveSids = ['1720000000000-feedba11', '1719999999999-12345678', '1720000000000-feedba10'];
  const frames = liveSids.map((sid, i) => ({
    type: 'io.mindroom.live',
    content: {
      v: 1,
      sid,
      seq: 0,
      reply: originals[i],
      snapshot: {
        md: 'Orchid',
        reasoning: '',
        tools: [],
        status: 'streaming',
        activity: '',
        pending_mid_turn: [{ event_id: ids.root, state: 'steering' }],
      },
    },
  }));
  frames.push({
    type: 'io.mindroom.subagents',
    content: {
      ...frames[0].content,
      run: 'orchid_run',
      meta: {
        source: 'delegate',
        status: 'paused',
        agent: 'writer',
        caller: 'router',
        subagent: 'orchid_run',
        root: 'orchid_run',
        parent: null,
        thread_id: ids.root,
        started_at: 1720000000000,
        ended_at: null,
        caller_tool_call_id: 'call_abcdef',
        interrupted_by_restart: true,
      },
    },
  });
  s.initialSync.rooms.join[ids.room].ephemeral.events.push(...frames);
  writeJson(input, 'snapshot.json', s);
  anonymize({ in: input, out, seed: 25 });
  const { primaryRoomId } = readJson(out, 'manifest.json');
  const clone = readJson(out, 'snapshot.json');
  assert.deepEqual(clone.initialSync.device_one_time_keys_count, { signed_curve25519: 0 });
  const copied = Object.values(clone.rooms[primaryRoomId].threadRelations)[0];
  const order = (items) => items.map((_, i) => i).sort((a, b) => items[a].localeCompare(items[b]));
  assert.deepEqual(order(copied.map((e) => e.event_id)), order(originals));
  assert.equal(copied[0].event_id.length, originals[0].length);
  const live = clone.initialSync.rooms.join[primaryRoomId].ephemeral.events
    .slice(1)
    .map((e) => e.content);
  assert.deepEqual(order(live.slice(0, 3).map((c) => c.sid)), order(liveSids));
  for (const [i, c] of live.slice(0, 3).entries()) {
    assert.match(c.sid, /^\d{13}-[\da-f]{8}$/);
    assert.equal(c.sid.slice(0, 13), liveSids[i].slice(0, 13));
    assert.notEqual(c.sid, liveSids[i]);
    assert.equal(c.reply, copied[i].event_id);
    assert.equal(c.snapshot.pending_mid_turn[0].state, 'steering');
  }
  assert.equal(live[3].sid, live[0].sid);
  assert.equal(live[3].meta.source, 'delegate');
  assert.equal(live[3].meta.status, 'paused');
  assert.equal(live[3].meta.root, live[3].run);
  assert.equal(live[3].meta.subagent, live[3].run);
  assert.equal(live[3].meta.thread_id, clone.rooms[primaryRoomId].threads[0].event_id);
});

test('a live splice still fits after a URL alias changes manuscript length', (t) => {
  const { input, out } = fixture(t);
  const s = readJson(input, 'snapshot.json');
  const c = { v: 1, sid: '1720000000000-1234abcd', seq: 0, reply: ids.root };
  const md = 'www.fig.io/a';
  const frame = (content) => ({ type: 'io.mindroom.live', content });
  s.initialSync.rooms.join[ids.room].ephemeral.events.push(
    frame({ ...c, snapshot: { md, reasoning: '', activity: '', tools: [], status: 'streaming' } }),
    frame({
      ...c,
      seq: 1,
      delta: { md: { at: md.length, del: 0, ins: ' Tulip', len: md.length + 6 } },
    })
  );
  writeJson(input, 'snapshot.json', s);
  anonymize({ in: input, out, seed: 25 });
  const [, snapshot, delta] = readRoom(out).sync.ephemeral.events;
  const clone = snapshot.content.snapshot.md;
  const { at, del, ins, len } = delta.content.delta.md;
  assert.notEqual(clone.length, md.length);
  assert.equal(at, clone.length);
  assert.equal(del, 0);
  assert.equal(clone.length + ins.length, len);
  assert.notEqual(ins, ' Tulip');
});

test('rewrites the same escaped preview URL in plain text, HTML and minute keys', (t) => {
  const url = 'https://preview.example.test/a%20b';
  const { input, out } = fixture(t, {
    extra: {
      body: `${url}#section`,
      formatted_body: `<p><a href="${url}#section">Example</a></p>`,
    },
  });
  writeJson(input, 'previews.json', {
    [`60000_${url}`]: { 'og:title': 'Orchid' },
    [`120000_${url}`]: { 'og:title': 'Canopy' },
  });
  anonymize({ in: input, out, seed: 25 });
  const { body, formatted_body } = readRoom(out).root.content;
  assert.ok(formatted_body.includes(`href="${body}"`));
  const rewrittenUrl = new URL(body);
  rewrittenUrl.hash = '';
  assert.match(rewrittenUrl.pathname, /%20/);
  assert.deepEqual(Object.keys(readJson(out, 'previews.json')), [
    `60000_${rewrittenUrl}`,
    `120000_${rewrittenUrl}`,
  ]);
});

test('keeps inline encrypted media keys, URLs and HTML in lockstep', (t) => {
  const { input, out } = fixture(t);
  const s = readJson(input, 'snapshot.json');
  const c = s.rooms[ids.room].threads[0].content;
  const file =
    s.rooms[ids.room].threads[0].unsigned['m.relations']['m.replace'].content['m.new_content'].file;
  const url = 'mxc://matrix.example.org/inline-media';
  const copy = { ...file, url, mimetype: 'application/octet-stream' };
  c['io.mindroom.inline_media'] = { [url]: copy };
  c.formatted_body = `<p><img src="${url}" alt="Orchid"></p>`;
  const manifest = readJson(input, 'manifest.json');
  manifest.blobIndex[url.slice(6)] = manifest.blobIndex[file.url.slice(6)];
  writeJson(input, 'manifest.json', manifest);
  writeJson(input, 'snapshot.json', s);
  anonymize({ in: input, out, seed: 25 });
  const m = readJson(out, 'manifest.json');
  const cloned = readJson(out, 'snapshot.json').rooms[m.primaryRoomId].threads[0].content;
  const [[mxc, descriptor]] = Object.entries(cloned['io.mindroom.inline_media']);
  assert.ok(mxc.startsWith(`mxc://${m.viewerDomain}/`));
  assert.ok(cloned.formatted_body.includes(`src="${mxc}"`));
  assert.equal(mxc, descriptor.url);
  assert.notEqual(descriptor.key.k, file.key.k);
  assert.equal(digest(readBlob(out, m, mxc)).toString('base64'), descriptor.hashes.sha256);
});

test('a saturated vocabulary still yields close substitutes for numbers and short words', () => {
  const numbers = Array.from({ length: 1000 }, (_, i) => String(i).padStart(3, '0'));
  const alphabet = [...'abcdefghijklmnopqrstuvwxyz'];
  const vocabulary = new Set([
    ...numbers,
    ...alphabet.flatMap((a) => alphabet.flatMap((b) => alphabet.map((c) => a + b + c))),
  ]);
  const report = reportObject();
  const scrub = createTextScrubber(randomFrom(93), vocabulary, 'example.test', report);
  const ctx = scrub.context();
  const rendered = scrub.text(numbers.join(' '), ctx).split(' ');
  for (const [i, number] of numbers.entries()) {
    assert.match(rendered[i], /^\d{3}$/);
    assert.notEqual(rendered[i], number);
    assert.ok(Math.abs(width(number) - width(rendered[i])) <= 326, number);
  }
  assert.ok(report.widths.under0_1px > 700);
  const word = scrub.text('fox', ctx);
  assert.notEqual(word, 'fox');
  assert.ok(Math.abs(width(word) - width('fox')) < 13);
});

test('a 2,000-character word with hundreds of short digit runs retains its width', () => {
  const original =
    Array.from({ length: 499 }, (_, i) => `W${i % 10}m${(i + 3) % 10}`).join('') + 'z483';
  assert.equal(original.length, 2000);
  const scrub = createTextScrubber(
    randomFrom(15),
    new Set([original.toLowerCase()]),
    'example.test',
    reportObject()
  );
  const result = scrub.text(original, scrub.context());
  assert.equal(result.length, original.length);
  assert.notEqual(result, original);
  assert.match(result.slice(-3), /^\d{3}$/);
  assert.notEqual(result.slice(-3), '483');
  const error = Math.abs(width(original) - width(result));
  assert.ok(error < 13, `Inter error: ${error} units`);
});

test('long dash rules stay unchanged and long compound names match width part by part', () => {
  const scrub = scrubber(randomFrom(7), 'orchid.test');
  const rule = '-'.repeat(32);
  assert.equal(scrub.text(rule, scrub.context()), rule);
  const name = 'orchid_canopy_meadow_lantern';
  const result = scrub.text(name, scrub.context());
  assert.match(result, /^[a-z]{6}_[a-z]{6}_[a-z]{6}_[a-z]{7}$/);
  for (const [i, part] of result.split('_').entries()) {
    assert.notEqual(part, name.split('_')[i]);
    assert.ok(Math.abs(width(part) - width(name.split('_')[i])) <= 1);
  }
});

test('combining marks stay marks and variation selectors and joiners are unchanged', () => {
  const scrub = scrubber(randomFrom(61), 'example.test');
  const original = 'La\u0301men\uFE0Fbru\u200Dn\u{E0100}';
  const result = scrub.text(original, scrub.context());
  assert.notEqual(result, original);
  assert.equal(result.length, original.length);
  assert.equal(Buffer.byteLength(result), Buffer.byteLength(original));
  assert.match(result, /^[A-Z][a-z]\p{M}[a-z]{3}\uFE0F[a-z]{3}\u200D[a-z]\u{E0100}$/u);
});

test('the viewer alias depends only on length and stays consistent in visible IDs', () => {
  for (const domain of ['orchid.testxy', 'canopy.testxy', 'x', `${'x'.repeat(63)}.example.test`]) {
    const scrub = scrubber(randomFrom(13), domain);
    const agent = `@mindroom_router:${domain}`;
    const alias = scrub.server(domain);
    assert.equal(alias.length, Math.max(9, domain.length));
    assert.match(alias, /^(?:[a-z]{1,63}\.)+invalid$/);
    if (domain.length === 13) assert.equal(alias, 'viewe.invalid');
    assert.equal(scrub.id(agent), `@mindroom_router:${alias}`);
    assert.equal(scrub.text(agent, scrub.context()), `@mindroom_router:${alias}`);
    assert.equal(new URL(scrub.url(`https://${domain}/a`)).hostname, alias);
    assert.ok(scrub.id(`mxc://${domain}/abc`).startsWith(`mxc://${alias}/`));
  }
});

test('strict cloning treats extra job-handle output as free text', (t) => {
  const job_id = 'job_orchid_012345';
  const handle = (status) =>
    JSON.stringify(
      {
        job_id,
        tool: 'read_file',
        status,
        SecretBranch: { status: 'running', kind: 'CanopyKind', DeepSecret: 'Tulip' },
      },
      null,
      2
    );
  const { input, out } = fixture(t, {
    extra: {
      'io.mindroom.tool_trace': {
        events: [
          {
            type: 'tool_call_completed',
            tool_name: 'read_file',
            background_job_id: job_id,
            result_preview: handle('running'),
            result: handle('PrivateStatus'),
          },
        ],
      },
    },
  });
  const report = anonymize({ in: input, out, seed: 44 });
  assert.deepEqual(report.unknownKeys, []);
  assert.equal(report.rules.key_collisions ?? 0, 0);
  const [trace] = readRoom(out).root.content['io.mindroom.tool_trace'].events;
  const preview = JSON.parse(trace.result_preview);
  const result = JSON.parse(trace.result);
  for (const output of [preview, result]) {
    assert.equal(output.job_id, trace.background_job_id);
    assert.equal(output.tool, 'read_file');
    assert.equal(Object.keys(output).length, 4);
    assert.equal(Object.keys(Object.values(output).at(-1)).length, 3);
  }
  assert.equal(preview.status, 'running');
  assert.match(result.status, /^[A-Z][a-z]{6}[A-Z][a-z]{5}$/);
  assert.doesNotMatch(
    trace.result,
    /PrivateStatus|SecretBranch|CanopyKind|DeepSecret|Tulip|running/
  );
  assert.equal(trace.result_preview.split('\n').length, handle('running').split('\n').length);
});

test('keeps the subagent receipt fields the client reads', (t) => {
  const subagent_id = '0123456789abcdef0123456789abcdef';
  const { input, out } = fixture(t, {
    extra: {
      'io.mindroom.tool_trace': {
        events: [
          {
            type: 'tool_call_completed',
            tool_name: 'run_subagent',
            args_preview:
              'title=Orchid survey, model=orchid@high, minimal=true, background_after=0, SecretFlag=1, task=Count tulips',
            result_preview: JSON.stringify({
              job_id: 'job_orchid_7',
              tool: 'run_subagent',
              status: 'running',
              subagent_id,
              SecretField: 'Tulip',
            }),
          },
          {
            type: 'tool_call_completed',
            tool_name: 'continue_subagent',
            args_preview: `subagent_id=${subagent_id}, model=null, title=***redacted***, message=Tulip`,
            result_preview: 'Tulip',
          },
        ],
      },
    },
  });
  anonymize({ in: input, out, seed: 45 });
  const { primaryRoomId } = readJson(out, 'manifest.json');
  const snapshot = readJson(out, 'snapshot.json');
  const [run, next] =
    snapshot.rooms[primaryRoomId].threads[0].content['io.mindroom.tool_trace'].events;
  assert.match(
    run.args_preview,
    /^title=[^,]{13}, model=[\w./:@+-]{11}, minimal=true, background_after=\d, \w{10}=\d, task=[^,]{12}$/
  );
  const receipt = JSON.parse(run.result_preview);
  assert.deepEqual(Object.keys(receipt).slice(0, 4), ['job_id', 'tool', 'status', 'subagent_id']);
  assert.match(
    next.args_preview,
    /^subagent_id=\w{32}, model=null, title=\*{3}redacted\*{3}, message=\w{5}$/
  );
  assert.equal(next.args_preview.slice(12, 44), receipt.subagent_id);
  assert.notEqual(receipt.subagent_id, subagent_id);
  assert.doesNotMatch(JSON.stringify([run, next]), /orchid|tulip|secret/i);
  const names = () =>
    Object.keys(compareBundles(input, out).differences).filter((kind) =>
      /^(?:argument name|missing field) .*(?:args|result)_preview/.test(kind)
    );
  assert.deepEqual(names(), []);
  run.args_preview = run.args_preview.replace('model=', 'mdole=');
  run.result_preview = run.result_preview.replace('subagent_id', 'subagent_di');
  writeJson(out, 'snapshot.json', snapshot);
  assert.deepEqual(
    names()
      .map((kind) => kind.split(' ')[0])
      .sort(),
    ['argument', 'missing']
  );
});

test('scrubs nested free-form argument numbers without changing their printed length', (t) => {
  const arguments_ = { invoice: 84729651, options: [{ size: -102.75 }, 6.123e-18], count: 0 };
  const { input, out } = fixture(t, {
    extra: { arguments: arguments_, args: { count: 84729651 }, count: 84729651 },
  });
  anonymize({ in: input, out, seed: 4 });
  const { content: c } = readRoom(out).root;
  for (const [source, clone] of [
    [arguments_.invoice, Object.values(c.arguments)[0]],
    [arguments_.options[0].size, Object.values(Object.values(c.arguments)[1][0])[0]],
    [arguments_.options[1], Object.values(c.arguments)[1][1]],
    [arguments_.count, Object.values(c.arguments)[2]],
    [arguments_.invoice, Object.values(c.args)[0]],
  ]) {
    assert.equal(typeof clone, 'number');
    assert.equal(JSON.stringify(clone).length, JSON.stringify(source).length);
    assert.notEqual(clone, source);
  }
  assert.equal(c.count, 84729651);
});

test('scrubs written hexadecimal escapes in prose, code and HTML', () => {
  const scrub = scrubber(randomFrom(7));
  const ctx = scrub.context();
  const escapes = raw`\u0041\u0043 \x41`;
  const body = `${escapes}\n\`\`\`js\n${escapes}\n\`\`\``;
  const html = `<pre><code>${escapes}</code></pre>`;
  for (const [source, clone] of [
    [body, scrub.text(body, ctx)],
    [html, scrub.html(html, ctx)],
  ]) {
    assert.equal(clone.length, source.length);
    assert.match(clone, /\\u[\da-f]{4}\\u[\da-f]{4} \\x[\da-f]{2}/i);
    assert.doesNotMatch(clone, /\\(?:u004[13]|x41)/i);
  }
});

test('scrubs custom URL ports', () => {
  const scrub = scrubber(randomFrom(12));
  const url = 'https://orchid.test:8123/';
  const clone = scrub.url(url);
  assert.equal(clone.length, url.length);
  assert.match(new URL(clone).port, /^\d{4}$/);
  assert.notEqual(new URL(clone).port, '8123');
});

test('strictly clones renderable tool approvals with shared IDs and valid dates', (t) => {
  const approvalId = 'ff83fbe8d70043c98d2caaa534935bca';
  const requestedAt = '2035-05-01T12:13:14.123456+00:00';
  const expiresAt = '2035-05-01T12:18:14.123456+00:00';
  const { input, out } = fixture(t, {
    timelineType: 'io.mindroom.tool_approval',
    extra: {
      msgtype: 'io.mindroom.tool_approval',
      approval_id: approvalId,
      tool_call_id: approvalId,
      tool_name: 'web_search',
      agent_name: 'stargazer',
      arguments: { query: 'meteor showers' },
      explicit_confirmation: true,
      requested_at: requestedAt,
      expires_at: expiresAt,
      status: 'pending',
      approval_scope: {
        id: approvalId,
        entity_name: 'orchid',
        invoking_agent: 'stargazer',
        operation: { tool_name: 'web_search' },
      },
      approval_provenance: {
        kind: 'timed_grant',
        grant_id: approvalId,
        grant_card_event_id: ids.other,
        granted_by: ids.reader,
        granted_at: requestedAt,
        duration_seconds: 300,
        expires_at: expiresAt,
      },
      approval_target: 'scheduled_call',
      scheduled_task_id: 'blossom',
      scheduled_for: expiresAt,
      scheduled_scope_options: ['exact_arguments', 'any_arguments'],
      scheduled_scope: 'exact_arguments',
      full_arguments: { query: 'meteor showers' },
      full_arguments_info: { size: 82 },
      background_run_id: 'tool-job:blossom',
    },
  });
  anonymize({ in: input, out, seed: 41 });
  const room = readRoom(out);
  const { content: c } = room.threads[0];
  assert.equal(c.msgtype, 'io.mindroom.tool_approval');
  assert.notEqual(c.approval_id, approvalId);
  assert.equal(c.approval_id, c.tool_call_id);
  assert.equal(c.approval_id, c.approval_scope.id);
  assert.equal(c.approval_id, c.approval_provenance.grant_id);
  assert.equal(
    c.approval_provenance.grant_card_event_id,
    room.threadRelations[room.threads[0].event_id][0].event_id
  );
  assert.equal(c.tool_name, 'web_search');
  assert.notEqual(c.agent_name, 'stargazer');
  assert.equal(c.status, 'pending');
  assert.equal(c.requested_at, requestedAt);
  assert.equal(c.expires_at, expiresAt);
  assert.equal(c.approval_provenance.granted_at, requestedAt);
  assert.equal(c.approval_provenance.expires_at, expiresAt);
  assert.equal(c.approval_provenance.kind, 'timed_grant');
  assert.equal(c.approval_target, 'scheduled_call');
  assert.equal(c.scheduled_for, expiresAt);
  assert.deepEqual(c.scheduled_scope_options, ['exact_arguments', 'any_arguments']);
  assert.equal(c.scheduled_scope, 'exact_arguments');
  assert.deepEqual(c.full_arguments, c.arguments);
});

test('aliases identical annotation keys across reaction events', (t) => {
  const { input, out, source } = fixture(t);
  const reactions = ['orchid', 'orchid', 'lupine'].map((key, index) =>
    reaction(`$reaction${index}_abcdefghijklmnop`, key)
  );
  source.snapshot.rooms[ids.room].threadRelations[ids.root].push(...reactions);
  writeJson(input, 'snapshot.json', source.snapshot);
  anonymize({ in: input, out, seed: 2 });
  const { replies: relations } = readRoom(out);
  const [first, second, third] = relations.slice(-3).map((ev) => ev.content['m.relates_to'].key);
  assert.notEqual(first, 'orchid');
  assert.equal(first, second);
  assert.notEqual(first, third);
});

test('preserves checked and unchecked task markers in Markdown and HTML list items', () => {
  const scrub = scrubber(randomFrom(42));
  const ctx = scrub.context();
  const body = '- [x] Tulips\n  1. [X] Daffodils\n> * [ ] Orchids';
  const html = '<ul><li>[x] Tulips</li><li><p>[X] Daffodils</p></li><li>[ ] Orchids</li></ul>';
  for (const clone of [scrub.text(body, ctx), scrub.html(html, ctx)]) {
    assert.deepEqual(clone.match(/\[[ xX]\]/g), ['[x]', '[X]', '[ ]']);
    assert.doesNotMatch(clone, /Tulips|Daffodils|Orchids/);
  }
});

test('keeps reasoning segment offsets across explicit default ports and length-changing URLs', (t) => {
  const first = '🌼 https://orchid.test:443/a\n';
  const second = 'www.fig.io/b\n';
  const last = 'Tulip';
  const text = first + second + last;
  const segments = [0, first.length, first.length + second.length].map((start, after_tool) => ({
    start,
    after_tool,
  }));
  const { input, out, source } = fixture(t, {
    extra: { 'io.mindroom.reasoning': { text, segments } },
  });
  const live = { v: 1, sid: '1720000000000-1234abcd', seq: 0, reply: ids.root };
  const frames = source.snapshot.initialSync.rooms.join[ids.room].ephemeral.events;
  frames.push(
    {
      type: 'io.mindroom.live',
      content: { ...live, snapshot: { reasoning: first + second, segments: segments.slice(0, 2) } },
    },
    {
      type: 'io.mindroom.live',
      content: {
        ...live,
        seq: 1,
        delta: {
          reasoning: { at: text.length - last.length, del: 0, ins: last, len: text.length },
          segments,
        },
      },
    }
  );
  writeJson(input, 'snapshot.json', source.snapshot);
  anonymize({ in: input, out, seed: 3 });
  const { root, sync } = readRoom(out);
  const final = root.content['io.mindroom.reasoning'];
  const [, liveStart, liveEnd] = sync.ephemeral.events;
  const initial = liveStart.content.snapshot;
  const delta = liveEnd.content.delta;
  const { at, del, ins, len } = delta.reasoning;
  const materialized = initial.reasoning.slice(0, at) + ins + initial.reasoning.slice(at + del);
  assert.equal(materialized.length, len);
  assert.equal(materialized, final.text);
  const lines = final.text.split('\n');
  assert.match(lines[0], /:443\//);
  assert.equal(lines[0].length + 1, first.length);
  const starts = [0, lines[0].length + 1, lines[0].length + lines[1].length + 2];
  assert.deepEqual(
    final.segments.map(({ start }) => start),
    starts
  );
  assert.deepEqual(
    initial.segments.map(({ start }) => start),
    starts.slice(0, 2)
  );
  assert.deepEqual(delta.segments, final.segments);
});

test('constructs numeric argument aliases without retaining the source mantissa', () => {
  const numbers = [
    12.6378,
    1.23456789,
    -0.0000012345678901234567,
    Number('1.2345678901234567e234'),
  ];
  for (let seed = 1; seed <= 20; seed++) {
    const scrub = scrubber(randomFrom(seed));
    for (const number of numbers) {
      const original = String(number);
      const clone = JSON.stringify(scrub.number(number));
      assert.equal(clone.replace(/\d/g, '#'), original.replace(/\d/g, '#'));
      const padding = /^-?0\.0*/.exec(original)?.[0].length ?? 0;
      for (let i = padding; i < original.length; i++)
        if (/\d/.test(original[i]))
          assert.notEqual(clone[i], original[i], `${original} -> ${clone}`);
    }
  }
});

test('scrubs large rounded argument numbers without leaking or throwing', () => {
  const scrub = scrubber(randomFrom(8));
  for (const number of [1735689600000000000, 100000000000000000000]) {
    const alias = scrub.number(number);
    assert.notEqual(alias, number);
    assert.match(String(alias), new RegExp(`^\\d{${String(number).length}}$`));
    assert.notEqual(String(alias).replace(/0+$/, ''), String(number).replace(/0+$/, ''));
  }
  for (const number of [0, Number.MIN_VALUE, Number.MAX_VALUE]) {
    const alias = scrub.number(number);
    assert.ok(Number.isFinite(alias));
    assert.notEqual(alias, number);
  }
});

test('uses a source-independent numeric fallback when every draw overflows', () => {
  const scrub = scrubber(() => 0.99999);
  assert.equal(scrub.number(1.23456e234), 0);
});

test('only retains versions in complete public model names', () => {
  const scrub = scrubber(randomFrom(36));
  for (const [name, shape] of [
    ['azure/gpt-4o-2026-09-17', /^azure\/gpt-4o-20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d)$/],
    ['claude-opus-4-20260917', /^claude-opus-4-20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d)$/],
    [
      'gemini-2.5-pro-preview-09-17',
      /^gemini-2\.5-pro-preview-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d)$/,
    ],
  ]) {
    const clone = scrub.model(name, scrub.context());
    assert.match(clone, shape);
    assert.notEqual(clone, name);
  }
  for (const name of ['gpt-4o-42', 'gpt-4o-client-4819']) {
    const clone = scrub.model(name, scrub.context());
    assert.equal(clone.length, name.length);
    assert.match(clone, /^gpt-\d[a-z]-/);
    assert.doesNotMatch(clone, /4o|42|client|4819/);
  }
});

test('keeps the specialized approval layout while scrubbing contact data', (t) => {
  const { input, out, source } = fixture(t);
  const args = {
    action: 'accept',
    contact_id: 'marigold',
    party: 'primrose',
    reason: 'columbine',
    invoice: 'crocus',
  };
  const room = source.snapshot.rooms[ids.room];
  room.threadRelations[ids.root].push(
    ...['contacts_write', 'edit_egress_service', 'orchid_tool'].map((tool_name, i) =>
      event(`$layout${i}`, {
        tool_name,
        arguments: args,
        full_arguments: args,
        argument_labels: { contact_id: 'marigold' },
        args_preview: 'command=orchid, path=tulip',
      })
    )
  );
  writeJson(input, 'snapshot.json', source.snapshot);
  anonymize({ in: input, out, seed: 4 });
  const { replies: relations } = readRoom(out);
  const [contact, egress, other] = relations.slice(-3).map(({ content }) => content);
  assert.equal(contact.tool_name, 'contacts_write');
  assert.equal(egress.tool_name, 'edit_egress_service');
  assert.notEqual(other.tool_name, 'orchid_tool');
  assert.equal(contact.arguments.action, 'accept');
  assert.equal(contact.full_arguments.action, 'accept');
  assert.notEqual(egress.arguments.action, 'accept');
  assert.deepEqual(Object.keys(contact.arguments).slice(0, 4), [
    'action',
    'contact_id',
    'party',
    'reason',
  ]);
  assert.equal(contact.argument_labels.contact_id, contact.arguments.contact_id);
  assert.doesNotMatch(JSON.stringify(contact), /marigold|primrose|columbine|crocus|invoice/);
  assert.match(contact.args_preview, /^command=[a-z]+, path=[a-z]+$/);
});

test('keeps reaction aliases injective and reserves stop reactions', (t) => {
  const { input, out, source } = fixture(t);
  const keys = [
    ...[...'😀😃😄😁😆😅😂🙂🙃😉😊😋😎🤩😍🥳🦊🐱🐻🐼🐨🦁🐸🐵🦄🐙🦋🍀🌵🌻🌼🍅🍉🍎🍐🍒🍓🚀🛸💎🎈🎉'],
    '🛑',
    '⏹',
    '⏹️',
  ];
  const reactions = keys.map((key, i) => reaction(`$emoji${i}`, key));
  source.snapshot.rooms[ids.room].threadRelations[ids.root].push(...reactions);
  writeJson(input, 'snapshot.json', source.snapshot);
  anonymize({ in: input, out, seed: 2 });
  const { replies: relations } = readRoom(out);
  const aliases = relations.slice(-keys.length).map((ev) => ev.content['m.relates_to'].key);
  assert.equal(new Set(aliases).size, keys.length);
  for (const alias of aliases.slice(0, -3)) assert.match(alias, /^\p{Extended_Pictographic}+$/u);
  assert.deepEqual(aliases.slice(-3), keys.slice(-3));
});

test('keeps media before the encrypted sidecar in the clone blob index', (t) => {
  const {
    input,
    out,
    source: { manifest },
  } = fixture(t);
  const sidecar = ids.sidecar.slice(6);
  const entry = manifest.blobIndex[sidecar];
  delete manifest.blobIndex[sidecar];
  manifest.blobIndex[sidecar] = entry;
  writeJson(input, 'manifest.json', manifest);
  anonymize({ in: input, out, seed: 4 });
  const { identifiers, differences } = compareBundles(input, out);
  assert.equal(identifiers.conflicts, 0);
  assert.ok(!Object.keys(differences).some((key) => key.startsWith('blob decryption')));
});

test('re-encrypts inline images registered only in a hydrated sidecar', { skip: !ffmpeg }, (t) => {
  const { input, out, key, iv, source } = fixture(t);
  const { manifest, snapshot } = source;
  const uri = 'mxc://media.example.org/hydrated-inline';
  const png = readBlob(input, manifest, ids.png);
  const store = (plain, uri) => {
    const bytes = seal(plain, key, iv);
    const hash = digest(bytes);
    fs.writeFileSync(path.join(input, 'blobs', hash.toString('hex')), bytes);
    manifest.blobIndex[uri.slice(6)] = {
      file: hash.toString('hex'),
      bytes: bytes.length,
      contentType: 'application/octet-stream',
    };
    return hash.toString('base64');
  };
  const file = snapshot.rooms[ids.room].messagesTail[0].content['m.new_content'].file;
  const previousHash = file.hashes.sha256;
  const image = {
    ...file,
    url: uri,
    mimetype: 'image/png',
    size: png.length,
    hashes: { sha256: store(png, uri) },
  };
  const sidecar = {
    formatted_body: `<p><img src="${uri}"></p>`,
    'io.mindroom.inline_media': { [uri]: image },
  };
  const hash = store(JSON.stringify(sidecar), ids.sidecar);
  writeJson(input, 'manifest.json', manifest);
  fs.writeFileSync(
    path.join(input, 'snapshot.json'),
    JSON.stringify(snapshot).replaceAll(previousHash, hash)
  );
  anonymize({ in: input, out, seed: 4 });
  const cloned = readJson(out, 'manifest.json');
  const edit = readJson(out, 'snapshot.json').rooms[cloned.primaryRoomId].messagesTail[0];
  const open = (descriptor) => {
    const bytes = readBlob(out, cloned, descriptor.url);
    assert.equal(digest(bytes).toString('base64'), descriptor.hashes.sha256);
    return unseal(bytes, descriptor);
  };
  const content = JSON.parse(open(edit.content['m.new_content'].file));
  const [descriptor] = Object.values(content['io.mindroom.inline_media']);
  assert.notEqual(descriptor.key.k, image.key.k);
  assert.ok(open(descriptor).subarray(0, 8).equals(png.subarray(0, 8)));
});

test('Unicode message links share one alias with their canonical preview keys', (t) => {
  const url = 'https://orchid.test:443/café/花園?q=紫色';
  const { input, out } = fixture(t, {
    extra: { body: `${url}#花`, formatted_body: `<a href="${url}">Orchid</a>` },
  });
  writeJson(input, 'previews.json', { [`60000_${new URL(url).href}`]: { 'og:title': 'Orchid' } });
  anonymize({ in: input, out, seed: 4 });
  const { content: c } = readRoom(out).root;
  const body = new URL(c.body);
  body.hash = '';
  assert.equal(body.href, new URL(/href="([^"]+)"/.exec(c.formatted_body)[1]).href);
  assert.ok(Object.hasOwn(readJson(out, 'previews.json'), `60000_${body.href}`));
  assert.equal(c.body.length, url.length + 2);
});

test('short and internationalized aliases keep their width, previews, and favicons', (t) => {
  const url = 'https://münchen.de/straße';
  const canonical = new URL(url).href;
  const short = 'https://ab.co/x';
  const body = `City guide: ${url}\nShort guide: ${short}\nwww.aster.com/x`;
  const punycodeOnly = 'https://xn--caf-dma.fr/';
  const { input, out } = fixture(t, {
    extra: {
      body,
      formatted_body: `<a href="${canonical}">${url}</a> <a href="${punycodeOnly}">Café</a>`,
    },
  });
  writeJson(input, 'previews.json', {
    [`60000_${canonical}`]: { 'og:title': 'City guide' },
    [`60000_${short}`]: { 'og:title': 'Short guide' },
  });
  anonymize({ in: input, out, seed: 4 });
  const { content: c } = readRoom(out).root;
  const [, bare] = c.body.match(/\n(www\.\S+)$/);
  assert.equal(find(bare, { defaultProtocol: 'https' })[0]?.href, `https://${bare}`);
  const [internationalAlias, shortAlias] = c.body.match(/https:\/\/\S+/g);
  const previews = readJson(out, 'previews.json');
  for (const [written, original] of [
    [internationalAlias, url],
    [shortAlias, short],
  ]) {
    assert.equal(written.length, original.length);
    const alias = new URL(written);
    assert.match(alias.hostname, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.zz$/);
    assert.ok(Object.hasOwn(previews, `60000_${alias.href}`));
  }
  assert.equal(wrappedLines(c.body, 340), wrappedLines(body, 340));
  const [first, second] = [...c.formatted_body.matchAll(/href="([^"]+)"/g)].map(
    (m) => new URL(m[1])
  );
  assert.equal(new URL(internationalAlias).href, first.href);
  assert.equal(second.hostname.length, new URL(punycodeOnly).hostname.length);
});

test('separates explicit and bare www aliases without losing previews', (t) => {
  const url = 'https://www.例子.公司/abc';
  const canonical = new URL(url).href;
  const body = `Read the guide: ${url}`;
  const { input, out } = fixture(t, { extra: { body: `${body}\n${url.slice(8)}` } });
  writeJson(input, 'previews.json', {
    [`60000_${canonical}`]: { 'og:title': 'Guide' },
    [`${new URL(canonical).origin}/favicon.ico`]: { 'og:image': ids.png },
  });
  anonymize({ in: input, out, seed: 8 });
  const { content } = readRoom(out).root;
  const [line, bare] = content.body.split('\n');
  assert.equal(line.length, body.length);
  assert.equal(wrappedLines(line, 340), 1);
  const explicit = new URL(messageLinks(line, false)[0]);
  const implicit = new URL(find(bare, { defaultProtocol: 'https' })[0].href);
  assert.match(explicit.hostname, /\.zz$/);
  assert.match(implicit.hostname, /\.example\.com$/);
  const previews = readJson(out, 'previews.json');
  for (const alias of [explicit, implicit]) {
    assert.ok(lookupPreviewKey(previews, alias.href, 60_000));
    assert.ok(lookupPreviewKey(previews, `${alias.origin}/favicon.ico`));
  }
  const previewDifferences = () =>
    Object.keys(compareBundles(input, out).differences).filter((key) =>
      /(?:^preview (?:missing|wrong)| previews(?:$|\.))/.test(key)
    );
  assert.deepEqual(previewDifferences(), []);
  const file = path.join(out, 'previews.json');
  const bareIcon = `${implicit.origin}/favicon.ico`;
  const { [bareIcon]: icon, ...missing } = previews;
  fs.writeFileSync(file, JSON.stringify(missing));
  assert.ok(previewDifferences().some((key) => key.startsWith('preview missing')));
  fs.writeFileSync(file, JSON.stringify({ ...previews, [bareIcon]: { 'og:title': 'Wrong' } }));
  assert.ok(previewDifferences().some((key) => key.startsWith('preview wrong')));
  fs.writeFileSync(
    file,
    JSON.stringify({ ...previews, 'https://www.extra.example.com/favicon.ico': icon })
  );
  assert.ok(previewDifferences().includes('extra field previews'));
});

test('keeps apostrophes and balanced parentheses inside shared preview URLs', (t) => {
  const urls = [
    "https://orchid.test/wiki/O'Canary",
    'https://github.com/a/b',
    'https://x.test/a_(b)',
    'https://map.test/guide',
  ];
  const [apostrophe, markdown, balanced, wrapped] = urls;
  const { input, out, source } = fixture(t, {
    extra: {
      body: `${apostrophe} [Name](${markdown})'s code ${balanced} (${wrapped})`,
      formatted_body: undefined,
      format: undefined,
    },
  });
  const room = source.snapshot.rooms[ids.room];
  room.threadRelations[ids.root].push(
    event('$anchor', {
      formatted_body: urls
        .map((url) => `<a href='${url.replace("'", '&#39;')}'>Name</a>`)
        .join(' '),
    })
  );
  writeJson(input, 'snapshot.json', source.snapshot);
  writeJson(
    input,
    'previews.json',
    Object.fromEntries(urls.map((url) => [`60000_${url}`, { 'og:title': 'Guide' }]))
  );
  anonymize({ in: input, out, seed: 8 });
  const { primaryRoomId } = readJson(out, 'manifest.json');
  const clone = readJson(out, 'snapshot.json').rooms[primaryRoomId];
  const aliases = messageLinks(clone.threads[0].content.body, false);
  const anchors = messageLinks(
    Object.values(clone.threadRelations)[0].at(-1).content.formatted_body,
    true
  );
  assert.deepEqual(aliases, anchors);
  assert.match(aliases[0], /'/);
  assert.match(aliases[2], /\([^)]*\)$/);
  const previews = readJson(out, 'previews.json');
  for (const alias of aliases) assert.ok(lookupPreviewKey(previews, alias, 60_000));
});

test('keeps values that the app matches across events', (t) => {
  const { input, out, source } = fixture(t);
  const { snapshot } = source;
  const slot = 'rAnd0mSlot000007';
  const task = `s1_${slot}_xAnd0mSlot000001`;
  const graph = {
    nodes: [
      { id: 'first_bed', label: 'Orchid', status: 'waiting', waiting_on: 'approval' },
      { id: 'second_bed', label: 'Tulip', status: 'queued' },
    ],
    edges: [{ from: 'first_bed', to: 'second_bed', count: 1 }],
  };
  const join = snapshot.initialSync.rooms.join[ids.room];
  join.state.events.push(
    { type: 'm.room.create', state_key: '', content: { type: 'm.space' } },
    { type: 'io.mindroom.thread_mode', state_key: '', content: { mode: 'mixed' } },
    {
      type: 'com.mindroom.thread.tags',
      state_key: ids.root,
      content: { tags: { orchids: { set_at: '2035-05-01T12:13:14Z', note: 'Tulip' } } },
    },
    {
      type: 'com.mindroom.thread.tags',
      state_key: JSON.stringify([ids.root, 'orchids']),
      content: {},
    }
  );
  join.ephemeral.events[0].content[ids.root]['m.read'][ids.reader].thread_id = 'main';
  join.ephemeral.events.push({
    type: 'io.mindroom.workflow',
    content: { v: 1, run: execution, sid: '1720000000000-1234abcd', seq: 0, snapshot: graph },
  });
  const question = {
    question_text: 'Copper Lantern',
    options: { '🌙': 'Lantern', 1: 'Lantern', '🔧': 'Orchid', 2: 'Orchid' },
    option_labels: { '🌙': 'Copper', 1: 'Copper', '🔧': 'Tulip', 2: 'Tulip' },
    recommended_key: '🌙',
  };
  snapshot.rooms[ids.room].threadRelations[ids.root].push(
    event('$Question_abcdefghijklmnop', {
      msgtype: 'm.text',
      body: 'Copper Lantern\n\n1. 🌙 Copper\n2. 🔧 Tulip',
      'io.mindroom.interactive': question,
      'io.mindroom.ai_run': { status: 'approval_pending' },
      'io.mindroom.skill_review': { changes: { 'orchid-care': 'updated' } },
      'io.mindroom.thread_snooze': { event: 'ended' },
      'io.mindroom.scheduled_task_id': task,
    }),
    reaction('$Answer_abcdefghijklmnop', '🌙'),
    event('$Picture_abcdefghijklmnop', {
      msgtype: 'm.image',
      body: 'garden.png',
      url: ids.attachment,
      info: { thumbnail_url: ids.png, thumbnail_info: { mimetype: 'image/png', size: 7 } },
    })
  );
  writeJson(input, 'snapshot.json', snapshot);
  anonymize({ in: input, out, seed: 3 });
  const manifest = readJson(out, 'manifest.json');
  const { sync, replies } = readRoom(out);
  const [create, mode, legacyTags, tombstone] = sync.state.events.slice(-4);
  assert.equal(create.content.type, 'm.space');
  assert.equal(mode.content.mode, 'mixed');
  const [tag] = Object.keys(legacyTags.content.tags);
  assert.notEqual(tag, 'orchids');
  assert.equal(legacyTags.content.tags[tag].set_at, '2035-05-01T12:13:14Z');
  assert.notEqual(legacyTags.content.tags[tag].note, 'Tulip');
  assert.equal(JSON.parse(tombstone.state_key)[1], tag);
  const [receipt] = Object.values(sync.ephemeral.events[0].content);
  assert.equal(receipt['m.read'][manifest.userId].thread_id, 'main');
  const [asked, answer, picture] = replies.slice(-3);
  const {
    options,
    option_labels: labels,
    recommended_key,
  } = asked.content['io.mindroom.interactive'];
  const { key } = answer.content['m.relates_to'];
  assert.notEqual(key, '🌙');
  assert.deepEqual(Object.keys(options), ['1', '2', key, '🔧']);
  assert.deepEqual(Object.keys(labels), ['1', '2', key, '🔧']);
  assert.equal(recommended_key, key);
  // The app replaces the written options by a card only when both read the same.
  assert.ok(asked.content.body.endsWith(`1. ${key} ${labels[1]}\n2. 🔧 ${labels[2]}`));
  assert.equal(asked.content['io.mindroom.ai_run'].status, 'approval_pending');
  const { changes } = asked.content['io.mindroom.skill_review'];
  assert.deepEqual(Object.values(changes), ['updated']);
  assert.equal(changes['orchid-care'], undefined);
  assert.equal(asked.content['io.mindroom.thread_snooze'].event, 'ended');
  const { nodes, edges } = sync.ephemeral.events.at(-1).content.snapshot;
  assert.deepEqual([nodes[0].status, nodes[0].waiting_on], ['waiting', 'approval']);
  assert.deepEqual([edges[0].from, edges[0].to], [nodes[0].id, nodes[1].id]);
  assert.notEqual(nodes[0].id, 'first_bed');
  const scheduled = sync.state.events.find((ev) => ev.type === 'com.mindroom.scheduled.slot');
  assert.equal(asked.content['io.mindroom.scheduled_task_id'], scheduled.content.scheduled_task_id);
  const { info } = picture.content;
  assert.equal(info.thumbnail_info.size, readBlob(out, manifest, info.thumbnail_url).length);
});

test('replaces what people chose even when the app source has the same word', (t) => {
  const { input, out, base, source } = fixture(t, { extra: { pin: { code: 5550143872 } } });
  const { snapshot, manifest } = source;
  // Each of these words is a literal somewhere in src/app.
  const chosen = ['sakura', 'gregory', 'private', 'personal'];
  const answers = { phone: 5550143872, budget: 84250, category: 'personal', address: ['gregory'] };
  const canvas = {
    version: 1,
    canvas_event_id: ids.other,
    canvas_revision_event_id: ids.root,
    agent_user_id: ids.agent,
    data: answers,
  };
  const written = `{"address":["gregory"],"budget":84250,"category":"personal","phone":5550143872}`;
  const run = { run: execution, node: 'ask' };
  manifest.primaryRoomName = 'sakura';
  snapshot.initialSync.rooms.join[ids.room].state.events.push({
    type: 'com.mindroom.thread.tags',
    state_key: ids.root,
    content: {
      tags: {
        snoozed: { data: { until: '2035-05-01T12:13:14Z', alice: 'approved', floor: 84250 } },
      },
    },
  });
  snapshot.rooms[ids.room].threadRelations[ids.root].push(
    event('$Asked_abcdefghijklmnop', {
      msgtype: 'm.notice',
      body: 'Copper',
      'io.mindroom.workflow_question': {
        ...run,
        question_id: 'q1',
        text: 'Copper',
        options: ['gregory', 'private'],
        status: 'answered',
        answer: 'gregory',
      },
    }),
    {
      ...event('$Chose_abcdefghijklmnop', { ...run, option: 'gregory' }),
      type: 'io.mindroom.workflow_answer',
    },
    event('$Form_abcdefghijklmnop', {
      msgtype: 'm.text',
      body: `${ids.agent} Canvas response (${ids.other}, revision ${ids.root}): Submitted\n${written}`,
      'io.mindroom.canvas_response': canvas,
    }),
    event('$Trace_abcdefghijklmnop', {
      msgtype: 'm.text',
      body: '⏰ Snooze ended: Copper',
      'io.mindroom.tool_trace': {
        version: 2,
        events: [{ type: 'tool_call_completed', tool_name: 'read_file', result_preview: 'sakura' }],
      },
    })
  );
  writeJson(input, 'snapshot.json', snapshot);
  writeJson(input, 'manifest.json', manifest);
  assert.throws(() => anonymize({ in: input, out, seed: 3 }), /Unknown schema keys/);
  const accepted = path.join(base, 'accepted');
  anonymize({ in: input, out: accepted, seed: 3, allowUnknown: true });
  const text = ['manifest.json', 'snapshot.json']
    .map((file) => fs.readFileSync(path.join(accepted, file), 'utf8'))
    .join('\n');
  for (const word of [...chosen, 'phone', 'budget', 'alice', 'approved', '5550143872', '84250'])
    assert.ok(!text.includes(word), word);
  const { sync, replies } = readRoom(accepted);
  const [asked, , form, trace] = replies.slice(-4);
  const question = asked.content['io.mindroom.workflow_question'];
  assert.equal(question.status, 'answered');
  assert.equal(question.answer, question.options[0]);
  assert.match(trace.content.body, /^⏰ Snooze ended: (?!Copper)\S+$/);
  const { snoozed } = sync.state.events.at(-1).content.tags;
  assert.equal(snoozed.data.until, '2035-05-01T12:13:14Z');
  // The app draws a receipt only when the text repeats the answers, with their names in order.
  const answer = form.content['io.mindroom.canvas_response'];
  const names = Object.keys(answer.data).sort();
  const json = JSON.stringify(Object.fromEntries(names.map((name) => [name, answer.data[name]])));
  assert.equal(
    form.content.body,
    `${answer.agent_user_id} Canvas response (${answer.canvas_event_id}, revision ${answer.canvas_revision_event_id}): Submitted\n${json}`
  );
  assert.equal(names.length, 4);
});

test('scrubs the declared type of a file that was not captured', (t) => {
  const { input, out, source } = fixture(t);
  source.snapshot.rooms[ids.room].threadRelations[ids.root].push(
    event('$Odd_abcdefghijklmnop', {
      msgtype: 'm.file',
      body: 'Moonlight.dat',
      url: 'mxc://media.example.org/odd_abcdefghijklmnop',
      info: { mimetype: 'application/Orchid Canopy', size: 12 },
    })
  );
  writeJson(input, 'snapshot.json', source.snapshot);
  anonymize({ in: input, out, seed: 3 });
  assert.doesNotMatch(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'), /Orchid|Canopy/i);
});

test('accepts namespaced names and the state of a canvas, and scrubs their values', (t) => {
  const { input, out } = fixture(t, {
    extra: {
      'io.mindroom.future_feature': { title: 'Copper Lantern' },
      waiting_on: 'Orchid',
      json: '{"gregory":"Copper"}',
      inputs: '{"category":"personal","budget":84250}',
    },
  });
  const report = anonymize({ in: input, out, seed: 3 });
  assert.deepEqual(report.unknownKeys, []);
  const text = fs.readFileSync(path.join(out, 'snapshot.json'), 'utf8');
  assert.match(text, /"io\.mindroom\.future_feature":\{"title":"/);
  assert.doesNotMatch(text, /Copper|Orchid|gregory|personal|84250/i);
});

test('handles malformed markers, inherited entity names, and many numeric hosts', () => {
  const scrub = scrubber(randomFrom(8));
  const text = (value) => scrub.text(value, scrub.context());
  const marker = '[[MINDROOM-PASTE:{orchid}]]';
  assert.equal(text(marker).length, marker.length);
  assert.doesNotMatch(text(marker), /orchid/i);
  const name = 'Mindroom-Paste-ABCDEF.txt';
  assert.match(text(name), /^Mindroom-\w{5}-\w{6}\.txt$/);
  assert.notEqual(text(name), name);
  const entity = '<p>&constructor; &valueOf;</p>';
  assert.equal(scrub.html(entity, scrub.context()).length, entity.length);
  for (const header of ['stateDiagram-v2', 'sankey-beta', 'xychart-beta'])
    assert.match(text(`\`\`\`mermaid\n${header}\n\`\`\``), new RegExp(`\n${header}\n`));
  const hosts = Array.from({ length: 300 }, (_, i) => `10.0.${i >> 8}.${i & 255}`);
  const v6 = Array.from({ length: 300 }, (_, i) => `[fd00::${i.toString(16)}]`);
  const aliases = [...hosts, ...v6].map((host) => new URL(scrub.url(`http://${host}/`)).host);
  assert.equal(new Set(aliases).size, 600);
});

test('writes the same Ogg and WebM stand-ins for the same seed', { skip: !ffmpeg }, (t) => {
  const { input, base, source } = fixture(t);
  source.snapshot.rooms[ids.room].threadRelations[ids.root].push(
    ...['audio/ogg', 'video/webm'].map((mimetype, i) =>
      event(`$Media${i}_abcdefghijklmnop`, {
        msgtype: mimetype.startsWith('audio') ? 'm.audio' : 'm.video',
        body: 'Moonlight',
        url: `mxc://media.example.org/media${i}_abcdefghijklmnop`,
        info: { mimetype, size: 900, duration: 200, w: 16, h: 16 },
      })
    )
  );
  writeJson(input, 'snapshot.json', source.snapshot);
  const [first, second] = ['first', 'second'].map((name) => {
    anonymize({ in: input, out: path.join(base, name), seed: 3 });
    return readJson(path.join(base, name), 'manifest.json').blobIndex;
  });
  assert.equal(Object.values(first).filter((v) => /ogg|webm/.test(v.contentType)).length, 2);
  assert.deepEqual(first, second);
});

test('no syntax lets a planted word or number through', () => {
  const secrets = ['quorble', 'Zorblax', '739154', '花園', 'merger-Plan_7'];
  const shapes = [
    ...[
      '<a href="¤">¤</a>',
      `<a href={base + '/¤/¤'} class="x">`,
      '<a href="x"title="¤">',
      '<¤ ¤="¤">',
    ],
    ...[
      '<div class="a"{{¤}}>',
      '<p style="color:¤" class="¤ language-¤">',
      '<input value="¤">',
      '</¤>',
    ],
    ...[
      '<b>Code:</b> ¤. Keep',
      '<li value="¤">[x] ¤',
      '<!-- ¤ -->',
      '<style>.¤{color:¤}</style>',
      '&¤;',
    ],
    ...['<span data-mindroom-paste-file="¤.pdf" data-mindroom-paste-id="¤">', '<br ¤>', '<p/¤>'],
    ...[
      '[[mindroom-paste:{"id":"¤","file":"¤ mindroom-paste-abcdef.txt"}]]',
      '[[mindroom-paste:{¤}]]',
    ],
    ...[
      '`pin` ¤. Go',
      '`¤`',
      '¤. Enter',
      '> ¤) x',
      '- [ ] ¤',
      '![¤](¤ "¤")',
      '| ¤ | ¤ |',
      '# ¤',
      ':¤:',
    ],
    ...[
      '```¤\n¤. ¤\n```',
      '~~~js title=¤\nconst ¤ = "¤";\n~~~',
      '$\\text{¤}$',
      '$¤$',
      '\\¤',
      '/¤',
      '¤=¤',
    ],
    ...['<code class="language-json">{"¤":"¤"}</code>', '{"pin":"¤. go","¤":{"¤":["¤"]}}', '"¤"'],
    ...[
      '🔧 `¤` [1]',
      '🔧 <code>¤</code> [2] ¤',
      'Reactive trigger context: trigger=¤, source=¤, ¤=¤',
    ],
    ...['<untrusted_event_data>\n{"kind":"¤","¤":1}\n</untrusted_event_data>', 'Snooze ended: ¤'],
    ...[
      'https://¤.example.io/¤?¤=¤#¤',
      'https://¤:¤@example.com/%20¤',
      'www.¤.com/¤',
      'mailto:¤@¤.io',
    ],
    ...['mxc://¤.io/¤', '@¤:¤.io', '#¤:¤.io', '¤/¤#12', 'https://github.com/¤/¤/blob/¤/¤.ts'],
  ];
  const random = randomFrom(29);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const vocabulary = new Set();
  collectWords(secrets, vocabulary);
  const scrub = createTextScrubber(random, vocabulary, 'example.test', reportObject());
  for (let i = 0; i < 4000; i++) {
    const source = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
      pick(shapes).replaceAll('¤', () => pick(secrets))
    ).join(pick(['', ' ', '\n', '\n\n', '**', '`', '"', '> ']));
    const context = scrub.context();
    for (const [kind, clone] of Object.entries({
      text: scrub.text(source, context),
      html: scrub.html(source, context),
      json: scrub.text(JSON.stringify({ [source]: source }), context),
      args: scrub.text(`path=${source}, ${source}`, context, { args: true }),
    }))
      assert.doesNotMatch(
        clone,
        /quorble|zorblax|739154|花園|merger|plan_7/iu,
        `${kind}: ${source}`
      );
  }
});

test('scrubs state keys and file names that only resemble a known format', (t) => {
  const { input, out, source } = fixture(t);
  source.snapshot.initialSync.rooms.join[ids.room].state.events.push({
    type: 'com.mindroom.scheduled.slot',
    state_key: 'v1:PinkGiraffe',
    content: { task_id: 's1_PinkGiraffe', scheduled_task_id: 'v1:rAnd0mSlot000007_PinkGiraffe' },
  });
  writeJson(input, 'snapshot.json', source.snapshot);
  anonymize({ in: input, out, seed: 3 });
  assert.doesNotMatch(JSON.stringify(readRoom(out).sync.state.events.at(-1)), /Pink|Giraffe/i);
});
