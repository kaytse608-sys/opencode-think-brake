---
name: think-brake
description: Enforce per-turn tool-call budgets and convergence when an agent is over-exploring or over-thinking instead of acting. Use when a task has many read-only tool calls without visible progress, when the same tool is called repeatedly with the same arguments, when the user asks to stop overthinking, or when a long task keeps investigating instead of delivering.
license: MIT
compatibility: opencode
---

# Think Brake（思考刹车）

给单轮工具调用装一个刹车，压掉“一直在调查、就是不产出”的长尾轮次，同时不降低复杂任务的质量。

## 核心判断

真正烧时间的是**一个请求被拆成几十个工具调用反复调查**，而不是最终回答太长。所以杠杆不是“全局少想一点”，而是**单轮预算 + 渐进收口**。

## 预算（工具调用数，按轮算）

| 情况 | 软上限（提醒） | 硬上限（拦只读工具） |
| --- | --- | --- |
| 普通任务 | 15 次 | 30 次 |
| 复杂任务（本轮动过写入类工具） | 38 次 | 75 次 |

- 一轮回答结束，预算清零重算。
- 同名同参调用放行 2 次，第 3 次起拦。

## 渐进收口

- **到软上限**：停止继续调查，直接动手或作答。不要再读新文件、不要再搜新东西。用已有信息给结论，缺什么直接问用户。
- **到硬上限**：立即收口。只允许写入 / 执行收尾操作，不再做只读探索。给出现在能给的最好答案，不确定的地方说清楚。
- 每轮收口提醒最多 2 次，只在等级跃迁时发，不刷屏。
- 提醒首选插消息；如果会话执行中被锁定发不出去，提醒会排队，在下一次只读调用上以错误信息的形式出现（只拦那一次探索调用），看到就按提醒收口。

## 硬闸门

硬上限后，**只读探索类工具**一律拦截：`read`、`grep`、`glob`、`list`、`webfetch`、`websearch`。
**写入 / 执行类工具永远不拦**：`write`、`edit`、`apply_patch`、`bash`，收尾靠它们。
同名同参重复调用第 3 次起拦，只对只读探索类工具生效，写入 / 执行不受影响。
MCP 工具不触发 OpenCode 的工具钩子，拦不住，只对内置工具生效。

## 任务分级

- 命中代码修改 / 调试 / 排错特征，或本轮动过写入类工具 → 按复杂任务，预算放宽 2.5 倍。
- 短问答（≤80 字且无复杂特征）→ 收紧，软上限 6 次、硬上限 12 次。
- 分级可在本轮中途升级：先问短句、随后要改文件时，自动按复杂任务算。

## 开关

- 用户说「别压了」「别想太多」「简单点」→ 本会话关闭刹车。
- 用户说「恢复压制」「仔细想」→ 重新压上。
- 插件里的 `CONFIG.mode` 可设 `auto`（压制）/`remind`（只提醒不拦）/`off`（关闭）。

## 和插件的关系

本 skill 是指令层（让模型自己按预算收口）；同名的 OpenCode 插件 `think-brake/index.ts`（V2）或 `think-brake.ts`（V1，v1.2）是机械层（计数、提醒、拦工具）。两个配合用效果最好，只装 skill 也能起作用。
