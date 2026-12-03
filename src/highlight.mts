export type JavaState = 'code' | 'comment' | 'textBlock'

type CodeToken = { text: string; kind: string }

const keywords = new Set(
  'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record sealed permits yield'.split(
    ' ',
  ),
)
const literals = new Set(['true', 'false', 'null'])

const pattern =
  /\/\*[\s\S]*?(?:\*\/|$)|\/\/.*|"""[ \t\f]*$|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|@[A-Za-z_$][\w$]*|0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?[fFdDlL]?|[A-Za-z_$][\w$]*/g

function kindOf(text: string): string {
  if (text.startsWith('//') || text.startsWith('/*')) return 'com'
  if (text[0] === '"' || text[0] === "'") return 'str'
  if (text[0] === '@') return 'ann'
  if (text[0] >= '0' && text[0] <= '9') return 'num'
  if (keywords.has(text)) return 'kw'
  if (literals.has(text)) return 'num'
  if (/^[A-Z]/.test(text)) return 'type'
  return ''
}

export function highlightJava(
  code: string,
  state: JavaState = 'code',
): { tokens: CodeToken[]; state: JavaState } {
  const tokens: CodeToken[] = []
  let last = 0
  if (state !== 'code') {
    const end =
      state === 'comment'
        ? /^.*?\*\//s.exec(code)
        : /^(?:\\[\s\S]|(?!""")[^\\])*"""/.exec(code)
    const text = end?.[0] ?? code
    if (text) tokens.push({ text, kind: state === 'comment' ? 'com' : 'str' })
    if (!end) return { tokens, state }
    last = text.length
    state = 'code'
  }
  const matcher = new RegExp(pattern)
  matcher.lastIndex = last
  for (const match of code.matchAll(matcher)) {
    const text = match[0]
    if (match.index! > last)
      tokens.push({ text: code.slice(last, match.index), kind: '' })
    tokens.push({ text, kind: kindOf(text) })
    if (text.startsWith('"""')) state = 'textBlock'
    // A closed block comment is at least /**/; /*/ stays open.
    if (text.startsWith('/*') && !(text.length > 3 && text.endsWith('*/')))
      state = 'comment'
    last = match.index! + text.length
  }
  if (last < code.length) tokens.push({ text: code.slice(last), kind: '' })
  return { tokens, state }
}
