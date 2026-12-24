#!/usr/bin/env python3
"""Tests for pr_gate.py, pre-push and install-hook.sh. Run: python3 scripts/bot/test_pr_gate.py"""
import contextlib
import io
import re
import shutil
import subprocess
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import pr_gate as gate

HEAD = "a" * 40
MERGED = "b" * 40
HERE = Path(__file__).resolve().parent
SERVER = "packages/server/src"
ALWAYS = [name for name, paths in gate.EXPECTED.items() if paths == ["*"]]


def check(name, conclusion="success", status="completed", id=1, app=None):
    app = app or gate.OTHER_APPS.get(name, "github-actions")
    return {"name": name, "conclusion": conclusion, "status": status, "id": id,
            "app": {"slug": app}}


def green(*without):
    return [check(name) for name in ALWAYS if name not in without]


class GitHub:
    """Answers like the REST API and remembers what was written."""

    def __init__(self, files=("docs/x.md",), checks=None, reviews=(), statuses=(), behind=0, **pr):
        self.behind = behind
        self.files = [{"filename": f} for f in files]
        self.checks = checks if checks is not None else green()
        self.reviews, self.statuses = list(reviews), list(statuses)
        self.pr = {"number": 7, "title": "T", "state": "open", "draft": False,
                   "mergeable": True, "base": {"ref": "preview"},
                   "head": {"sha": HEAD, "repo": {"full_name": gate.REPO}},
                   "merged_at": None, **pr}
        self.writes = []

    def __call__(self, path, method="GET", body=None):
        if method != "GET":
            self.writes.append((method, path, body))
            return {"sha": MERGED}
        path = path.split("?")[0]
        return {
            "pulls/7": self.pr, "pulls/7/files": self.files,
            "pulls/7/reviews": self.reviews,
            f"commits/{HEAD}/check-runs": {"check_runs": self.checks},
            f"commits/{HEAD}/status": {"statuses": self.statuses},
            f"compare/preview...{HEAD}": {"behind_by": self.behind},
        }[path]


def run(github, *argv):
    out = io.StringIO()
    with mock.patch.object(gate, "api", github), contextlib.redirect_stdout(out):
        return gate.main([str(a) for a in argv]), out.getvalue()


class AskFirst(unittest.TestCase):
    def test_risky_paths_ask_and_others_do_not(self):
        for path in (f"{SERVER}/rbac/db/migrations.ts", f"{SERVER}/middleware/dataAccess.ts",
                     f"{SERVER}/services/connectionResolver.ts", f"{SERVER}/services/clickhouse.ts",
                     f"{SERVER}/services/ai/engine.ts", f"{SERVER}/mcp/safety.ts",
                     "packages/server/package.json", "bun.lock", "charts/chouse-ui/values.yaml",
                     ".github/workflows/x.yml", "scripts/bot/pr_gate.py", ".env.example",
                     # found by the review
                     *(f"{SERVER}/{f}" for f in (
                         "index.ts", "services/alerting/store.ts", "services/dashboards/access.ts",
                         "services/scheduledQueries/runner.ts", "services/observe/new.ts",
                         "routes/live-queries.ts", "routes/dashboards.ts", "routes/notebooks.ts")),
                     "cli/internal", "cli/internal/cli/auth.go", "src/api/client.ts",
                     "src/helpers/createTableSql.ts", "src/helpers/sqlUtils.ts", "src/hooks/useQuery.ts",
                     "src/features/explorer/components/AlterTable.tsx", "cli/internal/cli/query.go",
                     "src/stores/rbac.ts", "src/features/rbac/components/RoleFormDialog.tsx",
                     # folders and patterns, as a plan may name them
                     "packages/*", "packages/**", f"{SERVER}/rbac", f"{SERVER}/mcp/",
                     f"./{SERVER}/rbac", str(gate.ROOT / SERVER / "rbac"),
                     "src/{api,lib}/*", "src/nothing/*", "../x", ".", ""):
            self.assertEqual(run(None, "ask-first", "--files", path)[0], 1, path)
        for path in ("src/lib/log.ts", "docs/cli.md", f"{SERVER}/utils/text.ts",
                     f"{SERVER}/routes/metrics.test.ts"):
            self.assertEqual(run(None, "ask-first", "--files", path)[0], 0, path)

    def test_every_pattern_still_names_a_real_file(self):
        tracked = gate.git("ls-files", "-co", "--exclude-standard").splitlines()
        for patterns in (*gate.ASK_FIRST.values(), gate.LAB, gate.CLI, gate.HELM):
            for p in patterns:
                self.assertTrue(any(gate.matches(f, [p]) for f in tracked), p)

    def test_a_branch_reports_announcements_and_files_outside_the_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "changelogs/unreleased").mkdir(parents=True)
            for kind in ("major", "minor", "patch"):
                (root / f"changelogs/unreleased/{kind}.md").write_text(f"type: {kind}\n\n### Added\n")
            plan = root / "plan"
            plan.write_text("changelogs/*\n")
            files = [f"changelogs/unreleased/{k}.md" for k in ("major", "minor", "patch", "deleted")]
            with mock.patch.object(gate, "ROOT", root), mock.patch.object(
                    gate, "branch_files", return_value=[*files, "src/lib/log.ts"]):
                code, out = run(None, "ask-first", "--planned", plan)
        self.assertEqual(code, 1)
        self.assertIn("a breaking change: changelogs/unreleased/major.md", out)
        self.assertIn("a new feature: changelogs/unreleased/minor.md", out)
        self.assertNotIn("patch.md", out)
        self.assertIn("not in the plan: src/lib/log.ts", out)
        self.assertNotIn("not in the plan: changelogs", out)


class Ready(unittest.TestCase):
    def test_green_is_ready(self):
        self.assertEqual(run(GitHub(), "ready", 7)[0], 0)

    def test_each_blocker_stops_it(self):
        most = green("Build")
        for name, github in {
            "draft": GitHub(draft=True),
            "closed": GitHub(state="closed"),
            "conflict": GitHub(mergeable=False),
            "mergeable unknown": GitHub(mergeable=None),
            "to main": GitHub(base={"ref": "main"}),
            "from a fork": GitHub(head={"sha": HEAD, "repo": {"full_name": "x/chouse-ui"}}),
            "from a deleted fork": GitHub(head={"sha": HEAD, "repo": None}),
            "red": GitHub(checks=[*most, check("Build", "failure")]),
            "cancelled": GitHub(checks=[*most, check("Build", "cancelled")]),
            "skipped": GitHub(checks=[*most, check("Build", "skipped")]),
            "running": GitHub(checks=[*most, check("Build", None, "in_progress")]),
            "not started": GitHub(checks=most),
            "same name, other app": GitHub(checks=[*most, check("Build", app="someone")]),
            "no secret scan": GitHub(checks=green("GitGuardian Security Checks")),
            "no checks": GitHub(checks=[]),
            "behind preview": GitHub(behind=1),
            "no lab check": GitHub(files=["packages/server/src/index.ts"]),
            "no chart check": GitHub(files=["charts/chouse-ui/Chart.yaml"]),
            "red extra check": GitHub(checks=[*green(), check("X", "failure", app="x")]),
            "red status": GitHub(statuses=[{"context": "s", "state": "pending"}]),
            "changes asked": GitHub(reviews=[{"user": {"login": "x"}, "state": "CHANGES_REQUESTED"}]),
        }.items():
            self.assertEqual(run(github, "ready", 7)[0], 1, name)

    def test_only_the_newest_run_of_a_check_counts(self):
        old_red = [check("Build", "success", id=9), check("Build", "failure", id=2)]
        old_green = [check("Build", "success", id=2), check("Build", "failure", id=9)]
        self.assertEqual(run(GitHub(checks=green("Build") + old_red), "ready", 7)[0], 0)
        self.assertEqual(run(GitHub(checks=green("Build") + old_green), "ready", 7)[0], 1)

    def test_expected_checks_match_the_workflows(self):
        flows = gate.ROOT / ".github/workflows"
        text = "".join(f.read_text() for f in flows.glob("*.yml"))
        for name in gate.EXPECTED:
            if name not in gate.OTHER_APPS:
                # GitHub adds a matrix value in brackets, unless the name has it.
                known = f"    name: {name}\n" in text or f"    name: {name.split(' (')[0]}" in text
                self.assertTrue(known, name)
        for flow, ours in (("lab", gate.LAB), ("cli", gate.CLI), ("helm", gate.HELM)):
            block = re.search(r"    paths:\n((?:      .*\n)+)", (flows / f"{flow}.yml").read_text())[1]
            theirs = re.findall(r'^      - "?([^"\n]+)"?$', block, re.M)
            self.assertEqual(sorted(p.replace("**", "*") for p in theirs), sorted(ours), flow)

    def test_github_error_is_not_ready(self):
        def broken(*_):
            raise urllib.error.HTTPError("u", 502, "bad", {}, None)
        self.assertEqual(run(broken, "ready", 7)[0], 1)


class Merge(unittest.TestCase):
    def test_merges_that_commit_and_keeps_the_owners_words_private(self):
        github = GitHub()
        self.assertEqual(run(github, "merge", 7, "--head", HEAD, "--yes", "Lead merges it")[0], 0)
        comment, merge = github.writes
        self.assertIn(HEAD, comment[2]["body"])
        self.assertNotIn("Lead merges it", comment[2]["body"])
        self.assertEqual(merge, ("PUT", "pulls/7/merge", {"sha": HEAD, "merge_method": "squash"}))

    def test_refuses_without_writing(self):
        fork = {"sha": HEAD, "repo": {"full_name": "x/chouse-ui"}}
        for name, github, head, yes in (
            ("code changed", GitHub(), "c" * 40, "yes"),
            ("short commit", GitHub(), HEAD[:7], "yes"),
            ("no words", GitHub(), HEAD, " "),
            ("red since", GitHub(checks=[check("Build", "failure")]), HEAD, "yes"),
            ("fork", GitHub(head=fork), HEAD, "yes"),
        ):
            self.assertEqual(run(github, "merge", 7, "--head", head, "--yes", yes)[0], 1, name)
            self.assertEqual(github.writes, [], name)


class CanClean(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.work = self.root / "tree"
        subprocess.run(["git", "init", "-q", "-b", "preview", str(self.root / "repo")], check=True)
        (self.root / "repo/.gitignore").write_text(
            "node_modules\ndist\n.env\n*.db\n.egm/\n*.log\n.devcontainer/lab/.state/\n")
        (self.root / "repo/seed.sql").touch()  # git has it, so nothing to lose
        self.git("add", ".")
        self.git("commit", "-m", "one")
        self.git("worktree", "add", "-q", str(self.work), "-b", "feat")
        self.git("commit", "--allow-empty", "-m", "two", cwd=self.work)
        self.head = self.git("rev-parse", "feat")

    def git(self, *args, cwd=None):
        return subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
            cwd=cwd or self.root / "repo", capture_output=True, text=True, check=True
        ).stdout.strip()

    def clean(self, path=None, **pr):
        github = GitHub(**{"merged_at": "now", "head": {"ref": "feat", "sha": self.head}, **pr})
        return run(github, "can-clean", 7, "--worktree", path or self.work)

    def test_build_output_can_go(self):
        for name in ("node_modules/a/key.pem", "docs/portfolio/node_modules/x", "dist/a.js",
                     "packages/server/dist/index.js", "packages/server/data/rbac.db",
                     "dist/assets/index-Ab12Cd34.css", "dist/assets/logo-Ab12Cd34.png"):
            (self.work / name).parent.mkdir(parents=True, exist_ok=True)
            (self.work / name).touch()
        code, out = self.clean()
        self.assertEqual(code, 0, out)
        self.assertIn(f"update-ref -d refs/heads/feat {self.head}", out)
        self.assertIn("dev database", out)

    def test_anything_else_stops_it(self):
        self.git("config", "status.showUntrackedFiles", "no")
        for name in (".env", "note.txt", ".egm/design_draft.md", "run.log", "dist/export.csv",
                     "dist/my-notes.md", "dist/screenshot-20261224.png", "docs/portfolio/dist/screenshot.png",
                     "packages/server/data/customer.db", "dist/server.key",
                     "dist/nested/.git/config", ".devcontainer/lab/.state/seed.json"):
            path = self.work / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.touch()
            self.assertEqual(self.clean()[0], 1, name)
            path.unlink()
            if "/" in name:
                shutil.rmtree(self.work / name.split("/")[0])
        self.assertEqual(self.clean()[0], 0)

    def test_commits_that_were_not_merged_stop_it(self):
        self.git("commit", "--allow-empty", "-m", "later", cwd=self.work)
        self.assertEqual(self.clean()[0], 1)
        # The branch still holds it when the worktree has moved elsewhere.
        self.git("checkout", "-q", "--detach", self.head, cwd=self.work)
        code, out = self.clean()
        self.assertEqual(code, 1)
        self.assertIn("local branch feat", out)

    def test_a_branch_that_is_only_behind_can_go(self):
        old = self.head
        self.git("commit", "--allow-empty", "-m", "made on GitHub", cwd=self.work)
        self.head = self.git("rev-parse", "feat")
        self.git("reset", "-q", "--hard", old, cwd=self.work)
        code, out = self.clean()
        self.assertEqual(code, 0, out)
        self.assertIn(f"refs/heads/feat {old}", out)

    def test_a_testers_worktree_leaves_the_builders_branch_alone(self):
        other = self.root / "tester"
        self.git("worktree", "add", "-q", "--detach", str(other), self.head)
        code, out = self.clean(other)
        self.assertEqual(code, 0, out)
        self.assertIn("Keep the branch", out)
        self.assertNotIn("update-ref", out)
        self.git("worktree", "remove", str(self.work))
        self.assertIn("update-ref", self.clean(other)[1])

    def test_wrong_place_or_time(self):
        self.assertEqual(self.clean(self.root / "repo")[0], 1)
        self.assertEqual(self.clean(self.root / "gone")[0], 1)
        self.assertEqual(self.clean(merged_at=None)[0], 1)


class PushHook(unittest.TestCase):
    def test_real_pushes(self):
        with tempfile.TemporaryDirectory() as tmp:
            hooks = Path(tmp) / "hooks"
            hooks.mkdir()
            shutil.copy2(HERE / "pre-push", hooks)

            def git(*args):
                return subprocess.run(
                    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com",
                     "-c", f"core.hooksPath={hooks}", *args],
                    cwd=f"{tmp}/work", capture_output=True, text=True)
            subprocess.run(["git", "init", "-q", "--bare", f"{tmp}/far"], check=True)
            subprocess.run(["git", "init", "-q", "-b", "feat", f"{tmp}/work"], check=True)
            git("remote", "add", "origin", f"{tmp}/far")
            git("commit", "--allow-empty", "-m", "one")
            self.assertEqual(git("push", "origin", "feat").returncode, 0)
            git("commit", "--allow-empty", "-m", "two")
            self.assertEqual(git("push", "origin", "feat").returncode, 0)
            for branch in ("main", "preview"):
                refused = git("push", "origin", f"feat:{branch}")
                self.assertNotEqual(refused.returncode, 0)
                self.assertIn("Refused", refused.stderr)
            git("commit", "--amend", "--allow-empty", "-m", "rewritten")
            forced = git("push", "--force", "origin", "feat")
            self.assertNotEqual(forced.returncode, 0)
            self.assertIn("overwrite", forced.stderr)
            self.assertEqual(git("push", "origin", ":feat").returncode, 0)

    def test_install_updates_ours_and_leaves_others_alone(self):
        with tempfile.TemporaryDirectory() as tmp:
            here = Path(tmp).resolve() / "scripts/bot"
            here.mkdir(parents=True)
            for name in ("pre-push", "install-hook.sh"):
                shutil.copy2(HERE / name, here)
            subprocess.run(["git", "init", "-q", tmp], check=True)
            to, ours = Path(tmp) / ".git/hooks/pre-push", (HERE / "pre-push").read_text()

            def install():
                return subprocess.run([here / "install-hook.sh"], capture_output=True).returncode
            self.assertEqual((install(), to.read_text()), (0, ours))
            to.write_text(ours + "# older\n")
            self.assertEqual((install(), to.read_text()), (0, ours))
            to.write_text("#!/bin/sh\n")
            self.assertEqual((install(), to.read_text()), (1, "#!/bin/sh\n"))


if __name__ == "__main__":
    unittest.main()
