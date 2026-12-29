"""Slot ownership and cancellation, with every service operation intercepted."""

from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import re
import shutil
import signal
import subprocess
import time
import unittest
from pathlib import Path

from scripts.test_e2e_plugin_dirs import FAKE_NPX, REPOSITORY, PluginDirTestCase

SLOT = "scripts/e2e-slot.sh"
SUITE = "scripts/e2e-suite.sh"
GATE = "scripts/push-gate.sh"
WAIT_FOR_RELEASE = 'while [ ! -f "$READY.finish" ]; do sleep .02; done'


class SlotOwnershipTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        gate = (REPOSITORY / GATE).read_text()
        rtc, _, _ = (REPOSITORY / "scripts/e2e-rtc.sh").read_text().partition("  up)\n")
        rtc = rtc.replace('state="/tmp/mindroom-client-e2e-rtc-$slot"', 'state="$RTC_STATE"')
        self.assertIn('state="$RTC_STATE"', rtc)
        self.repo, self.sha = self.repository({
            **dict.fromkeys((SLOT, SUITE, GATE, "scripts/private-dir.sh", "scripts/e2e-results-tsv.mjs"), ""),
            **dict.fromkeys(re.findall(r"^  (e2e/\S+\.spec\.ts) +#", gate, re.M), "// scripts/e2e-rtc.sh\n"),
            "scripts/e2e-rtc.sh": rtc + f'''  up|down)
    echo "rtc-$2" >> "$EVENTS"
    if [ "$2:${{BLOCK:-}}" = up:rtc ]; then touch "$READY"; {WAIT_FOR_RELEASE}; fi
    ;;
esac
''',
            "scripts/agent-stack/stack.py": 'import os,sys\nif sys.argv[2] == "down": print("agent-down", file=open(os.environ["EVENTS"], "a"))\n',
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
    inspect) [ "${LIVEKIT:-}" = 1 ]; exit ;;
    ps)
        test "$*" = "ps --all --filter label=com.docker.compose.project=$COMPOSE_PROJECT_NAME --format state={{.State}}" || exit 99
        printf '%s\\n' "$COMPOSE_PROJECT_NAME" >> "$PROJECTS_LOG"
        [ "${PROJECT_STATE:-}" != error ] || exit 1
        [ -z "${PROJECT_STATE:-}" ] || printf 'state=%s\\n' "$PROJECT_STATE"
        ;;
    compose) for arg; do case "$arg" in up|down) echo "matrix-$arg:$COMPOSE_PROJECT_NAME" >> "$EVENTS";; esac; done ;;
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

    def start(self, *args: str, **overrides: str) -> subprocess.Popen[str]:
        proc = subprocess.Popen(["bash", *args], cwd=self.repo, env=self.env | overrides, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        def clean() -> None:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
            proc.communicate(timeout=16)
        self.addCleanup(clean)
        return proc

    def done(self, proc: subprocess.Popen[str], expected: int = 0, timeout: int = 16) -> str:
        out, _ = proc.communicate(timeout=timeout)
        self.assertEqual(proc.returncode, expected, out)
        return out

    def started(self, proc: subprocess.Popen[str]) -> None:
        for _ in range(500):
            if self.ready.exists():
                return
            if proc.poll() is not None:
                self.fail(proc.communicate()[0])
            time.sleep(.02)
        self.fail("fixture did not start")

    def reserve(self, slot: int = 1) -> Path:
        claim = self.slots / f"{slot}.live.json"
        with claim.open("x") as marker:
            marker.write('{"status":"ready"}')
        return claim

    def journal(self) -> list[str]:
        return self.events.read_text().replace(":mindroom-client-e2e-1", "").splitlines() if self.events.exists() else []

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
        cases = (("1", "28101"), ("0", "4200"), ("0", "28008"))
        for n, port in cases:
            with self.subTest(slot=n, port=port):
                self.assertIn(f"port {port}", self.done(self.start(
                    SUITE, "--slots", n, "e2e/shell/smoke.live.spec.ts", BUSY_PORT=port), 2))
                self.done(self.start(SLOT, n, "--fresh", "true", BUSY_PORT=port), 2)
        self.assertEqual(self.ports_log.read_text().splitlines(), ["1 4301 28101"] * 2 + ["0 4200 28008"] * 4)
        gate = self.start(GATE, ".", "--base", "HEAD", "--slot", "1", BUSY_PORT="28101")
        self.done(gate, 1)
        log, = (self.tmp / "gate").glob("*/logs/e2e.log")
        self.assertIn("port 28101", log.read_text())
        self.assertTrue((self.snapshots / "builds" / self.sha / ".complete").is_file())
        self.done(self.start(SLOT, "1", "true", BUSY_PORT="28101"))  # Non-fresh reuse still works.
        self.assertEqual(self.journal(), [])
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
                         ["mindroom-client-e2e"] * 7 + ["mindroom-client-e2e-1"] * 2)

    def test_gate_uses_its_own_orchestrators_for_older_checkout(self) -> None:
        # These stand in for old helpers without the build or preflight subcommands.
        target = self.repo / "older"
        subprocess.run(["git", "clone", "-q", str(self.repo), str(target)], check=True, timeout=10)
        for script in (SLOT, SUITE):
            (target / script).write_text('echo "incompatible target helper" >&2; exit 92\n')
        git = ["git", "-C", str(target), "-c", "user.name=fixture", "-c", "user.email=fixture@example.org"]
        subprocess.run([*git, "commit", "-aqm", "Old helpers", "--no-gpg-sign"], check=True, timeout=10)
        # Real npm must find the spec executable through the target checkout, not our own.
        (target / "node_modules").mkdir()
        (self.repo / "node_modules/.bin").rename(target / "node_modules/.bin")
        run = self.start(GATE, str(target), "--base", "HEAD^", "--slot", "1")
        self.started(run)
        run.send_signal(signal.SIGTERM)
        self.done(run, 130)
        target_sha = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True, timeout=10).strip()
        self.assertTrue((self.snapshots / "builds" / target_sha / ".complete").is_file())
        self.assertIn("playwright-reaped", self.journal())
        self.assertEqual(list(self.slots.iterdir()), [])

    def test_operator_up_is_discoverable_while_reserved(self) -> None:
        claim = self.reserve()
        # The external live wrapper still checks for this literal condition before calling up.
        self.assertTrue('"$1" = up' in (self.repo / SLOT).read_text(), "live.py cannot discover operator up")
        for action in ("up", "down"):
            self.done(self.start(SLOT, "1", action, PROJECT_STATE="error"))
            self.assertTrue(claim.exists())
        self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "matrix-down", "agent-down", "rtc-down"])

    def test_fresh_refuses_existing_rtc(self) -> None:
        rtc = Path(self.env["RTC_STATE"])
        rtc.mkdir()
        for livekit in ("1", "0"):
            if livekit == "0":
                (rtc / "auth.pid").write_text(str(os.getpid()))
            self.assertIn("RTC", self.done(self.start(SLOT, "1", "--fresh", "--rtc", "true",
                                                      LIVEKIT=livekit), 2))
        self.assertEqual(self.journal(), [])
        self.assertEqual(list(self.slots.iterdir()), [])

    def test_terminal_reads_foreground_input(self) -> None:
        pid, terminal = pty.fork()
        if pid == 0:
            os.chdir(self.repo)
            check = "import os; assert os.tcgetpgrp(0)==os.getpgrp(); assert input()=='hello'"
            os.execvpe("bash", ["bash", SLOT, "1", "--fresh", "python3", "-c", check], self.env)
        waited = 0
        output = bytearray()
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
                waited, status = os.waitpid(pid, os.WNOHANG)
                if waited:
                    self.assertEqual(os.waitstatus_to_exitcode(status), 0, output)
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
                self.done(run, 2 if during_rtc else 0)
                self.assertEqual(self.journal(), before)
                self.assertEqual(list(self.slots.iterdir()), [claim])
                self.assertEqual(claim.read_text(), '{"status":"ready"}')
                self.done(self.start(SLOT, "1", "down"))
                self.assertEqual(self.journal()[len(before):], ["matrix-down", "agent-down", "rtc-down"])
                self.assertTrue(claim.exists())
                for path in (claim, self.ready, self.release):
                    path.unlink()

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

    def test_backend_vacancy_is_checked_by_stack_owner(self) -> None:
        for script in ("agent-stack/stack.py", "matrix_http.py"):
            shutil.copy(REPOSITORY / "scripts" / script, self.repo / "scripts" / script)
        root = self.repo / "relative-agents"
        state = root / "slot-1/state.json"
        state.parent.mkdir(parents=True)
        runner = (SLOT, "1", "--snapshot", "true")
        env = {"E2E_AGENT_STACK_ROOT": "relative-agents"}
        invalid = self.repo / "unsafe-root"
        invalid.symlink_to(root, target_is_directory=True)
        self.assertIn("refusing", self.done(self.start(*runner, E2E_AGENT_STACK_ROOT=str(invalid)), 1))
        with (root / "slot-1.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.done(self.start(*runner, **env), 2)
        with subprocess.Popen(["python3", "-c", "import time; time.sleep(20)", str(state.parent)],
                              start_new_session=True) as owned, subprocess.Popen(["sleep", "20"]) as unrelated:
            try:
                for pids in ({"backend": owned.pid}, {"backend": unrelated.pid, "stub": owned.pid},
                             {"backend": unrelated.pid, "runner": owned.pid}):
                    state.write_text(json.dumps({"ready": True, "pids": pids}))
                    self.done(self.start(*runner, **env), 2)
                    self.assertTrue(state.exists())
                    self.assertIsNone(owned.poll())
                    self.assertEqual(self.journal(), [])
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
                unrelated.terminate()
        self.assertFalse(state.exists())
        self.assertEqual(self.journal(), ["matrix-down", "matrix-up", "matrix-down"])
        self.assertEqual(list(self.slots.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
