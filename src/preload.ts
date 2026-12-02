import { contextBridge, ipcRenderer } from 'electron'
import type { Choice } from './acp.ts'
import type { Row } from './reports.ts'
import type { RunEstimate } from './triage.ts'

export type { RunEstimate }

export type RunSettings = {
  agent: string
  model: string
  effort: string
  maxLevel: number
  concurrency: number
  russian: boolean
}

export type RunUpdate =
  | {
      snapshot: {
        path?: string
        root?: string
        saved: boolean
        rows: Row[]
        usage: string
        settings?: RunSettings
        running: boolean
        elapsedMs: number
        estimate?: RunEstimate
        error?: string
      }
    }
  | { started: true }
  | { finished: true; elapsedMs: number; error?: string }
  | { estimate: RunEstimate }
  | { rows: Row[]; resetTimer?: boolean }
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
  start: (settings: RunSettings) => Promise<void>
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
  start: (settings) => ipcRenderer.invoke('start', settings),
  answerEstimate: (accepted) => ipcRenderer.send('estimate-answer', accepted),
  stop: () => ipcRenderer.send('stop'),
  onUpdate: (listener) => {
    ipcRenderer.on('update', (_event, update: RunUpdate) => listener(update))
    ipcRenderer.send('ready')
  },
  save: (format) => ipcRenderer.invoke('save', format),
} satisfies TriageApi)
