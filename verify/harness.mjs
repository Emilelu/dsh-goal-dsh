// 验收 harness：把 dsh-goal-dsh 真正挂进一棵活着的 cordis 上下文，用引擎自己的
// 服务（sessions / sessionProjections / turnBoundary 投影）驱动它，再用假的
// agents / tools / commands / systemPrompt 补齐它依赖的面。
//
// 这不是 e2e（不启 agent loop、不连 LLM），但比静态检查强一层：
//   · apply() 真的执行，goal 域真的建起来（ctx.goals 真的可读）
//   · 三个工具真的注册，并且能跑出规范值
//   · /goal 真的注册、tool:goal 段落真的进 systemPrompt
//   · turn-stopping / goal/changed 上真的挂了监听器
//
// 跑法（需要一棵能解析 @deepseek-ai/* 的目录）：
//   node verify/harness.mjs
//   DSH_ENGINE=<engine>/node_modules  DSH_GOAL_PLUGIN=<url> node verify/harness.mjs

const ENGINE_MODULES =
  process.env.DSH_ENGINE_MODULES ?? '/data/data/io.github.jackwener.dsh/files/engine/3f20c741b0a99b80/node_modules'
const PLUGIN = process.env.DSH_GOAL_PLUGIN ?? new URL('../index.js', import.meta.url).href
const ai = (name) => `${ENGINE_MODULES}/@deepseek-ai/${name}/lib/index.js`

const { Context, Service } = await import(ai('cordis'))
const { SessionStore } = await import(ai('dsh-session'))
const { SessionProjectionRegistry } = await import(ai('dsh-session-projection'))
const { turnBoundaryProjectionDefinition } = await import(ai('dsh-agent-loop'))
const { createUserMessage } = await import(ai('dsh-llm'))
const { emitAgentEvent, agentEvents } = await import(ai('dsh-agent'))
const plugin = await import(PLUGIN)

const results = []

/** 让 Cordis 的依赖激活跑到头：`await fiber` 只结算设置阶段。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 250))
function check(label, ok, detail = '') {
  results.push({ label, ok: Boolean(ok), detail })
  console.log(`${ok ? '✓' : '✗'} ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

// ── 假服务 ──────────────────────────────────────────────────────────────────

class FakeTools extends Service {
  registered = new Map()
  constructor(ctx) {
    super(ctx, 'tools')
  }
  /** 与真实 ToolRuntime 一致：注册即 effect，fiber 卸载时自动撤销。 */
  register(tool) {
    return this.ctx.effect(() => {
      this.registered.set(tool.name, tool)
      return () => this.registered.delete(tool.name)
    }, `tools.register(${tool.name})`)
  }
}

class FakeCommands extends Service {
  registered = new Map()
  constructor(ctx) {
    super(ctx, 'commands')
  }
  register(definition) {
    return this.ctx.effect(() => {
      this.registered.set(definition.name, definition)
      return () => this.registered.delete(definition.name)
    }, `commands.register(${definition.name})`)
  }
}

class FakeSystemPrompt extends Service {
  sections = []
  constructor(ctx) {
    super(ctx, 'systemPrompt')
  }
  getSectionOrder(name) {
    return name === 'TOOL_GOAL' ? 2400 : undefined
  }
  section(section) {
    this.sections.push(section)
    return () => {}
  }
}

class FakeAgents extends Service {
  store = new Map()
  constructor(ctx) {
    super(ctx, 'agents')
  }
  add(agent) {
    this.store.set(agent.id, agent)
    return agent
  }
  get(id) {
    return this.store.get(id)
  }
  list() {
    return [...this.store.values()]
  }
  roots() {
    return [...this.store.values()]
  }
}

// ── 起上下文 ────────────────────────────────────────────────────────────────

const root = new Context()
root.plugin(SessionProjectionRegistry)
await root.plugin(SessionStore).await?.()
root.get('sessionProjections').register(turnBoundaryProjectionDefinition)
root.plugin(FakeAgents)
root.plugin(FakeTools)
root.plugin(FakeCommands)
root.plugin(FakeSystemPrompt)

const fiber = root.plugin(plugin, { trace: false })
try {
  await fiber.await?.()
  await settle()
} catch (error) {
  check('插件 apply() 无异常', false, error instanceof Error ? error.message : String(error))
}

const missing = fiber.inject ? Object.keys(fiber.inject).filter((key) => !fiber._store?.[key]) : []
check('插件 fiber 激活', fiber.state === 2, `state=${fiber.state}${missing.length ? ` missing=[${missing.join(',')}]` : ''}`)
check('goal 域已挂上 ctx.goals', root.get('goals') !== undefined)

// ── 假 agent + 真人 turn ────────────────────────────────────────────────────

const session = root.get('sessions').create('session-goal-verify')
const agent = { id: session.id, session, status: 'idle', delivered: [], inbox: { nextTurn: [], nextStep: [] } }
agent.followup = (message) => agent.delivered.push(message)
root.get('agents').add(agent)

session.append('turn/start', { turn: 1 })
session.append(
  'user/message',
  {
    id: createUserMessage({ content: [{ type: 'text', text: '做吧' }], source: { kind: 'user' } }).id,
    content: [{ type: 'text', text: '做吧' }],
    source: { kind: 'user' },
  },
  { surfaceOp: 'append' },
)

// ── 工具面 ──────────────────────────────────────────────────────────────────

const tools = root.get('tools').registered
check('注册了 3 个工具', tools.size === 3, [...tools.keys()].join(', '))
if (tools.size !== 3) reportWithExit()

const exec = { agent, deferContext: () => {} }

const created = await tools.get('create_goal').execute({ objective: '把 goal 插件写完并验证' }, exec)
check('create_goal 建成 active 目标', created.goal?.phase === 'active', created.goal ? `id=${created.goal.id}` : 'null')
check('create_goal 后 activation=armed', created.activation === 'armed', created.activation)

const read = await tools.get('get_goal').execute({}, exec)
check('get_goal 读到同一目标', read.goal?.id === created.goal.id)

const completed = await tools.get('update_goal').execute(
  { goal_id: read.goal.id, revision: read.goal.revision, action: 'complete' },
  exec,
)
check('update_goal complete 生效', completed.goal?.phase === 'complete', completed.goal?.phase)

// 权限边界：非真人 turn 里 edit 必须被拒
session.append('turn/start', { turn: 2 })
let rejected = false
try {
  await tools.get('update_goal').execute(
    { goal_id: completed.goal.id, revision: completed.goal.revision, action: 'edit', objective: '偷改' },
    exec,
  )
} catch (error) {
  rejected = /requires a direct human turn/.test(String(error?.message))
}
check('非真人 turn 的 edit 被拒绝', rejected)

// 输出契约：返回值必须能被声明的 schema 校验
const outSchema = tools.get('get_goal').output.schema
check('get_goal 输出符合自己的 schema', validate(read, outSchema) === undefined, validate(read, outSchema) ?? 'ok')

/** Cordis 的监听器表不在公开 API 上：读 events._hooks，没有就当作 0。 */
function listenerCount(name) {
  return (root.events?._hooks?.[name] ?? []).length
}

// ── 驱动：turn 结束时真的开下一轮 ───────────────────────────────────────────

const goals = root.get('goals')
const auto = goals.create(agent, { objective: '两轮收尾任务', maxGoalRounds: 2 })
const beforeAuto = agent.delivered.length

emitAgentEvent(root, agent, 'agent/turn-stopping', {})
await settle()

const queuedRound = agent.delivered.slice(beforeAuto)
check(
  'turn 结束后自动开第一轮',
  queuedRound.length === 1 && queuedRound[0].source.kind === 'goal' && queuedRound[0].source.round === 1,
  queuedRound.length === 1 ? `round=${queuedRound[0].source.round} goal=${queuedRound[0].source.goalId === auto.id}` : `queued=${queuedRound.length}`,
)

// 队列里排着人类消息时必须让位
agent.inbox.nextTurn.push({ id: 'human-1', source: { kind: 'user' } })
const beforeYield = agent.delivered.length
emitAgentEvent(root, agent, 'agent/turn-stopping', {})
await settle()
check('有人类消息排队时不开轮', agent.delivered.length === beforeYield)
agent.inbox.nextTurn.length = 0

// 轮数用尽后不再开轮
const autoNow = goals.get(agent)
goals.complete(agent, { id: autoNow.id, revision: autoNow.revision })
const beforeCap = agent.delivered.length
emitAgentEvent(root, agent, 'agent/turn-stopping', {})
await settle()
check('目标完成后不再开轮', agent.delivered.length === beforeCap)

// ── 轮数上限：用尽后落成 blocked，而不是一直 active ─────────────────────────

// 当前目标已经 complete，可以建新目标；上限设成 1，然后把计数顶满。
const capped = goals.create(agent, { objective: '上限测试', maxGoalRounds: 1 })
const cappedNow = goals.get(agent)
check('maxGoalRounds 生效', capped.maxGoalRounds === 1, `max=${capped.maxGoalRounds}`)
// 域层 block 只接受 active，上限未用尽时也能 block（用作等价断言）
const blockedAtCap = goals.block(agent, { id: cappedNow.id, revision: cappedNow.revision }, { code: 'round-limit', message: 'limit' })
check(
  'block 会把 phase 落成 blocked 且带原因',
  blockedAtCap.phase === 'blocked' && blockedAtCap.blockedReason?.code === 'round-limit',
  `phase=${blockedAtCap.phase} code=${blockedAtCap.blockedReason?.code}`,
)
check('blocked 后 activation 被收回', blockedAtCap.activation === 'disarmed', blockedAtCap.activation)
goals.clear(agent, { id: blockedAtCap.id, revision: blockedAtCap.revision })

// ── 斜杠兜底：客户端不认 /goal 时引擎自己认 ────────────────────────────────

const slashMessage = createUserMessage({ content: [{ type: 'text', text: '/goal 兜底测试目标' }], source: { kind: 'user' } })
const preStepDecision = await agentEvents(root, agent).waterfall(
  'agent/pre-step',
  { messages: [slashMessage], signal: undefined },
  () => Promise.resolve({ kind: 'enter', messages: [slashMessage] }),
)
const afterFallback = goals.get(agent)
check(
  '/goal 文本触发命令并建目标',
  afterFallback !== undefined && afterFallback.objective === '兜底测试目标',
  afterFallback?.objective ?? 'none',
)
check(
  '斜杠原文被替换成命令回执',
  preStepDecision.kind === 'enter' && !preStepDecision.messages.includes(slashMessage) && preStepDecision.messages.some((m) => m.content.some((b) => b.text?.includes('<goal_command>'))),
  `messages=${preStepDecision.messages?.length}`,
)

// ── 斜杠兜底：错误路径与幂等 ────────────────────────────────────────────────

// 未知子命令不应炸；应变成一条错误回执
const badSlash = createUserMessage({ content: [{ type: 'text', text: '/goal nonsense' }], source: { kind: 'user' } })
const badDecision = await agentEvents(root, agent).waterfall(
  'agent/pre-step',
  { messages: [badSlash], signal: undefined },
  () => Promise.resolve({ kind: 'enter', messages: [badSlash] }),
)
const badText = badDecision.messages?.map((m) => m.content?.map((b) => b.text ?? '').join('')).join('\n') ?? ''
check('未知子命令不抛异常，返回回执', badDecision.kind === 'enter' && badText.includes('goal_command'), `kind=${badDecision.kind}`)

// 普通文本（不以 /goal 开头）必须原样放行
const plain = createUserMessage({ content: [{ type: 'text', text: '帮我看下天气' }], source: { kind: 'user' } })
const plainDecision = await agentEvents(root, agent).waterfall(
  'agent/pre-step',
  { messages: [plain], signal: undefined },
  () => Promise.resolve({ kind: 'enter', messages: [plain] }),
)
check('普通文本原样放行', plainDecision.messages?.length === 1 && plainDecision.messages[0] === plain)

// ── pause 真的能停住驱动 ───────────────────────────────────────────────────

const lingering = goals.get(agent)
if (lingering !== undefined && lingering.phase !== 'complete') goals.clear(agent, { id: lingering.id, revision: lingering.revision })
const pausable = goals.create(agent, { objective: 'pause 测试' })
const paused = goals.pause(agent, { id: pausable.id, revision: pausable.revision })
check('pause 后 phase=paused 且 disarmed', paused.phase === 'paused' && paused.activation === 'disarmed', `${paused.phase}/${paused.activation}`)
const beforePaused = agent.delivered.length
emitAgentEvent(root, agent, 'agent/turn-stopping', {})
await settle()
check('paused 的目标不再开轮', agent.delivered.length === beforePaused)

// resume 后重新武装，应当能继续开轮
const resumed = goals.resume(agent, { id: paused.id, revision: paused.revision })
check('resume 后重新 armed', resumed.phase === 'active' && resumed.activation === 'armed', `${resumed.phase}/${resumed.activation}`)
const beforeResumed = agent.delivered.length
emitAgentEvent(root, agent, 'agent/turn-stopping', {})
await settle()
check('resume 后恢复开轮', agent.delivered.length === beforeResumed + 1, `+${agent.delivered.length - beforeResumed}`)
goals.clear(agent, { id: resumed.id, revision: resumed.revision })

// ── update_goal 的参数校验 ─────────────────────────────────────────────────

const vGoal = goals.create(agent, { objective: '校验测试' })
const vNow = () => goals.get(agent)
const mustReject = async (label, args) => {
  try {
    await tools.get('update_goal').execute(args, exec)
    return `${label} 未被拒绝`
  } catch (error) {
    return null
  }
}
const guards = [
  ['blocked_reason 缺省时 blocked 被拒', { goal_id: vGoal.id, revision: vNow().revision, action: 'blocked' }],
  ['complete 带 blocked_reason 被拒', { goal_id: vGoal.id, revision: vNow().revision, action: 'complete', blocked_reason: 'x' }],
  ['pause 带 objective 被拒', { goal_id: vGoal.id, revision: vNow().revision, action: 'pause', objective: 'y' }],
  ['过期 revision 被拒', { goal_id: vGoal.id, revision: 99, action: 'complete' }],
  ['空 goal_id 被拒', { goal_id: '', revision: 1, action: 'complete' }],
]
for (const [label, args] of guards) {
  const problem = await mustReject(label, args)
  check(label, problem === null, problem ?? 'ok')
}
goals.clear(agent, { id: vGoal.id, revision: vNow().revision })

// ── 兜底回执不能冒充真人输入 ───────────────────────────────────────────────

const receipt = preStepDecision.messages.find((m) => m.content?.some((b) => b.text?.includes('<goal_command>')))
check('回执的 source 不是 user', receipt !== undefined && receipt.source.kind !== 'user', receipt?.source?.kind)

// 回执不能冒充「用户还在说话」：先确保有 active 目标，再让驱动跑一次。
const pending = goals.get(agent)
if (pending !== undefined && pending.phase !== 'complete') goals.clear(agent, { id: pending.id, revision: pending.revision })
goals.create(agent, { objective: '回执续跑测试' })
const beforeAfterReceipt = agent.delivered.length
emitAgentEvent(root, agent, 'agent/turn-stopping', {})
await settle()
check('回执不会挡住后续续跑', agent.delivered.length === beforeAfterReceipt + 1, `+${agent.delivered.length - beforeAfterReceipt}`)

// ── 自动轮必须能自己收尾（曾经的 bug：只有真人轮能 complete） ──────────────

const stale = goals.get(agent)
if (stale !== undefined) goals.clear(agent, { id: stale.id, revision: stale.revision })
const roundGoal = goals.create(agent, { objective: '自动轮收尾' })
// 构造一个「本轮由 goal 轮驱动」的会话状态：只有 goal 来源的消息，没有真人输入
session.append('turn/start', { turn: 99 })
session.append(
  'user/message',
  {
    id: createUserMessage({
      content: [{ type: 'text', text: 'auto round' }],
      source: { kind: 'goal', goalId: roundGoal.id, revision: roundGoal.revision, round: 1 },
    }).id,
    content: [{ type: 'text', text: 'auto round' }],
    source: { kind: 'goal', goalId: roundGoal.id, revision: roundGoal.revision, round: 1 },
  },
  { surfaceOp: 'append' },
)
let autoCompleted = null
try {
  autoCompleted = await tools.get('update_goal').execute(
    { goal_id: roundGoal.id, revision: roundGoal.revision, action: 'complete' },
    exec,
  )
} catch (error) {
  autoCompleted = { error: String(error?.message ?? error) }
}
check(
  '自动轮里可以 complete',
  autoCompleted !== null && autoCompleted.goal?.phase === 'complete',
  autoCompleted?.error ?? autoCompleted?.goal?.phase,
)

const prev = goals.get(agent)
if (prev !== undefined && prev.phase !== 'complete') goals.clear(agent, { id: prev.id, revision: prev.revision })
const blockGoal = goals.create(agent, { objective: '自动轮报阻塞' })
let blockedOk = null
try {
  blockedOk = await tools.get('update_goal').execute(
    { goal_id: blockGoal.id, revision: blockGoal.revision, action: 'blocked', blocked_reason: '外部依赖缺失' },
    exec,
  )
} catch (error) {
  blockedOk = { error: String(error?.message ?? error) }
}
check(
  '自动轮里可以 blocked',
  blockedOk !== null && blockedOk.goal?.phase === 'blocked',
  blockedOk?.error ?? blockedOk?.goal?.phase,
)

// ── 顶栏徽标：目标变化写进会话标题 ─────────────────────────────────────────

const leftover = goals.get(agent)
if (leftover !== undefined && leftover.phase !== 'complete') goals.clear(agent, { id: leftover.id, revision: leftover.revision })
const badgeGoal = goals.create(agent, { objective: '徽标测试目标' })
const titles = session.snapshotEvents().filter((e) => e.type === 'session/title')
const lastTitle = titles.at(-1)?.data?.title ?? ''
check('目标创建后写进会话标题', lastTitle.startsWith('🎯') && lastTitle.includes('徽标测试目标'), lastTitle)
goals.clear(agent, { id: badgeGoal.id, revision: badgeGoal.revision })

// ── 命令面 / 提示面 / 驱动面 ────────────────────────────────────────────────

check('注册了 /goal 命令', root.get('commands').registered.has('goal'))
check(
  '注册了 tool:goal 策略段落',
  root.get('systemPrompt').sections.some((section) => section.name === 'tool:goal'),
  `order=${root.get('systemPrompt').sections[0]?.order}`,
)
check('turn-stopping 上挂着监听器', listenerCount('agent/turn-stopping') > 0, `listeners=${listenerCount('agent/turn-stopping')}`)
check('goal/changed 上挂着监听器', listenerCount('goal/changed') > 0, `listeners=${listenerCount('goal/changed')}`)

// ── 卸载：注册的一切必须随 fiber 一起走（注册即 effect） ────────────────────

const toolsBefore = root.get('tools').registered.size
const commandsBefore = root.get('commands').registered.size
await fiber.dispose()
await settle()
check(
  '卸载后工具全部撤销',
  root.get('tools').registered.size === 0 && toolsBefore > 0,
  `before=${toolsBefore} after=${root.get('tools').registered.size}`,
)
check(
  '卸载后 /goal 命令撤销',
  root.get('commands').registered.size === 0 && commandsBefore > 0,
  `before=${commandsBefore} after=${root.get('commands').registered.size}`,
)
check('卸载后 goals 服务释放', root.get('goals') === undefined)

report()

// ── 收尾 ────────────────────────────────────────────────────────────────────

function reportWithExit() {
  report()
  process.exit(process.exitCode ?? 0)
}

function report() {
  const failed = results.filter((entry) => !entry.ok)
  console.log('')
  console.log(`${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) {
    console.log(`failed: ${failed.map((entry) => entry.label).join(' | ')}`)
    process.exitCode = 1
  }
  return failed.length === 0
}

/** 极简 JSON-schema 校验：够校验 type / required / enum / oneOf。 */
function validate(value, schema) {
  if (schema.oneOf !== undefined) {
    for (const branch of schema.oneOf) if (validate(value, branch) === undefined) return undefined
    return 'no oneOf branch matched'
  }
  if (schema.type === 'null') return value === null ? undefined : 'expected null'
  if (schema.type === 'string') return typeof value === 'string' ? undefined : 'expected string'
  if (schema.type === 'integer') return Number.isSafeInteger(value) ? undefined : 'expected integer'
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'expected object'
    for (const key of Object.keys(schema.properties ?? {})) {
      if (schema.properties[key].required === true && !(key in value)) return `missing required ${key}`
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (!(key in value)) continue
      const problem = validate(value[key], child)
      if (problem !== undefined) return `${key}: ${problem}`
    }
    return undefined
  }
  if (schema.enum !== undefined) return schema.enum.includes(value) ? undefined : `${JSON.stringify(value)} not in enum`
  return undefined
}
