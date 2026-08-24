// ============================================================================
// dsh-workspace-prompts —— Host 半（正式 DSH 插件，独立 npm 包，零构建）
// 需求：每个工作区一条自定义提示词（单条生效），仅在新建会话时固化注入。
// 与动态插件版的差异：
//   - ESM 导出 name/inject/apply（而非函数体 return {...}）
//   - 文件读写用 node:fs/promises（而非沙箱 fs 服务）
//   - Client→Host RPC 用 connection.rpc.handle（而非 harness.handle）
// ============================================================================
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "workspace-prompts";
export const inject = ["workspaceRegistry", "sessions", "connection", "tools"];

// --- 诊断日志（落盘到 ~/.dsh/workspace-prompts/plugin.log；失败静默，不影响功能） ---
const LOG_DIR = join(homedir(), ".dsh", "workspace-prompts");
const LOG_FILE = join(LOG_DIR, "plugin.log");

async function log(line) {
  try {
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(LOG_FILE, "[" + new Date().toISOString() + "] " + line + "\n", "utf8");
  } catch (_) {
    /* 日志失败不影响功能 */
  }
}

// --- 集中配置（避免魔法数字/字符串散落） ---
const CONFIG = Object.freeze({
  fileName: '.workspace-prompts.json', // 每个工作区根目录下的数据文件
  maxItems: 50,          // 单工作区提示词条数上限
  maxTitleLen: 50,       // 标题最大长度（字符）
  maxContentLen: 4000,   // 内容最大长度（字符）
  sectionName: 'workspace-prompts', // 注入的提示词 section 名（waterfall 追加时使用）
  rpcChannel: '/workspace-prompts', // Client→Host RPC 前缀通道
})

// RPC 业务错误码 → 用户可读文案；未知错误统一走 INTERNAL（不向客户端暴露内部细节）
const ERROR_MESSAGES = Object.freeze({
  NO_WORKSPACE: '会话不属于任何工作区',
  NOT_FOUND: '提示词不存在或已被删除',
  LIMIT: '提示词数量已达上限',
  REQUIRED: '标题和内容不能为空',
  TOO_LONG: '标题或内容超出长度限制',
})

// --- 纯工具函数 ---
function now() {
  return Date.now()
}

// 生成全局唯一条目 ID（时间戳 base36 + 随机后缀，无需外部依赖）
function makeId() {
  return now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
}

// 空状态（文件缺失/损坏时的回退，也是写入的初始形态）
function emptyState() {
  return { version: 1, activeId: null, items: [], snapshots: {} }
}

// 校验单条提示词条目：字段齐全且类型正确才保留
function isValidItem(it) {
  return it != null
    && typeof it.id === 'string'
    && typeof it.title === 'string'
    && typeof it.content === 'string'
    && typeof it.createdAt === 'number'
    && typeof it.updatedAt === 'number'
}

// 规范化读入的原始数据：丢弃非法字段/条目，保证内存状态结构一致
function normalizeState(raw) {
  const state = emptyState()
  if (raw == null || typeof raw !== 'object') return state

  if (Array.isArray(raw.items)) {
    state.items = raw.items.filter(isValidItem)
  }
  // activeId 必须指向真实存在的条目，否则置空（杜绝脏指针）
  if (typeof raw.activeId === 'string' && state.items.some((it) => it.id === raw.activeId)) {
    state.activeId = raw.activeId
  }
  // snapshots 允许任意 sessionId 键，值结构在注入时按需校验
  if (raw.snapshots != null && typeof raw.snapshots === 'object' && !Array.isArray(raw.snapshots)) {
    state.snapshots = raw.snapshots
  }
  return state
}

function findItem(state, id) {
  return state.items.find((it) => it.id === id)
}

// 校验并规整输入（trim 首尾空白）；不合法抛语义错误，由 RPC 层转错误码
function validateItemInput(input) {
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  if (title === '' || content === '') throw new Error('REQUIRED')
  if (title.length > CONFIG.maxTitleLen || content.length > CONFIG.maxContentLen) {
    throw new Error('TOO_LONG')
  }
  return { title, content }
}

// 深克隆纯 JSON 状态（state 均为标量字段，克隆安全；避免 fn 原地改动污染缓存）
function cloneState(state) {
  return JSON.parse(JSON.stringify(state))
}

// 快照内容 → 注入文本。空/非字符串返回空串（不注入）。
function promptText(content) {
  if (typeof content !== 'string' || content.trim() === '') {
    return ''
  }
  return '## 工作区提示词\n' + content
}

// --- 存储管理器 ---
// 每个工作区一个 Store：进程内缓存 + promise 链互斥 + 写盘。
// 所有读写都经过 mutate()，保证单进程内串行，避免并发覆盖。
function createStore(filePath) {
  let cached                   // 内存缓存（undefined = 尚未加载）
  let lock = Promise.resolve() // 互斥链

  // 读取并缓存状态；文件缺失/JSON 损坏均回退空状态，不中断插件
  async function readState() {
    if (cached !== undefined) return cached
    let raw
    try {
      raw = await readFile(filePath, 'utf8')
    } catch (err) {
      if (err != null && err.code === 'ENOENT') {
        cached = emptyState()
        return cached
      }
      throw err
    }
    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      console.error('[workspace-prompts] 配置文件解析失败，按空集合处理：', err)
    }
    cached = normalizeState(parsed)
    return cached
  }

  async function writeState(state) {
    await writeFile(filePath, JSON.stringify(state, null, 2), 'utf8')
  }

  // 互斥的"读-改-写"：fn 接收可变的克隆，原地修改后由 mutate 决定是否落盘。
  // 无变化时跳过写（例如注入时快照已存在，纯读场景零写 IO）。
  function mutate(fn) {
    const run = lock.then(async () => {
      const base = await readState()
      const working = cloneState(base)
      const before = JSON.stringify(working)
      const result = await fn(working)
      const after = JSON.stringify(working)
      if (after !== before) {
        await writeState(working)
        cached = working
      }
      return result
    })
    // 无论成功失败都推进锁链，保证后续操作不被一次失败卡死
    lock = run.catch(() => {})
    return run
  }

  return {
    // 只读列表（浅拷贝 items，杜绝外部持有内部引用）
    list() {
      return readState().then((state) => ({ items: state.items.slice(), activeId: state.activeId }))
    },

    // 新建（无 id）或更新（有 id）。新建不自动生效。原地修改 state，返回业务结果。
    saveItem(input) {
      return mutate(async (state) => {
        const clean = validateItemInput(input)
        const ts = now()

        if (input.id != null) {
          const idx = state.items.findIndex((it) => it.id === input.id)
          if (idx === -1) throw new Error('NOT_FOUND')
          state.items[idx] = { ...state.items[idx], title: clean.title, content: clean.content, updatedAt: ts }
          return state.items[idx]
        }

        if (state.items.length >= CONFIG.maxItems) throw new Error('LIMIT')
        const item = {
          id: makeId(),
          title: clean.title,
          content: clean.content,
          createdAt: ts,
          updatedAt: ts,
        }
        state.items.unshift(item)
        return item
      })
    },

    // 删除；若删的是生效条目，activeId 置空（Host 强制一致性）。原地修改 state。
    removeItem(id) {
      return mutate(async (state) => {
        const before = state.items.length
        state.items = state.items.filter((it) => it.id !== id)
        if (state.items.length === before) throw new Error('NOT_FOUND')
        if (state.activeId === id) state.activeId = null
        return { activeId: state.activeId }
      })
    },

    // 设为生效（自动替换旧生效）；传 null 取消生效。原地修改 state。
    activate(id) {
      return mutate(async (state) => {
        if (id !== null && findItem(state, id) === undefined) throw new Error('NOT_FOUND')
        state.activeId = id
        return { activeId: id }
      })
    },

    // 注入核心：返回本会话应输出的提示词文本。
    // 快路径：快照已存在 → 直接读缓存返回（零克隆零序列化，走高频组装路径）。
    // 慢路径：快照缺失（新建会话）→ 互斥固化写入后再返回；内部双检处理并发。
    // 快照直接存正文字符串（注入唯一消费的字段，不冗余存 title/time）。
    ensureSnapshot(sessionId) {
      const fast = readState().then((state) => state.snapshots[sessionId])
      return fast.then((existing) => {
        if (existing !== undefined) return promptText(existing)
        return mutate(async (state) => {
          const again = state.snapshots[sessionId]
          if (again !== undefined) return promptText(again)
          const active = findItem(state, state.activeId)
          if (active === undefined) return ''
          state.snapshots[sessionId] = active.content
          return promptText(active.content)
        })
      })
    },
  }
}

// 把数据层抛出的语义错误统一转为 RpcResult 的 error 分支
function rpcError(err) {
  const code = err instanceof Error && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, err.message)
    ? err.message
    : 'INTERNAL'
  if (code === 'INTERNAL') console.error('[workspace-prompts] RPC 内部错误：', err)
  return { ok: false, error: { code, message: ERROR_MESSAGES[code] || '内部错误' } }
}

// --- Plugin 入口 ---
export function apply(ctx) {
  const workspaceRegistry = ctx.get('workspaceRegistry')
  const sessions = ctx.get('sessions')
  const connection = ctx.get('connection')
  const tools = ctx.get('tools')
  log('apply start; workspaceRegistry=' + (workspaceRegistry != null) + ' sessions=' + (sessions != null) + ' connection=' + (connection != null) + ' connection.rpc=' + (connection != null && connection.rpc != null) + ' tools=' + (tools != null))
  if (workspaceRegistry == null || sessions == null || connection == null) {
    log('apply aborted: missing services')
    return
  }

  // 进程内 Store 缓存：workspacePath -> Store（同一工作区复用，串行互斥）
  const stores = new Map()

  function storeFor(workspacePath) {
    let store = stores.get(workspacePath)
    if (store === undefined) {
      store = createStore(workspacePath + '/' + CONFIG.fileName)
      stores.set(workspacePath, store)
    }
    return store
  }

  // 从 sessionId 定位工作区（cwd → resolveByPath）；无 cwd 或未注册目录返回 undefined
  async function workspaceFor(sessionId) {
    const session = sessions.get(sessionId)
    const cwd = session != null && session.header != null ? session.header.cwd : undefined
    log('workspaceFor sessionId=' + sessionId + ' session=' + (session != null) + ' cwd=' + cwd)
    if (cwd == null || cwd === '') return undefined
    const ws = await workspaceRegistry.resolveByPath(cwd)
    log('workspaceFor resolved=' + (ws != null) + (ws != null ? ' path=' + ws.path : ''))
    return ws
  }

  // 定位工作区，未命中抛业务错误（供 RPC 复用）
  async function requireWorkspace(sessionId) {
    const ws = await workspaceFor(sessionId)
    if (ws == null) throw new Error('NO_WORKSPACE')
    return ws
  }

  // 复用骨架：解析工作区 → 取 Store → 交给业务回调（fn 拿到 store 与 workspace）
  async function withStore(sessionId, fn) {
    const ws = await requireWorkspace(sessionId)
    return fn(storeFor(ws.path), ws)
  }

  // ===== RPC（Package 私有 Client→Host，经 connection.rpc 通道，仅 loopback） =====
  ctx.effect(() => {
    if (connection.rpc == null || typeof connection.rpc.handle !== 'function') {
      log('rpc: connection.rpc.handle unavailable')
      return () => {}
    }
    log('rpc: registering channel ' + CONFIG.rpcChannel)
    return connection.rpc.handle(CONFIG.rpcChannel, async (endpoint, payload) => {
      log('rpc:' + endpoint + ' payload=' + JSON.stringify(payload != null ? payload : null))
      try {
        switch (endpoint) {
          case 'list':
            return await withStore(payload != null ? payload.sessionId : undefined, async (store, ws) => {
              const data = await store.list()
              return { ok: true, value: { workspaceId: ws.id, workspaceTitle: ws.title, activeId: data.activeId, items: data.items } }
            })
          case 'save':
            return await withStore(payload != null ? payload.sessionId : undefined, async (store) => {
              const item = await store.saveItem((payload != null && payload.item != null) ? payload.item : {})
              return { ok: true, value: { item } }
            })
          case 'activate':
            return await withStore(payload != null ? payload.sessionId : undefined, async (store) => {
              // 未传 itemId 视为取消生效
              const itemId = payload != null && payload.itemId !== undefined ? payload.itemId : null
              const result = await store.activate(itemId)
              return { ok: true, value: { activeId: result.activeId } }
            })
          case 'remove':
            return await withStore(payload != null ? payload.sessionId : undefined, async (store) => {
              const result = await store.removeItem(payload != null ? payload.itemId : undefined)
              return { ok: true, value: { activeId: result.activeId } }
            })
          default:
            return { ok: false, error: { code: 'UNKNOWN', message: '未知操作' } }
        }
      } catch (err) {
        log('rpc error:' + endpoint + ' ' + (err instanceof Error ? err.message : String(err)))
        return rpcError(err)
      }
    }, { authority: 'loopback' })
  }, 'workspace-prompts: rpc channel')

  // ===== 模型工具：让 agent 能查看/更新当前工作区的提示词 =====
  const ITEM_SCHEMA = {
    type: 'object', additionalProperties: false, properties: {
      id: { type: 'string', required: true },
      title: { type: 'string', required: true },
      content: { type: 'string', required: true },
      createdAt: { type: 'number', required: true },
      updatedAt: { type: 'number', required: true },
    },
  }

  function renderToolValue(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value) }]
  }

  // 定位当前执行 agent 的工作区 store；失败抛错（由工具层转 tool error）
  async function storeForCurrentAgent(exec) {
    const agent = exec != null ? exec.agent : undefined
    const session = agent != null ? agent.session : undefined
    if (session == null) throw new Error('当前会话不可用')
    const ws = await workspaceFor(session.id)
    if (ws == null) throw new Error('当前会话不属于任何工作区')
    return storeFor(ws.path)
  }

  if (tools != null && typeof tools.register === 'function') {
    ctx.effect(() => tools.register(defineTool({
      name: 'workspace_prompt_get',
      description: '查看当前工作区的自定义提示词：列出所有条目，并标明当前生效（activeId）的那一条。返回的 activeId 为 null 表示当前没有生效提示词。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { activeId: { type: 'string' }, items: { type: 'array', items: ITEM_SCHEMA } } },
        render: renderToolValue,
      },
      async execute(_args, exec) {
        const store = await storeForCurrentAgent(exec)
        const data = await store.list()
        return { activeId: data.activeId, items: data.items }
      },
    })), 'workspace-prompts: tool get')

    ctx.effect(() => tools.register(defineTool({
      name: 'workspace_prompt_set',
      description: '设置当前工作区的自定义提示词：省略 id 则新建一条，提供 id 则更新该条，并自动设为生效（activeId）。提示词会在该工作区新建会话时固化进系统提示词；已存在会话不受影响。',
      parameters: {
        title: { type: 'string', required: true, description: '提示词标题（≤50 字符）' },
        content: { type: 'string', required: true, description: '提示词正文，会注入到该工作区新会话的系统提示词' },
        id: { type: 'string', description: '要更新的条目 id（workspace_prompt_get 返回）；省略则新建' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string', required: true }, title: { type: 'string', required: true }, content: { type: 'string', required: true }, active: { type: 'boolean', required: true, const: true } } },
        render: renderToolValue,
      },
      async execute(args, exec) {
        const store = await storeForCurrentAgent(exec)
        const input = args.id != null
          ? { id: args.id, title: args.title, content: args.content }
          : { title: args.title, content: args.content }
        const item = await store.saveItem(input)
        await store.activate(item.id)
        log('tool set: id=' + item.id + ' title=' + item.title)
        return { id: item.id, title: item.title, content: item.content, active: true }
      },
    })), 'workspace-prompts: tool set')
  }

  // ===== 注入（system-prompt/assemble 瀑布，异步读取 + 固化） =====
  // 缓存 sessionId → workspacePath，避免每次组装重复 realpath
  const workspacePathCache = new Map()

  async function workspacePathFor(sessionId) {
    const hit = workspacePathCache.get(sessionId)
    if (hit !== undefined) return hit
    const ws = await workspaceFor(sessionId)
    if (ws == null) return undefined
    workspacePathCache.set(sessionId, ws.path)
    return ws.path
  }

  // 会话销毁时清理路径缓存，避免随会话数无界增长
  ctx.on('agent/disposed', (payload) => {
    const agent = payload != null ? payload.agent : undefined
    if (agent != null && agent.id != null) workspacePathCache.delete(agent.id)
  })

  // 注入：section.text 是同步函数，无法做 fs 异步读取，故走 waterfall 追加 section。
  // 每次模型 step 组装时异步读取本会话固化快照（内存缓存命中则零 IO）。
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    const agent = context != null ? context.agent : undefined
    const session = agent != null ? agent.session : undefined
    if (session == null) return result

    const wsPath = await workspacePathFor(session.id)
    if (wsPath == null) return result

    const store = storeFor(wsPath)
    const text = await store.ensureSnapshot(session.id)
    if (text !== '') {
      result.sections.push({ name: CONFIG.sectionName, text })
    }
    return result
  })
}
