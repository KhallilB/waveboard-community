# Contributing to Waveboard Community

Thanks for helping improve Waveboard Community. You'll need Node.js 24+ and Git.

## Setup and checks

Install dependencies, build the board and CLI, and run the test suites before opening a pull request:

```bash
npm ci
npm run build
npm run typecheck
npm run check:boundaries
npm test
npm run test:web
```

Every pull request also runs these checks and a `gitleaks` secret scan on GitHub Actions.

## What belongs in this repo

Waveboard Community is the Apache 2.0 Open Core of Waveboard:

- **In scope:** the Markdown task format, wave scheduling and seam locks, shared security checks, the local browser board, traceability docs, static HTML export, and the 18 core MCP tools.
- **Out of scope:** multi-agent session control, local Ollama AI jobs, bounded context briefs, and live checkout previews live in the private full edition and aren't accepted here.
- **Zero runtime dependencies:** keep `"dependencies": {}` in `package.json`, and keep `src/domain/` free of filesystem, network, or shell I/O.

## Pull request guidelines

- Keep each PR focused on one change and include tests for behavior changes.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).
- Don't bump `package.json` versions inside feature or fix PRs.
- Use sample paths and placeholder names in bug reports and fixtures—never commit personal paths or secrets.

All contributions are licensed under the [Apache License, Version 2.0](LICENSE).
