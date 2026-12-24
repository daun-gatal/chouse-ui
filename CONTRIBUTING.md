# Contributing to CHouse UI

Thank you for your interest in contributing to CHouse UI! This document provides guidelines and instructions for contributing.

## Getting Started

1. Fork the repository
2. Clone your fork: `git clone https://github.com/your-username/chouse-ui.git`
3. Create a branch **from `preview`** (the integration branch; `main` only receives
   releases) with an appropriate prefix:
   - `feat/` - New features
   - `fix/` or `bugfix/` - Bug fixes
   - `docs/` - Documentation changes
   - `refactor/` - Code refactoring
   - `chore/` - Maintenance tasks
   - `test/` - Test additions or changes
   - `perf/` - Performance improvements
   
   Example: `git checkout -b fix/login-error origin/preview`
4. Install dependencies: `bun install && (cd packages/server && bun install)`

## Development Setup

See the [README.md](README.md) for detailed setup instructions. In brief:

```bash
# Install dependencies
bun install

# Start development servers
bun run dev
```

## Making Changes

1. Read [ARCHITECTURE.md](ARCHITECTURE.md) and the `README.md` contract of the
   directory you are changing. Update that contract if you change its exports,
   rules or side effects.
2. Follow the coding standards in [AGENTS.md](AGENTS.md) and
   [`.rules/CODE_CHANGES.md`](.rules/CODE_CHANGES.md), and add tests for new logic.
3. For a user-visible change, add a changelog fragment in `changelogs/unreleased/`
   (see [its README](changelogs/unreleased/README.md)). Never edit `CHANGELOG.md`
   or version numbers.
4. Run the checks:

   ```bash
   bun run lint
   bun run typecheck && (cd packages/server && bun run typecheck)
   bunx vitest run
   ./scripts/test-isolated-server.sh
   bun run check:contracts
   ```

   `./scripts/verify-all.sh` runs the whole gate, including migrations (Docker).

## Submitting Changes

1. Commit your changes with clear, descriptive messages
2. Push to your fork: `git push origin your-branch-name`
3. Open a Pull Request **against `preview`**
4. Fill out the PR template with details about your changes. The full pre-PR
   checklist is [`.rules/PRE_PR.md`](.rules/PRE_PR.md)

## Types of Contributions

We welcome various types of contributions:

- **Bug Fixes** - Fix issues and bugs
- **New Features** - Add new functionality
- **Documentation** - Improve or add documentation
- **Code Refactoring** - Improve code structure without changing behavior
- **Performance** - Optimize code for better performance
- **Tests** - Add or improve test coverage
- **UI/UX Improvements** - Enhance user interface and experience

## Code Style

- Follow TypeScript best practices
- Use meaningful variable and function names
- Add comments for complex logic
- Ensure proper error handling
- Follow existing code patterns in the project

## Using AI Tools

If you're using AI coding assistants (like Cursor, Claude Code, GitHub Copilot, etc.) to help with your contributions, **you must follow the project's coding rules**:

- **Agent instructions**: [`AGENTS.md`](AGENTS.md) at the project root, the one file every agent reads (`CLAUDE.md` imports it)
- **Detailed coding rules**: [`.rules/CODE_CHANGES.md`](.rules/CODE_CHANGES.md)
- **Review checklist**: [`.rules/CODE_REVIEWER.md`](.rules/CODE_REVIEWER.md)
- **Before opening a PR**: [`.rules/PRE_PR.md`](.rules/PRE_PR.md)
- **Design work with the EGM skills**: [`.rules/EGM.md`](.rules/EGM.md)
- **Codebase map**: [`ARCHITECTURE.md`](ARCHITECTURE.md) and the `README.md` contract in each code directory

These rules ensure production-grade code quality and consistency.

### Optional: EGM skills

The repository is set up for the [Elephant-and-Goldfish Model (EGM)](https://github.com/google/elephant-goldfish-model)
skills: designs that become ADRs, fresh-context reviews of those designs, and
drift reports that compare docs with the code. They are optional. The directory
contracts, `bun run check:contracts` and the pre-PR gate apply whether or not you
install them. To use them:

- **Claude Code:** `claude plugin marketplace add google/elephant-goldfish-model && claude plugin install egm@egm`, then run `/egm:egm-brainstorm`, `/egm:egm-draft`, `/egm:egm-review` and the other skills.
- **Codex CLI:** `codex plugin marketplace add google/elephant-goldfish-model && codex plugin add egm@egm`, then pick the EGM skill in the skill picker.
- **Other tools:** see EGM's [harness list](https://github.com/google/elephant-goldfish-model/blob/main/docs/harnesses.md).

[`.rules/EGM.md`](.rules/EGM.md) explains how the skills map onto this
repository: where their files go, why drafts become ADRs, and what reviewers
are given to read.

The path from an idea to a merged change, in brief (details and stop points:
[From idea to PR](.rules/EGM.md#from-idea-to-pr)):

```
idea ─► discuss & size ─┬─ small ─────────────────────────────────────────────┐
                        └─ big ─► brainstorm ─► draft ADR ─► review & accept ─┤
                                                                              ▼
                     PR to preview ◄── validate (PRE_PR) ◄── implement + tests + contracts
```

Big changes carry their accepted ADR in the same PR by default.


## Reporting Issues

When reporting bugs or requesting features:

- Use the issue templates if available
- Provide clear descriptions
- Include steps to reproduce (for bugs)
- Specify your environment (OS, Node/Bun version, etc.)
- Leave out passwords, host names and real data: issues are public

The maintainer may hand an issue to an AI bot, which then replies as `orca-bots`.
Only the maintainer can start it, so there is no need to mention it. What it does:
[docs/bot.md](docs/bot.md).

## Questions?

Feel free to open an issue for questions or discussions about the project.

Thank you for contributing!
