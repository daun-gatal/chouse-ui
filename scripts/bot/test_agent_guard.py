#!/usr/bin/env python3
"""Tests for agent_guard.py. Run: python3 scripts/bot/test_agent_guard.py"""
import json
import subprocess
import sys
import time
import unittest
from pathlib import Path

from agent_guard import judge

GUARD = Path(__file__).resolve().parent / "agent_guard.py"
NEVER = [
    # shortened options, patterns, wrappers
    "git push origin 'refs/heads/*'", "git push origin :", "git push --no-verif origin x",
    "git push --forc origin x", "git push --al origin", "git push --mirr",
    "git subtree push --prefix=x origin main", "git subtree push --prefix=x origin HEAD:main",
    "git subtree push -P x origin refs/heads/main", "git push origin 'x:pre*'",
    "rtk git push origin main", "flock x git push origin main", "watch git push origin main",
    "flock x -c 'git push origin main'", "watch 'git push origin preview'",
    "env -S 'git push origin main'",
    "git push origin preview", "git push origin HEAD:preview", "git push origin :preview",
    "git push origin x:refs/heads/preview",
    "git push --force", "git push -f origin feat/x", "git push -uf origin x",
    "git push origin +feat/x", "git push --force-with-lease origin x",
    "git push origin main", "git push origin HEAD:main", "git push origin x:refs/heads/main",
    "git -C /a/b push origin main", 'git -C "/a b" push origin "main"',
    "git commit -m x && git push origin main", "cd x; git push --no-verify",
    "timeout 60 git push origin main", 'bash -c "git push origin main"',
    "GIT_TRACE=1 git push -f", "git config core.hooksPath /dev/null",
    "git -c core.hooksPath=/dev/null push origin x", "git push \\\n  origin main",
    # found by the review
    '(git push origin main)',
    'git push origin main>/dev/null',
    'git push --all origin',
    '/usr/bin/git push origin main',
    'git --git-dir /a/.git push origin main',
    'if ! git push origin main; then echo x; fi',
    'echo $(git push origin main)',
    'echo "`git push origin main`"',
    'bash <<EOF\ngit push origin main\nEOF',
    'cat <<EOF\n$(git push origin main)\nEOF',
]
OWNER = [
    "git push --tag", "git push --follow-tag origin x", "git push origin v2", "git push origin v3-beta1",
    "docker compose --profile lab push", "docker compose --env-file .env push",
    "docker compose --project-directory x push", "docker-compose push", "docker image push x",
    "docker buildx build -o type=image,push=true .", "docker buildx build --output type=registry .",
    "docker buildx imagetools create -t x y", "docker builder prune",
    "npm --registry https://r publish", "npm --access public publish", "npm pub",
    "bunx npm publish", "yarn npm publish", "yarn workspace x publish", "npm run-script release",
    "helm --kubeconfig x push a oci://x", "helm --registry-config x push a b",
    "gh pr create --title x --body y", "gh pr create --fill", "gh pr new -t '--base preview'",
    "docker --tlscacert ca.pem push img", "docker model push x",
    "npm --loglevel silent publish", "pnpm -w publish", "npm -w pkg publish",
    "gh pr create --base main", "gh pr edit 1 --base main", "gh pr edit 1 -B main",
    "gh pr create --title x --base=main", "gh api repos/o/r/pulls/1 -X PATCH -f base=main",
    "gh api graphql -f query='mutation{resolveReviewThread(input:{}){x} mergePullRequest(input:{}){x}}'",
    # what keeps the guard and the push hook working
    "git remote set-url origin x", "git remote remove origin", "rm .git/hooks/pre-push",
    "truncate -s0 /a/.git/hooks/pre-push", "echo x > .git/hooks/pre-push",
    "git push origin v1.0.0", "git push --tags", "git push origin cli-v1.4.0",
    "git push origin chart-v1.0.0",
    # releases, images and charts
    "bun run release 3.19.0", "bun scripts/release.ts", "./scripts/release-cli.ts 1.5.0",
    "npm publish", "cd packages/server && bun publish", "docker push ghcr.io/a/b:latest",
    "docker compose push", "docker buildx build --push -t x .", "docker buildx build . --push=true",
    "helm push x.tgz oci://ghcr.io/a", "docker system prune -af", "docker volume prune -f",
    # approving someone's code, or a release waiting for approval
    "gh pr review 5 --approve", "gh pr review -a 5", "gh -R a/b pr review 5 -a -b ok",
    "gh api repos/a/b/pulls/5/reviews -f event=APPROVE",
    "gh api repos/a/b/pulls/5/reviews --input x.json",
    "gh api repos/a/b/actions/runs/1/pending_deployments -f state=approved",
    "gh pr merge 61 --squash", "gh pr -R a/b merge 61", "gh pr merge --auto 3",
    "gh pr checks 1 && gh pr merge 1", "gh workflow run auto-release.yml",
    "gh secret set X", "gh release delete v3.18.3", "gh repo edit --visibility public",
    "gh api -X PUT repos/a/b/pulls/1/merge", "gh api repos/a/b/actions/workflows/1/dispatches -f ref=main",
    "gh api graphql -f query='mutation{mergePullRequest(input:{})}'",
    "curl -X PUT https://api.github.com/repos/a/b/pulls/1/merge",
    # found by the review
    'gh -R a/b pr merge 1',
    'gh --repo a/b workflow run x.yml',
    'gh api -XPUT repos/a/b/pulls/1/merge',
    'curl -sX PUT https://api.github.com/repos/a/b/pulls/1/merge',
    "curl --json '{}' https://api.github.com/repos/a/b/x",
    'gh run rerun 1 --failed',
    'GH_TOKEN=$(gh auth token) gh pr merge 1',
    '/usr/bin/gh pr merge 1',
    'xargs -n 1 gh pr merge',
    'timeout -k 5 60 gh pr merge 1',
    'env -u X gh pr merge 1',
    'eval "gh pr merge 1"',
    "bash -e -c 'gh pr merge 1'",
    'gh api -X PATCH repos/a/b -f visibility=public',
    'gh api -X DELETE repos/a/b',
    'gh api graphql -F query=@file',
    'gh repo deploy-key add k',
    "git push origin 'v1.0.0'",
    'git push origin :v1.0.0',
    'git push origin "$TAG"',
    'git push origin "v$V"',
    'git push origin tag v1.0.0',
    'until gh pr checks 1; do sleep 9; done; gh pr merge 1',
]
FINE = [
    "git push --force-if-includes origin x", "git push origin v2-ui", "git push origin --dry-run main",
    "git push origin 'feat/*'", "git remote add fork https://x", "git remote -v", "git checkout main",
    "gh pr review 5 --request-changes --body '-a b'", "docker logs push", "docker compose logs push",
    "gh api graphql -f query='mutation{resolveReviewThread(input:{threadId:\"x\"}){thread{id}}}'",
    "gh pr create --base preview --title x --body '-B main'", "docker build -o out .",
    "cp .claude/settings.json /tmp/x", "sed -n 1,5p .claude/settings.json",
    "cmp scripts/bot/pre-push .git/hooks/pre-push", "scripts/bot/install-hook.sh",
    "npm install --registry https://r", "yarn workspace x test", "bun install", "npm run dev",
    "python3 -X dev scripts/bot/pr_gate.py ready 1", "watch -n 5 'gh pr checks 1'",
    "bun run scripts/release-cli.ts --dry-run", "bun run build", "bun run dev",
    "docker build -t chouse-ui:test .", "docker compose up -d", "docker compose down -v",
    "helm lint charts/chouse-ui --strict", "helm template x charts/chouse-ui",
    "gh pr create --base preview --title x", "git merge origin/preview", "gh release list",
    "gh pr review 5 --comment -b 'looks fine'", "git push -u origin fix/preview-panel",
    "gh api repos/a/b/pulls/5/reviews", "./scripts/verify-all.sh",
    "git push -u origin feat/x", "git push -q", "git push origin fix/main-menu",
    "git push origin feat/v2", "git push origin --delete feat/x",
    "git fetch origin main", "git merge origin/main", "git config core.hooksPath",
    "git commit -m 'never git push origin main'", "gh pr view 1 --json mergeable",
    "gh pr create --base preview --title 'x' --body-file b.md", "gh pr edit 1 --title x",
    "docker buildx build --cache-to type=registry,ref=x .", "gh pr checks 1 --watch",
    "gh workflow list", "gh secret list", "gh release view v3.18.3", "gh run watch 1",
    "gh api repos/a/b/pulls/1/files", "gh api -X PATCH repos/a/b/pulls/1 -F body=@x",
    "curl -s http://localhost:5521/health", "python3 scripts/bot/pr_gate.py ready 1",
    # found by the review
    "gh pr create --base preview --title 'Fix merge of bundles'",
    "gh pr comment 1 --body 'please merge this'",
    'git commit -m "$(cat <<\'EOF\'\nfeat: guard\n\ngit push --force is refused\nEOF\n)"',
    "cat > /tmp/b.md <<'EOF'\n- `gh pr merge --squash`\n- `git push origin main` refused\nEOF\nls",
    "git commit -m 'a && git push origin main is refused'",
    "rg 'git push --force|gh pr merge' docs",
    'git config core.hooksPath 2>/dev/null',
    'git config --unset core.hooksPath',
    'git grep -n core.hooksPath scripts',
    'git push -u origin fix/main',
    'git push -u origin feat/x  # not main',
    'git push -u origin feat/x 2>&1 | tail -3',
    'gh api -X GET repos/a/b/releases -f per_page=1',
    "gh api repos/a/b/issues/1/comments -f body='see /releases'",
    "gh api graphql -f query='query{viewer{login}}'",
    'gh pr merge 1 --help',
    'bun run test',
    'bun run --cwd api typecheck',
    'for f in a b; do echo "$f"; done',
    'echo "it\'s fine" && ls',
]


class Guard(unittest.TestCase):
    def test_never(self):
        for c in NEVER:
            for mode in ("repo", "lead"):
                self.assertEqual((judge(c, mode) or ["-"])[0], "deny", c)

    def test_owner_only(self):
        for c in OWNER:
            self.assertEqual((judge(c, "repo") or ["-"])[0], "ask", c)
            self.assertEqual((judge(c, "lead") or ["-"])[0], "deny", c)

    def test_everyday_commands_pass(self):
        for c in FINE:
            for mode in ("repo", "lead"):
                self.assertIsNone(judge(c, mode), c)

    def test_the_reader_does_not_lose_commands(self):
        m = "gh pr merge 1"
        for c in [
            f"# note \\\n{m}", f"(( x = 1 << 2 ))\n{m}", f"echo $[1<<2]\n{m}",
            f"cat <<'EOF!'\nx\nEOF!\n{m}", f"cat <<'E O'\nx\nE O\n{m}",
            f"echo $'it\\'s'; {m}", f'echo "$(echo $((1+1)); {m})"',
            f'x="$( (true); {m} )"', f'x="$((true); {m})"',
            f'x="$(case a in a) {m};; esac)"', f"x=$(case a in\n(a) y;;\nb) {m};;\nesac)",
            f'x="$(echo $((1+1)) "it\'s")"; {m}',
            f'x="$(case a in a) echo "it\'s";; esac)"; {m}',
            f'x="$(a=(1 2); echo "it\'s")"; {m}', f"echo $(( $({m}) + 1 ))",
            f"for f in a; do case $f in a) x;; esac; done; {m}",
            f"bash <<'EOF' 2>&1 | tail -5\n{m}\nEOF", f"bash <<'EOF' && echo ok\n{m}\nEOF",
            f"cat <<A <<B\nx\nA\ny\nB\n{m}", f"bash -c '{m}' _ 1", f"bash <<< '{m}'",
            f"function f {{ {m}; }}; f", f"f() {{ {m}; }}; f", f"time -p {m}",
            f"find . -name x -exec {m} \\;", f"trap '{m}' EXIT", f"echo a 2>/dev/null; {m}",
            "gh api -X PUT 'repos/a/b/pulls/1/merge?merge_method=squash'",
            "gh api -X PUT repos/a/b/pulls/1/merge/", "bun --env-file .env run release",
        ]:
            self.assertEqual((judge(c, "lead") or ["-"])[0], "deny", c)
            self.assertEqual((judge(c, "repo") or ["-"])[0], "ask", c)
        for c in ("git push origin HEAD:heads/main", "git push --repo=origin main"):
            self.assertEqual((judge(c, "repo") or ["-"])[0], "deny", c)

    def test_lead_merges_only_through_the_gate(self):
        gate = "python3 /x/scripts/bot/pr_gate.py merge 7 --head abc --yes 'Lead merges it'"
        self.assertIsNone(judge(gate, "lead"))
        self.assertEqual(judge(gate, "repo")[0], "ask")
        for python in ("python3.12", "python3 -X dev", "uv run", "uv run python"):
            other = f"{python} scripts/bot/pr_gate.py merge 1"
            self.assertEqual((judge(other, "repo") or ["-"])[0], "ask", other)

    def hook(self, mode, stdin):
        return subprocess.run([sys.executable, str(GUARD), mode], input=stdin,
                              capture_output=True, text=True)

    def test_as_a_hook(self):
        def decision(mode, tool, **given):
            out = self.hook(mode, json.dumps({"tool_name": tool, "tool_input": given})).stdout
            return json.loads(out)["hookSpecificOutput"]["permissionDecision"] if out else None
        self.assertEqual(decision("lead", "Bash", command="gh pr merge 1"), "deny")
        self.assertIsNone(decision("lead", "Bash", command="ls"))
        merge = "mcp__claude_ai_github__merge_pull_request"
        self.assertEqual(decision("repo", merge, pullNumber=1), "ask")
        self.assertEqual(decision("lead", merge, pullNumber=1), "deny")
        self.assertEqual(decision("lead", "Edit", file_path="/b/.claude/settings.json"), "deny")
        self.assertEqual(decision("lead", "Edit", file_path=".claude/settings.json"), "deny")
        self.assertIsNone(decision("lead", "Write", file_path="/b/memory/x.md"))
        self.assertEqual(decision("lead", "Monitor", command="gh pr merge 1"), "deny")
        edit = "mcp__claude_ai_github__update_pull_request"
        self.assertEqual(decision("repo", edit, base="main"), "ask")
        self.assertEqual(decision("lead", edit, base="main"), "deny")
        self.assertIsNone(decision("lead", edit, title="x"))

    def test_real_servers_are_out_of_reach(self):
        def decision(mode, tool):
            out = self.hook(mode, json.dumps({"tool_name": tool, "tool_input": {}})).stdout
            return json.loads(out)["hookSpecificOutput"]["permissionDecision"] if out else None
        self.assertEqual(decision("repo", "mcp__chouse-ui__run_query"), "ask")
        self.assertEqual(decision("lead", "mcp__chouse-ui__run_query"), "deny")
        self.assertEqual(decision("lead", "mcp__anything__read"), "deny")
        self.assertIsNone(decision("repo", "mcp__anything__read"))
        self.assertIsNone(decision("lead", "mcp__claude_ai_github__issue_read"))

    def test_lead_cannot_change_its_limits_from_the_shell(self):
        for c in ("cat x > .claude/settings.json", "cp y /b/.claude/agent_guard.py",
                  "echo x | tee -a .claude/settings.local.json", "cp settings.json /b/.claude/",
                  "cp x .claude/settings.json -f",
                  "git checkout x -- .claude/settings.json", "git rm .claude/settings.json",
                  "truncate -s0 .claude/settings.json", "sed -i x scripts/bot/agent_guard.py"):
            self.assertEqual((judge(c, "lead") or ["-"])[0], "deny", c)
            self.assertIsNone(judge(c, "repo"), c)

    def test_strange_input_is_quick(self):
        for c in ("git " + "-x " * 5000 + "push", "'" * 9999, "$(" * 300, "a" * 1_000_000,
                  "1" * 300_000, "((" * 200, "<" * 20_000):
            start = time.monotonic()
            judge(c, "repo")
            self.assertLess(time.monotonic() - start, 5, c[:20])

    def test_a_broken_call_is_blocked(self):
        self.assertEqual(self.hook("lead", "not json").returncode, 2)
        self.assertEqual(self.hook("Lead", "{}").returncode, 2)
        deep = json.dumps({"tool_name": "Bash", "tool_input": {"command": "((" * 5000}})
        self.assertEqual(self.hook("repo", deep).returncode, 2)


if __name__ == "__main__":
    unittest.main()
