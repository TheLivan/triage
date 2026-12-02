import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { AcpClient } from '../src/acp.ts'
import { connectAgent } from '../src/agents.ts'
import { withTriageInstructions } from '../src/prompts.ts'
import { triage } from '../src/triage.ts'
import { goQuotaRows, parseGoQuota, usageText } from '../src/usage.ts'

const fixture = String.raw`
const assert = require('node:assert/strict')
const lines = require('node:readline').createInterface({ input: process.stdin })
const frame = (message) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
const send = (message) => process.stdout.write(frame(message))
const result = (id, result) => send({ id, result })
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } })
const chunk = (sessionId, text) => ({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
const text = (id, value) => send(chunk(id, value))
const cost = (id, amount) => update(id, { sessionUpdate: 'usage_update', cost: { currency: 'USD', amount } })
const config = (id, category, currentValue, values) => ({
  id, category, currentValue, type: 'select', options: values.map((value) => ({ value, name: value })),
})
const model = (value) => config('model-id', 'model', value, ['fast', 'slow'])
const effort = (value) => config('effort-id', 'thought_level', value, ['low', 'high'])
let next = 0
const prompts = new Map()
let permissions = 0
let lastClosed = 0
lines.on('line', (line) => {
  const { id, method, params, result: response, error } = JSON.parse(line)
  switch (method) {
    case 'initialize':
      assert.equal(params.protocolVersion, 1)
      assert.equal(params.clientCapabilities.terminal, false)
      assert.deepEqual(params.clientCapabilities.fs, { readTextFile: false, writeTextFile: false })
      result(id, { protocolVersion: 1, agentCapabilities: process.argv[1] === 'close' ? { sessionCapabilities: { close: {} } } : {}, authMethods: process.argv[1] === 'cursor' ? [{ id: 'cursor_login' }] : [] })
      break
    case 'authenticate':
      assert.equal(params.methodId, 'cursor_login')
      send({ id, error: { code: -32000, message: 'auth_required' } })
      break
    case 'session/close':
      assert.equal(process.argv[1], 'close')
      assert.equal(params.sessionId, String(++lastClosed))
      if (lastClosed === 1) send({ id, error: { code: -32002, message: 'Unknown session' } })
      else result(id, {})
      break
    case 'session/new':
      if (process.argv[1] === 'close') assert.equal(next, lastClosed)
      assert.deepEqual(params.mcpServers, [])
      if (['slow-cancel', 'slow-status'].includes(process.argv[1])) assert.equal(prompts.size, 0)
      if (process.argv[1] === 'paused-stdin' && next === 1) {
        lines.pause()
        const control = (message) => {
          if (message === 'permission') {
            send({ id: 'reserve-permission', method: 'session/request_permission', params: { sessionId: '2' } })
          } else {
            process.off('message', control)
            lines.resume()
          }
        }
        process.on('message', control)
      }
      if (process.argv[1] === 'early-config') {
        const sessionId = String(++next)
        process.stdout.write(
          frame({ id, result: { sessionId, configOptions: [] } }) +
          frame({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: [model('fast')] } } })
        )
        break
      }
      if (process.argv[1] === 'pre-turn-notice') {
        const sessionId = String(++next)
        process.stdout.write(
          frame({ id, result: { sessionId } }) +
          frame(chunk(sessionId, 'prior notice')) +
          frame({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', cost: { amount: 99, currency: 'USD' } } } })
        )
        break
      }
      const current = process.argv[1] === 'go-default' ? 'opencode-go/test' : 'fast'
      result(id, { sessionId: String(++next), configOptions: process.argv[1] === 'defaults' ? [] : [model(current)] })
      break
    case 'session/set_config_option': {
      const options = [model('slow'), effort(params.configId === 'effort-id' ? params.value : 'low')]
      update(params.sessionId, { sessionUpdate: 'config_option_update', configOptions: options })
      result(id, { configOptions: options })
      break
    }
    case 'session/prompt': {
      const { sessionId, prompt } = params
      if (prompt[0].text === '/status') {
        if (process.argv[1] === 'slow-status') {
          prompts.set(sessionId, { id })
          return
        }
        text(sessionId, '**Account:** private\n**Context window:** 78% used\n**5h limit:** 0% left (resets 12:00)\n**Weekly limit:** 94% left\n**Codex individual spend limit:** 0% left (resets Dec 1)\n**Other 5h limit:** 123% left')
        return result(id, { stopReason: 'end_turn' })
      }
      assert.match(prompt[0].text, /false_positive/)
      const input = prompt[0].text.split('\n').at(-1)
      if (input === 'exit') process.exit(7)
      if (input === 'exit-with-open-pipes') {
        require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], {
          stdio: ['ignore', 'inherit', 'inherit'],
        }).unref()
        process.exit(7)
      }
      if (input === 'eof') {
        process.stderr.write('end stdout')
        return
      }
      if (input === 'post-turn') {
        return process.stdout.write(
          frame(chunk(sessionId, 'turn answer')) +
          frame({ id, result: { stopReason: 'end_turn' } }) +
          frame(chunk(sessionId, 'unexpected late update')) +
          frame({ method: 'session/update', params: {
            sessionId, update: { sessionUpdate: 'usage_update', cost: { amount: 99, currency: 'USD' } },
          } })
        )
      }
      if (input === 'invalid') return process.stdout.write('invalid stdout\n')
      if (input === 'auth') return send({ id, error: { code: -32000, message: 'auth_required' } })
      if (process.argv[1] === 'paused-stdin' && input.length > 1024) {
        text(sessionId, 'large answer')
        return result(id, { stopReason: 'end_turn' })
      }
      if (input === 'default') {
        text(sessionId, '{"verdict":"note","confidence":"high","reason":"a.cpp:2 is valid."}')
        return result(id, { stopReason: 'end_turn' })
      }
      prompts.set(sessionId, { id, input })
      if (input === 'hang' || input === 'timeout') {
        text(sessionId, 'working')
        send({ id: 'started', method: 'test/started' })
        return
      }
      if (prompts.size !== 2) return
      send({ id: 'permission', method: 'session/request_permission', params: { sessionId } })
      send({ id: 100, method: 'terminal/create', params: { sessionId } })
      break
    }
    case 'session/cancel': {
      const { sessionId } = params
      const pending = prompts.get(sessionId)
      if (process.argv[1] === 'ignore-cancel') return
      assert.ok(pending)
      const finish = () => {
        prompts.delete(sessionId)
        text(sessionId, 'ignored late update')
        result(pending.id, { stopReason: 'cancelled' })
      }
      if (process.argv[1] === 'slow-cancel') setTimeout(finish, 100)
      else finish()
      break
    }
    default:
      if (id === 'reserve-permission') {
        assert.deepEqual(response, { outcome: { outcome: 'cancelled' } })
        process.send('permission-checked')
        return
      }
      if (id === 'started') {
        assert.equal(error.code, -32601)
        return
      }
      if (id === 'permission') assert.deepEqual(response, { outcome: { outcome: 'cancelled' } })
      if (id === 100) assert.equal(error.code, -32601)
      if (++permissions !== 2) return
      const [[a, first], [b, second]] = prompts
      text(a, first.input)
      cost(a, 0.01)
      text(b, second.input)
      text(a, ' ✓')
      cost(a, 0.03)
      text(b, ' ✓')
      result(second.id, { stopReason: 'end_turn' })
      result(first.id, { stopReason: 'end_turn', usage: { inputTokens: 4, outputTokens: 2 } })
  }
})
`

async function mock(t: TestContext, mode = '') {
  const child =
    mode === 'paused-stdin'
      ? (spawn(process.execPath, ['-e', fixture, mode], {
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        }) as ChildProcessWithoutNullStreams)
      : spawn(process.execPath, ['-e', fixture, mode])
  const closed = once(child, 'close')
  const client = new AcpClient(child, process.cwd(), 'Run agent login.')
  t.after(async () => {
    client.close()
    await closed
  })
  const controller = new AbortController()
  await client.initialize(controller.signal)
  return { child, client, closed, controller, signal: controller.signal }
}

test('Go quota scales the sample to remaining warnings for each window', () => {
  const before = parseGoQuota({
    data: {
      go: {
        rolling: { percent: 5 },
        weekly: { percent: 20 },
        monthly: { percent: 101 },
      },
    },
  })
  const after = parseGoQuota({
    data: {
      go: {
        rolling: { percent: 7 },
        weekly: { percent: 20 },
        monthly: { percent: 30 },
      },
    },
  })
  assert.deepEqual(goQuotaRows(before, after, 3), [
    { label: '5h', left: 93, estimate: '~6%' },
    { label: 'weekly', left: 80, estimate: '<3%' },
    { label: 'monthly', left: 70, estimate: 'Unavailable' },
  ])
  before['5h']!.resetsAt = 1
  assert.equal(goQuotaRows(before, after, 3)[0].estimate, 'Unavailable')
  assert.deepEqual(goQuotaRows(before, parseGoQuota(null), 3), [])
})

test('Codex status displays only valid quota percentages', async (t) => {
  const { client, signal } = await mock(t)
  assert.deepEqual(await client.codexQuota(signal), [
    { label: '5h limit', left: 0 },
    { label: 'Weekly limit', left: 94 },
    { label: 'Codex individual spend limit', left: 0 },
  ])
})

test('a timed-out quota probe exits while triage continues', async (t) => {
  const { client, signal } = await mock(t)
  const probe = await mock(t, 'slow-status')
  await assert.rejects(probe.client.codexQuota(AbortSignal.timeout(100)))
  await probe.closed
  const request = client.request('', '', () => {})
  assert.match(await request('default', signal, () => {}), /"note"/)
})

test('prompt usage identifies the default model from the working session', async (t) => {
  const { client, signal } = await mock(t, 'go-default')
  let model
  const request = client.request('', '', (_cost, _tokens, current) => {
    model = current
  })
  await request('default', signal, () => {})
  assert.equal(model, 'opencode-go/test')
})

test('ACP releases completed and failed sessions when supported', async (t) => {
  const { client, signal } = await mock(t, 'close')
  await client.options('', signal)
  const request = client.request('', '', () => {})
  await assert.rejects(
    request('auth', signal, () => {}),
    /Authentication required/,
  )
  assert.match(await request('default', signal, () => {}), /"note"/)
})

test('ACP routes interleaved sessions and denies inbound requests', async (t) => {
  const { client, signal } = await mock(t)
  assert.deepEqual(await client.options('slow', signal), {
    models: [
      { name: 'fast', value: 'fast' },
      { name: 'slow', value: 'slow' },
    ],
    efforts: [
      { name: 'low', value: 'low' },
      { name: 'high', value: 'high' },
    ],
  })
  const costs: [number | undefined, boolean][] = []
  const request = client.request('slow', 'high', (cost, hasTokens) =>
    costs.push([cost, hasTokens]),
  )
  const usage: unknown[] = []
  assert.deepEqual(
    await Promise.all([
      request('first', signal, (call) => usage.push(call)),
      request('second', signal, (call) => usage.push(call)),
    ]),
    ['first ✓', 'second ✓'],
  )
  assert.deepEqual(costs, [
    [undefined, false],
    [0.03, true],
  ])
  assert.deepEqual(usage, [
    { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 },
  ])
  await assert.rejects(
    client.request('missing', '', () => {})('default', signal, () => {}),
    /model option is unavailable/,
  )
})

test('ACP retains config updates sent in the same write as session creation', async (t) => {
  const { client, signal } = await mock(t, 'early-config')
  assert.deepEqual((await client.options('', signal)).models, [
    { name: 'fast', value: 'fast' },
    { name: 'slow', value: 'slow' },
  ])
})

test('usage display labels partial data and retains a reported zero', () => {
  assert.equal(
    usageText(
      { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 },
      0.03,
      true,
      true,
    ),
    'Partial tokens: 4 in / 2 out · Partial cost: $0.0300',
  )
  assert.equal(
    usageText({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0),
    'Tokens: 0 in / 0 out · CLI reported $0. Check your plan for actual charges.',
  )
  assert.equal(
    usageText(undefined, 0.000001),
    'Token estimate unavailable · < $0.0001',
  )
  assert.equal(
    usageText(undefined),
    'Token estimate unavailable · Cost estimate unavailable',
  )
})

test('ACP ignores text and usage from before the prompt starts', async (t) => {
  const { client, signal } = await mock(t, 'pre-turn-notice')
  const costs: unknown[] = []
  const request = client.request('', '', (cost) => costs.push(cost))
  const answer = await triage(request, 'default', signal, () => {})
  assert.equal(answer.verdict, 'note')
  assert.deepEqual(costs, [undefined])
})

test('ACP freezes streamed text and cost on the prompt response frame', async (t) => {
  const { client, signal } = await mock(t)
  const costs: unknown[] = []
  const request = client.request('', '', (cost) => costs.push(cost))
  assert.equal(await request('post-turn', signal, () => {}), 'turn answer')
  assert.deepEqual(costs, [undefined])
})

test('ACP rejects an oversized prompt without closing the shared process', async (t) => {
  const { client, signal } = await mock(t)
  const request = client.request('', '', () => {})
  await assert.rejects(
    request('x'.repeat(4 * 1024 * 1024), signal, () => {}),
    /ACP message exceeded the size limit/,
  )
  assert.match(await request('default', signal, () => {}), /"note"/)
})

test('ACP rejects only the new request when the write buffer is full', async (t) => {
  const { child, client, signal } = await mock(t, 'paused-stdin')
  const request = client.request('', '', () => {})
  const large = 'x'.repeat(3 * 1024 * 1024)
  const first = request(large, signal, () => {}, 3000).catch(
    (error: unknown) => error,
  )
  try {
    await assert.rejects(
      request(large, signal, () => {}, 3000),
      /ACP input buffer exceeded the size limit/,
    )
  } finally {
    if (child.connected) child.send('resume')
  }
  assert.equal(await first, 'large answer')
  assert.match(await request('default', signal, () => {}), /"note"/)
})

test(
  'ACP can deny a permission request with a full request queue',
  { timeout: 5000 },
  async (t) => {
    const { child, client, signal } = await mock(t, 'paused-stdin')
    const request = client.request('', '', () => {})
    await request('default', signal, () => {})
    const limit = 4 * 1024 * 1024
    const overhead = Buffer.byteLength(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'session/prompt',
        params: {
          sessionId: '2',
          prompt: [{ type: 'text', text: withTriageInstructions('') }],
        },
      }) + '\n',
    )
    const answer = request('x'.repeat(limit - overhead), signal, () => {}, 3000)
    let finished = false
    const result = answer
      .catch((error: unknown) => error)
      .finally(() => {
        finished = true
      })
    while (child.stdin.writableLength !== limit) {
      await yieldToIO()
      if (finished) assert.fail(String(await result))
    }
    const permission = once(child.stdout, 'data')
    child.send('permission')
    await permission
    assert.ok(child.connected)
    const checked = once(child, 'message', {
      signal: AbortSignal.timeout(3000),
    }).then(
      ([message]) => message,
      (error: unknown) => error,
    )
    child.send('resume')
    assert.equal(await result, 'large answer')
    assert.equal(await checked, 'permission-checked')
  },
)

test('ACP uses defaults and validates an answer with no usage data', async (t) => {
  const { client, signal } = await mock(t, 'defaults')
  assert.deepEqual(await client.options('', signal), {
    models: [],
    efforts: [],
  })
  const costs: unknown[] = []
  const request = client.request('', '', (cost) => costs.push(cost))
  const answer = await triage(request, 'default', signal, () =>
    assert.fail('Unexpected usage'),
  )
  assert.equal(answer.verdict, 'note')
  assert.deepEqual(costs, [undefined])
})

async function waitForPrompt(child: Awaited<ReturnType<typeof mock>>['child']) {
  let output = ''
  do {
    const [chunk] = await once(child.stdout, 'data')
    output += chunk.toString()
  } while (!output.includes('"method":"test/started"'))
}

test('ACP cancels a running prompt and rejects late output', async (t) => {
  const { child, client, controller, signal } = await mock(t)
  const started = waitForPrompt(child)
  const request = client.request('', '', () => {})
  const result = assert.rejects(
    request('hang', signal, () => {}),
    { name: 'AbortError' },
  )
  await started
  controller.abort()
  await result
})

test('ACP kills an agent that ignores Stop', async (t) => {
  const { child, client, closed, controller, signal } = await mock(
    t,
    'ignore-cancel',
  )
  const started = waitForPrompt(child)
  const request = client.request('', '', () => {})
  const result = assert.rejects(
    request('hang', signal, () => {}),
    /transport closed/,
  )
  await started
  controller.abort()
  await result
  const [, exitSignal] = await closed
  assert.equal(exitSignal, 'SIGKILL')
})

test('ACP cancels a timed-out session and continues on the same transport', async (t) => {
  const { client, signal } = await mock(t, 'slow-cancel')
  const request = client.request('', '', () => {})
  await assert.rejects(
    request('timeout', signal, () => {}, 100),
    { name: 'TimeoutError' },
  )
  assert.match(await request('default', signal, () => {}), /"note"/)
})

test('ACP closes the transport before retry when an agent ignores a timed-out prompt cancellation', async (t) => {
  const { client, closed, signal } = await mock(t, 'ignore-cancel')
  const request = client.request('', '', () => {})
  await assert.rejects(
    request('timeout', signal, () => {}, 100),
    /did not finish the cancelled prompt/,
  )
  await assert.rejects(
    request('default', signal, () => {}),
    /did not finish the cancelled prompt/,
  )
  assert.equal((await closed)[1], 'SIGKILL')
})

test('ACP translates authentication errors to CLI login instructions', async (t) => {
  const { client, signal } = await mock(t)
  await assert.rejects(
    client.request('', '', () => {})('auth', signal, () => {}),
    /Run agent login/,
  )
})

for (const [input, error] of [
  ['exit', /ACP process exited \(7\)|ACP stdout closed/],
  ['eof', /ACP stdout closed/],
  [
    'exit-with-open-pipes',
    process.platform === 'win32'
      ? /ACP process exited \(7\)|ACP stdout closed/
      : /ACP process exited \(7\)/,
  ],
  ['invalid', /Invalid ACP JSON-RPC output/],
] as const) {
  test(`ACP rejects pending requests on ${input}`, async (t) => {
    const { child, client, signal } = await mock(t)
    if (input === 'eof')
      child.stderr.once('data', () => child.stdout.push(null))
    const request = client.request('', '', () => {})
    await Promise.all([
      assert.rejects(
        request('hang', signal, () => {}),
        error,
      ),
      assert.rejects(
        request(input, signal, () => {}),
        error,
      ),
    ])
  })
}

test('Cursor handles the advertised login method and reports missing authentication', async (t) => {
  const child = spawn(process.execPath, ['-e', fixture, 'cursor'])
  const closed = once(child, 'close')
  const client = new AcpClient(
    child,
    process.cwd(),
    'Run agent login.',
    undefined,
    [],
    undefined,
    'cursor_login',
  )
  t.after(async () => {
    client.close()
    await closed
  })
  await assert.rejects(
    client.initialize(new AbortController().signal),
    /Authentication required. Run agent login./,
  )
})

test('ACP restricts launch commands and rejects relative overrides', async (t) => {
  const signal = new AbortController().signal
  await assert.rejects(
    connectAgent('constructor', signal),
    /available ACP agent/,
  )
  const prior = process.env.TRIAGE_CODEX_BIN
  t.after(() => {
    if (prior === undefined) delete process.env.TRIAGE_CODEX_BIN
    else process.env.TRIAGE_CODEX_BIN = prior
  })
  process.env.TRIAGE_CODEX_BIN = 'codex-acp'
  await assert.rejects(connectAgent('codex', signal), /absolute path/)
})
