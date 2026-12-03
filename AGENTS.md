# Agent instructions

- Use Electron, TypeScript, and plain HTML/CSS. Keep the implementation and file count small.
- Use no frameworks or bundler. Dependencies: Electron, TypeScript, @types/node, Prettier, and ESLint only; keep the TypeScript 6/7 npm aliases (tsc from @typescript/native, tooling API from typescript).
- Comment only when the code cannot show why, using one line.
- Keep CLAUDE.md to `@AGENTS.md`.
- Keep renderer isolation and sandboxing enabled. Restrict source reads to the project root, spawn the CLI without a shell, and validate its answers.
- `DIAGNOSTICS.md` is the PVS-Studio hint catalog the app reads at startup: one `## V<number>` card per diagnostic, no duplicates.
- Run with `npm start`. Verify with `npm test`, `npm run typecheck`, and `npm run lint`.
- Write commits in English with a header only and no body.

## Where to make changes

- Report parsing and export live in `src/reports.ts`. Source path resolution and code excerpts live in `src/sources.ts`.
- Edit `src/prompts.ts` for diagnostic loading, prompts, and agent reply parsing. Edit `src/triage.ts` for batching, retries, and run scheduling.
- Add CLI commands and launch settings in `src/agents.ts`. ACP messages and session handling live in `src/acp.ts`. Token accounting and OpenCode quota calculations live in `src/usage.ts`.
- Electron window setup and IPC handlers live in `src/main.ts`. The renderer-facing API lives in `src/preload.ts`.
- The results table and screen controls live in `src/renderer.mts`. The selected warning and run estimate are rendered by `src/warning-detail.mts` and `src/estimate-dialog.mts`. Java syntax highlighting for the code context lives in `src/highlight.mts`. Markup and styles live in `index.html`.
