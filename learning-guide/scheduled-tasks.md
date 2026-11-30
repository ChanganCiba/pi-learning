# 定时任务能力：方案调研与实现记录

记录给 pi 增加定时任务能力的两种方案：实现原理、核心链路、方案比对与适用场景。

进程内方案已实现：[.pi/extensions/scheduled-tasks.ts](../.pi/extensions/scheduled-tasks.ts)。

## 问题背景

"定时任务"要回答的核心问题是：**定时器活在哪个进程里**。

pi 是按需启动的 CLI/TUI 进程，没有常驻进程。定时器放在 pi 进程内，pi 关了任务就不触发；要"pi 没开着也能跑"，必须引入一个常驻调度者。

因此拆成两个方案，分别对应两类需求：

- **会话内跟进**："10 分钟后回来检查 CI"——提醒和会话同生共死，进程内即可。
- **无人值守定时任务**："每天 9 点生成日报"——必须常驻调度。

成熟的 daemon 型 cron 实现有几个通用设计点，两个方案的取舍都以此为参照：

- **计划触发时间与实际触发时间分离**：定时器库通常按固定间隔轮询，机器休眠后触发可能迟到几小时；补跑决策要依据计划时间，而不是信任触发时刻。
- **一次性任务重启后已过期 → 标记 expired 不执行**（daemon 语义：错过就是错过）。
- **目标会话忙碌时入队而非插入或丢弃**，同一任务 latest-wins 只保留最新一条，带 TTL。
- **更新 schedule 先建新定时器成功再停旧的**：无效表达式不丢任务。
- **工具接口相对延时 / 绝对时间 / 周期表达式三选一**，语义互斥。
- **会话内自我提醒与用户定时任务分开建模**：两种生命周期，不混在一套工具里。

## 方案一：进程内定时任务（已实现）

### 原理

做成 pi extension，定时器是 pi 进程里的 `setTimeout`。任务与**当前会话**同生命周期：到点把 prompt 以用户消息注入当前会话；任务列表作为 custom entry 持久化进 session 文件，重开会话时恢复并重新武装定时器。

定位是"会话内自我提醒"：适合"过一会儿回来检查"的跟进，不承诺 pi 关闭期间触发。

### 核心链路

```
LLM 调 schedule_task 工具（after / at / every 三选一）
  → 解析为 Schedule（tagged union: once | every）
  → tasks Map 登记 + setTimeout 武装（超过 ~24.8 天的延时分段续接）
  → pi.appendEntry("scheduled-tasks", 全量快照) 持久化到 session

到点触发 fire(taskId)
  → pi.sendUserMessage(prompt, { deliverAs: "followUp" })
      空闲：立即开始新 turn；忙碌：排队等当前 turn 结束
      （pi 内建队列，无需自建忙碌队列）
  → once：删除任务；every：推进 nextRunAtMs（跳过错过的窗口）并重新武装
  → 持久化快照

session_start（startup / reload / resume / fork）
  → 扫当前分支最后一条 "scheduled-tasks" entry，恢复任务表
  → once 已过期：立即补发一次，并附 "overdue" 说明（见下）
  → every 已过期：nextRun 推进到未来，不补跑错过的窗口
  → 重新武装所有定时器

session_shutdown
  → clearTimeout 全部定时器（幂等）
```

### 关键决策

- **过期 once 补发而不是 expired**：daemon 永远在线，错过说明任务已失效；pi 的会话定时器"错过"是常态（用户关了 TUI），提醒的内容（"检查 CI 结果"）往往仍然有用，所以补发一次并注明 overdue。
- **不自己实现忙碌队列**：`sendUserMessage(..., { deliverAs: "followUp" })` 已由 pi 排队到当前 turn 结束后投递。
- **every 下限 1 分钟**：防失控循环烧 token。
- **持久化用全量快照（最后一条 entry 胜出）**：与 `examples/extensions/tools.ts` 的模式一致，恢复时只需扫分支取最后一条，天然兼容 fork / 树导航。
- **定时器不在 extension 工厂里启动**：遵循 extension 规范（工厂可能在不开会话的调用里运行），只在 `session_start` 与工具调用中武装。

### 使用

扩展位于 `.pi/extensions/scheduled-tasks.ts`，在本仓库运行 pi 自动加载。

- 对模型说"10 分钟后提醒我检查 CI"→ 模型调 `schedule_task { after: "10m", prompt: ... }`
- 工具：`schedule_task`（创建）、`schedule_list`（列出）、`schedule_cancel`（取消）
- 命令：`/schedules` 在 TUI 查看当前任务

## 方案二：常驻调度（未实现，仅记录原理）

### 原理

定时器活在一个独立的长驻进程里（自建 daemon，或直接托管给系统 cron / launchd / systemd timer）。到点由它拉起一次 `pi exec "<prompt>"`（非交互模式）执行，结果写回运行历史。pi 开不开着都能触发——这是和方案一的本质区别。

### 核心链路

```
任务定义持久化（SQLite 或带 frontmatter 的 .md 文件）
  ├─ schedule: 五段 cron 表达式 | once(runAtMs)，timezone，activeHours
  ├─ prompt + 执行上下文：工作目录、模型、权限策略
  └─ 执行目标：每次新会话 | 恢复固定会话（--session）

daemon 启动
  → 从存储恢复任务，定时器库（如 croner）武装定时器
  → once 已过期 → expired 不执行；记录计划触发时间供补跑决策

到点触发
  → 前置检查（enabled / activeHours / 上一次还在跑则跳过或入队）
  → spawn: pi exec -p "<prompt>"（或 --session <id> 恢复会话）
  → 捕获输出 + 退出码，追加运行历史（时间、结果、会话文件路径）
  → 可选：结果投递（系统通知、IM webhook）

管理面
  → CLI 子命令或 pi extension 里的定时任务工具读写同一份任务存储
  → daemon 监听存储变更或暴露本地 socket 接收变更通知
```

### 必须解决、方案一不存在的问题

- daemon 自身的安装 / 开机自启 / 升级 / 崩溃重启 / 日志
- 错过窗口的补跑策略（机器休眠、daemon 没在跑）——计划触发时间与实际触发时间分离
- 并发互斥：上一轮 `pi exec` 没跑完又到点（跳过或入队）
- 任务存储与 daemon 内存状态的一致性（改期后旧定时器回调不能写入新配置）
- 执行环境：headless 下的 API key、工作目录、权限审批策略（`--no-confirm` 的风险面）

最省事的落地路径不是自建 daemon，而是**托管给系统调度器**：一条 crontab / launchd plist 到点执行 `pi exec`，任务管理工具只负责读写 crontab。代价是失去 activeHours、运行历史、busy 互斥等精细控制。

## 方案比对

| 维度 | 方案一：进程内 extension | 方案二：常驻调度 |
|---|---|---|
| 定时器宿主 | pi 进程（会话期间） | daemon / 系统调度器 |
| pi 关闭时 | 不触发；重开会话按策略补发/跳过 | 照常触发 |
| 触发目标 | 注入当前活跃会话 | 新起 `pi exec` 或恢复指定会话 |
| 忙碌处理 | pi 内建 followUp 队列 | 需自建互斥 / 入队 |
| 持久化 | session entry（随会话走） | 独立任务存储（SQLite / .md）+ 运行历史 |
| 错过窗口 | once 补发（overdue 注明），every 跳过 | 默认 expired 不补（可按计划时间定制） |
| 实现成本 | 一个 extension 文件 | daemon 生命周期 + 存储 + 执行环境，数千行级 |
| 语义对应 | 会话内自我提醒 | 用户级定时任务 |

## 适用场景

**方案一适合**（会话内跟进，提醒与会话同生共死）：

- "10 分钟后检查刚才那个 CI 跑完没"
- "每 30 分钟看一眼 dev server 日志有没有新报错"
- 等外部长任务（部署、训练、下载）完成后回来继续
- 特征：prompt 依赖当前会话上下文，pi 关了提醒也就没意义或可以迟到

**方案二适合**（真正的无人值守定时任务）：

- "每天早上 9 点生成昨日代码变更日报"
- "每周一扫描依赖漏洞并开 issue"
- 定期巡检、备份、数据同步类任务
- 特征：不依赖某个活跃会话，必须在无人开 pi 时也按时执行，需要运行历史可查

演进路径：先用方案一覆盖会话内场景（已完成）；确有无人值守需求时，优先评估"系统调度器 + `pi exec`"的轻量形态，再决定是否值得付自建 daemon 的成本。
