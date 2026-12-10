import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = (name) =>
  parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));
const [ci, contract, retry] = ['ci', 'agent-contract', 'retry-spot-interrupted'].map(workflow);
const repo = "github.repository == 'mindroom-ai/mindroom-chat'";
const sameRepoPr =
  "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository)";
const fold = (expression) => expression.replace(/\s+/g, ' ');
const routing = (guards, tier) =>
  `\${{ ${guards} && (github.run_attempt == '1' && 'aws-${tier}vcpu-spot' || 'aws-${tier}vcpu') || 'ubuntu-24.04' }}`;

test('CI and Agent Contract use AWS only for trusted runs and Spot only on attempt one', () => {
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
const harness = `
import io, json, os, sys, urllib.request

jobs, expected, superseded = json.load(sys.stdin)
os.environ.update(GH_TOKEN="test", REPO="mindroom-ai/mindroom-chat", WORKFLOW_NAME="CI",
                  RUN_ID="12", WORKFLOW_ID="34", EVENT_NAME="pull_request",
                  HEAD_BRANCH="feat/spot+ci", CREATED_AT="2026-12-09T10:00:00Z")
base = "https://api.github.com/repos/mindroom-ai/mindroom-chat"
run = "/actions/runs/12"
job_list = run + "/attempts/1/jobs?per_page=100"
check = "/check-runs/{}/annotations?per_page=100"
runs = [{"id": 13, "created_at": "2026-12-09T11:00:00Z"}] if superseded else []
posts = []

def api(req, *, timeout):
    path = req.full_url.removeprefix(base)
    assert req.get_header("Authorization") == "Bearer test"
    if req.get_method() == "POST":
        posts.append(path)
        reply, next_page = None, ""
    elif path == "/actions/workflows/34/runs?branch=feat%2Fspot%2Bci&event=pull_request&per_page=10":
        reply, next_page = {"workflow_runs": runs}, ""
    else:
        assert not superseded, "superseded runs should not fetch jobs or annotations"
        reply, next_page = {
            job_list: ({"jobs": jobs[:1]}, job_list + "&page=2"),
            job_list + "&page=2": ({"jobs": jobs[1:]}, ""),
            check.format(1): ([], check.format(1) + "&page=2"),
            check.format(1) + "&page=2": ([{"message": "Lost Communication with the Server."}], ""),
            check.format(2): ([], ""),
            check.format(3): ([{"message": "The runner has received a shutdown signal"}], ""),
        }[path]
    response = io.BytesIO(json.dumps(reply).encode())
    response.headers = {"Link": f'<{base}{next_page}>; rel="next"'} if next_page else {}
    return response

urllib.request.urlopen = api
exec(sys.argv[1], {"__name__": "__main__"})
assert posts == ([f"{run}/{expected}"] if expected else []), posts
`;

const spot = (id, conclusion) => ({ id, conclusion, runner_name: 'aws-4vcpu-spot_1' });
const failure = spot(1, 'failure');
for (const [name, jobs, expected, superseded = false] of [
  ['Spot failure', [failure], 'rerun-failed-jobs'],
  ['Spot cancellation alongside a Spot failure', [failure, spot(3, 'cancelled')], 'rerun'],
  ['ordinary cancellation', [spot(2, 'cancelled')], null],
  ['mixed Spot interruption and real failure', [failure, spot(2, 'failure')], null],
  ['superseded pull request', [failure], null, true],
  ['non-Spot runner', [{ ...spot(4, 'failure'), runner_name: 'aws-4vcpu_1' }], null],
]) {
  test(`retry decision: ${name}`, () => {
    execFileSync('python3', ['-I', '-c', harness, python], {
      env: { PATH: process.env.PATH },
      input: JSON.stringify([jobs, expected, superseded]),
      timeout: 5000,
    });
  });
}
