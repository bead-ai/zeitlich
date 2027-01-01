# Contributing to Zeitlich

Thanks for your interest in contributing! This guide will help you get started.

## Getting Started

### Prerequisites

- Node.js >= 22.18
- Temporal server (`temporal server start-dev`)
- Redis

### Setup

```bash
git clone https://github.com/bead-ai/zeitlich.git
cd zeitlich
npm install
```

### Development

```bash
npm run dev       # Build in watch mode
npm run build     # One-off build
npm run typecheck # Type checking
npm run lint      # Lint with Biome
npm run lint:fix  # Lint and auto-fix
npm run format    # Format with Biome
npm test          # Unit tests
npm run test:integration # Agents on a Temporal test server
```

The unit tests need neither Redis nor Temporal. The integration tests start a Temporal test server themselves, downloading the Temporal CLI on the first run; set `TEMPORAL_CLI_PATH` to use one you have.

A pre-commit hook runs `lint`, `format:check` and `typecheck` automatically via Husky.

The build uses [tsdown](https://tsdown.dev). On CI it also checks the packed exports and their types with publint and Are The Types Wrong; run `CI=true npm run build` to do the same locally. `npm run check:install` then installs the built package on its own and loads each entry, which finds dependencies missing from `package.json`.

## Project Structure

```
src/
├── index.ts              # Activity entry point (zeitlich)
├── workflow.ts            # Workflow entry point (zeitlich/workflow)
├── errors.ts              # Failures and their Temporal mapping (zeitlich/errors)
├── errors-temporal/       # Failures to and from ApplicationFailure
├── runtime/               # What workflow code asks of its engine, and the Temporal binding
├── shared/                # Failure, result, logging and metrics primitives
├── testing/               # Scripted model, thread recorder, test server (zeitlich/testing)
├── lib/                   # Core library code
│   ├── types.ts           # Core shared types (zero internal deps)
│   ├── hooks/             # Session lifecycle + message hooks, Hooks aggregate
│   ├── model/             # AgentResponse, ModelInvoker, workflow helpers
│   ├── session/           # createSession, SessionConfig, ThreadOps
│   ├── conversation/      # Conversations over a session
│   ├── action-log/        # What an agent did, as entries a host can show
│   ├── stream/            # Live stream of a running agent
│   ├── run-timeline/      # A finished run as ordered entries
│   ├── run-map/           # A run reduced to one line per turn
│   ├── run-inspect/       # Run groups and the tools over them (zeitlich/inspect)
│   ├── sidecar/           # A second model that reviews the run
│   ├── memory/            # Files shown to the agent across runs
│   ├── virtual-fs/        # Files served from the host's own store
│   ├── state/             # createAgentStateManager, AgentState types
│   ├── thread/            # Thread manager, ID generation
│   ├── tool-router/       # Tool routing, execution, hook pipeline
│   ├── subagent/          # Subagent tool, handler, registration, types
│   ├── skills/            # Skill parsing, registration, filesystem provider
│   └── sandbox/           # Sandbox manager, types, file tree generation
├── tools/                 # Built-in tool implementations
│   ├── bash/
│   ├── edit/
│   ├── glob/
│   └── ...
└── adapters/              # One directory per provider
    ├── thread/            # anthropic, openai, google-genai, langchain
    ├── sandbox/           # daytona, e2b
    ├── browser/           # agentcore, kernel
    └── mcp/               # Remote MCP servers
```

Each `lib/` subdirectory has its own `types.ts` and `index.ts` barrel. The dependency chain flows downward: `types.ts` (core) → `tool-router/` → `hooks/`, `subagent/`, `session/`, etc.

The main entry points are split because of Temporal's workflow sandboxing:

- **`zeitlich/workflow`** — Pure TypeScript, safe for Temporal workflow files (no Node.js APIs or external deps)
- **`zeitlich`** — Full functionality for activities, workers, and Node.js code

`package.json` maps the rest. Each export also has a `zeitlich-source` condition that resolves to the TypeScript source: the test configs set it, so tests that import `zeitlich/...` run what is in `src/` without a build.

Workflow code imports engine primitives from `src/runtime/workflow.ts`, not from `@temporalio/workflow`: only `src/runtime/temporal/` talks to the SDK, and the linter rejects the import anywhere else. The files still being moved onto the port are listed in `biome.jsonc`; take a file off that list when you move it.

An optional dependency may only be imported by the entry points that need it. In particular, nothing `src/index.ts` or `src/workflow.ts` reaches may import a provider SDK statically.

## Making Changes

1. **Fork & branch** — Create a feature branch from `main`
2. **Make your changes** — Keep commits focused and atomic
3. **Ensure checks pass** — Run `npm run lint && npm run format:check && npm run typecheck && npm test` before pushing
4. **Submit a PR** — Open a pull request against `main`

## Commit Convention

This project uses [Conventional Commits](https://www.conventionalcommits.org/) for automatic changelog generation via release-please.

| Prefix      | Use for             |
| ----------- | ------------------- |
| `feat:`     | New features        |
| `fix:`      | Bug fixes           |
| `perf:`     | Performance changes |
| `refactor:` | Code refactoring    |
| `docs:`     | Documentation       |
| `chore:`    | Maintenance tasks   |
| `test:`     | Tests               |
| `ci:`       | CI/CD changes       |

Example: `feat: add support for streaming tool responses`

When a PR is squash-merged, its title becomes the commit message (or the commit title, if the PR has a single commit), so give both a prefix. A change without one is left out of the changelog and does not start a release. See [RELEASING.md](./RELEASING.md).

## Code Style

- **Formatter**: Biome (single quotes, semicolons, 2-space indent, trailing commas)
- **Linter**: Biome, with its recommended rules and those in `biome.jsonc`
- Run `npm run format` and `npm run lint:fix` to auto-fix

## Pull Requests

- Keep PRs small and focused on a single concern
- Include a clear description of what changed and why
- Make sure all checks pass (lint, format, typecheck, tests, build)
- Link related issues with `Fixes #123` or `Closes #123`

## Reporting Issues

Open an issue at [github.com/bead-ai/zeitlich/issues](https://github.com/bead-ai/zeitlich/issues) with:

- A clear description of the problem or feature request
- Steps to reproduce (for bugs)
- Expected vs actual behavior

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
