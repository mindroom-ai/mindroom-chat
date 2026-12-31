"""Slot and cancellation flows using a throwaway checkout and fake Docker and npx."""

from __future__ import annotations

import errno
import json
import re
import shutil
import socket
import subprocess
import sys
import time
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from scripts.test_e2e_plugin_dirs import FAKE_NPX, HAS_FLOCK, REPOSITORY, PluginDirTestCase

DOCKER = """#!/usr/bin/env bash
printf '%s\n' "$*" >> "$DOCKER_LOG"
case "$1" in
  ps)
    if [[ -f "$STATE/hang-probe" ]]; then exec block; fi
    printf '%s' "${DOCKER_STATES:-}"; exit "${DOCKER_PROBE_STATUS:-0}" ;;
esac
if [[ "$*" == *'down --volumes'* && -f "$STATE/fail-down" ]]; then exit 1; fi
if [[ "$*" == *'down --volumes'* ]]; then
  if [[ -f "$STATE/command-running" || -f "$STATE/running-$COMPOSE_PROJECT_NAME" ]]; then
    touch "$STATE/down-too-soon"
  fi
  hold="$STATE/hold-$COMPOSE_PROJECT_NAME"
  if [[ -f "$hold" ]]; then
    touch "$STATE/teardown-$COMPOSE_PROJECT_NAME"
    while [[ -f "$hold" && ! -e "$STATE/finish-command" ]]; do sleep 0.05; done
  fi
fi
"""
WAIT = """trap 'rm -f "$STATE/command-running"; exit 0' INT TERM
touch "$STATE/command-running"
while [ ! -e "$STATE/finish-command" ]; do sleep 0.1; done
rm -f "$STATE/command-running"
"""
# The listener starts in a separate session, as Playwright's web server does.
DETACHED_WORKLOAD = '''
import os, signal, socket, subprocess, sys, time
from pathlib import Path

mode, port = sys.argv[1:]
state = Path(os.environ["STATE"])
ready = state / "listener-ready"
if mode == "listener":
    try:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", int(port)))
            listener.listen()
            ready.touch()
            deadline = time.monotonic() + 25
            while not (state / "stop-listener").exists() and time.monotonic() < deadline:
                time.sleep(0.025)
    finally:
        (state / "listener-stopped").touch()
    sys.exit()

(state / "listener-starting").touch()
server = subprocess.Popen([sys.executable, __file__, "listener", port], start_new_session=True,
                          stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

def interrupt(*_):
    time.sleep(2.8)  # Model a worker finishing afterAll before webServer teardown.
    (state / "stop-listener").touch()
    server.wait(timeout=4)
    (state / "finished-gracefully").touch()
    sys.exit(130)

signal.signal(signal.SIGINT, interrupt)
while not ready.exists():
    if server.poll() is not None:
        sys.exit(1)
    time.sleep(0.025)
(state / "command-running").touch()
if mode == "graceful":
    signal.pause()
'''
PASS_REPORT = '{"suites":[{"specs":[{"tests":[{"status":"expected","results":[{"status":"passed","duration":0}]}]}]}]}'
FAIL_REPORT = PASS_REPORT.replace('"expected"', '"unexpected"').replace('"passed"', '"failed"')


@unittest.skipUnless(HAS_FLOCK, "flock is not installed")
class SlotOwnershipTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.app, self.sha = self.repository({
            "scripts/e2e-slot.sh": "",
            "scripts/e2e-suite.sh": "",
            "scripts/e2e-results-tsv.mjs": "",
            "scripts/push-gate.sh": "",
            "scripts/private-dir.sh": "",
            "scripts/perf/real-work/matrix.sh": "",
            "scripts/with-fhs-bin.sh": "exec \"$@\"\n",
            "scripts/agent-stack/stack.py": "pass\n",
            "scripts/e2e-rtc.sh": "exit 0\n",
            "e2e/docker-compose.yaml": "services: {}\n",
            "e2e/a.spec.ts": "\n",
            "e2e/b.spec.ts": "\n",
        })
        (self.app / "node_modules").mkdir()
        self.live = self.tmp / "claims"
        self.live.mkdir(mode=0o700)
        self.log = self.tmp / "docker.log"
        self.env.update(
            STATE=str(self.tmp), DOCKER_LOG=str(self.log), E2E_LIVE_SLOTS_DIR=str(self.live),
            E2E_AGENT_STACK_ROOT=str(self.tmp / "agents"),
        )
        self.env.pop("BASH_ENV", None)
        self.env.pop("SLOT_TEST_REAL_PORT", None)
        self.install("docker", DOCKER)
        self.install("block", "#!/bin/sh\n" + WAIT)

    def install(self, name: str, text: str) -> None:
        exe = self.tmp / "bin" / name
        exe.write_text(text)
        exe.chmod(0o755)

    def command(self, script: str, *args: str) -> list[str]:
        return ["bash", str(self.app / "scripts" / f"{script}.sh"), *args]

    def run_slot(self, *args: str, timeout: int = 15, **env: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(self.command("e2e-slot", *args), env={**self.env, **env},
                              capture_output=True, text=True, timeout=timeout)

    @contextmanager
    def running(self, *command: str) -> Iterator[subprocess.Popen[str]]:
        # A background parent shell may leave SIGINT ignored, which Bash cannot unignore on entry.
        restore_int = ("import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); "
                       "os.execvp(sys.argv[1], sys.argv[1:])")
        with subprocess.Popen([sys.executable, "-c", restore_int, *command], cwd=self.app, env=self.env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True) as run:
            try:
                yield run
            finally:
                (self.tmp / "finish-command").touch()
                if run.poll() is None:
                    run.terminate()
                    try:
                        run.communicate(timeout=8)
                    except subprocess.TimeoutExpired:
                        run.kill()
                        run.communicate(timeout=4)

    def wait_for_command(self, run: subprocess.Popen[str]) -> None:
        self.wait_for_files(run, "command-running")

    def wait_for_files(self, run: subprocess.Popen[str], *names: str, present: bool = True) -> None:
        deadline = time.monotonic() + 10
        while not all((self.tmp / name).exists() == present for name in names):
            self.assertIsNone(run.poll(), f"process exited before {names}")
            self.assertLess(time.monotonic(), deadline, f"timed out waiting for {names}")
            time.sleep(0.025)

    def test_claim_excludes_live_and_other_snapshot_roots_until_command_exits(self) -> None:
        live = self.live / "98.live.json"
        with self.running(*self.command("e2e-slot", "98", "--fresh", "block")) as runner:
            self.wait_for_command(runner)
            # live.py read_states skips invalid JSON; its O_EXCL open must still refuse this path.
            record = live.read_text()
            with self.assertRaises(json.JSONDecodeError):
                json.loads(record)
            self.assertIn(f"pid={runner.pid}", record)
            self.assertIn("command=e2e-slot.sh 98", record)
            with self.assertRaises(OSError) as error, live.open("x"):
                self.fail("the live deployment's exclusive open unexpectedly acquired the slot")
            self.assertEqual(error.exception.errno, errno.EEXIST)
            before = self.log.read_text()
            contender = self.run_slot("98", "--snapshot", "true", E2E_SNAPSHOT_ROOT=str(self.tmp / "other"))
            self.assertNotEqual(contender.returncode, 0)
            self.assertIn("claims the slot", contender.stderr)
            self.assertEqual(self.log.read_text(), before)
            runner.terminate()
            runner.communicate(timeout=10)
            self.assertNotEqual(runner.returncode, 0)
        self.assertFalse((self.tmp / "command-running").exists())
        self.assertFalse((self.tmp / "down-too-soon").exists())
        self.assertEqual(self.log.read_text().count("down --volumes"), 2)
        self.assertEqual(list(self.live.iterdir()), [])

    def test_replacement_while_building_or_running_is_never_removed(self) -> None:
        live = self.live / "98.live.json"
        for during in ("build", "command"):
            with self.subTest(during=during):
                self.log.unlink(missing_ok=True)
                (self.tmp / "finish-command").unlink(missing_ok=True)
                self.install("npx", FAKE_NPX.replace("out=", WAIT + "out=", 1))
                args = ("--preview", "false") if during == "build" else ("--fresh", "block")
                with self.running(*self.command("e2e-slot", "98", *args)) as runner:
                    self.wait_for_command(runner)
                    self.assertTrue(live.is_file())
                    before = self.log.read_text() if self.log.exists() else ""
                    live.unlink()
                    live.write_text('{"status":"starting"}')
                    (self.tmp / "finish-command").touch()
                    _, stderr = runner.communicate(timeout=10)
                    self.assertNotEqual(runner.returncode, 0)
                    self.assertIn("lost the slot claim", stderr)
                self.assertEqual(live.read_text(), '{"status":"starting"}')
                self.assertEqual(self.log.read_text() if self.log.exists() else "", before)
                live.unlink()

    @contextmanager
    def detached_workload(self, mode: str) -> Iterator[list[str]]:
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = str(reservation.getsockname()[1])
        self.env.update(E2E_PORT=port, SLOT_TEST_REAL_PORT=port)
        workload = self.tmp / "detached-workload.py"
        workload.write_text(DETACHED_WORKLOAD)
        try:
            yield ["python3", str(workload), mode, port]
        finally:
            (self.tmp / "stop-listener").touch()
            # Keep the fixture around until the detached process has closed its socket.
            if (self.tmp / "listener-starting").exists():
                deadline = time.monotonic() + 4
                while not (self.tmp / "listener-stopped").exists():
                    self.assertLess(time.monotonic(), deadline, "detached listener did not close its socket")
                    time.sleep(0.025)

    def assert_delayed_detached_listener_teardown(self, *options: str) -> None:
        with self.detached_workload("graceful") as workload:
            with self.running(*self.command("e2e-slot", "98", *options, *workload)) as runner:
                self.wait_for_command(runner)
                runner.terminate()
                self.assertEqual(runner.wait(timeout=12), 130)
                self.assertTrue((self.tmp / "finished-gracefully").exists())
                self.assertEqual(list(self.live.iterdir()), [])

    def test_interrupt_allows_delayed_detached_listener_teardown(self) -> None:
        self.assert_delayed_detached_listener_teardown("--fresh")

    def test_interrupt_allows_delayed_nonfresh_listener_teardown(self) -> None:
        self.assert_delayed_detached_listener_teardown()

    def test_nonfresh_interrupt_releases_claim_without_stopping_reused_listener(self) -> None:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            host, port = listener.getsockname()
            self.env.update(E2E_PORT=str(port), SLOT_TEST_REAL_PORT=str(port))
            with self.running(*self.command("e2e-slot", "98", "block")) as runner:
                self.wait_for_command(runner)
                runner.terminate()
                self.assertEqual(runner.wait(timeout=8), 130)
            with socket.create_connection((host, port), timeout=1):
                self.assertEqual(list(self.live.iterdir()), [])
        self.assertFalse(self.log.exists())

    def test_fresh_run_keeps_claim_when_effective_app_listener_survives(self) -> None:
        with self.detached_workload("linger") as workload:
            result = self.run_slot("98", "--fresh", *workload)
            with socket.create_connection(("127.0.0.1", int(workload[-1])), timeout=1):
                self.assertEqual(result.returncode, 125, result.stderr)
                self.assertIn(f"port {workload[-1]}", result.stderr)
                self.assertIn("manual recovery", result.stderr)
                self.assertTrue((self.live / "98.live.json").exists())

    def assert_forced_abort_keeps_claim(self, *options: str) -> None:
        # Accelerate the grace-period polling, not the workload or its signal delivery.
        self.install("sleep", "#!/bin/sh\nexit 0\n")
        workload = ('import os, signal; from pathlib import Path; signal.signal(signal.SIGINT, signal.SIG_IGN); '
                    'Path(os.environ["STATE"], "command-running").touch(); signal.pause()')
        with self.running(*self.command("e2e-slot", "98", *options, "python3", "-c", workload)) as runner:
            self.wait_for_command(runner)
            runner.terminate()
            self.assertEqual(runner.wait(timeout=15), 125)
            self.assertTrue((self.live / "98.live.json").exists())

    def test_forced_fresh_abort_keeps_claim_even_without_listener(self) -> None:
        self.assert_forced_abort_keeps_claim("--fresh")

    def test_forced_nonfresh_abort_keeps_claim_even_without_listener(self) -> None:
        self.assert_forced_abort_keeps_claim()

    def test_invalid_snapshot_preserves_previous_trace(self) -> None:
        trace = self.snapshots / "slot-98/test-results/trace.zip"
        trace.parent.mkdir(parents=True)
        trace.touch()
        result = self.run_slot("98", "--snapshot=not-a-revision", "true")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("is not a commit", result.stderr)
        self.assertTrue(trace.is_file())
        self.assertEqual(list(self.live.iterdir()), [])

    def test_fresh_checks_slot_zero_ports_and_compose_before_reset(self) -> None:
        for port in (4200, 28008):
            with self.subTest(port=port):
                busy = Path(self.env["PYTHONPATH"]) / f"busy-{port}"
                busy.touch()
                try:
                    result = self.run_slot("00", "--fresh", "true")
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(f"port {port}", result.stderr)
                    self.assertFalse(self.log.exists())
                finally:
                    busy.unlink()
        for env in ({"DOCKER_STATES": "state=running\n"}, {"DOCKER_PROBE_STATUS": "1"}):
            with self.subTest(env=env):
                result = self.run_slot("0", "--fresh", "true", **env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Compose project mindroom-client-e2e", result.stderr)
                self.assertNotIn("down --volumes", self.log.read_text())
                self.assertEqual(list(self.live.iterdir()), [])

    def test_operator_up_and_down_still_work_under_live_reservation(self) -> None:
        live = self.live / "98.live.json"
        live.write_text('{"status":"starting"}')
        for action in ("up", "down"):
            result = self.run_slot("98", action)
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(live.read_text(), '{"status":"starting"}')
        self.assertEqual(self.log.read_text().count("down --volumes"), 2)

    def test_suite_retries_failed_teardown_without_using_a_stale_pass(self) -> None:
        def suite(*args: str) -> subprocess.CompletedProcess[str]:
            return subprocess.run(self.command("e2e-suite", "--dev", *args), env=self.env,
                                  capture_output=True, text=True, timeout=15)

        self.install("npx", f"""#!/bin/sh
if [ "$3" = e2e/a.spec.ts ]; then
  printf '%s\\n' '{FAIL_REPORT}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
  exit 1
fi
printf '%s\\n' '{PASS_REPORT}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
touch "$STATE/fail-down"
""")
        result = suite("--slots", "98", "e2e/a.spec.ts", "e2e/b.spec.ts")
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertIn("retiring slot 98", result.stderr)
        [run] = self.snapshots.glob("suite-*")
        results = run / "results.tsv"
        ordinary, incomplete = results.read_text().splitlines()[1:]
        self.assertEqual(ordinary.split("\t")[:3], ["a.spec.ts", "0", "1"])
        self.assertEqual(incomplete.split("\t")[:3], ["b.spec.ts", "1", "0"])
        self.assertIn("teardown failed", (run / "logs/b.spec.ts.log").read_text())
        self.assertIn("command=e2e-slot.sh 98", (self.live / "98.live.json").read_text())

        # Leave the original report at its derived path, but point the manifest elsewhere.
        manifest = run / "manifest.tsv"
        kept, failed = (line.split("\t") for line in manifest.read_text().splitlines())
        self.assertEqual([kept[4], failed[4]], ["1", "125"])
        stale = Path(failed[1])
        sentinel = self.tmp / "unrelated.json"
        sentinel.write_text(stale.read_text())
        failed[1] = str(sentinel)
        manifest.write_text("\t".join(kept) + "\n" + "\t".join(failed) + "\n")

        (self.tmp / "fail-down").unlink()
        self.install("npx", '#!/bin/sh\nprintf "%s\\n" "$3" >> "$STATE/retried"\nexit 1\n')
        result = suite("--slots", "99", "--resume", str(run))
        self.assertEqual(result.returncode, 0, result.stderr)
        retried = self.tmp / "retried"
        self.assertTrue(retried.exists(), result.stderr)
        self.assertEqual(retried.read_text(), "e2e/b.spec.ts\n")
        self.assertEqual([p.name for p in self.live.glob("*.live.json")], ["98.live.json"])
        self.assertEqual(sentinel.read_text().strip(), PASS_REPORT)
        self.assertFalse(stale.exists())
        self.assertEqual(manifest.read_text().splitlines()[0], "\t".join(kept))
        self.assertEqual(results.read_text().splitlines()[1], ordinary)
        self.assertEqual(results.read_text().splitlines()[2].split("\t")[:3], ["b.spec.ts", "0", "1"])

    def test_suite_waits_for_matrix_port_to_close_before_the_next_spec(self) -> None:
        ports = Path(self.env["PYTHONPATH"])
        probe = ports / "sitecustomize.py"
        # Observe the first busy probe, rather than guessing when Docker's port starts draining.
        probe.write_text(probe.read_text().replace(
            "            return 0 if busy.exists() else errno.ECONNREFUSED",
            '            if busy.name == "busy-28198" and busy.exists(): busy.with_name("matrix-draining").touch()\n'
            "            return 0 if busy.exists() else errno.ECONNREFUSED",
        ))
        self.install("npx", f"""#!/bin/sh
if [ "$3" = e2e/a.spec.ts ]; then
  touch "$PYTHONPATH/busy-$E2E_MATRIX_PORT"
  exit 19
fi
printf '%s\\n' '{PASS_REPORT}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
""")
        with self.running(*self.command("e2e-suite", "--dev", "--slots", "98", "e2e/a.spec.ts", "e2e/b.spec.ts")) as suite:
            self.wait_for_files(suite, "ports/matrix-draining")
            self.assertTrue((self.live / "98.live.json").exists(), "claim was released while the Matrix port was busy")
            self.assertEqual(self.log.read_text().count("down --volumes"), 2)
            with self.assertRaises(subprocess.TimeoutExpired):
                suite.wait(timeout=3.1)
            self.assertTrue((self.live / "98.live.json").exists())
            (ports / "busy-28198").unlink()
            _, stderr = suite.communicate(timeout=10)
            self.assertEqual(suite.returncode, 0, stderr)
        [run] = self.snapshots.glob("suite-*")
        manifest = [line.split("\t") for line in (run / "manifest.tsv").read_text().splitlines()]
        self.assertEqual([(row[0], row[4]) for row in manifest], [("e2e/a.spec.ts", "19"), ("e2e/b.spec.ts", "0")])
        self.assertEqual(list(self.live.iterdir()), [])

    def test_fresh_keeps_claim_when_matrix_port_stays_busy_after_down(self) -> None:
        result = self.run_slot("98", "--fresh", "bash", "-c", 'touch "$PYTHONPATH/busy-$E2E_MATRIX_PORT"', timeout=20)
        self.assertEqual(result.returncode, 125, result.stderr)
        self.assertIn("port 28198", result.stderr)
        self.assertIn("manual recovery", result.stderr)
        self.assertEqual(self.log.read_text().count("down --volumes"), 2)
        self.assertTrue((self.live / "98.live.json").exists())

    def test_suite_waits_for_both_owned_cleanups(self) -> None:
        projects = [f"mindroom-client-e2e-{slot}" for slot in (98, 99)]
        self.install("npx", "#!/bin/sh\n" + WAIT.replace("command-running", "running-$COMPOSE_PROJECT_NAME"))
        with self.running(*self.command("e2e-suite", "--dev", "--slots", "98,99", "e2e/a.spec.ts", "e2e/b.spec.ts")) as suite:
            self.wait_for_files(suite, *(f"running-{p}" for p in projects))
            for project in projects:
                (self.tmp / f"hold-{project}").touch()
            suite.terminate()
            self.wait_for_files(suite, *(f"teardown-{p}" for p in projects))
            with self.assertRaises(subprocess.TimeoutExpired):
                suite.wait(timeout=0.2)
            (self.tmp / f"hold-{projects[0]}").unlink()
            self.wait_for_files(suite, "claims/98.live.json", present=False)
            with self.assertRaises(subprocess.TimeoutExpired):
                suite.wait(timeout=0.2)
            (self.tmp / f"hold-{projects[1]}").unlink()
            self.assertEqual(suite.wait(timeout=8), 130)
        self.assertFalse((self.tmp / "down-too-soon").exists())
        self.assertEqual(self.log.read_text().count("down --volumes"), 4)
        self.assertEqual(list(self.live.iterdir()), [])

    def cancel_suite_probe(self) -> None:
        with self.running(*self.command("e2e-suite", "--dev", "--slots", "98", "e2e/a.spec.ts")) as suite:
            self.wait_for_command(suite)
            suite.terminate()
            self.assertEqual(suite.wait(timeout=5), 130)
            self.assertFalse((self.tmp / "command-running").exists())

    def test_suite_cancels_initial_docker_probe(self) -> None:
        (self.tmp / "hang-probe").touch()
        self.cancel_suite_probe()

    def test_suite_cancels_docker_probe_after_a_failed_spec(self) -> None:
        self.install("npx", '#!/bin/sh\ntouch "$STATE/hang-probe"\nexit 1\n')
        self.cancel_suite_probe()

    def use_real_agent_stack(self) -> None:
        for name in ("agent-stack/stack.py", "matrix_http.py"):
            (self.app / "scripts" / name).write_bytes((REPOSITORY / "scripts" / name).read_bytes())

    def test_refused_agent_root_is_named_and_claim_is_retained(self) -> None:
        self.use_real_agent_stack()
        elsewhere = self.tmp / "elsewhere"
        elsewhere.mkdir()
        agents = self.tmp / "agents"
        agents.symlink_to(elsewhere)
        result = self.run_slot("98", "--fresh", "true")
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"agent-stack: refusing {agents}:", result.stderr)
        self.assertIn("teardown failed", result.stderr)
        self.assertTrue((self.live / "98.live.json").is_file())

    def test_rtc_authorization_lingers_after_down_so_claim_stays(self) -> None:
        # Redirect the state existence check only in this throwaway checkout.
        slot_script = self.app / "scripts/e2e-slot.sh"
        rtc_state = '"/tmp/mindroom-client-e2e-rtc-$slot"'
        source = slot_script.read_text()
        self.assertIn(rtc_state, source)
        slot_script.write_text(source.replace(rtc_state, '"$STATE/rtc-$slot"'))
        (self.app / "scripts/e2e-rtc.sh").write_text('''#!/bin/sh
case "$2" in
  up) touch "$PYTHONPATH/busy-$((29500 + $1))" ;;
  down) touch "$STATE/rtc-down" ;;
esac
''')
        result = self.run_slot("98", "--fresh", "--rtc", "true")
        self.assertTrue((self.tmp / "rtc-down").exists(), result.stderr)
        self.assertEqual(result.returncode, 125, result.stderr)
        self.assertIn("port 29598", result.stderr)
        self.assertTrue((self.live / "98.live.json").is_file())

    def cancel_gate(self, slots: str, node: str = "#!/bin/sh\nexit 0\n") -> None:
        key = self.tmp / "synthetic-key"
        key.write_text("FIXTURE=not-a-real-key\n")
        self.install("node", node)
        self.env.update(PUSH_GATE_ROOT=str(self.tmp / "gate"), PUSH_GATE_KEY_FILE=str(key))
        with self.running(*self.command("push-gate", str(self.app), "--slot", slots, "--base", self.sha)) as gate:
            self.wait_for_command(gate)
            gate.terminate()
            self.assertEqual(gate.wait(timeout=8), 130)
        self.assertFalse((self.tmp / "command-running").exists())
        self.assertEqual(list(self.live.iterdir()), [])
        self.assertEqual(list(self.snapshots.glob("build-source.*")), [])

    def test_gate_cancels_slot_free_build_without_down_on_any_slot(self) -> None:
        self.install("npx", '#!/bin/sh\n[ "$1" = vite ] || exit 0\n' + WAIT)
        self.cancel_gate("0,98")
        self.assertFalse(self.log.exists())

    def test_gate_cancels_budget_reporter_with_no_slot_in_use(self) -> None:
        node = '#!/bin/sh\ncase "$1" in */bundle-report.mjs)\n' + WAIT + ';; esac\n'
        self.cancel_gate("0,98", node)
        self.assertFalse(self.log.exists())

    def test_gate_waits_for_the_suite_to_clean_up_its_running_slot(self) -> None:
        smoke = re.findall(r"^  (e2e/\S+\.spec\.ts)\s+#", (self.app / "scripts/push-gate.sh").read_text(), re.M)
        self.assertTrue(smoke)
        for spec in smoke:
            path = self.app / spec
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("\n")
        git = ["git", "-C", str(self.app), "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false"]
        subprocess.run([*git, "add", "--", *smoke], check=True, timeout=10)
        subprocess.run([*git, "commit", "-qm", "smoke fixtures"], check=True, timeout=10)
        self.install("npx", '#!/bin/sh\nif [ "$1" = playwright ]; then\n' + WAIT + 'exit 0\nfi\n'
                     '[ "$1" = vite ] || exit 0\n' + FAKE_NPX)
        self.cancel_gate("98")
        self.assertEqual(self.log.read_text().count("down --volumes"), 2)
        self.assertFalse((self.tmp / "down-too-soon").exists())

    def test_gate_uses_its_runners_with_an_older_target_checkout(self) -> None:
        target = self.tmp / "older checkout"
        subprocess.run(["git", "clone", "-q", str(self.app), str(target)], check=True, timeout=10)
        scripts = target / "scripts"
        for name in ("e2e-slot.sh", "e2e-suite.sh", "private-dir.sh"):
            (scripts / name).write_text('#!/bin/sh\ntouch "$STATE/old-runner"\nexit 42\n')
        (scripts / "agent-stack/stack.py").write_text('raise SystemExit("target lifecycle helper ran")\n')
        (scripts / "e2e-results-tsv.mjs").write_text('throw new Error("target suite helper ran");\n')
        (target / "fixture.txt").write_text("selected\n")
        git = ["git", "-C", str(target), "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false"]
        subprocess.run([*git, "add", "."], check=True, timeout=10)
        subprocess.run([*git, "commit", "-qm", "selected fixtures"], check=True, timeout=10)
        selected = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True, timeout=10).strip()
        (target / "fixture.txt").write_text("dirty checkout\n")
        (target / "node_modules").mkdir()
        (target / "node_modules/fixture.txt").write_text("target deps\n")

        gate = self.app / "scripts/push-gate.sh"
        gate.write_text(re.sub(r"(?ms)^SMOKE_SPECS=\(\n.*?^\)$", "SMOKE_SPECS=(e2e/a.spec.ts)", gate.read_text()))
        key = self.tmp / "synthetic-key"
        key.write_text("FIXTURE=not-a-real-key\n")
        node = shutil.which("node")
        assert node is not None
        self.env.update(E2E_SNAPSHOT_ROOT="relative cache", PUSH_GATE_ROOT=str(self.tmp / "gate"),
                        PUSH_GATE_KEY_FILE=str(key), SLOT_REAL_NODE=node)
        self.install("node", '''#!/bin/sh
case "$1" in
  */bundle-report.mjs) test -f "$2/.complete" ;;
  */e2e-results-tsv.mjs) exec "$SLOT_REAL_NODE" "$@" ;;
esac
''')
        self.install("npx", FAKE_NPX.replace("out=", f'''case "$1" in vite|playwright) ;; *) exit 0 ;; esac
[ "$(cat fixture.txt)" = selected ] && [ "$(cat node_modules/fixture.txt)" = 'target deps' ] || exit 43
if [ "$1" = playwright ]; then
  printf '%s\\n' '{PASS_REPORT}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
  exit 0
fi
out=''', 1))
        result = subprocess.run(self.command("push-gate", str(target), "--slot", "98", "--base", self.sha, "--rev", selected),
                                cwd=self.app, env=self.env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse((self.tmp / "old-runner").exists())
        root = target / "relative cache"
        self.assertTrue((root / "builds" / selected / ".complete").exists())
        [run] = root.glob("suite-*")
        self.assertEqual((run / "commit").read_text().strip(), selected)
        self.assertTrue((run / "json/a.spec.ts.json").exists())
        self.assertFalse((self.app / "relative cache").exists())

    def install_benchmark_runner(self) -> None:
        # Run the actual remote payload in this fixture, with private roots and runner artifacts.
        self.install("remote", '''#!/usr/bin/env bash
while [[ "$1" = -* ]]; do
  case "$1" in
    --env) export "$2"; shift ;;
    --timeout) shift ;;
  esac
  shift
done
shift 3
rc=0
"$@" || rc=$?
if [[ -d test-results/perf/real-work ]]; then
  artifacts=$(mktemp -d "$STATE/artifacts.XXXXXXXX")
  mv test-results "$artifacts/"
  printf 'mrc: test results in %s/test-results\\n' "$artifacts"
fi
exit "$rc"
''')
        self.install("mktemp", '''#!/usr/bin/env bash
if [[ "$1" = -d && "$2" = /tmp/rw-* ]]; then set -- -d "$STATE/${2##*/}"; fi
exec "$REAL_MKTEMP" "$@"
''')
        mktemp = shutil.which("mktemp")
        assert mktemp is not None
        self.env.update(MRC_REMOTE_TEST=str(self.tmp / "bin/remote"), REAL_MKTEMP=mktemp)

    def test_benchmark_success_collects_artifacts_and_reclaims_private_roots(self) -> None:
        self.install_benchmark_runner()
        self.use_real_agent_stack()
        self.install("npx", FAKE_NPX.replace("out=", '''if [ "$1" = playwright ]; then
  mkdir -p test-results/perf/real-work "$E2E_AGENT_STACK_ROOT/slot-3"
  printf '{}\\n' > "$E2E_AGENT_STACK_ROOT/slot-3/state.json"
  printf '%s\\n' "$MINDROOM_BUILD_VERSION" > test-results/perf/real-work/measured-commit
  printf '%s\\n' "$E2E_AGENT_STACK_ROOT" > "$STATE/benchmark-root"
  exit 0
fi
out=''', 1) + 'mkdir -p "$out/assets"\nprintf "served" > "$out/assets/app.js"\n')
        matrix = self.command("perf/real-work/matrix", self.sha)
        for slot in ("3", "03"):
            with self.subTest(slot=slot):
                out = self.tmp / f"success-{slot}"
                result = subprocess.run([*matrix, str(out), f"dev:{slot}"], cwd=self.app, env=self.env,
                                        capture_output=True, text=True, timeout=15)
                agent_root = Path((self.tmp / "benchmark-root").read_text().strip())
                self.assertFalse((agent_root / "slot-3").exists(), "real stack.py did not remove its state directory")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((out / "dev-3/measured-commit").read_text().strip(), self.sha)
                self.assertEqual((out / "dev-3/served-build/assets/app.js").read_text(), "served")
                self.assertFalse(agent_root.parent.exists(), f"retained private root, lock exists: {(agent_root / 'slot-3.lock').is_file()}")

    def test_benchmark_rejects_duplicate_and_out_of_range_slots(self) -> None:
        self.env["MRC_REMOTE_TEST"] = str(self.tmp / "unexpected-remote")
        matrix = self.command("perf/real-work/matrix", self.sha, str(self.tmp / "invalid"))
        for targets, diagnostic in (("dev:03,dev:3", "dev-3 given twice"), ("dev:100", "bad host:slot")):
            with self.subTest(targets=targets):
                result = subprocess.run([*matrix, targets], cwd=self.app, env=self.env,
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn(diagnostic, result.stderr)

    def test_benchmarks_do_not_delete_a_concurrent_or_lost_claims_data(self) -> None:
        self.install_benchmark_runner()
        (self.app / "scripts/agent-stack/stack.py").write_text(
            'import os\nfrom pathlib import Path\nPath(os.environ["STATE"], "stack-down").touch()\n'
        )
        self.install("npx", '#!/bin/sh\nif [ "$1" = playwright ]; then\n'
                     'printf "%s\\n" "$E2E_SNAPSHOT_ROOT" > "$STATE/benchmark-root"\n'
                     + WAIT + 'exit 0\nfi\n' + FAKE_NPX)
        matrix = self.command("perf/real-work/matrix", self.sha)
        owner_out = self.tmp / "owner"
        with self.running(*matrix, str(owner_out), "dev:98") as owner:
            self.wait_for_command(owner)
            owner_snap = Path((self.tmp / "benchmark-root").read_text().strip())
            entrant = subprocess.run([*matrix, str(self.tmp / "entrant"), "dev:98"], cwd=self.app, env=self.env,
                                     capture_output=True, text=True, timeout=12)
            self.assertNotEqual(entrant.returncode, 0)
            self.assertIn("claims the slot", (self.tmp / "entrant/dev-98.log").read_text())
            self.assertTrue((owner_snap / "slot-98").is_dir())
            self.assertFalse((self.tmp / "stack-down").exists())
            live = self.live / "98.live.json"
            live.unlink()
            live.write_text('{"status":"starting"}')
            (self.tmp / "finish-command").touch()
            self.assertNotEqual(owner.wait(timeout=12), 0)
        self.assertIn("lost the slot claim", (owner_out / "dev-98.log").read_text())
        self.assertTrue((owner_snap / "slot-98").is_dir())
        self.assertFalse((self.tmp / "stack-down").exists())
        self.assertEqual(live.read_text(), '{"status":"starting"}')


if __name__ == "__main__":
    unittest.main()
