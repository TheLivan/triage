import { execFile, spawn } from 'node:child_process'
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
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
export type AgentLaunch = {
  binary: string
  args: string[]
  env?: Record<string, string>
}

const cursorVersion =
  /^(\d{4})\.(\d{1,2})\.(\d{1,2})(?:-(\d{2})-(\d{2})-(\d{2}))?-[a-f0-9]+$/i

const isFile = async (path: string) =>
  Boolean((await stat(path).catch(() => undefined))?.isFile())

function nodeLaunch(
  script: string,
  args: string[],
  nodePath?: string,
): AgentLaunch {
  return nodePath
    ? { binary: nodePath, args: [script, ...args] }
    : {
        binary: process.execPath,
        args: [script, ...args],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      }
}

function pathDirs(pathEnv: string | undefined) {
  const dirs: string[] = []
  for (const entry of (pathEnv ?? '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1')
    if (dir && isAbsolute(dir)) dirs.push(dir)
  }
  return dirs
}

async function resolveCmdShim(
  cmdPath: string,
  args: string[],
): Promise<AgentLaunch | undefined> {
  const info = await stat(cmdPath).catch(() => undefined)
  if (!info?.isFile() || info.size > 32 * 1024) return
  const text = await readFile(cmdPath, 'utf8').catch(() => '')
  const dir = dirname(cmdPath)
  // Package manager .cmd shims invoke the real entry relative to %dp0% or %~dp0.
  for (const match of text.matchAll(
    /"%(?:dp0%|~dp0)[\\/]?([^"\r\n]+\.(?:c|m)?js)"/gi,
  )) {
    const target = resolve(dir, ...match[1].split(/[\\/]+/))
    if (await isFile(target)) return nodeLaunch(target, args)
  }
  for (const match of text.matchAll(
    /"%(?:dp0%|~dp0)[\\/]?([^"\r\n]+\.exe)"/gi,
  )) {
    const parts = match[1].split(/[\\/]+/)
    if (/^node\.exe$/i.test(parts.at(-1) ?? '')) continue
    const target = resolve(dir, ...parts)
    if (await isFile(target)) return { binary: target, args }
  }
}

function compareVersion(a: number[], b: number[]) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return b[i] - a[i]
  }
  return 0
}

async function windowsCursorDir(
  dir: string,
  args: string[],
): Promise<AgentLaunch | undefined> {
  const directScript = join(dir, 'index.js')
  const directNode = join(dir, 'node.exe')
  if ((await isFile(directNode)) && (await isFile(directScript)))
    return nodeLaunch(directScript, args, directNode)
  const versionsDir = join(dir, 'versions')
  const entries = await readdir(versionsDir, { withFileTypes: true }).catch(
    () => [],
  )
  const versions = entries
    .flatMap((entry) => {
      if (!entry.isDirectory()) return []
      const match = cursorVersion.exec(entry.name)
      if (!match) return []
      return [
        {
          name: entry.name,
          key: [
            Number(match[1]),
            Number(match[2]),
            Number(match[3]),
            Number(match[4] ?? 0),
            Number(match[5] ?? 0),
            Number(match[6] ?? 0),
          ],
        },
      ]
    })
    .sort((a, b) => compareVersion(a.key, b.key))
  for (const { name } of versions) {
    const versionDir = join(versionsDir, name)
    const script = join(versionDir, 'index.js')
    if (!(await isFile(script))) continue
    const node = join(versionDir, 'node.exe')
    return nodeLaunch(script, args, (await isFile(node)) ? node : undefined)
  }
}

async function windowsAgentLaunch(
  agent: Agent,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<AgentLaunch | undefined> {
  const dirs = pathDirs(env.PATH ?? env.Path)
  if (agent === 'opencode') {
    for (const dir of dirs) {
      for (const binary of [
        join(dir, 'opencode.exe'),
        join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'),
      ]) {
        if (await isFile(binary)) return { binary, args }
      }
      const shim = await resolveCmdShim(join(dir, 'opencode.cmd'), args)
      if (shim) return shim
    }
    return
  }
  if (agent === 'codex') {
    for (const dir of dirs) {
      const exe = join(dir, 'codex-acp.exe')
      if (await isFile(exe)) return { binary: exe, args }
      const shim = await resolveCmdShim(join(dir, 'codex-acp.cmd'), args)
      if (shim) return shim
      const script = join(
        dir,
        'node_modules',
        '@agentclientprotocol',
        'codex-acp',
        'dist',
        'index.js',
      )
      if (await isFile(script)) return nodeLaunch(script, args)
    }
    return
  }
  if (agent === 'cursor') {
    const localAppData = env.LOCALAPPDATA ?? env.LocalAppData
    const defaultDir =
      localAppData && isAbsolute(localAppData)
        ? join(localAppData, 'cursor-agent')
        : undefined
    const candidates = defaultDir ? [...dirs, defaultDir] : dirs
    const seen = new Set<string>()
    for (const dir of candidates) {
      const key = dir.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      const exe = join(dir, 'agent.exe')
      if (await isFile(exe)) return { binary: exe, args }
      const hasLauncher =
        dir === defaultDir ||
        (
          await Promise.all(
            [
              'agent.cmd',
              'agent.ps1',
              'cursor-agent.cmd',
              'cursor-agent.ps1',
            ].map((name) => isFile(join(dir, name))),
          )
        ).some(Boolean)
      if (!hasLauncher) continue
      const resolved = await windowsCursorDir(dir, args)
      if (resolved) return resolved
    }
  }
}

export async function resolveAgentLaunch(
  agent: Agent,
  args: string[] = commands[agent].args,
  {
    platform = process.platform,
    env = process.env,
  }: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Promise<AgentLaunch> {
  const variable = `TRIAGE_${agent.toUpperCase()}_BIN`
  const override = env[variable]
  if (override && !isAbsolute(override))
    throw new Error(`${variable} must be an absolute path.`)
  if (override) {
    if (platform !== 'win32') return { binary: override, args }
    const ext = extname(override).toLowerCase()
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      const siblingNode =
        agent === 'cursor' ? join(dirname(override), 'node.exe') : undefined
      return nodeLaunch(
        override,
        args,
        siblingNode && (await isFile(siblingNode)) ? siblingNode : undefined,
      )
    }
    if (ext === '.cmd' || ext === '.bat' || ext === '.ps1') {
      const dir = dirname(override)
      if (agent === 'cursor') {
        const cursor = await windowsCursorDir(dir, args)
        if (cursor) return cursor
      }
      if (ext === '.cmd' || ext === '.bat') {
        const shim = await resolveCmdShim(override, args)
        if (shim) return shim
      }
      if (agent === 'codex') {
        const script = join(
          dir,
          'node_modules',
          '@agentclientprotocol',
          'codex-acp',
          'dist',
          'index.js',
        )
        if (await isFile(script)) return nodeLaunch(script, args)
      }
      if (agent === 'opencode') {
        const exe = join(
          dir,
          'node_modules',
          '@opencode',
          'cli',
          'bin',
          'opencode.exe',
        )
        if (await isFile(exe)) return { binary: exe, args }
      }
      throw new Error(
        `${variable} points to a Windows script (${override}) whose target could not be located. Point ${variable} to the executable or JS entry point.`,
      )
    }
    return { binary: override, args }
  }
  if (platform === 'win32') {
    const resolved = await windowsAgentLaunch(agent, args, env)
    if (resolved) return resolved
  }
  return { binary: commands[agent].binary, args }
}

export async function opencodeGoQuota(signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  try {
    const launch = await resolveAgentLaunch('opencode', [
      'api',
      '--standalone',
      'experimental.usage.limits',
    ])
    const cwd = await realpath(tmpdir())
    deadline.throwIfAborted()
    const { stdout } = await promisify(execFile)(launch.binary, launch.args, {
      cwd,
      env: { ...process.env, ...launch.env, PWD: cwd },
      signal: deadline,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    })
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
  const launch = await resolveAgentLaunch(agent as Agent, command.args)
  const env: NodeJS.ProcessEnv = { ...process.env, ...launch.env }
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
    const child = spawn(launch.binary, launch.args, {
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
