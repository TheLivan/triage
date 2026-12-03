import {
  renderDetail,
  locationText,
  assessment,
  verdictLabel,
  element,
} from './warning-detail.mts'
import { estimateDialog, showEstimate } from './estimate-dialog.mts'
type TriageRow = import('./reports.ts').Row
declare global {
  interface Window {
    triage: import('./preload.ts').TriageApi
  }
}
const api: Window['triage'] = window.triage

const openFiles = document.querySelectorAll<HTMLButtonElement>('[data-open]')
const byId = (id: string) => document.getElementById(id)!
let saved = false
const openRoot = document.querySelector<HTMLButtonElement>('#open-root')!
const reportPath = document.querySelector('#report-path')!
const rootPath = document.querySelector('#root-path')!
const model = document.querySelector<HTMLSelectElement>('#model')!
const effort = document.querySelector<HTMLSelectElement>('#effort')!
const agent = document.querySelector<HTMLSelectElement>('#agent')!
let optionsReady = false
let optionRequest = 0
const [legacyModel, legacyEffort] = (localStorage.getItem('model') ?? '').split(
  '#',
)
const preferredAgent =
  localStorage.getItem('agent') ?? (legacyModel ? 'opencode' : null)
if (Array.from(agent.options).some(({ value }) => value === preferredAgent))
  agent.value = preferredAgent!
const concurrency = document.querySelector<HTMLInputElement>('#concurrency')!
const russian = document.querySelector<HTMLInputElement>('#russian')!
russian.checked = localStorage.getItem('russian') === 'true'
russian.onchange = () => {
  localStorage.setItem('russian', String(russian.checked))
  schedulePaint()
}
const maxLevel = document.querySelector<HTMLSelectElement>('#max-level')!
const start = document.querySelector<HTMLButtonElement>('#start')!
const stopButton = document.querySelector<HTMLButtonElement>('#stop')!
const progress = document.querySelector<HTMLProgressElement>('#progress')!
const count = byId('count')
const timer = byId('elapsed')
let timerInterval: number | undefined

function showElapsed(elapsedMs?: number, running = false) {
  window.clearInterval(timerInterval)
  timer.hidden = elapsedMs === undefined
  if (elapsedMs === undefined) return
  const origin = performance.now() - elapsedMs
  const tick = () => {
    const seconds = Math.floor(
      (running ? performance.now() - origin : elapsedMs) / 1000,
    )
    const clock = [
      Math.floor(seconds / 3600),
      Math.floor(seconds / 60) % 60,
      seconds % 60,
    ]
      .map((value) => String(value).padStart(2, '0'))
      .join(':')
    timer.textContent = `Elapsed ${clock}`
  }
  tick()
  if (running) timerInterval = window.setInterval(tick, 1000)
}
const usageOutput = document.querySelector('#usage')!
const error = document.querySelector('#error')!
const chips = Array.from(
  document.querySelectorAll<HTMLButtonElement>('#filter button'),
)
const table = document.querySelector<HTMLTableSectionElement>('tbody')!
const headers = Array.from(
  document.querySelectorAll<HTMLTableCellElement>('.results thead th'),
)
const exportFormat = document.querySelector<HTMLSelectElement>('#export')!
const results = document.querySelector<HTMLElement>('.results')
let rows: TriageRow[] = []
let busy = false
let dialogOpen = false
let selected = -1
let visible: number[] = []
let sortColumn = -1
let direction = 1
let frame = 0
let verdictFilter = ''
let phase: 'idle' | 'running' | 'finished' = 'idle'
const verdictText = (row: TriageRow) => row.answer?.verdict ?? row.status
const collator = new Intl.Collator(undefined, { numeric: true })
const columns: Array<(row: TriageRow) => string | number> = [
  (row) => row.code,
  (row) => `${row.level} ${row.message}`,
  tableLocation,
  verdictText,
]

function controls() {
  const opened = !!reportPath.textContent
  byId('welcome').hidden = opened
  byId('toolbar').hidden = !opened
  document.querySelector<HTMLElement>('.workspace')!.hidden = !opened
  byId('result-tools').hidden = !rows.length
  byId('advanced').hidden = byId('model-label').hidden = openRoot.hidden = saved
  byId('agent-label').hidden = byId('effort-label').hidden = saved
  start.hidden = saved || busy || !rootPath.textContent
  stopButton.hidden = count.hidden = progress.hidden = !busy
  start.disabled =
    busy || dialogOpen || !optionsReady || (!rows.length && phase === 'idle')
  for (const button of openFiles) button.disabled = busy || dialogOpen
  openRoot.disabled = busy || dialogOpen
  concurrency.disabled = maxLevel.disabled = russian.disabled = busy
  agent.disabled = busy
  model.disabled = busy || model.options.length < 2
  effort.disabled = busy || effort.options.length < 2
  exportFormat.hidden = !saved && !rows.some((row) => row.status !== 'pending')
  exportFormat.disabled = dialogOpen
}

function emptyText() {
  if (rows.length)
    return verdictFilter
      ? `No warnings match the ${verdictFilter.replaceAll('_', ' ')} filter.`
      : 'No warnings to display.'
  if (!reportPath.textContent) return 'Open a report to start.'
  if (saved) return 'This export contains no warnings.'
  if (phase === 'running') return 'Triaging the report…'
  if (phase === 'finished')
    return `No warnings at or below level ${maxLevel.value} in this report.`
  return 'This report contains no valid warnings.'
}

function paint() {
  frame = 0
  const done = rows.filter(
    (row) => row.status === 'done' || row.status === 'error',
  ).length
  count.textContent = `${done} / ${rows.length}`
  progress.max = rows.length || 1
  progress.value = done
  controls()

  for (const chip of chips) {
    const verdict = chip.dataset.verdict!
    const total = verdict
      ? rows.filter((row) => verdictText(row) === verdict).length
      : rows.length
    chip.textContent = `${verdictLabel(verdict || 'all')} ${total}`
    chip.setAttribute('aria-pressed', String(verdict === verdictFilter))
  }

  visible = rows
    .map((row, index) => index)
    .filter(
      (index) => !verdictFilter || verdictText(rows[index]) === verdictFilter,
    )
  const sortValue = columns[sortColumn]
  if (sortValue)
    visible.sort((a, b) => {
      const left = sortValue(rows[a])
      const right = sortValue(rows[b])
      const order =
        typeof left === 'number' && typeof right === 'number'
          ? left - right
          : collator.compare(String(left), String(right))
      return direction * order
    })

  if (!visible.includes(selected)) selected = visible[0] ?? -1

  const hadFocus = table.contains(document.activeElement)
  const scroll = results?.scrollTop ?? 0
  const body = document.createDocumentFragment()
  for (const index of visible) {
    const row = rows[index]
    const tr = body.appendChild(document.createElement('tr'))
    tr.dataset.index = String(index)
    tr.tabIndex = index === selected ? 0 : -1
    tr.setAttribute('aria-selected', String(index === selected))

    tr.insertCell().textContent = row.code
    const warning = tr.insertCell()
    warning.append(
      element('span', 'badge', `L${row.level}`),
      document.createTextNode(' ' + row.message),
    )
    const location = tr.insertCell()
    const path = element('span', 'location')
    path.append(element('bdi', '', tableLocation(row)))
    location.append(path)
    location.title = locationText(row)
    const verdict = assessment(row)
    const modelCell = tr.insertCell()
    modelCell.append(
      element('span', `badge ${verdict.className}`, verdict.text),
    )
  }

  if (!visible.length) {
    const cell = body.appendChild(document.createElement('tr')).insertCell()
    cell.colSpan = headers.length || 4
    cell.className = 'empty'
    cell.textContent = emptyText()
  }

  table.replaceChildren(body)
  if (results) results.scrollTop = scroll
  if (hadFocus) focusRow(selected, false)
  renderDetail(
    selected,
    rows[selected],
    rootPath.getAttribute('title'),
    saved,
    busy,
    russian.checked,
  )
}

function focusRow(index: number, scroll: boolean) {
  const row =
    index === -1
      ? null
      : table.querySelector<HTMLElement>(`tr[data-index="${index}"]`)
  if (!row) return
  row.focus({ preventScroll: !scroll })
  if (scroll) row.scrollIntoView({ block: 'nearest' })
}

function select(index: number, scroll: boolean) {
  if (frame) {
    cancelAnimationFrame(frame)
    frame = 0
  }
  selected = index
  paint()
  focusRow(index, scroll)
}

function schedulePaint() {
  if (!frame) frame = requestAnimationFrame(paint)
}

async function action(run: () => Promise<void>) {
  error.textContent = ''
  try {
    await run()
  } catch (failure) {
    error.textContent =
      failure instanceof Error ? failure.message : String(failure)
  }
}

function fileName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

function tableLocation(row: TriageRow) {
  return `${fileName(row.file)} ${row.line}`
}

function showPath(element: Element, path = '') {
  element.textContent = fileName(path)
  element.setAttribute('title', path)
}

async function choose(run: () => Promise<void>) {
  dialogOpen = true
  const report = reportPath.getAttribute('title')
  const root = rootPath.getAttribute('title')
  controls()
  try {
    await action(run)
  } finally {
    dialogOpen = false
    if (
      report !== reportPath.getAttribute('title') ||
      root !== rootPath.getAttribute('title')
    ) {
      phase = 'idle'
      selected = -1
    }
    controls()
    schedulePaint()
  }
}

for (const button of openFiles) {
  button.onclick = () =>
    choose(async () => {
      button.closest('details')?.removeAttribute('open')
      const openSaved = button.dataset.open === 'saved'
      const opened = await api.openReport(openSaved)
      if (!opened) return
      saved = openSaved
      verdictFilter = ''
      phase = 'idle'
      selected = -1
      showPath(reportPath, opened.path)
      showPath(rootPath, opened.root)
      if (!saved) void loadOptions()
    })
}
openRoot.onclick = () =>
  choose(async () => showPath(rootPath, await api.openRoot()))
exportFormat.onchange = () => {
  const format = exportFormat.value
  exportFormat.value = ''
  if (format === 'csv' || format === 'json') void choose(() => api.save(format))
}

agent.onchange = () => {
  localStorage.setItem('agent', agent.value)
  void loadOptions()
}
model.onchange = () => {
  localStorage.setItem(`model:${agent.value}`, model.value)
  void loadOptions()
}
effort.onchange = () =>
  localStorage.setItem(`effort:${agent.value}:${model.value}`, effort.value)
for (const chip of chips) {
  chip.onclick = () => {
    verdictFilter = chip.dataset.verdict!
    schedulePaint()
  }
}
headers.forEach((header, index) => {
  const button = header.querySelector('button')
  if (!button || !columns[index]) return
  button.onclick = () => {
    direction = sortColumn === index ? -direction : 1
    headers[sortColumn]?.removeAttribute('aria-sort')
    sortColumn = index
    header.setAttribute(
      'aria-sort',
      direction === 1 ? 'ascending' : 'descending',
    )
    schedulePaint()
  }
})

table.onclick = (event) => {
  const index = (event.target as Element).closest('tr')?.dataset.index
  if (index === undefined) return
  select(Number(index), false)
}
table.addEventListener('focusin', (event) => {
  const index = (event.target as Element).closest('tr')?.dataset.index
  if (index === undefined || Number(index) === selected) return
  selected = Number(index)
  schedulePaint()
})
table.onkeydown = (event) => {
  if (
    !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) ||
    !visible.length
  )
    return
  event.preventDefault()
  const at = visible.indexOf(selected)
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? visible.length - 1
        : event.key === 'ArrowDown'
          ? at < 0
            ? 0
            : Math.min(at + 1, visible.length - 1)
          : at < 0
            ? visible.length - 1
            : Math.max(at - 1, 0)
  select(visible[next], true)
}

api.onUpdate((update) => {
  if ('snapshot' in update) {
    const state = update.snapshot
    rows = state.rows
    saved = state.saved
    busy = state.running
    showElapsed(state.settings ? state.elapsedMs : undefined, busy)
    phase = busy
      ? 'running'
      : state.settings && !state.error
        ? 'finished'
        : 'idle'
    showPath(reportPath, state.path)
    showPath(rootPath, state.root)
    usageOutput.textContent = state.usage
    if (state.settings) {
      maxLevel.value = String(state.settings.maxLevel)
      concurrency.value = String(state.settings.concurrency)
      if (busy) {
        agent.value = state.settings.agent
        russian.checked = state.settings.russian
        for (const [select, value] of [
          [model, state.settings.model],
          [effort, state.settings.effort],
        ] as const)
          select.replaceChildren(new Option(value || 'Not selected', value))
      }
    }
    if (state.path && !saved && !busy) void loadOptions()
    error.textContent = state.error ?? ''
    if (state.estimate) showEstimate(state.estimate)
    controls()
    schedulePaint()
    return
  }
  if ('started' in update) return showElapsed(0, true)
  if ('finished' in update) {
    showElapsed(update.elapsedMs)
    busy = false
    phase = update.error ? 'idle' : 'finished'
    if (estimateDialog.open) estimateDialog.close('cancel')
    if (!optionsReady) void loadOptions()
    error.textContent = update.error ?? ''
    controls()
    schedulePaint()
    return
  }
  if ('estimate' in update) return showEstimate(update.estimate)
  if ('usage' in update) {
    usageOutput.textContent = update.usage
    return
  }
  if ('rows' in update) {
    if (update.resetTimer) showElapsed()
    rows = update.rows
    selected = -1
  } else {
    rows[update.index] = update.row
  }
  schedulePaint()
})

start.onclick = async () => {
  if (!concurrency.validity.valid) {
    byId('advanced').setAttribute('open', '')
    concurrency.reportValidity()
    return
  }
  byId('advanced').removeAttribute('open')
  busy = true
  phase = 'running'
  selected = -1
  controls()
  await action(async () => {
    try {
      await api.start({
        agent: agent.value,
        model: model.value,
        effort: effort.value,
        concurrency: concurrency.valueAsNumber,
        maxLevel: Number(maxLevel.value),
        russian: russian.checked,
      })
    } catch (error) {
      busy = false
      phase = 'idle'
      controls()
      schedulePaint()
      throw error
    }
  })
}
stopButton.onclick = () => api.stop()

const applyTheme = (dark: boolean) => {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}
applyTheme(
  (localStorage.getItem('theme') ??
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) ===
    'dark',
)
api.onTheme(() => {
  const dark = document.documentElement.dataset.theme !== 'dark'
  localStorage.setItem('theme', dark ? 'dark' : 'light')
  applyTheme(dark)
})

async function loadOptions() {
  const provider = agent.value
  const selectedModel =
    localStorage.getItem(`model:${provider}`) ??
    (provider === 'opencode' ? legacyModel : '')
  const request = ++optionRequest
  optionsReady = false
  model.replaceChildren(new Option('Not selected', ''))
  effort.replaceChildren(new Option('Not selected', ''))
  error.textContent = ''
  controls()
  try {
    const options = await api.options(agent.value, selectedModel)
    if (request !== optionRequest || !options) return
    const { models, efforts } = options
    model.replaceChildren(
      new Option('Not selected', ''),
      ...models.map(({ name, value }) => new Option(name, value)),
    )
    if (models.some(({ value }) => value === selectedModel))
      model.value = selectedModel
    effort.replaceChildren(
      new Option('Not selected', ''),
      ...efforts.map(({ name, value }) => new Option(name, value)),
    )
    const preference =
      localStorage.getItem(`effort:${provider}:${model.value}`) ??
      (provider === 'opencode'
        ? (localStorage.getItem(`effort:${model.value}`) ??
          (model.value === legacyModel ? legacyEffort : ''))
        : '')
    if (efforts.some(({ value }) => value === preference))
      effort.value = preference!
    optionsReady = true
  } catch (failure) {
    if (request === optionRequest && !saved)
      error.textContent =
        failure instanceof Error ? failure.message : String(failure)
  } finally {
    if (request === optionRequest) controls()
  }
}
