# dsh-goal-dsh

DSH（DeepSeek Harness）的**持久目标**插件：给一个会话挂一个长期目标，模型可以读写它，
插件在每一轮结束后自动续跑，直到目标完成或被卡住。

引擎自带的 goal 被拆成四条 entry，而 Android bundle 把其中三条关掉了 —— 这个插件把
它们收成一行可单独安装的包。

## 装了什么

**模型工具**（`defineTool`，返回值严格遵循 `output.schema`）

| 工具 | 作用 |
|---|---|
| `get_goal` | 读当前目标，含 `update_goal` 需要的 `id` / `revision` |
| `create_goal` | 从**真人**请求创建目标（长任务才建） |
| `update_goal` | `edit` / `pause` / `resume` / `complete` / `blocked` |

权限规则：`edit` / `pause` / `resume` 需要顶层真人的直接请求；`complete` / `blocked`
也允许由本目标的自动续跑轮发起；`blocked` 另需满足连续轮数阈值。

**斜杠命令与兜底**

- 真正的命令面：`ctx.commands.register('goal')`
- 斜杠兜底：客户端不认 `/goal` 时（例如原生输入框），插件在 `agent/pre-step` 上自己认这行，
  执行后把原文替换成命令回执。回执的 `source` 故意**不是** `user`，否则会被误当成
  真人输入而挡住续跑。

```
/goal                      查看当前目标
/goal <objective>          创建目标
/goal edit <objective>     修改目标
/goal pause | resume       暂停 / 恢复
/goal clear                清除（保留墓碑，历史仍可重放）
```

**续跑驱动**

只在 `agent/turn-stopping` 上开下一轮，条件：目标 `active` + `armed`、队列里没有排队的人类
消息、未达 `maxGoalRounds`。达到上限时把目标落成 `blocked`（`round-limit`），而不是一直吊在
`active`。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `defaultMaxGoalRounds` | `256` | 新建目标的默认轮数上限 |
| `blockedAfterConsecutiveRounds` | `3` | 至少跑够多少自动轮才允许报 blocked |
| `roundPrompt` | 内置模板 | 自定义续跑轮提示词 |
| `registerCommand` | `true` | 是否注册 `/goal` 命令 |
| `slashFallback` | `true` | 是否启用斜杠兜底 |
| `trace` | `false` | 启动时打一行验收探针 |

## 安装

本包自带 `dsh.bundle.patch`，宿主会自动展开它插入 `dsh-goal-dsh` 那一行。
profile 的 `cordis.patch.yml` 里**只需**关掉宿主自带的 goal 域（否则同名服务重复注册）：

```yaml
- id: goal
  disabled: true
```

## 验证

`verify/harness.mjs` 会把插件真正挂进一棵活着的 Cordis 上下文，用引擎自己的
`SessionStore` / `SessionProjectionRegistry` 驱动，共 37 项断言：

```bash
node verify/harness.mjs
```

覆盖：激活、三个工具、建/读/完成、权限边界、非法参数、输出契约、自动开轮、让位真人、
完成后停、暂停/恢复、轮数上限、斜杠兜底（成功/失败/放行）、回执来源、卸载清理。

## 已知边界（Android App）

App 的聊天界面是原生 Compose，`/` 菜单来自它自己的固定命令表，goal 的悬浮条是 Web 客户端
的组件。所以手机上**不会**出现 goal 菜单项或悬浮条；`/goal` 靠上面的斜杠兜底生效，
或者直接对模型说「建个目标：…」。

## 许可

MIT

## 与 PC 端 goal 体验的对照

PC（Web 客户端）有输入框上方的吸顶横幅；安卓是原生 Compose，插件加不了那个横幅。
可用等价物如下（全部引擎侧，不依赖 UI 注入）：

| PC 上的能力 | 安卓等价物 | 状态 |
|---|---|---|
| 输入框上方目标横幅 | **会话标题徽标** `🎯 目标…`（标题栏常驻） | 已实现 `titleBadge` |
| 横幅上的轮次 | `get_goal` / 标题随 phase 变化（✅ ⛔ ⏸） | 已实现 |
| 斜杠菜单里的 goal | Xposed 模块插入「目标」项，点击自动填入 `/goal ` | 已实现（模块） |
| `/goal` 命令 | 直接发送 `/goal …`，引擎侧兜底 | 已实现 |
| 自动推进 | `agent/turn-stopping` 驱动续跑 | 已实现 |
| 暂停 / 恢复 / 清除 | `/goal pause｜resume｜clear` | 已实现（需打字） |
| 完成 / 阻塞 | `update_goal`，自动轮也能收尾 | 已修复 |

仍缺：横幅上的**按钮**（手机无对应控件），目前只能打字下发控制命令。
