import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { compareBundles, wrappedLines } from './fidelity.mjs';

const ROOM = '!garden:example.org';
const ffprobe = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

function encrypt(json) {
  const key = crypto.randomBytes(32);
  const iv = Buffer.concat([crypto.randomBytes(8), Buffer.alloc(8)]);
  const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
  const data = Buffer.concat([
    cipher.update(Buffer.isBuffer(json) ? json : JSON.stringify(json)),
    cipher.final(),
  ]);
  const sha256 = crypto.createHash('sha256').update(data).digest('base64').replace(/=+$/, '');
  return {
    data,
    file: { iv: iv.toString('base64'), key: { k: key.toString('base64url') }, hashes: { sha256 } },
  };
}

/** Write a one-reply bundle whose long text sits in an encrypted sidecar. */
function writeBundle(
  t,
  { id, mediaId, body, html, sidecarBody, ts = 1000, previewUrl, extra, reactions = [] }
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fidelity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'blobs'));
  const { data, file } = encrypt({ body: sidecarBody });
  const hash = crypto.createHash('sha256').update(data).digest('hex');
  fs.writeFileSync(path.join(dir, 'blobs', hash), data);
  const content = {
    msgtype: 'm.file',
    body,
    formatted_body: html,
    file: { url: `mxc://example.org/${mediaId}`, ...file },
    'io.mindroom.long_text': { version: 2 },
    ...extra,
  };
  const event = { event_id: id, type: 'm.room.message', origin_server_ts: ts, content };
  const snapshot = {
    rooms: {
      [ROOM]: {
        threads: [event],
        threadRelations: {
          [id]: [
            event,
            ...reactions.map((key, i) => ({
              event_id: `${id}_${i}`,
              type: 'm.reaction',
              content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: id, key } },
            })),
          ],
        },
      },
    },
  };
  const blobIndex = {
    [`example.org/${mediaId}`]: {
      file: hash,
      contentType: 'application/octet-stream',
      bytes: data.length,
    },
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ blobIndex }));
  fs.writeFileSync(path.join(dir, 'snapshot.json'), JSON.stringify(snapshot));
  fs.writeFileSync(
    path.join(dir, 'previews.json'),
    JSON.stringify({ [previewUrl]: { 'og:title': 'Tulip' } })
  );
  return dir;
}

const SOURCE = {
  id: '$tulips',
  mediaId: 'aaaa',
  body: 'Water the tulips\nbefore noon',
  html: '<p>Water the <a href="https://garden.example/a">tulips</a></p>',
  sidecarBody: 'Water every tulip slowly',
  previewUrl: 'https://garden.example/a',
};
const CLONE = {
  id: '$quartz',
  mediaId: 'bbbb',
  body: 'Wreat lna vbtzdq\nqclwta sxnh',
  html: '<p>Wreat lna <a href="https://qfhzcn.invalid/x">vbtzdq</a></p>',
  sidecarBody: 'Wreat unowr vbtzd qxzfhj',
  previewUrl: 'https://qfhzcn.invalid/x',
};

test('a clone with the same shape has no differences, and its sidecar is compared too', (t) => {
  const report = compareBundles(writeBundle(t, SOURCE), writeBundle(t, CLONE));
  assert.deepEqual(report.differences, {});
  assert.equal(report.totals.sidecars, 2);
  assert.deepEqual(report.identifiers, { mapped: 3, conflicts: 0, unchanged: 1 });
  assert.deepEqual(
    report.kept.filter(([entry]) =>
      /body\t(?:water|every|tulips?|slowly|before|noon)$/i.test(entry)
    ),
    []
  );
});

test('lost structure, changed times and surviving words are reported', (t) => {
  const source = writeBundle(t, SOURCE);
  const clone = writeBundle(t, {
    ...CLONE,
    ts: 1001,
    body: 'Water the tulips before noon',
    html: '<p>Wreat lna vbtzdq</p>',
    sidecarBody: 'Water every tulip slowly',
  });
  const report = compareBundles(source, clone);
  const kinds = Object.keys(report.differences).join('\n');
  assert.match(kinds, /line count .*\.body/);
  assert.match(kinds, /html tags .*formatted_body/);
  assert.match(kinds, /value .*origin_server_ts/);
  assert.ok(report.words.runs3 >= 1);
  assert.ok(report.kept.some(([entry]) => entry === 'sidecar.body\ttulip'));
});

test('one source identifier with two aliases is a conflict', (t) => {
  const source = writeBundle(t, SOURCE);
  const clone = writeBundle(t, CLONE);
  const file = path.join(clone, 'snapshot.json');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  snapshot.rooms[ROOM].threads[0].event_id = '$marble';
  fs.writeFileSync(file, JSON.stringify(snapshot));
  assert.ok(compareBundles(source, clone).identifiers.conflicts >= 1);
});

test('wrapping breaks at spaces and inside words wider than the column', () => {
  assert.equal(wrappedLines('short', 340), 1);
  assert.equal(wrappedLines('one\ntwo', 340), 2);
  assert.equal(wrappedLines('word '.repeat(40), 340), wrappedLines('owrd '.repeat(40), 340));
  assert.ok(wrappedLines('m'.repeat(100), 340) > 4);
});

test('checks manifest, stable and renamed map keys, protocol enums and every surviving token privately', (t) => {
  const source = writeBundle(t, { ...SOURCE, body: 'Ash 31415926 Orc2' });
  const clone = writeBundle(t, { ...CLONE, body: '31415926 ASH 2Orc' });
  for (const [dir, roomId, status, durationMs] of [
    [source, ROOM, 'pending', 123],
    [clone, '!alias:example.org', 'running', 789],
  ]) {
    const manifestPath = path.join(dir, 'manifest.json');
    const snapshotPath = path.join(dir, 'snapshot.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    manifest.primaryRoomId = roomId;
    manifest.durationMs = durationMs;
    snapshot.rooms[ROOM]['SecretPrivateField'] = { body: 'Ash 31415926' };
    snapshot.rooms[ROOM].threads[0].content['io.mindroom.stream_status'] = status;
    snapshot.rooms[roomId] = snapshot.rooms[ROOM];
    if (roomId !== ROOM) delete snapshot.rooms[ROOM];
    snapshot.initialSync = { rooms: { join: { [ROOM]: {} } } };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
  }
  const report = compareBundles(source, clone);
  assert.equal(report.differences['value manifest.durationMs'], 1);
  assert.ok(
    Object.keys(report.differences).some(
      (k) => k.startsWith('protocol enum ') && k.endsWith('.io.mindroom.stream_status')
    )
  );
  assert.ok(report.identifiers.conflicts >= 1);
  for (const token of ['31415926', 'ASH', 'Orc', '2', 'SecretPrivateField'])
    assert.ok(
      report.kept.some(([entry]) => entry.endsWith(`\t${token}`)),
      token
    );
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./fidelity.mjs', import.meta.url)),
      '--source',
      source,
      '--clone',
      clone,
    ],
    { encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(
    result.stdout,
    /SecretPrivateField|31415926|\bASH\b|example\.org|pending|running/
  );
});

test(
  'measures encrypted attachments using verified plaintext and reports invalid descriptors',
  { skip: !ffprobe },
  (t) => {
    const source = writeBundle(t, SOURCE);
    const clone = writeBundle(t, CLONE);
    const plain = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQZsAAAAASUVORK5CYII=',
      'base64'
    );
    for (const [i, dir] of [source, clone].entries()) {
      const manifestPath = path.join(dir, 'manifest.json');
      const snapshotPath = path.join(dir, 'snapshot.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
      const mxc = `mxc://example.org/media${i}`;
      const { data, file } = encrypt(plain);
      const hash = crypto.createHash('sha256').update(data).digest('hex');
      fs.writeFileSync(path.join(dir, 'blobs', hash), data);
      Object.assign(manifest.blobIndex, {
        [mxc.slice(6)]: { file: hash, contentType: 'application/octet-stream', bytes: data.length },
      });
      snapshot.rooms[ROOM].threads.push({
        content: {
          msgtype: 'm.image',
          file: { ...file, url: mxc },
          info: { mimetype: 'image/png' },
        },
      });
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
    }
    const report = compareBundles(source, clone);
    assert.equal(report.media.sameBytes, 1);
    assert.equal(report.media.probed, 1);
    const file = path.join(clone, 'snapshot.json');
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    snapshot.rooms[ROOM].threads[1].content.file.hashes.sha256 = 'bad';
    fs.writeFileSync(file, JSON.stringify(snapshot));
    assert.ok(
      Object.keys(compareBundles(source, clone).differences).some((k) =>
        k.startsWith('blob decryption ')
      )
    );
  }
);

test('audits surviving long numeric arguments but not protocol quantities', (t) => {
  const extra = {
    arguments: { invoice: [84729651] },
    full_arguments: { size: 25174362 },
    info: { size: 93261485 },
  };
  const report = compareBundles(
    writeBundle(t, { ...SOURCE, extra }),
    writeBundle(t, { ...CLONE, extra })
  );
  const kept = report.kept.map(([entry]) => entry.split('\t').at(-1));
  assert.ok(kept.includes('84729651'));
  assert.ok(kept.includes('25174362'));
  assert.ok(!kept.includes('93261485'));
});

test('reports surviving private model versions and dates', (t) => {
  const extra = {
    'io.mindroom.ai_run': { model: { id: 'gpt-4o-42', config: 'azure/gpt-4o-2026-09-17' } },
  };
  const report = compareBundles(
    writeBundle(t, { ...SOURCE, extra }),
    writeBundle(t, { ...CLONE, extra })
  );
  const kept = report.kept.map(([entry]) => entry.split('\t').at(-1));
  assert.ok(kept.includes('42'));
  assert.ok(kept.includes('2026'));
});

test('reports reaction groups that merge across aliases', (t) => {
  const source = writeBundle(t, { ...SOURCE, reactions: ['🐱', '🐱', '🐼'] });
  const clone = writeBundle(t, { ...CLONE, reactions: ['🐰', '🐰', '🐰'] });
  assert.equal(compareBundles(source, clone).differences['reaction groups snapshot'], 1);
});

test('reports a message link that lost its minute-keyed preview', (t) => {
  const source = writeBundle(t, {
    ...SOURCE,
    body: SOURCE.previewUrl,
    previewUrl: `0_${SOURCE.previewUrl}`,
  });
  const clone = writeBundle(t, {
    ...CLONE,
    body: CLONE.previewUrl,
    previewUrl: `60000_${CLONE.previewUrl}`,
  });
  assert.equal(
    compareBundles(source, clone).differences[
      'preview missing snapshot.rooms.*.threads[].content.body'
    ],
    1
  );
});

test('a word that exactly fills its last line pushes the next word down', () => {
  // A character without a known width counts as 16 px, so 90 of them fill two 720 px lines.
  assert.equal(wrappedLines('\u6f22'.repeat(90), 720), 2);
  assert.equal(wrappedLines(`${'\u6f22'.repeat(90)} a`, 720), 3);
});
