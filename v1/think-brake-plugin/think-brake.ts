// think-brake.ts — OpenCode 思考刹车插件 v1.2
//
// 给 OpenCode 的单轮工具调用装一个刹车：模型在同一轮里只读探索
// （反复读文件、搜代码、查网页）却不产出时，逐步收口；到硬上限后
// 直接拦只读工具，只放行写入 / 执行收尾操作。
// 思路取自 DSH 的 think-brake（单轮预算 + 渐进收口 + 硬闸门 + 任务分级），
// 但这是为 OpenCode 的插件 API 从头写的，不含 DSH 的代码。
//
// 安装（二选一）：
//   全局：  cp think-brake.ts ~/.config/opencode/plugins/
//   项目：  cp think-brake.ts .opencode/plugins/
// 然后重启 OpenCode。
// 注意路径是复数 plugins（官方文档的当前写法）。单数 plugin/ 是旧版
// 兼容路径，新版也还认，但别再用它。
//
// 配置：改下面的 CONFIG，重启生效。
//   mode: "auto"   压制（收口提醒 + 硬上限拦只读工具）
//         "remind" 只提醒（只发收口提醒，不拦工具）
//         "off"    关闭
//
// 注意（实话）：
// - OpenCode 插件看不到模型的 reasoning 字符数，所以本插件按「工具调用数」
//   计预算，不按 reasoning 长度。这是和 DSH 版最大的不同。
// - 收口提醒首选 client.session.prompt 插消息；但 OpenCode 会话在模型执行中
//   是锁定的，mid-turn 调 prompt 很可能抛 SessionLockedError 发不出去。
//   所以 v1.1 加了兜底：发不出去的提醒会排队，在下一次只读调用上以错误
//   信息的形式交到模型手里（只拦那一次探索调用，写入 / 执行不受影响）。
//   硬闸门（拦工具）只靠抛错实现，不受提醒成败影响。
// - 预算按轮算：agent 一轮回答结束（session.idle）就清零重算。
// - v1.2 修正（实锤 bug）：V1 的 hook 必须是平铺字符串键
//   "tool.execute.before"。v1.1 用的嵌套写法 tool: { execute: { before } }
//   会被 OpenCode 当成注册一个名叫 execute 的自定义工具，拦截逻辑
//   永远不会触发 —— 等于刹车根本没装上。已按官方迁移指南改成平铺键。

import type { Plugin } from "@opencode-ai/plugin"

const CONFIG = {
  mode: "auto",
  // 软上限：到这个调用数，发第一次收口提醒
  softCalls: 15,
  // 硬上限：到这个调用数，拦只读探索工具
  hardCalls: 30,
  // 同名同参调用放行次数，超出即拦（第 3 次起拦）
  repeatLimit: 2,
  // 复杂任务（本轮动过写入类工具）预算放宽倍数
  complexMultiplier: 2.5,
  // 每轮最多发几次收口提醒
  maxSteersPerTurn: 2,
}

// 只读探索类工具：硬上限后被拦。
const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "list",
  "webfetch",
  "websearch",
])

// 写入 / 执行类工具：永远不拦，收尾靠它们。
// 命中其中任何一个，本轮按复杂任务放宽预算。
const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "apply_patch",
  "bash",
])

const STEER_SOFT =
  "[think-brake] 本轮工具调用已达软上限：停止继续调查，直接动手或作答。不要再读新文件、不要再搜新东西。用已有信息给结论，缺什么直接问用户。"
const STEER_HARD =
  "[think-brake] 本轮工具调用已达硬上限：立即收口。只允许写入 / 执行收尾操作，不再做只读探索。给出现在能给的最好答案，不确定的地方说清楚。"

type TurnState = {
  calls: number
  steers: number
  level: 0 | 1 | 2
  wrote: boolean
  seen: Map<string, number>
  // 上一条没发出去的收口提醒（session 锁定时 prompt 会失败），等下一次只读调用时投递
  pendingSteer: string | null
}

const sessions = new Map<string, TurnState>()

function stateFor(sessionID: string): TurnState {
  let s = sessions.get(sessionID)
  if (!s) {
    s = { calls: 0, steers: 0, level: 0, wrote: false, seen: new Map(), pendingSteer: null }
    sessions.set(sessionID, s)
  }
  return s
}

function budgets(s: TurnState) {
  const m = s.wrote ? CONFIG.complexMultiplier : 1
  return {
    soft: Math.round(CONFIG.softCalls * m),
    hard: Math.round(CONFIG.hardCalls * m),
  }
}

function levelFor(s: TurnState): 0 | 1 | 2 {
  const b = budgets(s)
  if (s.calls >= b.hard) return 2
  if (s.calls >= b.soft) return 1
  return 0
}

// 尽力而为：给模型插一条收口提醒，下一次模型请求就能看到。
// 形状对不上你装的 OpenCode 版本、或会话执行中被锁定时会静默失败，
// 失败时把提醒排队（s.pendingSteer），由下一次只读调用以错误形式投递，
// 不影响硬闸门。
async function steer(client: any, s: TurnState, sessionID: string, text: string) {
  try {
    await client.session.prompt({
      path: { id: sessionID },
      body: {
        parts: [{ type: "text", text }],
        noReply: true,
      },
    })
  } catch {
    // 提醒是建议性的，发不出去就排队，下次只读调用时再交到模型手里
    s.pendingSteer = text
  }
}

export const ThinkBrake: Plugin = async ({ client }) => {
  return {
    event: async ({ event }: any) => {
      const id =
        event.properties?.sessionID ??
        event.properties?.session_id ??
        event.properties?.sessionId ??
        event.properties?.info?.id
      if (!id) return
      if (event.type === "session.created") {
        sessions.set(id, {
          calls: 0,
          steers: 0,
          level: 0,
          wrote: false,
          seen: new Map(),
          pendingSteer: null,
        })
      }
      // agent 一轮回答结束：清零，本轮预算重算
      if (event.type === "session.idle") {
        sessions.delete(id)
      }
    },

    // V1 hook 必须是平铺字符串键 "tool.execute.before"（官方迁移指南原文：
    // "V1 returns hooks by string key"）。嵌套写法会被当成注册自定义工具，
    // 拦截逻辑永远不会触发。v1.1 就是这么错的，v1.2 修掉。
    "tool.execute.before": async (input: any, output: any) => {
      if (CONFIG.mode === "off") return
      const sessionID =
        input.sessionID || input.session_id || input.sessionId || "default"
      const s = stateFor(sessionID)
      const tool = String(input.tool || "")
      const argsKey = tool + ":" + JSON.stringify(output?.args ?? {})

      // 兜底投递（仅 auto 模式）：上一条收口提醒如果因 session 锁定没发出去，
      // 就在下一次只读调用上以错误信息的形式交到模型手里，只拦这一次探索调用。
      // remind 模式下从不拦工具，提醒发不出去就作罢；写入 / 执行类工具不受影响。
      if (CONFIG.mode === "auto" && s.pendingSteer && READ_ONLY_TOOLS.has(tool)) {
        const msg = s.pendingSteer
        s.pendingSteer = null
        throw new Error(msg)
      }

      // 重复闸门：同名同参调用，第 3 次起拦；写入 / 执行类工具永远不拦，
      // 即使参数重复（比如重试一次失败的写入）也不拦。
      if (!WRITE_TOOLS.has(tool)) {
        const seen = (s.seen.get(argsKey) ?? 0) + 1
        s.seen.set(argsKey, seen)
        if (seen > CONFIG.repeatLimit) {
          throw new Error(
            `[think-brake] 重复调用已拦：${tool} 相同参数第 ${seen} 次。换个做法，或直接给结论。`
          )
        }
      }

      s.calls += 1
      if (WRITE_TOOLS.has(tool)) s.wrote = true

      // 渐进收口：只在等级跃迁（0→1、1→2）时提醒，每轮封顶次数
      const level = levelFor(s)
      if (level > s.level && s.steers < CONFIG.maxSteersPerTurn) {
        s.steers += 1
        await steer(client, s, sessionID, level === 1 ? STEER_SOFT : STEER_HARD)
      }
      s.level = level

      // 硬闸门：硬上限后拦只读探索工具；写入 / 执行永远放行
      if (CONFIG.mode === "auto" && level === 2 && READ_ONLY_TOOLS.has(tool)) {
        throw new Error(
          `[think-brake] 硬上限已到：${tool} 是只读探索，已拦截。请直接动手或作答。`
        )
      }
    },
  }
}
