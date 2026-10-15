# Changelog / 开发日志

本插件按 semver 发版；每次发版在此记录动机与改动。

## 0.2.3 — 2026-10-15（未发布）

**动机**：`.workspace-prompts.json` 无界膨胀。实测某工作区 43 天涨到 **22.9 MB**（2005 个会话），但提示词只改过 88 个版本 —— 因为 `snapshots` 按 sessionId 存了**正文全文**，每个新会话复制一份。代价：常驻内存 264 MB（其中 156 MB 是本文件）、**每新建一个会话都要把整个文件重写一遍**（实测阻塞约 210 ms），且无任何清理机制（`maxItems` 只管提示词条数，不管快照）。

**改动（Host `lib/index.js`）**

- 状态格式升到 `version: 2`（`STATE_VERSION`）：`snapshots` 改存内容哈希（sha256 前 16 位 hex，`CONFIG.contentHashLen`），正文统一放 `contents[hash]`，同一份正文在任意多会话间只存一份。
- `normalizeState` 双格式兼容：`version < 2` 时把 `snapshots` 的值（正文全文）就地转成哈希并填入 `contents`。**v2 中 `contents` 缺失的哈希一律丢弃**（下次注入按当前生效条目重新固化）——绝不把哈希字面量当提示词注入。
- 首次读到旧格式时按去重后的新格式**写盘一次**（每 Store 一次，走同一条互斥链，失败只记日志、不影响本次使用）。
- `writeState` 由直接覆写改为**原子写**（同目录 `.<pid>.tmp` → rename）：22 MB 级重写中途中断不再可能截断数据文件。

**验证**

- 回归探针（真实 22.9 MB 文件副本，24 项断言全绿）：**2005 个会话注入文本逐字一致**；落盘 22 987 710 → 1 090 519 bytes（**降 95.3%**）；`contents` 恰为 88 份；无悬空哈希；重复读取不改文件（mtime 未变）；新会话复用已有正文不新增条目。
- 边界：悬空哈希不被当正文注入 · 无生效条目返回空串 · 无快照的 v1 不触发迁移 · `activeId` 为空仍可注入 · 损坏 JSON 不崩溃 · `list()` 返回字段未变（Client 半只消费 `items`/`activeId`）。
- 改后需**重启 `dsh web`** 生效；旧文件在首次访问该工作区时自动迁移。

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
