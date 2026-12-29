#!/usr/bin/env node
// @ts-check
// One TSV row per spec file from Playwright JSON reports (`--reporter=json`).
//
// Usage:
//   node scripts/e2e-results-tsv.mjs <report.json>...
//   node scripts/e2e-results-tsv.mjs --manifest <manifest.tsv>
//   node scripts/e2e-results-tsv.mjs --completed-manifest <manifest.tsv>
//
// A manifest (written by scripts/e2e-suite.sh) has one line per spec run: spec path, report path,
// log path, server (preview or dev), exit code, load average at its start. A run that left no
// report, or a nonzero runner exit with no failing tests, counts as one failure.
//
// Columns: spec (relative to e2e/), passed (on the first attempt), failed (on every attempt),
// skipped, first error (message line and spec location), flaky (passed on a retry), seconds (all
// attempts together), server, load (the machine's 1-minute load average when the spec started),
// skipped (no service). A skip counts in the last column instead of `skipped` when its reason says
// the run lacks something the test needs (see `lacksService`): a service such as the call service
// or a deployment, a fixture, an account or a setting. Other skips (another browser's test, a
// measurement that cannot work in a theme) stay in `skipped`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * @typedef {{ message?: string; location?: { file: string; line: number } }} ReportError
 * @typedef {{ status: string; duration: number; error?: ReportError; errors?: ReportError[] }} TestResult
 * @typedef {{ type: string; description?: string }} Annotation
 * @typedef {{ status: string; results: TestResult[]; annotations?: Annotation[] }} ReportTest
 * @typedef {{ file: string; line: number; tests: ReportTest[] }} ReportSpec
 * @typedef {{ file?: string; specs?: ReportSpec[]; suites?: ReportSuite[] }} ReportSuite
 * @typedef {{ suites?: ReportSuite[]; errors?: ReportError[] }} Report
 * @typedef {{ passed: number; failed: number; skipped: number; noService: number; flaky: number; ms: number; error: string; server: string; load: string }} Row
 */

// eslint-disable-next-line no-control-regex
const ansi = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** @param {string} text */
const oneLine = (text) =>
  (
    text
      .replace(ansi, '')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  )
    .replace(/\t/g, ' ')
    .slice(0, 300);

/** @param {string} file */
const specName = (file) => file.replace(/^(\.\/)?e2e\//, '');

/** @param {{ file: string; line: number }} location */
const describeLocation = (location) =>
  `${specName(location.file.replace(/^.*?\/e2e\//, 'e2e/'))}:${location.line}`;

/** @param {ReportError | undefined} error */
const describeError = (error) => {
  if (!error) return '';
  const message = oneLine(error.message ?? '');
  return error.location ? `${message} (${describeLocation(error.location)})` : message;
};

/**
 * A test timeout has no location of its own; the action it interrupted comes as a later error.
 * @param {ReportError[]} errors
 */
const describeErrors = (errors) => {
  const [first, ...rest] = errors;
  const interrupted = first && !first.location && rest.find((error) => error.location);
  if (!interrupted || !interrupted.location) return describeError(first);
  const action = oneLine(interrupted.message ?? '')
    .replace(/^Error: /, '')
    .split(':')[0];
  return `${oneLine(first.message ?? '')} in ${action} (${describeLocation(interrupted.location)})`;
};

/**
 * Whether a skip reason names something the run did not provide: a script that starts a service
 * (`needs scripts/e2e-rtc.sh`), an environment variable (`Set E2E_COMPUTER_FIXTURE ...`,
 * `E2E_USERNAME / E2E_PASSWORD not set`), a homeserver, a MindRoom checkout, credentials or
 * accounts, a deployed or hosted app, or something required or not installed.
 * @param {string} reason
 */
const lacksService = (reason) =>
  /\bscripts\/\S+/.test(reason) ||
  /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(reason) ||
  /\b(homeserver|checkout|credentials|accounts?|deployed|hosted|required|not installed)\b/i.test(
    reason
  );

/** @param {ReportTest} test */
const skippedForService = (test) =>
  (test.annotations ?? []).some(
    (annotation) => annotation.type === 'skip' && lacksService(annotation.description ?? '')
  );

/** @returns {Row} */
const emptyRow = (server = '') => ({
  passed: 0,
  failed: 0,
  skipped: 0,
  noService: 0,
  flaky: 0,
  ms: 0,
  error: '',
  server,
  load: '',
});

/** @type {Map<string, Row>} */
const rows = new Map();

/**
 * @param {string} spec
 * @param {string} server
 */
const rowFor = (spec, server) => {
  const existing = rows.get(spec);
  if (existing) return existing;
  const row = emptyRow(server);
  rows.set(spec, row);
  return row;
};

/**
 * @param {ReportSuite} suite
 * @param {(spec: ReportSpec) => void} visit
 */
const walk = (suite, visit) => {
  suite.specs?.forEach(visit);
  suite.suites?.forEach((child) => walk(child, visit));
};

/**
 * @param {Report} report
 * @param {(file: string) => Row} findRow
 */
const addReport = (report, findRow) => {
  report.suites?.forEach((suite) =>
    walk(suite, (spec) => {
      const row = findRow(spec.file);
      spec.tests.forEach((test) => {
        row.ms += test.results.reduce((sum, result) => sum + result.duration, 0);
        if (test.status === 'skipped' && skippedForService(test)) row.noService += 1;
        else if (test.status === 'skipped') row.skipped += 1;
        else if (test.status === 'flaky') row.flaky += 1;
        else if (test.status === 'expected') row.passed += 1;
        else row.failed += 1;
        if (test.status === 'unexpected' && !row.error) {
          const failure = test.results.find((result) => result.error || result.errors?.length);
          const errors = failure?.errors?.length ? failure.errors : [failure?.error];
          row.error = describeErrors(errors.filter((error) => error !== undefined));
          row.error ||= failure?.status ?? '';
        }
      });
    })
  );
};

/** @param {string} logPath */
const lastLogError = (logPath) => {
  if (!logPath || !existsSync(logPath)) return 'no Playwright report and no log';
  const lines = readFileSync(logPath, 'utf8').replace(ansi, '').split('\n');
  const line = lines.reverse().find((entry) => /error|failed|refused|timed? ?out/i.test(entry));
  return `no Playwright report: ${oneLine(line ?? lines.find((entry) => entry.trim()) ?? '')}`;
};

/**
 * A report a killed run cut short is not JSON; it counts as one failure instead of ending the table.
 * @param {string} reportPath
 * @param {(file: string) => Row} findRow
 */
const readReport = (reportPath, findRow) => {
  try {
    /** @type {Report} */
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    const outside = report.errors?.[0];
    addReport(report, findRow);
    return { outside };
  } catch (error) {
    const row = findRow(reportPath);
    row.failed += 1;
    row.error ||= `invalid Playwright report: ${oneLine(String(error))}`;
  }
};

const args = process.argv.slice(2);
const completedOnly = args[0] === '--completed-manifest';
// A display reader may stop early (`| head`), but resume needs the whole manifest.
process.stdout.on('error', (error) => {
  if (completedOnly || !('code' in error && error.code === 'EPIPE')) throw error;
});
if (args[0] === '--manifest' || completedOnly) {
  const manifest = readFileSync(args[1], 'utf8').split('\n').filter(Boolean);
  const completed = manifest.filter((line) => {
    const [spec, reportPath, logPath, server = '', exitCode = '', load = ''] = line.split('\t');
    const row = completedOnly ? emptyRow(server) : rowFor(specName(spec), server);
    const report =
      reportPath && existsSync(reportPath) ? readReport(reportPath, () => row) : undefined;
    row.load = load;
    // A reported test failure is a completed result, even if the runner also failed.
    const outside = report?.outside;
    const noTests = row.passed + row.failed + row.flaky + row.skipped + row.noService === 0;
    const runnerFailed = exitCode !== '' && exitCode !== '0';
    const retryable =
      !report || noTests || (row.failed === 0 && (outside !== undefined || runnerFailed));
    if (!completedOnly) {
      if (outside) row.error ||= describeError(outside);
      if (retryable) {
        row.failed ||= 1;
        row.error ||=
          runnerFailed && !noTests
            ? `exit code ${exitCode}: ${lastLogError(logPath).replace(/^no Playwright report: /, '')}`
            : lastLogError(logPath);
      }
    }
    return !retryable;
  });
  if (completedOnly) {
    // A regular file can accept a short write; resume must write every byte or fail.
    writeFileSync(1, Buffer.from(completed.map((line) => `${line}\n`).join('')));
  }
} else {
  args.forEach((reportPath) => {
    const outside = readReport(reportPath, (file) => rowFor(specName(file), ''))?.outside;
    if (outside) {
      const row = rowFor('(run)', '');
      row.failed = 1;
      row.error ||= describeError(outside);
    }
  });
}

const header = [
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
];
const lines = [...rows.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([spec, row]) =>
    [spec, row.passed, row.failed, row.skipped, row.error, row.flaky, Math.round(row.ms / 1000)]
      .concat(row.server, row.load, row.noService)
      .join('\t')
  );
if (!completedOnly) process.stdout.write(`${[header.join('\t'), ...lines].join('\n')}\n`);
