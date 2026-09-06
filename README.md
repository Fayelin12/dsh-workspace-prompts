# dsh-workspace-prompts

> Per-workspace custom system prompts for **DeepSeek Harness (DSH)**.
> 给 **DeepSeek Harness (DSH)** 的「工作区自定义提示词」插件。

[![npm](https://img.shields.io/npm/v/dsh-workspace-prompts)](https://www.npmjs.com/package/dsh-workspace-prompts)
[![license](https://img.shields.io/npm/l/dsh-workspace-prompts)](./LICENSE)
[![dsh-plugin](https://img.shields.io/badge/dsh-plugin-deepseek--harness-4D6BFE)](https://github.com/topics/dsh-plugin)

---

## What is it? / 这是什么

dsh-workspace-prompts lets you attach **one custom system prompt to each workspace**. When you create a new session in that workspace, the prompt is captured into the session's system prompt — alongside the fixed system prompt. Edit it any time from a dialog in the session header.

dsh-workspace-prompts 让你给**每个工作区配一条自定义提示词**。在该工作区新建会话时，提示词会固化进该会话的系统提示词（叠加在固定系统提示词之上）；随时可从会话头部的弹窗增删改查。v0.2.0 起还可把**技能**安装为工作区专属（见下节）。

- **Per-workspace / 按工作区**：每个工作区一条生效提示词，互不影响。
- **Captured at creation / 创建即固化**：提示词在「新建会话」那一刻固化，之后修改配置不影响已存在会话。
- **Inline management / 会话内管理**：会话头部「工作区提示词」入口 + 弹窗完成增删改查、设为生效。

## Features / 特性

- 🏷️ 会话头部入口按钮（复用 DSH 原生 header action 样式，明暗主题自适应）
- 🪟 弹窗管理：列表 / 新建 / 编辑 / 删除 / 设为生效，含空态与错误态
- 📌 单条生效：`activeId` 单选语义，Host 强制一致性
- 💾 数据落盘：工作区根目录 `.workspace-prompts.json`（跟随工作区走，可进 git）
- ♻️ 跨重启保留：固化快照随配置文件落盘，会话 resume 后仍用创建时的版本
- 🤖 Agent 工具：`workspace_prompt_get` / `workspace_prompt_set`，Agent 可自主查看/更新当前工作区提示词
- 🧩 工作区专属技能（v0.2.0）：`workspace_skill_list` / `workspace_skill_install` / `workspace_skill_remove`，技能安装到 `<工作区根>/.dsh/skills`，仅本工作区会话可见

## Install / 安装

```bash
dsh plugin --profile web add dsh-workspace-prompts
```

然后重启 `dsh web`。

> 也可手动：在 profile 的 `package.json` 加入依赖，并在 `dsh.profile.bundles` 里加入 `"dsh-workspace-prompts"`。

## Workspace skills / 工作区专属技能（v0.2.0）

让某些技能**只出现在某个工作区**：会话里让 Agent 调 `workspace_skill_install`，把技能（内联新建 / 从当前技能目录按名复制 / 从本地目录整包复制）装进当前工作区的 `<工作区根>/.dsh/skills/<name>/SKILL.md`；之后**只有该工作区的会话**能在 `<available_skills>` 目录里看到并调用它，别的工作区不会。技能目录每步对话动态刷新——装完即可用，无需重启。

- **隔离边界 = 工作区**：插件按会话 cwd 解析注册工作区（与提示词同一条 `workspaceRegistry` 路径），非 git 文件夹（如聚合目录）也精确隔离。
- **与 DSH 引擎「项目技能」目录同名**：`<gitRoot>/.dsh/skills` 本就是引擎的「项目技能」根（rank 100/200，可遮蔽用户级/内置同名技能）。git 工作区由引擎原生扫描同一目录，非 git 工作区由插件注册的 `workspace` provider 兜底发现；同一文件被两边列出时会自动去重。
- **工具**：`workspace_skill_list`（已装列表）、`workspace_skill_install`（sourceName / sourceDir / 内联三种源，`replace:true` 覆盖）、`workspace_skill_remove`（卸载）。
  - ⚠️ 调用约定：参数**平铺**传（`name`/`description` 等直接作为工具参数），不要包在 `parameters` 对象里，否则必填校验会报「missing required property」。
- **资源文件**：按目录整包复制，SKILL.md 之外的 references/scripts 等一并带走。
- **已知边界**：同一 git 仓库里的多个 DSH 工作区共享该仓库 `.dsh/skills`（引擎原生语义）；与用户级技能重名时，git 工作区内工作区版优先（rank 更高）。

## Usage / 使用

1. 在任一工作区的会话里，点会话头部右侧的「工作区提示词」。
2. 弹窗里新建一条提示词，点「设为生效」。
3. 在该工作区**新建会话**，系统提示词末尾会自动带上「## 工作区提示词 + 正文」。
4. 或直接让 Agent 调用 `workspace_prompt_get` / `workspace_prompt_set` 工具管理（无需打开弹窗）。
5. （v0.2.0）工作区专属技能：在会话里让 Agent 调用 `workspace_skill_list` / `workspace_skill_install` / `workspace_skill_remove` 安装/卸载本工作区的专属技能；装完该会话的技能目录会自动刷新。

## Capture semantics / 固化语义（重要）

- 提示词在**新建会话**时固化进该会话；之后编辑/删除/切换生效，只影响**之后新建**的会话。
- 已存在会话（含跨重启 resume）始终使用创建时固化的版本。

## FAQ / 常见问题

**Q: 它和 dsh-polling / dsh-office 有什么区别？**
A: dsh-polling 管定时任务，dsh-office 管可视化总览；本插件管工作区级自定义系统提示词，三者可共存。

**Q: 数据存在哪？会不会丢？**
A: 每个工作区根目录一个 `.workspace-prompts.json`（隐藏文件），跟随工作区迁移/备份，重启不丢。

**Q: 为什么编辑后旧会话没变？**
A: 这是有意的固化语义——旧会话继续用创建时的版本，避免历史会话行为漂移。

**Q: 工作区专属技能存哪？和其他技能什么关系？**
A: 存在 `<工作区根>/.dsh/skills`（即 DSH 引擎的「项目技能」目录）。技能与提示词的语义不同：它是**动态目录**，装/卸后已有会话的技能目录也会自动更新（提示词是新建会话时固化）。与用户级（`~/.dsh/skills`）/内置技能重名时，git 工作区内的工作区版本优先。

## Ecosystem / 生态

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — the harness this plugin runs on
- [dsh-plugin topic](https://github.com/topics/dsh-plugin) — more DSH plugins

## License

MIT
