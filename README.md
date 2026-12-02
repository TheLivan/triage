# Triage Report

Triage PVS-Studio JSON reports on your desktop. Open saved JSON or CSV results to review verdicts offline. Exports omit source code.

Requires Node.js 24+. Run `npm install` and `npm start`.
Install and authenticate your chosen agent separately. The app supports the Zed Codex ACP adapter (`codex-acp`), Cursor (`agent acp`), OpenCode (`opencode acp`), and Kimi CLI (`kimi acp`).
For a limited GUI PATH, launch with the absolute executable path in `TRIAGE_CODEX_BIN`, `TRIAGE_CURSOR_BIN`, `TRIAGE_OPENCODE_BIN`, or `TRIAGE_KIMI_BIN`.
The ACP client denies tool permissions. Restrict direct agent access to local files and processes with OS-level isolation.

Licensed under the PolyForm Noncommercial License 1.0.0. Commercial use is not permitted.
