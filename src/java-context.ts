import type { JavaContext } from './prompts.ts'

type Span = {
  start: number
  open: number
  end: number
  header: string
  parent?: Span
}
type Range = { start: number; end: number }
const typeName = /\b(?:class|interface|enum|record)\s+([\p{L}_$][\p{L}\d_$]*)/u
const identifiers = (text: string) =>
  new Set(text.match(/[\p{L}_$][\p{L}\d_$]*/gu) ?? [])
const calls = (code: string) =>
  new Set(Array.from(code.matchAll(/([\w$]+)\s*\(/g), (m) => m[1]))
const methodName = /([\w$]+)\s*\([^()]*\)\s*(?:throws\s+[\w$.,\s]+)?$/

export function indexJava(lines: readonly string[]) {
  const source = lines.join('\n')
  const comments: Range[] = []
  let line = 0
  const masked = source.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""(?:\\[\s\S]|(?!""")[^\\])*?(?:"""|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|\n/g,
    (token) => {
      const start = line
      line += token.split('\n').length - 1
      if (token.startsWith('/')) comments.push({ start, end: line })
      return token.replace(/[^\n]/g, token.startsWith('/') ? ' ' : '0')
    },
  )
  const clean = masked.split('\n')
  const spans: Span[] = []
  let parent: Span | undefined
  let start = 0
  let lineOffset = 0
  let parens = 0
  for (const [number, text] of clean.entries()) {
    const offset = lineOffset
    lineOffset += text.length + 1
    for (const token of text.matchAll(/[(){};]/g)) {
      const mark = token[0]
      const pos = offset + token.index
      if (mark === '(') parens++
      if (mark === ')') parens--
      if (parens !== 0 || mark === '(' || mark === ')') continue
      if (mark === '}') {
        if (parent) {
          parent.end = number
          parent = parent.parent
        }
      } else {
        const raw = masked.slice(start, pos)
        const header = raw.trim()
        if (header || mark === '{') {
          const first = number - raw.trimStart().split('\n').length + 1
          const span: Span = {
            start: first,
            open: number,
            end: number,
            header,
            parent,
          }
          spans.push(span)
          if (mark === '{') parent = span
        }
      }
      start = pos + 1
    }
  }
  // Unclosed constructs must not look like complete bodies.
  const incomplete = !!parent || parens !== 0
  const pkg = /\bpackage\s+([\w.]+)\s*;/.exec(masked)?.[1]
  const imports = Array.from(
    masked.matchAll(/\bimport\s+([\w.]+)\s*;/g),
    (m) => m[1],
  )
  return { lines, clean, spans, comments, incomplete, pkg, imports }
}

export type JavaFile = ReturnType<typeof indexJava>

function containing(file: JavaFile, target: number) {
  const inside = file.spans.filter((s) => s.start <= target && target <= s.end)
  const owner = inside
    .slice()
    .reverse()
    .find((s) => typeName.test(s.header))
  const member = inside.find((s) => s.parent === owner && s !== owner)
  return {
    owner,
    member,
    block: inside
      .slice()
      .reverse()
      .find((s) => s.open < s.end && s !== owner),
  }
}

function signature(span: Span): Range {
  return { start: span.start, end: span.open }
}

function fieldName(span: Span) {
  if (span.open !== span.end) return
  return /([\w$]+)\s*(?:\[\s*\]\s*)*$/.exec(span.header.split('=')[0])?.[1]
}

function declaredType(code: string, variable: string) {
  for (const m of code.matchAll(
    /\b([A-Z][\w$]*)\s*(?:<[^;{}]+>)?\s+([\w$]+)\b/g,
  ))
    if (m[2] === variable) return m[1]
}

function receiverType(file: JavaFile, target: number, receiver?: string) {
  const { owner, member } = containing(file, target)
  const own = typeName.exec(owner?.header ?? '')?.[1]
  if (!receiver || receiver === 'this') return own
  if (/^[A-Z]/.test(receiver)) return receiver
  const local =
    member &&
    declaredType(
      file.clean.slice(member.start, target + 1).join('\n'),
      receiver,
    )
  return (
    local ||
    declaredType(
      file.spans
        .filter((s) => s.parent === owner && fieldName(s) === receiver)
        .map((s) => s.header)
        .join('\n'),
      receiver,
    )
  )
}

function qualifiedType(file: JavaFile, type: string) {
  const imported = file.imports.find((n) => n.endsWith('.' + type))
  return imported ?? (file.pkg ? file.pkg + '.' + type : type)
}

export type JavaSymbol = {
  type: string
  name: string
  method: boolean
  parameter?: string
  construction?: boolean
  variadic?: boolean
  arity?: number
}

function argumentsOf(text: string) {
  let depth = 1,
    commas = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if ('([{'.includes(ch)) depth++
    if (')]}'.includes(ch)) depth--
    if (ch === ',' && depth === 1) commas++
    if (!depth)
      return {
        count: text.slice(0, i).trim() ? commas + 1 : 0,
        rest: text.slice(i + 1),
      }
  }
}

function parameterShape(params: string) {
  return {
    arity: argumentsOf(params.replace(/<(?:[^<>]|<[^<>]*>)*>/g, '') + ')')
      ?.count,
    variadic: params.includes('...'),
  }
}

function acceptsCount(symbol: JavaSymbol, count: number) {
  if (symbol.arity === undefined) return false
  return symbol.variadic ? count >= symbol.arity - 1 : count === symbol.arity
}

function constructorParams(span: Span, name: string) {
  const bare = span.header
    .replace(/@[\w.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*/g, '')
    .trim()
  const declaration =
    /^(?:(?:public|protected|private)\s+)?(?:<[^>]+>\s*)?([\w$]+)\s*\(([\s\S]*)\)\s*(?:throws\s+[\w.,\s]+)?$/.exec(
      bare,
    )
  if (declaration?.[1] === name) return declaration[2]
}

function enclosingTypeName(file: JavaFile, owner: Span) {
  const names = []
  for (let s: Span | undefined = owner; s; s = s.parent) {
    const name = typeName.exec(s.header)?.[1]
    if (name) names.unshift(name)
  }
  return [file.pkg, ...names].filter(Boolean).join('.')
}

function constructorExamples(file: JavaFile, symbol: JavaSymbol) {
  const examples = new Map<string, Range[]>()
  for (const span of file.spans) {
    for (const call of span.header.matchAll(
      /\bnew\s+([\w$.]+)\s*(?:<[^;()]*>)?\s*\(|\b(this|super)\s*\(/g,
    )) {
      const args = argumentsOf(span.header.slice(call.index + call[0].length))
      if (!args || !acceptsCount(symbol, args.count)) continue
      const { owner } = containing(file, span.start)
      if (call[1]) {
        const name = call[1]
        const parts = name.split('.')
        if (parts.at(-1) !== symbol.name) continue
        const qualified = [
          qualifiedType(file, parts[0]),
          ...parts.slice(1),
        ].join('.')
        const withinOwner =
          owner && symbol.type === enclosingTypeName(file, owner) + '.' + name
        if (
          name !== symbol.type &&
          qualified !== symbol.type &&
          !withinOwner &&
          !(
            owner &&
            enclosingTypeName(file, owner) === symbol.type &&
            name === symbol.name
          )
        )
          continue
      } else if (call[2] === 'this') {
        if (!owner || enclosingTypeName(file, owner) !== symbol.type) continue
      } else {
        if (
          !javaBases(file, span.start, 'type').some(
            (base) =>
              base === symbol.type || qualifiedType(file, base) === symbol.type,
          )
        )
          continue
      }
      examples.set('construction', [signature(span)])
      return examples
    }
  }
  return examples
}

export function evidenceSymbols(
  file: JavaFile,
  target: number,
  mode: JavaContext,
  subject: string,
) {
  const { member, owner } = containing(file, target)
  const symbols: JavaSymbol[] = []
  const add = (expression: string) => {
    const match = /^(?:(\w+)\s*\.\s*)?(\w+)\s*(\()?/.exec(expression.trim())
    if (!match || /^(null|new|true|false)\b/.test(match[0])) return
    const [, receiver, name, call] = match
    const type = receiverType(file, target, receiver)
    if (type)
      symbols.push({ type: qualifiedType(file, type), name, method: !!call })
  }
  if (mode === 'parameter' && owner && member) {
    const name = typeName.exec(owner.header)![1]
    const params = constructorParams(member, name)
    if (params !== undefined)
      symbols.push({
        name,
        type: enclosingTypeName(file, owner),
        method: false,
        construction: true,
        ...parameterShape(params),
      })
  } else if (mode === 'result') {
    const statement =
      file.spans.find(
        (s) =>
          s.start <= target &&
          target <= s.open &&
          s.header.includes(subject + '('),
      )?.header ?? file.clean[target]
    const invocation = Array.from(
      statement.matchAll(/(?:([\w$]+)\s*\.\s*)?([\w$]+)\s*\(/g),
    ).find((m) => m[2] === subject)
    if (invocation) {
      add(invocation[0])
      if (symbols[0])
        symbols[0].arity = argumentsOf(
          statement.slice(invocation.index + invocation[0].length),
        )?.count
    }
  } else if (mode === 'origin' && member) {
    const names = new Set([subject])
    add(subject)
    for (const s of file.spans.slice().reverse()) {
      if (s.start < member.start || s.start > target) continue
      const assignment = /([\w$]+)\s*=\s*(?!=)([\s\S]+)/.exec(s.header)
      if (!assignment || !names.has(assignment[1])) continue
      const rhs = assignment[2].trim()
      add(rhs)
      if (/^[\w$]+$/.test(rhs)) names.add(rhs)
    }
    const declaration = methodName.exec(member.header)
    if (declaration && owner && !/\bprivate\b/.test(member.header)) {
      const params = declaration[0].slice(
        declaration[0].indexOf('(') + 1,
        declaration[0].lastIndexOf(')'),
      )
      for (const variable of names) {
        if (/^[\w$]+$/.test(variable) && identifiers(params).has(variable)) {
          symbols.push({
            type: qualifiedType(file, typeName.exec(owner.header)![1]),
            name: declaration[1],
            method: true,
            parameter: variable,
            ...parameterShape(params),
          })
          break
        }
      }
    }
    for (const symbol of symbols.filter((s) => !s.method)) {
      const field = file.spans.find(
        (s) => s.parent === owner && fieldName(s) === symbol.name,
      )
      if (field?.header.includes('='))
        add(field.header.slice(field.header.indexOf('=') + 1))
    }
  }
  return symbols
}

export function symbolDeclaration(file: JavaFile, symbol: JavaSymbol) {
  return file.spans
    .filter((s) => {
      const owner = typeName.exec(s.parent?.header ?? '')?.[1]
      return (
        owner &&
        qualifiedType(file, owner) === symbol.type &&
        (symbol.arity === undefined ||
          s.header.includes('...') ||
          argumentsOf(
            (methodName.exec(s.header)?.[0] ?? '').replace(/^[^(]*\(/, ''),
          )?.count === symbol.arity) &&
        (symbol.method ? methodName.exec(s.header)?.[1] : fieldName(s)) ===
          symbol.name
      )
    })
    .map((s) => s.start)
}

function resultUse(prefix: string, rest: string) {
  if (prefix.includes('->')) return
  while (prefix) {
    const control = /^(?:if|while|for)\s*\(/.exec(prefix)
    if (!control) break
    const condition = argumentsOf(prefix.slice(control[0].length))
    if (!condition) return control[0].startsWith('for') ? undefined : 'used'
    prefix = condition.rest.trim()
  }
  if (!prefix && !rest.trim()) return 'discarded'
  if (/\b(?:return|throw|yield)\b|[=(,]/.test(prefix) || rest.trim())
    return 'used'
}

export function resultExamples(
  file: JavaFile,
  symbol: JavaSymbol,
  skipLine?: number,
) {
  if (symbol.construction) return constructorExamples(file, symbol)
  const examples = new Map<string, Range[]>()
  for (const s of file.spans) {
    if (
      !s.header.includes(symbol.name) ||
      typeName.test(s.header) ||
      (methodName.exec(s.header)?.[1] === symbol.name &&
        s.parent &&
        typeName.test(s.parent.header))
    )
      continue
    for (const call of s.header.matchAll(
      /(?:([\w$]+)\s*\.\s*)?([\w$]+)\s*\(/g,
    )) {
      if (call[2] !== symbol.name) continue
      const type = receiverType(file, s.start, call[1])
      if (!type || qualifiedType(file, type) !== symbol.type) continue
      const after = s.header.slice(call.index + call[0].length)
      const args = argumentsOf(after)
      if (!args || !acceptsCount(symbol, args.count)) continue
      if (skipLine !== undefined && s.start <= skipLine && skipLine <= s.open)
        continue
      const prefix = s.header.slice(0, call.index).trim()
      if (prefix.endsWith('.')) continue
      const kind = symbol.parameter ? 'argument' : resultUse(prefix, args.rest)
      if (!kind) continue
      if (examples.has(kind)) continue
      const context = [signature(s)]
      for (let scope = s.parent; scope; scope = scope.parent) {
        context.unshift(signature(scope))
        if (typeName.test(scope.header)) break
      }
      examples.set(kind, context)
    }
  }
  return examples
}

export function javaBases(file: JavaFile, target: number, mode: JavaContext) {
  const { owner, member } = containing(file, target)
  if (
    (mode === 'override' || mode === 'parameter') &&
    !/@(?:java\.lang\.)?Override\b/.test(member?.header ?? '')
  )
    return []
  const declaration = owner?.header
    .slice(owner.header.search(typeName))
    .replace(/<(?:[^<>]|<[^<>]*>)*>/g, '')
  const clause = declaration
    ?.split(/\bpermits\b/)[0]
    .match(/\b(?:extends|implements)\s+([\w.,\s]+)/)?.[1]
  return (
    clause
      ?.split(/\s*(?:,|\bimplements\b)\s*/)
      .map((s) => s.trim())
      .filter((s) => /^[\w.]+$/.test(s)) ?? []
  )
}

export function javaExcerpt(
  file: JavaFile,
  targets: number[],
  mode: JavaContext,
  budget: number,
  baseName?: string,
  subject = '',
) {
  const selected = new Set<number>()
  let omitted = false
  let available = budget
  const add = (range: Range, required = false) => {
    let cost = 0
    for (let i = range.start; i <= range.end; i++) {
      if (!selected.has(i)) cost += Math.min(file.lines[i].length, 1200) + 15
      if (!required && cost > available) {
        omitted = true
        return false
      }
    }
    for (let i = range.start; i <= range.end; i++) selected.add(i)
    available -= cost
    return true
  }
  for (const target of targets) add({ start: target, end: target }, true)
  if (baseName) {
    const owner = file.spans.find(
      (s) => typeName.exec(s.header)?.[1] === baseName,
    )
    if (owner) {
      add(signature(owner))
      for (const s of file.spans) if (s.parent === owner) add(signature(s))
    }
  }
  for (const target of targets) {
    const { owner, member, block } = containing(file, target)
    if (owner) add(signature(owner))
    if (mode === 'comment') {
      const comment = file.comments.find(
        (c) => c.start <= target && target <= c.end,
      )
      if (comment) add(comment)
      continue
    }
    if (mode === 'field' && owner && subject) {
      for (const span of file.spans) {
        if (!identifiers(span.header).has(subject)) continue
        let scope: Span | undefined = span
        while (scope && scope !== owner) {
          if (scope !== span && typeName.test(scope.header)) break
          scope = scope.parent
        }
        if (scope !== owner) continue
        add(signature(span))
        for (
          let scope: Span | undefined = span.parent;
          scope && scope !== owner;
          scope = scope.parent
        ) {
          if (
            scope.parent === owner ||
            /\bsynchronized\s*\(/.test(scope.header)
          )
            add(signature(scope))
        }
      }
      continue
    }
    if (member) {
      add(signature(member))
      const doc = file.comments.find(
        (c) =>
          c.end === member.start - 1 &&
          file.lines[c.start].trimStart().startsWith('/**'),
      )
      if (doc) add(doc)
      const body = mode === 'block' ? (block ?? member) : member
      if (!add(body)) {
        if (block && block !== body) add(block)
        // Preserve controlling conditions when a body exceeds the budget.
        for (let s = block; s && s !== owner; s = s.parent) add(signature(s))
        const used = identifiers(file.clean[target])
        for (const statement of file.spans.slice().reverse()) {
          if (statement.start < member.start || statement.end > member.end)
            continue
          if (
            statement.end === statement.open &&
            statement.start <= target &&
            target <= statement.end
          ) {
            add(statement)
          } else if (statement.end < target) {
            const assigned = /([\w$]+)\s*=(?!=)/.exec(statement.header)?.[1]
            if (assigned && used.has(assigned)) add(signature(statement))
          }
        }
      }
    } else if (!owner) {
      const statement = file.spans.find(
        (s) => s.start <= target && target <= s.end,
      )
      if (statement) add(statement)
      else omitted = true
    }
    if (mode === 'parameter' && owner && member) {
      const name = typeName.exec(owner.header)![1]
      const params = constructorParams(member, name)
      if (params !== undefined) {
        for (const other of file.spans) {
          if (
            other.parent === owner &&
            other !== member &&
            constructorParams(other, name) !== undefined
          ) {
            if (!add(other)) add(signature(other))
          }
        }
        const type = declaredType(params, subject)
        if (type) {
          for (const local of file.spans) {
            const creation =
              /^([\w$]+)\s+([\w$]+)\s*=\s*new\s+([\w$]+)\s*\(/.exec(
                local.header,
              )
            if (
              !local.parent ||
              creation?.[1] !== type ||
              creation[2] !== subject ||
              creation[3] !== type
            )
              continue
            const scope = containing(file, local.start)
            let enclosing: Span | undefined = owner
            while (enclosing && enclosing !== scope.owner)
              enclosing = enclosing.parent
            if (!enclosing || !scope.member) continue
            add(signature(scope.owner!))
            add(signature(scope.member))
            add(signature(local))
            for (const use of file.spans) {
              if (
                use.start > local.open &&
                use.end <= local.parent.end &&
                use.parent === local.parent &&
                identifiers(use.header).has(subject)
              )
                add(signature(use))
            }
          }
        }
      }
    }
    if (owner && mode === 'type') {
      for (const s of file.spans) if (s.parent === owner) add(signature(s))
    }
    if (owner && member && (mode === 'calls' || mode === 'origin')) {
      const name = methodName.exec(member.header)?.[1]
      const evidence =
        mode === 'origin' && subject
          ? evidenceSymbols(file, target, mode, subject)
          : []
      const own = qualifiedType(file, typeName.exec(owner.header)![1])
      const local = evidence.filter((s) => s.type === own && !s.parameter)
      const atWarning = evidence.length
        ? new Set(local.filter((s) => s.method).map((s) => s.name))
        : calls(file.clean[target])
      const used = evidence.length
        ? new Set(local.filter((s) => !s.method).map((s) => s.name))
        : identifiers(file.clean[target])
      const fields = new Set<string>()
      for (const s of file.spans) {
        if (s.parent !== owner || s.end !== s.open) continue
        const field = fieldName(s)
        if (field && used.has(field)) {
          fields.add(field)
          add(s)
        }
      }
      for (const s of file.spans) {
        if (s.parent !== owner || s === member) continue
        const candidate = methodName.exec(s.header)?.[1]
        if (!candidate) continue
        if (atWarning.has(candidate)) add(s)
        for (let i = s.open; i <= s.end; i++) {
          const line = file.clean[i]
          const code = i === s.open ? line.slice(line.indexOf('{') + 1) : line
          const needsCaller =
            mode === 'calls' ||
            !subject ||
            (identifiers(member.header).has(subject) && !subject.includes('.'))
          const callsMember = needsCaller && name && calls(code).has(name)
          const writesField = Array.from(
            code.matchAll(/([\w$]+)\s*=(?!=)/g),
            (m) => m[1],
          ).some((f) => fields.has(f))
          if (callsMember || writesField) {
            add(signature(s))
            add({ start: i, end: i })
            const { block } = containing(file, i)
            for (let scope = block; scope && scope !== s; scope = scope.parent)
              add(signature(scope))
          }
        }
      }
    }
  }
  const output: string[] = []
  let previous = -1
  for (const i of [...selected].sort((a, b) => a - b)) {
    if (previous >= 0 && i > previous + 1) output.push('…')
    const line = file.lines[i]
    output.push(
      `${targets.includes(i) ? '>>' : '  '} ${i + 1} | ${line.length > 1200 ? line.slice(0, 1200) + ' … [line truncated]' : line}`,
    )
    previous = i
  }
  if (omitted || file.incomplete)
    output.push('[Partial Java context; omitted code is unknown.]')
  return output.join('\n')
}
