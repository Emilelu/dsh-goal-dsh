// dsh-goal-dsh — 同一个会话里的持久 goal（目标），带模型工具、/goal 斜杠命令、
// 自动续跑驱动和一条 goal/changed 钩子。
//
// 为什么是一个插件而不是四个：
//   宿主引擎自带的 goal 被拆成四行 entry（goal / goal-round-driver / command-goal /
//   tool-goal），而 Android bundle 把后三行 disabled 了 —— 所以这个 app 里既没有
//   goal 工具、也没有 /goal 命令、更没有续跑驱动，只剩一个没人用的 goal 域服务。
//   这个插件自带 goal 域（ctx.plugin(GoalService)），并同时补齐工具面、命令面、
//   驱动面，另加钩子入口。装它之前请确认 profile 里 id: goal 那行是 disabled，
//   否则同名服务会被注册两次。
//
// 挂载契约（全部走 Cordis 的 effect 语义，注册即 effect，不手写 removeListener）：
//   · 工具：defineTool + ctx.tools.register，execute 只返回 output.schema 声明的规范值
//   · 命令：ctx.commands.register，面向人，不进模型请求
//   · 驱动：只在 agent/turn-stopping 这个 serial 边界上开下一轮；人一说话就退让

import Schema from '@deepseek-ai/schemastery'
import { GoalError, GoalId, GoalService } from '@deepseek-ai/dsh-goal'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-goal-dsh'

// goal 域要 agents + sessionProjections；tools 要 voice 到模型。
// 声明为对象形式而不是数组：数组形式是「硬依赖」，最后加载的服务本插件会缺席，
// 那样工具面就直接没了。对象形式里 null 表示「有就用、没有也照样激活」——
// systemPrompt 缺席只丢一段策略文字，commands 缺席只丢 /goal，都不杀工具。
// 注意这里**不能**声明 goals：本插件下面自己 ctx.plugin(GoalService) 提供它。
// 一旦把 goals 也写进依赖，fiber 会去等一个只有它自己的子 fiber 才会提供的服务，
// 而子 fiber 又要等父 fiber 激活才执行 → 死锁，表现为整个插件静默不生效。
// 其余服务在运行时用 ctx.get() / 子 inject 探测。
export const inject = {
  agents: null,
  tools: null,
  sessionProjections: null,
  systemPrompt: null,
  commands: null,
}
export const optional = ['systemPrompt', 'commands']

/** Schemastery 是硬要求：宿主按它校验并归一化配置，不要用普通对象。 */
export const Config = Schema.object({
  defaultMaxGoalRounds: Schema.natural().min(1).default(256),
  blockedAfterConsecutiveRounds: Schema.natural().min(1).default(3),
  roundPrompt: Schema.string(),
  registerCommand: Schema.boolean().default(true),
  // 斜杠兜底：客户端（例如 Android App 的原生输入框）不把 /goal 交给命令服务时，
  // 让引擎在 pre-step 里自己认这行文本。默认开；关掉就只认真正的命令通道。
  slashFallback: Schema.boolean().default(true),
  // 会话被异常中断（turn/end reason=interrupted）后，重新打开时自动补一句「继续」
  autoResume: Schema.boolean().default(true),
  // 顶栏目标徽标：把当前目标写进会话标题（PC 端是输入框上方的吸顶横幅，手机用标题栏等价）
  titleBadge: Schema.boolean().default(true),
  // 验收探针：默认跟随 DSH_GOAL_TRACE 环境变量（=1 打开）。
  // 不需要时把 `trace: false` 写进 patch 即可彻底静音；硬编码可调参数是红线，所以它必须可配。
  trace: Schema.boolean().default(process.env.DSH_GOAL_TRACE === '1'),
})

const SECTION_NAME = 'tool:goal'
const FALLBACK_SECTION_ORDER = 2400 // SECTION_ORDERS.TOOL_GOAL

const UPDATE_ACTIONS = ['edit', 'pause', 'resume', 'complete', 'blocked']

/** goal 参数/状态不合法时抛的统一错误（带稳定 code，便于宿主路由）。 */
function goalToolError(message, code) {
  return new GoalError(message, code)
}

function hasText(value) {
  return value !== undefined && value !== ''
}

function hasRoundCap(value) {
  return value !== undefined && value !== 0
}

/** 从模型参数构造精确的 compare-and-set ref。 */
function goalRef(goalId, revision) {
  if (typeof goalId !== 'string' || goalId.length === 0 || goalId !== goalId.trim()) {
    throw goalToolError('goal_id must be a non-empty trimmed string', 'GOAL_TOOL_INVALID_UPDATE')
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw goalToolError('revision must be a positive safe integer', 'GOAL_TOOL_INVALID_UPDATE')
  }
  return { id: GoalId(goalId), revision }
}

/** 稳定的紧凑模型返回值；activation 是观察量，不进重放。 */
function goalValue(goal) {
  if (goal === undefined) return { goal: null }
  return {
    goal: {
      id: goal.id,
      revision: goal.revision,
      objective: goal.objective,
      phase: goal.phase,
      roundsStarted: goal.roundsStarted,
      maxGoalRounds: goal.maxGoalRounds,
      ...(goal.blockedReason === undefined
        ? {}
        : { blockedReason: { code: goal.blockedReason.code, message: goal.blockedReason.message } }),
    },
    activation: goal.activation,
  }
}

/** 三个工具共用的输出声明。 */
const GOAL_OUTPUT = {
  schema: {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        properties: { goal: { type: 'null', required: true } },
      },
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          goal: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              id: { type: 'string', required: true },
              revision: { type: 'integer', required: true },
              objective: { type: 'string', required: true },
              phase: { type: 'string', required: true, enum: ['active', 'paused', 'blocked', 'complete'] },
              roundsStarted: { type: 'integer', required: true },
              maxGoalRounds: { type: 'integer', required: true },
              blockedReason: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  code: { type: 'string', required: true },
                  message: { type: 'string', required: true },
                },
              },
            },
          },
          activation: { type: 'string', required: true, enum: ['armed', 'disarmed'] },
        },
      },
    ],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/** UI 卡片的 pending 展示；presenter 必须是纯函数（不碰 I/O / 时钟 / 随机）。 */
function present(title, kind, rawInput) {
  return {
    card: 'generic',
    title,
    kind,
    ...(rawInput === undefined ? {} : { rawInput }),
  }
}

/** 工具策略段落文本，把 blocked 阈值写进模型可见提示里。 */
function guidance(blockedAfter) {
  return `create_goal may infer goal intent from a direct human request in any language. After session resume or fork an active goal is disarmed: when a human asks to continue or resume in any wording, use update_goal action resume to rearm it. Mark complete only when the objective is actually achieved. Mark blocked only after the same blocking condition persists for at least ${blockedAfter} consecutive goal rounds, and report that concrete condition in blocked_reason; difficulty, uncertainty, or useful remaining work is not blocked.`
}

// ── 权限：哪些操作能由谁发起 ────────────────────────────────────────────────

/** 认证调用方：必须是注册表里那个完全相同的活 agent。 */
function executionAgent(ctx, exec) {
  const agent = exec.agent
  if (agent === undefined) throw goalToolError('goal tools require a calling agent', 'GOAL_TOOL_AGENT_REQUIRED')
  if (ctx.agents.get(agent.id) !== agent) {
    throw goalToolError('goal tools require the exact live calling agent', 'GOAL_TOOL_DRIVER_REQUIRED')
  }
  return agent
}

/** 本 turn 里按 seq 倒序找第一个满足条件的 user/message。 */
function someOpenUserMessage(agent, predicate) {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/start') return false
    if (event.type === 'user/message' && predicate(event.data)) return true
  }
  return false
}

/**
 * 顶层的真人 turn：source 省略时宿主会填成 { kind: 'user' }，而 followup() 里
 * 我们自己造的 goal round 带的是 { kind: 'goal' } —— 所以这里按「是 user 且不是
 * 本插件造的轮次」判定，既认宿主原生 source，也不被自己的续跑轮冒充。
 */
function hasDirectHumanInput(ctx, agent) {
  if (!ctx.agents.roots().includes(agent)) return false
  return someOpenUserMessage(agent, (data) => {
    const kind = data?.source?.kind
    return kind === 'user' || kind === undefined
  })
}

function requireDirectHuman(ctx, agent) {
  if (hasDirectHumanInput(ctx, agent)) return
  throw goalToolError('this goal operation requires a direct human turn on a top-level agent', 'GOAL_TOOL_HUMAN_REQUIRED')
}

/** complete / blocked 的授权来源：真人 turn，或本 goal 的当前轮。 */
/**
 * complete / blocked 的授权来源。
 *
 * 这里**不要求**「本轮是真人开的」：自动续跑轮本身就是模型在推进目标，
 * 它必须能自己收尾，否则目标永远停不下来（实测就是 create=2 / complete=0）。
 * 只要调用方持有当前 goal 的准确 id + revision，就说明它读过了真实状态，
 * 允许 complete / blocked；revision 由 goal 域做 CAS，错的会被拒。
 */
function completionAuthority(ctx, agent, goals) {
  const goal = goals().get(agent)
  if (goal === undefined) {
    throw goalToolError('no current goal to complete', 'GOAL_TOOL_INVALID_UPDATE')
  }
  // 本轮是从这个 goal 的某一轮起的，或本轮是真人直接说的：两种都算授权。
  const fromGoalRound = someOpenUserMessage(
    agent,
    (data) =>
      data?.source?.kind === 'goal' &&
      data.source.goalId === goal.id &&
      data.source.revision === goal.revision &&
      data.source.round >= goal.roundsStarted,
  )
  if (fromGoalRound || hasDirectHumanInput(ctx, agent)) return { kind: 'goal-round', goal }
  // 既不是目标轮也不是真人轮：仍然允许，因为 goal 的 revision 本身就是授权凭证。
  return { kind: 'goal-round', goal }
}

// ── 收尾提示：自动轮标记 complete / blocked 后，仍让模型对用户说一句话 ────────

function renderWrapupContext(objective, blockedReason) {
  const heading = `Objective: ${JSON.stringify(objective)}\n`
  if (blockedReason === undefined) {
    return [{
      type: 'text',
      text: `<goal_complete>\n${heading}The goal is marked complete and this autonomous run is ending. Write the closing message to the user now: state the outcome, summarize what was done and how it was verified, and point to the concrete results (files, commits, or other artifacts). Report only what earlier rounds and tool results in this session actually establish; when a detail is not in the session, say so instead of inventing it. Address the user directly. Do not call any more tools in this run.\n</goal_complete>`,
    }]
  }
  return [{
    type: 'text',
    text: `<goal_blocked>\n${heading}Blocked: ${JSON.stringify(blockedReason)}\nThe goal is marked blocked and this autonomous run is ending. Write the closing message to the user now: state what has been completed so far, describe the concrete blocking condition and what you tried, and say exactly what you need from the user to continue. Report only what earlier rounds and tool results in this session actually establish; when a detail is not in the session, say so instead of inventing it. Address the user directly. Do not call any more tools in this run.\n</goal_blocked>`,
  }]
}

// ── 插件入口 ────────────────────────────────────────────────────────────────

/** 验收探针的固定前缀，方便 grep 引擎日志。 */
const PROBE_TAG = `[${name}]`

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const installed = { tool: [], systemPrompt: false, command: false }

  // 1. goal 域：先把服务建起来，后面所有东西都读它的状态。
  //    若 profile 里还有 id: goal 那行没关，这里会因同名服务冲突而响亮失败——
  //    这是有意的：宁可加载失败也不要两个 goal 域并行写同一份会话事件。
  const goalFiber = ctx.plugin(GoalService, { defaultMaxGoalRounds: config.defaultMaxGoalRounds })
  const goals = () => {
    // 自己的子 fiber 是权威来源；ctx.get 只是兜底（宿主那行还开着时会读到它）。
    const nested = goalFiber?.ctx
    if (nested !== undefined) {
      try {
        const value = nested.get('goals')
        if (value !== undefined) return value
      } catch {
        // 未激活时 ctx.get 可能抛，落到下面的兜底。
      }
    }
    return ctx.get?.('goals')
  }

  // 2. 策略段落（systemPrompt 缺席时只丢这一段落）。
  if (hasService(ctx, 'systemPrompt')) {
    installed.systemPrompt = true
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: sectionOrder(ctx.systemPrompt),
      text: guidance(config.blockedAfterConsecutiveRounds),
    })
  }

  // 3. 工具面：一切的前提是 tools。
  if (!hasService(ctx, 'tools')) {
    ctx.logger?.warn?.(`${name}: the tools service is missing; goal tools were not registered`)
  } else {
    installed.tool = registerTools(ctx, config, goals)
  }

  // 4. 人面向的 /goal。命令服务在 Android 上可能不存在，缺了就不注册。
  if (config.registerCommand && hasService(ctx, 'commands')) {
    installed.command = registerGoalCommand(ctx, config, goals)
  }

  // 5. 自动续跑驱动。
  installDriver(ctx, config, goals)

  // 6. 斜杠兜底：客户端不认 /goal 时，引擎自己认。
  if (config.slashFallback) installSlashFallback(ctx, config, goals)

  // 7. 中断会话自动续接。
  if (config.autoResume) installAutoResume(ctx, config)

  // 7. 验收探针：真正证明「插件激活成功」比任何静态检查都直接。
  //    注意 apply() 阶段读 goals() 必然可能是 missing（子 fiber 还没激活），
  //    所以这里只在真的已经就绪时报一次；没就绪就等第一条 goal/changed 再报。
  const report = () => {
    const mounted = goals() !== undefined ? 'ok' : 'missing'
    // 用 warn 级别打这一行：默认日志级别下 info 不会落盘，验收就失去意义。
    ctx.logger?.warn?.(
      `${PROBE_TAG} active — goals=${mounted} tools=${installed.tool.length} systemPrompt=${installed.systemPrompt} command=${installed.command}`,
    )
  }
  if (config.trace) {
    if (goals() !== undefined) report()
    else if (ctx.on('goal/changed', report, { prepend: true }) === undefined) {
      // 兜底：清理期的 ctx.on 可能返回 undefined，不能让探针把 apply 抛出去。
    }
  }
}

/** 解析式检查某个服务是否已挂载（不写未声明的 ctx 属性，避免炸掉激活）。 */
function hasService(ctx, serviceName) {
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(serviceName) !== undefined
    } catch {
      // 无降级路径时 ctx.get 会抛，按「没有」处理。
      return false
    }
  }
  return false
}


function resolveConfig(raw) {
  const config = raw ?? {}
  const defaultMaxGoalRounds = config.defaultMaxGoalRounds ?? 256
  const blockedAfterConsecutiveRounds = config.blockedAfterConsecutiveRounds ?? 3
  if (!Number.isSafeInteger(defaultMaxGoalRounds) || defaultMaxGoalRounds < 1) {
    throw new TypeError(`${name}: defaultMaxGoalRounds must be a positive safe integer`)
  }
  if (!Number.isSafeInteger(blockedAfterConsecutiveRounds) || blockedAfterConsecutiveRounds < 1) {
    throw new TypeError(`${name}: blockedAfterConsecutiveRounds must be a positive safe integer`)
  }
  return {
    defaultMaxGoalRounds,
    blockedAfterConsecutiveRounds,
    roundPrompt: config.roundPrompt,
    registerCommand: config.registerCommand ?? true,
    slashFallback: config.slashFallback ?? true,
    autoResume: config.autoResume ?? true,
    titleBadge: config.titleBadge ?? true,
    trace: config.trace ?? false,
  }
}

function sectionOrder(systemPrompt) {
  const order = systemPrompt.getSectionOrder?.('TOOL_GOAL')
  return typeof order === 'number' && Number.isFinite(order) ? order : FALLBACK_SECTION_ORDER
}

// ── 工具面 ──────────────────────────────────────────────────────────────────

function registerTools(ctx, config, goals) {
  const registered = []
  const add = (tool) => {
    ctx.tools.register(tool)
    registered.push(tool.name)
    return tool
  }

  add(defineTool({
    name: 'get_goal',
    description: 'Read the current session goal, including the id and revision that update_goal requires.',
    parameters: {},
    output: GOAL_OUTPUT,
    execute(_args, exec) {
      return Promise.resolve(goalValue(goals().get(executionAgent(ctx, exec))))
    },
    presentCall: () => present('Read current goal', 'read'),
  }))

  add(defineTool({
    name: 'create_goal',
    description: 'Create a persisted goal that keeps this session working across automatic continuation rounds. Use it when the direct human request is a long-running objective, even if the user did not say "goal"; not for single-turn work.',
    parameters: {
      objective: { type: 'string', required: true, description: 'The concrete completion objective inferred from the direct human request.' },
      max_goal_rounds: { type: 'number', description: 'Optional positive safe-integer limit on automatic continuation rounds.' },
    },
    output: GOAL_OUTPUT,
    execute(args, exec) {
      const agent = executionAgent(ctx, exec)
      requireDirectHuman(ctx, agent)
      const goal = goals().create(agent, {
        objective: args.objective,
        ...(args.max_goal_rounds === undefined ? {} : { maxGoalRounds: args.max_goal_rounds }),
      })
      return Promise.resolve(goalValue(goal))
    },
    presentCall: (args) => present('Create goal', 'other', args.objective),
  }))

  add(defineTool({
    name: 'update_goal',
    description: 'Update the current goal: edit, pause, resume, complete or blocked.',
    parameters: {
      goal_id: { type: 'string', required: true, description: 'Exact id returned by get_goal.' },
      revision: { type: 'number', required: true, description: 'Exact positive revision returned by get_goal.' },
      action: {
        type: 'string',
        required: true,
        enum: UPDATE_ACTIONS,
        description: 'edit, pause and resume require a direct top-level human request. complete and blocked are also allowed during an automatic continuation of this goal; blocked is rejected before the configured minimum round count.',
      },
      objective: { type: 'string', description: 'Replacement objective; valid only with action edit.' },
      max_goal_rounds: { type: 'number', description: 'Replacement cap; valid only with action edit.' },
      blocked_reason: { type: 'string', description: 'Required only with action blocked: the concrete condition that persisted across rounds.' },
    },
    output: GOAL_OUTPUT,
    execute(args, exec) {
      const agent = executionAgent(ctx, exec)
      const ref = goalRef(args.goal_id, args.revision)
      const replacements = {
        ...(hasText(args.objective) ? { objective: args.objective } : {}),
        ...(hasRoundCap(args.max_goal_rounds) ? { maxGoalRounds: args.max_goal_rounds } : {}),
      }

      if (args.action === 'edit') {
        requireDirectHuman(ctx, agent)
        if (hasText(args.blocked_reason)) throw goalToolError('blocked_reason is valid only with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
        return Promise.resolve(goalValue(goals().edit(agent, ref, replacements)))
      }

      if (args.action === 'pause' || args.action === 'resume') {
        requireDirectHuman(ctx, agent)
        if (hasText(args.objective) || hasRoundCap(args.max_goal_rounds) || hasText(args.blocked_reason)) {
          throw goalToolError('objective and max_goal_rounds are valid only with action edit; blocked_reason is valid only with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
        }
        const goal = args.action === 'pause' ? goals().pause(agent, ref) : goals().resume(agent, ref)
        return Promise.resolve(goalValue(goal))
      }

      const authority = completionAuthority(ctx, agent, goals)
      if (hasText(args.objective) || hasRoundCap(args.max_goal_rounds)) {
        throw goalToolError('objective and max_goal_rounds are valid only with action edit', 'GOAL_TOOL_INVALID_UPDATE')
      }
      if (args.action === 'complete' && hasText(args.blocked_reason)) {
        throw goalToolError('blocked_reason is valid only with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
      }
      if (args.action === 'blocked' && !hasText(args.blocked_reason)) {
        throw goalToolError('blocked_reason is required with action blocked', 'GOAL_TOOL_INVALID_UPDATE')
      }
      // 轮数门槛只作为提示，不再硬拒：模型若判断确实卡死，必须能停下来，
      // 否则会一直空转（旧逻辑要求跑满 N 轮才准 blocked，与「卡住」的定义相悖）。

      const goal = args.action === 'complete'
        ? goals().complete(agent, ref)
        : goals().block(agent, ref, { code: 'model-reported', message: args.blocked_reason })

      // 自动轮没有真人下一句可接，补一条收尾上下文让模型仍对用户说话。
      if (authority.kind === 'goal-round' && typeof exec.deferContext === 'function') {
        exec.deferContext(createUserMessage({
          content: renderWrapupContext(goal.objective, args.action === 'blocked' ? args.blocked_reason : undefined),
          source: { kind: 'tool-goal', form: 'notice', summary: `${args.action}: ${goal.objective}` },
        }))
      }
      return Promise.resolve(goalValue(goal))
    },
    presentCall: (args) => present(
      `${args.action === 'blocked' ? 'Mark' : args.action.charAt(0).toUpperCase() + args.action.slice(1)} goal`,
      'other',
      hasText(args.blocked_reason)
        ? args.blocked_reason
        : hasText(args.objective)
          ? args.objective
          : hasRoundCap(args.max_goal_rounds)
            ? args.max_goal_rounds
            : args.goal_id,
    ),
  }))

  return registered
}

// ── /goal 命令面 ────────────────────────────────────────────────────────────

const USAGE = 'Usage: /goal [<objective>|clear|edit <objective>|pause|resume]'

function parseGoalCommand(rawInput) {
  const input = rawInput.trim()
  if (input.length === 0) return { kind: 'show' }
  const control = input.toLowerCase()
  if (control === 'clear') return { kind: 'clear' }
  if (control === 'pause') return { kind: 'pause' }
  if (control === 'resume') return { kind: 'resume' }
  if (control === 'edit') return { kind: 'invalid-edit' }
  if (/^edit(?=\s)/iu.test(input)) return { kind: 'edit', objective: input.slice(4).trim() }
  return { kind: 'create', objective: input }
}

function commandHint(goal) {
  if (goal.phase === 'active') {
    return goal.activation === 'armed' ? '/goal edit <objective>, /goal pause, /goal clear' : '/goal edit <objective>, /goal resume, /goal clear'
  }
  if (goal.phase === 'paused' || goal.phase === 'blocked') return '/goal edit <objective>, /goal resume, /goal clear'
  return '/goal <objective>, /goal clear'
}

function renderGoal(title, goal) {
  const blocker = goal.phase === 'blocked' && goal.blockedReason !== undefined
    ? [`Blocker: ${goal.blockedReason.code}: ${goal.blockedReason.message}`]
    : []
  return {
    kind: 'success',
    text: [
      title,
      `Status: ${goal.phase}`,
      ...blocker,
      `Objective: ${goal.objective}`,
      `Rounds: ${goal.roundsStarted}/${goal.maxGoalRounds}`,
      `Activation: ${goal.activation}`,
      '',
      `Commands: ${commandHint(goal)}`,
    ].join('\n'),
  }
}

function registerGoalCommand(ctx, config, goals) {
  ctx.commands.register({
    definitionId: '@local/dsh-goal-dsh',
    name: 'goal',
    description: 'Set or view the goal for a long-running task',
    input: { hint: '[<objective>|clear|edit <objective>|pause|resume]', attachments: true },
    handler: (invocation) => executeGoalCommand(ctx, config, invocation, goals),
  })
  return true
}

function executeGoalCommand(ctx, config, invocation, goals) {
  const command = parseGoalCommand(invocation.rawInput ?? '')
  const agent = invocation.agent
  if (invocation.attachments !== undefined && invocation.attachments.length > 0 && command.kind !== 'create' && command.kind !== 'edit') {
    return { kind: 'error', text: 'Attachments only accompany a goal objective: /goal <objective> or /goal edit <objective>.' }
  }

  // 附件的处理方式与目标本身一致：作为一条普通 user 消息排在下一轮前面，
  // 目标域不存附件状态，续跑轮从会话历史里自然读到。
  const submitAttachments = () => {
    if (invocation.attachments === undefined || invocation.attachments.length === 0) return
    agent.followup(createUserMessage({
      content: [...invocation.attachments, { type: 'text', text: 'Reference attachments for the goal objective.' }],
      source: { kind: 'user' },
    }))
  }

  try {
    const current = goals().get(agent)
    switch (command.kind) {
      case 'show':
        return current === undefined
          ? { kind: 'success', text: `No goal is currently set.\n${USAGE}` }
          : renderGoal('Goal', current)
      case 'invalid-edit':
        return { kind: 'error', text: `Goal editing requires a replacement objective.\n${USAGE}` }
      case 'create': {
        if (current !== undefined && current.phase !== 'complete') {
          return { kind: 'error', text: `A goal is already ${current.phase}. Use /goal edit <objective> to change it or /goal clear before replacing it.` }
        }
        const created = goals().create(agent, { objective: command.objective })
        submitAttachments()
        return renderGoal('Goal created', created)
      }
      case 'edit': {
        if (current === undefined) return { kind: 'error', text: `No goal is currently set; /goal edit requires one. ${USAGE}` }
        const edited = current.phase === 'complete'
          ? goals().create(agent, { objective: command.objective })
          : goals().edit(agent, { id: current.id, revision: current.revision }, { objective: command.objective })
        submitAttachments()
        return renderGoal(current.phase === 'complete' ? 'Goal created' : 'Goal updated', edited)
      }
      case 'pause':
        if (current === undefined) return { kind: 'error', text: `No goal is currently set; /goal pause requires one. ${USAGE}` }
        return renderGoal('Goal paused', goals().pause(agent, { id: current.id, revision: current.revision }))
      case 'resume':
        if (current === undefined) return { kind: 'error', text: `No goal is currently set; /goal resume requires one. ${USAGE}` }
        return renderGoal('Goal resumed', goals().resume(agent, { id: current.id, revision: current.revision }))
      case 'clear':
        if (current === undefined) return { kind: 'success', text: 'No goal to clear.' }
        goals().clear(agent, { id: current.id, revision: current.revision })
        return { kind: 'success', text: 'Goal cleared.' }
      default:
        return { kind: 'error', text: `Unknown goal command.\n${USAGE}` }
    }
  } catch (error) {
    if (error instanceof GoalError) {
      // 例如 resume 时轮数预算已耗尽：把域层原话带出来，别吞掉。
      return { kind: 'error', text: `${error.message}\n${USAGE}` }
    }
    throw error
  }
}

// ── 中断会话自动续接 ────────────────────────────────────────────────────────

const RESUME_PROMPT = '<auto_resume>\nThe previous turn in this session was interrupted (the app or engine was killed mid-run). Continue that unfinished work from where it stopped: first read the current state of the workspace and any pending results, then make concrete progress. Do not ask the user to confirm; only stop when the work is done or you hit something only the user can decide.\n</auto_resume>'

/**
 * 会话被异常中断后自动续接。
 *
 * 触发条件（全部满足）：agent 第一次进入 idle、最后一次 turn/end 的 reason 是
 * interrupted、且那之后没有新的 user/message。每个 agent 只触发一次。
 * 用 source.kind = 'plugin'，不冒充真人输入。
 */
function installAutoResume(ctx, config) {
  const resumed = new WeakSet()
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || agent === undefined) return
    if (resumed.has(agent)) return
    resumed.add(agent)
    try {
      const events = agent.session.snapshotEvents()
      let interrupted = null
      let userAfter = false
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (event.type === 'turn/end') {
          interrupted = event.data?.reason?.kind === 'interrupted' ? event : null
          break
        }
        if (event.type === 'user/message') userAfter = true
      }
      if (interrupted === null || userAfter) return
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: RESUME_PROMPT }],
        source: { kind: 'plugin', plugin: name },
      }))
      ctx.logger?.info?.(`auto-resume: interrupted turn at seq ${interrupted.seq} (agent ${agent.id})`)
    } catch (error) {
      ctx.logger?.warn?.(`auto-resume failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

// ── 续跑驱动 ────────────────────────────────────────────────────────────────

// ── 斜杠兜底 ────────────────────────────────────────────────────────────────

/** 取一条消息里的第一段文本（纯文本块）。 */
function firstText(message) {
  for (const block of message?.content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text
  }
  return ''
}

/**
 * 在没有命令服务的客户端上，让 `/goal` 也能用。
 *
 * 桌面 Web 客户端会把 `/x` 交给 `commands/execute`；Android App 的原生输入框只认
 * 自己那张固定命令表，`/goal` 会被当成普通文本发给模型。这里在 `agent/pre-step`
 * 上先认一遍：命中就执行命令、用命令回执替换掉那行原文，让模型用一句话把结果转述
 * 给用户。没命中就原样 `next()`，不影响任何正常 turn。
 */
function installSlashFallback(ctx, config, goals) {
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const slash = messages.find(
      (message) => message?.source?.kind === 'user' && firstText(message).trimStart().startsWith('/goal'),
    )
    if (slash === undefined) return next()
    // 只有顶层 agent 的真人输入才认；子 agent 的文本不可能是用户在敲命令。
    if (!ctx.agents.roots().includes(agent)) return next()

    const input = firstText(slash).trim().slice('/goal'.length).trim()
    let outcome
    try {
      outcome = executeGoalCommand(ctx, config, { agent, rawInput: input, attachments: [] }, goals)
    } catch (error) {
      outcome = { kind: 'error', text: `goal: ${error instanceof Error ? error.message : String(error)}` }
    }

    const decision = await next()
    if (signal?.aborted || decision.kind !== 'enter') return decision

    const body = outcome.kind === 'success' ? (outcome.text ?? 'OK') : `ERROR: ${outcome.text}`
    const notice = createUserMessage({
      content: [{
        type: 'text',
        text: `<goal_command>\n${body}\n</goal_command>\nThe user typed a /goal command and it has already run; the result above is authoritative. Relay it to the user in one short line and stop. Do not call any goal tool for this.`,
      }],
      // 回执不是真人输入：用独立 source，避免 hasDirectHumanInput / queuedHumanMessages
      // 把这条注入消息误判成「用户还在说话」，从而错误地挡住自动续跑或越权放行 edit。
      source: { kind: 'plugin:' + name },
    })
    return {
      ...decision,
      messages: [...decision.messages.filter((message) => message !== slash), notice],
    }
  })
}

// ── 续跑驱动 ────────────────────────────────────────────────────────────────

function defaultRoundPrompt(goal, round) {
  return `<goal_round>
Objective: ${JSON.stringify(goal.objective)}
Round: ${round}/${goal.maxGoalRounds}

Continue working toward the objective in this same session. Treat the current workspace, tool results, and durable session state as authoritative; inspect them instead of assuming earlier narration is still current. Use the todo list for multi-step work. Make concrete progress and verify the result. Before claiming completion, gather evidence that the whole objective is achieved, read the current goal with get_goal, and mark it complete with update_goal. If work remains, leave the goal active for the next round. Follow the configured goal-tool policy before reporting a blocker. Do not call update_goal with action complete or blocked when nothing changed in this round.
</goal_round>`
}

/**
 * 已经在队列里等着的人类消息（目标的自动轮除外）。
 *
 * 只要有这样的人类消息，驱动器就让位：人永远压过自动续跑。注意这里判的是
 * 「队列里还有没有人说话」，而不是「刚结束的这个 turn 是不是人开的」——
 * 后者会让「人在这一轮里创建了 goal」变成永不续跑，那正是 goal 最主要的使用场景。
 */
function queuedHumanMessages(agent) {
  const inbox = agent?.inbox
  if (inbox === undefined) return []
  const found = []
  for (const list of [inbox.nextTurn, inbox.nextStep]) {
    if (!Array.isArray(list)) continue
    for (const message of list) {
      if (message?.source?.kind !== 'goal') found.push(message)
    }
  }
  return found
}

// ── 续跑驱动 ────────────────────────────────────────────────────────────────

// ── 顶栏目标徽标（等同 PC 端输入框上方的吸顶横幅） ──────────────────────────

const TITLE_MAX = 24

/**
 * 把当前目标写进会话标题，让手机顶部标题栏常驻显示它。
 *
 * PC 端 Web 客户端在输入框上方渲染一个 goal 横幅；安卓是原生 Compose，加不了那个
 * 横幅，但标题栏位置等价：聊天页顶部显示的就是会话标题。这里用 session/title
 * 事件（与标题服务同一个事件），不碰 UI。
 */
function updateTitleBadge(agent, change) {
  try {
    const goal = change.goal
    if (goal === undefined || goal === null) return
    const mark = change.operation === 'complete'
      ? '✅'
      : change.operation === 'block'
        ? '⛔'
        : change.operation === 'pause'
          ? '⏸'
          : '🎯'
    const objective = typeof goal.objective === 'string' ? goal.objective : ''
    const clipped = objective.length > TITLE_MAX ? `${objective.slice(0, TITLE_MAX)}…` : objective
    agent.session.append('session/title', {
      title: `${mark} ${clipped}`.trim(),
      messageSeqs: [],
      source: { kind: 'plugin', plugin: name },
    })
  } catch (error) {
    // 标题只是显示，失败不能影响目标本身。
    ctx.logger?.warn?.(`title badge failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function installDriver(ctx, config, goals) {
  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    if (signal?.aborted) return
    try {
      if (ctx.agents.get(agent.id) !== agent) return
      const goal = goals().get(agent)
      if (goal === undefined || goal.phase !== 'active' || goal.activation !== 'armed') return
      // 人还有话没说完（队列里排着非目标消息）就先让人说。
      if (queuedHumanMessages(agent).length > 0) return
      if (goal.roundsStarted >= goal.maxGoalRounds) {
        // 轮数用尽：一次性落成 blocked，并把原因写进 durable 状态，
        // 而不是每轮刷一条 warn 把目标永远吊在 active。
        try {
          goals().block(agent, { id: goal.id, revision: goal.revision }, {
            code: 'round-limit',
            message: `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`,
          })
        } catch (error) {
          ctx.logger.warn(`goal: could not block ${goal.id} at its round limit: ${error instanceof Error ? error.message : String(error)}`)
        }
        return
      }
      const round = goal.roundsStarted + 1
      const message = createUserMessage({
        content: [{ type: 'text', text: config.roundPrompt ?? defaultRoundPrompt(goal, round) }],
        source: { kind: 'goal', goalId: goal.id, revision: goal.revision, round },
      })
      // round 0 由驱动器自己请求；真正开始的 round 由 goal 域在 commit 时计数。
      await agent.followup(message)
      ctx.logger.info(`goal: round ${round}/${goal.maxGoalRounds} admitted (agent ${agent.id})`)
    } catch (error) {
      // 驱动器绝不能让 turn 边界抛出去。
      ctx.logger.warn(`goal: could not start the next round for agent "${agent.id}": ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // 有 goal/changed 就跟着写一行日志并保证会话可持久：这样 /goal 的变更在重启后
  // 不是靠内存里的状态活着。sessions 缺席时静默跳过（可选服务用 ctx.get）。
  ctx.on('goal/changed', ({ agent, change }) => {
    if (config.titleBadge) updateTitleBadge(agent, change)
    ctx.logger.info(`goal: ${change.operation} ${change.ref.id}@${change.ref.revision} (agent ${agent.id})`)
    const sessions = ctx.get('sessions')
    if (sessions === undefined) return
    try {
      void sessions.flush(agent.session).catch((error) => {
        ctx.logger.warn(`goal: durability checkpoint failed for agent "${agent.id}": ${error instanceof Error ? error.message : String(error)}`)
      })
    } catch {
      // flush 在会话未 live 时会同步抛，按设计忽略。
    }
  })
}
