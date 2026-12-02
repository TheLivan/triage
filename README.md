# Triage Report ⚡

**PVS-Studio flagged the line. Would you fix it?**

Open a PVS-Studio JSON report, select the source directory, and let your coding agent take the first pass. Click a warning to see the verdict, the agent’s reasoning, and the code it reviewed.

![Warning list with the selected verdict and source excerpt](screenshot.png)

Filter for likely bugs or look at the warnings the agent marked **unsure**. Export the results as JSON or CSV and reopen them offline. Exports omit source code.

## Quick start

With Node.js 24+ installed, run:

```sh
npm install
npm start
```

For triage, install and authenticate one of these agents:

| Agent | Command |
| --- | --- |
| Codex (Zed ACP adapter) | `codex-acp` |
| Cursor | `agent acp` |
| OpenCode | `opencode acp` |
| Kimi | `kimi acp` |

If the app can’t find your CLI, set `TRIAGE_CODEX_BIN`, `TRIAGE_CURSOR_BIN`, `TRIAGE_OPENCODE_BIN`, or `TRIAGE_KIMI_BIN` to the executable’s absolute path.

The app denies ACP tool permission requests. To restrict the agent’s direct access to files and processes, use OS-level isolation.

Unofficial desktop app for reviewing PVS-Studio warnings · [PolyForm Noncommercial 1.0.0](LICENSE)
