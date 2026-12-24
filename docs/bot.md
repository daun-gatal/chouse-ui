# CHouse Lead: the maintainer's issue bot

CHouse Lead is an AI bot that runs on the maintainer's own computer, in [Orca](https://orca.dev). It takes an issue from "is this real?" to a pull request that is ready to merge. Its replies on an issue come from `orca-bots`. Its commits, pull requests and the note it leaves when it merges come from the maintainer's account.

**Status: practice.** Until the maintainer ends it, the bot checks issues and writes plans, but builds nothing.

## If you reported an issue

You don't need to do anything, and you don't need to mention the bot. **Only the maintainer can start it.** If someone else mentions it, Orca may answer with a public note saying to ask the maintainer.

- An issue without a reply from the bot is not ignored. The maintainer decides which ones it takes.
- What helps: clear steps, your CHouse UI version and your ClickHouse version. **Leave out passwords, host names and real data.** This repository is public.
- The bot may ask you one specific question. Answer it on the issue.
- It reproduces problems its own way, and never runs scripts or files attached to an issue.
- **Found a security problem?** Don't open an issue. Report it privately, as [SECURITY.md](../SECURITY.md) says.

Pull requests from contributors are reviewed and merged by the maintainer, not by the bot.

## What happens with an issue

1. **Understand.** The bot replies that it has started, then reads the issue, the code and past decisions.
2. **Prove.** It reproduces a bug on the latest `preview`. For a feature, it checks who needs it and whether it already exists.
3. **Verdict,** with proof, on the issue:

   | Verdict | What the bot does |
   |---|---|
   | Valid | Goes on |
   | Partly valid | Says what is true, corrects the scope, goes on |
   | Unclear | Asks one specific question and waits |
   | Can't reproduce | Shows what it tried, asks for the version or steps |
   | Already fixed, or a duplicate | Links the proof and suggests closing |
   | Not valid | Explains why and suggests closing |

   Only the maintainer decides to close an issue.
4. **Plan.** Small fixes outside sensitive code skip this. For the rest the bot writes a plan, and a separate AI reviewer tries to break it. Big changes get an [ADR](adr/README.md).
5. **Build and check.** One worker writes the code and tests, another uses the result in a browser and against a real ClickHouse, and a new reviewer reads the code.
6. **Merge.** The maintainer decides about every pull request. It goes to `preview`, and reaches users with the next release.

## For the maintainer

**Start it:** add this comment to the issue:

```text
@orca-bots chouse-lead please handle this
```

**Always include `chouse-lead`.** `@orca-bots` is the one GitHub app that all Orca bots share. Without the name, Orca asks which bot you mean, or wakes your default one. In the first test the bot answered in 13 seconds. You can limit the job in the same comment, for example "only investigate". Write the mention yourself, in a comment: one inside the issue's own text, or posted by another app, may not reach it.

A mention means **"please look at this"**. It never approves a plan or a merge.

**Agents:** never post a mention for the maintainer. Orca only reacts to one a person posts, so give them the full comment to paste.

**You are asked in Orca,** not on GitHub, about every plan for now, everything on the "ask first" list, and every merge. No answer always means wait. The list and the levels are in [`.rules/LEAD_BOT.md`](../.rules/LEAD_BOT.md).

**Stop it:** comment `@orca-bots chouse-lead stop`, or tell it in Orca. To stop everything, tell it in Orca to stop its workers, then turn the bot off there.

### Setup

1. Create the bot in Orca, with Claude as its agent, and connect GitHub for this repository only.
2. Keep **Who can ask** to yourself, and add no automations that start on GitHub events: those start for anyone who can write here.
3. Set its permission to **Approve for me**, where an automatic check reviews its commands, or to **Ask for approval**, where you do. Never leave it on **Full access**, the default: this bot reads what outsiders write.
4. Copy `scripts/bot/agent_guard.py` to `.claude/` in the bot's home folder, with a `settings.json` there that runs `agent_guard.py lead || exit 2` before every Bash, Monitor, Edit, Write and MCP call. Copy it again after the script changes here.
5. Run `scripts/bot/install-hook.sh` in your clone.

### What protects the code

`main` and `preview` have branch rules, but the maintainer's account may skip them, because releases push to both. The bot uses that same account, so GitHub doesn't stop it. These do. They stop accidents, not an agent that works around them on purpose.

| Protection | What it does |
|---|---|
| [`agent_guard.py`](../scripts/bot/agent_guard.py) | Reads the commands and GitHub tool calls a Claude agent is about to make. For **Lead** it refuses merges outside the gate, releases, publishing, approvals, secrets and settings. In **clones of this repository itself**, so for Lead's workers too, it asks a person before those, before pull requests to `main` and changes to `origin` or the push hook, and refuses pushes to `main` or `preview` and force-pushes. In a fork it does nothing |
| [`pre-push`](../scripts/bot/pre-push) | Git refuses pushes to `main` and `preview`, and force-pushes, from that clone |
| `pr_gate.py ask-first` | Finds what needs the maintainer's yes, and changes outside the plan |
| `pr_gate.py merge` | The bot's only way to merge: into `preview`, never from a fork, the exact commit the maintainer saw, every check green. It can't check that the yes is real |
| `pr_gate.py can-clean` | Before a worktree is removed, looks for unmerged commits, unsaved files, keys and exports, and stops on anything it doesn't recognise |

It also keeps **Lead** away from every MCP server except GitHub's, and asks before any agent in a clone uses a CHouse UI or ClickHouse one. Commands inside a variable or a script file aren't seen, and a branch older than the guard runs without it. Agents other than Claude don't read the guard, so the workers must be Claude.

Why it is built this way: [ADR 0035](adr/0035-orca-lead-bot.md).
