# scripts/bot

## Overview

The gates and limits around CHouse Lead, the maintainer's issue bot ([docs/bot.md](../../docs/bot.md), [ADR 0035](../../docs/adr/0035-orca-lead-bot.md)). Python standard library, git and bash only. Nothing here runs in the app, and contributors don't need any of it.

## Interface

- `pr_gate.py` - exit code 0 means nothing in the way, 1 means something is, and it is printed.
  - `ask-first [--base origin/preview] [--planned FILE]`, `ask-first --files PATH...` - what in a branch or a plan needs the maintainer's yes, and which changed files the plan doesn't name.
  - `ready PR` - whether a pull request can be offered for merging.
  - `merge PR --head FULL_COMMIT --yes "WORDS"` - squash-merges exactly that commit into `preview`.
  - `can-clean PR --worktree PATH` - whether a merged pull request's worktree can go without losing anything.
- `agent_guard.py repo|lead` - Claude Code `PreToolUse` hook. Reads the tool call on stdin and prints a `deny` or `ask` decision, or nothing. `repo` runs from [.claude/settings.json](../../.claude/settings.json), `lead` from the bot's home folder.
- `pre-push` - git hook that refuses pushes to `main` and `preview`, and force-pushes.
- `[install-hook.sh]` - copies `pre-push` into the hooks folder all worktrees of a clone share.

## Invariants

- Unknown is never green: a GitHub error, a check that is missing, skipped or still running, or a file the cleanup check doesn't recognise all exit 1.
- The checks that must exist, and the paths that need them, match `.github/workflows/`; a test compares them.
- `merge` never merges a fork's pull request, another commit than the one named, or into another branch than `preview`. It never publishes the maintainer's words.
- `can-clean` and `ask-first` change nothing.
- A guard that fails blocks the command (exit 2).
- `repo` mode does nothing where `origin` isn't this repository, so forks are unaffected.
- `install-hook.sh` never replaces a `pre-push` hook it didn't install.

## Side Effects

- `pr_gate.py` calls the GitHub REST API with `GH_TOKEN`, `GITHUB_TOKEN` or the token of `gh auth token`. `merge` writes a comment on the pull request and merges it.
- `install-hook.sh` writes `hooks/pre-push` in the clone's git folder.

## Verification

- Run: `python3 scripts/bot/test_pr_gate.py && python3 scripts/bot/test_agent_guard.py` (no network; also in CI and `scripts/verify-all.sh`).
