# Lock In

Privacy-first social accountability app (web/PWA). Phase 0 contains foundations only.

## Prerequisites

- WSL2 with Ubuntu
- Node.js LTS
- pnpm (use the version in `packageManager` from `package.json`)
- Docker Desktop with WSL2 integration enabled for Ubuntu

## First-time setup

```bash
pnpm install
sudo env "PATH=$PATH" pnpm exec playwright install-deps chromium
cp .env.example .env.local
pnpm db:start
```

Fill `.env.local` with local values. `.env.example` contains placeholders only and is safe to commit.

## Daily commands

```bash
pnpm dev
pnpm db:stop
pnpm db:reset
```

`pnpm dev` serves the app at http://localhost:3000. Local Supabase Studio is at http://127.0.0.1:54323.

## Checks

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm test:watch
pnpm build
pnpm test:e2e
pnpm format
```

`pnpm test` runs the Vitest unit and integration projects. `pnpm test:e2e` runs the Playwright Chromium smoke test against `pnpm dev`.
