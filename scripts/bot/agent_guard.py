#!/usr/bin/env python3
"""Claude Code hook (PreToolUse): stops commands that agents must not run.

agent_guard.py repo   Claude sessions in the owner's clones, Lead's workers
                      included: refuses what is never allowed, and asks the
                      person for what only they may order.
agent_guard.py lead   the CHouse Lead bot's own chats: refuses both kinds.

It splits commands into words as a shell does, so quoted text is never taken
for a command. It stops accidents, not an agent that hides what it runs.
Setup: .claude/settings.json here, which does nothing in forks, and docs/bot.md
for the bot.
"""
import json
import re
import sys
from fnmatch import fnmatchcase
from os.path import basename

LIMITS = re.compile(r"(?:^|/)(?:\.claude/(?:settings[^/]*\.json|agent_guard\.py)"
                    r"|scripts/(?:bot/)?(?:agent_guard|pr_gate)\.py)$")
PUSH_HOOK = re.compile(r"(?:^|/)hooks/pre-push$")
GITHUB_TOOL = re.compile(
    r"mcp__.*github.*__(?:merge_pull_request|push_files|create_or_update_file|delete_file"
    r"|create_repository|fork_repository|actions_run_trigger|pull_request_review_write)$", re.I)


TO_MAIN_TOOL = re.compile(r"mcp__.*github.*__(?:create|update)_pull_request$", re.I)
REAL_SERVER = re.compile(r"mcp__.*(?:chouse|clickhouse)", re.I)
PROTECTED = {"main", "preview"}
PLAIN = re.compile(r"[^\s\d\\'\"$<>`#;&|()]+|\d+(?![\d<>])")
HEREDOC = re.compile(r"<<-?[ \t]*(?:'([^'\n]*)'|\"([^\"\n]*)\"|(\\?)([^\s;&|<>()'\"]+))")
REDIRECT = re.compile(r"&>>?|<<<|[<>]+[&|]?")
KEYWORDS = {"!", "{", "if", "then", "elif", "else", "while", "until", "do"}


def command_words(words):
    """Without what may stand before a command: keywords, assignments, a function's name."""
    while words and (words[0] in KEYWORDS or re.match(r"\w+\+?=", words[0])):
        words = words[1:]
    return command_words(words[2:]) if words[:1] == ["function"] else words


class Shell:
    """Simple commands of a script, as (words, files written, here-documents)."""

    def __init__(self, text):
        self.text, self.commands = text, []
        self.read(0)

    def read(self, i, closing=""):
        """Reads up to an unmatched `closing`, returns the position after it."""
        text, end = self.text, len(self.text)
        words, writes, docs, waiting = [], [], [], []
        word, skip, cases = None, "", 0

        def end_word():
            nonlocal word, skip
            if word is not None:
                if not skip:
                    words.append(word)
                elif skip == "<<<":
                    docs.append(word)
                elif ">" in skip:
                    writes.append(word)
                skip = ""
            word = None

        def end_command():
            nonlocal words, writes, docs, cases
            end_word()
            first = command_words(words)[:1]
            cases += (first == ["case"]) - (first == ["esac"])
            if words or writes:
                self.commands.append((words, writes, docs))
            words, writes, docs = [], [], []

        while i < end:
            c = text[i]
            if plain := PLAIN.match(text, i):
                word, i = (word or "") + plain[0], plain.end()
            elif c == closing:
                end_command()
                i += 1
                if closing == "`" or cases <= 0:
                    return i
                # Otherwise it ended the pattern of a `case` branch.
            elif text.startswith("\\\n", i):
                i += 2
            elif c == "\\":
                word, i = (word or "") + text[i + 1:i + 2], i + 2
            elif c == "'":
                stop = text.find("'", i + 1)
                stop = end if stop < 0 else stop
                word, i = (word or "") + text[i + 1:stop], stop + 1
            elif text.startswith("$'", i):
                body = re.compile(r"(?:[^'\\]|\\.)*", re.S).match(text, i + 2)
                word, i = (word or "") + body[0], body.end() + 1
            elif c == '"':
                got, i = self.quoted(i + 1, '"')
                word = (word or "") + got
            elif text.startswith("$[", i):
                stop = text.find("]", i)
                word, i = (word or "") + "$[]", end if stop < 0 else stop + 1
            elif text.startswith(("$(", "<(", ">("), i):
                i = self.inside(i + 1)
                word = (word or "") + "$()"
            elif c == "`":
                i = self.read(i + 1, "`")
                word = (word or "") + "$()"
            elif c == "#" and word is None:
                stop = text.find("\n", i)
                i = end if stop < 0 else stop
            elif c == "\n":
                end_command()
                i += 1
                for name, literal, target in waiting:
                    i = self.document(i, name, literal, target)
                waiting = []
            elif not text.startswith("<<<", i) and (doc := HEREDOC.match(text, i)):
                end_word()
                name = next(g for g in (doc[1], doc[2], doc[4]) if g is not None)
                waiting.append((name, doc[4] is None or bool(doc[3]), docs))
                i = doc.end()
            elif op := REDIRECT.match(text, i):
                if word is not None and word.isdigit():
                    word = None
                end_word()
                skip, i = op[0], op.end()
            elif c == "(":
                # A subshell, an array, or the () of a function.
                end_command()
                i = self.inside(i)
            elif c in ";&|)":
                end_command()
                i += 1
            elif c.isspace():
                end_word()
                i += 1
            else:
                word, i = (word or "") + c, i + 1
        end_command()
        return i

    def inside(self, i):
        """What stands in the parentheses that open at i: commands, or a sum."""
        if self.text.startswith("((", i):
            depth = 0
            for at in re.compile(r"[()\n]").finditer(self.text, i):
                if at[0] == "\n":
                    break
                depth += 1 if at[0] == "(" else -1
                if depth == 1 and at[0] == ")" and self.text[at.end():at.end() + 1] == ")":
                    inner = Shell("")
                    inner.text = self.text[i + 2:at.start()]
                    inner.quoted(0, "\0")
                    self.commands += inner.commands
                    return at.end() + 1
                if depth == 1 and at[0] == ")":
                    break
        return self.read(i + 1, ")")

    def quoted(self, i, closing):
        """Text in which only $(...) and `...` still run."""
        got, end = [], len(self.text)
        while i < end and self.text[i] != closing:
            if self.text[i] == "\\":
                got.append(self.text[i + 1:i + 2].strip("\n"))
                i += 2
            elif self.text.startswith("$(", i):
                i = self.inside(i + 1)
                got.append("$()")
            elif self.text[i] == "`":
                i = self.read(i + 1, "`")
                got.append("$()")
            else:
                got.append(self.text[i])
                i += 1
        return "".join(got), i + 1

    def document(self, i, name, literal, docs):
        stop = re.compile(rf"^\t*{re.escape(name)}$", re.M).search(self.text, i)
        last = stop.start() if stop else len(self.text)
        body = self.text[i:last]
        docs.append(body)
        if not literal:
            inner = Shell("")
            inner.text = body
            inner.quoted(0, "\0")
            self.commands += inner.commands
        return stop.end() if stop else last


def short_for(word, name, least):
    """git accepts shortened long options: --no-verif is --no-verify."""
    word = word.split("=")[0]
    return len(word) >= least and name.startswith(word)


def positionals(words, valued=()):
    """Words that are no options, nor the value of an option that takes one."""
    out, skip = [], False
    for w in words:
        if skip:
            skip = False
        elif w.startswith("-") and w != "-":
            skip = w in valued
        else:
            out.append(w)
    return out


def without_values(words, valued):
    """Drops what follows options that take a text, so it isn't read as options."""
    out, skip = [], False
    for w in words:
        if not skip:
            out.append(w)
        skip = not skip and w in valued
    return out


def option(words, short, long):
    """Values given to an option, attached or not: -X PUT, -XPUT, -sX PUT, --long=PUT."""
    out = []
    for w, following in zip(words, [*words[1:], ""]):
        if w == long:
            out.append(following)
        elif w.startswith(long + "="):
            out.append(w[len(long) + 1:])
        elif not w.startswith("--") and (m := re.match(rf"-[a-zA-Z]*?{short}(.*)", w, re.S)):
            out.append(m[1] or following)
    return out


def git(words):
    hooks = "never", "changing where git finds its hooks"
    while words and words[0].startswith("-"):
        if words[0] in ("-C", "-c", "--git-dir", "--work-tree", "--namespace"):
            if words[0] == "-c" and words[1:2] and words[1].lower().startswith("core.hookspath="):
                return hooks
            words = words[1:]
        words = words[1:]
    if words[:1] == ["config"]:
        named = [w.lower() for w in positionals(words[1:], ("-f", "--file"))]
        return hooks if "core.hookspath" in named[:-1] else None
    if words[:1] == ["remote"]:
        if words[1:2] and words[1] in ("set-url", "rename", "remove", "rm") and "origin" in words:
            return "owner", "changing where origin points, which switches this guard off"
        return None
    if words[:1] and words[0] in ("checkout", "restore", "rm", "mv"):
        return ("limits", "changing its own limits") if any(map(LIMITS.search, words)) else None
    if words[:2] == ["subtree", "push"]:
        to = [w.split(":")[-1].removeprefix("refs/heads/")
              for w in positionals(words[2:], ("-P", "--prefix"))[-1:]]
        return ("never", "pushes to main or preview") if PROTECTED & set(to) else None
    if words[:1] != ["push"]:
        return None
    args = words[1:]
    if {"--dry-run", "-n"} & set(args):
        return None
    if any(re.match(r"--forc?e?(?:-w.*)?$|--force=|-[a-zA-Z]*f", w) for w in args):
        return "never", "force-pushes"
    if any(short_for(w, "--no-verify", 6) for w in args):
        return "never", "pushes that skip the push hook"
    if any(short_for(w, name, 4) for w in args for name in ("--all", "--branches", "--mirror")):
        return "never", "pushes to main or preview"
    refs = positionals(args, ("-o", "--push-option", "--repo", "--receive-pack", "--exec"))
    refs = refs if option(args, "\0", "--repo") else refs[1:]  # the first names the remote
    if any(r.startswith("+") for r in refs):
        return "never", "force-pushes"
    to = [r.split(":")[-1].removeprefix("refs/").removeprefix("heads/") for r in refs]
    if any(r in ("", "@") and ":" in given or fnmatchcase(name, r)
           for given, r in zip(refs, to) for name in PROTECTED):
        return "never", "pushes to main or preview"
    if any(short_for(w, "--tags", 4) or short_for(w, "--follow-tags", 4) for w in args) or (
            "tag" in refs) or any(
            re.match(r"tags/|(?:cli-|chart-)?v(?:\d+(?:\.|$|-(?:alpha|beta|rc|pre))|\$)|\$\{?\w*(?:tag|version)", r, re.I)
            for r in to):
        return "owner", "pushing a release tag"
    return None


GH = {
    "pr": ({"merge"}, "merging a pull request"),
    "workflow": ({"run", "enable", "disable"}, "starting or switching a workflow"),
    "run": ({"rerun"}, "starting a workflow again"),
    "secret": ({"set", "delete", "remove"}, "changing secrets"),
    "variable": ({"set", "delete", "remove"}, "changing variables"),
    "release": ({"create", "delete", "edit", "upload", "delete-asset"}, "changing a release"),
    "repo": ({"edit", "delete", "rename", "archive", "unarchive", "create", "sync",
              "deploy-key"}, "changing the repository's settings"),
}
API_VALUES = ("-X", "--method", "-f", "--raw-field", "-F", "--field", "-H", "--header", "-q",
              "--jq", "-t", "--template", "-p", "--preview", "--cache", "--input", "--hostname")


PR_TEXTS = ("-b", "--body", "-F", "--body-file", "-t", "--title", "-H", "--head", "-R", "--repo",
            "-l", "--label", "-m", "--milestone", "-r", "--reviewer", "-T", "--template")
# GraphQL changes that only touch the conversation on a pull request.
TALK = {"resolveReviewThread", "unresolveReviewThread", "addPullRequestReviewThreadReply",
        "addComment", "minimizeComment"}


def gh(words):
    if {"--help", "-h"} & set(words):
        return None
    names = positionals(words, ("-R", "--repo", *API_VALUES))
    bare = without_values(words, PR_TEXTS)
    if names[:2] == ["pr", "review"] and any(re.match(r"--approve|-[a-z]*a", w) for w in bare):
        return "owner", "approving a pull request"
    if names[:1] == ["pr"] and names[1:2] and names[1] in ("create", "new", "edit"):
        # Without a base, gh takes the default branch, and that is main.
        base = option(bare, "B", "--base") or (["main"] if names[1] != "edit" else [])
        if "main" in base:
            return "owner", "a pull request to main (use --base preview)"
    if names[:1] != ["api"]:
        verbs, what = GH.get(names[0] if names else "", ((), ""))
        return ("owner", what) if names[1:2] and names[1] in verbs else None
    fields = option(words, "f", "--raw-field") + option(words, "F", "--field")
    body = fields + option(words, "\0", "--input")
    method = (option(words, "X", "--method") or ["POST" if body else "GET"])[-1].upper()
    where = names[1].lstrip("/") if names[1:] else ""
    if where == "graphql":
        # A query in a file can't be judged from here.
        changes = [c for b in body for c in re.findall(r"(\w+)\s*\(\s*input\b", b)]
        ok = body == fields and not any("=@" in b for b in body) and (
            not any("mutation" in b for b in body) or bool(changes) and set(changes) <= TALK)
    else:
        ok = method in ("GET", "HEAD") or (
            re.match(r"repos/[^/]+/[^/]+/(?:issues|pulls)\b", where)
            and not re.search(r"/merge/*(?:\?|$)", where)
            and not (re.search(r"/pulls\b", where) and "base=main" in fields)
            # An approval in a file can't be judged from here.
            and not (re.search(r"/reviews\b", where) and (
                body != fields or any("APPROVE" in b.upper() or "=@" in b for b in body))))
    return None if ok else ("owner", "that GitHub change")


def curl(words):
    methods = option(words, "X", "--request")
    sends = any(re.match(r"--(?:data|json|form|upload-file)|-[a-zA-Z]*[dFT]", w) for w in words)
    writes = methods[-1].upper() not in ("GET", "HEAD") if methods else sends
    live = any(re.search(r"api\.github\.com", w) for w in words)
    return ("owner", "that change") if writes and live else None


DOCKER_VALUES = ("-f", "--file", "-t", "--tag", "-p", "--project-name", "-H", "--host", "-c",
                 "--context", "--config", "--platform", "--build-arg", "--profile", "--env-file",
                 "--project-directory", "--ansi", "--progress", "--parallel", "-l", "--log-level",
                 "--builder", "-o", "--output", "--tlscacert", "--tlscert", "--tlskey",
                 "--cache-to", "--cache-from")


def docker(words):
    names = positionals(words, DOCKER_VALUES)
    group, verb = (*names, "", "")[:2]
    out = option(words, "o", "--output") if "build" in names[:2] or "bake" in names[:2] else []
    if group == "push" or verb == "push" and group in (
            "compose", "image", "manifest", "plugin", "model") or (
            any(re.match(r"--push(?:=true)?$", w) for w in words)) or (
            any(re.search(r"push=true|type=registry", o) for o in out)):
        return "owner", "publishing an image"
    if names[:3] == ["buildx", "imagetools", "create"] and "--dry-run" not in words:
        return "owner", "publishing an image"
    if verb == "prune":
        return "owner", "removing Docker data this work didn't make"
    return None


def docker_compose(words):
    return docker(["compose", *words])


def helm(words):
    names = positionals(words, ("--kubeconfig", "--kube-context", "-n", "--namespace",
                                "--registry-config", "--repository-cache", "--repository-config",
                                "--kube-apiserver", "--kube-token", "--burst-limit", "--qps"))
    return ("owner", "publishing a chart") if names[:1] == ["push"] else None


def release(words):
    return None if "--dry-run" in words else ("owner", "a release")


def script(words):
    """bun, npm and the like: finds what they run."""
    while words:
        w, words = words[0], words[1:]
        if w in ("--cwd", "--prefix", "-C", "--filter", "-F", "-w", "--workspace", "workspace",
                 "-p", "--package", "--env-file", "--registry", "--access", "--tag", "--otp",
                 "--userconfig", "--loglevel"):
            # pnpm's -w takes no value.
            words = words if w == "-w" and words[:1] == ["publish"] else words[1:]
        elif w.startswith("-") or w in ("run", "run-script", "x", "exec", "dlx", "npm", "bun",
                                        "pnpm", "yarn"):
            continue
        elif w in ("publish", "pub") or basename(w) in ("release", "release.ts", "release-cli.ts"):
            return release(words)
        else:
            return None
    return None


def python(words):
    names = positionals(words, ("-X", "-W"))
    return pr_gate(names[1:]) if names and basename(names[0]) == "pr_gate.py" else None


def pr_gate(words):
    return ("gate", "merging a pull request") if words[:1] == ["merge"] else None


PROGRAMS = {
    "git": git, "gh": gh, "curl": curl, "docker": docker, "helm": helm,
    "docker-compose": docker_compose,
    "pr_gate.py": pr_gate, "python": python, "python3": python,
    "release.ts": release, "release-cli.ts": release,
    **dict.fromkeys(("bun", "bunx", "npm", "npx", "pnpm", "yarn", "node", "tsx"), script),
}
SHELLS = {"bash", "sh", "zsh"}
# Run the command that follows their own options.
RUNNERS = {"sudo", "env", "command", "builtin", "exec", "nohup", "nice", "timeout",
           "xargs", "setsid", "stdbuf", "time", "coproc", "find", "ionice", "doas",
           "rtk", "uv", "flock", "watch", "su", "script", "parallel"}
# These may take the whole command as one text.
TEXT_RUNNERS = {"env", "flock", "watch", "su", "script", "parallel"}


def program(word):
    name = basename(word)
    return "python" if re.match(r"python[\d.]+$", name) else name


def touched(name, args):
    """Files that a command changes, of those whose arguments name them."""
    if name in ("cp", "install", "ln"):
        to = option(args, "t", "--target-directory") or positionals(args)[-1:]
        return [t.rstrip("/") + end for t in to for end in ("", *("/" + basename(a) for a in args))]
    if name == "sed":
        return args if any(re.match(r"-[a-zA-Z]*i|--in-place", w) for w in args) else []
    return args if name in ("mv", "rm", "tee", "truncate", "chmod", "unlink", "shred") else []


def findings(command):
    for words, writes, docs in Shell(command).commands:
        words = command_words(words)
        if words and basename(words[0]) in RUNNERS:
            known = {*PROGRAMS, *SHELLS, "eval"}
            inner = next((words[i:] for i, w in enumerate(words) if i and program(w) in known), None)
            if inner is None and basename(words[0]) in TEXT_RUNNERS:
                for text in words[1:]:
                    if " " in text:
                        yield from findings(text)
            words = inner or words
        name, args = (program(words[0]), words[1:]) if words else ("", [])
        if name in ("eval", "trap"):
            yield from findings(" ".join(args if name == "eval" else args[:1]))
        elif name in SHELLS:
            for text in option(args, "c", "--command")[:1] or docs:
                yield from findings(text)
        elif name in PROGRAMS and (found := PROGRAMS[name](args)):
            yield found
        changed = [*writes, *touched(name, args)]
        if any(map(PUSH_HOOK.search, changed)):
            yield "owner", "changing the push hook"
        if any(map(LIMITS.search, changed)):
            yield "limits", "changing its own limits"


def judge(command, mode):
    """(decision, reason) for a shell command, or None when it is fine."""
    worst = None
    for kind, what in findings(command):
        if kind == "never":
            return "deny", f"Refused: {what}. See .rules/LEAD_BOT.md, \"Never\"."
        if mode == "lead" and kind != "gate":  # the gate is Lead's one way to merge
            return "deny", (f"Refused for CHouse Lead: {what}. Only the owner does this"
                            " (.rules/LEAD_BOT.md).")
        if mode == "repo" and kind != "limits":
            worst = "ask", f"Only the owner orders this: {what}."
    return worst


def main():
    mode = sys.argv[1]
    if mode not in ("repo", "lead"):
        raise ValueError(f"unknown mode {mode}")
    call = json.load(sys.stdin)
    tool, given = call["tool_name"], call["tool_input"]
    found = None
    if tool in ("Bash", "Monitor"):
        found = judge(given.get("command") or "", mode)
    elif TO_MAIN_TOOL.match(tool) and given.get("base") == "main":
        found = "deny" if mode == "lead" else "ask", "Only the owner opens a pull request to main."
    elif tool.startswith("mcp__") and "github" not in tool.lower() and (
            mode == "lead" or REAL_SERVER.search(tool)):
        found = ("deny" if mode == "lead" else "ask",
                 "Agents working on issues never use a real server (.rules/LEAD_BOT.md).")
    elif GITHUB_TOOL.match(tool):
        found = ("deny" if mode == "lead" else "ask",
                 "This GitHub tool changes the repository without the checks in docs/bot.md.")
    elif mode == "lead" and LIMITS.search(given.get("file_path") or ""):
        found = "deny", "CHouse Lead doesn't change its own limits."
    if found:
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": found[0], "permissionDecisionReason": found[1]}}))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # A broken guard must not wave things through.
        print(f"agent_guard.py failed: {e!r}", file=sys.stderr)
        sys.exit(2)
