import assert from 'node:assert/strict'
import { test } from 'node:test'
import { highlightJava } from '../src/highlight.mts'

const kinds = (code: string) =>
  highlightJava(code).tokens.map(({ text, kind }) => [text, kind])

test('classifies keywords, literals, types, numbers, and annotations', () => {
  assert.deepEqual(kinds('@Override public int x = 0xFF;'), [
    ['@Override', 'ann'],
    [' ', ''],
    ['public', 'kw'],
    [' ', ''],
    ['int', 'kw'],
    [' ', ''],
    ['x', ''],
    [' = ', ''],
    ['0xFF', 'num'],
    [';', ''],
  ])
  assert.deepEqual(kinds('String s = null;'), [
    ['String', 'type'],
    [' ', ''],
    ['s', ''],
    [' = ', ''],
    ['null', 'num'],
    [';', ''],
  ])
})

test('keeps strings and line comments intact', () => {
  assert.deepEqual(kinds('f("// not a comment", \'x\'); // tail'), [
    ['f', ''],
    ['(', ''],
    ['"// not a comment"', 'str'],
    [', ', ''],
    ["'x'", 'str'],
    ['); ', ''],
    ['// tail', 'com'],
  ])
})

test('carries block comments across lines', () => {
  const open = highlightJava('int a; /* start')
  assert.equal(open.state, 'comment')
  assert.deepEqual(open.tokens.at(-1), { text: '/* start', kind: 'com' })
  const middle = highlightJava('still comment', 'comment')
  assert.equal(middle.state, 'comment')
  assert.deepEqual(middle.tokens, [{ text: 'still comment', kind: 'com' }])
  const closed = highlightJava('end */ int b;', 'comment')
  assert.equal(closed.state, 'code')
  assert.deepEqual(closed.tokens.slice(0, 2), [
    { text: 'end */', kind: 'com' },
    { text: ' ', kind: '' },
  ])
  assert.deepEqual(closed.tokens.slice(2), [
    { text: 'int', kind: 'kw' },
    { text: ' ', kind: '' },
    { text: 'b', kind: '' },
    { text: ';', kind: '' },
  ])
})

test('/*/ does not close a block comment', () => {
  assert.equal(highlightJava('/*/').state, 'comment')
  assert.equal(highlightJava('/**/').state, 'code')
})

test('keeps comment markers and escaped quotes inside Java text blocks', () => {
  const open = highlightJava('String s = """')
  assert.equal(open.state, 'textBlock')
  const body = String.raw`/* and \"""`
  const middle = highlightJava(body, open.state)
  assert.deepEqual(middle.tokens, [{ text: body, kind: 'str' }])
  const closed = highlightJava('"""; return s;', middle.state)
  assert.equal(closed.state, 'code')
  assert.deepEqual(closed.tokens[2], { text: 'return', kind: 'kw' })
})
