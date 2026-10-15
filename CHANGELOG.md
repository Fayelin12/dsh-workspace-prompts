# Changelog / 开发日志

本插件按 semver 发版；每次发版在此记录动机与改动。

## 0.2.3 — 2026-10-15（未发布）

**动机**：`.workspace-prompts.json` 无界膨胀。实测某工作区 43 天涨到 **22.9 MB**（2006 个会话），但提示词只改过 88 个版本 —— 因为 `snapshots` 按 sessionId 存了**正文全文**，每个新会话复制一份。代价：常驻内存 264 MB（其中 156 MB 是本文件）、**每新建一个会话都要把整个文件重写一遍**（实测阻塞约 210 ms），且无任何清理机制（`maxItems` 只管提示词条数，不管快照）。

**改动（Host `lib/index.js`）**

- 状态格式升到 `version: 2`（`STATE_VERSION`）：`snapshots` 改存内容哈希（sha256 前 16 位 hex，`CONFIG.contentHashLen`），正文统一放 `contents[hash]`，同一份正文在任意多会话间只存一份。
- `normalizeState` **逐值判定、不依赖 `version`**：① 值命中 `contents` ⇒ 哈希引用；② 文件带 `contents`，或值本身是 16 位 hex ⇒ 视为引用，正文缺失就丢弃该条（下次注入按当前生效条目重新固化）；③ 其余才当作 v1 正文全文就地迁移。
  - ⚠ 初版按 `Number(version) >= 2` 判定，被独立对抗评审打穿：旧版本代码只搬 `snapshots`、丢掉 `contents`，会把 v2 文件回写成 `version: 1`，新版再读到就会**把哈希当正文注入**（实测 2006/2006 会话全部注入 16 位哈希，且覆盖掉文件里 88 份真正文）；`version` 取 `"2.0.0"` 这类非数值时同样命中。现改为按内容形态判定，`version` 退化为纯信息字段。
- 首次读到 v1 正文时按去重后的新格式**写盘一次**（每 Store 一次，走同一条互斥链，失败只记日志；后续任何写盘也必然是去重后的形态）。
- `writeState` 由直接覆写改为**原子写**：同目录 `.<pid>.<rand>.tmp` → rename，rename 失败时清掉临时文件。22 MB 级重写中途中断不再可能截断数据文件；同进程两个 Store 指向同一文件也不再共用同一个 tmp 名。
- `resolveContent` 用 `hasOwnProperty` 取正文，快照值不会被原型链上的同名键（如 `constructor`）误命中。
- `readState` 增加 **in-flight 去重**（`loading`）：并发首次读取共用同一个 promise。原先每个并发读各自 `await` 后**无条件覆写 `cached`**，于是「提交早于写盘、resolve 晚于写盘」的读会把 `cached` 回滚成陈旧内容，再被排队的迁移写盘固化 ⇒ **已成功返回的写盘被静默撤销**（实测 6 轮丢 4）。
- 原子写的 rename 改为 **`renameWithRetry`**：Windows 上目标文件被本进程并发读持有句柄时会偶发 `EPERM/EACCES/EBUSY`，退避重试（`CONFIG.renameRetries`）后再放弃（实测 18 轮有 12 轮被拒 → 0）。
- `system-prompt/assemble` 监听器内给注入加 **try/catch**：本监听器在组装瀑布里，抛错会冒泡到 `AgentLoop.preStep` 的回合级 try 使**整个回合失败**；现在失败只记日志并跳过本节注入。

**验证**

- 回归探针（真实 22.99 MB 文件副本，**43 项断言全绿**）：**2006 个会话注入文本逐字一致**；落盘 22 999 127 → 1 090 583 bytes（**降 95.3%**）；`contents` 恰为 88 份；无悬空哈希；重复读取不改文件（mtime 未变）；新会话复用已有正文不新增条目。
- 边界：悬空哈希不被当正文注入 · 无生效条目返回空串 · 无快照的 v1 不触发迁移 · `activeId` 为空仍可注入 · 损坏 JSON 不崩溃 · `list()` 返回字段未变（Client 半只消费 `items`/`activeId`）· 8 种 `version` 取值（含缺失/`null`/`true`/`-1`/`"2.0.0"`）均注入正确正文。
- 独立对抗评审复跑（第二轮，复评修正后的判定逻辑）：旧代码回写腐蚀链下**注入哈希 2006 → 0**；真实数据副本 **2007/2007 会话逐字一致**、`contents` 恰 88 份、23 010 544 → 1 090 647 bytes（−95.3%）、复读不二次改写；格式判定 18 组（`version` × {v2 语义, v1 正文}）哈希注入恒 0；并发写盘回滚 **6 轮丢 4 → 0**；`rename EPERM` 被拒 **18 轮 12 → 0**；同进程双 Store `tmp 残留 22 → 0`、`rename ENOENT` 1/25 → 0。
  - 残余（已知、非本 PR 引入）：两个**独立写者**（另一台 dsh / 降级安装）对同一文件是固有 last-write-wins；插件内按工作区路径只建一个 Store（`storeFor`），单进程内不可达。另 64 位哈希截断的碰撞为理论项（88 份正文下概率 ≈ 2e-16）、`contents` 不做回收、`plugin.log` 会记录提示词全文（诊断用，预存在）。
- 改后需**重启 `dsh web`** 生效；旧文件在首次访问该工作区时自动迁移。
  - ⛔ **迁移顺序**：重启前不让旧版本进程碰这些文件；迁移完成后不要再让旧版本 dsh 写同一批工作区（旧代码读 v2 会把哈希当正文注入并覆盖 `contents`）。

## 0.2.2 — 2026-09-11（未发布）

**动机**：DSH 升级到 0.1.5 后，会话头部弹窗的每个操作都报「操作失败」——工作区提示词的 RPC 通道其实从未注册上。

**根因（实机定位）**

- 0.1.5 起 `connection.rpc` 改为「以读取该服务的 context 为 owner」：`rpc.handle` 内部执行 `owner.effect(() => owner.webServer.register(route))`，而这个 owner 的 fiber 是 **connection 插件自己的 fiber**，其上没有 `webServer` 注入，解析直接抛 `cannot get property "webServer" without inject`。
- 该异常发生在 `ctx.effect` 的子 fiber 里，不冒泡：`plugin.log` 只留下 `rpc: registering channel /workspace-prompts`，看起来像注册成功。实际 `/workspace-prompts/*` 未注册，请求落到前端静态兜底返回 405，客户端 `connection.rpc.call` 抛错 → 统一文案「操作失败，请重试」。

**改动（Host `lib/index.js`）**

- 改用服务自身暴露的 `connection.register(owner, channel, handler)`：用 `ctx.inject(['connection', 'webServer'], webCtx => …)` 拿到的子 context 作**显式 owner**，它带 `webServer` 注入，`owner.webServer` 可解析。信封处理与 loopback 鉴权仍由引擎完成（`rpc.handle` 本就是「把当前 context 绑成 owner」的 `register`，未绕过任何逻辑）。
- 注册失败改为「先落日志再抛出」（`rpc: REGISTER FAILED`），同类故障不再静默。

**验证**

- 运行中的 dsh web（connection 0.1.5-rc.2）用动态 Cordis 插件复现：`connection.rpc.handle(...)` 抛上述错误；同进程改调 `connection.register(webCtx, …)` 后，`POST /<channel>/list` 由 405（未注册）变为 401（已注册、走到 loopback 鉴权）。
- 重启 `dsh web` 后需再走一遍弹窗增删改做端到端确认。

## 0.2.1 — 2026-09-06（未发布）

- 放宽工作区提示词正文上限：`maxContentLen` 4000 → **8000** 字符（Host `CONFIG` 校验与 Client 输入框 `LIMITS` 同步调整）；标题上限维持 50。
- 改后需重启 `dsh web` 生效；不影响已保存的提示词条目。

## 0.2.0 — 2026-09-06（未发布）

**动机**：让「工作区专属 skills」成为可能——某工作区的会话能看到/调用本工作区安装的技能，其它工作区不可见，机制与工作区提示词同一条 `workspaceRegistry` 隔离边界。

**改动（Host `lib/index.js`）**

- 新增注册 `skills` provider（名 `workspace`）：按 `options.cwd → workspaceRegistry` 解析工作区，把 `<工作区根>/.dsh/skills` 下的技能（目录式 SKILL.md 与扁平 .md 均支持）作为候选提供给引擎目录；`get()` 异步读文件返回完整定义。非 git 工作区 / 引擎根错位场景由此兜底。
- 新增模型工具：
  - `workspace_skill_list`：列出当前工作区已安装技能
  - `workspace_skill_install`：三种源（`sourceName` 从当前可见技能复制整包 / `sourceDir` 本地目录整包复制 / 内联新建）；装完 `control.invalidate()` 让目录下一步自动刷新
  - `workspace_skill_remove`：卸载
- 新增 SKILL.md frontmatter 容错解析/渲染（name/description/whenToUse/disable-model-invocation/user-invocable）、目录递归拷贝、frontmatter name 对齐（安装后目录名与 frontmatter 一致）。
- `inject` 增加 `skills`；`CONFIG` 增加技能目录/rank/provider 常量。

**设计要点**

- 存储目录 `.dsh/skills` 与 DSH 引擎「项目技能」目录同名：git 工作区引擎原生扫描（rank 100/200，可遮蔽用户级同名技能），非 git 工作区由插件 provider 兜底；同一文件被两边列出时引擎按名去重。
- 与提示词的「创建即固化」不同，技能目录是动态的：装/卸后已有会话的 `<available_skills>` 也会刷新。

**验证（本机 dsh web 实机 E2E 通过）**

- 动态插件原型确认：provider 候选进入 `<available_skills>` 目录并随 cwd 门控（同一技能别的 cwd 不出现）；卸载后目录还原。
- 0.2.0 部署后实机闭环：`workspace_skill_install`（内联）→ 目录提醒即时出现 `gproj-wsp-demo` → `skill` 工具经 provider.get 加载到正文 → `workspace_skill_list` 可见 → `workspace_skill_remove` 卸载且目录还原；`.dsh/skills` 目录随安装创建、清理后移除。
- 修复存量 bug：`workspace_prompt_get` 无生效提示词时返回 `activeId: null`，输出 schema 已放宽为 nullable（实机验证返回 `{"activeId":null,"items":[]}`）。
- 教训：调用这些工具时参数须**平铺**传入；`toolArgs()` 为兼容层（防御性剥壳，实际不依赖）。

**部署形态**

- profile 依赖切为 `link:G:/Projects/dsh-workspace-prompts`（symlink）：改仓库代码 → 重启 `dsh web` 即生效；正式发版后改回 registry 依赖即可还原。

## 0.1.4 — 2026-09-05

- README / llms.txt 补充 Agent 工具说明（与 0.1.3 代码内容一致）。

## 0.1.3

- 新增 `workspace_prompt_get` / `workspace_prompt_set` 两个 Agent 工具：Agent 可查看/更新当前工作区提示词（含自动设为生效）。

## 0.1.2

- 会话头部触发按钮随 DSH 0.1.1-rc.1 调整（移除图标库依赖与 tertiary token）。
