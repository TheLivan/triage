import {
  execFile,
  spawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import {
  parseGoQuota,
  triageInstructions,
  withTriageInstructions,
  type AnswerRequest,
} from './triage.ts'

const commands = {
  codex: {
    binary: 'codex-acp',
    args: [],
    login: 'codex login',
    install: 'npm install -g @agentclientprotocol/codex-acp',
    modes: ['read-only', 'permission-profile::read-only'],
  },
  cursor: {
    binary: 'agent',
    args: ['acp'],
    login: 'agent login',
    install: 'install Cursor CLI',
    modes: ['normal', 'ask', 'plan'],
  },
  opencode: {
    binary: 'opencode',
    args: ['acp'],
    login: 'opencode auth login',
    install: 'install OpenCode',
    modes: [],
  },
  kimi: {
    binary: 'kimi',
    args: ['acp'],
    login: 'open kimi and sign in with /login',
    install: 'install Kimi CLI',
    modes: ['plan'],
  },
}

type Agent = keyof typeof commands
type Message = Record<string, unknown>
export type Choice = { value: string; name: string }
type Config = {
  id: string
  category: string
  current: string
  options: Choice[]
}
type Session = {
  configs: Config[]
  text: string
  cancelled: boolean
  turn?: 'active' | 'finished'
  cost?: number
}

const limit = 4 * 1024 * 1024
const controlReserve = 64 * 1024
const setupTimeout = 15_000
const cancelTimeout = 1_000
const exitDrainTimeout = 50
const object = (value: unknown): Message =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Message)
    : {}
const list = (value: unknown): Message[] =>
  Array.isArray(value) ? value.map(object) : []
const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined
const timeoutError = (method: string) =>
  Object.assign(new Error(`ACP request timed out: ${method}.`), {
    name: 'TimeoutError',
  })

function configs(value: unknown): Config[] {
  return list(value).flatMap(
    ({ id, category, currentValue, options, type }) => {
      if (
        typeof id !== 'string' ||
        typeof currentValue !== 'string' ||
        type !== 'select'
      )
        return []
      return [
        {
          id,
          category:
            typeof category === 'string'
              ? category
              : id === 'effort' ||
                  id === 'variant' ||
                  id === 'thinking' ||
                  id === 'reasoning_effort'
                ? 'thought_level'
                : id,
          current: currentValue,
          options: list(options)
            .flatMap((item) =>
              Array.isArray(item.options) ? list(item.options) : [item],
            )
            .flatMap(({ value, name }) =>
              typeof value === 'string' && value
                ? [{ value, name: typeof name === 'string' ? name : value }]
                : [],
            ),
        },
      ]
    },
  )
}

async function windowsOpenCode(): Promise<string | undefined> {
  for (const entry of (process.env.PATH ?? '').split(';')) {
    const dir = entry.replace(/^"(.*)"$/, '$1')
    if (!isAbsolute(dir)) continue
    for (const binary of [
      join(dir, 'opencode.exe'),
      join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'),
    ]) {
      if ((await stat(binary).catch(() => undefined))?.isFile()) return binary
    }
  }
}

async function agentBinary(agent: Agent) {
  const variable = `TRIAGE_${agent.toUpperCase()}_BIN`
  const override = process.env[variable]
  if (override && !isAbsolute(override))
    throw new Error(`${variable} must be an absolute path.`)
  return (
    override ||
    (agent === 'opencode' &&
      process.platform === 'win32' &&
      (await windowsOpenCode())) ||
    commands[agent].binary
  )
}

export async function opencodeGoQuota(signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  try {
    const binary = await agentBinary('opencode')
    const cwd = await realpath(tmpdir())
    deadline.throwIfAborted()
    const { stdout } = await promisify(execFile)(
      binary,
      ['api', '--standalone', 'experimental.usage.limits'],
      {
        cwd,
        env: { ...process.env, PWD: cwd },
        signal: deadline,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
    )
    return parseGoQuota(JSON.parse(stdout))
  } catch {
    return {}
  }
}

export async function connectAgent(agent: string, signal: AbortSignal) {
  if (typeof agent !== 'string' || !Object.hasOwn(commands, agent))
    throw new Error('Choose an available ACP agent.')
  const command = commands[agent as Agent]
  const variable = `TRIAGE_${agent.toUpperCase()}_BIN`
  const binary = await agentBinary(agent as Agent)
  const env = { ...process.env }
  if (agent === 'codex') env.INITIAL_AGENT_MODE = 'read-only'
  if (agent === 'opencode')
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      default_agent: 'triage',
      agent: {
        triage: {
          mode: 'primary',
          description: 'PVS-Studio warning triage',
          prompt: triageInstructions,
          tools: { '*': false },
        },
      },
      permission: { '*': 'deny' },
    })
  const directory = await mkdtemp(join(tmpdir(), 'triage-acp-'))
  try {
    const cwd = await realpath(directory)
    signal.throwIfAborted()
    const child = spawn(binary, command.args, {
      cwd,
      env: { ...env, PWD: cwd },
      shell: false,
      windowsHide: true,
    })
    const client = new AcpClient(
      child,
      cwd,
      `Run ${command.login} in a terminal.`,
      `${command.binary} was not found. To set it up, ${command.install}, then add the binary to PATH or set ${variable} to its absolute path.`,
      command.modes,
      directory,
      agent === 'cursor' ? 'cursor_login' : undefined,
      agent === 'opencode' ? (prompt) => prompt : withTriageInstructions,
    )
    try {
      await client.initialize(signal)
      return client
    } catch (error) {
      client.close()
      throw error
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

export class AcpClient {
  private supportsClose = false
  private nextId = 0
  private failure?: Error
  private pending = new Map<
    number,
    (error: Error | undefined, result?: Message) => void
  >()
  private sessions = new Map<string, Session>()
  private watchedSignals = new WeakSet<AbortSignal>()
  private stopping?: ReturnType<typeof setTimeout>

  private child: ChildProcessWithoutNullStreams
  private cwd: string
  private login: string
  private modes: string[]
  private authMethod?: string
  private preparePrompt: (prompt: string) => string

  constructor(
    child: ChildProcessWithoutNullStreams,
    cwd: string,
    login = '',
    missing = 'ACP binary was not found.',
    modes: string[] = [],
    directory?: string,
    authMethod?: string,
    preparePrompt = withTriageInstructions,
  ) {
    this.child = child
    this.cwd = cwd
    this.login = login
    this.modes = modes
    this.authMethod = authMethod
    this.preparePrompt = preparePrompt
    const decoder = new StringDecoder('utf8')
    let line = ''
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-1000)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      const lines = decoder.write(chunk).split('\n')
      for (const [index, part] of lines.entries()) {
        line += part
        if (Buffer.byteLength(line) > limit)
          return this.close(
            new Error('ACP output line exceeded the size limit.'),
          )
        if (index === lines.length - 1) break
        try {
          if (line.trim()) this.receive(object(JSON.parse(line)))
        } catch {
          return this.close(new Error('Invalid ACP JSON-RPC output.'))
        }
        line = ''
      }
    })
    child.on('error', (error: NodeJS.ErrnoException) =>
      this.close(new Error(error.code === 'ENOENT' ? missing : error.message)),
    )
    child.stdin.on('error', (error) => this.close(error))
    child.stdout.on('error', (error) => this.close(error))
    let exitFailure: Error | undefined
    let exitTimer: ReturnType<typeof setTimeout> | undefined
    child.on('exit', (code, signal) => {
      exitFailure = new Error(
        `ACP process exited (${code ?? signal}). ${stderr.trim()}`.trim(),
      )
      if (!this.failure) {
        // Descendants can hold the pipes open after the ACP process exits.
        exitTimer = setTimeout(() => this.close(exitFailure), exitDrainTimeout)
      }
    })
    child.stdout.once('end', () =>
      this.close(
        exitFailure ?? new Error(`ACP stdout closed. ${stderr.trim()}`.trim()),
      ),
    )
    child.on('close', () => {
      clearTimeout(exitTimer)
      this.close(exitFailure)
      if (directory)
        void rm(directory, { recursive: true, force: true }).catch(() => {})
    })
  }

  close(error = new Error('ACP transport closed.')) {
    if (this.failure) return
    this.failure = error
    clearTimeout(this.stopping)
    for (const finish of this.pending.values()) finish(error)
    if (this.child.exitCode === null && this.child.signalCode === null)
      this.child.kill('SIGKILL')
    this.child.stdin.destroy()
    this.child.stdout.destroy()
    this.child.stderr.destroy()
  }

  stop() {
    if (this.failure || this.stopping) return
    for (const [sessionId, session] of this.sessions)
      this.cancel(sessionId, session)
    this.stopping = setTimeout(() => this.close(), cancelTimeout)
  }

  private send(message: Message, isRequest = false) {
    if (this.failure) return
    const line = JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
    const size = Buffer.byteLength(line)
    if (size > limit) throw new Error('ACP message exceeded the size limit.')
    const queueLimit = isRequest ? limit : limit + controlReserve
    if (size + this.child.stdin.writableLength > queueLimit) {
      const error = new Error('ACP input buffer exceeded the size limit.')
      if (isRequest) throw error
      this.close(error)
      return
    }
    this.child.stdin.write(line)
  }

  private receive(message: Message) {
    if (this.failure) return
    if (message.jsonrpc !== '2.0') throw new Error()
    const { id, method } = message
    if (typeof method === 'string') {
      if (typeof id === 'number' || typeof id === 'string' || id === null) {
        this.send(
          method === 'session/request_permission'
            ? { id, result: { outcome: { outcome: 'cancelled' } } }
            : { id, error: { code: -32601, message: 'Method not found' } },
        )
      } else if (method === 'session/update') {
        const { sessionId, update } = object(message.params)
        if (typeof sessionId === 'string')
          this.update(sessionId, object(update))
      }
      return
    }
    if (typeof id !== 'number' && typeof id !== 'string' && id !== null)
      throw new Error()
    const hasError = Object.hasOwn(message, 'error')
    if (hasError === Object.hasOwn(message, 'result')) throw new Error()
    if (typeof id !== 'number') return
    if (hasError) {
      const { code, message: detail, data } = object(message.error)
      if (typeof code !== 'number' || typeof detail !== 'string')
        throw new Error()
      const auth =
        code === -32000 ||
        object(data).code === 'auth_required' ||
        /auth_required|cursor_login/i.test(detail)
      this.pending.get(id)?.(
        Object.assign(
          new Error(
            auth && this.login
              ? `Authentication required. ${this.login}`
              : detail.slice(0, 500),
          ),
          { code },
        ),
      )
      return
    }
    this.pending.get(id)?.(undefined, object(message.result))
  }

  private update(id: string, update: Message) {
    const session = this.sessions.get(id)
    if (!session || session.cancelled || session.turn === 'finished') return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (session.turn !== 'active') break
        const { type, text } = object(update.content)
        if (type === 'text' && typeof text === 'string') {
          session.text += text
          if (Buffer.byteLength(session.text) > limit)
            this.close(new Error('ACP response exceeded the size limit.'))
        }
        break
      }
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) {
          session.configs = configs(update.configOptions)
        }
        break
      case 'usage_update': {
        if (session.turn !== 'active') break
        const cost = object(update.cost)
        if (cost.currency === 'USD')
          session.cost = number(cost.amount) ?? session.cost
        break
      }
    }
  }

  private call(
    method: string,
    params: Message,
    {
      timeout = setupTimeout,
      onTimeout,
      onResult,
    }: {
      timeout?: number
      onTimeout?: () => void
      onResult?: (result: Message) => void
    } = {},
  ): Promise<Message> {
    if (this.failure) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      let expired: Error | undefined
      const finish = (error: Error | undefined, result: Message = {}) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (error || expired) {
          reject(error ?? expired)
          return
        }
        try {
          onResult?.(result)
          resolve(result)
        } catch (error) {
          reject(error)
        }
      }
      let timer = setTimeout(() => {
        expired = timeoutError(method)
        if (!onTimeout) return finish(expired)
        timer = setTimeout(
          () =>
            this.close(new Error('Agent did not finish the cancelled prompt.')),
          cancelTimeout,
        )
        onTimeout()
      }, timeout)
      this.pending.set(id, finish)
      try {
        this.send({ id, method, params }, true)
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async initialize(signal: AbortSignal) {
    signal.throwIfAborted()
    const abort = () => this.close()
    signal.addEventListener('abort', abort, { once: true })
    try {
      const result = await this.call('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'triage-report', version: '0.0.1' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      })
      if (result.protocolVersion !== 1)
        throw new Error('Agent does not support ACP v1.')
      const { close } = object(
        object(result.agentCapabilities).sessionCapabilities,
      )
      this.supportsClose =
        !!close && typeof close === 'object' && !Array.isArray(close)
      signal.throwIfAborted()
      if (
        this.authMethod &&
        list(result.authMethods).some(({ id }) => id === this.authMethod)
      ) {
        try {
          await this.call('authenticate', { methodId: this.authMethod })
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof Error && error.message.endsWith(this.login))
            throw error
          throw new Error(`ACP authentication failed. ${this.login}`, {
            cause: error,
          })
        }
      }
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private async withSession<T>(
    signal: AbortSignal,
    work: (sessionId: string, session: Session) => Promise<T>,
  ) {
    signal.throwIfAborted()
    const session: Session = { configs: [], text: '', cancelled: false }
    const result = await this.call(
      'session/new',
      { cwd: this.cwd, mcpServers: [] },
      {
        onResult: ({ sessionId, configOptions }) => {
          if (
            typeof sessionId !== 'string' ||
            !sessionId ||
            this.sessions.has(sessionId)
          )
            throw new Error('Invalid ACP session ID.')
          session.configs = configs(configOptions)
          this.sessions.set(sessionId, session)
        },
      },
    )
    const sessionId = result.sessionId as string
    try {
      signal.throwIfAborted()
      const option = session.configs.find(({ category }) => category === 'mode')
      const mode = this.modes.find((mode) =>
        option?.options.some(({ value }) => value === mode),
      )
      if (mode) await this.configure(sessionId, session, 'mode', mode)
      else {
        const legacy = object(result.modes)
        const modeId = this.modes.find((mode) =>
          list(legacy.availableModes).some(({ id }) => id === mode),
        )
        if (modeId && legacy.currentModeId !== modeId)
          await this.call('session/set_mode', { sessionId, modeId })
      }
      signal.throwIfAborted()
      return await work(sessionId, session)
    } finally {
      this.sessions.delete(sessionId)
      if (this.supportsClose && !signal.aborted && !this.failure) {
        try {
          await this.call('session/close', { sessionId })
        } catch (error) {
          if (object(error).code !== -32002)
            this.close(
              new Error('Could not release ACP session.', { cause: error }),
            )
        }
      }
    }
  }

  private async configure(
    sessionId: string,
    session: Session,
    category: string,
    value: string,
  ) {
    if (!value) return
    const option = session.configs.find(
      (option) => option.category === category,
    )
    if (!option?.options.some((choice) => choice.value === value))
      throw new Error(`ACP ${category} option is unavailable: ${value}.`)
    if (option.current === value) return
    await this.call(
      'session/set_config_option',
      { sessionId, configId: option.id, value },
      {
        onResult: ({ configOptions }) => {
          if (Array.isArray(configOptions))
            session.configs = configs(configOptions)
        },
      },
    )
    if (
      session.configs.find((option) => option.category === category)
        ?.current !== value
    )
      throw new Error(`Agent did not apply the ACP ${category} option.`)
  }

  async codexQuota(signal: AbortSignal) {
    const close = () => this.close()
    signal.addEventListener('abort', close, { once: true })
    try {
      return await this.withSession(signal, async (sessionId, session) => {
        session.turn = 'active'
        const result = await this.call(
          'session/prompt',
          {
            sessionId,
            prompt: [{ type: 'text', text: '/status' }],
          },
          {
            onResult: () => {
              session.turn = 'finished'
            },
          },
        )
        if (result.stopReason !== 'end_turn') return []
        const limits: { label: string; left: number }[] = []
        for (const line of session.text.split('\n')) {
          const match =
            /^\*\*([^*\r\n]{0,60}(?:5h limit|weekly limit|individual spend limit)):\*\* (\d{1,3})% left\b/i.exec(
              line.trim(),
            )
          if (match && Number(match[2]) <= 100)
            limits.push({ label: match[1], left: Number(match[2]) })
        }
        return limits
      })
    } finally {
      signal.removeEventListener('abort', close)
      this.close()
    }
  }

  options(model: string, signal: AbortSignal) {
    return this.withSession(signal, async (id, session) => {
      const models = session.configs.find(
        ({ category }) => category === 'model',
      )
      if (models?.options.some(({ value }) => value === model))
        await this.configure(id, session, 'model', model)
      return {
        models:
          session.configs.find(({ category }) => category === 'model')
            ?.options ?? [],
        efforts:
          session.configs.find(({ category }) => category === 'thought_level')
            ?.options ?? [],
      }
    })
  }

  private cancel(sessionId: string, session: Session) {
    if (session.cancelled || session.turn === 'finished') return
    session.cancelled = true
    this.send({ method: 'session/cancel', params: { sessionId } })
  }

  request(
    model: string,
    effort: string,
    onPromptUsage: (
      cost: number | undefined,
      tokensReported: boolean,
      currentModel: string,
    ) => void,
  ): AnswerRequest {
    return (prompt, signal, onUsage, timeout = 60_000) => {
      if (!signal.aborted && !this.watchedSignals.has(signal)) {
        this.watchedSignals.add(signal)
        signal.addEventListener('abort', () => this.stop(), { once: true })
      }
      return this.withSession(signal, async (sessionId, session) => {
        await this.configure(sessionId, session, 'model', model)
        signal.throwIfAborted()
        await this.configure(sessionId, session, 'thought_level', effort)
        signal.throwIfAborted()
        let tokensReported = false
        session.turn = 'active'
        try {
          const result = await this.call(
            'session/prompt',
            {
              sessionId,
              prompt: [{ type: 'text', text: this.preparePrompt(prompt) }],
            },
            {
              timeout,
              onTimeout: () => this.cancel(sessionId, session),
              onResult: () => {
                session.turn = 'finished'
              },
            },
          )
          const usage = object(result.usage)
          const input = number(usage.inputTokens)
          const output = number(usage.outputTokens)
          if (input !== undefined && output !== undefined) {
            tokensReported = true
            onUsage({ input, output, cacheRead: 0, cacheWrite: 0 })
          }
          signal.throwIfAborted()
          if (result.stopReason !== 'end_turn')
            throw new Error(
              `ACP prompt did not finish: ${String(result.stopReason)}.`,
            )
          return session.text
        } finally {
          onPromptUsage(
            session.cost,
            tokensReported,
            session.configs.find(({ category }) => category === 'model')
              ?.current ?? model,
          )
        }
      })
    }
  }
}
