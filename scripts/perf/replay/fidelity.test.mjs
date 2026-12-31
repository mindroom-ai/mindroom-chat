import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { compareBundles, wrappedLines } from './fidelity.mjs';

const ROOM = '!garden:example.org';

function encrypt(json) {
  const key = crypto.randomBytes(32);
  const iv = Buffer.concat([crypto.randomBytes(8), Buffer.alloc(8)]);
  const cipher = crypto.createCipheriv('aes-256-ctr', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(json)), cipher.final()]);
  const sha256 = crypto.createHash('sha256').update(data).digest('base64').replace(/=+$/, '');
  return {
    data,
    file: { iv: iv.toString('base64'), key: { k: key.toString('base64url') }, hashes: { sha256 } },
  };
}

/** Write a one-reply bundle whose long text sits in an encrypted sidecar. */
function writeBundle(t, { id, mediaId, body, html, sidecarBody, ts = 1000, previewUrl }) {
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
  };
  const event = { event_id: id, type: 'm.room.message', origin_server_ts: ts, content };
  const snapshot = { rooms: { [ROOM]: { threads: [event], threadRelations: { [id]: [event] } } } };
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
  assert.deepEqual(report.identifiers, { mapped: 2, conflicts: 0, unchanged: 0 });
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
