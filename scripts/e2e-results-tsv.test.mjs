// Run with `node --test scripts/e2e-results-tsv.test.mjs` (the `script-tests` recipe does).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'e2e-results-tsv.mjs');
const dir = mkdtempSync(path.join(tmpdir(), 'e2e-results-tsv-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const write = (name, content) => {
  const file = path.join(dir, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
};

const result = (status, duration, errors = []) => ({ status, duration, errors, error: errors[0] });
const spec = (file, tests) => ({ file, line: 1, tests });

// One spec file with a pass, a flaky test, a skip, and a test timeout that interrupted a click.
const mixedReport = write('mixed.json', {
  suites: [
    {
      file: 'live/mixed.spec.ts',
      specs: [
        spec('live/mixed.spec.ts', [{ status: 'expected', results: [result('passed', 1000)] }]),
      ],
      suites: [
        {
          specs: [
            spec('live/mixed.spec.ts', [
              { status: 'flaky', results: [result('failed', 2000), result('passed', 1500)] },
              { status: 'skipped', results: [result('skipped', 0)] },
              {
                status: 'unexpected',
                results: [
                  result('timedOut', 60000, [
                    { message: '\u001b[31mTest timeout of 60000ms exceeded.\u001b[39m' },
                    {
                      message: 'Error: locator.click: Test timeout of 60000ms exceeded.\nCall log:',
                      location: { file: '/tmp/x/slot-3/e2e/live/mixed.spec.ts', line: 42 },
                    },
                  ]),
                ],
              },
            ]),
          ],
        },
      ],
    },
  ],
});

const output = (args) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
  });
  assert.equal(status, 0, stderr);
  return stdout;
};

const run = (args) => {
  const [header, ...rows] = output(args).replace(/\n$/, '').split('\n');
  return { header: header.split('\t'), rows: rows.map((row) => row.split('\t')) };
};

test('counts first-attempt passes, flaky tests, skips and failures per spec file', () => {
  const { header, rows } = run([mixedReport]);
  assert.deepEqual(header, [
    'spec',
    'passed',
    'failed',
    'skipped',
    'first error',
    'flaky',
    'seconds',
    'server',
    'load',
    'skipped (no service)',
  ]);
  assert.deepEqual(rows, [
    [
      'live/mixed.spec.ts',
      '1',
      '1',
      '1',
      'Test timeout of 60000ms exceeded. in locator.click (live/mixed.spec.ts:42)',
      '1',
      '65',
      '',
      '',
      '0',
    ],
  ]);
});

test('a manifest row without a report, or with a cut-off report, counts as one failure', () => {
  const log = write(
    'missing.log',
    'e2e-slot 3: snapshot\nError: listen EADDRINUSE: 127.0.0.1:4303\n'
  );
  const truncated = write('truncated.json', '{"suites": [');
  const manifest = write(
    'manifest.tsv',
    [
      ['e2e/live/mixed.spec.ts', mixedReport, '', 'preview', '1', '12.5'],
      ['e2e/missing.spec.ts', path.join(dir, 'none.json'), log, 'preview', '1', '80'],
      ['e2e/truncated.spec.ts', truncated, '', 'dev', '1', '3'],
    ]
      .map((cells) => cells.join('\t'))
      .join('\n')
  );
  const { rows } = run(['--manifest', manifest]);
  const bySpec = Object.fromEntries(rows.map((row) => [row[0], row]));

  assert.deepEqual(bySpec['live/mixed.spec.ts'].slice(1, 4), ['1', '1', '1']);
  assert.equal(bySpec['live/mixed.spec.ts'][8], '12.5');
  assert.deepEqual(bySpec['missing.spec.ts'].slice(1, 5), [
    '0',
    '1',
    '0',
    'no Playwright report: Error: listen EADDRINUSE: 127.0.0.1:4303',
  ]);
  assert.deepEqual(bySpec['truncated.spec.ts'].slice(1, 3), ['0', '1']);
  assert.match(bySpec['truncated.spec.ts'][4], /^invalid Playwright report: SyntaxError/);
  assert.equal(bySpec['truncated.spec.ts'][7], 'dev');
  assert.equal(
    output(['--completed-manifest', manifest]),
    `e2e/live/mixed.spec.ts\t${mixedReport}\t\tpreview\t1\t12.5\n`
  );
});

const skippedBecause = (type, description) => ({
  status: 'skipped',
  annotations: [{ type, description }],
  results: [result('skipped', 0)],
});

test('a passing report still records a failed slot runner and can be retried', () => {
  const report = write('passed.json', {
    suites: [{ specs: [spec('live/pass.spec.ts', [{ status: 'expected', results: [] }])] }],
  });
  const log = write('cleanup.log', 'e2e-slot 3: teardown failed, slot is still reserved\n');
  const manifest = write(
    'cleanup.tsv',
    ['e2e/live/pass.spec.ts', report, log, 'preview', '1'].join('\t')
  );
  const { rows } = run(['--manifest', manifest]);
  assert.deepEqual(rows[0].slice(1, 3), ['1', '1']);
  assert.match(rows[0][4], /exit code 1.*still reserved/);
  assert.equal(output(['--completed-manifest', manifest]), '');
});

test('skips for a missing service get their own column, other skips stay in skipped', () => {
  const report = write('skips.json', {
    suites: [
      {
        specs: [
          spec('lane-c/calls.spec.ts', [
            skippedBecause('skip', 'needs scripts/e2e-rtc.sh and its homeserver setting'),
            skippedBecause(
              'skip',
              'Set E2E_COMPUTER_FIXTURE to the isolated local gateway fixture JSON.'
            ),
            skippedBecause('skip', 'Hosted SSO shell is not available on the local docker stack.'),
            skippedBecause('skip', 'Only WebKit hosts IndexedDB in a networking process'),
            skippedBecause('skip', "Silver's rim is too close to its background to measure"),
            // Only a skip's own reason counts, not another annotation of the test.
            skippedBecause('issue', 'E2E_SECOND_USERNAME'),
            { status: 'skipped', results: [result('skipped', 0)] },
          ]),
        ],
      },
    ],
  });
  const { rows } = run([report]);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual([row[0], row[3], row[9]], ['lane-c/calls.spec.ts', '4', '3']);
});
