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

const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const WORD = /[\p{L}\p{N}\p{M}]+/gu;
const LETTERS = /^\p{L}{4,}$/u;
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
/** Text runs and attribute values, without tag and attribute names. */
const withoutMarkup = (html) =>
  html.replace(/<[^>]*>/g, (tag) => ` ${(tag.match(/"[^"]*"|'[^']*'/g) ?? []).join(' ')} `);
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
  const entry = bundle.manifest.blobIndex[mxc.slice('mxc://'.length)];
  if (!entry) return null;
  return { ...entry, data: fs.readFileSync(path.join(bundle.dir, 'blobs', entry.file)) };
}

/** Decrypt an attachment and check the hash the event declares for it. */
function openAttachment(blob, file) {
  if (!file?.key) return blob.data;
  const hash = crypto.createHash('sha256').update(blob.data).digest('base64').replace(/=+$/, '');
  if (hash !== file.hashes.sha256.replace(/=+$/, '')) throw new Error('attachment hash mismatch');
  const decipher = crypto.createDecipheriv(
    'aes-256-ctr',
    Buffer.from(file.key.k, 'base64url'),
    Buffer.from(file.iv, 'base64')
  );
  return Buffer.concat([decipher.update(blob.data), decipher.final()]);
}

function probeMedia(blob, dir) {
  if (!/^(?:image|video|audio)\//.test(blob.contentType)) return null;
  try {
    const out = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,codec_name,width,height:format=duration',
        '-of',
        'json',
        path.join(dir, 'blobs', blob.file),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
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

/** Compare two bundles field by field. Returns numbers and JSON paths only, plus the private `kept` audit list. */
export function compareBundles(sourceDir, cloneDir) {
  const source = loadBundle(sourceDir);
  const clone = loadBundle(cloneDir);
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
  const countField = (side, where) => fields[side].set(where, (fields[side].get(where) ?? 0) + 1);

  const compareWords = (a, b, where) => {
    const left = a.match(WORD) ?? [];
    const right = b.match(WORD) ?? [];
    // Keys and hashes are one random token, whose letters and symbols fall differently.
    if (left.length !== right.length && /\s/.test(a)) differ('word count', where);
    let run = 0;
    left.forEach((word, i) => {
      if (!LETTERS.test(word)) return;
      words.source += 1;
      vocabulary.add(word.toLowerCase());
      if (word === right[i]) {
        words.keptSamePlace += 1;
        run += 1;
        words.longestRun = Math.max(words.longestRun, run);
        if (run === 3) words.runs3 += 1;
        const entry = `${where}\t${word}`;
        kept.set(entry, (kept.get(entry) ?? 0) + 1);
      } else run = 0;
    });
    right.forEach((word, i) => {
      if (LETTERS.test(word) && word !== left[i]) cloneWords.push(word.toLowerCase());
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
    compareWords(isHtml ? withoutMarkup(a) : a, isHtml ? withoutMarkup(b) : b, where);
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

  const compareSidecar = (a, b, where) => {
    const [left, right] = [a, b].map((content, i) => {
      const bundle = i === 0 ? source : clone;
      const blob = readBlob(bundle, content.file?.url ?? content.url);
      try {
        return blob && JSON.parse(openAttachment(blob, content.file).toString('utf8'));
      } catch {
        return undefined; // A damaged file counts as missing.
      }
    });
    if (!left && !right) return;
    if (!left || !right) differ('sidecar missing', where);
    else {
      totals.sidecars += 1;
      compare(left, right, 'sidecar');
    }
  };

  function compare(a, b, where) {
    totals.values += 1;
    countField('source', where);
    if (b !== undefined) countField('clone', where);
    if (typeOf(a) !== typeOf(b)) {
      differ('type', where);
      return;
    }
    if (Array.isArray(a)) {
      if (a.length !== b.length) differ('array length', where);
      a.forEach((item, i) => i < b.length && compare(item, b[i], `${where}[]`));
    } else if (isRecord(a)) {
      // The anonymizer keeps key order, so keys that hold content (IDs, answers) still pair up by position.
      const left = Object.keys(a);
      const right = Object.keys(b);
      totals.keys += left.length;
      if (left.length !== right.length) differ('key count', where);
      left.forEach((key, i) => {
        if (right[i] === undefined) return;
        if (key !== right[i]) {
          totals.renamedKeys += 1;
          compareStrings(key, right[i], `${where}.*key`);
        }
        const contentKey = key !== right[i] || /^[@!$#[]|:\/\//.test(key);
        compare(a[key], b[right[i]], `${where}.${contentKey ? '*' : key}`);
      });
      if (isRecord(a['io.mindroom.long_text']) && (a.file?.url || a.url))
        compareSidecar(a, b, where);
    } else if (typeof a === 'string') compareStrings(a, b, where);
    else {
      totals.numbers += 1;
      if (a !== b) differ('value', where);
    }
  }

  compare(source.snapshot, clone.snapshot, 'snapshot');
  compare(source.live, clone.live, 'live');
  compare(source.previews, clone.previews, 'previews');

  const media = { compared: 0, missingInBoth: 0, sameBytes: 0, byteRatio: [Infinity, 0] };
  for (const [mxc, { b, where }] of attachments) {
    const left = readBlob(source, mxc);
    const right = readBlob(clone, b);
    if (!left && !right) media.missingInBoth += 1;
    else if (!left || !right) differ('blob missing', where);
    else {
      media.compared += 1;
      if (left.file === right.file) media.sameBytes += 1;
      if (left.contentType !== right.contentType) differ('blob type', where);
      const ratio = right.bytes / left.bytes;
      media.byteRatio = [Math.min(media.byteRatio[0], ratio), Math.max(media.byteRatio[1], ratio)];
      const probes = [probeMedia(left, sourceDir), probeMedia(right, cloneDir)].map((p) =>
        JSON.stringify(p)
      );
      if (probes[0] !== probes[1]) differ('media shape', where);
    }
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
      sourceWordsElsewhere: cloneWords.filter((word) => vocabulary.has(word)).length,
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
    });
  }
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2));
