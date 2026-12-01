import { execFile, spawn } from 'node:child_process'
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { AcpClient } from './acp.ts'
import { parseGoQuota } from './usage.ts'
import { triageInstructions, withTriageInstructions } from './prompts.ts'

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
