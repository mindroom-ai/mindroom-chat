"""Exercise E2E plugin snapshots and slot ownership in throwaway repositories without Docker."""

from __future__ import annotations

import os
import pty
import re
import shutil
import signal
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from typing import Literal, overload

REPOSITORY = Path(__file__).resolve().parents[1]

# Stands in for npx: `npx vite build --outDir <dir> ...` makes <dir>, with the plugins it was built with in plugins.
FAKE_NPX = """#!/bin/sh
out=
while [ $# -gt 0 ]; do
  if [ "$1" = --outDir ]; then out="$2"; fi
  shift
done
mkdir -p "$out"
printf '%s\\n' "${MINDROOM_CLIENT_PLUGINS:-}" > "$out/plugins"
"""

# Stands in for e2e-slot.sh in the suite's repository: logs its arguments.
FAKE_SLOT = """#!/bin/sh
[ "$2" != preflight ] || exit 0
printf '%s\\n' "$*" >> "$SLOT_LOG"
"""

# The run's command: writes what it sees, one line each.
REPORT = 'printf "%s\\n" "$MINDROOM_CLIENT_PLUGINS" "$E2E_PLUGIN_DIRS" "$E2E_SERVER_COMMAND" > "$REPORT"'


class PluginDirTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.tmp)
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        for name, text in {"docker": "#!/bin/sh\nexit 0\n", "curl": "#!/bin/sh\nexit 0\n", "npx": FAKE_NPX}.items():
            (bin_dir / name).write_text(text)
            (bin_dir / name).chmod(0o755)
        # Stand in for only the runner's loopback probe, never bind or connect to developer ports.
        python = bin_dir / "python3"
        python.write_text(f"""#!/bin/sh
if [ "$#" = 4 ] && [ "$1" = - ]; then
    printf '%s %s %s\\n' "$2" "$3" "$4" >> "$PORTS_LOG"
    if [ "${{BUSY_PORT:-}}" = "$3" ] || [ "${{BUSY_PORT:-}}" = "$4" ]; then
        echo "port $BUSY_PORT of slot $2 is in use" >&2
        exit 2
    fi
    exit 0
fi
exec "{shutil.which('python3')}" "$@"
""")
        python.chmod(0o755)
        self.ports_log = self.tmp / "ports.log"
        self.snapshots = self.tmp / "e2e"
        self.env = {
            **{
                name: value
                for name, value in os.environ.items()
                if name not in ("E2E_PLUGIN_DIRS", "MINDROOM_CLIENT_PLUGINS", "PLAYWRIGHT_WEBKIT_EXECUTABLE")
            },
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            "E2E_SNAPSHOT_ROOT": str(self.snapshots),
            "E2E_LIVE_SLOTS_DIR": str(self.tmp / "slots"),
            "E2E_MAX_CONCURRENT": "0",
            "PORTS_LOG": str(self.ports_log),
        }

    def repository(self, files: dict[str, str]) -> tuple[Path, str]:
        """A Git repository with these scripts of this one (or the text given) and other files, and its commit."""
        repo = self.tmp / "app"
        for relative, text in files.items():
            target = repo / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            if text:
                target.write_text(text)
            else:
                shutil.copy(REPOSITORY / relative, target)
        git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false"]
        subprocess.run([*git, "init", "-q"], check=True)
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "commit", "-q", "-m", "scripts"], check=True)
        sha = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
        return repo, sha

    def plugin(self, name: str, link_to: Path | None = None) -> Path:
        """A plugin directory with a lockfile, an installed package and a fixture page, linked to `link_to` as .mindroom-chat."""
        plugin = self.tmp / name
        (plugin / "node_modules/dep").mkdir(parents=True)
        (plugin / "node_modules/dep/index.js").write_text("export {};\n")
        (plugin / "package-lock.json").write_text("{}\n")
        (plugin / "e2e/fixtures").mkdir(parents=True)
        (plugin / "e2e/fixtures/page.html").write_text("<!doctype html>\n")
        if link_to:
            (plugin / ".mindroom-chat").symlink_to(link_to)
        return plugin


class SlotPreviewTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.app, self.sha = self.repository(
            {"scripts/e2e-slot.sh": "", "scripts/private-dir.sh": "", "e2e/docker-compose.yaml": "services: {}\n"},
        )
        self.tree = self.snapshots / "slot-98"
        self.copies = self.tree / "e2e-plugins"

    def run_slot(self, **env: str) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        """A --preview run on slot 98 with these variables, and what its command saw."""
        report = self.tmp / "report"
        report.unlink(missing_ok=True)
        result = subprocess.run(
            ["bash", str(self.app / "scripts/e2e-slot.sh"), "98", "--preview", "sh", "-c", REPORT],
            capture_output=True,
            text=True,
            env={**self.env, **env, "REPORT": str(report)},
        )
        return result, report.read_text().splitlines() if report.exists() else []

    def test_client_plugins_are_built_from_copies_into_the_runs_own_build(self) -> None:
        plugin = self.plugin("plugin", link_to=self.app)
        result, (plugins, plugin_dirs, server) = self.run_slot(MINDROOM_CLIENT_PLUGINS=str(plugin))
        self.assertEqual(result.returncode, 0, result.stderr)
        copy = self.copies / "plugin"
        self.assertEqual((plugins, plugin_dirs), (str(copy), ""))
        build = self.snapshots / "builds/slot-98"
        self.assertIn(f"--outDir {build}", server)
        self.assertEqual((build / "plugins").read_text(), f"{copy}\n")
        self.assertFalse((self.snapshots / "builds" / self.sha).exists())
        # The copy has the lockfile and the installed packages, and its link to the app leads to the snapshot.
        self.assertTrue((copy / "package-lock.json").is_file())
        self.assertTrue((copy / "node_modules/dep/index.js").is_file())
        self.assertEqual(os.readlink(copy / ".mindroom-chat"), str(self.tree))

        # The same commit right after, without plugins, gets the commit's own build, without them.
        result, (plugins, _, server) = self.run_slot()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(plugins, "")
        commit_build = self.snapshots / "builds" / self.sha
        self.assertIn(f"--outDir {commit_build}", server)
        self.assertEqual((commit_build / "plugins").read_text(), "\n")

    def test_a_directory_in_both_variables_is_copied_once(self) -> None:
        plugin = self.plugin("plugin")
        other = self.plugin("other")
        result, (plugins, plugin_dirs, _) = self.run_slot(
            E2E_PLUGIN_DIRS=f"{plugin}{os.pathsep}{os.path.relpath(other, self.tree)}",
            MINDROOM_CLIENT_PLUGINS=str(plugin),
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(plugins, str(self.copies / "plugin"))
        self.assertEqual(plugin_dirs, f"{self.copies / 'plugin'}{os.pathsep}{self.copies / 'other'}")
        self.assertEqual(sorted(path.name for path in self.copies.iterdir()), ["other", "plugin"])
        # A plugin without a link to the app gets none.
        self.assertFalse((self.copies / "plugin/.mindroom-chat").exists())
        self.assertTrue((self.copies / "plugin/e2e/fixtures/page.html").is_file())

    def test_client_plugins_of_one_name_get_copies_of_their_own_and_their_entries_are_trimmed_of_spaces_and_newlines(self) -> None:
        plugin = self.plugin("plugin")
        other = self.plugin("elsewhere/plugin")
        result, (plugins, _, _) = self.run_slot(MINDROOM_CLIENT_PLUGINS=f" {plugin},\n {other} \n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(plugins, f"{self.copies / 'plugin'},{self.copies / 'plugin-2'}")

    def test_two_plugin_directories_of_one_name_are_refused(self) -> None:
        plugin = self.plugin("plugin")
        other = self.plugin("elsewhere/plugin")
        result, seen = self.run_slot(E2E_PLUGIN_DIRS=f"{plugin}{os.pathsep}{other}")
        self.assertEqual(result.returncode, 2)
        self.assertIn("e2e-slot: two directories of E2E_PLUGIN_DIRS are named plugin", result.stderr)
        self.assertEqual(seen, [])

    def test_a_link_that_leads_out_of_the_directory_leads_where_it_did(self) -> None:
        plugin = self.plugin("plugin")
        (self.tmp / "shared").mkdir()
        # As npm links a local package (`npm install ../shared`), and a link inside the directory.
        (plugin / "node_modules/shared").symlink_to("../../shared")
        (plugin / "node_modules/.bin").mkdir()
        (plugin / "node_modules/.bin/dep").symlink_to("../dep/index.js")
        result, _ = self.run_slot(MINDROOM_CLIENT_PLUGINS=str(plugin))
        self.assertEqual(result.returncode, 0, result.stderr)
        copy = self.copies / "plugin"
        self.assertEqual(os.readlink(copy / "node_modules/shared"), str(self.tmp / "shared"))
        self.assertEqual(os.readlink(copy / "node_modules/.bin/dep"), "../dep/index.js")

    def test_an_absolute_link_into_the_directory_leads_into_the_copy(self) -> None:
        plugin = self.plugin("plugin")
        (plugin / "e2e/fixtures/alias.html").symlink_to(plugin / "e2e/fixtures/page.html")
        result, _ = self.run_slot(MINDROOM_CLIENT_PLUGINS=str(plugin))
        self.assertEqual(result.returncode, 0, result.stderr)
        copy = self.copies / "plugin"
        self.assertEqual(os.readlink(copy / "e2e/fixtures/alias.html"), str(copy / "e2e/fixtures/page.html"))


class SuiteTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.repo, _ = self.repository(
            {
                "scripts/e2e-suite.sh": "",
                "scripts/private-dir.sh": "",
                "scripts/e2e-results-tsv.mjs": "",
                "scripts/e2e-slot.sh": FAKE_SLOT,
                "e2e/a.spec.ts": "\n",
            },
        )
        self.log = self.tmp / "slot.log"

    def runs(self, *options: str, **env: str) -> list[tuple[str, bool]]:
        """The suite's slot runs, as their Playwright filter and whether they are on the production build."""
        self.log.unlink(missing_ok=True)
        result = subprocess.run(
            ["bash", str(self.repo / "scripts/e2e-suite.sh"), "--slots", "98", *options],
            capture_output=True,
            text=True,
            env={**self.env, **env, "SLOT_LOG": str(self.log)},
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return sorted(
            (line.split(" npx playwright test ")[1].split(" --reporter")[0], " --preview " in line)
            for line in self.log.read_text().splitlines()
        )

    def test_the_suite_runs_the_plugin_directories_specs_in_their_projects_on_the_production_build(self) -> None:
        # A name with characters that mean something to sed and to regular expressions.
        plugin = self.plugin("plugin[1]&")
        (plugin / "e2e/nested").mkdir()
        (plugin / "e2e/nested/b.spec.ts").write_text("\n")
        (plugin / "e2e/a.spec.ts").write_text("\n")
        for options in ([], ["--dev"]):
            self.assertEqual(
                self.runs(*options, E2E_PLUGIN_DIRS=str(plugin)),
                [
                    (r"e2e-plugins/plugin\[1\]&/e2e/a\.spec\.ts --project=plugin[1]&", True),
                    (r"e2e-plugins/plugin\[1\]&/e2e/nested/b\.spec\.ts --project=plugin[1]&", True),
                    ("e2e/a.spec.ts --project=chromium", options == []),
                ],
            )
        self.assertEqual(
            self.runs("./e2e/a.spec.ts", E2E_PLUGIN_DIRS=str(plugin), PLAYWRIGHT_WEBKIT_EXECUTABLE="/bin/webkit"),
            [("./e2e/a.spec.ts --project=chromium --project=webkit", True)],
        )
        # Projects the Playwright options name are the run's own.
        self.assertEqual(
            self.runs("e2e/a.spec.ts", "--", "--project=webkit", E2E_PLUGIN_DIRS=str(plugin)),
            [("e2e/a.spec.ts", True)],
        )
        # Every line of the list counts, as in scripts/e2e-slot.sh.
        other = self.plugin("other")
        (other / "e2e/c.spec.ts").write_text("\n")
        self.assertIn(
            ("e2e-plugins/other/e2e/c\\.spec\\.ts --project=other", True),
            self.runs(E2E_PLUGIN_DIRS=f"{plugin}:\n{other}"),
        )

    def test_without_plugin_directories_the_specs_are_given_as_named(self) -> None:
        runs = self.runs("e2e/a.spec.ts", "./e2e/a.spec.ts")
        self.assertEqual(runs, [("./e2e/a.spec.ts", True), ("e2e/a.spec.ts", True)])


class SlotOwnershipTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        rtc_preflight = (REPOSITORY / "scripts/e2e-rtc.sh").read_text().replace(
            'state="/tmp/mindroom-client-e2e-rtc-$slot"', 'state="$RTC_STATE"'
        )
        gate = (REPOSITORY / "scripts/push-gate.sh").read_text()
        self.repo, self.sha = self.repository({
            **dict.fromkeys(("scripts/e2e-slot.sh", "scripts/e2e-suite.sh", "scripts/push-gate.sh",
                             "scripts/private-dir.sh", "scripts/e2e-results-tsv.mjs"), ""),
            **dict.fromkeys(re.findall(r"^  (e2e/\S+\.spec\.ts) +#", gate, re.M), "// scripts/e2e-rtc.sh\n"),
            "e2e/docker-compose.yaml": "services: {}\n",
            "scripts/perf/bundle-report.mjs": "console.log('ok  initial JS');\n",
            "scripts/with-fhs-bin.sh": 'exec "$@"\n',
            "scripts/agent-stack/stack.py": (
                'import os, sys\nwith open(os.environ["SERVICE_LOG"], "a") as log:\n'
                '    print("agent", *sys.argv[1:], file=log)\n'
            ),
            "scripts/e2e-rtc-preflight.sh": rtc_preflight,
            "scripts/e2e-rtc.sh": """case "$2" in
    env|preflight) exec bash "$(dirname "$0")/e2e-rtc-preflight.sh" "$@" ;;
    up|down) echo "rtc $*" >> "$SERVICE_LOG" ;;
esac
if [ "$2" = up ] && [ "${BLOCK:-}" = rtc ]; then
    touch "$READY"
    for ((i = 0; i < 500; i++)); do
        [ ! -e "$READY.finish" ] || exit 0
        sleep 0.02
    done
    exit 1
fi
""",
        })
        # Real npx runs this fixture executable instead of fetching Playwright.
        local_bin = self.repo / "node_modules/.bin"
        local_bin.mkdir(parents=True)
        playwright = local_bin / "playwright"
        playwright.write_text('#!/bin/sh\nexec python3 "$COMMAND"\n')
        playwright.chmod(0o755)
        self.events = self.tmp / "events"
        self.ready = self.tmp / "ready"
        self.stopped = self.tmp / "stopped"
        self.slots = Path(self.env["E2E_LIVE_SLOTS_DIR"])
        self.slots.mkdir(mode=0o700)
        command = self.tmp / "command.py"
        command.write_text("""import os, signal, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()'])
def stop(sig, _frame):
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        return
    if os.environ.get('BLOCK') == 'playwright':
        assert sig == signal.SIGINT
        assert child.returncode == -signal.SIGINT
        time.sleep(0.2)
        with open(os.environ['SERVICE_LOG'], 'a') as log:
            print('playwright stopped', file=log)
    Path(os.environ['STOPPED']).touch()
    sys.exit(143)
signal.signal(signal.SIGINT, stop)
signal.signal(signal.SIGTERM, stop)
Path(os.environ['READY']).touch()
try:
    for _ in range(750):
        if Path(os.environ['READY'] + '.finish').exists():
            break
        time.sleep(0.02)
finally:
    if child.poll() is None:
        child.terminate()
    child.wait()
""")
        self.env.update(SERVICE_LOG=str(self.events), READY=str(self.ready), STOPPED=str(self.stopped),
                        COMMAND=str(command), PUSH_GATE_ROOT=str(self.tmp / "gate"),
                        PUSH_GATE_KEY_FILE=str(self.tmp / "no-key-file"), RTC_STATE=str(self.tmp / "rtc"),
                        NPM_CONFIG_CACHE=str(self.tmp / "npm"), NPM_CONFIG_OFFLINE="true",
                        NPM_CONFIG_USERCONFIG=str(self.tmp / "npmrc"))
        (self.tmp / "bin/docker").write_text("""#!/bin/sh
if [ "$1" = inspect ]; then
    [ "$2" = mindroom-client-e2e-rtc-1-livekit ] && [ "${RTC_EXISTING:-}" = 1 ]
    exit
fi
for arg; do
    case "$arg" in up|down) echo "docker $COMPOSE_PROJECT_NAME $arg" >> "$SERVICE_LOG"; break ;; esac
done
""")
        (self.tmp / "bin/npx").write_text(f"""#!/bin/sh
case "$*" in
    'playwright test '*) exec "{shutil.which('npx')}" "$@" ;;
    'vite build '*)
        [ "${{BLOCK:-}}" != vite ] || exec python3 "$COMMAND" ;;
esac
[ "$1" = vite ] || exit 0
""" + FAKE_NPX.partition("\n")[2])

    @overload
    def run_tool(self, name: str, *args: str, wait: Literal[True] = True, **env: str) -> tuple[int, str]: ...

    @overload
    def run_tool(self, name: str, *args: str, wait: Literal[False], **env: str) -> subprocess.Popen[str]: ...

    def run_tool(self, name: str, *args: str, wait: bool = True, **env: str) -> tuple[int, str] | subprocess.Popen[str]:
        process = subprocess.Popen(
            ["bash", f"scripts/{name}.sh", *args], cwd=self.repo,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            start_new_session=True, env={**self.env, **env},
        )
        self.addCleanup(self.stop_process, process)
        return self.finish(process) if wait else process

    @staticmethod
    def stop_process(process: subprocess.Popen[str]) -> None:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
        process.communicate(timeout=20)

    def finish(self, process: subprocess.Popen[str], sig: signal.Signals | None = None) -> tuple[int, str]:
        if sig is not None:
            process.send_signal(sig)
        output, _ = process.communicate(timeout=20)
        return process.returncode, output

    def await_ready(self, process: subprocess.Popen[str]) -> None:
        for _ in range(500):
            if self.ready.exists():
                return
            if process.poll() is not None:
                self.fail(self.finish(process))
            time.sleep(0.02)
        self.fail("stand-in command did not start")

    def test_interrupted_gate_build_does_not_reset_or_stop_either_slot(self) -> None:
        live = self.slots / "2.live.json"
        live.write_text('{"status":"ready"}')
        gate = self.run_tool("push-gate", ".", "--base", "HEAD", "--slot", "1-2", wait=False, BLOCK="vite")
        self.await_ready(gate)
        status, output = self.finish(gate, signal.SIGINT)
        self.assertEqual(status, 130, output)
        self.assertFalse(self.events.exists(), self.events.read_text() if self.events.exists() else "")
        self.assertTrue(live.exists())
        self.assertFalse((self.snapshots / "slot-1").exists())

    def test_a_busy_port_blocks_fresh_startup_in_gate_and_runner(self) -> None:
        busy = {"BUSY_PORT": "28101"}
        status, output = self.run_tool("push-gate", ".", "--base", "HEAD", "--slot", "1", **busy)
        self.assertNotEqual(status, 0, output)
        log, = Path(self.env["PUSH_GATE_ROOT"]).glob("*/logs/e2e.log")
        self.assertIn("port 28101", log.read_text())
        self.assertTrue((self.snapshots / "builds" / self.sha / ".complete").is_file())
        self.assertFalse((self.snapshots / "slot-1").exists())
        self.assertEqual(self.run_tool("e2e-slot", "1", "--fresh", "true", **busy)[0], 2)
        self.assertEqual(self.run_tool("e2e-slot", "1", "true", **busy)[0], 0)
        self.assertFalse(self.events.exists())

    def test_suite_checks_slot_zeros_actual_ports(self) -> None:
        for port in ("4200", "28008"):
            with self.subTest(port=port):
                status, output = self.run_tool("e2e-suite", "--slots", "0", "e2e/shell/smoke.live.spec.ts", BUSY_PORT=port)
                self.assertEqual(status, 2, output)
                self.assertIn(f"port {port}", output)
                self.assertFalse(self.events.exists())
        self.assertEqual(self.ports_log.read_text().splitlines(), ["0 4200 28008"] * 2)

    def test_existing_rtc_prevents_fresh_startup_and_cleanup(self) -> None:
        rtc_state = Path(self.env["RTC_STATE"])
        rtc_state.mkdir()
        for service in ("livekit", "auth"):
            with self.subTest(service=service):
                if service == "auth":
                    (rtc_state / "auth.pid").write_text(str(os.getpid()))
                status, output = self.run_tool(
                    "e2e-slot", "1", "--fresh", "--rtc", "true", RTC_EXISTING=str(int(service == "livekit")),
                )
                self.assertEqual(status, 2, output)
                self.assertIn("RTC", output)
                self.assertFalse(self.events.exists())
                self.assertEqual(list(self.slots.iterdir()), [])

    def test_direct_command_can_read_from_its_terminal(self) -> None:
        pid, terminal = pty.fork()
        if pid == 0:
            os.chdir(self.repo)
            code = "import os; assert os.tcgetpgrp(0) == os.getpgrp(); assert input() == 'hello'"
            os.execvpe("bash", ["bash", "scripts/e2e-slot.sh", "1", "--fresh", "python3", "-c", code], self.env)
        waited = 0
        try:
            os.write(terminal, b"hello\n")
            for _ in range(500):
                waited, status = os.waitpid(pid, os.WNOHANG)
                if waited:
                    self.assertEqual(os.waitstatus_to_exitcode(status), 0)
                    return
                time.sleep(0.02)
        finally:
            os.close(terminal)
            if not waited:
                os.waitpid(pid, 0)  # Closing the terminal hangs up the child session.
        self.fail("terminal command did not exit")

    def test_relative_reservation_is_released_after_snapshot(self) -> None:
        status, output = self.run_tool("e2e-slot", "1", "--snapshot", "true", E2E_LIVE_SLOTS_DIR="relative-slots")
        self.assertEqual(status, 0, output)
        self.assertEqual(list((self.repo / "relative-slots").iterdir()), [])

    def test_lost_claim_during_rtc_startup_cannot_reset_replacement_homeserver(self) -> None:
        run = self.run_tool("e2e-slot", "1", "--fresh", "--rtc", "touch", str(self.stopped), wait=False, BLOCK="rtc")
        self.await_ready(run)
        claim = self.slots / "1.live.json"
        claim.unlink()
        claim.write_text('{"status":"ready"}')
        self.assertEqual(self.run_tool("e2e-slot", "1", "up")[0], 0)
        self.ready.with_suffix(".finish").touch()
        status, output = self.finish(run)
        self.assertEqual(status, 2, output)
        self.assertIn("lost", output)
        self.assertFalse(self.stopped.exists())
        self.assertEqual(self.events.read_text().splitlines(), [
            "rtc 1 up", "docker mindroom-client-e2e-1 down", "docker mindroom-client-e2e-1 up",
        ])
        self.assertEqual(list(self.slots.iterdir()), [claim])
        self.assertEqual(claim.read_text(), '{"status":"ready"}')

    def test_reassigned_slot_is_not_stopped_by_old_run(self) -> None:
        run = self.run_tool("e2e-slot", "1", "--fresh", "python3", self.env["COMMAND"], wait=False)
        self.await_ready(run)
        claim = self.slots / "1.live.json"
        with self.assertRaises(FileExistsError), claim.open("x"):
            pass
        other = str(self.tmp / "other")
        for tool, args in (("e2e-slot", ("1", "--fresh", "true")),
                           ("e2e-suite", ("--slots", "1", "e2e/shell/smoke.live.spec.ts"))):
            status, output = self.run_tool(tool, *args, E2E_SNAPSHOT_ROOT=other)
            self.assertEqual(status, 2, output)
            self.assertIn("claims the slot", output)
        claim.unlink()
        claim.write_text('{"status":"ready"}')
        self.ready.with_suffix(".finish").touch()
        status, output = self.finish(run)
        self.assertEqual(status, 0, output)
        self.assertEqual(self.events.read_text().splitlines(), ["docker mindroom-client-e2e-1 down"])
        self.assertEqual(claim.read_text(), '{"status":"ready"}')

    def test_gate_waits_for_its_interrupted_runner_without_stopping_other_slots(self) -> None:
        live = self.slots / "2.live.json"
        live.write_text('{"status":"ready"}')
        gate = self.run_tool("push-gate", ".", "--base", "HEAD", "--slot", "1", wait=False, BLOCK="playwright")
        self.await_ready(gate)
        status, output = self.finish(gate, signal.SIGTERM)
        self.assertEqual(status, 130, output)
        self.assertTrue(self.stopped.exists(), "the interrupted command did not reap its child")
        self.assertEqual(self.events.read_text().splitlines(), [
            "rtc 1 up", "docker mindroom-client-e2e-1 down", "docker mindroom-client-e2e-1 up",
            "playwright stopped", "rtc 1 down", "docker mindroom-client-e2e-1 down", "agent 1 down",
        ])
        self.assertEqual(list(self.slots.iterdir()), [live])

    def test_explicit_live_up_and_down_work_with_reservation_in_place(self) -> None:
        live = self.slots / "1.live.json"
        live.write_text('{"status":"ready"}')
        for action in ("up", "down"):
            status, output = self.run_tool("e2e-slot", "1", action)
            self.assertEqual(status, 0, output)
            self.assertTrue(live.exists())
        self.assertEqual(self.events.read_text().splitlines(), [
            "docker mindroom-client-e2e-1 down", "docker mindroom-client-e2e-1 up",
            "docker mindroom-client-e2e-1 down", "agent 1 down", "rtc 1 down",
        ])


if __name__ == "__main__":
    unittest.main()
