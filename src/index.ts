/**
 * dsh-session-handoff — 会话自动衔接。
 *
 * **唯一作用**：新建会话时，自动把「上一场会话」的尾部对话作为一段**交接材料**
 * 注入本会话的动态上下文，使新会话不必从头解释上下文。
 *
 * 落位机制：`session/created`（`{ global: true }` 才能收到所有会话）里用
 * `carrierKeyOf(this)` 取出该会话的 **scope key**（`Scoped<T>` 是 routing-only 载体，
 * 本身没有 Context API，所以不能往它上面注册）。动态上下文**全局注册一次**，
 * `text` 按本次装配的 `AssembleContext.scope` 查表返回——非目标会话返回空串，
 * 而「空文本不贡献任何内容」是 `PromptContext` 的既定语义 ⇒ 天然只影响被衔接的那一场会话。
 *
 * 反定位：
 * - 不做 fork（全量继承历史）——那是 `sessions.fork` 的职责，衔接只给「尾部摘录」；
 * - 不改工具面、不改系统提示词（`section` 是请求前部的稳定规则，与「动态历史材料」不符）；
 * - 不做摘要生成（不调模型）——只做确定性的尾部摘录，成本为 0 且可复现。
 *
 * 证据纪律：每次注入/跳过都落一行侧车 `<DSH_HOME>/session-handoff-trace.jsonl`，
 * 观测本身吞错，绝不反噬会话创建。
 *
 * @module dsh-session-handoff
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// 声明合并：`ctx.systemPrompt` 由 `@deepseek-ai/dsh-system-prompt` 提供，
// `ctx.sessionQuery` 由 `@deepseek-ai/dsh-session-query` 提供；两者都必须进入编译单元，
// 否则 tsc 报 Property does not exist（纯类型导入，不产生运行时代码）。
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { carrierKeyOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
import z from '@deepseek-ai/schemastery'
import {
  extractMessages,
  lastEventTime,
  pickPreviousSession,
  renderHandoff,
  type HandoffMessage,
  type SessionProbe,
} from './handoff.js'

/** 插件名（与 `cordis.patch.yml` 的 id `session-handoff` 对齐）。 */
export const name = 'session-handoff'

/** 硬依赖两个既有服务：提示词装配 + 会话查询。 */
export const inject = ['systemPrompt', 'sessionQuery'] as const

export interface Config {
  enabled: boolean
  /** 新鲜度窗口（分钟）：上一场会话的最后活动早于此窗口则不衔接。 */
  maxAgeMinutes: number
  /** 交接块字符预算。 */
  maxChars: number
  /** 单条消息字符上限。 */
  messageChars: number
  /** 最多引用多少条消息。 */
  maxMessages: number
  /** 是否只衔接同一工作目录的会话。 */
  sameWorkspaceOnly: boolean
  /** 最多向前探查几个候选会话（每个候选都要读日志，故设上限）。 */
  maxCandidates: number
  /** 动态上下文排序位（越大越靠后）。 */
  order: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  maxAgeMinutes: z.number().default(720),
  maxChars: z.number().default(3000),
  messageChars: z.number().default(400),
  maxMessages: z.number().default(8),
  sameWorkspaceOnly: z.boolean().default(true),
  maxCandidates: z.number().default(3),
  order: z.number().default(850),
})

/** 侧车轨迹路径（观测用；写失败不影响主流程）。 */
function tracePath(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'session-handoff-trace.jsonl')
}

/**
 * 落一行轨迹。
 *
 * 刻意空吞：观测层的失败绝不允许反噬会话创建——这是本模块唯一的空 catch，
 * 其存在理由就是「观测不反噬主流程」。
 */
function trace(record: Record<string, unknown>): void {
  try {
    appendFileSync(tracePath(), `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`)
  } catch {
    // 见上方 JSDoc：观测失败不影响主流程。
  }
}

/** 本地时间到分钟（交接块里给到分钟即可，更细的精度只是噪音）。 */
function formatTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return

  // 声明式依赖已保证就绪（inject 里的 sessionQuery）。此前用 ctx.get() 探测，
  // 会与加载顺序赛跑：探测失败时插件静默变成「什么都不做」。
  const engine = ctx.sessionQuery

  /** 每个会话 scope 当前应注入的交接文本；key 是会话的 ScopeKey。 */
  const handoffs = new Map<ScopeKey, string>()

  ctx.systemPrompt.context({
    name: 'session-handoff',
    order: config.order,
    // 空文本不贡献内容 ⇒ 未命中交接的会话完全不受影响。
    text: (assembly) => (assembly.scope === undefined ? '' : handoffs.get(assembly.scope) ?? ''),
  })

  // 启动自报：证明「这个构建真的被加载并注册了监听」。没有这一行，
  // 「插件没加载」与「加载了但从未收到会话创建事件」在外部观测上完全一样。
  trace({
    stage: 'ready',
    order: config.order,
    maxAgeMinutes: config.maxAgeMinutes,
    sameWorkspaceOnly: config.sameWorkspaceOnly,
  })

  ctx.on(
    'session/created',
    function (session) {
      const header = session.header
      if (header.origin === 'subagent') {
        trace({ stage: 'filtered', session: header.id, reason: 'subagent' })
        return
      }
      if (header.parentSession !== undefined) {
        trace({ stage: 'filtered', session: header.id, reason: 'fork-child' })
        return
      }
      // 「新会话」的本质是**这个会话自己还没有真实对话**，不是「创建时间新」。
      // 实测教训（2026-09-30）：GUI 的「新会话」会复用一个既有的空白会话 id
      // （21:28 建的空会话，22:05 点「新会话」时仍用它），按 createdAt 判新鲜度
      // 会把它误判成「恢复的老会话」而拒绝注入。改按内容判据。
      const ownDialogue = extractMessages(session.snapshotEvents()).length
      if (ownDialogue > 0) {
        trace({ stage: 'filtered', session: header.id, reason: 'has-dialogue', dialogue: ownDialogue })
        return
      }

      const key = carrierKeyOf(this)
      if (key === undefined) {
        trace({ stage: 'filtered', session: header.id, reason: 'no-scope-key' })
        return
      }

      const now = Date.now()

      void (async () => {
        try {
          const picked = await loadPreviousHandoff(engine, header, config, now)
          if (picked === undefined) {
            trace({ stage: 'skip', session: header.id, reason: 'no-fresh-dialogue' })
            return
          }
          handoffs.set(key, picked.text)
          trace({
            stage: 'injected',
            session: header.id,
            from: picked.sourceId,
            chars: picked.text.length,
            messages: picked.messageCount,
          })
        } catch (error: unknown) {
          trace({ stage: 'error', session: header.id, error: String(error) })
        }
      })()
    },
    { global: true },
  )

  ctx.on(
    'session/disposed',
    function () {
      const key = carrierKeyOf(this)
      if (key !== undefined) handoffs.delete(key)
    },
    { global: true },
  )
}

/** 一次成功衔接的结果。 */
interface HandoffResult {
  text: string
  sourceId: string
  messageCount: number
}

/**
 * 读取上一场会话并渲染交接块。
 *
 * 候选先按 `createdAt` 降序取前 `maxCandidates` 个（读日志是重活，必须设上限），
 * 逐个观察；第一个满足全部判据的即采用。
 */
async function loadPreviousHandoff(
  engine: SessionQueryEngine,
  header: SessionHeader,
  config: Config,
  now: number,
): Promise<HandoffResult | undefined> {
  const records = await engine.listSessions()
  const shortlist = records
    .filter((record) => record.header.id !== header.id && record.header.origin !== 'subagent')
    .sort((a, b) => b.header.createdAt - a.header.createdAt)
    .slice(0, Math.max(1, config.maxCandidates))

  for (const record of shortlist) {
    let observation: Awaited<ReturnType<SessionQueryEngine['observeSession']>> | undefined
    try {
      observation = await engine.observeSession(record.header.id, { projectionMode: 'none' })
      const events = observation.events
      const messages = extractMessages(events)
      const probe: SessionProbe = {
        header: record.header,
        lastEventTime: lastEventTime(events) ?? record.header.createdAt,
        dialogueCount: messages.length,
      }
      const picked = pickPreviousSession([probe], {
        currentId: header.id,
        now,
        maxAgeMs: config.maxAgeMinutes * 60_000,
        sameWorkspaceOnly: config.sameWorkspaceOnly,
        ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
      })
      if (picked === undefined) continue
      const text = renderHandoff(picked, messages, {
        maxChars: config.maxChars,
        messageChars: config.messageChars,
        maxMessages: config.maxMessages,
        formatTime,
      })
      if (text === '') continue
      return { text, sourceId: record.header.id, messageCount: messages.length }
    } catch (error: unknown) {
      trace({ stage: 'candidate-error', candidate: record.header.id, error: String(error) })
    } finally {
      observation?.[Symbol.dispose]()
    }
  }
  return undefined
}

/** 供测试与外部复用的结构化导出。 */
export type { HandoffMessage, SessionProbe }
