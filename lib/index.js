// ============================================================================
// dsh-workspace-prompts —— Host 半（正式 DSH 插件，独立 npm 包，零构建）
// 需求（提示词）：每个工作区一条自定义提示词（单条生效），仅在新建会话时固化注入。
// 需求（技能，v0.2.0）：把技能安装为「工作区专属」——存于 <工作区根>/.dsh/skills，
//   仅本工作区会话可见；注册 skills provider 兜底非 git 工作区，配三个模型工具。
// 与动态插件版的差异：
//   - ESM 导出 name/inject/apply（而非函数体 return {...}）
//   - 文件读写用 node:fs/promises（而非沙箱 fs 服务）
//   - Client→Host RPC 用 connection.rpc.handle（而非 harness.handle）
// ============================================================================
import { appendFile, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "workspace-prompts";
export const inject = ["workspaceRegistry", "sessions", "connection", "tools", "skills"];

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
  maxContentLen: 8000,   // 内容最大长度（字符）
  contentHashLen: 16,    // 快照去重用的内容哈希截断长度（hex 字符）
  renameRetries: 5,      // 原子写 rename 的瞬时失败重试次数（Windows 偶发 EPERM/EBUSY）
  renameRetryDelayMs: 20, // 重试基数（毫秒），按次数线性退避
  sectionName: 'workspace-prompts', // 注入的提示词 section 名（waterfall 追加时使用）
  rpcChannel: '/workspace-prompts', // Client→Host RPC 前缀通道
  skillRoot: ['.dsh', 'skills'], // 工作区专属技能目录（相对工作区根；与 DSH 引擎的项目技能目录同名）
  skillProvider: 'workspace',    // 本插件在 skills 注册表里的 provider 名
  skillSource: 'workspace',      // 候选的 source 标记
  skillRank: 350,                // 候选 rank：低于用户级(~/.dsh/skills 400)，高于预设 custom(300)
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

// 状态格式版本：1 = snapshots 直接存正文全文（每会话一份副本）；2 = snapshots 存内容哈希，正文存 contents
const STATE_VERSION = 2

// 空状态（文件缺失/损坏时的回退，也是写入的初始形态）
function emptyState() {
  return { version: STATE_VERSION, activeId: null, items: [], snapshots: {}, contents: {} }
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
  // contents：内容哈希 → 正文，仅保留非空字符串
  if (raw.contents != null && typeof raw.contents === 'object' && !Array.isArray(raw.contents)) {
    for (const [hash, text] of Object.entries(raw.contents)) {
      if (typeof text === 'string' && text !== '') state.contents[hash] = text
    }
  }
  // snapshots：逐值判定，**不依赖 version**——旧版本代码会把 v2 文件回写成 version=1
  // （它只搬 snapshots、丢掉 contents），若按 version 判定就会把哈希串当正文注入，
  // 并把文件里真正的正文覆盖掉。判定顺序：
  //   ① 值命中 contents ⇒ 哈希引用，直接绑定；
  //   ② 文件带 contents，或值本身是哈希形态 ⇒ 视为引用，正文缺失就丢弃该条
  //      （下次注入按当前生效条目重新固化，绝不把哈希当提示词）；
  //   ③ 其余才当作 v1 的正文全文，就地迁移成哈希。
  if (raw.snapshots != null && typeof raw.snapshots === 'object' && !Array.isArray(raw.snapshots)) {
    const rawContents = raw.contents != null && typeof raw.contents === 'object' && !Array.isArray(raw.contents)
      ? raw.contents
      : {}
    const hasContents = Object.keys(rawContents).length > 0
    for (const [sessionId, value] of Object.entries(raw.snapshots)) {
      if (typeof value !== 'string' || value === '') continue
      if (Object.prototype.hasOwnProperty.call(state.contents, value)) {
        state.snapshots[sessionId] = value
      } else if (hasContents || looksLikeHash(value)) {
        continue
      } else {
        const hash = contentHash(value)
        state.contents[hash] = value
        state.snapshots[sessionId] = hash
      }
    }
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

// 提示词正文 → 内容哈希。同一份正文在任意多个会话间只存一份（去重）。
function contentHash(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, CONFIG.contentHashLen)
}

// 快照值是否为内容哈希形态（v2 的引用）。真实提示词正文不可能恰好是 16 位 hex。
function looksLikeHash(value) {
  return typeof value === 'string'
    && value.length === CONFIG.contentHashLen
    && /^[0-9a-f]+$/.test(value)
}

// 取本会话钉住的正文；原型链上的同名键不算命中
function resolveContent(state, sessionId) {
  const hash = state.snapshots[sessionId]
  return typeof hash === 'string' && Object.prototype.hasOwnProperty.call(state.contents, hash)
    ? state.contents[hash]
    : undefined
}

// 是否含需要迁移的 v1 正文（值既不是已知哈希、也不是哈希形态）。无这类值则无需迁移。
function isLegacyState(raw) {
  if (raw == null || typeof raw !== 'object') return false
  const snap = raw.snapshots
  if (snap == null || typeof snap !== 'object' || Array.isArray(snap)) return false
  const contents = raw.contents != null && typeof raw.contents === 'object' && !Array.isArray(raw.contents)
    ? raw.contents
    : {}
  return Object.values(snap).some((value) =>
    typeof value === 'string'
    && value !== ''
    && !Object.prototype.hasOwnProperty.call(contents, value)
    && !looksLikeHash(value))
}

// --- 存储管理器 ---
// 每个工作区一个 Store：进程内缓存 + promise 链互斥 + 写盘。
// 所有读写都经过 mutate()，保证单进程内串行，避免并发覆盖。
function createStore(filePath) {
  let cached                   // 内存缓存（undefined = 尚未加载）
  let lock = Promise.resolve() // 互斥链
  let loading = null           // 首次加载的 in-flight promise（并发读共用）
  let migrated = false         // 旧格式是否已就地写盘迁移（每 Store 一次）

  // 读取状态（命中缓存则零 IO）。
  // 并发的首次读取共用同一个 in-flight promise：否则「提交早于写、resolve 晚于写」的读会把
  // cached 覆盖回陈旧内容，随后被排队的迁移写盘固化 ⇒ 已成功返回的写盘被静默撤销。
  function readState() {
    if (cached !== undefined) return Promise.resolve(cached)
    if (loading === null) {
      loading = loadFromDisk().finally(() => { loading = null })
    }
    return loading
  }

  // 从磁盘加载并缓存状态；文件缺失/JSON 损坏均回退空状态，不中断插件
  async function loadFromDisk() {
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
    const legacy = isLegacyState(parsed)
    cached = normalizeState(parsed)
    // 旧格式（每会话一份正文副本）首次读取时写盘一次去重后的新格式。
    // 走同一条互斥链，避免与 mutate 并发写盘；失败只记日志（内存里已是去重结构）。
    if (legacy && !migrated) {
      migrated = true
      lock = lock.then(() => writeState(cached)).catch((err) => {
        console.error('[workspace-prompts] 快照去重迁移写盘失败：', err)
      })
    }
    return cached
  }

  // 原子写盘：先写同目录临时文件再 rename，避免中途中断/断电把数据文件截断
  // 临时名带 pid + 随机段：同进程两个 Store 指向同一文件时也不会共用同一个 tmp
  async function writeState(state) {
    const tmp = filePath + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp'
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
    try {
      await renameWithRetry(tmp, filePath)
    } catch (err) {
      // 改名最终失败时清掉临时文件，别在工作区根留残渣
      await rm(tmp, { force: true }).catch(() => {})
      throw err
    }
  }

  // Windows 上目标文件被本进程并发读持有句柄时 rename 会偶发 EPERM/EACCES/EBUSY，
  // 退避重试几次即可；否则错误会冒泡进 system-prompt/assemble 让整个回合失败。
  async function renameWithRetry(from, to) {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(from, to)
        return
      } catch (err) {
        const transient = err != null && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')
        if (!transient || attempt >= CONFIG.renameRetries) throw err
        await new Promise((resolve) => setTimeout(resolve, CONFIG.renameRetryDelayMs * (attempt + 1)))
      }
    }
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
    // 快照按内容哈希去重：正文存 contents 一份，snapshots 只记 sessionId → 哈希。
    ensureSnapshot(sessionId) {
      const fast = readState().then((state) => resolveContent(state, sessionId))
      return fast.then((existing) => {
        if (existing !== undefined) return promptText(existing)
        return mutate(async (state) => {
          const again = resolveContent(state, sessionId)
          if (again !== undefined) return promptText(again)
          const active = findItem(state, state.activeId)
          if (active === undefined) return ''
          const hash = contentHash(active.content)
          state.snapshots[sessionId] = hash
          state.contents[hash] = active.content
          return promptText(active.content)
        })
      })
    },
  }
}

// 测试/诊断用内部句柄：DSH 只消费 name/inject/apply，此导出不影响插件行为
export const __internals = { createStore, normalizeState, contentHash, promptText, isLegacyState, emptyState, STATE_VERSION, looksLikeHash, resolveContent }

// 把数据层抛出的语义错误统一转为 RpcResult 的 error 分支
function rpcError(err) {
  const code = err instanceof Error && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, err.message)
    ? err.message
    : 'INTERNAL'
  if (code === 'INTERNAL') console.error('[workspace-prompts] RPC 内部错误：', err)
  return { ok: false, error: { code, message: ERROR_MESSAGES[code] || '内部错误' } }
}

// ============================================================================
// 工作区专属技能（v0.2.0）——模块级纯函数
// 形态：<工作区根>/.dsh/skills/<name>/SKILL.md（目录式，可带资源文件），
//       或 <工作区根>/.dsh/skills/<name>.md（扁平式）。
// 与 DSH 引擎「项目技能」目录约定同名：git 工作区里引擎会原生扫描同一目录
// （rank 100/200），非 git 工作区则由本插件注册的 workspace provider 兜底。
// 注意：provider.list/get 必须返回 Promise；候选须携带 invocation 与 provider。
// ============================================================================

// 引擎同款 kebab-case 技能名校验（引擎侧还会再校验一次）
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

function isValidSkillName(name) {
  return typeof name === 'string' && name !== '' && SKILL_NAME_RE.test(name)
}

// 插件自定义工具的工具实参兼容层：运行时可能把调用参数包在 { parameters } 下
// （实测出现过两层嵌套），也可能平铺传入；循环剥壳直到对象不单含 parameters。
function toolArgs(args) {
  let current = args
  while (current != null && typeof current === 'object' && !Array.isArray(current)) {
    const keys = Object.keys(current)
    const inner = current.parameters
    if (keys.length === 1 && inner != null && typeof inner === 'object' && !Array.isArray(inner)) {
      current = inner
      continue
    }
    break
  }
  return current
}

// frontmatter 头尾：文件首行必须是 ---，之后第一个独立 --- 行结束
function splitFrontmatter(raw) {
  const firstNl = raw.indexOf('\n')
  if (firstNl < 0) return undefined
  if (raw.slice(0, firstNl).replace(/\r$/, '') !== '---') return undefined
  let lineStart = firstNl + 1
  while (lineStart <= raw.length) {
    const nextNl = raw.indexOf('\n', lineStart)
    const lineEnd = nextNl < 0 ? raw.length : nextNl
    if (raw.slice(lineStart, lineEnd).replace(/\r$/, '') === '---') {
      return { data: raw.slice(firstNl + 1, lineStart), body: nextNl < 0 ? '' : raw.slice(nextNl + 1) }
    }
    if (nextNl < 0) return undefined
    lineStart = nextNl + 1
  }
  return undefined
}

// frontmatter 标量：支持裸值 / 单双引号（JSON 引号失败时回退去引号）
function fmScalar(value) {
  const v = String(value).trim()
  if (v.length >= 2) {
    const head = v[0]
    const tail = v[v.length - 1]
    if ((head === '"' && tail === '"') || (head === "'" && tail === "'")) {
      try {
        return JSON.parse(v)
      } catch (_) {
        return v.slice(1, -1)
      }
    }
  }
  return v
}

function fmBoolean(value) {
  const v = String(value).trim().toLowerCase()
  return v === 'true' || v === '1' || v === 'yes' || v === 'on'
}

// 解析 frontmatter 数据区为行键值（仅需 name/description/whenToUse/两个 invocation 布尔）
function parseFrontmatterData(dataText) {
  const out = {}
  for (const rawLine of dataText.split('\n')) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const idx = line.indexOf(':')
    if (idx < 1) continue
    const key = line.slice(0, idx).trim().replace(/-/g, '_')
    const value = fmScalar(line.slice(idx + 1))
    out[key] = value
  }
  return out
}

// 解析一份 SKILL.md 文本；缺 name/description 或格式不合法返回 undefined（与引擎忽略一致）
function parseSkillItem(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const fm = splitFrontmatter(raw)
  if (fm === undefined) return undefined
  const data = parseFrontmatterData(fm.data)
  const name = typeof data.name === 'string' ? data.name.trim() : ''
  const description = typeof data.description === 'string' ? data.description.trim() : ''
  if (!isValidSkillName(name) || description === '') return undefined
  const disableModel = fmBoolean(data.disable_model_invocation)
  const userInvocable = data.user_invocable !== undefined ? fmBoolean(data.user_invocable) : true
  const whenToUse = typeof data.whenToUse === 'string' ? data.whenToUse.trim() : undefined
  return {
    name,
    description,
    ...whenToUse !== undefined && whenToUse !== '' ? { whenToUse } : {},
    invocation: { modelInvocable: disableModel !== true, userInvocable },
    content: fm.body.trim(),
  }
}

// 渲染标准 SKILL.md（引号用 JSON 转义保证 YAML 合法）
function renderSkillMarkdown(item) {
  const lines = [
    '---',
    'name: ' + JSON.stringify(item.name),
    'description: ' + JSON.stringify(item.description),
  ]
  if (typeof item.whenToUse === 'string' && item.whenToUse !== '') {
    lines.push('whenToUse: ' + JSON.stringify(item.whenToUse))
  }
  if (item.invocation != null && item.invocation.modelInvocable === false) {
    lines.push('disable-model-invocation: true')
  }
  if (item.invocation != null && item.invocation.userInvocable === false) {
    lines.push('user-invocable: false')
  }
  lines.push('---')
  return lines.join('\n') + '\n' + (typeof item.content === 'string' ? item.content : '')
}

// 只替换 frontmatter 块里的 name: 行值（用于「安装后目录名对齐 frontmatter」）
function replaceFrontmatterName(text, name) {
  const fm = splitFrontmatter(text)
  if (fm === undefined) return text
  const lines = fm.data.split('\n').map((line) => {
    if (/^\s*name\s*:/.test(line)) return 'name: ' + JSON.stringify(name)
    return line
  })
  return '---\n' + lines.join('\n') + '---\n' + fm.body
}

// 读取并解析单个技能文件；缺失/损坏返回 undefined
async function readWorkspaceSkillFile(file) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (err) {
    if (err != null && err.code === 'ENOENT') return undefined
    throw err
  }
  return parseSkillItem(raw)
}

// 扫描工作区技能目录：目录式(SKILL.md)与扁平式(*.md)都识别，按名字排序
async function scanWorkspaceSkills(skillsDir) {
  let entries
  try {
    entries = await readdir(skillsDir, { withFileTypes: true, encoding: 'utf8' })
  } catch (err) {
    if (err != null && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return []
    throw err
  }
  const out = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    let file
    let dir
    if (entry.isDirectory()) {
      file = join(skillsDir, entry.name, 'SKILL.md')
      dir = join(skillsDir, entry.name)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      file = join(skillsDir, entry.name)
      dir = skillsDir
    } else {
      continue
    }
    const parsed = await readWorkspaceSkillFile(file)
    if (parsed === undefined) continue
    out.push({ ...parsed, file, dir })
  }
  return out
}

// 递归复制技能目录（安装时整包拷贝，保留 SKILL.md 之外的资源文件）
async function copyDirRecursive(src, dst) {
  const entries = await readdir(src, { withFileTypes: true, encoding: 'utf8' })
  for (const entry of entries) {
    const from = join(src, entry.name)
    const to = join(dst, entry.name)
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true })
      await copyDirRecursive(from, to)
    } else if (entry.isFile()) {
      await copyFile(from, to)
    }
  }
}

// --- Plugin 入口 ---
export function apply(ctx) {
  const workspaceRegistry = ctx.get('workspaceRegistry')
  const sessions = ctx.get('sessions')
  const connection = ctx.get('connection')
  const tools = ctx.get('tools')
  const skillsService = ctx.get('skills')
  log('apply start; workspaceRegistry=' + (workspaceRegistry != null) + ' sessions=' + (sessions != null) + ' connection=' + (connection != null) + ' connection.register=' + (connection != null && typeof connection.register === 'function') + ' tools=' + (tools != null) + ' skills=' + (skillsService != null))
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

  // ===== RPC（Client→Host，经 connection 通道，仅 loopback） =====
  // DSH 0.1.5 起 connection.rpc.handle 以「读取该服务的 context」为 owner 去解析 owner.webServer，
  // 而该 context 的 fiber 链上并没有 webServer 的注入，注册必然抛
  // 「cannot get property "webServer" without inject」，通道静默缺失、前端弹窗报「操作失败」。
  // 服务自身的 register(owner, channel, handler) 接受显式 owner：传一个带 webServer 注入的子 context，
  // 即可复用引擎自己的信封处理与 loopback 鉴权（rpc.handle 本身就是把当前 context 绑成 owner 的 register）。
  ctx.effect(() => {
    return ctx.inject(['connection', 'webServer'], (webCtx) => {
      log('rpc: registering channel ' + CONFIG.rpcChannel)
      try {
        return webCtx.connection.register(webCtx, CONFIG.rpcChannel, async (endpoint, payload) => {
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
        })
      } catch (regErr) {
        log('rpc: REGISTER FAILED ' + (regErr instanceof Error ? regErr.message : String(regErr)))
        throw regErr
      }
    })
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

  // 定位当前执行 agent 的工作区（工具与 provider 共用）；失败抛中文错误
  async function workspaceForCurrentAgent(exec) {
    const agent = exec != null ? exec.agent : undefined
    const session = agent != null ? agent.session : undefined
    if (session == null) throw new Error('当前会话不可用')
    const ws = await workspaceFor(session.id)
    if (ws == null) throw new Error('当前会话不属于任何工作区')
    return ws
  }

  // 由 cwd 解析工作区（provider.list 每次按 options.cwd 调用，不依赖会话）
  async function workspaceByCwd(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return undefined
    try {
      return await workspaceRegistry.resolveByPath(cwd)
    } catch (err) {
      log('workspaceByCwd failed cwd=' + cwd + ' err=' + (err instanceof Error ? err.message : String(err)))
      return undefined
    }
  }

  // 工作区技能根目录（沿用引擎项目技能目录约定：<工作区根>/.dsh/skills）
  function skillsDirFor(wsPath) {
    return join(wsPath, ...CONFIG.skillRoot)
  }

  if (tools != null && typeof tools.register === 'function') {
    ctx.effect(() => tools.register(defineTool({
      name: 'workspace_prompt_get',
      description: '查看当前工作区的自定义提示词：列出所有条目，并标明当前生效（activeId）的那一条。返回的 activeId 为 null 表示当前没有生效提示词。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { activeId: { oneOf: [{ type: 'string' }, { type: 'null' }] }, items: { type: 'array', items: ITEM_SCHEMA } } },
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
        args = toolArgs(args)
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

  // ===== 工作区专属技能：skills provider（让引擎目录发现本工作区 .dsh/skills） =====
  // git 工作区里引擎会原生扫描同一目录（项目级 rank 100/200），本 provider 负责
  // 非 git 工作区 / 路径错位场景的兜底：按 options.cwd → workspaceRegistry 解析，
  // 保证「本工作区会话可见、别的工作区不可见」的边界与提示词一致。
  let providerControl = undefined

  function invalidateSkillCatalog() {
    if (providerControl !== undefined) {
      try {
        providerControl.invalidate()
      } catch (_) {
        /* 失效失败不阻断业务 */
      }
    }
  }

  if (skillsService != null && typeof skillsService.registerProvider === 'function') {
    ctx.effect(() => skillsService.registerProvider((control) => {
      providerControl = control
      return {
        name: CONFIG.skillProvider,
        async list(options) {
          const cwd = options != null ? options.cwd : undefined
          const ws = await workspaceByCwd(cwd)
          if (ws == null) return []
          const records = await scanWorkspaceSkills(skillsDirFor(ws.path))
          return records.map((r) => ({
            name: r.name,
            description: r.description,
            ...r.whenToUse !== undefined ? { whenToUse: r.whenToUse } : {},
            invocation: r.invocation,
            source: CONFIG.skillSource,
            rank: CONFIG.skillRank,
            provider: CONFIG.skillProvider,
            path: r.file,
            resourceBase: { kind: 'directory', path: r.dir },
            locator: { file: r.file, dir: r.dir },
          }))
        },
        async get(candidate, _options) {
          const loc = candidate != null && candidate.locator != null ? candidate.locator : undefined
          if (loc == null || typeof loc.file !== 'string') return undefined
          const parsed = await readWorkspaceSkillFile(loc.file)
          if (parsed === undefined) return undefined
          return {
            name: parsed.name,
            description: parsed.description,
            ...parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {},
            invocation: parsed.invocation,
            source: CONFIG.skillSource,
            provider: CONFIG.skillProvider,
            resourceBase: { kind: 'directory', path: loc.dir },
            path: loc.file,
            content: parsed.content,
          }
        },
      }
    }), 'workspace-prompts: skills provider')
  }

  // ===== 工作区专属技能：模型工具（list / install / remove） =====
  const SKILL_SUMMARY_SCHEMA = {
    type: 'object', additionalProperties: false, properties: {
      name: { type: 'string', required: true },
      description: { type: 'string', required: true },
      whenToUse: { type: 'string' },
      path: { type: 'string', required: true },
    },
  }

  function flattenLine(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  }

  // 工具错误统一抛中文消息（tools 层直接透传给 agent）
  async function installedSkillTarget(ws, name) {
    const records = await scanWorkspaceSkills(skillsDirFor(ws.path))
    const hit = records.find((r) => r.name === name)
    if (hit === undefined) throw new Error('技能「' + name + '」不在当前工作区，请先用 workspace_skill_list 查看已安装技能')
    return hit
  }

  function samePath(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false
    return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()
  }

  if (tools != null && typeof tools.register === 'function' && skillsService != null) {
    // 查看当前工作区已安装的专属技能
    ctx.effect(() => tools.register(defineTool({
      name: 'workspace_skill_list',
      description: '查看当前工作区已安装的专属技能：列出每个技能的名字与描述。返回的 skills 为空表示本工作区还没有专属技能。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { workspaceId: { type: 'string' }, workspaceTitle: { type: 'string' }, skillsDir: { type: 'string' }, skills: { type: 'array', items: SKILL_SUMMARY_SCHEMA } } },
        render: renderToolValue,
      },
      async execute(_args, exec) {
        const ws = await workspaceForCurrentAgent(exec)
        const records = await scanWorkspaceSkills(skillsDirFor(ws.path))
        return {
          workspaceId: ws.id,
          workspaceTitle: ws.title,
          skillsDir: skillsDirFor(ws.path),
          skills: records.map((r) => ({ name: r.name, description: r.description, ...r.whenToUse !== undefined ? { whenToUse: r.whenToUse } : {}, path: r.file })),
        }
      },
    })), 'workspace-prompts: tool skill list')

    // 安装技能到当前工作区（三种源任选其一：sourceName 从当前可见技能目录复制 /
    // sourceDir 从本地目录整包复制 / name+description+content 内联新建）
    ctx.effect(() => tools.register(defineTool({
      name: 'workspace_skill_install',
      description: '把技能安装为当前工作区的专属技能（存到 <工作区根>/.dsh/skills，仅本工作区会话可见、别的工作区不可见）。三种方式任选其一：1) sourceName：从当前会话技能目录里的已有技能按名字安装（复制整包，含资源文件）；2) sourceDir：从本地目录整包复制；3) 内联新建：给 name/description/content 直接创建。已存在同名技能会报错，可传 replace:true 覆盖。装完后本会话的可用技能目录会自动刷新。',
      parameters: {
        sourceName: { type: 'string', description: '要安装的已有技能名（当前技能目录里可见的名字，如 lark-im）' },
        sourceDir: { type: 'string', description: '要整包复制的本地技能目录绝对路径（需含有效 SKILL.md）' },
        name: { type: 'string', description: '内联新建时的技能名（小写 kebab-case，如 my-workspace-skill）' },
        description: { type: 'string', description: '内联新建时的一句话描述（会出现在技能目录里）' },
        whenToUse: { type: 'string', description: '可选：什么时候该用（一句话）' },
        content: { type: 'string', description: '内联新建时的技能正文（Markdown 指令全文）' },
        replace: { type: 'boolean', description: '已存在同名技能时是否覆盖；默认 false' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', required: true }, description: { type: 'string', required: true }, whenToUse: { type: 'string' }, path: { type: 'string', required: true }, replaced: { type: 'boolean', required: true }, sourceMode: { type: 'string', required: true } } },
        render: renderToolValue,
      },
      async execute(args, exec) {
        args = toolArgs(args)
        const ws = await workspaceForCurrentAgent(exec)
        const skillsDir = skillsDirFor(ws.path)
        const replace = args.replace === true
        // 按优先级判定安装源（对框架注入的额外键免疫）：sourceName > sourceDir > 内联
        const hasNameSource = typeof args.sourceName === 'string' && args.sourceName.trim() !== ''
        const hasDirSource = typeof args.sourceDir === 'string' && args.sourceDir.trim() !== ''
        const inlineName = typeof args.name === 'string' ? args.name.trim() : ''
        const inlineComplete = inlineName !== ''
          && typeof args.description === 'string' && args.description.trim() !== ''
          && typeof args.content === 'string' && args.content.trim() !== ''
        log('tool skill install args=' + JSON.stringify(args).slice(0, 400) + ' keys=[' + Object.keys(args).join(',') + '] sourceName=' + hasNameSource + ' sourceDir=' + hasDirSource + ' inline=' + (inlineName !== '') + ' complete=' + inlineComplete)
        if (hasNameSource && hasDirSource) {
          throw new Error('sourceName 与 sourceDir 不能同时给')
        }
        if (!hasNameSource && !hasDirSource && !inlineComplete) {
          if (inlineName !== '') throw new Error('内联新建需要 name + description + content 三个字段')
          throw new Error('请给一种安装源：sourceName=要安装的已有技能名 / sourceDir=本地技能目录 / 内联新建(name+description+content)')
        }
        let name
        let description
        let whenToUse
        let installedPath
        let sourceMode

        // 先确保工作区技能目录存在
        await mkdir(skillsDir, { recursive: true })

        // 冲突检查：目标名字已存在 → 报错或先删旧
        async function ensureFree(targetName) {
          const records = await scanWorkspaceSkills(skillsDir)
          const existing = records.find((r) => r.name === targetName)
          if (existing === undefined) return
          if (!replace) throw new Error('技能「' + targetName + '」已存在于当前工作区；如需覆盖请传 replace:true')
          if (existing.dir === skillsDir) {
            await rm(existing.file, { force: true })
          } else {
            await rm(existing.dir, { recursive: true, force: true })
          }
        }

        if (hasNameSource) {
          name = args.sourceName
          if (!isValidSkillName(name)) throw new Error('技能名不合法（需小写 kebab-case，如 my-skill）')
          const lookup = {
            cwd: exec != null && exec.agent != null && exec.agent.session != null ? exec.agent.session.header.cwd : undefined,
            scope: exec != null ? exec.agent : undefined,
            signal: exec != null ? exec.signal : undefined,
          }
          let srcDef
          try {
            srcDef = await skillsService.get(name, lookup)
          } catch (err) {
            throw new Error('读取源技能「' + name + '」失败：' + (err instanceof Error ? err.message : String(err)))
          }
          if (srcDef == null) throw new Error('找不到可安装的源技能「' + name + '」，请确认它在当前会话的技能目录里可见')
          await ensureFree(name)
          const targetDir = join(skillsDir, name)
          let copied = false
          const base = srcDef.resourceBase
          if (base != null && base.kind === 'directory' && typeof base.path === 'string') {
            if (samePath(base.path, targetDir)) {
              throw new Error('源技能「' + name + '」已就位于本工作区技能目录')
            }
            try {
              await mkdir(targetDir, { recursive: true })
              await copyDirRecursive(base.path, targetDir)
              copied = true
            } catch (err) {
              log('install by name copy failed: ' + (err instanceof Error ? err.message : String(err)))
              await rm(targetDir, { recursive: true, force: true })
              copied = false
            }
          }
          if (!copied) {
            // 无落盘目录（runtime/remote 提供者等）→ 用定义内容物化一份 SKILL.md
            await rm(targetDir, { recursive: true, force: true })
            await mkdir(targetDir, { recursive: true })
            const md = renderSkillMarkdown({
              name,
              description: srcDef.description,
              whenToUse: srcDef.whenToUse,
              invocation: srcDef.invocation,
              content: srcDef.content,
            })
            await writeFile(join(targetDir, 'SKILL.md'), md, 'utf8')
          }
          // 对齐：拷贝/物化后 frontmatter 的 name 必须与目标名一致
          const mdFile = join(targetDir, 'SKILL.md')
          const raw = await readFile(mdFile, 'utf8')
          const current = parseSkillItem(raw)
          if (current === undefined || current.name !== name) {
            await writeFile(mdFile, replaceFrontmatterName(raw, name), 'utf8')
          }
          const parsed = await readWorkspaceSkillFile(mdFile)
          if (parsed === undefined) throw new Error('安装源「' + name + '」缺少有效 SKILL.md（需 name 与 description 的 frontmatter）')
          name = parsed.name
          description = parsed.description
          whenToUse = parsed.whenToUse
          installedPath = targetDir
          sourceMode = 'sourceName'
        } else if (hasDirSource) {
          let srcStat
          try {
            srcStat = await stat(args.sourceDir)
          } catch (_) {
            throw new Error('源目录不存在：' + args.sourceDir)
          }
          if (!srcStat.isDirectory()) throw new Error('sourceDir 必须是目录：' + args.sourceDir)
          const srcName = args.sourceDir.replace(/\\/g, '/').split('/').filter(Boolean).pop()
          if (!isValidSkillName(srcName)) throw new Error('源目录名不合法（需小写 kebab-case）：' + srcName)
          const srcParsed = await readWorkspaceSkillFile(join(args.sourceDir, 'SKILL.md'))
          if (srcParsed === undefined) throw new Error('源目录缺少有效 SKILL.md（需 name 与 description 的 frontmatter）：' + args.sourceDir)
          // 以 SKILL.md frontmatter 的 name 为准落位
          name = srcParsed.name
          await ensureFree(name)
          const targetDir = join(skillsDir, name)
          if (samePath(args.sourceDir, targetDir)) {
            throw new Error('该技能已位于当前工作区技能目录')
          }
          await mkdir(targetDir, { recursive: true })
          try {
            await copyDirRecursive(args.sourceDir, targetDir)
          } catch (err) {
            await rm(targetDir, { recursive: true, force: true })
            throw err
          }
          description = srcParsed.description
          whenToUse = srcParsed.whenToUse
          installedPath = targetDir
          sourceMode = 'sourceDir'
        } else {
          // 内联新建
          name = args.name.trim()
          description = flattenLine(args.description)
          whenToUse = flattenLine(args.whenToUse)
          const content = typeof args.content === 'string' ? args.content.trim() : ''
          if (!isValidSkillName(name)) throw new Error('技能名不合法（需小写 kebab-case，如 my-workspace-skill）')
          if (description === '') throw new Error('description 不能为空')
          if (content === '') throw new Error('content 不能为空')
          await ensureFree(name)
          const targetDir = join(skillsDir, name)
          await mkdir(targetDir, { recursive: true })
          const md = renderSkillMarkdown({
            name,
            description,
            whenToUse: whenToUse !== '' ? whenToUse : undefined,
            content,
          })
          await writeFile(join(targetDir, 'SKILL.md'), md, 'utf8')
          installedPath = targetDir
          sourceMode = 'inline'
        }

        invalidateSkillCatalog()
        log('tool skill install: mode=' + sourceMode + ' name=' + name + ' ws=' + ws.path)
        return {
          name,
          description,
          ...whenToUse !== undefined && whenToUse !== '' ? { whenToUse } : {},
          path: installedPath,
          replaced: replace,
          sourceMode,
        }
      },
    })), 'workspace-prompts: tool skill install')

    // 卸载当前工作区的一个专属技能
    ctx.effect(() => tools.register(defineTool({
      name: 'workspace_skill_remove',
      description: '从当前工作区卸载一个专属技能（删除其 .dsh/skills 下的目录）。技能将从本工作区会话的技能目录里消失；不会影响用户级/内置技能。',
      parameters: {
        name: { type: 'string', required: true, description: '要卸载的技能名（workspace_skill_list 返回的名字）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', required: true }, removed: { type: 'boolean', required: true, const: true } } },
        render: renderToolValue,
      },
      async execute(args, exec) {
        args = toolArgs(args)
        const ws = await workspaceForCurrentAgent(exec)
        const name = typeof args.name === 'string' ? args.name.trim() : ''
        if (!isValidSkillName(name)) throw new Error('技能名不合法')
        const hit = await installedSkillTarget(ws, name)
        if (hit.dir === skillsDirFor(ws.path)) {
          await rm(hit.file, { force: true })
        } else {
          await rm(hit.dir, { recursive: true, force: true })
        }
        invalidateSkillCatalog()
        log('tool skill remove: name=' + name + ' ws=' + ws.path)
        return { name, removed: true }
      },
    })), 'workspace-prompts: tool skill remove')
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
    // 注入失败不得让整个回合失败（本监听器在 system-prompt/assemble 瀑布里，
    // 抛错会冒泡到 AgentLoop.preStep 的回合级 try）：记日志并跳过本节注入。
    try {
      const text = await store.ensureSnapshot(session.id)
      if (text !== '') {
        result.sections.push({ name: CONFIG.sectionName, text })
      }
    } catch (err) {
      await log('inject failed session=' + session.id + ' err=' + (err != null ? err.message : String(err)))
    }
    return result
  })
}
