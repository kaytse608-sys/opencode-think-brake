// think-brake/index.ts — OpenCode 思考刹车插件 v2.0（V2 写法）
//
// 给 OpenCode 的单轮工具调用装一个刹车：模型在同一轮里只读探索
// （反复读文件、搜代码、查网页）却不产出时，逐步收口；到硬上限后
// 直接拦只读工具，只放行写入 / 执行收尾操作。
// 思路取自 DSH 的 think-brake（单轮预算 + 渐进收口 + 硬闸门 + 任务分级），
// 但这是为 OpenCode 的插件 API 从头写的，不含 DSH 的代码。
//
// 这是 v1.2 的 V2 移植版，逻辑（预算数字、四层机制、开关）与 v1.2 完全一致，
// 只改了插件写法：
//   V1: import { Plugin } from "@opencode-ai/plugin"，导出一个返回 hooks 对象
//       的函数，hook 用平铺字符串键 "tool.execute.before"。
//   V2: import { Plugin } from "@opencode/plugin"，Plugin.define({ id, setup })，
//       在 setup 里用 ctx.tool.hook("execute.before", ...) 注册，
//       事件用 ctx.event.subscribe() 订阅。
// 写法依据：OpenCode 官方迁移指南 opencode.ai/docs/build/plugins/migrate-v1
// （2026-12-10 核对）和官方插件 Server API 文档。V1 插件在 V2 里不运行，
// 1.x 用 v1.2 包，2.x 用这个包。
//
// 安装（目录形式，官方要求配置的本地插件路径必须是目录）：
//   全局：  cp -r think-brake ~/.config/opencode/plugins/
//   项目：  cp -r think-brake .opencode/plugins/
// 然后重启 OpenCode。目录里是 index.ts 单文件；不要把裸文件直接丢进
// plugins/ 下，配置路径只认目录。
//
// 配置：改下面的 CONFIG，或在 opencode.json(c) 里用 plugins 对象形式传
// options（会覆盖下面的默认值，见 setup 开头）。改完重启生效。
//   mode: "auto"   压制（收口提醒 + 硬上限拦只读工具）
//         "remind" 只提醒（只发收口提醒，不拦工具）
//         "off"    关闭
//
// 注意（实话）：
// - OpenCode 插件看不到模型的 reasoning 字符数，所以本插件按「工具调用数」
//   计预算，不按 reasoning 长度。这是和 DSH 版最大的不同。
// - 收口提醒首选 ctx.session.prompt 插消息（delivery: "steer"）；但会话
//   执行中被锁定时提醒很可能抛错发不出去。所以 v1.1 起加了兜底：发不出去
//   的提醒会排队，在下一次只读调用上以错误信息的形式交到模型手里（只拦
//   那一次探索调用，写入 / 执行不受影响）。硬闸门（拦工具）只靠抛错实现，
//   不受提醒成败影响。
// - 预算按轮算：agent 一轮回答结束（session.idle）就清零重算。
// - MCP 工具不触发 OpenCode 的工具钩子，拦不住，只对内置工具生效。
// - 插件本身仍没在真实 OpenCode 2.x 里跑过。装上后建议先拿一个会反复读
//   文件的任务试一次，看提醒和拦截是否按预期出现，再按你的习惯调 CONFIG
//   里的数字。

import { Plugin } from "@opencode/plugin"

const DEFAULT_CONFIG = {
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
// V1 里 shell 工具叫 bash，V2 里叫 shell，两个名字都认，免得换版本漏掉。
const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "apply_patch",
  "bash",
  "shell",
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

function freshState(): TurnState {
  return { calls: 0, steers: 0, level: 0, wrote: false, seen: new Map(), pendingSteer: null }
}

export default Plugin.define({
  id: "think-brake",

  async setup(ctx) {
    // 配置：opencode.json(c) 里 plugins 对象形式传的 options 优先于默认值
    const CONFIG = {
      ...DEFAULT_CONFIG,
      ...(ctx.options ?? {}),
    } as typeof DEFAULT_CONFIG

    const sessions = new Map<string, TurnState>()

    function stateFor(sessionID: string): TurnState {
      let s = sessions.get(sessionID)
      if (!s) {
        s = freshState()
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

    // 尽力而为：给模型插一条收口提醒，模型下次请求就能看到。
    // 发不出去就排队（s.pendingSteer），由下一次只读调用以错误形式投递，
    // 不影响硬闸门。
    async function steer(sessionID: string, s: TurnState, text: string) {
      try {
        await ctx.session.prompt({
          sessionID,
          text,
          // steer：插队进当前轮次；如果该版本不支持这个 delivery 值，
          // 调用会抛错，走下面的排队兜底
          delivery: "steer",
        } as any)
      } catch {
        s.pendingSteer = text
      }
    }

    // 轮次边界：agent 一轮回答结束就清零，本轮预算重算。
    // session.created 也建一个空状态，方便按需取用。
    const controller = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        const props: any = (event as any).properties ?? {}
        const id =
          props.sessionID ??
          props.session_id ??
          props.sessionId ??
          props.info?.id ??
          (event as any).sessionID
        if (!id) continue
        if (event.type === "session.created") {
          sessions.set(String(id), freshState())
        }
        if (event.type === "session.idle") {
          sessions.delete(String(id))
        }
      }
    })()

    // V2 工具钩子：一个可变 event 对象，event.tool 是工具名，
    // event.input 是调用参数；抛错即拦截本次调用（官方 guard 示例同款写法）。
    await ctx.tool.hook("execute.before", async (event: any) => {
      if (CONFIG.mode === "off") return
      const sessionID = String(
        event.sessionID ??
          event.properties?.sessionID ??
          event.session_id ??
          "default",
      )
      const s = stateFor(sessionID)
      const tool = String(event.tool || "")
      const args = event.input ?? event.args ?? {}
      const argsKey = tool + ":" + JSON.stringify(args)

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
            `[think-brake] 重复调用已拦：${tool} 相同参数第 ${seen} 次。换个做法，或直接给结论。`,
          )
        }
      }

      s.calls += 1
      if (WRITE_TOOLS.has(tool)) s.wrote = true

      // 渐进收口：只在等级跃迁（0→1、1→2）时提醒，每轮封顶次数
      const level = levelFor(s)
      if (level > s.level && s.steers < CONFIG.maxSteersPerTurn) {
        s.steers += 1
        await steer(sessionID, s, level === 1 ? STEER_SOFT : STEER_HARD)
      }
      s.level = level

      // 硬闸门：硬上限后拦只读探索工具；写入 / 执行永远放行
      if (CONFIG.mode === "auto" && level === 2 && READ_ONLY_TOOLS.has(tool)) {
        throw new Error(
          `[think-brake] 硬上限已到：${tool} 是只读探索，已拦截。请直接动手或作答。`,
        )
      }
    })

    // setup 返回的清理函数：插件卸载时停掉事件订阅
    return () => controller.abort()
  },
})
