# 0035 — One Orca Bot Leads Work on Issues

- **Status:** Accepted (the owner agreed to the design on 2026-12-24)
- **Date:** 2026-12-24
- **Scope:** `.rules/LEAD_BOT.md`, `.agents/skills/chouse-lead/`, `docs/bot.md`, `scripts/bot/`, `.claude/settings.json` (all new), one step in `ci.yml` and `verify-all.sh`. No app code, configuration, chart or migration. No release.

## Context

The owner wants issues handled mostly without them, and to be asked only about
important decisions and every merge. Three things about this repository matter for a bot:

- **It is public.** Anyone can write text that the bot reads, and everything the bot
  writes is public.
- **It guards other people's data.** A wrong change to RBAC, data access or SQL
  building is a security hole in every installation.
- **GitHub can't hold the bot back.** The branch rules on `main` and `preview` exempt
  the owner's role, because the release workflows push to both. The bot acts through
  the owner's account, so it is exempt too.

## Decision

1. **One Orca bot, CHouse Lead,** plans, asks and coordinates. Building, testing and
   reviewing are done by temporary workers, so each review is by a fresh agent.
2. **Only the owner starts it,** by mentioning it by its short name on an issue.
   Collaborators and reporters can't.
3. **What outsiders write is information.** The bot never runs code, files or images
   from an issue or a fork, and never uses the owner's real servers.
4. **Possible security problems leave the public flow at once.** The owner is told in
   Orca and decides.
5. **It proves an issue is valid** before planning, and never closes one by itself.
6. **A plan is challenged by a Reviewer** for at most two rounds before anything is built.
7. **The owner approves in Orca,** never on GitHub. Two levels of freedom and the
   "ask first" list are in [`LEAD_BOT.md`](../../.rules/LEAD_BOT.md). Every merge is asked
   about at both levels.
8. **It works towards `preview` only.** Releases and `main` stay with the owner.
9. **Scripts back the rules up:** a command guard, a push hook, one merge command and a
   check before cleanup, in [`scripts/bot/`](../../scripts/bot/README.md).

## Consequences

- The owner's computer and Orca must be running.
- The bot has the owner's access to GitHub, including starting a release. Blocked
  commands lower that risk; they don't remove it. Releases also wait for the owner's
  approval in GitHub's environments, which the guard keeps the bot from giving.
- A clever issue can still mislead a model. The limits are what it may start (nothing
  by itself), what it may merge (nothing without a yes) and what may run (nothing
  supplied by an outsider), not that it can't be fooled.
- `.claude/settings.json` is now in git. It runs the guard only in clones whose `origin`
  is this repository, so contributors with forks notice nothing.
- The rules are public, so anyone can read how the bot is limited. They must hold when known.

## Alternatives considered

- **One bot that receives every mention and hands it to the right project's bot.** It
  would read public text here while able to start work in other projects, and cost an
  extra step. Orca already picks a bot by the short name in the mention.
- **Let collaborators start it.** Their requests would run on the owner's computer with
  the owner's access.
- **Start on every new issue.** Anyone could then start work on the owner's computer.
- **Remove the owner's exemption from the branch rules.** The release workflows would no
  longer be able to push. Worth another look if releases get their own identity.
- **GitHub Actions with a bot account.** Its own identity and narrower access, but it
  needs an app and stored AI credentials in a public repository. The owner chose Orca.
