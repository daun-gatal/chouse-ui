#!/usr/bin/env python3
"""The gates around CHouse Lead (docs/bot.md). Nothing here decides for the owner.

pr_gate.py ask-first [--base origin/preview] [--planned FILE]
    What in this branch needs the owner's yes. With --planned, also lists the
    changed files the plan (one path or pattern per line) doesn't name.
pr_gate.py ask-first --files PATH...
    The same for the files, folders or patterns a plan names, before any code
    exists.
pr_gate.py ready PR
    Whether a pull request can be offered to the owner for merging.
pr_gate.py merge PR --head FULL_COMMIT --yes "THE OWNER'S WORDS"
    Merges exactly the commit the owner said yes to, and notes on the pull request
    that they did. Their words are not published.
pr_gate.py can-clean PR --worktree PATH
    Whether a worktree used for a merged pull request can go without losing
    anything. Stops on whatever it doesn't recognise. Deletes nothing.

Exit code 0: nothing in the way. 1: something is, and it is printed.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from fnmatch import fnmatchcase
from pathlib import Path

REPO = "daun-gatal/chouse-ui"
BASE = "preview"
ROOT = Path(__file__).resolve().parents[2]

# The part of the "ask first" list in .rules/LEAD_BOT.md that paths can show.
# Broad on purpose: a needless question is cheaper than a missed one.
SERVER = "packages/server/src"
ASK_FIRST = {
    "database changes": [f"{SERVER}/rbac/db/*", f"{SERVER}/rbac/schema/*"],
    "login, permissions and data access": [
        f"{SERVER}/rbac/*", f"{SERVER}/middleware/*", f"{SERVER}/mcp/*",
        f"{SERVER}/routes/oauth.ts", f"{SERVER}/routes/chat-identities.ts",
        "SECURITY.md", ".trivyignore", ".grype.yaml",
        "src/api/client.ts", "src/api/oauth.ts", "src/api/rbac.ts", "src/stores/auth.ts",
        "src/stores/rbac.ts", "src/hooks/useAuth.ts", "src/utils/sessionCleanup.ts",
        "src/lib/permissionCategories.ts", "src/components/common/PermissionGuard.tsx",
        "src/features/auth/*", "src/features/rbac/*", "src/features/admin/*",
        "src/components/common/RestrictedRoute.tsx", "src/pages/OAuthConnect.tsx",
        "cli/internal/api/*", "cli/internal/config/*", "cli/internal/safety/*",
        "cli/internal/cli/auth.go", "cli/internal/cli/identity.go",
    ],
    "ClickHouse logins and the SQL that CHouse UI runs": [
        f"{SERVER}/services/connection*", f"{SERVER}/services/chExecutor/*",
        f"{SERVER}/services/clickhouse*", f"{SERVER}/services/remediation/*",
        f"{SERVER}/utils/sqlIdentifier*", f"{SERVER}/routes/query.ts",
        f"{SERVER}/routes/explorer.ts", f"{SERVER}/routes/upload.ts",
        f"{SERVER}/routes/remediation.ts",
        # The pages and the CLI build SQL too.
        "src/helpers/*[sS]ql*", "src/api/query.ts", "src/hooks/useQuery.ts",
        "src/features/explorer/*", "cli/internal/cli/query.go",
    ],
    "AI tools and what they may do": [
        f"{SERVER}/services/ai/*", f"{SERVER}/services/agents/*",
        f"{SERVER}/services/agentTools*", f"{SERVER}/services/aiConfig*",
        f"{SERVER}/services/chobi/*", f"{SERVER}/routes/ai*",
        f"{SERVER}/routes/agents*", f"{SERVER}/routes/chobi*",
    ],
    "dependencies, configuration and deployment": [
        "package.json", "*/package.json", "bun.lock", "*/bun.lock", "cli/go.*",
        "Dockerfile", ".dockerignore", "docker-compose*", "charts/*",
        ".env.example", ".config.example.yaml", f"{SERVER}/utils/configLoader*",
    ],
    "rules and automation": [
        ".github/*", ".rules/*", ".agents/*", ".claude/*", "AGENTS.md",
        "CLAUDE.md", "CONTRIBUTING.md", "docs/bot.md", "docs/adr/*",
        "scripts/*", "renovate.json", ".gitignore", ".devcontainer/*",
    ],
}
# Access checks, SQL and secrets turn up all over the server, so the rest of it
# asks too, except what is plainly none of that.
REST = "server code, which may check access, run SQL or hold secrets"
HARMLESS = ["*.test.ts", "*/README.md", f"{SERVER}/utils/text.ts", f"{SERVER}/utils/parseUserAgent.ts"]
FRAGMENT = re.compile(r"changelogs/(?:cli/)?unreleased/(?!README)[^/]+\.md$")

# Checks that must exist, not only be green: one that hasn't started yet is
# simply missing. Same paths as the workflows that run them (a test compares).
LAB = [".devcontainer/lab/*", ".github/workflows/lab.yml", "Dockerfile", "packages/server/*"]
CLI = ["cli/*", "changelogs/cli/*", "scripts/build-cli.sh", "scripts/install-cli.sh",
       "scripts/release-cli.ts", ".github/workflows/cli.yml",
       ".github/workflows/cli-release.yml", ".github/workflows/ci.yml",
       "docs/portfolio/src/content/reference/cli.json"]
HELM = ["charts/*", ".github/workflows/helm.yml", ".github/workflows/helm-release.yml",
        ".github/actions/helm-publish/*"]
EXPECTED = {
    **dict.fromkeys((
        "Lint & Type Check", "Server Tests", "Frontend Tests", "Build",
        "Docker Build Test", "Validate Changelog Fragment", "Security Scan",
        "Observability e2e (every source)", "Connection identity e2e (24.3 to 26.5)",
        "GitGuardian Security Checks"), ["*"]),
    "Lab smoke test": LAB,
    "Go Vet & Test": CLI, "Package Snapshot": CLI,
    "Installer Smoke (ubuntu-latest)": CLI, "Installer Smoke (macos-latest)": CLI,
    "Install on kind (default)": HELM, "Install on kind (ha-postgres)": HELM,
    "Install on kind (bundled-databases)": HELM,
    "Chart Version Bump Guard": HELM, "Lint, Unit Tests & Schema": HELM,
}
OTHER_APPS = {"GitGuardian Security Checks": "gitguardian"}
GOOD = {"success", "neutral", "skipped"}


# Ignored files a worktree may lose: an install, build, test or `bun run dev`
# makes them again. .egm/ (design notes) and the lab's state are not here.
REBUILT = ["node_modules/", "*/node_modules/", "dist/", "docs/portfolio/dist/",
           "packages/server/dist/", "cli/dist/", "*.tsbuildinfo", "*__pycache__/",
           "packages/server/data/rbac.db", "packages/server/data/rbac.db-shm",
           "packages/server/data/rbac.db-wal"]
# What builds write, besides copies of files that git has.
BUILT = ["*.js", "*.css", "*.html", "*.map", "*.ttf", "*.woff", "*.woff2", "sitemap.xml",
         "chouse-cli_*", "checksums.txt", 
         ".docs-pages.json", "search-index.json"]
# Never disposable, wherever it is, unless git has it.
PRECIOUS = [".env*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*",
            ".config.yaml", "*.sql", "*.csv", "*.parquet", ".git"]


def git(*args):
    return subprocess.run(["git", "-C", str(ROOT), *args], capture_output=True,
                          text=True, check=True).stdout


# A name with a build's hash in it. Eight digits are more likely a date.
HASHED = re.compile(r".+[-.](?!\d{8}\.)[\w-]{8}\.(?:svg|png)$")


def matches(path, patterns):
    return any(fnmatchcase(path, p) for p in patterns)


def clean_path(path):
    """A path as git writes it, relative to the repository."""
    return os.path.relpath(Path(ROOT, path), ROOT)


def expand(planned, tracked):
    """The files that planned paths, folders and patterns cover, and what can't be read."""
    files, unclear = set(), []
    for given in planned:
        p = clean_path(given)
        hits = [f for f in tracked if matches(f, [p, p + "/*"])]
        if p == "." or p.startswith("..") or set(p) & set("{}") or (set(p) & set("*?[") and not hits):
            unclear.append(f"can't tell which files this means: {given}")
        files |= {p, *hits}
    return sorted(files), unclear


def ask_first(files):
    out, named = [], set()
    for why, patterns in [*ASK_FIRST.items(), (REST, [f"{SERVER}/*"])]:
        hit = sorted(f for f in files if matches(f, patterns)
                     and not (why == REST and (f in named or matches(f, HARMLESS))))
        named |= set(hit)
        if hit:
            more = f" and {len(hit) - 5} more" if len(hit) > 5 else ""
            out.append(f"{why}: {', '.join(hit[:5])}{more}")
    return out


def branch_files(base):
    start = git("merge-base", base, "HEAD").strip()
    # No renames: a moved file must show its old path too.
    return git("diff", "--name-only", "--no-renames", start, "HEAD").splitlines()


def release_types(files):
    """What the changelog fragments of this branch announce."""
    out = []
    for name in filter(FRAGMENT.match, files):
        here = ROOT / name
        first = here.read_text().split("\n", 1)[0] if here.is_file() else ""
        if first == "type: major":
            out.append(f"a breaking change: {name}")
        elif first == "type: minor":
            out.append(f"a new feature: {name}")
    return out


def token():
    found = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    return found or subprocess.run(
        ["gh", "auth", "token"], capture_output=True, text=True, check=True
    ).stdout.strip()


def api(path, method="GET", body=None):
    request = urllib.request.Request(
        f"https://api.github.com/repos/{REPO}/{path}",
        data=json.dumps(body).encode() if body is not None else None,
        method=method,
        headers={"Authorization": f"Bearer {token()}",
                 "Accept": "application/vnd.github+json"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def pages(path, key=None):
    out, page = [], 1
    while True:
        got = api(f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")
        got = got[key] if key else got
        out += got
        if len(got) < 100:
            return out
        page += 1


def check_problems(sha, files):
    """Why the checks of a commit don't count as green."""
    newest = {}
    # A re-run (an edited description, for example) leaves the old result there.
    for run in pages(f"commits/{sha}/check-runs", "check_runs"):
        key = (run["app"]["slug"], run["name"])
        if key not in newest or run["id"] > newest[key]["id"]:
            newest[key] = run
    out = []
    for (_, name), run in sorted(newest.items()):
        if run["status"] != "completed":
            out.append(f"check {name} is still {run['status']}")
        elif run["conclusion"] not in GOOD:
            out.append(f"check {name} ended with {run['conclusion']}")
    for status in api(f"commits/{sha}/status")["statuses"]:
        if status["state"] != "success":
            out.append(f"status {status['context']} is {status['state']}")
    for name, paths in EXPECTED.items():
        if not any(matches(f, paths) for f in files):
            continue
        run = newest.get((OTHER_APPS.get(name, "github-actions"), name))
        if run is None:
            out.append(f"check {name} hasn't started")
        elif run["conclusion"] == "skipped":
            out.append(f"check {name} was skipped")
    return out


def pr_files(number):
    out = set()
    for f in pages(f"pulls/{number}/files"):
        out |= {f["filename"], f.get("previous_filename", f["filename"])}
    return sorted(out)


def ready_problems(pr, files):
    out = []
    if pr["state"] != "open":
        out.append("it is not open")
    if pr["draft"]:
        out.append("it is still a draft")
    if pr["base"]["ref"] != BASE:
        out.append(f"it targets {pr['base']['ref']}, not {BASE}")
    if (pr["head"]["repo"] or {}).get("full_name") != REPO:
        out.append("it comes from a fork: only the owner merges those")
    if pr["mergeable"] is None:
        out.append("GitHub is still working out whether it merges; try again")
    elif not pr["mergeable"]:
        out.append(f"it conflicts with {BASE}")
    # Nothing runs again on preview, so the checks must have seen today's.
    behind = api(f"compare/{BASE}...{pr['head']['sha']}?per_page=1")["behind_by"]
    if behind:
        out.append(f"{BASE} has {behind} newer commits: merge it in and let the checks run")
    reviews = {}
    for review in pages(f"pulls/{pr['number']}/reviews"):
        if review["state"] in ("APPROVED", "CHANGES_REQUESTED", "DISMISSED"):
            reviews[review["user"]["login"]] = review["state"]
    out += [f"{who} asked for changes" for who, state in reviews.items()
            if state == "CHANGES_REQUESTED"]
    return out + check_problems(pr["head"]["sha"], files)


def git_in(path, *args):
    # Odd bytes in a name become escapes, which match nothing and so stop it.
    return subprocess.run(["git", "-C", str(path), *args], capture_output=True,
                          text=True, errors="backslashreplace", check=True).stdout


def is_in(path, commit, others):
    return any(subprocess.run(
        ["git", "-C", str(path), "merge-base", "--is-ancestor", commit, other],
        capture_output=True).returncode == 0 for other in others)


def worktree_problems(path, merged):
    """What would be lost if this worktree were removed."""
    path = Path(path).resolve()
    if git_in(path, "rev-parse", "--absolute-git-dir") == git_in(
            path, "rev-parse", "--path-format=absolute", "--git-common-dir"):
        return [f"{path} is the main checkout"]
    if Path(git_in(path, "rev-parse", "--show-toplevel").strip()) != path:
        return [f"{path} is not the top of a worktree"]
    out = []
    if not is_in(path, "HEAD", [merged, f"origin/{BASE}"]):
        out.append("it has commits that were not merged")
    status = git_in(path, "status", "--porcelain", "--ignored=matching",
                    "--untracked-files=all", "-z")
    for entry in filter(None, status.split("\0")):
        state, name = entry[:2], entry[3:]
        if state != "!!":
            out.append(f"not committed: {name or entry}")
        elif not matches(name, REBUILT):
            out.append(f"ignored by git, but nothing makes it again: {name}")
    out += [f"git was told to ignore changes to {line[2:]}"
            for line in git_in(path, "ls-files", "-v").splitlines() if line[0] != "H"]
    tracked = set(git_in(path, "ls-files", "-z").split("\0"))
    for folder, folders, names in os.walk(path):
        here = Path(folder)
        found = [str((here / n).relative_to(path)) for n in sorted(folders + names)
                 if matches(n.lower(), PRECIOUS) and here / n != path / ".git"]
        out += [f"never delete without looking: {f}" for f in found if f not in tracked]
        folders[:] = [n for n in folders if n not in ("node_modules", ".git")]
    return out + [f"no build makes this: {f}" for f in strays(path, tracked)]


def strays(path, tracked):
    """Files in build folders that no build makes, such as notes someone saved there."""
    known = {Path(f).name for f in tracked}
    for folder in ("dist", "packages/server/dist", "docs/portfolio/dist", "cli/dist"):
        for here, _, names in os.walk(path / folder):
            for name in sorted(names):
                if name not in known and not matches(name, BUILT) and not HASHED.match(name):
                    yield str((Path(here) / name).relative_to(path))


def report(problems, fine):
    for p in problems:
        print(f"STOP {p}")
    if not problems:
        print(fine)
    return int(bool(problems))


def cmd_ask_first(args):
    if args.files is not None:
        files, problems = expand(args.files, git("ls-files").splitlines())
    else:
        files, problems = branch_files(args.base), []
    problems += [f"ask the owner first, {a}" for a in ask_first(files)]
    if args.files is None:
        problems += [f"ask the owner first, {a}" for a in release_types(files)]
    if args.planned:
        with open(args.planned) as f:
            planned = [clean_path(line.strip()) for line in f if line.strip()]
        planned += [p + "/*" for p in planned]
        problems += [f"not in the plan: {f}" for f in files if not matches(f, planned)]
    return report(problems, "Nothing here that files can show. "
                            "Check the rest of the list in .rules/LEAD_BOT.md yourself.")


def cmd_ready(args):
    pr, files = api(f"pulls/{args.pr}"), pr_files(args.pr)
    print(f"#{args.pr} {pr['title']}\ncommit {pr['head']['sha']}")
    for a in ask_first(files):
        print(f"NOTE say this in the question: it touches {a}")
    return report(ready_problems(pr, files), "Ready: ask the owner who merges it.")


def cmd_merge(args):
    if not re.fullmatch(r"[0-9a-f]{40}", args.head):
        return report(["--head must be the full commit the owner said yes to"], "")
    if not args.yes.strip():
        return report(["--yes must be the owner's own words"], "")
    pr = api(f"pulls/{args.pr}")
    if pr["head"]["sha"] != args.head:
        return report([f"the code changed since the yes: now {pr['head']['sha']}. "
                       "Ask the owner again"], "")
    if report(ready_problems(pr, pr_files(args.pr)), "Still ready."):
        return 1
    # Recorded first, so no merge is ever without it. The pull request is public:
    # the owner's own words stay in Orca. GitHub refuses the merge if the head moved.
    api(f"issues/{args.pr}/comments", "POST", {
        "body": f"The maintainer told CHouse Lead to merge this pull request at {args.head}."})
    done = api(f"pulls/{args.pr}/merge", "PUT",
               {"sha": args.head, "merge_method": "squash"})
    print(f"Merged as {done['sha']}")
    return 0


def cmd_can_clean(args):
    pr = api(f"pulls/{args.pr}")
    if not pr["merged_at"]:
        return report([f"#{args.pr} is not merged"], "")
    branch, head = pr["head"]["ref"], pr["head"]["sha"]
    path = Path(args.worktree).resolve()
    if not path.is_dir():
        return report([f"there is no {path}"], "")
    out = worktree_problems(path, head)
    tip = subprocess.run(
        ["git", "-C", str(path), "rev-parse", "-q", "--verify", f"refs/heads/{branch}"],
        capture_output=True, text=True).stdout.strip()
    if tip and not is_in(path, tip, [head]):
        out.append(f"local branch {branch} has other commits than the merged ones")
    elsewhere = None
    for block in git_in(path, "worktree", "list", "--porcelain").split("\n\n"):
        lines = block.splitlines()
        if f"branch refs/heads/{branch}" in lines and lines[0] != f"worktree {path}":
            elsewhere = lines[0].removeprefix("worktree ")
    fine = f"Nothing to lose in {path}"
    if (path / "packages/server/data/rbac.db").exists():
        fine += "\nNOTE its dev database goes too: the users and connections made while testing"
    if elsewhere:
        fine += f"\nKeep the branch: {branch} is checked out in {elsewhere}"
    elif tip:
        fine += f"\nOnce it is gone: git update-ref -d refs/heads/{branch} {tip}"
    return report(out, fine)


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(required=True)
    p = sub.add_parser("ask-first")
    p.add_argument("--base", default=f"origin/{BASE}")
    p.add_argument("--files", nargs="+")
    p.add_argument("--planned")
    p.set_defaults(run=cmd_ask_first)
    p = sub.add_parser("ready")
    p.add_argument("pr", type=int)
    p.set_defaults(run=cmd_ready)
    p = sub.add_parser("merge")
    p.add_argument("pr", type=int)
    p.add_argument("--head", required=True)
    p.add_argument("--yes", required=True)
    p.set_defaults(run=cmd_merge)
    p = sub.add_parser("can-clean")
    p.add_argument("pr", type=int)
    p.add_argument("--worktree", required=True)
    p.set_defaults(run=cmd_can_clean)
    args = parser.parse_args(argv)
    try:
        return args.run(args)
    except urllib.error.HTTPError as e:
        # Unknown is never green.
        return report([f"GitHub answered {e.code} for {e.url}"], "")
    except subprocess.CalledProcessError as e:
        return report([f"{' '.join(map(str, e.cmd))} failed: {(e.stderr or '').strip()}"], "")
    except (urllib.error.URLError, TimeoutError) as e:
        return report([f"GitHub can't be reached: {e}"], "")


if __name__ == "__main__":
    sys.exit(main())
