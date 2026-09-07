# Changelog / 开发日志

本插件按 semver 发版；每次发版在此记录动机与改动。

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
