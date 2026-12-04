import assert from 'node:assert/strict'
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  exportResults,
  noUsage,
  schemaVersion,
  parseReport,
  parseResults,
  type Row,
} from '../src/reports.ts'
import { detectSourceRoot, sourcePath, sourceSnippet } from '../src/sources.ts'
import {
  buildBatchPrompt,
  buildPrompt,
  loadDiagnostics,
  parseAnswer,
  parseBatchAnswer,
  triageInstructions,
} from '../src/prompts.ts'
import {
  FatalError,
  promptTimeout,
  runTriage,
  type AnswerRequest,
  type RunEstimate,
  type RunSample,
} from '../src/triage.ts'

const diagnostics = loadDiagnostics(join(import.meta.dirname, '..'))

test('parses every valid position and skips warnings without one', () => {
  const warning = { code: 'V501', level: 1, message: 'Duplicate operands' }
  assert.deepEqual(
    parseReport(
      JSON.stringify({
        warnings: [
          {
            ...warning,
            positions: [
              { file: 'bad.cpp', line: 0 },
              { file: 'main.cpp', line: 42 },
              { file: 'main.cpp', line: 42 },
              { file: 'other.cpp', line: 7 },
            ],
          },
          warning,
          { ...warning, positions: [] },
          { ...warning, positions: [{ file: 'bad.cpp', line: '42' }] },
          null,
        ],
      }),
    ),
    [
      {
        ...warning,
        file: 'main.cpp',
        line: 42,
        positions: [
          { file: 'main.cpp', line: 42 },
          { file: 'other.cpp', line: 7 },
        ],
      },
    ],
  )
  assert.throws(() => parseReport('{}'), /warnings array/)
})

test('validates plain and fenced answers', () => {
  const answer = {
    verdict: 'bug',
    confidence: 'high',
    reason: 'The operands are identical.',
  }
  const json = JSON.stringify(answer)
  assert.deepEqual(parseAnswer(json), answer)
  assert.deepEqual(
    parseAnswer('\x60\x60\x60json\n' + json + '\n\x60\x60\x60'),
    answer,
  )
  assert.throws(
    () => parseAnswer(JSON.stringify({ ...answer, verdict: 'probably' })),
    /invalid verdict/,
  )
  assert.throws(
    () => parseAnswer(JSON.stringify({ ...answer, verdict: 'wont_fix' })),
    /invalid verdict/,
  )
  assert.deepEqual(
    parseAnswer(
      JSON.stringify({ ...answer, verdict: 'note', reason: 'Intended.' }),
    ),
    { ...answer, verdict: 'note', reason: 'Intended.' },
  )
  assert.throws(
    () => parseAnswer(JSON.stringify({ ...answer, confidence: 'certain' })),
    /invalid confidence/,
  )
  assert.throws(
    () => parseAnswer(JSON.stringify({ ...answer, reason: ' ' })),
    /reason/,
  )
  assert.throws(() => parseAnswer('garbage'), /not valid JSON/)
})

test('keeps an optional reasoning chain trimmed and bounded', () => {
  const answer = {
    verdict: 'bug',
    confidence: 'high',
    reason: 'The operands are identical.',
  }
  assert.match(triageInstructions, /"reasoning": "<3-6 numbered steps/)
  assert.deepEqual(
    parseAnswer(
      JSON.stringify({ ...answer, reasoning: '  1. Claim.\n2. Check.  ' }),
    ),
    { ...answer, reasoning: '1. Claim.\n2. Check.' },
  )
  assert.deepEqual(parseAnswer(JSON.stringify(answer)), answer)
  assert.deepEqual(
    parseAnswer(JSON.stringify({ ...answer, reasoning: 42 })),
    answer,
  )
  assert.deepEqual(
    parseAnswer(JSON.stringify({ ...answer, reasoning: '   ' })),
    answer,
  )
  assert.deepEqual(
    parseAnswer(
      JSON.stringify({
        ...answer,
        reasoning: [' 1. Claim.', '', '2. Check. ', 42],
      }),
    ),
    { ...answer, reasoning: '1. Claim.\n2. Check.' },
  )
  assert.equal(
    parseAnswer(JSON.stringify({ ...answer, reasoning: 'x'.repeat(9000) }))
      .reasoning?.length,
    8000,
  )
  assert.equal(
    parseAnswer(JSON.stringify({ ...answer, reasoning: ['x'.repeat(9000)] }))
      .reasoning?.length,
    8000,
  )
})

test('builds a batch prompt with the original prompt in each id section', () => {
  const warning = {
    code: 'V6001',
    level: 1,
    message: 'Test',
    file: 'Main.java',
    line: 33,
    positions: [{ file: 'Main.java', line: 33 }],
  }
  const first = buildPrompt(warning, '>> 33 | first', diagnostics)
  const second = buildPrompt(
    { ...warning, code: ' v6008 ', line: 42 },
    '>> 42 | second',
    diagnostics,
  )
  const [instruction, ...sections] = buildBatchPrompt([
    { id: 3, prompt: first },
    { id: 7, prompt: second },
  ]).split('\n\n### ')

  assert.match(instruction, /independently.*ONLY with a JSON array/)
  assert.match(instruction, /"reasoning": "<3-6 numbered steps in one string>"/)
  assert.deepEqual(sections, [`id=3\n${first}`, `id=7\n${second}`])
  assert.match(sections[0], /Identical operands/)
  assert.match(sections[1], /A reference may be null when dereferenced/)
  assert.equal(
    buildPrompt({ ...warning, code: 'V99999' }, '>> 33 | first', diagnostics),
    [
      'Warning: V99999 (level 1)',
      'Message: Test',
      'PVS-Studio diagnostic: No curated card for this code; treat the message above as the analyzer text.',
      '',
      'Possible false-positive patterns (verify against the code): Compare the message with the PVS-Studio documentation for this code, then confirm the reported condition can actually occur on every relevant path.',
      'File: Main.java:33',
      '',
      '>> 33 | first',
    ].join('\n'),
  )
})

test('covers only PVS-Studio Java General Analysis and OWASP', () => {
  assert.equal(diagnostics.size, 179)
  for (let code = 5301; code <= 5343; code++)
    assert.ok(diagnostics.has(`V${code}`), `missing card for V${code}`)
  for (let code = 6001; code <= 6136; code++)
    assert.ok(diagnostics.has(`V${code}`), `missing card for V${code}`)
})

const batchAnswer = {
  verdict: 'bug',
  confidence: 'high',
  reason: 'The operands are identical.',
}

test('includes Java reference identity evidence in a V6013 prompt', () => {
  const warning = {
    code: 'V6013',
    level: 2,
    message: 'Check comparison',
    file: 'Token.java',
    line: 8,
    positions: [],
  }
  const prompt = buildPrompt(
    warning,
    '>> 8 | return input == END;',
    diagnostics,
  )
  assert.match(prompt, /reference identity/)
  assert.match(prompt, /both strings are interned/)
})

test('parses plain and fenced batch arrays and rejects non-arrays', () => {
  const json = JSON.stringify([
    { ...batchAnswer, id: 7 },
    { ...batchAnswer, id: 3 },
  ])
  const expected = new Map([
    [7, batchAnswer],
    [3, batchAnswer],
  ])
  assert.deepEqual(parseBatchAnswer(json, [3, 7]), expected)
  assert.deepEqual(
    parseBatchAnswer('\x60\x60\x60json\n' + json + '\n\x60\x60\x60', [3, 7]),
    expected,
  )
  assert.deepEqual(
    parseBatchAnswer(JSON.stringify({ ...batchAnswer, id: 3 }), [3, 7]),
    new Map(),
  )
  assert.deepEqual(parseBatchAnswer('garbage', [3, 7]), new Map())
})

test('keeps valid batch answers and ignores invalid elements and ids', () => {
  const json = JSON.stringify([
    batchAnswer,
    { ...batchAnswer, id: 3 },
    { ...batchAnswer, id: 3, reason: 'Duplicate answer.' },
    { ...batchAnswer, id: 99 },
    { ...batchAnswer, id: '5' },
    { ...batchAnswer, id: 4.5 },
    { ...batchAnswer, id: 5, confidence: 'certain' },
    { ...batchAnswer, id: 7, reason: '  The operands are identical.  ' },
  ])
  assert.deepEqual(
    parseBatchAnswer(json, [3, 5, 7]),
    new Map([
      [3, batchAnswer],
      [7, batchAnswer],
    ]),
  )
  const invalidFirst = JSON.stringify([
    { ...batchAnswer, id: 7, verdict: 'maybe' },
    { ...batchAnswer, id: 7 },
  ])
  assert.deepEqual(parseBatchAnswer(invalidFirst, [7]), new Map())
})

test('keeps the reasoning chain per batch id', () => {
  const json = JSON.stringify([
    { ...batchAnswer, id: 3, reasoning: '1. Checked a.java:2.' },
    { ...batchAnswer, id: 7 },
  ])
  const answers = parseBatchAnswer(json, [3, 7])
  assert.equal(answers.get(3)?.reasoning, '1. Checked a.java:2.')
  assert.equal(answers.get(7)?.reasoning, undefined)
})

test('detects a local source root from all report positions', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'triage-root-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const project = join(temp, 'project')
  const first = join(project, 'src', 'one.cpp')
  const second = join(project, 'tests', 'two.cpp')
  for (const dir of ['src', 'tests'])
    await mkdir(join(project, dir), { recursive: true })
  for (const file of [first, second]) await writeFile(file, '')
  const detect = (report: string, ...files: string[]) =>
    detectSourceRoot(
      report,
      parseReport(
        JSON.stringify({
          warnings: [
            {
              code: 'V501',
              level: 1,
              message: 'Example',
              positions: files.map((file) => ({ file, line: 1 })),
            },
          ],
        }),
      ),
    )
  const report = join(temp, 'report.json')
  assert.equal(await detect(report, first, second), project)
  assert.equal(
    await detect(
      join(project, 'report.json'),
      '|?|/src/one.cpp',
      'tests/two.cpp',
    ),
    project,
  )
  assert.equal(await detect(report, first, second + '.missing'), undefined)
  assert.equal(await detect(report), undefined)
})

test('guards source paths and builds a marked snippet', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  const file = join(root, 'main.cpp')
  const outsideDir = join(temp, 'outside')
  const outside = join(outsideDir, 'private.cpp')
  await mkdir(root)
  await mkdir(outsideDir)
  await writeFile(
    file,
    Array.from({ length: 65 }, (_, i) => `line ${i + 1}`).join('\n'),
  )
  await writeFile(outside, 'outside')
  await symlink(outsideDir, join(root, 'linked'), 'junction')

  assert.equal(await sourcePath(root, 'main.cpp'), await realpath(file))
  assert.equal(await sourcePath(root, file), await realpath(file))
  assert.equal(await sourcePath(root, '|?|main.cpp'), await realpath(file))
  assert.equal(
    await sourcePath(root, '|?|\\project\\main.cpp'),
    await realpath(file),
  )
  assert.equal(
    await sourcePath(temp, '|?|/project/main.cpp'),
    await realpath(file),
  )
  await assert.rejects(
    sourcePath(root, '|?|\\..\\outside\\private.cpp'),
    /outside the project root/,
  )
  await assert.rejects(
    sourcePath(root, '|?|/project/linked/private.cpp'),
    /outside the project root/,
  )
  await assert.rejects(
    sourcePath(root, '../outside/private.cpp'),
    /outside the project root/,
  )
  await assert.rejects(sourcePath(root, outside), /outside the project root/)
  await assert.rejects(
    sourcePath(root, 'linked/private.cpp'),
    /outside the project root/,
  )

  const warning = {
    code: 'V501',
    level: 1,
    message: 'Test',
    file: 'main.cpp',
    line: 33,
    positions: [{ file: 'main.cpp', line: 33 }],
  }
  const snippet = await sourceSnippet(root, warning)
  const lines = snippet.split('\n')
  assert.equal(lines.length, 61)
  assert.equal(lines[0], '   3 | line 3')
  assert.equal(lines[30], '>> 33 | line 33')
  assert.equal(lines[60], '   63 | line 63')
  assert.match(
    buildPrompt(warning, snippet, diagnostics),
    /^Warning: V501 \(level 1\)$/m,
  )
})

test('selects the annotated Java method, class header and every reported line once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const lines = [
    'class Main extends Base {',
    ' int unrelated() { return 0; }',
    ' @Inject(',
    '   names = {"a", "b"})',
    ' void run(int x) {',
    '   String braces = "}"; /* } */',
    '   String block = """',
    '  }',
    '  """;',
    ...Array(160).fill('   work();'),
    ' }',
    ' void other() {}',
    '}',
  ]
  await writeFile(join(root, 'Main.java'), lines.join('\n'))
  const warning = {
    code: 'V6022',
    level: 1,
    message: 'unused',
    file: 'Main.java',
    line: 5,
    positions: [{ file: 'Main.java', line: 161 }],
  }
  const snippet = await sourceSnippet(root, warning, diagnostics)
  assert.match(snippet, /class Main extends Base/)
  assert.match(snippet, /@Inject/)
  assert.match(snippet, />> 5 \| {2}void run/)
  assert.match(snippet, />> 161 \|/)
  assert.match(snippet, /170 \| {2}}/)
  assert.doesNotMatch(snippet, /unrelated|other|Partial/)
})

test('marks an oversized Java method as partial and keeps the guard and assignments', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const lines = [
    'class Huge {',
    ' int run(int input) {',
    '   int x = input;',
    ...Array(1500).fill('   unrelated();'),
    '   if (x > 0) {',
    '     return x;',
    '   }',
    '   return 0;',
    ' }',
    '}',
  ]
  await writeFile(join(root, 'Huge.java'), lines.join('\n'))
  const snippet = await sourceSnippet(
    root,
    {
      code: 'V6014',
      file: 'Huge.java',
      line: 1505,
      level: 1,
      message: 'result',
      positions: [],
    },
    diagnostics,
  )
  assert.match(snippet, /int run\(int input\)/)
  assert.match(snippet, /int x = input/)
  assert.match(snippet, /if \(x > 0\)/)
  assert.match(snippet, />> 1505 \|/)
  assert.match(snippet, /Partial Java context/)
  assert.doesNotMatch(snippet, /unrelated/)
})

test('collects same-class callers, producer bodies and base declarations by diagnostic', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    join(root, 'Base.java'),
    'class Base {\n int compareTo(Object x) { return 1; }\n}',
  )
  await writeFile(
    join(root, 'Main.java'),
    [
      'class Main extends Base {',
      ' String value() { return null; }',
      ' void run() {',
      '   value().trim();',
      ' }',
      ' void caller() { run(); }',
      ' int compareTo(String x) { return 1; }',
      '}',
    ].join('\n'),
  )
  const warning = {
    code: 'V6008',
    file: 'Main.java',
    line: 4,
    level: 1,
    message: 'null',
    positions: [],
  }
  const calls = await sourceSnippet(root, warning, diagnostics)
  assert.match(calls, /String value/)
  assert.match(calls, /void caller/)
  assert.doesNotMatch(calls, /compareTo/)
  const type = await sourceSnippet(
    root,
    { ...warning, code: 'V6056', line: 7 },
    diagnostics,
  )
  assert.match(type, /Base declaration: .*Base.java/)
  assert.match(type, /compareTo\(Object/)
})

test('follows a nullable alias to its imported producer and includes the guard at a parameter caller', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'api'))
  await writeFile(
    join(root, 'api', 'Source.java'),
    'package api;\npublic class Source {\n public static Object load() { return null; }\n}',
  )
  await writeFile(
    join(root, 'Main.java'),
    [
      'import api.Source;',
      'class Main {',
      ' void use(Object input) {',
      '   Object first = Source.load();',
      '   Object second = first;',
      '   second.toString();',
      '   input.toString();',
      ' }',
      ' void use() {}',
      '}',
    ].join('\n'),
  )
  await writeFile(
    join(root, 'Caller.java'),
    [
      'class Caller {',
      ' void start(Main m, Object value) {',
      '  m.use();',
      '  if (value != null) {',
      '    m.use(value);',
      '  }',
      ' }',
      '}',
    ].join('\n'),
  )
  const warning = {
    code: 'V6008',
    file: 'Main.java',
    line: 6,
    message: "Potential null dereference of 'second'.",
    level: 1,
    positions: [],
  }
  const alias = await sourceSnippet(root, warning, diagnostics)
  assert.match(alias, /public static Object load\(\) \{ return null/)
  const input = await sourceSnippet(
    root,
    { ...warning, line: 7, message: "Potential null dereference of 'input'." },
    diagnostics,
  )
  assert.match(input, /Candidate caller \(argument for input\): Caller.java/)
  assert.match(input, /if \(value != null\)/)
  assert.match(input, /m\.use\(value\)/)
  assert.doesNotMatch(input, /m\.use\(\)/)
})

test('includes the monitor and writes to the reported volatile field', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    join(root, 'Counter.java'),
    [
      'class Counter {',
      ' volatile int generation;',
      ' void unrelated() {}',
      ' void first() {',
      '  synchronized (this) {',
      '   generation++;',
      '  }',
      ' }',
      ' synchronized void second() {',
      '  --generation;',
      ' }',
      '}',
    ].join('\n'),
  )
  const snippet = await sourceSnippet(
    root,
    {
      code: 'V6074',
      file: 'Counter.java',
      line: 6,
      message: "Inspect 'generation'.",
      level: 1,
      positions: [],
    },
    diagnostics,
  )
  for (const text of [
    'volatile int generation',
    'synchronized (this)',
    'synchronized void second',
    '--generation',
  ])
    assert.ok(snippet.includes(text))
  assert.doesNotMatch(snippet, /unrelated/)
})

test('finds distinct return-value uses across Java files and ignores unrelated receivers and overloads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    join(root, 'Service.java'),
    'class Service {\n int check(int x) { return x; }\n int check() { return 99; }\n}',
  )
  await writeFile(
    join(root, 'Main.java'),
    'class Main {\n void run(Service service) {\n  service.check(1);\n }\n}',
  )
  await writeFile(
    join(root, 'Caller.java'),
    [
      'class Caller {',
      ' int run(Service service, Other other) {',
      '  other.check(999);',
      '  service.check();',
      '  service.check(2);',
      '  return service.check(3);',
      ' }',
      '}',
    ].join('\n'),
  )
  const warning = {
    code: 'V6121',
    file: 'Main.java',
    line: 3,
    message: "Consider inspecting the 'check' method.",
    level: 1,
    positions: [],
  }
  const snippet = await sourceSnippet(root, warning, diagnostics)
  assert.match(snippet, /Candidate caller \(result used\): Caller.java/)
  assert.match(snippet, /Candidate caller \(result discarded\): Caller.java/)
  assert.match(snippet, /return service\.check\(3\)/)
  assert.match(snippet, /service\.check\(2\)/)
  assert.doesNotMatch(snippet, /999|return 99|service\.check\(\);/)
  await writeFile(
    join(root, 'Caller.java'),
    [
      'class Caller {',
      ' void run(Service service, boolean active) {',
      '  while (active) service.check(2);',
      '  while (service.check(3) > 0) {}',
      ' }',
      '}',
    ].join('\n'),
  )
  const loops = await sourceSnippet(root, warning, diagnostics)
  const examples = loops.split('\n\n')
  assert.ok(
    examples
      .find((part) => part.includes('(result discarded)'))
      ?.includes('while (active) service.check(2);'),
  )
  assert.ok(
    examples
      .find((part) => part.includes('(result used)'))
      ?.includes('while (service.check(3) > 0)'),
  )
})

test('adds short snippets for related positions and skips unreadable ones', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'project')
  await mkdir(root)
  await writeFile(
    join(root, 'main.cpp'),
    Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join('\n'),
  )
  await writeFile(
    join(root, 'other.cpp'),
    Array.from({ length: 20 }, (_, i) => `other ${i + 1}`).join('\n'),
  )

  const warning = {
    code: 'V522',
    level: 1,
    message: 'Test',
    file: 'main.cpp',
    line: 40,
    positions: [
      { file: 'main.cpp', line: 40 },
      { file: 'main.cpp', line: 44 },
      { file: 'other.cpp', line: 10 },
      { file: 'missing.cpp', line: 2 },
    ],
  }
  const snippet = await sourceSnippet(root, warning)
  assert.match(
    snippet,
    /Related position: main\.cpp:44\n {3}41 \| line 41\n {3}42 \| line 42\n {3}43 \| line 43\n>> 44 \| line 44\n {3}45 \| line 45\n {3}46 \| line 46\n {3}47 \| line 47/,
  )
  assert.match(
    snippet,
    /Related position: other\.cpp:10\n {3}7 \| other 7\n {3}8 \| other 8\n {3}9 \| other 9\n>> 10 \| other 10\n {3}11 \| other 11\n {3}12 \| other 12\n {3}13 \| other 13/,
  )
  assert.match(
    snippet,
    /Related position: missing\.cpp:2 \(source unavailable\)/,
  )
  assert.equal(snippet.match(/^>>/gm)?.length, 3)
})

test('opens saved JSON results and freezes unfinished rows', () => {
  const warning = {
    code: 'V1',
    level: 1,
    message: 'Check',
    file: 'a.cpp',
    line: 2,
    positions: [{ file: 'a.cpp', line: 2 }],
  }
  const answer = { verdict: 'bug', confidence: 'high', reason: 'Duplicate.' }
  const usage = { ...noUsage, output: 10 }
  const data = {
    rows: [
      { ...warning, status: 'done', answer },
      { ...warning, status: 'running' },
    ],
    usage,
  }
  const imported = parseResults(JSON.stringify(data))
  assert.deepEqual(imported.rows[0].answer, answer)
  assert.equal(imported.rows[1].status, 'stopped')
  assert.deepEqual(imported.usage, usage)
  assert.throws(() =>
    parseResults(JSON.stringify({ rows: [{ ...warning, status: 'done' }] })),
  )
  assert.throws(() => parseResults('{"warnings":[]}'))
})

test('accepts the note verdict and rejects unknown schema versions', () => {
  const warning = {
    code: 'V6048',
    level: 3,
    message: 'Check',
    file: 'a.java',
    line: 2,
    positions: [{ file: 'a.java', line: 2 }],
  }
  const answer = {
    verdict: 'note',
    confidence: 'medium',
    reason: 'The zero term is kept for symmetry at a.java:2.',
  }
  const data = {
    schemaVersion,
    rows: [{ ...warning, status: 'done', answer }],
    usage: noUsage,
  }
  assert.deepEqual(parseResults(JSON.stringify(data)).rows[0].answer, answer)
  assert.throws(
    () =>
      parseResults(
        JSON.stringify({ ...data, schemaVersion: schemaVersion + 1 }),
      ),
    new RegExp(`schema version ${schemaVersion + 1}`),
  )
  assert.throws(
    () => parseResults(JSON.stringify({ schemaVersion: schemaVersion + 1 })),
    new RegExp(`schema version ${schemaVersion + 1}`),
  )
  assert.throws(
    () =>
      parseResults(
        JSON.stringify({ ...data, schemaVersion: String(schemaVersion) }),
      ),
    /schema version/,
  )
})

test('JSON results round-trip usage coverage and cost, including zero', () => {
  const usage = { ...noUsage, input: 20, output: 8 }
  const details = {
    tokensReported: true,
    partialTokens: true,
    partialCost: true,
    cost: 0.03,
  }
  const exported = exportResults([], usage, details)
  const restored = parseResults(JSON.stringify(exported))
  assert.deepEqual(restored.usage, usage)
  assert.deepEqual(restored.usageDetails, details)

  const zero = { ...details, partialTokens: false, partialCost: false, cost: 0 }
  assert.deepEqual(
    parseResults(JSON.stringify(exportResults([], noUsage, zero))).usageDetails,
    zero,
  )
  assert.equal(
    parseResults(JSON.stringify(exportResults([], usage))).usageDetails,
    undefined,
  )
  assert.throws(
    () =>
      parseResults(
        JSON.stringify({ ...exported, usageDetails: { ...details, cost: -1 } }),
      ),
    /Invalid usage details/,
  )
})

test('round-trips the JSON export', () => {
  const warning = {
    code: 'V6048',
    level: 2,
    message: 'Check',
    file: 'a.java',
    line: 2,
    positions: [{ file: 'a.java', line: 2 }],
  }
  const answer = {
    verdict: 'note',
    confidence: 'high',
    reason: 'Intended.',
  } as const
  const rows: Row[] = [
    { ...warning, status: 'done', answer, snippet: '>> 2 | int x = 0;' },
    {
      ...warning,
      line: 3,
      positions: [{ file: 'a.java', line: 3 }],
      status: 'error',
      error: 'Failed.',
    },
  ]
  const usage = { ...noUsage, input: 10 }
  const text = JSON.stringify(exportResults(rows, usage), null, 2) + '\n'
  const saved = JSON.parse(text)
  assert.equal(saved.schemaVersion, schemaVersion)
  assert.equal(Object.hasOwn(saved.rows[0], 'snippet'), false)
  const imported = parseResults(text)
  assert.deepEqual(imported.usage, usage)
  assert.equal(imported.rows.length, 2)
  assert.equal(imported.rows[0].status, 'done')
  assert.deepEqual(imported.rows[0].answer, answer)
  assert.equal(imported.rows[1].status, 'error')
  assert.equal(imported.rows[1].error, 'Failed.')
})

test('round-trips the optional reasoning chain through the JSON export', () => {
  const warning = {
    code: 'V6048',
    level: 2,
    message: 'Check',
    file: 'a.java',
    line: 2,
    positions: [{ file: 'a.java', line: 2 }],
  }
  const answer = {
    verdict: 'note',
    confidence: 'high',
    reason: 'Intended.',
    reasoning: '1. The zero term is kept for symmetry at a.java:2.',
  }
  const rows: Row[] = [{ ...warning, status: 'done', answer }]
  const text = JSON.stringify(exportResults(rows, noUsage))
  assert.deepEqual(parseResults(text).rows[0].answer, answer)
  const saved = JSON.stringify({
    rows: [
      {
        ...warning,
        status: 'done',
        answer: { ...answer, reasoning: ['1. First.', '2. Second.'] },
      },
    ],
    usage: noUsage,
  })
  assert.deepEqual(parseResults(saved).rows[0].answer, {
    ...answer,
    reasoning: '1. First.\n2. Second.',
  })
})

const timeoutError = () =>
  Object.assign(new Error('ACP request timed out.'), { name: 'TimeoutError' })

function runRows(warnings: { message: string }[]): Row[] {
  return parseReport(
    JSON.stringify({
      warnings: warnings.map(({ message }, index) => ({
        code: 'V6001',
        level: 1,
        message,
        positions: [{ file: 'main.cpp', line: index + 1 }],
      })),
    }),
  ).map((warning) => ({ ...warning, status: 'pending' }))
}

test('runs a probe batch, confirms the estimate, then stops the rest', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    join(root, 'main.cpp'),
    Array.from({ length: 40 }, (_, i) => `int value${i + 1};`).join('\n'),
  )
  const rows = runRows(
    Array.from({ length: 10 }, (_, i) => ({ message: `W${i + 1}` })),
  )

  const controller = new AbortController()
  const prompts: { prompt: string; timeout?: number }[] = []
  const samples: RunSample[] = []
  let estimate: RunEstimate | undefined
  const request: AnswerRequest = async (prompt, _signal, _onUsage, timeout) => {
    prompts.push({ prompt, timeout })
    if (!prompt.startsWith('Triage each warning'))
      throw new Error('Unexpected single request.')
    if (prompts.length === 2) {
      controller.abort()
      throw timeoutError()
    }
    const ids = [...prompt.matchAll(/^### id=(\d+)$/gm)].map((match) =>
      Number(match[1]),
    )
    return JSON.stringify(
      ids.map((id) => ({
        id,
        verdict: 'note',
        confidence: 'high',
        reason: `W${id} is fine.`,
      })),
    )
  }

  await runTriage({
    request,
    rows,
    root,
    diagnostics,
    concurrency: 1,
    signal: controller.signal,
    abort: () => controller.abort(),
    onRow: () => {},
    onUsage: () => {},
    estimate: async (sample) => {
      samples.push(sample)
      return {
        provider: 'Codex',
        tokens: { ...noUsage, input: 900 },
        limits: [],
      }
    },
    confirm: async (value) => {
      estimate = value
      return true
    },
  })

  assert.deepEqual(samples, [{ billed: 5, total: 10, remaining: 5 }])
  assert.equal(estimate?.billed, 5)
  assert.equal(estimate?.total, 10)
  assert.equal(estimate?.tokens?.input, 900)
  assert.equal(estimate?.provider, 'Codex')
  assert.equal(prompts.length, 2)
  assert.equal(prompts[0].timeout, 140_000)
  assert.match(prompts[0].prompt, /### id=5/)
  assert.deepEqual(
    rows.map((row) => row.status),
    [
      'done',
      'done',
      'done',
      'done',
      'done',
      'stopped',
      'stopped',
      'stopped',
      'stopped',
      'stopped',
    ],
  )
})

test('falls back to single requests when a batch times out and retries one', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'main.cpp'), 'one\ntwo\nthree')
  const rows = runRows([{ message: 'W1' }, { message: 'W2' }])

  const requests: string[] = []
  let retried = false
  const request: AnswerRequest = async (prompt) => {
    requests.push(prompt)
    if (prompt.startsWith('Triage each warning')) throw timeoutError()
    const message = /^Message: (W\d+)$/m.exec(prompt)?.[1]
    if (message === 'W1' && !retried) {
      retried = true
      throw timeoutError()
    }
    return JSON.stringify({
      verdict: 'note',
      confidence: 'high',
      reason: `${message} is fine.`,
    })
  }
  let asked = false

  await runTriage({
    request,
    rows,
    root,
    diagnostics,
    concurrency: 1,
    signal: new AbortController().signal,
    abort: () => {},
    onRow: () => {},
    onUsage: () => {},
    estimate: async () => {
      asked = true
      return { limits: [] }
    },
    confirm: async () => {
      asked = true
      return true
    },
  })

  assert.equal(asked, false)
  assert.equal(requests.length, 4)
  assert.match(requests[0], /^Triage each warning/)
  for (const request of requests.slice(1))
    assert.match(request, /^Warning: V6001/)
  assert.deepEqual(
    rows.map((row) => row.status),
    ['done', 'done'],
  )
})

test('parallel batches submit each warning once with the selected reason language', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rows = runRows(
    Array.from({ length: 25 }, (_, i) => ({ message: `W${i}` })),
  )
  await writeFile(join(root, 'main.cpp'), 'line\n'.repeat(rows.length))
  const submitted: string[] = []
  await runTriage({
    rows,
    root,
    diagnostics,
    russian: true,
    concurrency: 4,
    signal: new AbortController().signal,
    abort: () => assert.fail('Unexpected cancellation'),
    onRow: () => {},
    onUsage: () => {},
    confirm: async () => true,
    estimate: async () => ({ limits: [] }),
    request: async (prompt) => {
      assert.match(prompt, /"reason" and "reasoning" in Russian/)
      const messages = [...prompt.matchAll(/^Message: (W\d+)$/gm)].map(
        (match) => match[1],
      )
      assert.equal(messages.length, 5)
      submitted.push(...messages)
      return JSON.stringify(
        messages.map((reason, i) => ({
          id: i + 1,
          verdict: 'note',
          confidence: 'high',
          reason,
        })),
      )
    },
  })
  assert.deepEqual(submitted.sort(), rows.map((row) => row.message).sort())
  assert.ok(rows.every((row) => row.answer?.reason === row.message))
})

test('V6022 distinguishes an ignored constructor argument from a supported behavior claim', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(
    join(root, 'Entry.java'),
    [
      'package example;',
      'class Entry {',
      ' void render() {',
      '  Splitter splitter = new Splitter();',
      '  splitter.split();',
      ' }',
      ' static class Builder {',
      '  Builder(int size) {}',
      '  Builder(int size, Splitter splitter) {}',
      ' }',
      '}',
    ].join('\n'),
  )
  const caller = join(root, 'Use.java')
  await writeFile(
    caller,
    'package example;\nclass Use {\n Entry.Builder build() {\n  return new Entry.Builder(1);\n }\n}',
  )
  const warning = {
    code: 'V6022',
    file: 'Entry.java',
    line: 9,
    message: "Parameter 'splitter' is not used inside constructor body.",
    level: 1,
    positions: [],
  }
  const snippet = await sourceSnippet(root, warning, diagnostics)
  assert.match(snippet, /Builder\(int size\) \{\}/)
  assert.match(snippet, /splitter\.split\(\)/)
  assert.match(snippet, /No matching direct constructor call/)
  assert.doesNotMatch(snippet, /return new Entry.Builder\(1\)/)
  assert.match(
    buildPrompt(warning, snippet, diagnostics),
    /If the required effect is unknown, use unsure/,
  )
  await writeFile(
    caller,
    'package example;\nimport example.Entry.Builder;\nclass Use {\n Builder build(Splitter custom) {\n  return new Builder(1, custom);\n }\n}',
  )
  const used = await sourceSnippet(root, warning, diagnostics)
  assert.match(used, /Candidate caller .*Use.java/)
  assert.match(used, /new Builder\(1, custom\)/)
  assert.doesNotMatch(used, /No matching direct constructor call/)
})

test('stops the run immediately and preserves done rows on a fatal connection error', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'main.cpp'), 'line\n'.repeat(20))
  const rows = runRows(
    Array.from({ length: 15 }, (_, i) => ({ message: `W${i + 1}` })),
  )
  const controller = new AbortController()
  let calls = 0
  const request: AnswerRequest = async (prompt) => {
    calls++
    if (calls === 2) throw new FatalError('ACP process exited (1).')
    const ids = [...prompt.matchAll(/^### id=(\d+)$/gm)].map((m) =>
      Number(m[1]),
    )
    return JSON.stringify(
      ids.map((id) => ({
        id,
        verdict: 'note',
        confidence: 'high',
        reason: `W${id} is fine.`,
      })),
    )
  }

  await assert.rejects(
    runTriage({
      request,
      rows,
      root,
      diagnostics,
      concurrency: 1,
      signal: controller.signal,
      abort: () => controller.abort(),
      onRow: () => {},
      onUsage: () => {},
      estimate: async () => ({ limits: [] }),
      confirm: async () => true,
    }),
    (error: unknown) =>
      error instanceof FatalError &&
      /ACP process exited \(1\)/.test(error.message),
  )

  assert.equal(calls, 2)
  assert.equal(controller.signal.aborted, true)
  assert.deepEqual(
    rows.map((row) => row.status),
    ['done', 'done', 'done', 'done', 'done', ...Array(10).fill('stopped')],
  )
})

test('stops the run when a single-warning fallback hits a fatal connection error', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'triage-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'main.cpp'), 'line\n'.repeat(10))
  const rows = runRows(
    Array.from({ length: 7 }, (_, i) => ({ message: `W${i + 1}` })),
  )
  const controller = new AbortController()
  let calls = 0
  const request: AnswerRequest = async (prompt) => {
    calls++
    if (prompt.startsWith('Triage each warning')) throw timeoutError()
    const message = /^Message: (W\d+)$/m.exec(prompt)?.[1]
    if (message === 'W2')
      throw new FatalError('Agent did not finish the cancelled prompt.')
    return JSON.stringify({
      verdict: 'note',
      confidence: 'high',
      reason: `${message} is fine.`,
    })
  }

  await assert.rejects(
    runTriage({
      request,
      rows,
      root,
      diagnostics,
      concurrency: 1,
      signal: controller.signal,
      abort: () => controller.abort(),
      onRow: () => {},
      onUsage: () => {},
      estimate: async () => assert.fail('Unexpected estimate'),
      confirm: async () => assert.fail('Unexpected confirm'),
    }),
    /did not finish the cancelled prompt/,
  )

  assert.equal(calls, 3)
  assert.deepEqual(
    rows.map((row) => row.status),
    ['done', 'stopped', 'stopped', 'stopped', 'stopped', 'stopped', 'stopped'],
  )
})

test('scales batch and single prompt timeouts with the selected effort', async (t) => {
  assert.equal(promptTimeout(1), 60_000)
  assert.equal(promptTimeout(5), 140_000)
  assert.equal(promptTimeout(1, 'low'), 60_000)
  assert.equal(promptTimeout(5, 'low'), 140_000)
  assert.equal(promptTimeout(1, 'medium'), 90_000)
  assert.equal(promptTimeout(5, 'medium'), 210_000)
  assert.equal(promptTimeout(1, 'high'), 120_000)
  assert.equal(promptTimeout(5, 'high'), 280_000)
  assert.equal(promptTimeout(1, 'xhigh'), 180_000)
  assert.equal(promptTimeout(5, 'xhigh'), 420_000)
  assert.equal(promptTimeout(1, 'extra_high'), 180_000)
  assert.equal(promptTimeout(1, 'max'), 180_000)

  const root = await mkdtemp(join(tmpdir(), 'triage-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'main.cpp'), 'one\ntwo\n')
  const rows = runRows([{ message: 'W1' }, { message: 'W2' }])
  const timeouts: (number | undefined)[] = []
  await runTriage({
    rows,
    root,
    diagnostics,
    effort: 'high',
    concurrency: 1,
    signal: new AbortController().signal,
    abort: () => {},
    onRow: () => {},
    onUsage: () => {},
    estimate: async () => ({ limits: [] }),
    confirm: async () => true,
    request: async (prompt, _signal, _onUsage, timeout) => {
      timeouts.push(timeout)
      if (prompt.startsWith('Triage each warning')) throw timeoutError()
      return JSON.stringify({
        verdict: 'note',
        confidence: 'high',
        reason: 'Fine.',
      })
    },
  })
  assert.deepEqual(timeouts, [160_000, 120_000, 120_000])
})
