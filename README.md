# dsh-goal-dsh

同一会话内的**持久目标**（goal）插件。把宿主引擎里被拆成四行、且在 Android bundle 里
被关掉三行的 goal 能力，收成一个可单独安装的插件。

## 为什么需要它

宿主 `@deepseek-ai/dsh-base` 把 goal 拆成四条 entry：

| entry id | 包 | Android profile 状态 |
|---|---|---|
| `goal` | `@deepseek-ai/dsh-goal` | 开 |
| `goal-round-driver` | `@deepseek-ai/dsh-goal-round-driver` | **关** |
| `command-goal` | `@deepseek-ai/dsh-command-goal` | **关** |
| `tool-goal` | `@deepseek-ai/dsh-tool-goal` | **关** |

结果：域服务在、工具面没了、`/goal` 没了、续跑驱动没了。本插件自带域服务
（`ctx.plugin(GoalService)`），并补齐工具面、命令面、驱动面。

## 装了什么

**模型工具**（全部走 `defineTool`，返回 `output.schema` 声明的规范 JSON）

- `get_goal` —— 读当前目标，含 `update_goal` 需要的 `id` 与 `revision`
- `create_goal` —— 从**真人**请求创建目标（长任务才建，单轮活不建）
- `update_goal` —— `edit` / `pause` / `resume` / `complete` / `blocked`

权限规则：`edit`/`pause`/`resume` 必须有顶层真人的直接请求；`complete`/`blocked`
也可以由本目标的自动续跑轮发起；`blocked` 还需满足连续轮数阈值。自动轮标记终态后，
插件补一条收尾上下文，让模型仍然对用户说一句结论。

**斜杠命令**（面向人，不进模型请求）

```
/goal                      查看当前目标
/goal <objective>          创建目标
/goal edit <objective>     改目标（完成态则重新创建）
/goal pause | resume       暂停 / 恢复
/goal clear                清除（保留墓碑，历史仍可重放）
```

**续跑驱动** —— 只在 `agent/turn-stopping` 这个 serial 边界上开下一轮。开轮条件：

1. 目标 `phase === 'active'` 且 `activation === 'armed'`
2. 当前 turn 里**没有**真人消息（人一说话就退让，永不和自动轮抢）
3. agent 仍是注册表里那个完全相同的活实例

## 配置（`cordis.patch.yml` / Schemastery）

| 字段 | 默认 | 说明 |
|---|---|---|
| `defaultMaxGoalRounds` | `256` | 新建目标的默认轮数上限 |
| `blockedAfterConsecutiveRounds` | `3` | 模型至少要跑够这么多自动轮才允许报 blocked |
| `roundPrompt` | 无（用内置模板） | 自定义续跑轮提示词模板 |
| `registerCommand` | `true` | 是否注册 `/goal` |
| `slashFallback` | `true` | 客户端不认 `/goal` 时，让引擎自己在 `agent/pre-step` 里认这行文本 |

## 安装（本机 profile 的走法）

装成 profile 依赖即可；本包自带 `dsh.bundle.patch`，宿主会**自动**展开它插入
`dsh-goal-dsh` 那一行，**不要**再手写一遍 insert（同 id 两行会让前一行解析不到模块）。

1. profile 的 `package.json` 依赖里加一行：
   `"@local/dsh-goal-dsh": "file:/data/data/io.github.jackwener.dsh/files/home/dsh-goal-dsh"`
2. profile 的 `cordis.patch.yml` 里**只**写这一条（关掉宿主自带的 goal 域）：

```yaml
- id: goal
  disabled: true
```

然后重启 dsh（`cordis.patch.yml` 的改动不是热加载的）。

## 验证

重启后跑 `dsh --profile android --dump-config`，确认：

- 出现 `- id: dsh-goal-dsh` 行，且没有 `patch: entry <id> not found`
- 出现 `- id: goal` 且带 `disabled: true`

再看会话里工具表有 `get_goal` / `create_goal` / `update_goal`，斜杠菜单里有 `/goal`。

## 注意

- 会话运行期间**不要**改 profile 的 `cordis.patch.yml` —— HMR 会重载，实测会丢工具、杀掉在途 turn。
- 替换已安装包之后需要重启才能载入新的 JS 模块代，卸载+重装不算。

## 手机端 UI 的边界（重要）

Android App 的聊天界面是**原生 Compose**，不是 Web 客户端。因此：

- **斜杠菜单**由 App 自己的固定命令表渲染（APK 里只有 `cmd_model` / `cmd_permission` /
  `cmd_trajectory` 这几条命令文案，没有任何 goal 文案）。插件注册的 `/goal`
  进不了那张表——除非 App 读引擎的 `commands/list`，或把未知斜杠命令转发给
  `commands/execute`。
- **goal 悬浮条**是 Web 客户端的组件；APK 里没有 goal 相关的类或文案，
  所以手机上这个悬浮条不存在，插件层做不出来。

能用的替代路径：

1. 直接敲 `/goal <目标>` 发送：如果 App 转发未知命令，引擎会执行（回执是纯文本）。
2. 不提命令，直接说「建个目标：…，直到…为止」：模型有 `create_goal`，会自己建。
3. 想看状态就问「现在目标是什么」：模型会调 `get_goal`。

**斜杠兜底（`slashFallback`）**：App 把 `/goal xxx` 当普通文本发给模型时，插件在
`agent/pre-step` 上先认这行：命中就执行命令、把原文换成命令回执，由模型用一句话
转述给你。所以 `/goal` 在手机上照样能用，只是不会出现在 App 的下拉菜单里。

## 已验证的链路（verify/harness.mjs，37 项）

| # | 链路 | 断言要点 |
|---|------|----------|
| 1 | 插件激活 | fiber state=2，`ctx.goals` 可读 |
| 2 | 工具注册 | `get_goal` / `create_goal` / `update_goal` 三个都在 |
| 3 | 建目标 | phase=active，activation=armed |
| 4 | 读目标 | id/revision 与建时一致 |
| 5 | 完成 | phase=complete，activation=disarmed |
| 6 | 权限边界 | 非真人 turn 的 edit 被拒 |
| 6b | 参数校验 | blocked 缺原因 / complete 带原因 / pause 带 objective / 过期 revision / 空 id，五种非法参数各被拒 |
| 7 | 输出契约 | 返回值过 `output.schema` |
| 8 | 自动开轮 | turn 结束后开 round=1 |
| 9 | 让位真人 | 队列有人类消息时不开轮 |
| 10 | 完成后停 | phase=complete 不再开轮 |
| 11 | 暂停 | pause 后 disarmed，零开轮 |
| 12 | 恢复 | resume 后 armed，重新开轮 |
| 13 | 轮数上限 | 达到 maxGoalRounds 落成 blocked |
| 14 | 斜杠兜底 | `/goal` 文本建出目标 |
| 15 | 兜底回执 | 原文被替换成 `<goal_command>` |
| 16 | 兜底容错 | 未知子命令不抛异常 |
| 17 | 兜底放行 | 非 `/goal` 文本原样透传 |
| 18 | 注册面 | `/goal` 命令 + `tool:goal` 段落 |
| 19 | 事件挂载 | `turn-stopping` / `goal/changed` 各有监听器 |
| 20 | 回执来源 | 兜底回执的 source 不是 `user`，不会挡住续跑 |
| 21 | 卸载 | 卸载后工具、`/goal` 命令全部撤销，`goals` 服务释放（注册即 effect） |

跑法：`node verify/harness.mjs`（需要能解析 `@deepseek-ai/*` 的目录，见 `goal-verify/runtime`）。


## 自动续跑的行为

驱动在 `agent/turn-stopping` 上开下一轮，条件是：

- 目标 `active` 且 `armed`
- 队列里没有排队的人类消息（人一说话就让位）
- 未达 `maxGoalRounds`

**不要**用「刚结束的这一轮是不是人开的」来判断是否续跑——那样会让人在某一轮里
创建的目标永不续跑（这正是 goal 最主要的用法）。这一条是踩过的坑。
