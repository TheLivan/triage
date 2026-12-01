import { contextBridge, ipcRenderer } from 'electron'
import type { Choice } from './acp.ts'
import type { Row, Usage } from './triage.ts'

export type RunEstimate = {
  billed: number
  total: number
  tokens?: Usage
  cost?: number
  partialCost?: boolean
  partialTokens?: boolean
  provider?: 'OpenCode Go' | 'Codex'
  limits: { label: string; left: number; estimate?: string }[]
}

export type RunUpdate =
  | { estimate: RunEstimate }
  | { rows: Row[] }
  | { index: number; row: Row }
  | { usage: string }

export type TriageApi = {
  openReport: (
    saved: boolean,
  ) => Promise<{ path: string; root?: string } | undefined>
  context: (index: number) => Promise<string | undefined>
  onTheme: (listener: () => void) => void
  openRoot: () => Promise<string | undefined>
  options: (
    agent: string,
    model: string,
  ) => Promise<{ models: Choice[]; efforts: Choice[] } | undefined>
  start: (
    agent: string,
    model: string,
    effort: string,
    concurrency: number,
    maxLevel: number,
  ) => Promise<void>
  answerEstimate: (accepted: boolean) => void
  stop: () => void
  onUpdate: (listener: (update: RunUpdate) => void) => void
  save: (format: 'csv' | 'json') => Promise<void>
}

contextBridge.exposeInMainWorld('triage', {
  openReport: (saved) => ipcRenderer.invoke('open-report', saved),
  context: (index) => ipcRenderer.invoke('context', index),
  onTheme: (listener) => {
    ipcRenderer.on('toggle-theme', () => listener())
  },
  openRoot: () => ipcRenderer.invoke('open-root'),
  options: (agent, model) => ipcRenderer.invoke('options', agent, model),
  start: (agent, model, effort, concurrency, maxLevel) =>
    ipcRenderer.invoke('start', agent, model, effort, concurrency, maxLevel),
  answerEstimate: (accepted) => ipcRenderer.send('estimate-answer', accepted),
  stop: () => ipcRenderer.send('stop'),
  onUpdate: (listener) => {
    ipcRenderer.on('update', (_event, update: RunUpdate) => listener(update))
  },
  save: (format) => ipcRenderer.invoke('save', format),
} satisfies TriageApi)
