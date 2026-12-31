# Working on HangVidU

## Start here

This is a solo-maintained app. Make it easy to understand, extend, and maintain.

- [Roadmap](docs/ROADMAP.md): priorities, current limitations, and decisions still open. Read before feature or structural work; ordinary fixes need no roadmap change.
- [Code map](docs/architecture/README.md): where responsibilities live and the styling transition. Read the relevant section, then inspect the code and tests.
- [Development](docs/dev/README.md): setup and validation. [Operations](docs/dev/OPERATIONS.md) is only needed for deployment or production checks.

This file owns working conventions; the roadmap owns priorities. Module docs
explain local constraints, not competing architecture rules. If code and guidance
conflict, identify the mismatch and correct it within the task's scope. Neither
old documentation nor nearby legacy code is automatically the desired pattern.

## Baseline conventions

- Keep changes focused on the requested outcome. Reuse the nearest maintained pattern; add an abstraction only for a concrete need. Remove superseded code and orphaned translation keys in the touched area, not unrelated systems.
- Give state one owner. Expose named actions and read-only views; keep raw setters and persistence internals private. Derive values from their owner instead of keeping competing copies.
- When a change repeats the same load/update/save or guard sequence in several places, give it one helper in that change rather than a follow-up.
- Give asynchronous work an explicit lifetime (login, conversation, call, or component). Clean up resources and subscriptions, and reject stale results after that lifetime changes. Surface failures with a useful recovery path.
- Prefer direct calls for actions and their results. Publish facts through `src/shared/events` when independent consumers react. Existing bus commands remain supported; do not add dispatch layers around ordinary function calls.
- Use Solid and TypeScript for new application UI and logic. Follow existing file naming, path aliases (`@stores/*`, `@components/*`, etc.), and public module entry points. Migrate JS only when it helps the change; do not reorganize folders just to match a preference.
- Use Tailwind for new UI and shared tokens for recurring visual roles. Migrate existing styling one complete component at a time, removing replaced rules. Reuse accessible controls; preserve keyboard, focus, and reduced-motion behaviour.
- Add focused regression tests for meaningful behaviour changes. Keep browser workarounds and ownership rationale documented; avoid comments that narrate code or prescribe speculative future implementations.
- Update the authoritative doc when behaviour or a convention changes. Keep plans in the roadmap or issues, not new scattered TODO/specification files. Do not turn deferred roadmap items into work without a task requesting them.
- PR CI skips the browser compatibility suite; it runs after merge to `main` and daily, and opens an issue if it fails. When a change touches browser-specific behaviour, run `vpr test:compat` locally before merging (or dispatch **CI** on the PR branch if local browsers aren't available). Use focused checks while iterating.
- Create PR titles without prefixes such as `[codex]` unless requested. Leave merging to the user unless explicitly asked to merge.
- Start titles of issues about the Android Ringer with `Ringer:` so they stay separate from web app work.

## Toolchain

This project uses [Vite+](https://viteplus.dev/guide/) (`vp`). Commands and validation steps are in the [development guide](docs/dev/README.md).

Keep the five `pnpm-workspace.yaml` catalog entries (`vite-plus`, `vite`, `vitest`, `@vitest/browser-playwright`, `@vitest/coverage-v8`) aligned when upgrading Vite+; bumping `vite-plus` alone installs duplicate Vitest copies and breaks Worker tests.

Project CLIs such as `wrangler` and `firebase` are local dependencies, not global installs; run them with `vp exec <cli>` (from `backend/cloudflare` for `wrangler`).

A fresh worktree needs `vp install` and `npm ci --prefix backend/firebase` before tests. Run `scripts/copy-local-files.sh` too (local env files) before running the app.

`vpr preview:watch` uses the production API. When a change can't be tested that way (for example, undeployed Worker changes), say so once per session, and again only if later changes affect it; otherwise say nothing.
