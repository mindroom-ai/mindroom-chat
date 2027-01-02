import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = (name) =>
  parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const [ci, contract, retry] = ['ci', 'agent-contract', 'retry-spot-interrupted'].map(workflow);
const upstream = 'mindroom-ai/mindroom-chat';
const repo = `github.repository == '${upstream}'`;
const sameRepoPr =
  "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)";
const fold = (expression) => expression.replace(/\s+/g, ' ');
const assertBlockingStep = (step) => assert.equal(step['continue-on-error'] ?? false, false);
const awsLabels = (pool) => `fromJSON('["self-hosted", "linux", "x64", "${pool}"]')`;
const routing = (guards, tier) =>
  `\${{ ${guards} && (github.run_attempt == '1' && ${awsLabels(`aws-${tier}vcpu-spot`)} || ${awsLabels(`aws-${tier}vcpu`)}) || 'ubuntu-24.04' }}`;

test('automatic Android releases publish internally before promoting the same tag to production', () => {
  const { android, 'android-production': production } = workflow('release').jobs;
  assert.ok(production, 'expected an automatic production job');
  assert.equal(android.needs, 'release');
  assert.deepEqual(production.needs, ['release', 'android']);
  for (const [job, track] of [
    [android, 'internal'],
    [production, 'production'],
  ]) {
    assert.equal(
      fold(job.if),
      "needs.release.outputs.tag != '' && vars.ANDROID_PLAY_PUBLISH == 'true'"
    );
    assert.equal(job.uses, './.github/workflows/android.yml');
    assert.deepEqual(job.with, { tag: '${{ needs.release.outputs.tag }}', track });
  }

  const { steps } = workflow('android').jobs.release;
  const promote = steps.findIndex((step) => step.id === 'promote');
  const notPromoted = "steps.promote.outputs.promoted != 'true'";
  const fallback = steps.findIndex((step) => step.if === notPromoted);
  assert.ok(promote >= 0 && fallback > promote + 1, 'expected a guard before the build fallback');
  const guard = steps[promote + 1];
  assert.equal(
    fold(guard.if),
    `github.event_name == 'workflow_run' && inputs.track == 'production' && ${notPromoted}`
  );
  assert.match(guard.run, /^exit 1$/m);
  assertBlockingStep(guard);
});

test('trusted CI and Agent Contract runs request all four AWS labels for their attempt', () => {
  for (const [job, tier] of Object.entries({ typecheck: 4, lint: 16, unit: 8, e2e: 4 })) {
    assert.equal(fold(ci.jobs[job]['runs-on']), routing(`${repo} && ${sameRepoPr}`, tier), job);
  }
  const job = contract.jobs['agent-contract'];
  const callers = `(${repo} || github.repository == 'mindroom-ai/mindroom')`;
  const guards = `${callers} && github.event_name != 'workflow_dispatch' && ${sameRepoPr}`;
  assert.equal(fold(job['runs-on']), routing(guards, 4));
  const resolve = job.steps.find((step) => step.id === 'resolve');
  assert.equal(resolve.env.RUNNER_ENVIRONMENT, '${{ runner.environment }}');
  const forkGuard = '"$RUNNER_ENVIRONMENT" == self-hosted && "$head_repo" != "mindroom-ai/$1"';
  assert.ok(resolve.run.includes(forkGuard));
});

test('CI checks the shipped bundle after type and license checks, separate from bare smoke', () => {
  const report = 'node scripts/perf/bundle-report.mjs';
  const bundledDir = 'build/bundled-web';
  const bundledBudgetPath = 'scripts/perf/bundle-budget-bundled.json';
  const { typecheck, e2e } = ci.jobs;
  assert.equal(typecheck.name, 'Type check');
  assert.equal(e2e.name, 'End-to-end smoke specs');
  const budgets = (job) => job.steps.filter((step) => step.run?.includes(`${report} `));
  assert.equal(budgets(e2e).length, 1, 'expected only the bare budget in the smoke job');
  assert.equal(budgets(typecheck).length, 1, 'expected the shipped budget in the type check job');
  const [bareBudget] = budgets(e2e);
  const [bundledBudget] = budgets(typecheck);
  const bare = e2e.steps.find((step) => step.id === 'build');
  assert.equal(bare.run, 'npx vite build');
  assert.equal(bare.env.MINDROOM_CLIENT_PLUGINS, '');
  assert.equal(bareBudget.run, `${report} dist --budget scripts/perf/bundle-budget.json`);
  assert.equal(bareBudget.if, undefined);
  const [types, licenses, last] = typecheck.steps.slice(-3);
  assert.equal(types.name, 'Type check and strict check');
  assert.equal(types.id, 'check-types');
  assert.equal(types.if, undefined, 'type checking must wait for successful setup');
  assert.equal(licenses.name, 'License and workflow checks');
  assert.equal(last, bundledBudget);
  assert.deepEqual(typecheck.steps.slice(0, -3), e2e.steps.slice(0, 4));
  assert.deepEqual(bundledBudget.run.trim().split('\n'), [
    'unset MINDROOM_CLIENT_PLUGINS',
    `bash scripts/build.sh --outDir ${bundledDir}`,
    `${report} ${bundledDir} --budget ${bundledBudgetPath}`,
  ]);
  // Build even after a type or license error, but only if setup succeeded and the job was not cancelled.
  assert.equal(
    bundledBudget.if,
    "${{ !cancelled() && (steps.check-types.outcome == 'success' || steps.check-types.outcome == 'failure') }}"
  );
  // A bare budget failure must not suppress the bare smoke specs.
  const smoke = e2e.steps.find((step) => step.name === 'Smoke specs');
  assert.equal(smoke.if, "${{ !cancelled() && steps.build.outcome == 'success' }}");
  [types, licenses, bare, bareBudget, bundledBudget, smoke].forEach(assertBlockingStep);
  const limits = JSON.parse(
    readFileSync(new URL(`../${bundledBudgetPath}`, import.meta.url), 'utf8')
  );
  for (const key of ['initialJsGzipBytes', 'entryJsGzipBytes', 'initialCssGzipBytes']) {
    assert.ok(Number.isSafeInteger(limits[key]) && limits[key] > 0, `missing limit: ${key}`);
  }
});

test('phone touch targets run unsharded after the contract specs on Chat PRs only', () => {
  const { steps } = contract.jobs['agent-contract'];
  const spec = 'e2e/ui/agent-phone-a11y.spec.ts';
  const phoneSteps = steps.filter((step) => step.run?.includes(spec));
  assert.equal(phoneSteps.length, 1, 'expected one dedicated phone accessibility step');
  const [phone] = phoneSteps;
  const index = steps.indexOf(phone);
  assert.equal(steps[index - 1]?.name, 'Agent contract specs');
  assert.equal(steps[index + 1]?.name, 'Upload failure artifacts');
  assert.ok(contract.on.pull_request, 'expected native pull request runs');
  // A backend caller can also have a pull_request event, but not the Chat repository.
  const chatPr = `${repo} && github.event_name == 'pull_request'`;
  assert.equal(fold(phone.if), `matrix.shard == 4 && ${chatPr}`);
  const command = `npx playwright test --project=chromium --grep-invert WebKit ${spec}`;
  assert.equal(fold(phone.run.trim()), command);
  assert.deepEqual(phone.env, steps[index - 1].env);
  assert.equal(phone.env.E2E_REQUIRE_AGENT_STACK, '1');
  assertBlockingStep(phone);
});

const job = retry.jobs.retry;
const [step] = job.steps;
const python = step.run.match(/^python3 - <<'PY'\n([\s\S]+)\nPY\n$/)?.[1];

test('privileged Spot retries stay on GitHub-hosted runners without checking out code', () => {
  const event = 'github.event.workflow_run';
  assert.deepEqual(retry.on, {
    workflow_run: { workflows: [ci.name, contract.name], types: ['completed'] },
  });
  assert.deepEqual(retry.permissions, { actions: 'write', checks: 'read' });
  assert.equal(retry.concurrency.group, `retry-spot-\${{ ${event}.id }}`);
  assert.equal(retry.concurrency['cancel-in-progress'], false);
  assert.deepEqual(Object.keys(retry.jobs), ['retry']);
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.deepEqual(fold(job.if).split(' && '), [
    repo,
    `${event}.head_repository.full_name == github.repository`,
    `${event}.run_attempt == 1`,
    `(${event}.conclusion == 'failure' || ${event}.conclusion == 'cancelled')`,
  ]);
  assert.equal(job.steps.length, 1);
  assert.ok(!('uses' in job || 'uses' in step || 'permissions' in job));
  assert.doesNotMatch(step.run, /\$\{\{|checkout/);
  assert.ok(python, 'expected only an inline Python heredoc');
});

// Run the workflow's Python against fake HTTP responses, including next-page links.
const harness = String.raw`
import http.client, io, json, os, sys, urllib.error, urllib.request
from contextlib import redirect_stderr
from types import SimpleNamespace

jobs, expected, event, candidate, logs, warning = json.load(sys.stdin)
branch = "main" if event == "push" else "feat/spot+ci"
encoded_branch = "main" if event == "push" else "feat%2Fspot%2Bci"
os.environ.update(GH_TOKEN="test", REPO="${upstream}", WORKFLOW_NAME="CI",
                  RUN_ID="12", WORKFLOW_ID="34", EVENT_NAME=event,
                  HEAD_BRANCH=branch, CREATED_AT="2026-12-09T10:00:00Z")
base = "https://api.github.com/repos/${upstream}"
runs_path = f"/actions/workflows/34/runs?branch={encoded_branch}&event={event}&per_page=10"
run = "/actions/runs/12"
job_list = run + "/attempts/1/jobs?per_page=100"
check = "/check-runs/{}/annotations?per_page=100"
cancelled = [{"message": "The operation was canceled."}]
posts = []

class Log(http.client.HTTPResponse):
    def __init__(self, body, truncated):
        if truncated == "chunked":
            headers = b"Transfer-Encoding: chunked"
            body = f"{len(body) + 1:x}\r\n".encode() + body
        else:
            length = len(body) + (truncated == "content-length")
            headers = f"Content-Length: {length}".encode()
        wire = io.BytesIO(b"HTTP/1.1 200 OK\r\n" + headers + b"\r\n\r\n" + body)
        super().__init__(SimpleNamespace(makefile=lambda mode: wire))
        self.begin()

    def read(self, size=-1):
        assert 0 < size <= 64 * 1024, "logs must be read in bounded chunks"
        return super().read(size)

def api(req, *, timeout):
    path = req.full_url.removeprefix(base)
    assert req.get_header("Authorization") == "Bearer test"
    if req.get_method() == "POST":
        posts.append(path)
        reply, next_page = None, ""
    elif path == runs_path:
        reply, next_page = {"workflow_runs": [candidate] if candidate else []}, ""
    elif path.startswith("/actions/jobs/") and path.endswith("/logs"):
        job_id = path.split("/")[-2]
        assert req.get_method() == "GET"
        assert job_id in logs, f"Unexpected log request for job {job_id}"
        log = logs.pop(job_id)
        if "status" in log:
            url = "https://productionresultssa18.blob.core.windows.net/job.log?sig=fake-sas"
            raise urllib.error.HTTPError(url, log["status"], "Unavailable", {}, None)
        body = b"x" * log.get("padding", 0) + log["text"].encode() + b"x" * log.get("extra", 0)
        return Log(body, log.get("truncated"))
    else:
        assert jobs is not None, "superseded runs should not fetch jobs or annotations"
        reply, next_page = {
            job_list: ({"jobs": jobs[:1]}, job_list + "&page=2"),
            job_list + "&page=2": ({"jobs": jobs[1:]}, ""),
            check.format(1): ([], check.format(1) + "&page=2"),
            check.format(1) + "&page=2": ([{"message": "Lost Communication with the Server."}], ""),
            check.format(2): (cancelled, ""),
            check.format(3): ([{"message": "The runner has received a shutdown signal"}], ""),
            check.format(4): (cancelled, ""),
        }[path]
    response = io.BytesIO(json.dumps(reply).encode())
    response.headers = {"Link": f'<{base}{next_page}>; rel="next"'} if next_page else {}
    return response

urllib.request.urlopen = api
with redirect_stderr(io.StringIO()) as stderr:
    exec(sys.argv[1], {"__name__": "__main__"})
assert posts == ([f"{run}/{expected}"] if expected else []), (posts, expected)
assert not logs, f"Missing log requests for jobs {list(logs)}"
diagnostic = stderr.getvalue()
assert "blob.core.windows.net" not in diagnostic and "fake-sas" not in diagnostic, diagnostic
assert (warning in diagnostic if warning else not diagnostic), diagnostic
`;

function runPython(script, input) {
  const { error, status, signal, stderr } = spawnSync('python3', ['-I', '-c', script, python], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
    input: JSON.stringify(input),
    timeout: 5000,
  });
  if (error || status !== 0) {
    // Dumping the command arguments can put the workflow's Spot markers in the CI log.
    const reason = error?.code ?? signal ?? `exit status ${status}`;
    throw new Error(`Python test failed (${reason})\n${stderr ?? ''}`.trimEnd());
  }
}

const spot = (id, conclusion) => ({ id, conclusion, runner_name: 'aws-4vcpu-spot_1' });
const failure = spot(1, 'failure');
const nonSpot = { ...spot(5, 'failure'), runner_name: 'aws-4vcpu_1' };
const retryFailed = 'rerun-failed-jobs';
const newerRun = (repo) => ({
  id: 13,
  created_at: '2026-12-09T11:00:00Z',
  head_repository: repo ? { full_name: repo } : null,
});
const pr = 'pull_request';

test('Python assertion failures are diagnosable without logging Spot markers', () => {
  assert.throws(
    () => runPython(harness, [[failure], null, pr, null, {}, null]),
    ({ message }) => {
      assert.ok(
        !message.toLowerCase().includes('lost communication with the server'),
        'failure output must not include a Spot marker'
      );
      assert.ok(message.includes('exit status 1'), 'missing Python exit status');
      assert.ok(
        message.includes("AssertionError: (['/actions/runs/12/rerun-failed-jobs'], None)"),
        'missing Python action mismatch'
      );
      return true;
    }
  );
});

for (const [name, jobs, expected, event = pr, candidate] of [
  ['Spot failure', [failure], retryFailed],
  ['Spot cancellation alongside a Spot failure', [failure, spot(3, 'cancelled')], 'rerun'],
  ['superseded pull request', null, null, pr, newerRun(upstream)],
  ['superseded push', null, null, 'push', newerRun(upstream)],
  ['latest push', [failure], retryFailed, 'push'],
  ['newer same-branch fork PR', [failure], retryFailed, pr, newerRun('fork/mindroom-chat')],
  ['newer PR with missing head repository', [failure], retryFailed, pr, newerRun(null)],
  ['non-Spot failure vetoes log fetches', [spot(2, 'failure'), nonSpot], null],
]) {
  test(`retry decision: ${name}`, () => {
    runPython(harness, [jobs, expected, event, candidate, {}, null]);
  });
}

const timestamp = '2026-12-09T10:01:23.4567890Z';
const shutdown =
  '##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped.';
const shutdownLine = `${timestamp} ${shutdown}`;
const atCap = { text: `\n${shutdownLine}\n`, padding: 32 * 1024 * 1024 - shutdownLine.length - 2 };
for (const [name, conclusion, log, expected, warning] of [
  ['timestamped shutdown', 'failure', { text: shutdownLine }, retryFailed],
  ['BOM and timestamp', 'cancelled', { text: `\uFEFF${shutdownLine}` }, 'rerun'],
  [
    'lost communication',
    'failure',
    { text: 'Runner LOST COMMUNICATION with the server.' },
    retryFailed,
  ],
  [
    'concurrency cancellation',
    'cancelled',
    { text: 'Canceling since a newer run is queued.' },
    null,
  ],
  ['missing log', 'failure', { status: 404 }, null, 'HTTP 404'],
  ['expired log', 'failure', { status: 410 }, null, 'HTTP 410'],
  ...['content-length', 'chunked'].map((truncated) => [
    `truncated ${truncated} log`,
    'failure',
    { text: shutdownLine, truncated },
    null,
    'IncompleteRead',
  ]),
  ['marker outside the tail', 'failure', { text: `${shutdownLine}\n`, extra: 64 * 1024 }, null],
  ['tail of a log at the read cap', 'failure', atCap, retryFailed],
  ['log above the read cap', 'failure', { ...atCap, extra: 1 }, null, 'read cap'],
]) {
  test(`retry log fallback: ${name}`, () => {
    runPython(harness, [[spot(2, conclusion)], expected, pr, null, { 2: log }, warning]);
  });
}

test('a quoted shutdown marker vetoes retries and stops further log fetches', () => {
  const text = `${timestamp} AssertionError: expected "${shutdown}"`;
  const jobs = [failure, spot(2, 'failure'), spot(4, 'failure')];
  runPython(harness, [jobs, null, pr, null, { 2: { text } }, null]);
});

test('job log redirects do not forward the GitHub Authorization header to Azure', () => {
  runPython(`
import io, os, sys, urllib.request
from email.message import Message
from urllib.response import addinfourl

repo_url = "https://api.github.com/repos/${upstream}"
api_url = f"{repo_url}/actions/jobs/2/logs"
blob_url = "https://productionresultssa18.blob.core.windows.net/job.log?sig=fake-sas"
os.environ["GH_TOKEN"] = "test"

class Transport(urllib.request.HTTPSHandler):
    def https_open(self, req):
        headers = Message()
        if req.full_url == api_url:
            assert req.get_header("Authorization") == "Bearer test"
            headers["Location"] = blob_url
            body, status, reason = b"", 302, "Found"
        else:
            assert req.full_url == blob_url
            assert not req.has_header("Authorization")
            body, status, reason = b"job log", 200, "OK"
        response = addinfourl(io.BytesIO(body), headers, req.full_url, status)
        response.msg = reason
        response.length = None  # No Content-Length header.
        return response

urllib.request.install_opener(urllib.request.build_opener(urllib.request.ProxyHandler({}), Transport()))
script = {}
exec(sys.argv[1], script)
assert script["fetch_job_log_tail"](repo_url, 2) == "job log"
`);
});
