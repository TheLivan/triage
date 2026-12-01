import { app, BrowserWindow, dialog, ipcMain, Menu, MenuItem } from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { connectAgent, opencodeGoQuota, type AcpClient } from './acp.ts'
import type { RunEstimate, RunUpdate } from './preload.ts'
import {
  addUsage,
  usageText,
  goQuotaRows,
  buildPrompt,
  loadDiagnostics,
  detectSourceRoot,
  csvHeader,
  exportResults,
  parseResults,
  noUsage,
  parseReport,
  sourceSnippet,
  triage,
  triageBatch,
  type BatchItem,
  type Row,
  type Usage,
  type UsageDetails,
} from './triage.ts'

const appRoot = app.getAppPath()
const diagnostics = loadDiagnostics(appRoot)
let window: BrowserWindow
let report: string | undefined
let root: string | undefined
let rows: Row[] = []
let usage = noUsage
let usageDetails: UsageDetails | undefined
let run: AbortController | undefined
let probe: AbortController | undefined
let active: AcpClient | undefined

let warnings: ReturnType<typeof parseReport> = []

function previewReport() {
  rows = warnings.map((warning) => ({ ...warning, status: 'pending' }))
  usage = noUsage
  usageDetails = undefined
  window.webContents.send('update', { rows })
  window.webContents.send('update', { usage: '' })
}

function scaledUsage(scale = 1) {
  const reported =
    usageDetails?.tokensReported ?? Object.values(usage).some(Boolean)
  const cost = usageDetails?.cost
  return {
    tokens: reported ? addUsage(noUsage, usage, scale) : undefined,
    cost: cost === undefined ? undefined : cost * scale,
    partialTokens: usageDetails?.partialTokens,
    partialCost: usageDetails?.partialCost,
  }
}

function formatUsage() {
  const { tokens, cost, partialTokens, partialCost } = scaledUsage()
  return usageText(tokens, cost, partialTokens, partialCost)
}

async function codexQuota(signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  try {
    const probe = await connectAgent('codex', deadline)
    return await probe.codexQuota(deadline)
  } catch {
    return []
  }
}

async function confirmEstimate(estimate: RunEstimate, signal: AbortSignal) {
  if (signal.aborted) return false
  const contents = window.webContents
  return new Promise<boolean>((resolve) => {
    const finish = (accepted: boolean) => {
      contents.ipc.removeListener('estimate-answer', answer)
      contents.removeListener('did-start-loading', cancel)
      contents.removeListener('render-process-gone', cancel)
      contents.removeListener('destroyed', cancel)
      signal.removeEventListener('abort', cancel)
      resolve(accepted)
    }
    const cancel = () => finish(false)
    const answer = (event: Electron.IpcMainEvent, accepted: unknown) =>
      finish(event.senderFrame === contents.mainFrame && accepted === true)
    contents.ipc.once('estimate-answer', answer)
    contents.once('did-start-loading', cancel)
    contents.once('render-process-gone', cancel)
    contents.once('destroyed', cancel)
    signal.addEventListener('abort', cancel)
    try {
      contents.send('update', { estimate } satisfies RunUpdate)
    } catch {
      cancel()
    }
  })
}

ipcMain.handle('open-report', async (_event, saved: boolean) => {
  if (run) throw new Error('Stop triage before opening a file.')
  const { filePaths } = await dialog.showOpenDialog(window, {
    properties: ['openFile'],
    filters: [
      saved
        ? { name: 'Saved results', extensions: ['json', 'csv'] }
        : { name: 'PVS-Studio report', extensions: ['json'] },
    ],
  })
  const path = filePaths[0]
  if (!path) return
  const text = await readFile(path, 'utf8')
  if (saved) {
    const imported = parseResults(text, extname(path).toLowerCase() === '.csv')
    rows = imported.rows
    usage = imported.usage
    usageDetails = imported.usageDetails
    warnings = []
    root = undefined
    report = undefined
    window.webContents.send('update', { rows })
    window.webContents.send('update', {
      usage:
        usageDetails || Object.values(usage).some(Boolean) ? formatUsage() : '',
    })
  } else {
    const parsed = parseReport(text)
    root = await detectSourceRoot(path, parsed)
    warnings = parsed
    report = path
    previewReport()
  }
  return { path, root }
})

ipcMain.handle('open-root', async () => {
  if (run || !report)
    throw new Error('Open a report before choosing its source folder.')
  const { filePaths } = await dialog.showOpenDialog(window, {
    properties: ['openDirectory'],
  })
  if (filePaths[0] && filePaths[0] !== root) {
    root = filePaths[0]
    previewReport()
  }
  return root
})

ipcMain.handle('context', async (_event, index: number) => {
  if (!root || !Number.isSafeInteger(index) || !rows[index]) return
  return sourceSnippet(root, rows[index])
})

ipcMain.handle('options', async (_event, agent: string, model: string) => {
  if (run) throw new Error('Stop triage before changing ACP settings.')
  if (typeof model !== 'string') throw new Error('Choose an available model.')
  probe?.abort()
  const controller = new AbortController()
  probe = controller
  const { signal } = controller
  let client: AcpClient | undefined
  try {
    client = await connectAgent(agent, signal)
    signal.throwIfAborted()
    const close = () => client?.close()
    signal.addEventListener('abort', close, { once: true })
    try {
      return await client.options(model, signal)
    } finally {
      signal.removeEventListener('abort', close)
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    client?.close()
    if (probe === controller) probe = undefined
  }
})

ipcMain.handle(
  'start',
  async (
    _event,
    agent: string,
    model: string,
    effort: string,
    concurrency: number,
    maxLevel: number,
  ) => {
    if (run) throw new Error('Triage is already running.')
    if (!report || !root) throw new Error('Choose a report and project root.')
    if (typeof model !== 'string' || typeof effort !== 'string')
      throw new Error('Choose valid ACP settings.')
    if (
      !Number.isSafeInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > 16
    )
      throw new Error('Concurrency must be from 1 to 16.')
    if (![1, 2, 3].includes(maxLevel))
      throw new Error('Choose a maximum warning level from 1 to 3.')

    probe?.abort()
    const projectRoot = root
    const controller = new AbortController()
    const { signal } = controller
    run = controller

    const send = (update: RunUpdate) => {
      try {
        if (!window.isDestroyed()) window.webContents.send('update', update)
      } catch {}
    }
    let runRows: Row[] = []
    const updateRow = (index: number, update: Partial<Row>) => {
      const row = Object.assign(runRows[index], update)
      send({ index, row })
    }
    let sampledModel = model
    const onPromptUsage = (
      amount: number | undefined,
      hasTokens: boolean,
      currentModel: string,
    ) => {
      sampledModel = currentModel
      usageDetails ??= {
        tokensReported: false,
        partialTokens: false,
        partialCost: false,
      }
      if (amount === undefined) usageDetails.partialCost = true
      else usageDetails.cost = (usageDetails.cost ?? 0) + amount
      usageDetails.tokensReported ||= hasTokens
      usageDetails.partialTokens ||= !hasTokens
      send({ usage: formatUsage() })
    }
    const onUsage = (call: Usage) => {
      usage = addUsage(usage, call)
    }
    const fail = (index: number, error: unknown) => {
      if (!signal.aborted) {
        updateRow(index, {
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    try {
      active = await connectAgent(agent, signal)
      signal.throwIfAborted()
      const request = active.request(model, effort, onPromptUsage)
      rows = []
      usage = noUsage
      usageDetails = undefined
      send({ rows })
      send({ usage: '' })
      rows = warnings
        .filter((warning) => warning.level <= maxLevel)
        .map((warning) => ({ ...warning, status: 'pending' }))
      runRows = rows
      send({ rows })

      let next = 0
      const runBatch = async () => {
        const end = Math.min(next + 5, runRows.length)
        const start = next
        next = end
        const batch: BatchItem[] = []
        for (let id = start; id < end; id++)
          updateRow(id, { status: 'running' })
        for (let id = start; id < end && !signal.aborted; id++) {
          const row = runRows[id]
          try {
            row.snippet = await sourceSnippet(projectRoot, row)
            batch.push({
              id,
              prompt: buildPrompt(row, row.snippet, diagnostics),
            })
          } catch (error) {
            fail(id, error)
          }
        }
        if (signal.aborted || !batch.length) return

        const batchable =
          batch.length > 1 &&
          Buffer.byteLength(batch.map(({ prompt }) => prompt).join('')) <
            100_000
        let answers
        try {
          answers = batchable
            ? await triageBatch(request, batch, signal, onUsage)
            : new Map()
        } catch (error) {
          for (const { id } of batch) fail(id, error)
          return
        }
        if (signal.aborted) return
        for (const [id, answer] of answers)
          updateRow(id, { status: 'done', answer })
        for (const { id, prompt } of batch) {
          if (signal.aborted) return
          if (answers.has(id)) continue
          try {
            const answer = await triage(request, prompt, signal, onUsage)
            if (!signal.aborted) updateRow(id, { status: 'done', answer })
          } catch (error) {
            fail(id, error)
          }
        }
      }
      const worker = async () => {
        while (!signal.aborted && next < runRows.length) await runBatch()
      }

      const quotaBefore =
        agent === 'opencode' &&
        (!model || model.startsWith('opencode-go/')) &&
        runRows.length > 5
          ? await opencodeGoQuota(signal)
          : {}
      let sent: Row[] = []
      while (!signal.aborted && next < runRows.length && !sent.length) {
        await runBatch()
        sent = runRows.slice(0, next).filter((row) => row.snippet !== undefined)
      }
      if (!signal.aborted && next < runRows.length) {
        if (sent.every((row) => row.status === 'error')) controller.abort()
        else {
          const provider =
            agent === 'codex'
              ? 'Codex'
              : agent === 'opencode' && sampledModel.startsWith('opencode-go/')
                ? 'OpenCode Go'
                : undefined
          const limits =
            provider === 'Codex'
              ? await codexQuota(signal)
              : provider === 'OpenCode Go'
                ? goQuotaRows(
                    quotaBefore,
                    await opencodeGoQuota(signal),
                    (runRows.length - next) / sent.length,
                  )
                : []
          const accepted = await confirmEstimate(
            {
              billed: sent.length,
              total: runRows.length,
              ...scaledUsage(runRows.length / sent.length),
              provider,
              limits,
            },
            signal,
          ).catch(() => false)
          if (!accepted) controller.abort()
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(concurrency, runRows.length) }, worker),
      )
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      active?.close()
      active = undefined
      if (signal.aborted) {
        runRows.forEach((row, index) => {
          if (row.status === 'pending' || row.status === 'running')
            updateRow(index, { status: 'stopped' })
        })
      }
      run = undefined
    }
  },
)

ipcMain.on('stop', () => run?.abort())

function csvCell(value: string | number | undefined): string {
  let text = String(value ?? '')
  if (typeof value === 'string' && /^(?:\s*[=+\-@]|[\t\r\n])/.test(text))
    text = "'" + text
  return '"' + text.replaceAll('"', '""') + '"'
}

ipcMain.handle('save', async (_event, format: string) => {
  if (format !== 'json' && format !== 'csv')
    throw new Error('Choose CSV or JSON.')
  const { filePath } = await dialog.showSaveDialog(window, {
    defaultPath: `triage-results.${format}`,
    filters: [{ name: format.toUpperCase(), extensions: [format] }],
  })
  if (!filePath) return

  if (format === 'json') {
    const exported = exportResults(rows, usage, usageDetails)
    await writeFile(filePath, JSON.stringify(exported, null, 2) + '\n', 'utf8')
    return
  }

  const records = rows.map((row) =>
    [
      row.code,
      row.level,
      `${row.file}:${row.line}`,
      row.message,
      row.answer?.verdict,
      row.answer?.confidence,
      row.answer?.reason ?? row.error,
      row.status,
    ]
      .map(csvCell)
      .join(','),
  )
  await writeFile(
    filePath,
    [csvHeader, ...records].join('\r\n') + '\r\n',
    'utf8',
  )
})

app
  .whenReady()
  .then(async () => {
    const icon = join(appRoot, 'icon.png')
    app.dock?.setIcon(icon)
    window = new BrowserWindow({
      width: 1250,
      height: 790,
      icon,
      webPreferences: {
        preload: join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    const view = Menu.getApplicationMenu()?.items.find(
      (item) =>
        item.role?.toLowerCase() === 'viewmenu' || item.label === 'View',
    )?.submenu
    view?.append(new MenuItem({ type: 'separator' }))
    view?.append(
      new MenuItem({
        label: 'Toggle light/dark theme',
        click: () => window.webContents.send('toggle-theme'),
      }),
    )
    await window.loadFile(join(appRoot, 'index.html'))
  })
  .catch((error) => {
    console.error(error)
    app.quit()
  })

app.on('before-quit', () => {
  probe?.abort()
  run?.abort()
  active?.close()
})
app.on('window-all-closed', () => app.quit())
