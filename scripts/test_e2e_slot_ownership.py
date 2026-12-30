"""Slot ownership and cancellation, with every service operation intercepted."""

from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time
import unittest
from pathlib import Path

from scripts.test_e2e_plugin_dirs import FAKE_NPX, REPOSITORY, PluginDirTestCase

SLOT = "scripts/e2e-slot.sh"
SUITE = "scripts/e2e-suite.sh"
GATE = "scripts/push-gate.sh"
MATRIX = "scripts/perf/real-work/matrix.sh"
WAIT_FOR_RELEASE = 'while [ ! -f "$READY.finish" ]; do sleep .02; done'
requires_flock = unittest.skipUnless(shutil.which("flock"), "flock is not installed")
LEGACY_AGENT_HELPER = """import { fileURLToPath } from 'node:url';
export const STACK_SCRIPT = fileURLToPath(new URL('../../scripts/agent-stack/stack.py', import.meta.url));
"""
AGENT_HELPER = LEGACY_AGENT_HELPER.replace("= fileURLToPath", "= process.env.E2E_SLOT_AGENT_STACK ?? fileURLToPath")


def free_loopback_port() -> str:
    # Release the socket before probing: macOS can return EAGAIN for a bound, non-listening port.
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return str(probe.getsockname()[1])


class SlotOwnershipTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        gate = (REPOSITORY / GATE).read_text()
        self.repo, self.sha = self.repository({
            **dict.fromkeys((SLOT, SUITE, GATE, MATRIX, "scripts/private-dir.sh", "scripts/e2e-results-tsv.mjs",
                             "scripts/matrix_http.py", "e2e/perf/real-work.live.spec.ts"), ""),
            "e2e/helpers/agentStack.ts": AGENT_HELPER,
            "scripts/agent-stack/stub_model.py": "# fixture\n",
            **dict.fromkeys(re.findall(r"^  (e2e/\S+\.spec\.ts) +#", gate, re.M), "// scripts/e2e-rtc.sh\n"),
            "scripts/e2e-rtc.sh": f'''#!/bin/bash
case "$2" in
  env) echo 'export E2E_LIVEKIT_SERVICE_URL=http://127.0.0.1:29501' ;;
  preflight)
    if [ "${{LIVEKIT:-}}" = 1 ] || [ -s "$RTC_STATE/auth.pid" ]; then echo 'RTC fixture busy' >&2; exit 2; fi ;;
  create|down)
    echo "rtc-${{2/create/up}}" >> "$EVENTS"
    if [ "$2:${{BLOCK:-}}" = create:rtc ]; then touch "$READY"; {WAIT_FOR_RELEASE}; fi
    if [ "$2:${{STOP_FAIL:-}}" = down:rtc ]; then exit 7; fi
    ;;
esac
''',
            "scripts/agent-stack/stack.py": '''import os, shutil, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from e2e_slot_claim import owns_slot
if __name__ == "__main__" and sys.argv[2] == "down":
    claim = os.environ.get("E2E_SLOT_CLAIM")
    if claim and not owns_slot(int(sys.argv[1]), claim):
        sys.exit(2)
    print("agent-down", file=open(os.environ["EVENTS"], "a"))
    if os.environ.get("MATRIX_STOP_FAIL"):
        sys.exit(7)
    if os.environ.get("MATRIX_JOB"):
        shutil.rmtree(Path(os.environ["E2E_AGENT_STACK_ROOT"]) / ("slot-" + sys.argv[1]), ignore_errors=True)
''',
            "scripts/perf/bundle-report.mjs": "console.log('ok  initial JS');\n",
            "scripts/with-fhs-bin.sh": 'exec "$@"\n',
            "e2e/docker-compose.yaml": "services: {}\n",
        })
        self.slots, self.events, self.ready, self.release = (self.tmp / name for name in ("slots", "events", "ready", "ready.finish"))
        self.slots.mkdir(mode=0o700)
        self.env.update(EVENTS=str(self.events), READY=str(self.ready), RTC_STATE=str(self.tmp / "rtc"),
                        PROJECTS_LOG=str(self.tmp / "projects"),
                        E2E_AGENT_STACK_ROOT=str(self.tmp / "agents"), PUSH_GATE_ROOT=str(self.tmp / "gate"),
                        PUSH_GATE_KEY_FILE=str(self.tmp / "no-key-file"), NPM_CONFIG_CACHE=str(self.tmp / "npm"),
                        NPM_CONFIG_OFFLINE="true", NPM_CONFIG_USERCONFIG=str(self.tmp / "npmrc"))
        (self.tmp / "bin/docker").write_text('''#!/bin/sh
case "$1" in
    ps)
        test "$*" = "ps --all --filter label=com.docker.compose.project=$COMPOSE_PROJECT_NAME --format state={{.State}}" || exit 99
        printf '%s\\n' "$COMPOSE_PROJECT_NAME" >> "$PROJECTS_LOG"
        [ "${PROJECT_STATE:-}" != error ] || exit 1
        [ -z "${PROJECT_STATE:-}" ] || printf 'state=%s\\n' "$PROJECT_STATE"
        ;;
    compose) for arg; do case "$arg" in up|down) echo "matrix-$arg:$COMPOSE_PROJECT_NAME" >> "$EVENTS";; esac; done
        if [ "${STOP_FAIL:-}" = compose ] && [ -e "$READY" ]; then exit 7; fi ;;
    *) exit 99 ;;
esac
''')
        (self.tmp / "bin/npx").write_text(f'''#!/bin/sh
case "$1" in
    playwright) exec "{shutil.which('npx')}" "$@" ;;
    vite) if [ "${{BLOCK:-}}" = vite ]; then touch "$READY"; exec sleep 12; fi ;;
    *) exit 0 ;;
esac
''' + FAKE_NPX.split("\n", 1)[1])
        playwright = self.repo / "node_modules/.bin/playwright"
        playwright.parent.mkdir(parents=True)
        playwright.write_text('''#!/usr/bin/env python3
import os, signal, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen(["sleep", "12"])
def stop(*_):
    assert child.wait(timeout=1) == -signal.SIGINT
    time.sleep(.2)
    with open(os.environ["EVENTS"], "a") as out: print("playwright-reaped", file=out)
    sys.exit(130)
signal.signal(signal.SIGINT, stop)
Path(os.environ["READY"]).touch()
time.sleep(12)
''')
        playwright.chmod(0o755)

    def start(self, *args: str, shell: str = "bash", **overrides: str) -> subprocess.Popen[str]:
        proc = subprocess.Popen([shell, *args], cwd=self.repo, env=self.env | overrides, text=True,
                                stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        def clean() -> None:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
            proc.communicate(timeout=30)
        self.addCleanup(clean)
        return proc

    def done(self, proc: subprocess.Popen[str], expected: int = 0, timeout: int = 30) -> str:
        out, _ = proc.communicate(timeout=timeout)
        self.assertEqual(proc.returncode, expected, out)
        return out

    def started(self, proc: subprocess.Popen[str]) -> None:
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            if self.ready.exists():
                return
            if proc.poll() is not None:
                self.fail(proc.communicate()[0])
            time.sleep(.02)
        logs = '\n'.join(f'{log.name}: {log.read_text()}' for root in (self.tmp / 'gate', self.snapshots)
                         for log in sorted(root.glob('*/logs/*.log')))
        self.fail(f"fixture did not start\n{logs}")

    def reserve(self, slot: int = 1) -> Path:
        claim = self.slots / f"{slot}.live.json"
        with claim.open("x") as marker:
            marker.write('{"status":"ready"}')
        return claim

    def journal(self) -> list[str]:
        return self.events.read_text().replace(":mindroom-client-e2e-1", "").splitlines() if self.events.exists() else []

    def install_real_rtc(self) -> str:
        rtc = "scripts/e2e-rtc.sh"
        (self.repo / rtc).write_text((REPOSITORY / rtc).read_text().replace(
            'state="/tmp/mindroom-client-e2e-rtc-$slot"', 'state="$RTC_STATE"').replace(
            'auth_port=$((29500 + slot))', 'auth_port="$FIXTURE_AUTH_PORT"'))
        shutil.copy(REPOSITORY / "scripts/agent-stack/stack.py", self.repo / "scripts/agent-stack/stack.py")
        return rtc

    @requires_flock
    def test_gate_build_cancellation_uses_no_slot(self) -> None:
        sibling = self.reserve(2)
        run = self.start(GATE, ".", "--base", "HEAD", "--slot", "1-2", BLOCK="vite")
        self.started(run)
        run.send_signal(signal.SIGINT)
        self.done(run, 130)
        self.assertEqual(self.journal(), [])
        self.assertEqual(list(self.slots.iterdir()), [sibling])
        self.assertFalse((self.snapshots / "slot-1").exists())

    def test_busy_ports_block_gate_and_fresh_runner(self) -> None:
        has_flock = shutil.which("flock") is not None
        cases = (("1", "4301", "28101", "28101"), ("0", "4200", "28008", "4200"), ("0", "4200", "28008", "28008"))
        probes = []
        for n, app, matrix, port in cases:
            with self.subTest(slot=n, port=port):
                if has_flock:
                    self.assertIn(f"port {port}", self.done(self.start(
                        SUITE, "--slots", n, "e2e/shell/smoke.live.spec.ts", BUSY_PORT=port), 2))
                    probes.append(f"{n} {app} new {app} {matrix}")
                self.done(self.start(SLOT, n, "--fresh", "true", BUSY_PORT=port), 2)
                probes.append(f"{n} {app} reuse {app} {matrix}")
        self.assertEqual(self.ports_log.read_text().splitlines(), probes)
        if has_flock:
            gate = self.start(GATE, ".", "--base", "HEAD", "--slot", "1", BUSY_PORT="28101")
            self.done(gate, 1)
            log, = (self.tmp / "gate").glob("*/logs/e2e.log")
            self.assertIn("port 28101", log.read_text())
            self.assertTrue((self.snapshots / "builds" / self.sha / ".complete").is_file())
        self.done(self.start(SLOT, "1", "true", BUSY_PORT="28101"))  # Non-fresh reuse still works.
        self.assertEqual(self.journal(), [])
        self.assertEqual(list(self.slots.iterdir()), [])

    def test_new_listener_refuses_busy_inherited_app_port_before_reset(self) -> None:
        # The Python shim intercepts canonical and inherited app probes without opening any host socket.
        for flags, reuse in (((), "0"), (("--fresh",), "0"), (("--snapshot",), "1")):
            with self.subTest(flags=flags, reuse=reuse):
                out = self.done(self.start(SLOT, "1", *flags, "true", E2E_PORT="47123",
                                           E2E_REUSE_EXISTING_SERVER=reuse, BUSY_PORT="47123"), 2)
                self.assertIn("port 47123", out)
                self.assertEqual(self.journal(), [])
                self.assertFalse((self.snapshots / "slot-1").exists())
                self.assertEqual(list(self.slots.iterdir()), [])
        self.assertIn("port 47123", self.done(self.start(SLOT, "1", "preflight", E2E_PORT="47123",
                                                       BUSY_PORT="47123"), 2))
        self.done(self.start(SLOT, "1", "true", E2E_PORT="47123", E2E_REUSE_EXISTING_SERVER="1",
                             BUSY_PORT="47123"))
        self.assertEqual(self.journal(), [])

    def test_preview_refuses_matrix_port_as_app_before_reset(self) -> None:
        for slot, matrix_port in (("1", "28101"), ("0", "28008")):
            for app_port in (matrix_port, "00" + matrix_port):
                with self.subTest(slot=slot, app_port=app_port):
                    sentinel = self.snapshots / f"slot-{slot}" / "keep"
                    sentinel.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                    sentinel.touch()
                    out = self.done(self.start(SLOT, slot, "--preview", "true", PROJECT_STATE="exited",
                                               E2E_PORT=app_port, BUSY_PORT=""), 2)
                    self.assertIn(f"app port {matrix_port} matches the Matrix port", out)
                    self.assertTrue(sentinel.is_file())
                    self.assertFalse((self.tmp / "projects").exists())
                    self.assertEqual(self.journal(), [])
                    self.assertEqual(list(self.slots.iterdir()), [])
        self.done(self.start(SLOT, "1", "true", E2E_PORT="28101", E2E_REUSE_EXISTING_SERVER="1"))
        self.assertEqual(self.journal(), [])

    def test_fresh_validates_inherited_app_port_even_when_reusing(self) -> None:
        for port, error in (("28008", "matches the Matrix port"), ("0028008", "matches the Matrix port"),
                            ("", "invalid TCP port")):
            with self.subTest(port=port):
                out = self.done(self.start(SLOT, "0", "--fresh", "true", E2E_PORT=port,
                                           E2E_REUSE_EXISTING_SERVER="1", PROJECT_STATE="exited"), 2)
                self.assertIn(error, out)
                self.assertFalse((self.tmp / "projects").exists())
                self.assertEqual(self.journal(), [])
                self.assertEqual(list(self.slots.iterdir()), [])

    def test_fresh_can_reuse_a_distinct_occupied_app_port(self) -> None:
        self.done(self.start(SLOT, "1", "--fresh", "true", E2E_PORT="47123", E2E_REUSE_EXISTING_SERVER="1",
                             PROJECT_STATE="exited", BUSY_PORT="47123"))
        self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "matrix-down", "agent-down"])
        self.assertEqual(list(self.slots.iterdir()), [])

    def test_snapshot_refuses_listener_in_another_agent_root_before_reset(self) -> None:
        other = self.tmp / "other-agents/slot-1"
        other.mkdir(parents=True)
        old_snapshot = self.snapshots / "slot-1"
        old_snapshot.mkdir(parents=True, mode=0o700)
        sentinel = old_snapshot / "keep"
        sentinel.touch()
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            state = other / "state.json"
            state.write_text(json.dumps({"api": port}))
            source = (REPOSITORY / "scripts/agent-stack/stack.py").read_text()
            # Test the real agent preflight but map all its service ports to the fixture-owned socket.
            source, replaced = re.subn(r'("(?:api|stub|origin|runner)": )29[6-9]00 \+ slot', rf'\g<1>{port}', source)
            self.assertEqual(replaced, 4)
            (self.repo / "scripts/agent-stack/stack.py").write_text(source)
            out = self.done(self.start(SLOT, "1", "--snapshot", "true", PROJECT_STATE="exited"), 2)
            self.assertIn(f"port {port}", out)
            self.assertEqual(self.journal(), [])
            self.assertTrue(sentinel.is_file())
            self.assertEqual(json.loads(state.read_text()), {"api": port})
            self.assertEqual(list(self.slots.iterdir()), [])

    def test_fresh_refuses_active_compose_project_even_when_default_ports_are_free(self) -> None:
        for state in ("running", "created", "paused", "restarting", "exited\nstate=running", "unknown", "error"):
            with self.subTest(state=state):
                out = self.done(self.start(SLOT, "0", "--fresh", "false", PROJECT_STATE=state), 2)
                self.assertIn("Compose project mindroom-client-e2e", out)
                self.assertEqual(self.journal(), [])
                self.assertEqual(list(self.slots.iterdir()), [])
        self.done(self.start(SLOT, "1", "--fresh", "true", PROJECT_STATE="exited"))
        self.assertEqual((self.tmp / "projects").read_text().splitlines(),
                         ["mindroom-client-e2e"] * 7 + ["mindroom-client-e2e-1"])

    def test_term_interrupts_read_only_startup_probes(self) -> None:
        docker = self.tmp / "bin/docker"
        docker.write_text(docker.read_text().replace("    ps)", f'''    ps)
        if [ "$BLOCK_PROBE:$3" = compose:--filter ] || [ "$BLOCK_PROBE:$3" = rtc:--quiet ]; then
            touch "$READY"
            {WAIT_FOR_RELEASE}
        fi
        [ "$3" != --quiet ] || exit 0
'''))
        self.install_real_rtc()
        for probe, options in (("compose", ("--fresh",)), ("rtc", ("--rtc",))):
            with self.subTest(probe=probe):
                self.ready.unlink(missing_ok=True)
                self.release.unlink(missing_ok=True)
                proc = self.start(SLOT, "1", *options, "true", BLOCK_PROBE=probe, FIXTURE_AUTH_PORT=free_loopback_port())
                self.started(proc)
                proc.send_signal(signal.SIGTERM)
                try:
                    self.done(proc, 130, timeout=8)
                except subprocess.TimeoutExpired:
                    self.release.touch()
                    self.done(proc, 130)
                    self.fail(f"TERM to the runner was blocked by {probe} inspection")
                finally:
                    self.release.touch()
                self.assertEqual(self.journal(), [])
                self.assertEqual(list(self.slots.iterdir()), [])

    @requires_flock
    def test_gate_uses_its_own_orchestrators_for_older_checkout(self) -> None:
        # These stand in for old helpers without the build or preflight subcommands.
        target = self.repo / "older"
        subprocess.run(["git", "clone", "-q", str(self.repo), str(target)], check=True, timeout=10)
        for script in (SLOT, SUITE):
            (target / script).write_text('echo "incompatible target helper" >&2; exit 92\n')
        git = ["git", "-C", str(target), "-c", "user.name=fixture", "-c", "user.email=fixture@example.org"]
        subprocess.run([*git, "commit", "-aqm", "Old helpers", "--no-gpg-sign"], check=True, timeout=10)
        # The snapshot must resolve the spec executable through the target checkout, not our own.
        (target / "node_modules").mkdir()
        (self.repo / "node_modules/.bin").rename(target / "node_modules/.bin")
        npx = self.tmp / "bin/npx"
        npx.write_text(re.sub(r'playwright\) exec .*', 'playwright) exec node_modules/.bin/playwright "$@" ;;',
                              npx.read_text(), count=1))
        run = self.start(GATE, str(target), "--base", "HEAD^", "--slot", "1")
        self.started(run)
        run.send_signal(signal.SIGTERM)
        self.done(run, 130)
        target_sha = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True, timeout=10).strip()
        self.assertTrue((self.snapshots / "builds" / target_sha / ".complete").is_file())
        self.assertEqual(self.journal()[-3:], ["rtc-down", "matrix-down", "agent-down"])
        self.assertEqual(list(self.slots.iterdir()), [])

    def test_operator_up_is_discoverable_while_reserved(self) -> None:
        claim = self.reserve()
        # The external live wrapper still checks for this literal condition before calling up.
        self.assertTrue('"$1" = up' in (self.repo / SLOT).read_text(), "live.py cannot discover operator up")
        # The live operator commands must still parse on macOS's system Bash.
        shell = "/bin/bash" if sys.platform == "darwin" else "bash"
        for action in ("up", "down"):
            self.done(self.start(SLOT, "1", action, shell=shell, PROJECT_STATE="error"))
            self.assertTrue(claim.exists())
        self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "matrix-down", "agent-down", "rtc-down"])

    def test_owned_stop_failure_retains_claim_and_blocks_the_next_run(self) -> None:
        for service, rtc in (("compose", False), ("agent", True), ("rtc", True)):
            with self.subTest(service=service):
                self.ready.unlink(missing_ok=True)
                flags = ("--fresh", "--rtc") if rtc else ("--fresh",)
                out = self.done(self.start(SLOT, "1", *flags, "bash", "-c", 'touch "$READY"',
                                           STOP_FAIL=service, MATRIX_STOP_FAIL="1" if service == "agent" else ""), 1)
                claim = self.slots / "1.live.json"
                private, = self.slots.glob(".e2e-1.*")
                self.assertTrue(claim.samefile(private))
                self.assertIn(self.env["E2E_AGENT_STACK_ROOT"], out)
                self.assertIn("still reserved", out)
                self.assertNotIn("e2e-slot.sh 1 down", out)
                self.assertIn("down --volumes --remove-orphans", out)
                self.assertIn("stack.py 1 down", out)
                if rtc:
                    self.assertIn(f"e2e-rtc.sh 1 down {private.name}", out)
                else:
                    self.assertNotIn("e2e-rtc.sh", out)
                before = self.journal()
                self.done(self.start(SLOT, "1", "--fresh", "true"), 2)
                self.assertEqual(self.journal(), before)
                commands = [line.strip() for line in out.splitlines() if line.startswith("  ")]
                self.done(self.start("-c", "set -e\n" + "\n".join(commands)))
                self.assertEqual(self.journal()[len(before):], (["rtc-down"] if rtc else []) + ["matrix-down", "agent-down"])
                self.assertTrue(claim.samefile(private))
                claim.unlink()
                private.unlink()

    def test_managing_stack_owns_the_default_agent_root_including_recovery(self) -> None:
        (self.repo / "scripts/agent-stack/stack.py").write_text('''import os, sys
with open(os.environ["EVENTS"], "a") as events:
    print(f"root-{sys.argv[2]}:" + os.environ["E2E_AGENT_STACK_ROOT"], file=events)
''')
        self.env.pop("E2E_AGENT_STACK_ROOT")
        absolute = str(self.tmp / "absolute agents")
        for requested, root in ((None, ""), ("", ""), ("agents with space", str(self.repo / "agents with space")),
                                (absolute, absolute)):
            with self.subTest(requested=requested):
                self.ready.unlink(missing_ok=True)
                self.events.unlink(missing_ok=True)
                override = {} if requested is None else {"E2E_AGENT_STACK_ROOT": requested}
                try:
                    out = self.done(self.start(SLOT, "1", "--snapshot", "sh", "-uc",
                                               'printf "root-child:%s\\n" "$E2E_AGENT_STACK_ROOT" >> "$EVENTS"; touch "$READY"',
                                               STOP_FAIL="compose", **override), 1)
                    seen = [entry for entry in self.journal() if entry.startswith("root-")]
                    self.assertEqual(seen, [f"root-preflight:{root}", f"root-preflight:{root}",
                                            f"root-child:{root}", f"root-down:{root}"])
                    self.assertIn(f"agent root: {root or 'stack.py default'}", out)
                    commands = [line.strip() for line in out.splitlines() if line.startswith("  ")]
                    self.done(self.start("-c", "set -e\n" + "\n".join(commands), E2E_AGENT_STACK_ROOT=absolute))
                    self.assertEqual(self.journal()[-1], f"root-down:{root}")
                finally:
                    for claim in self.slots.iterdir():
                        claim.unlink()

    @requires_flock
    def test_passing_playwright_report_does_not_hide_suite_or_gate_stop_failure(self) -> None:
        # Both invocations must be independent even when they start in the same second.
        date = self.tmp / "bin/date"
        date.write_text("#!/bin/sh\necho 20261228T213212\n")
        date.chmod(0o755)
        npx = self.tmp / "bin/npx"
        npx.write_text('''#!/bin/sh
if [ "$1" = playwright ]; then
    printf '%s\n' '{"suites":[{"specs":[{"tests":[{"status":"expected","results":[]}]}]}]}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
    exit 0
fi
''' + FAKE_NPX.split("\n", 1)[1])
        tsv = self.tmp / "results.tsv"
        self.done(self.start(SUITE, "--slots", "1", "--out", str(tsv), "e2e/shell/smoke.live.spec.ts",
                             "e2e/later.spec.ts", MATRIX_STOP_FAIL="1"), 1)
        row, = tsv.read_text().splitlines()[1:]
        self.assertEqual(row.split("\t")[1:3], ["1", "1"])
        run, = self.snapshots.glob("suite-*")
        self.assertEqual((run / "queue").read_text(), "preview\te2e/later.spec.ts\n")
        for claim in self.slots.iterdir():
            claim.unlink()  # The fixture intercepts all mutations and has no services to recover.
        out = self.done(self.start(GATE, ".", "--base", "HEAD", "--slot", "1", MATRIX_STOP_FAIL="1"), 1, timeout=90)
        self.assertRegex(out, r"(?m)^e2e\s+FAIL.*1 passed, [1-9]\d* failed")
        self.assertEqual(len(list(self.snapshots.glob("suite-*-20261228T213212*"))), 2)

    @requires_flock
    def test_suite_retires_only_unavailable_worker_after_failure(self) -> None:
        docker = self.tmp / "bin/docker"
        docker.write_text(docker.read_text().replace("    compose) for arg;", '''    compose)
        [ ! -e "$READY.$COMPOSE_PROJECT_NAME.fail" ] || exit 7
        for arg;'''))
        slot = self.repo / SLOT
        slot.rename(slot.with_name("e2e-slot-real.sh"))
        slot.write_text('''#!/bin/bash
if [ -e "$E2E_LIVE_SLOTS_DIR/$1.live.json" ]; then touch "$READY.refused"; fi
exec bash "$(dirname "$0")/e2e-slot-real.sh" "$@"
''')
        npx = self.tmp / "bin/npx"
        npx.write_text('''#!/bin/bash
if [ "$1" = playwright ]; then
    await() {
        for ((i=0; i<600; i++)); do [ ! -e "$1" ] || return 0; sleep .05; done
        return 1
    }
    result=expected status=0
    case "$3" in
        e2e/a.spec.ts)
            await "$READY.healthy" || exit 97
            touch "$READY.$COMPOSE_PROJECT_NAME.fail"
            ;;
        e2e/b.spec.ts)
            touch "$READY.healthy"
            await "$READY.refused" || exit 98
            result=unexpected status=1
            ;;
    esac
    printf '{"suites":[{"specs":[{"tests":[{"status":"%s","results":[]}]}]}]}\\n' "$result" > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
    exit "$status"
fi
''' + FAKE_NPX.split("\n", 1)[1])
        specs = [f"e2e/{name}.spec.ts" for name in "abcd"]
        self.done(self.start(SUITE, "--slots", "1,2", *specs), 1, timeout=55)
        run, = self.snapshots.glob("suite-*")
        results = (run / "results.tsv").read_text().splitlines()[1:]
        rows = {row[0]: row[1:3] for row in (line.split("\t") for line in results)}
        self.assertEqual(rows, {"a.spec.ts": ["1", "1"], "b.spec.ts": ["0", "1"],
                                "c.spec.ts": ["1", "0"], "d.spec.ts": ["1", "0"]})
        self.assertEqual((run / "queue").read_text(), "")
        claim, private = sorted(self.slots.iterdir(), reverse=True)
        self.assertTrue(claim.samefile(private))
        self.assertRegex(claim.name, r"^[12]\.live\.json$")

    @requires_flock
    def test_suite_wait_cancellation_stops_worker_and_releases_slot(self) -> None:
        suite = self.start(SUITE, "--slots", "1", "e2e/a.spec.ts", "e2e/b.spec.ts")
        self.started(suite)
        suite.send_signal(signal.SIGTERM)
        self.done(suite, 130)
        self.assertEqual(list(self.slots.iterdir()), [])
        self.assertIn("playwright-reaped", self.journal())
        run, = self.snapshots.glob("suite-*")
        self.assertEqual((run / "queue").read_text(), "preview\te2e/b.spec.ts\n")

    @requires_flock
    def test_suite_resumes_the_named_run_without_a_report(self) -> None:
        spec = "e2e/shell/smoke.live.spec.ts"
        npx = self.tmp / "bin/npx"
        npx.write_text('''#!/bin/sh
if [ "$1" = playwright ]; then
    [ "${WRITE_REPORT:-}" = 1 ] || exit 7
    printf '%s\n' '{"suites":[{"specs":[{"tests":[{"status":"expected","results":[]}]}]}]}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
    exit 0
fi
''' + FAKE_NPX.split("\n", 1)[1])
        self.done(self.start(SUITE, "--slots", "1", spec), 1)
        run, = self.snapshots.glob("suite-*")
        self.assertFalse(list((run / "json").iterdir()))
        self.done(self.start(SUITE, "--resume", str(run), "--slots", "1", WRITE_REPORT="1"))
        self.assertEqual(list(self.snapshots.glob("suite-*")), [run])
        row, = (run / "results.tsv").read_text().splitlines()[1:]
        self.assertEqual(row.split("\t")[1:3], ["1", "0"])

        # A passing report with teardown failure is retryable, but a completed failing test is not.
        manifest = run / "manifest.tsv"
        line, = manifest.read_text().splitlines()
        cells = line.split("\t")
        cells[4] = "1"
        failed = run / "json/failed.json"
        failed.write_text(Path(cells[1]).read_text().replace('"expected"', '"unexpected"'))
        immutable = ["e2e/completed.spec.ts", str(failed), cells[2], "preview", "1", "0"]
        manifest.write_text("\t".join(cells) + "\n" + "\t".join(immutable) + "\n")
        self.done(self.start(SUITE, "--resume", str(run), "--slots", "1"), 1)
        self.assertFalse(Path(cells[1]).exists(), "the retried spec must not reuse its previous report")
        self.assertIn("\t".join(immutable), manifest.read_text())
        self.done(self.start(SUITE, "--resume", str(run), "--slots", "1", WRITE_REPORT="1"), 1)
        rows = {row.split("\t")[0]: row.split("\t")[1:3] for row in (run / "results.tsv").read_text().splitlines()[1:]}
        self.assertEqual(rows, {spec.removeprefix("e2e/"): ["1", "0"], "completed.spec.ts": ["0", "1"]})

    def test_ordinary_snapshot_preserves_the_agent_stack_module(self) -> None:
        self.done(self.start(SLOT, "1", "--snapshot", "python3", "-B", "-c",
                             "import sys; sys.path.insert(0, 'scripts/agent-stack'); import stack"))
        for path in ("scripts/agent-stack/stack.py", "e2e/helpers/agentStack.ts"):
            self.assertEqual((self.snapshots / "slot-1" / path).read_bytes(), (self.repo / path).read_bytes())

    @requires_flock
    def test_resume_cannot_unlink_a_report_while_its_suite_is_tearing_down(self) -> None:
        npx, docker = (self.tmp / "bin" / name for name in ("npx", "docker"))
        npx.write_text('''#!/bin/sh
if [ "$1" = playwright ]; then
    [ "${HOLD_TEARDOWN:-}" = 1 ] || exit 7
    printf '%s\n' '{"suites":[{"specs":[{"tests":[{"status":"expected","results":[]}]}]}]}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
    touch "$READY.report"
    exit 0
fi
''' + FAKE_NPX.split("\n", 1)[1])
        docker.write_text(docker.read_text().replace("    compose) for arg;", f'''    compose)
        case "$*" in *' down --volumes '*)
            if [ "${{HOLD_TEARDOWN:-}}" = 1 ] && [ -e "$READY.report" ]; then
                touch "$READY"
                {WAIT_FOR_RELEASE}
            fi ;;
        esac
        for arg;'''))
        owner = self.start(SUITE, "--slots", "1", "e2e/shell/smoke.live.spec.ts", HOLD_TEARDOWN="1")
        try:
            self.started(owner)
            run, = self.snapshots.glob("suite-*")
            report, = (run / "json").glob("*.json")
            self.assertEqual((run / "manifest.tsv").read_text(), "")
            before = report.read_bytes()
            resumed = self.start(SUITE, "--resume", str(run), "--slots", "2")
            out, _ = resumed.communicate(timeout=20)
            self.assertTrue(report.exists(), f"overlapping resume erased the report: {out}")
            self.assertEqual((resumed.returncode, report.read_bytes()), (2, before), out)
            self.assertIn("run directory is locked", out)
        finally:
            self.release.touch()
        self.done(owner)
        self.done(self.start(SUITE, "--resume", str(run), "--slots", "2"))

    def test_perf_requests_reset_after_each_multi_agent_worker(self) -> None:
        source = (REPOSITORY / "e2e/perf/real-work.live.spec.ts").read_text()
        hook = re.search(r"(?ms)^  test\.afterAll\((\(\) => \{.*?^  \})\);", source)
        self.assertIsNotNone(hook)
        result = subprocess.run(["node", "-e", f"const afterAll = {hook[1]};" + '''
const assert = require('node:assert/strict');
const stack = { slot: 3 }, directory = '', STACK_SCRIPT = 'stack.py';
let AGENTS = 1;
const calls = [];
const spawnSync = (command, args) => calls.push([command, ...args]);
afterAll();
assert.deepEqual(calls, []);
AGENTS = 2;
afterAll();
afterAll();
const down = ['python3', 'stack.py', '3', 'down'];
assert.deepEqual(calls, [down, down]);
'''], capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_checkout_runner_passes_its_claim_to_agent_commands(self) -> None:
        command = 'test "$E2E_SLOT_CLAIM" -ef "$E2E_LIVE_SLOTS_DIR/1.live.json"'
        for fresh in ((), ("--fresh",)):
            self.done(self.start(SLOT, "1", *fresh, "bash", "-ec", command,
                                 E2E_SLOT_CLAIM="not-the-current-claim"))

    def test_fresh_refuses_existing_rtc(self) -> None:
        rtc = Path(self.env["RTC_STATE"])
        rtc.mkdir()
        for livekit in ("1", "0"):
            if livekit == "0":
                (rtc / "auth.pid").write_text("invalid PID")
            self.assertIn("RTC", self.done(self.start(SLOT, "1", "--fresh", "--rtc", "true",
                                                      LIVEKIT=livekit), 2))
        self.assertEqual(self.journal(), [])
        self.assertEqual(list(self.slots.iterdir()), [])

    def test_rtc_revalidates_the_claim_after_blocking_docker_calls(self) -> None:
        rtc = self.install_real_rtc()
        (self.tmp / "bin/docker").write_text(f'''#!/bin/sh
if [ "$1" = "$BLOCK" ]; then touch "$READY"; {WAIT_FOR_RELEASE}; fi
case "$1" in ps) ;; run) echo kit-start >> "$EVENTS" ;; *) exit 99 ;; esac
''')
        node = self.tmp / "bin/node"
        node.write_text('#!/bin/sh\necho auth-start >> "$EVENTS"\n')
        node.chmod(0o755)
        claim, live = self.slots / ".e2e-1.fixture", self.slots / "1.live.json"
        claim.touch()
        for block in ("ps", "run"):
            with self.subTest(block=block):
                for path in (live, self.ready, self.release, self.events):
                    path.unlink(missing_ok=True)
                shutil.rmtree(self.env["RTC_STATE"], ignore_errors=True)
                os.link(claim, live)
                proc = self.start(rtc, "1", "create", claim.name, E2E_SLOT_CLAIM=str(claim),
                                  BLOCK=block, FIXTURE_AUTH_PORT=free_loopback_port())
                try:
                    self.started(proc)
                    live.unlink()
                    live.write_text("replacement")
                finally:
                    self.release.touch()
                self.assertIn("lost the slot claim", self.done(proc, 2))
                self.assertEqual(live.read_text(), "replacement")
                self.assertEqual(self.journal(), ["kit-start"] if block == "run" else [])

    def test_rtc_explicit_up_reuses_components_but_auto_run_never_adopts_them(self) -> None:
        state = Path(self.env["RTC_STATE"])
        rtc = self.install_real_rtc()
        (self.tmp / "bin/docker").write_text('''#!/bin/sh
action=$1
shift
case "$action" in
    ps)
        if [ "${LATE_KIT:-}" = 1 ] && [ ! -e "$READY.probed" ]; then touch "$READY.probed"; exit 0; fi
        if [ -f "$READY" ]; then
            for arg do
                case "$arg" in
                    label=*) [ "${arg#label=}" = "$(cat "$READY")" ] || exit 0 ;;
                esac
            done
            echo fixture-kit
        fi ;;
    run)
        echo kit-start >> "$EVENTS"
        : > "$READY"
        while [ "$#" -gt 0 ]; do
            if [ "$1" = --label ]; then printf '%s' "$2" > "$READY"; break; fi
            shift
        done
        if [ "${LATE_AUTH:-}" = 1 ]; then cp "$RTC_STATE/auth.saved" "$RTC_STATE/auth.pid"; fi ;;
    rm) echo kit-stop >> "$EVENTS"; unlink "$READY" ;;
    *) echo "unexpected-docker-$action" >> "$EVENTS"; exit 99 ;;
esac
''')
        state.mkdir(mode=0o700)
        script = self.repo / "e2e/rtc/authorization-service.mjs"
        script.parent.mkdir(parents=True)
        script.write_text('import { createServer } from "node:http";\n'
                          'createServer((_, res) => res.end("ok")).listen(0, "127.0.0.1", function () { console.log(this.address().port); });\n')
        (self.tmp / "bin/python3").unlink()
        with (state / "auth.log").open("w") as out, subprocess.Popen(
            ["node", str(script), f"--e2e-rtc-auth={state}"], cwd=self.repo, stdout=out,
        ) as process:
            try:
                deadline = time.monotonic() + 5
                while not (state / "auth.log").stat().st_size and time.monotonic() < deadline:
                    time.sleep(.02)
                port = int((state / "auth.log").read_text())
                (state / "auth.pid").write_text(str(process.pid))
                self.done(self.start(rtc, "1", "up", FIXTURE_AUTH_PORT=str(port)))  # Fill in only LiveKit.
                self.done(self.start(rtc, "1", "up", FIXTURE_AUTH_PORT=str(port)))  # Reuse both.
                self.done(self.start(SLOT, "1", "--rtc", "true", FIXTURE_AUTH_PORT=str(port)), 2)
                self.assertEqual(self.journal(), ["kit-start"])
                # A container found only after the runner armed cleanup still belongs to somebody else.
                pid_file = state / "auth.pid"
                pid_file.rename(state / "auth.saved")
                out = self.done(self.start(SLOT, "1", "--rtc", "true", FIXTURE_AUTH_PORT=free_loopback_port(),
                                           LATE_KIT="1"), 2)
                self.assertIn("RTC service already exists", out)
                self.assertTrue(self.ready.exists())
                self.assertEqual(self.journal(), ["kit-start"])
                # If auth appears during create, remove only the container that this invocation started.
                self.ready.unlink()
                out = self.done(self.start(SLOT, "1", "--rtc", "true", FIXTURE_AUTH_PORT=free_loopback_port(),
                                           LATE_AUTH="1"), 1)
                self.assertIn("authorization started concurrently", out)
                self.assertEqual(self.journal(), ["kit-start", "kit-start", "kit-stop"])
                self.assertFalse(self.ready.exists())
                self.assertEqual(int((state / "auth.pid").read_text()), process.pid)
                self.assertIsNone(process.poll())
                self.assertFalse(list(self.slots.iterdir()))
            finally:
                process.terminate()

    def test_rtc_down_distinguishes_absence_from_a_failed_probe_or_removal(self) -> None:
        self.install_real_rtc()
        (self.tmp / "bin/docker").write_text('''#!/bin/sh
case "$1" in
    ps) [ "${RTC_DOCKER:-}" != probe-failed ] || exit 7
        [ "${RTC_DOCKER:-}" != stop-failed ] || echo container-id ;;
    rm) exit 8 ;;
    *) exit 99 ;;
esac
''')
        state = Path(self.env["RTC_STATE"])
        self.env["FIXTURE_AUTH_PORT"] = free_loopback_port()
        (self.tmp / "bin/python3").unlink()  # Run RTC authorization PID and port checks, not the slot's stub.
        for mode in ("probe-failed", "stop-failed", "absent"):
            with self.subTest(mode=mode):
                state.mkdir(exist_ok=True)
                (state / "auth.log").touch()
                self.done(self.start("scripts/e2e-rtc.sh", "1", "down", RTC_DOCKER=mode), int(mode != "absent"))
                self.assertEqual(state.exists(), mode != "absent")

        # Same script name and uid are not enough: the stdout inode identifies the private slot log.
        state.mkdir()
        script = self.repo / "e2e/rtc/authorization-service.mjs"
        script.parent.mkdir(parents=True)
        script.write_text('import { createServer } from "node:net";\n'
                          'createServer().listen(0, "127.0.0.1", function () { console.log(this.address().port); });\n')
        for owned in (False, True):
            log = state / "auth.log" if owned else self.tmp / "other-slot.log"
            with log.open("w") as out, subprocess.Popen(["node", str(script.relative_to(self.repo))],
                    cwd=self.repo, stdout=out, stderr=out) as process:
                try:
                    deadline = time.monotonic() + 5
                    while not log.stat().st_size and time.monotonic() < deadline:
                        time.sleep(.02)
                    self.assertTrue(log.stat().st_size)
                    (state / "auth.pid").write_text(str(process.pid))
                    self.env["FIXTURE_AUTH_PORT"] = log.read_text().strip()
                    verified = owned and (Path("/proc/self/fd").is_dir() or (
                        sys.platform == "darwin" and Path("/usr/sbin/lsof").is_file()
                    ))
                    self.done(self.start("scripts/e2e-rtc.sh", "1", "down"), int(not verified))
                    if verified:
                        self.assertEqual(process.wait(timeout=3), -signal.SIGTERM)
                    else:
                        self.assertIsNone(process.poll())
                    self.assertEqual(state.exists(), not verified)
                finally:
                    if process.poll() is None:
                        process.terminate()

    def test_rtc_waits_for_port_refusal_only_after_stopping_owned_auth(self) -> None:
        rtc = self.install_real_rtc()
        (self.tmp / "bin/docker").write_text('#!/bin/sh\n[ "$1" = ps ]\n')
        # Drive the actual RTC shell and claim checks with a private, deterministic socket and clock.
        with (self.repo / "scripts/agent-stack/stack.py").open("a") as stack:
            stack.write('''
mode = os.environ["PROBE_MODE"]
clock = probes = 0
def record(event):
    with open(os.environ["EVENTS"], "a") as out:
        print(event, file=out)

def process_matches(pid, *markers, **kwargs):
    assert pid == 123
    return None if mode == "unknown" else mode != "unowned"

def stop_process(pid, marker, *, group, stdout):
    assert pid == 123 and not group and stdout is None
    assert marker.endswith("/" + Path(os.environ["E2E_SLOT_CLAIM"]).name)
    record("stop")

def sleep(seconds):
    global clock
    assert seconds > 0
    clock += seconds
    record(f"wait {clock}")

class Probe:
    def __enter__(self): return self
    def __exit__(self, *_): pass
    def settimeout(self, timeout): self.timeout = timeout
    def connect_ex(self, address):
        global clock, probes
        probes += 1
        assert probes < 60 and address == ("127.0.0.1", 12345)
        assert 0 < self.timeout <= min(0.5, 2 - clock) + 1e-9
        if mode == "busy":
            clock += self.timeout  # Even a slow probe must not overrun the deadline.
        record(f"probe {clock}")
        if mode == "lost" and probes == 2:
            live = Path(os.environ["E2E_LIVE_SLOTS_DIR"]) / "1.live.json"
            live.unlink()
            live.write_text("replacement")
        return errno.ECONNREFUSED if mode in ("transient", "lost") and probes > 1 else errno.EAGAIN

socket.socket = Probe
time.monotonic = lambda: clock
time.sleep = sleep
''')
        state = Path(self.env["RTC_STATE"])
        claim, live = self.slots / ".e2e-1.fixture", self.slots / "1.live.json"
        claim.touch()
        for mode, expected in (("transient", 0), ("busy", 1), ("startup", 2), ("unowned", 1), ("unknown", 1), ("lost", 2)):
            with self.subTest(mode=mode):
                live.unlink(missing_ok=True)
                self.events.unlink(missing_ok=True)
                os.link(claim, live)
                state.mkdir(exist_ok=True)
                (state / "auth.owner").write_text(claim.name)
                if mode != "startup":
                    (state / "auth.pid").write_text("123")
                else:
                    (state / "auth.pid").unlink(missing_ok=True)
                command = ("preflight",) if mode == "startup" else ("down", claim.name)
                out = self.done(self.start(rtc, "1", *command, E2E_SLOT_CLAIM=str(claim),
                                           PROBE_MODE=mode, FIXTURE_AUTH_PORT="12345"), expected, timeout=8)
                events = self.journal()
                if mode in ("startup", "unowned", "unknown"):
                    self.assertEqual(events, [] if mode == "unknown" else ["probe 0"])
                else:
                    self.assertEqual([event.split()[0] for event in events[:3]], ["stop", "probe", "wait"])
                    self.assertGreaterEqual(sum(event.startswith("probe ") for event in events), 2)
                if mode == "busy":
                    self.assertAlmostEqual(float(events[-1].split()[1]), 2)
                    self.assertIn("not confirmed free", out)
                self.assertEqual(state.exists(), mode != "transient")
                if mode == "lost":
                    self.assertEqual(live.read_text(), "replacement")
                    self.assertIn("lost the slot claim", out)
                else:
                    self.assertTrue(live.samefile(claim))

    def test_rtc_docker_failure_still_stops_only_owned_authorization(self) -> None:
        rtc = self.install_real_rtc()
        (self.tmp / "bin/docker").write_text('''#!/bin/sh
case "$1" in
    ps) case "$RTC_DOCKER" in
            probe|foreign|absent) exit 7 ;;
            lost) if [ -e "$READY" ]; then
                      live="$E2E_LIVE_SLOTS_DIR/1.live.json"
                      unlink "$live" && printf replacement > "$live"
                      exit 7
                  fi ;;
        esac
        echo container-id ;;
    rm) test "$*" = "rm -f container-id" || exit 99
        touch "$READY"
        exit 8 ;;
    *) exit 99 ;;
esac
''')
        state = Path(self.env["RTC_STATE"])
        claim, live = self.slots / ".e2e-1.fixture", self.slots / "1.live.json"
        claim.touch()
        code = ('import socket,time; s=socket.socket(); s.bind(("127.0.0.1",0)); s.listen(); '
                'print(s.getsockname()[1],flush=True); time.sleep(25)')
        for mode in ("probe", "remove", "lost", "foreign"):
            with self.subTest(mode=mode):
                live.unlink(missing_ok=True)
                self.ready.unlink(missing_ok=True)
                os.link(claim, live)
                state.mkdir(exist_ok=True)
                (state / "auth.owner").write_text(claim.name)
                owner = ".e2e-1.foreign" if mode == "foreign" else claim.name
                log = state / "auth.log"
                with log.open("w") as out, subprocess.Popen(
                    [sys.executable, "-c", code, f"--e2e-rtc-auth={state}/{owner}"], stdout=out, stderr=out,
                ) as process:
                    try:
                        deadline = time.monotonic() + 4
                        while not log.stat().st_size and time.monotonic() < deadline:
                            time.sleep(.02)
                        port = str(int(log.read_text()))
                        pid_file = state / "auth.pid"
                        pid_file.write_text(str(process.pid))
                        out = self.done(self.start(rtc, "1", "down", claim.name, E2E_SLOT_CLAIM=str(claim),
                                                   RTC_DOCKER=mode, FIXTURE_AUTH_PORT=port), 2 if mode == "lost" else 1)
                        self.assertEqual(pid_file.read_text(), str(process.pid))
                        if mode in ("lost", "foreign"):
                            self.assertIsNone(process.poll())
                        else:
                            self.assertEqual(process.wait(timeout=2), -signal.SIGTERM)
                            self.assertIn("LiveKit", out)
                        if mode == "lost":
                            self.assertEqual(live.read_text(), "replacement")
                        else:
                            self.assertTrue(live.samefile(claim))
                    finally:
                        if process.poll() is None:
                            process.terminate()
        shutil.rmtree(state)
        self.done(self.start(rtc, "1", "down", claim.name, E2E_SLOT_CLAIM=str(claim),
                             RTC_DOCKER="absent", FIXTURE_AUTH_PORT=free_loopback_port()), 1)

    def test_terminal_reads_input_and_ctrl_c_releases_the_slot(self) -> None:
        pid, terminal = pty.fork()
        if pid == 0:
            os.chdir(self.repo)
            check = ("import os,time; assert os.tcgetpgrp(0)==os.getpgrp(); "
                     "assert input()=='hello'; print('foreground-ready', flush=True); time.sleep(12)")
            os.execvpe("bash", ["bash", SLOT, "1", "--fresh", "python3", "-c", check], self.env)
        waited = 0
        output = bytearray()
        interrupted = False
        try:
            os.write(terminal, b"hello\n")
            os.set_blocking(terminal, False)
            for _ in range(400):
                try:
                    output.extend(os.read(terminal, 4096))
                except BlockingIOError:
                    pass
                except OSError as error:
                    if error.errno != errno.EIO:  # Linux reports EIO when the slave closes.
                        raise
                if not interrupted and b"foreground-ready" in output:
                    self.assertTrue((self.slots / "1.live.json").exists())
                    os.write(terminal, b"\x03")
                    interrupted = True
                waited, status = os.waitpid(pid, os.WNOHANG)
                if waited:
                    self.assertTrue(interrupted, output)
                    self.assertEqual(os.waitstatus_to_exitcode(status), 130, output)
                    self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "matrix-down", "agent-down"])
                    self.assertEqual(list(self.slots.iterdir()), [])
                    return
                time.sleep(.02)
            self.fail(output or "terminal command did not exit")
        finally:
            os.close(terminal)
            if not waited:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)

    def test_relative_claim_survives_snapshot_cd_and_is_released(self) -> None:
        runner = self.start(SLOT, "1", "--snapshot", "bash", "-c",
                            'test -f "$1/1.live.json"', "fixture", str(self.repo / "relative"),
                            E2E_LIVE_SLOTS_DIR="relative")
        self.done(runner)
        self.assertEqual(list((self.repo / "relative").iterdir()), [])

    def test_replacement_during_startup_or_command_is_not_reset_or_stopped(self) -> None:
        for during_rtc in (False, True):
            with self.subTest(during_rtc=during_rtc):
                cmd = ("--rtc", "false") if during_rtc else ("bash", "-c", f'touch "$READY"; {WAIT_FOR_RELEASE}')
                run = self.start(SLOT, "1", "--fresh", *cmd, BLOCK="rtc" if during_rtc else "")
                self.started(run)
                claim = self.slots / "1.live.json"
                with self.assertRaises(FileExistsError), claim.open("x"):
                    pass
                self.done(self.start(SLOT, "1", "preflight", E2E_SNAPSHOT_ROOT=str(self.tmp / "other")), 2)
                self.done(self.start(SLOT, "1", "--fresh", "true", E2E_SNAPSHOT_ROOT=str(self.tmp / "other")), 2)
                claim.unlink()
                claim = self.reserve()
                self.done(self.start(SLOT, "1", "up"))
                before = self.journal()
                self.release.touch()
                self.done(run, 2 if during_rtc else 1)
                self.assertEqual(self.journal(), before)
                self.assertEqual(list(self.slots.iterdir()), [claim])
                self.assertEqual(claim.read_text(), '{"status":"ready"}')
                self.done(self.start(SLOT, "1", "down"))
                self.assertEqual(self.journal()[len(before):], ["matrix-down", "agent-down", "rtc-down"])
                self.assertTrue(claim.exists())
                for path in (claim, self.ready, self.release):
                    path.unlink()

    @requires_flock
    def test_gate_waits_for_real_npm_and_its_child_before_teardown(self) -> None:
        sibling = self.reserve(2)
        run = self.start(GATE, ".", "--base", "HEAD", "--slot", "1")
        self.started(run)
        run.send_signal(signal.SIGTERM)
        self.done(run, 130)
        events = self.journal()
        self.assertEqual(events.count("matrix-down"), 2)  # One initial reset and one owned teardown.
        self.assertCountEqual(events[events.index("playwright-reaped") + 1:], ["rtc-down", "matrix-down", "agent-down"])
        self.assertEqual(list(self.slots.iterdir()), [sibling])

    def test_term_stops_ignored_int_and_escalates_past_ignored_term(self) -> None:
        for ignore_term in (False, True):
            command = ('trap "" TERM; ' if ignore_term else '') + 'echo $$ > "$READY"; exec sleep 12'
            run = self.start("-c", 'bash scripts/e2e-slot.sh 1 --fresh bash -c "$1" & wait $!', "fixture", command)
            self.started(run)
            sleeper = int(self.ready.read_text())
            # The only child of the launching shell is the slot runner.
            runner = int(subprocess.check_output(["pgrep", "-P", str(run.pid)]))
            os.kill(runner, signal.SIGTERM)
            try:
                self.done(run, 130, timeout=7)
            except subprocess.TimeoutExpired:
                os.kill(sleeper, signal.SIGKILL)
                self.fail("cancelled runner left its child active")
            with self.assertRaises(ProcessLookupError):
                os.kill(sleeper, 0)
            self.assertEqual(list(self.slots.iterdir()), [])
            self.assertEqual(self.journal()[-2:], ["matrix-down", "agent-down"])
            self.ready.unlink()

    def test_cancel_stops_detached_vite_even_when_playwright_outlasts_int(self) -> None:
        sibling = self.reserve(2)
        vite = self.repo / "node_modules/vite/bin/vite.js"
        vite.parent.mkdir(parents=True)
        vite.write_text('''const fs = require('node:fs');
const server = require('node:net').createServer(socket => socket.destroy());
server.listen(0, '127.0.0.1', () => {
  const ready = process.env.READY;
  fs.writeFileSync(ready + '.tmp', JSON.stringify([process.pid, server.address().port]));
  fs.renameSync(ready + '.tmp', ready);
});
setInterval(() => { if (fs.existsSync(process.env.READY + '.finish')) process.exit(); }, 20);
''')
        npx = self.tmp / "bin/npx"
        npx.write_text('''#!/bin/sh
if [ "$1" = vite ] && [ "$2" != build ]; then exec node node_modules/vite/bin/vite.js; fi
''' + npx.read_text().split("\n", 1)[1])
        playwright = self.tmp / "playwright.py"
        playwright.write_text('''import os, signal, subprocess, sys, time
from pathlib import Path
command = os.environ.get("E2E_SERVER_COMMAND", "npx vite --port " + os.environ["E2E_APP_PORT"])
Path(os.environ["READY"] + ".command").write_text(command)
with open(os.environ["READY"] + ".vite-log", "w") as log:
    web = subprocess.Popen(command, shell=True, start_new_session=True, stdout=log, stderr=log)
def stop(*_):
    os.killpg(web.pid, signal.SIGTERM)
    web.wait(timeout=2)
    sys.exit(130)
signal.signal(signal.SIGINT, stop if sys.argv[1] == "normal" else signal.SIG_IGN)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
Path(os.environ["READY"] + ".group").write_text(str(os.getpgrp()))
time.sleep(20)
''')

        def listening(port: int) -> bool:
            with socket.socket() as probe:
                probe.settimeout(.2)
                return probe.connect_ex(("127.0.0.1", port)) == 0

        for mode in ("normal", "forced", "stalled"):
            with self.subTest(mode=mode):
                preview = mode != "normal" and shutil.which("flock") is not None
                opts = ("--preview",) if preview else ("--fresh",)
                run = self.start(SLOT, "1", *opts, sys.executable, str(playwright), mode)
                self.started(run)
                pid, port = json.loads(self.ready.read_text())
                playwright_group = Path(f"{self.ready}.group")
                paused = False
                try:
                    deadline = time.monotonic() + 2
                    while not playwright_group.exists() and time.monotonic() < deadline:
                        time.sleep(.02)
                    self.assertNotEqual(os.getpgid(pid), int(playwright_group.read_text()))
                    self.assertTrue(listening(port))
                    if mode == "stalled":
                        os.kill(pid, signal.SIGSTOP)
                        paused = True
                    run.send_signal(signal.SIGTERM)
                    output = self.done(run, 130, timeout=14)
                    if mode != "stalled":
                        self.assertEqual(list(self.slots.iterdir()), [sibling])
                        self.assertFalse(listening(port), "detached Vite still listens after claim release")
                        continue
                    live = self.slots / "1.live.json"
                    claim, = self.slots.glob(".e2e-1.*")
                    self.assertTrue(live.samefile(claim))
                    self.assertTrue(listening(port))
                    self.assertIn("cannot confirm managed Vite exited", output)
                    self.assertIn("e2e-vite.py stop", output)
                    os.kill(pid, signal.SIGCONT)
                    paused = False
                    deadline = time.monotonic() + 2
                    while listening(port) and time.monotonic() < deadline:
                        time.sleep(.02)
                    self.assertFalse(listening(port))
                    late = subprocess.run(Path(f"{self.ready}.command").read_text(), shell=True, timeout=2,
                                          cwd=self.snapshots / "slot-1" if preview else self.repo,
                                          env=self.env | {"E2E_SLOT_CLAIM": str(claim),
                                                          "E2E_SLOT_VITE_HELPER": str(self.repo / "scripts/e2e-vite.py"),
                                                          "E2E_SLOT_VITE_PERMIT": str(self.snapshots / f"{claim.name}.vite")},
                                          capture_output=True, text=True)
                    self.assertNotEqual(late.returncode, 0)
                    self.assertIn("managed Vite launch refused", late.stderr)
                    self.assertTrue(live.samefile(claim))
                finally:
                    if paused:
                        os.kill(pid, signal.SIGCONT)
                    self.release.touch()
                    deadline = time.monotonic() + 2
                    while listening(port) and time.monotonic() < deadline:
                        time.sleep(.02)
                    self.ready.unlink()
                    self.release.unlink()
                    playwright_group.unlink()

    def test_slot_preserves_a_caller_supplied_dev_server_command(self) -> None:
        for command in ("caller server", ""):
            with self.subTest(command=command):
                self.done(self.start(SLOT, "1", "--fresh", "bash", "-uc", 'test "$E2E_SERVER_COMMAND" = "$1"',
                                     "bash", command, E2E_SERVER_COMMAND=command))

    def test_managed_vite_reads_child_port_at_launch(self) -> None:
        node = self.tmp / "bin/node"
        node.write_text('''#!/bin/sh
test "$1" = --import && test "$3" = node_modules/vite/bin/vite.js || exit 9
shift 3
printf '%s\\n' "$@" > "$READY"
''')
        node.chmod(0o755)
        self.env.pop("E2E_PORT", None)
        payload = f"47123; touch {self.ready}.unexpected"
        for mode in (("--fresh", "--preview") if shutil.which("flock") else ("--fresh",)):
            for inherited, port in ((None, None), ("47123", None), ("47123", "47124"), (None, payload)):
                with self.subTest(mode=mode, inherited=inherited, port=port):
                    child = ("env", f"E2E_PORT={port}") if port is not None else ()
                    overrides = {"E2E_PORT": inherited} if inherited is not None else {}
                    self.done(self.start(SLOT, "1", mode, *child, "sh", "-c", 'exec sh -c "$E2E_SERVER_COMMAND"',
                                         **overrides))
                    args = ["--port", port or inherited or "4301", "--strictPort"]
                    if mode == "--preview":
                        args = ["preview", "--host", "127.0.0.1", *args,
                                "--outDir", f"../builds/{self.sha}"]
                    self.assertEqual(self.ready.read_text().splitlines(), args)
                    self.assertFalse(Path(f"{self.ready}.unexpected").exists())
                    self.assertEqual(list(self.slots.iterdir()), [])

    def test_screenshot_wrapper_selects_its_own_dev_port_and_flags(self) -> None:
        self.env.pop("E2E_PORT", None)
        self.env.pop("E2E_REUSE_EXISTING_SERVER", None)
        script = "scripts/appstore-screenshots.sh"
        shutil.copy(REPOSITORY / script, self.repo / script)
        fixture = self.repo / "scripts/appstore-fixture-up.sh"
        fixture.write_text('#!/bin/sh\ntest "$1" = --print-env\n')
        fixture.chmod(0o755)
        commands = self.tmp / "capture-bin"
        commands.mkdir()
        for name, body in {
            "node": 'test "$1" = -e && printf "47123\\n"',
            "mkdir": 'test "$*" = "-p $PWD/ios/App/fastlane/screenshots/en-US"',
            "find": 'test "$1" = "$PWD/ios/App/fastlane/screenshots/en-US"',
            "npx": 'test "$*" = "playwright test e2e/diagnostics/app-store-screenshots.spec.ts --project=chromium" || exit 8\n'
                   'printf "%s\\n" "$E2E_PORT" "$E2E_SERVER_COMMAND" "$E2E_REUSE_EXISTING_SERVER" > "$READY"',
        }.items():
            command = commands / name
            command.write_text(f"#!/bin/sh\n{body}\n")
            command.chmod(0o755)
        for managed, inherited, later, fixed_port in ((False, "", "", ""), (True, "", "", ""),
                                                      (True, "caller server", "", ""),
                                                      (True, "", "nested server", ""), (True, "", "", "47234")):
            with self.subTest(managed=managed, inherited=inherited, later=later, fixed_port=fixed_port):
                runner = (SLOT, "1", "--fresh") if managed else ("-c", 'exec "$@"', "capture")
                invoke = ["env", f"PATH={commands}{os.pathsep}{self.env['PATH']}"]
                if later:
                    invoke.append(f"E2E_SERVER_COMMAND={later}")
                supplied = {k: v for k, v in {"E2E_SERVER_COMMAND": inherited, "E2E_PORT": fixed_port}.items() if v}
                self.done(self.start(*runner, *invoke, "bash", script, **supplied))
                port, server, reuse = self.ready.read_text().splitlines()
                self.assertEqual((port, reuse), (fixed_port or "47123", "0"))
                flags = ["--host", "127.0.0.1", "--port", port, "--strictPort", "--force"]
                if inherited or later:
                    self.assertEqual(server, inherited or later)
                elif managed:
                    self.assertEqual(shlex.split(server)[-6:], flags)
                    self.assertIn('"$E2E_SLOT_VITE_HELPER"', server)
                else:
                    self.assertEqual(shlex.split(server), ["npm", "run", "start", "--", *flags])
                self.assertFalse((self.repo / "ios").exists())
                self.assertEqual(list(self.slots.iterdir()), [])

    @requires_flock
    def test_duplicate_real_work_launch_cannot_teardown_the_winner(self) -> None:
        remote = self.tmp / "remote"
        remote.write_text('''#!/bin/bash
set -euo pipefail
while [[ "$1" = --* ]]; do
  case "$1" in
    --env)
      assignment=$2
      case "$assignment" in
        E2E_SNAPSHOT_ROOT=/tmp/*|E2E_AGENT_STACK_ROOT=/tmp/*)
          assignment="${assignment%%=*}=$FIXTURE/${assignment#*=/tmp/}" ;;
      esac
      export "$assignment"
      shift 2 ;;
    --artifacts) shift ;;
    --timeout) shift 2 ;;
    *) exit 91 ;;
  esac
done
git clone -q "$PWD" "$MATRIX_JOB"
cd "$MATRIX_JOB"
git checkout -q --detach "$2"
mkdir node_modules
shift 3
"$@" || rc=$?
printf 'mrc: test results in %s/test-results\n' "$MATRIX_JOB"
exit "${rc:-0}"
''')
        remote.chmod(0o755)
        # Remap even the old launcher's fixed /tmp path into this test's private tree.
        mktemp = self.tmp / "bin/mktemp"
        mktemp.write_text(f'''#!/bin/bash
if [[ "$1" = -d && "$2" = /tmp/rw-* ]]; then set -- -d "$FIXTURE/${{2#/tmp/}}"; fi
exec "{shutil.which('mktemp')}" "$@"
''')
        mktemp.chmod(0o755)
        npx = self.tmp / "bin/npx"
        npx.write_text(f'''#!/bin/sh
if [ "$1" = playwright ]; then
  mkdir -p test-results/perf/real-work "$E2E_AGENT_STACK_ROOT/slot-1" "$E2E_SNAPSHOT_ROOT/builds/{self.sha}/assets"
  printf 'fixture' >test-results/perf/real-work/score.json
  printf 'asset' >"$E2E_SNAPSHOT_ROOT/builds/{self.sha}/assets/entry.js"
  touch test-results/perf/real-work/not-a-result "$E2E_AGENT_STACK_ROOT/slot-1/state.json"
  ln -s "$FIXTURE/outside.json" test-results/perf/real-work/link.json
  printf '%s' "$E2E_AGENT_STACK_ROOT" >"$READY"
  {WAIT_FOR_RELEASE}
  exit 0
fi
''' + FAKE_NPX.split("\n", 1)[1])
        (self.tmp / "outside.json").write_text("not a perf result")

        def matrix(name: str, **overrides: str) -> subprocess.Popen[str]:
            return self.start(MATRIX, self.sha, str(self.tmp / "matrix"), "dev:1", MRC_REMOTE_TEST=str(remote),
                              MATRIX_JOB=str(self.tmp / f"job-{name}"), FIXTURE=str(self.tmp), **overrides)

        out = self.tmp / "matrix"
        winner = matrix("winner")
        try:
            self.started(winner)
            agents = Path(self.ready.read_text())
            failure = self.done(matrix("duplicate"), 1)
            self.assertIn("exit 2, no perf results", failure)
            logs = [log.read_text() for log in out.glob("logs.*/dev-1.log")]
            self.assertEqual(len(logs), 2)
            self.assertEqual(sum("claims the slot" in log for log in logs), 1)
            with self.subTest(check="no loser cleanup"):
                self.assertEqual(self.journal(), ["matrix-down", "matrix-up"])
            with self.subTest(check="winner's tree intact"):
                self.assertTrue((agents / "slot-1/state.json").exists())
                self.assertTrue((agents.parent / "snap/slot-1/test-results/perf/real-work/score.json").exists())
            with self.subTest(check="no borrowed results"):
                self.assertFalse((out / "dev-1").exists())
        finally:
            self.release.touch()
        self.done(winner)
        self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "matrix-down", "agent-down"])
        self.assertEqual(list(self.slots.iterdir()), [])
        self.assertFalse(agents.parent.exists())
        results = out / "dev-1"
        self.assertEqual(sorted(str(file.relative_to(results)) for file in results.rglob("*") if file.is_file()),
                         ["score.json", "served-build/assets/entry.js"])

        self.ready.unlink()
        self.done(matrix("uncertain", MATRIX_STOP_FAIL="1"), 1)
        retained = Path(self.ready.read_text())
        self.assertNotEqual(agents, retained)
        self.assertTrue((retained / "slot-1/state.json").exists())
        self.assertEqual(self.journal()[-4:], ["matrix-down", "matrix-up", "matrix-down", "agent-down"])
        self.assertEqual((results / "score.json").read_text(), "fixture")

    @requires_flock
    def test_historical_perf_uses_pinned_workload_and_current_stack_teardown(self) -> None:
        git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false"]
        for relative, content in {
            "e2e/perf/real-work.live.spec.ts": "pinned benchmark, including an old afterAll\n",
            "e2e/helpers/agentStack.ts": LEGACY_AGENT_HELPER,
            "e2e/sidebar/phone-nav-drawer.spec.ts": (REPOSITORY / "e2e/sidebar/phone-nav-drawer.spec.ts").read_text(),
            "scripts/agent-stack/stub_model.py": "pinned workload model\n",
            "scripts/matrix_http.py": "# fixture\n",
        }.items():
            target = self.repo / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content)
        subprocess.run([*git, "add", ".", ":!node_modules"], cwd=self.repo, check=True, timeout=10)
        subprocess.run([*git, "commit", "-qm", "pinned benchmark"], cwd=self.repo, check=True, timeout=10)
        # Only the remote target commit has these historical destructive entry points.
        historical = 'echo historical-runner >> "$EVENTS"; exit 77\n'
        slot, agent = self.repo / SLOT, self.repo / "scripts/agent-stack/stack.py"
        guarded = slot.read_text(), agent.read_text()
        slot.write_text(historical)
        agent.write_text('raise SystemExit("historical stack invoked")\n')
        subprocess.run([*git, "commit", "-qam", "old lifecycle"], cwd=self.repo, check=True, timeout=10)
        pinned = subprocess.check_output([*git, "rev-parse", "HEAD"], cwd=self.repo, text=True, timeout=10).strip()
        slot.write_text(guarded[0])
        agent.write_text(guarded[1])
        remote = self.tmp / "remote"
        remote.write_text('''#!/bin/bash
set -eu
while [[ "$1" = --* ]]; do
    case "$1" in --artifacts) shift ;; --env) export "$2"; shift 2 ;; --timeout) shift 2 ;; *) exit 90 ;; esac
done
git clone -q "$PWD" "$MATRIX_JOB"
cd "$MATRIX_JOB"
git checkout -q --detach "$2"
mkdir -p node_modules/vite/bin
printf '%s\n' 'if (process.argv[2] !== "preview") process.exit(95);' > node_modules/vite/bin/vite.js
touch node_modules/pinned-deps
shift 3
"$@" || rc=$?
printf 'mrc: test results in %s/test-results\n' "$MATRIX_JOB"
exit "${rc:-0}"
''')
        remote.chmod(0o755)
        mktemp = self.tmp / "bin/mktemp"
        mktemp.write_text(f'''#!/bin/bash
if [[ "$1" = -d && "$2" = /tmp/rw-* ]]; then set -- -d "$FIXTURE/${{2#/tmp/}}"; fi
exec "{shutil.which('mktemp')}" "$@"
''')
        mktemp.chmod(0o755)
        (self.tmp / "bin/npx").write_text('''#!/bin/sh
set -eu
test -f node_modules/pinned-deps
test "$MINDROOM_BUILD_VERSION" = "$PINNED"
grep -q 'pinned workload model' scripts/agent-stack/stub_model.py
if [ "$1" = playwright ]; then
    grep -q 'pinned benchmark' "$3"
    grep -Fxq 'raise SystemExit("historical stack invoked")' scripts/agent-stack/stack.py
    entry=$(node --input-type=module -e 'import {STACK_SCRIPT} from "./e2e/helpers/agentStack.ts"; console.log(STACK_SCRIPT)')
    if [ "${REASSIGN:-}" = 1 ]; then
        live="$E2E_LIVE_SLOTS_DIR/1.live.json"
        unlink "$live"
        printf replacement > "$live"
    else
        node - <<'JS'
const source = require('node:fs').readFileSync('e2e/sidebar/phone-nav-drawer.spec.ts', 'utf8');
const skip = source.match(/E2E_SERVER_COMMAND\\?\\.includes\\('(vite preview)'\\)/);
if (!skip || !process.env.E2E_SERVER_COMMAND.includes(` ${skip[1]} `)) {
  throw new Error('Archived source-module preview skip must not depend on the permit filename');
}
JS
        sh -c "$E2E_SERVER_COMMAND"
        python3 "$entry" 1 up --agents 2
    fi
    python3 "$entry" 1 down || echo historical-afterAll-failed >> "$EVENTS"
    printf 'benchmark-ended\\n' >> "$EVENTS"
    mkdir -p test-results/perf/real-work
    printf '{}' >test-results/perf/real-work/score.json
    if [ -n "${PLAYWRIGHT_JSON_OUTPUT_FILE:-}" ]; then
        printf '%s\\n' '{"suites":[{"specs":[{"tests":[{"status":"expected","results":[]}]}]}]}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
    fi
    exit 0
fi
''' + FAKE_NPX.split("\n", 1)[1])
        out = self.tmp / "matrix"
        self.done(self.start(MATRIX, pinned, str(out), "dev:1", MRC_REMOTE_TEST=str(remote),
                             PINNED=pinned, MATRIX_JOB=str(self.tmp / "historical-job"), FIXTURE=str(self.tmp)))
        self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "agent-down", "benchmark-ended",
                                          "matrix-down", "agent-down"])
        self.assertTrue((out / "dev-1/score.json").is_file())
        self.assertEqual(list(self.slots.iterdir()), [])

        (self.repo / "node_modules/pinned-deps").touch()
        self.done(self.start(SUITE, "--rev", pinned, "--slots", "1", "e2e/perf/real-work.live.spec.ts",
                             PINNED=pinned, REASSIGN="1"), 1)
        self.assertEqual(self.journal()[6:], ["matrix-down", "matrix-up", "historical-afterAll-failed", "benchmark-ended"])
        replacement = self.slots / "1.live.json"
        self.assertEqual(replacement.read_text(), "replacement")
        self.assertEqual(agent.read_text(), guarded[1])
        replacement.unlink()

        original = self.tmp / "shared-stack.py"
        original.write_text("never write through a snapshot symlink\n")
        agent.unlink()
        agent.symlink_to(original)
        subprocess.run([*git, "commit", "-qam", "unsupported symlinked lifecycle"], cwd=self.repo, check=True, timeout=10)
        agent.unlink()
        agent.write_text(guarded[1])
        events = self.journal()
        out = self.done(self.start(SLOT, "1", "--snapshot", "false"), 2)
        self.assertIn("incompatible agent fixture", out)
        self.assertEqual(self.journal(), events)
        self.assertEqual(original.read_text(), "never write through a snapshot symlink\n")
        self.assertFalse(list(self.slots.iterdir()))

        helper = self.repo / "e2e/helpers/agentStack.ts"
        helper.write_text("// stack.py with a nonstandard fixture entry\n")
        subprocess.run([*git, "commit", "-qam", "unsupported historical helper"], cwd=self.repo, check=True, timeout=10)
        out = self.done(self.start(SLOT, "1", "--snapshot", "false"), 2)
        self.assertIn("incompatible agent fixture", out)
        self.assertEqual(self.journal(), events)

    def test_backend_vacancy_is_checked_by_stack_owner(self) -> None:
        shutil.copy(REPOSITORY / "scripts/matrix_http.py", self.repo / "scripts/matrix_http.py")
        stack = "scripts/agent-stack/stack.py"
        source = (REPOSITORY / stack).read_text()
        # Keep real lock, state and PID checks without opening the fixed service ports.
        probe = "                    with socket.socket() as probe:"
        self.assertEqual(source.count(probe), 1)
        (self.repo / stack).write_text(source.replace(probe, """                    from unittest.mock import Mock
                    vacant_socket = Mock(connect_ex=Mock(return_value=errno.ECONNREFUSED))
                    with contextlib.nullcontext(vacant_socket) as probe:"""))
        root = self.tmp / "relative-agents"
        state = root / "slot-1/state.json"
        state.parent.mkdir(parents=True)
        runner = (SLOT, "1", "--snapshot", "true")
        env = {"E2E_AGENT_STACK_ROOT": "../relative-agents"}
        alias = self.repo / "../relative-agents/slot-1"
        invalid = self.repo / "unsafe-root"
        invalid.symlink_to(root, target_is_directory=True)
        self.assertIn("refusing", self.done(self.start(*runner, E2E_AGENT_STACK_ROOT=str(invalid)), 1))
        linked_slot = self.tmp / "linked-slot"
        linked_slot.mkdir(mode=0o700)
        slot_link = linked_slot / "slot-1"
        slot_link.symlink_to(state.parent, target_is_directory=True)
        # A status/down through the slot leaf must never chmod or remove anything in its target.
        state.parent.chmod(0o755)
        self.done(self.start("-c", 'python3 scripts/agent-stack/stack.py 1 down',
                             E2E_AGENT_STACK_ROOT=str(linked_slot)), 1)
        self.assertTrue(slot_link.is_symlink())
        self.assertEqual(state.parent.stat().st_mode & 0o777, 0o755)
        with (root / "slot-1.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.done(self.start(*runner, **env), 2)
        command = ["python3", "-c", "import time; time.sleep(90)", "--storage-path"]
        with (subprocess.Popen([*command, str(state.parent / "storage")], start_new_session=True) as owned,
              subprocess.Popen([*command, str(alias / "storage")], start_new_session=True) as legacy,
              subprocess.Popen(["sleep", "90"]) as unrelated):
            try:
                for spelling, request, process in ((state.parent, env, owned),
                                                    (alias, {"E2E_AGENT_STACK_ROOT": str(root)}, legacy)):
                    with self.subTest(spelling=spelling):
                        # Do not probe a child still between fork and exec, or expired by fixture load.
                        self.assertIsNone(process.poll())
                        state.parent.mkdir(exist_ok=True)
                        self.events.write_text("")
                        self.assertTrue(spelling.samefile(state.parent))
                        payload = {"ready": True, "dir": str(spelling), "pids": {"backend": process.pid}}
                        for name in ("backend", "stub", "runner"):
                            payload["pids"] = {"backend": unrelated.pid, name: process.pid}
                            state.write_text(json.dumps(payload))
                            self.done(self.start(SLOT, "1", "--fresh", "true", **request), 2)
                            self.assertEqual(json.loads(state.read_text()), payload)
                            self.assertIsNone(process.poll())
                            self.assertEqual(self.journal(), [])
                state.parent.mkdir(exist_ok=True)
                self.events.write_text("")
                for contents in ("{", json.dumps({"ready": False, "pids": {"stub": unrelated.pid}}),
                                 json.dumps({"ready": True, "pids": {"backend": "invalid"}})):
                    state.write_text(contents)
                    self.done(self.start(*runner, **env), 2)
                    self.assertEqual(state.read_text(), contents)
                    self.assertEqual(self.journal(), [])
                state.write_text(json.dumps({"ready": True, "pids": {"backend": unrelated.pid}}))
                self.done(self.start(*runner, **env))
                self.assertIsNone(unrelated.poll())
            finally:
                owned.terminate()
                legacy.terminate()
                unrelated.terminate()
        self.assertFalse(state.exists())
        self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "matrix-down"])
        self.assertEqual(list(self.slots.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
