/**
 * dsh-session-handoff 纯决策层测试。
 *
 * 每个判据都配一个「尸体样本」——证明它会拦，而不只是证明好东西能过。
 * 判据打在值/结构上，不打在整段文案上（文案会变，值不会）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractMessages,
  lastEventTime,
  pickPreviousSession,
  renderHandoff,
  shortId,
} from '../lib/handoff.js'

/** 一条主人真实说的话（source.kind = 'user'）。 */
const humanMessage = (text, time = 1000) => ({
  type: 'user/message',
  time,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})

/** 一条框架注入的运行期上下文（同为 user 角色，但不是对话）。 */
const runtimeContextMessage = (text, time = 1000) => ({
  type: 'user/message',
  time,
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'runtime-context' } },
})

/** 一条助手回复（含一个工具调用块，必须被忽略）。 */
const assistantMessage = (text, time = 1001) => ({
  type: 'assistant/message',
  time,
  data: {
    role: 'assistant',
    content: [
      { type: 'text', text },
      { type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'x' } },
    ],
  },
})

const header = (over) => ({ id: 'session-aaaa1111', createdAt: 1000, cwd: 'E:\\alice', ...over })

const probe = (over = {}, headerOver = {}) => ({
  header: header(headerOver),
  lastEventTime: 2000,
  dialogueCount: 3,
  ...over,
})

const pickDefaults = { currentId: 'session-current', now: 10_000, maxAgeMs: 60_000, sameWorkspaceOnly: true, cwd: 'E:\\alice' }

test('extractMessages 只取真实对话，框架注入的 user 消息不是对话', () => {
  const events = [
    humanMessage('主人说的话'),
    runtimeContextMessage('Current runtime context. This snapshot supersedes…'),
    assistantMessage('爱丽丝的回复'),
  ]
  const messages = extractMessages(events)
  assert.equal(messages.length, 2, '注入的运行期上下文不该被当成对话')
  assert.deepEqual(
    messages.map((m) => [m.role, m.text]),
    [['user', '主人说的话'], ['assistant', '爱丽丝的回复']],
  )
})

test('extractMessages 尸体：只有非文本块 / 脏形状时返回空且不抛', () => {
  const events = [
    { type: 'assistant/message', time: 1, data: { content: [{ type: 'tool_use', id: 'x' }] } },
    { type: 'tool/call', time: 2, data: { name: 'read' } },
    null,
    'not-an-event',
    [],
    { noType: true },
  ]
  assert.deepEqual(extractMessages(events), [])
})

test('pickPreviousSession 挑最近的一场新鲜对话', () => {
  const candidates = [
    probe({ header: header({ id: 'session-old', createdAt: 1000 }), lastEventTime: 3000 }),
    probe({ header: header({ id: 'session-new', createdAt: 5000 }), lastEventTime: 9000 }),
  ]
  const picked = pickPreviousSession(candidates, pickDefaults)
  assert.equal(picked?.header.id, 'session-new')
})

test('pickPreviousSession 尸体：子代理 / fork / 过期 / 无对话 / 他人工作目录 一律被拦', () => {
  const cases = [
    ['子代理会话', probe({}, { id: 'session-sub', origin: 'subagent' })],
    ['fork 出来的会话', probe({}, { id: 'session-fork', parentSession: 'session-parent' })],
    ['过期会话', probe({ lastEventTime: -60_000 }, { id: 'session-stale' })],
    ['没有真实对话', probe({ dialogueCount: 0 }, { id: 'session-empty' })],
    ['另一个工作目录', probe({}, { id: 'session-other', cwd: 'D:\\其它' })],
    ['当前会话自身', probe({}, { id: 'session-current' })],
  ]
  for (const [label, candidate] of cases) {
    assert.equal(pickPreviousSession([candidate], pickDefaults), undefined, `${label} 不该被选中`)
  }
  // 反面对照：同一批样本里放一个合法候选，它必须被选中（证明装置没整体失灵）
  const legit = probe({}, { id: 'session-legit' })
  assert.equal(pickPreviousSession([...cases.map(([, c]) => c), legit], pickDefaults)?.header.id, 'session-legit')
})

test('pickPreviousSession 可在配置里关掉「只衔接同目录」', () => {
  const candidate = probe({}, { id: 'session-other', cwd: 'D:\\其它' })
  assert.equal(
    pickPreviousSession([candidate], { ...pickDefaults, sameWorkspaceOnly: false })?.header.id,
    'session-other',
  )
})

test('renderHandoff 首行声明「不是新指令」，并只引用尾部若干条', () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `第 ${index} 条`,
  }))
  const text = renderHandoff(probe({ dialogueCount: 20 }), messages, {
    maxChars: 1000,
    messageChars: 50,
    maxMessages: 3,
    formatTime: () => '2026-09-30 21:50',
  })
  assert.match(text.split('\n')[0], /交接/)
  assert.match(text, /不是新指令/)
  assert.match(text, /第 19 条/)
  assert.doesNotMatch(text, /第 0 条/, '只引用尾部，不该回卷到最开头')
})

test('renderHandoff 遵守字符预算（逐条回填，超预算即停）', () => {
  const messages = Array.from({ length: 50 }, (_, index) => ({ role: 'assistant', text: 'x'.repeat(200) }))
  const text = renderHandoff(probe({ dialogueCount: 50 }), messages, {
    maxChars: 600,
    messageChars: 200,
    maxMessages: 50,
    formatTime: () => 'T',
  })
  assert.ok(text.length <= 600, `交接块长度 ${text.length} 应落在预算 600 内`)
  assert.ok(text.length > 0)
})

test('renderHandoff 无消息时返回空串（调用方据此跳过注入）', () => {
  assert.equal(
    renderHandoff(probe(), [], { maxChars: 500, messageChars: 50, maxMessages: 5, formatTime: () => 'T' }),
    '',
  )
})

test('lastEventTime 从尾部取最近的时间戳，脏形状不干扰', () => {
  assert.equal(lastEventTime([{ type: 'a', time: 5 }, { type: 'b', time: 9 }, null]), 9)
  assert.equal(lastEventTime([{ type: 'a' }, { type: 'b' }]), undefined)
  assert.equal(lastEventTime([]), undefined)
})

test('shortId 去掉 session- 前缀并截断到 8 位', () => {
  assert.equal(shortId('session-3f7f23ba-4d74-479c'), '3f7f23ba')
  assert.equal(shortId('ce61790d-fff6'), 'ce61790d')
})
