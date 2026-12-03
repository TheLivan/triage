import { app, BrowserWindow, dialog, ipcMain, Menu, MenuItem } from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { connectAgent, opencodeGoQuota } from './agents.ts'
import type { AcpClient } from './acp.ts'
import type { RunEstimate, RunSettings, RunUpdate } from './preload.ts'
import {
  exportCsv,
  exportResults,
  parseResults,
  noUsage,
  parseReport,
  type Row,
  type UsageDetails,
  type Usage,
} from './reports.ts'
import { detectSourceRoot, sourceSnippet } from './sources.ts'
import { addUsage, usageText, goQuotaRows } from './usage.ts'
import { loadDiagnostics } from './prompts.ts'
import { runTriage } from './triage.ts'

const appRoot = app.getAppPath()
const diagnostics = loadDiagnostics(appRoot)
let window: BrowserWindow
let report: string | undefined
let savedReport: string | undefined
let settings: RunSettings | undefined
let startedAt = 0
let elapsedMs = 0
let runError: string | undefined
let pendingEstimate: RunEstimate | undefined
let root: string | undefined
let rows: Row[] = []
let usage = noUsage
let usageDetails: UsageDetails | undefined
let run: AbortController | undefined
let probe: AbortController | undefined
let active: AcpClient | undefined

let warnings: ReturnType<typeof parseReport> = []

function previewReport() {
  settings = undefined
  runError = undefined
  rows = warnings.map((warning) => ({ ...warning, status: 'pending' }))
  usage = noUsage
  usageDetails = undefined
  window.webContents.send('update', { rows, resetTimer: true })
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
  if (!usageDetails && !Object.values(usage).some(Boolean)) return ''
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
  pendingEstimate = estimate
  const contents = window.webContents
  return new Promise<boolean>((resolve) => {
    const finish = (accepted: boolean) => {
      contents.ipc.removeListener('estimate-answer', answer)
      pendingEstimate = undefined
      contents.removeListener('render-process-gone', cancel)
      contents.removeListener('destroyed', cancel)
      signal.removeEventListener('abort', cancel)
      resolve(accepted)
    }
    const cancel = () => finish(false)
    const answer = (event: Electron.IpcMainEvent, accepted: unknown) =>
      finish(event.senderFrame === contents.mainFrame && accepted === true)
    contents.ipc.once('estimate-answer', answer)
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

ipcMain.on('ready', (event) => {
  if (event.senderFrame !== window.webContents.mainFrame) return
  event.reply('update', {
    snapshot: {
      path: savedReport ?? report,
      root,
      saved: !!savedReport,
      rows,
      usage: formatUsage(),
      settings,
      running: !!run,
      elapsedMs: run ? performance.now() - startedAt : elapsedMs,
      estimate: pendingEstimate,
      error: runError,
    },
  } satisfies RunUpdate)
})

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
    settings = undefined
    runError = undefined
    savedReport = path
    window.webContents.send('update', { rows, resetTimer: true })
    window.webContents.send('update', {
      usage: formatUsage(),
    })
  } else {
    const parsed = parseReport(text)
    root = await detectSourceRoot(path, parsed)
    warnings = parsed
    savedReport = undefined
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
  return sourceSnippet(root, rows[index], diagnostics)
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
    { agent, model, effort, concurrency, maxLevel, russian }: RunSettings,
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
    if (typeof russian !== 'boolean')
      throw new Error('Invalid answer language.')
    if (![1, 2, 3].includes(maxLevel))
      throw new Error('Choose a maximum warning level from 1 to 3.')

    probe?.abort()
    const projectRoot = root
    const controller = new AbortController()
    const { signal } = controller
    startedAt = performance.now()
    run = controller
    runError = undefined
    settings = { agent, model, effort, maxLevel, concurrency, russian }

    const send = (update: RunUpdate) => {
      try {
        if (!window.isDestroyed()) window.webContents.send('update', update)
      } catch {}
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

    let unwatchClose: (() => void) | undefined
    try {
      send({ started: true })
      active = await connectAgent(agent, signal)
      signal.throwIfAborted()
      unwatchClose = active.onClose((error) => {
        if (!signal.aborted) {
          runError ??= error.message
          controller.abort()
        }
      })
      const request = active.request(model, effort, onPromptUsage)
      rows = []
      usage = noUsage
      usageDetails = undefined
      send({ rows })
      send({ usage: '' })
      rows = warnings
        .filter((warning) => warning.level <= maxLevel)
        .map((warning) => ({ ...warning, status: 'pending' }))
      send({ rows })

      const quotaBefore =
        agent === 'opencode' &&
        (!model || model.startsWith('opencode-go/')) &&
        rows.length > 5
          ? await opencodeGoQuota(signal)
          : {}

      await runTriage({
        request,
        rows,
        root: projectRoot,
        diagnostics,
        effort,
        concurrency,
        russian,
        signal,
        abort: () => controller.abort(),
        onRow: (index, row) => send({ index, row }),
        onUsage,
        estimate: async ({ billed, total, remaining }) => {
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
                    remaining / billed,
                  )
                : []
          return { ...scaledUsage(total / billed), provider, limits }
        },
        confirm: (estimate) =>
          confirmEstimate(estimate, signal).catch(() => false),
      })
    } catch (error) {
      if (!signal.aborted)
        runError ??= error instanceof Error ? error.message : String(error)
    } finally {
      unwatchClose?.()
      active?.close()
      active = undefined
      run = undefined
      elapsedMs = performance.now() - startedAt
      send({ finished: true, elapsedMs, error: runError })
    }
  },
)

ipcMain.on('stop', () => run?.abort())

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

  await writeFile(filePath, exportCsv(rows), 'utf8')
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
