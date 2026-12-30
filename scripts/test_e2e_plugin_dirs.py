"""Tests of E2E plugin directories and locking with throwaway repos and stand-ins for Docker, curl and the build."""

from __future__ import annotations

import fcntl
import json
import os
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[1]
HAS_FLOCK = shutil.which("flock") is not None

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
printf '%s\\n' '{"suites":[{"specs":[{"tests":[{"status":"expected","results":[]}]}]}]}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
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
        # Run the slot's validation, replacing only its socket probes.
        python = bin_dir / "python3"
        python.write_text(f"""#!/bin/sh
if [ "$#" -ge 3 ] && [ "$1" = - ]; then
    case "$2" in
        [0-9]|[0-9][0-9])
            shift
            printf '%s\\n' "$*" >> "$PORTS_LOG"
            {{ cat <<'PYTHON'
import errno, os, socket
from unittest.mock import MagicMock

probe = MagicMock()
probe.__enter__.return_value = probe
probe.connect_ex.side_effect = lambda address: (
    0 if str(address[1]) == os.environ.get("BUSY_PORT") else errno.ECONNREFUSED
)
socket.socket = lambda: probe
PYTHON
               cat
            }} | "{shutil.which('python3')}" - "$@"
            exit $? ;;
    esac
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
                if name not in ("E2E_PLUGIN_DIRS", "E2E_SERVER_COMMAND", "E2E_PORT", "E2E_REUSE_EXISTING_SERVER",
                                "MINDROOM_CLIENT_PLUGINS", "PLAYWRIGHT_WEBKIT_EXECUTABLE")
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
        for relative, text in {"scripts/e2e_slot_claim.py": "", "scripts/e2e-vite.py": "", **files}.items():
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

    def path_without_flock(self, *tools: str) -> str:
        bin_dir = self.tmp / "no-flock"
        bin_dir.mkdir()
        for name in ("bash", "dirname", "find", "id", "mkdir", *tools):
            tool = shutil.which(name, path=self.env["PATH"])
            self.assertIsNotNone(tool, name)
            (bin_dir / name).symlink_to(tool)
        return str(bin_dir)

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


class SlotTokenTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        app, _ = self.repository({"scripts/e2e-slot.sh": "", "scripts/private-dir.sh": ""})
        self.command = ["bash", str(app / "scripts/e2e-slot.sh"), "98", "bash", "-c", "echo ran"]
        self.env["E2E_MAX_CONCURRENT"] = "1"

    def test_missing_flock_stops_slot_without_waiting(self) -> None:
        path = self.path_without_flock("curl", "date")
        result = subprocess.run(self.command, capture_output=True, text=True, env={**self.env, "PATH": path}, timeout=30)
        self.assertEqual(result.returncode, 2, result.stderr)
        diagnostics = [line for line in result.stderr.splitlines() if line.startswith("e2e-slot 98:")]
        self.assertEqual(len(diagnostics), 1, result.stderr)
        self.assertIn("flock exit status 127", diagnostics[0])
        self.assertIn("util-linux", diagnostics[0])
        self.assertNotIn("waiting", result.stderr)
        self.assertEqual(result.stdout, "")

    @unittest.skipUnless(HAS_FLOCK, "flock is not installed")
    def test_slot_waits_until_the_token_is_released(self) -> None:
        token = self.snapshots / "tokens/token-1"
        self.snapshots.mkdir(mode=0o700)
        token.parent.mkdir()
        with token.open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with subprocess.Popen(self.command, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as run:
                try:
                    self.assertTrue(select.select([run.stderr], [], [], 30)[0], "slot did not report waiting")
                    self.assertIn(b"waiting: all 1 e2e runs", os.read(run.stderr.fileno(), 4096))
                    self.assertIsNone(run.poll())
                    fcntl.flock(lock, fcntl.LOCK_UN)
                    stdout, stderr = run.communicate(timeout=30)
                    self.assertEqual(run.returncode, 0, stderr)
                    self.assertEqual(stdout, b"ran\n")
                finally:
                    run.kill()
                    run.wait(timeout=30)


@unittest.skipUnless(HAS_FLOCK, "flock is not installed")
class SlotPreviewTests(PluginDirTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.snapshots = self.tmp / "snapshots café"
        self.env["E2E_SNAPSHOT_ROOT"] = str(self.snapshots)
        self.app, self.sha = self.repository(
            {"scripts/e2e-slot.sh": "", "scripts/private-dir.sh": "", "e2e/docker-compose.yaml": "services: {}\n",
             "scripts/agent-stack/stack.py": "pass\n"},
        )
        self.app = self.app.rename(self.tmp / "app checkout")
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

    def preview_build_dir(self, command: str) -> Path:
        # The archived Playwright specs read --outDir as one literal token.
        return (self.tree / command.split("--outDir ", 1)[1].split()[0]).resolve()

    def test_client_plugins_are_built_from_copies_into_the_runs_own_build(self) -> None:
        plugin = self.plugin("plugin", link_to=self.app)
        result, (plugins, plugin_dirs, server) = self.run_slot(MINDROOM_CLIENT_PLUGINS=str(plugin))
        self.assertEqual(result.returncode, 0, result.stderr)
        copy = self.copies / "plugin"
        self.assertEqual((plugins, plugin_dirs), (str(copy), ""))
        build = self.snapshots / "builds/slot-98"
        self.assertIn(" vite preview ", server)  # Not an incidental match on the permit's filename.
        self.assertEqual(self.preview_build_dir(server), build)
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
        self.assertEqual(self.preview_build_dir(server), commit_build)
        self.assertEqual((commit_build / "plugins").read_text(), "\n")

    def test_managed_server_command_executes_in_a_posix_shell_with_unicode_paths(self) -> None:
        self.app = self.app.rename(self.tmp / "app checkout café")
        vite = self.app / "node_modules/vite/bin/vite.js"
        vite.parent.mkdir(parents=True)
        vite.write_text("require('node:fs').writeFileSync(process.env.ARGV, JSON.stringify(process.argv.slice(2)));\n")
        argv = self.tmp / "argv.json"
        shell = shutil.which("dash") or "/bin/sh"
        for mode, plugin in (("--fresh", ""), ("--preview", ""), ("--preview", str(self.plugin("plugin")))):
            with self.subTest(mode=mode, plugin=bool(plugin)):
                argv.unlink(missing_ok=True)
                expected = ["--port", "47123", "--strictPort"]
                child = 'export E2E_PORT=47123; exec "$1" -c "$E2E_SERVER_COMMAND"'
                if mode == "--preview":
                    child = 'case "$E2E_SERVER_COMMAND" in *" vite preview "*) ;; *) exit 17;; esac; ' + child
                    expected = ["preview", "--host", "127.0.0.1", *expected, "--outDir",
                                f"../builds/{'slot-98' if plugin else self.sha}"]
                result = subprocess.run(
                    ["bash", str(self.app / "scripts/e2e-slot.sh"), "98", mode, "sh", "-ec", child, "web-server", shell],
                    env=self.env | {"LC_ALL": "C", "ARGV": str(argv), "MINDROOM_CLIENT_PLUGINS": plugin},
                    capture_output=True, text=True, timeout=30,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(argv.read_text()), expected)
                self.assertFalse(list((self.tmp / "slots").iterdir()))
                self.assertFalse(list(self.snapshots.glob("*.vite")))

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

    def test_missing_flock_stops_suite_before_creating_a_run(self) -> None:
        path = self.path_without_flock("awk", "cut", "date", "git", "grep", "node", "sed", "sort")
        # An empty slot list keeps the unfixed suite from probing ports.
        result = subprocess.run(
            ["bash", str(self.repo / "scripts/e2e-suite.sh"), "--slots", "", "e2e/a.spec.ts"],
            capture_output=True, text=True, env={**self.env, "PATH": path}, timeout=30,
        )
        self.assertFalse(self.snapshots.exists(), result.stderr)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertRegex(result.stderr, r"\Ae2e-suite: [^\n]*flock[^\n]*util-linux\n\Z")

    def runs(self, *options: str, **env: str) -> list[tuple[str, bool]]:
        """The suite's slot runs, as their Playwright filter and whether they are on the production build."""
        if not HAS_FLOCK:
            self.skipTest("flock is not installed")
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

    def test_relative_snapshot_root_and_resume_keep_artifacts_in_the_run_directory(self) -> None:
        snapshot = self.tmp / "snapshot"
        snapshot.mkdir()
        (self.repo / "scripts/e2e-slot.sh").write_text("""#!/bin/sh
set -eu
[ "$2" != preflight ] || exit 0
printf '%s\\n' "$*" >> "$SLOT_LOG"
cd "$SLOT_CHECKOUT"
while [ "$1" != --output ]; do shift; done
mkdir -p "$(dirname "$PLAYWRIGHT_JSON_OUTPUT_FILE")" "$2"
printf '%s\\n' '{"suites":[{"specs":[{"tests":[{"status":"expected","results":[{"status":"passed","duration":0}]}]}]}]}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"
printf '%s\\n' "$E2E_SNAPSHOT_ROOT" > "$2/artifact"
""")
        for resume in (False, True):
            with self.subTest(resume=resume):
                root = self.repo / ("resume artifacts" if resume else "fresh artifacts")
                env = {"E2E_SNAPSHOT_ROOT": str(root) if resume else root.name, "SLOT_CHECKOUT": str(snapshot)}
                self.assertEqual(self.runs("e2e/a.spec.ts", **env), [("e2e/a.spec.ts", True)])
                run, = root.glob("suite-*")
                names = ["a.spec.ts"]
                if resume:
                    # Model an interruption after only the first spec finished.
                    with (run / "specs.txt").open("a") as specs:
                        specs.write("e2e/b.spec.ts\n")
                    self.assertEqual(self.runs("--resume", str(run.relative_to(self.repo)), **env), [("e2e/b.spec.ts", True)])
                    names.append("b.spec.ts")
                self.assertEqual(
                    [line.split("\t")[:3] for line in (run / "results.tsv").read_text().splitlines()[1:]],
                    [[name, "1", "0"] for name in names],
                )
                for name in names:
                    self.assertTrue((run / "json" / f"{name}.json").is_file())
                    self.assertEqual((run / "output" / name / "artifact").read_text().strip(), str(root))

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

    @unittest.skipUnless(shutil.which("flock"), "needs flock")
    def test_resume_preserves_completed_results_on_manifest_write_failure(self) -> None:
        limit = 5  # Stop within the spec name so a truncated manifest would make resume retry it.
        node = self.tmp / "bin/node"
        node.write_text(f'''#!/usr/bin/env python3
import os, resource, signal, stat, sys
args = [{shutil.which('node')!r}, *sys.argv[1:]]
if args[2:3] == ["--completed-manifest"]:
    if os.environ["MANIFEST_WRITE_ERROR"] == "ENOSPC":
        with open("/dev/full", "wb") as full:
            os.dup2(full.fileno(), 1)
    else:
        # Cap only the classifier child, writing to the suite's own temporary regular file.
        assert stat.S_ISREG(os.fstat(1).st_mode)
        signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
        resource.setrlimit(resource.RLIMIT_FSIZE, ({limit}, {limit}))
os.execv(args[0], args)
''')
        node.chmod(0o755)
        for fault in ("ENOSPC", "EFBIG"):
            with self.subTest(fault=fault):
                if fault == "ENOSPC" and not Path("/dev/full").is_char_device():
                    self.skipTest("needs /dev/full")
                previous_runs = set(self.snapshots.glob("suite-*"))
                self.runs("e2e/a.spec.ts")
                run, = set(self.snapshots.glob("suite-*")) - previous_runs
                manifest, report = run / "manifest.tsv", run / "json/a.spec.ts.json"
                report.write_bytes(report.read_bytes() + b"\n")  # A retry would overwrite these bytes.
                original_manifest_inode = manifest.stat().st_ino
                before = manifest.read_bytes(), report.read_bytes()
                self.log.unlink()
                result = subprocess.run(
                    ["bash", str(self.repo / "scripts/e2e-suite.sh"), "--slots", "98", "--resume", str(run)],
                    env={**self.env, "SLOT_LOG": str(self.log), "MANIFEST_WRITE_ERROR": fault},
                    capture_output=True, text=True, timeout=15,
                )
                self.assertEqual((manifest.read_bytes(), report.read_bytes()), before, result.stderr)
                self.assertEqual(manifest.stat().st_ino, original_manifest_inode)
                self.assertFalse(self.log.exists(), result.stderr)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(fault, result.stderr)
                if fault == "EFBIG" and sys.platform == "linux":
                    self.assertEqual((run / "manifest.kept").read_bytes(), before[0][:limit])

    def test_without_plugin_directories_the_specs_are_given_as_named(self) -> None:
        runs = self.runs("e2e/a.spec.ts", "./e2e/a.spec.ts")
        self.assertEqual(runs, [("./e2e/a.spec.ts", True), ("e2e/a.spec.ts", True)])

    @unittest.skipUnless(shutil.which("flock"), "needs flock")
    def test_resume_publishes_partial_results_when_report_unlink_fails(self) -> None:
        self.runs("e2e/a.spec.ts", "e2e/b.spec.ts")
        run, = self.snapshots.glob("suite-*")
        out = self.tmp / "partial.tsv"
        stale = run / "json/b.spec.ts.json"
        stale.write_text("{invalid")
        manifest = run / "manifest.tsv"
        completed, _ = manifest.read_text().splitlines(keepends=True)
        # Fail only the stale report unlink, even on a host where the test runs as root.
        unlink = self.tmp / "bin/unlink"
        unlink.write_text(f'''#!/bin/sh
if [ "$1" = "$BLOCKED_REPORT" ]; then echo 'unlink fixture: Permission denied' >&2; exit 1; fi
exec "{shutil.which('unlink')}" "$@"
''')
        unlink.chmod(0o755)
        self.log.unlink()
        result = subprocess.run(
            ["bash", str(self.repo / "scripts/e2e-suite.sh"), "--slots", "98", "--resume", str(run), "--out", str(out)],
            env={**self.env, "SLOT_LOG": str(self.log), "BLOCKED_REPORT": str(stale)},
            capture_output=True, text=True, timeout=20,
        )
        self.assertIn("unlink fixture: Permission denied", result.stderr)
        self.assertEqual(manifest.read_text(), completed)
        self.assertEqual(stale.read_text(), "{invalid")
        self.assertFalse(self.log.exists())
        row, = (run / "results.tsv").read_text().splitlines()[1:]
        self.assertEqual(row.split("\t")[:3], ["a.spec.ts", "1", "0"])
        self.assertEqual(out.read_bytes(), (run / "results.tsv").read_bytes())
        self.assertEqual(result.returncode, 1, result.stderr)

    @unittest.skipUnless(shutil.which("flock"), "needs flock")
    def test_retention_skips_aged_run_locked_by_resume(self) -> None:
        self.runs("e2e/a.spec.ts")
        run, = self.snapshots.glob("suite-*")
        report = run / "json/a.spec.ts.json"
        before = report.read_bytes()
        idle = self.snapshots / "suite-legacy-idle"
        refreshed = self.snapshots / "suite-refreshed"
        past = time.time() - 3 * 86400
        ready, release = self.tmp / "ready", self.tmp / "release"
        find = self.tmp / "bin/find"
        find.write_text(f'''#!/bin/sh
if [ "$1" = "$E2E_SNAPSHOT_ROOT" ] && [ "$2" = -mindepth ] && [ -n "${{REFRESHED:-}}" ]; then
    "{shutil.which('find')}" "$@" > "$FIND_OUTPUT" || exit $?
    touch "$REFRESHED"
    exec cat "$FIND_OUTPUT"
fi
exec "{shutil.which('find')}" "$@"
''')
        find.chmod(0o755)
        node = self.tmp / "bin/node"
        node.write_text(f'''#!/bin/sh
if [ "$2" = --completed-manifest ]; then
    touch "$READY"
    until [ -e "$RELEASE" ]; do sleep .02; done
fi
exec "{shutil.which('node')}" "$@"
''')
        node.chmod(0o755)
        env = {**self.env, "SLOT_LOG": str(self.log), "READY": str(ready), "RELEASE": str(release), "REFRESHED": ""}
        with subprocess.Popen(
            ["bash", str(self.repo / "scripts/e2e-suite.sh"), "--slots", "98", "--resume", str(run)],
            env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
        ) as owner:
            try:
                deadline = time.monotonic() + 12
                while not ready.exists():
                    self.assertTrue(owner.poll() is None and time.monotonic() < deadline)
                    time.sleep(.02)
                for other in (idle, refreshed):
                    for name in ("json", "output", "logs"):
                        target = other / name
                        target.mkdir(parents=True)
                        (target / "keep").touch()
                        os.utime(target, (past, past))
                    if other == refreshed:
                        (other / "run.lock").touch()
                    os.utime(other, (past, past))
                os.utime(run, (past, past))
                found = self.tmp / "found"
                self.runs("e2e/a.spec.ts", FIND_OUTPUT=str(found), REFRESHED=str(refreshed))
                self.assertIn(os.fsencode(refreshed), found.read_bytes().split(b"\0"),
                              "refreshed run never reached the retention age recheck")
                self.assertTrue(report.exists(), "retention deleted a locked run's report")
                self.assertEqual(report.read_bytes(), before)
                self.assertTrue((refreshed / "json/keep").is_file())
                self.assertFalse((idle / "json").exists())
                self.assertFalse((idle / "output").exists())
                self.assertTrue((idle / "logs").is_dir())
            finally:
                release.touch()
            out, _ = owner.communicate(timeout=20)
            self.assertEqual(owner.returncode, 0, out)


if __name__ == "__main__":
    unittest.main()
