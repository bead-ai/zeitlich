# AGENTS.md

## Cursor Cloud specific instructions

**Zeitlich** is a TypeScript library (not a runnable application). Development commands are in `package.json` scripts; see `CONTRIBUTING.md` for details.

### Key caveats

- **Peer dependencies**: every optional peer is also a dev dependency, so `npm install` is enough for the build and the tests.
- **Pre-commit hook**: Husky runs `npm run lint && npm run format:check && npm run typecheck` on commit. Both must pass before committing.
- **Tests**: `npm test` runs the unit tests, which need neither Redis nor Temporal. `npm run test:integration` runs agents on a Temporal test server it starts itself; the first run downloads the Temporal CLI.
- **Dev mode**: `npm run dev` starts tsdown in watch mode for incremental rebuilds.
