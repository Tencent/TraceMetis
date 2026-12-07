<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero/hero-dark.svg">
    <img alt="TraceMetis — Toward Agent Comprehensibility" src="docs/hero/hero-light.svg" width="840">
  </picture>
</h1>

**TraceMetis 把智能体的原始轨迹整理成层级目标和证据卡片，供人审阅和审计。<br>Claude Code · Codex · Cursor · WorkBuddy · Antigravity · Pi**

[![Project Page](https://img.shields.io/badge/project-page-19705e?style=flat-square)](https://tencent.github.io/TraceMetis/)
[![Paper](https://img.shields.io/badge/paper-arXiv-b31b1b?style=flat-square)](https://arxiv.org/abs/2612.05953)
[![CI](https://img.shields.io/github/actions/workflow/status/tencent/tracemetis/ci.yml?style=flat-square&label=CI)](https://github.com/tencent/tracemetis/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/tracemetis?style=flat-square)](https://www.npmjs.com/package/tracemetis)
[![Node.js](https://img.shields.io/badge/node-%3E%3D24-19705e?style=flat-square)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-555555?style=flat-square)](tsconfig.base.json)

[English](README.md) · **简体中文**

**[交互演示](https://tencent.github.io/TraceMetis/demo.html?lang=zh)** · **[安装](#安装)** · **[用户研究](#用户研究)** · **[与现有工具对比](#与现有工具对比)** · **[为什么做它](#为什么做它)**

[它产出什么](#它产出什么) · [真实运行验证](#在真实长程运行上的验证) · **[快速上手](#快速上手)** · [模型与参数](#模型提供商与阶段) · [工作原理](#重建如何保持有界且不漂移) · [架构](#架构)

<code>npx tracemetis web --open</code>

### 简短演示

https://github.com/user-attachments/assets/88b35eee-148e-4719-9dfb-c5cbe7432379

您可以在我们的[在线交互演示](https://tencent.github.io/TraceMetis/demo.html?lang=zh)中体验 TraceMetis。

<details>
<summary><b>English</b></summary>

https://github.com/user-attachments/assets/37025b77-591f-498a-881a-02e77c550162

</details>
<details>
<summary><b>完整演示</b></summary>

https://github.com/user-attachments/assets/f6266b6c-a8fe-4dfb-bbf4-d6ab82a43da5

<details>
<summary><b>English</b></summary>

https://github.com/user-attachments/assets/38c31cfe-4872-48b1-9b8b-b92af1471254

</details>
</details>
<details>
<summary><b>工作原理</b></summary>

https://github.com/user-attachments/assets/bdd85e58-034b-4754-8cfa-02f6ab18b7c3

<details>
<summary><b>English</b></summary>

https://github.com/user-attachments/assets/404bad1b-e044-4824-9e5d-3790a638ad4a

</details>
</details>

<table>
  <tr>
    <td align="center" valign="top"><a href="https://github.com/user-attachments/assets/6bbe8cea-1128-4b07-9db1-0beb50c8b2b2"><img alt="全部折叠：一眼看清会话的顶层目标" src="https://github.com/user-attachments/assets/6bbe8cea-1128-4b07-9db1-0beb50c8b2b2" width="290"></a><br><sub><b>整个运行</b> · 只看顶层目标</sub></td>
    <td align="center" valign="top"><a href="https://github.com/user-attachments/assets/a067c40d-35cc-4224-bfd3-aa09887caea2"><img alt="自动层级：放得下的地方展开目标树" src="https://github.com/user-attachments/assets/a067c40d-35cc-4224-bfd3-aa09887caea2" width="290"></a><br><sub><b>目标树</b> · 优先展开有问题和有变化的块</sub></td>
    <td align="center" valign="top"><a href="https://github.com/user-attachments/assets/3f8862b9-659a-401d-afa8-ff4277e3475f"><img alt="“修复勾选框布局”的详情卡显示在树旁" src="https://github.com/user-attachments/assets/3f8862b9-659a-401d-afa8-ff4277e3475f" width="290"></a><br><sub><b>证据</b> · 点击块即可打开详情卡</sub></td>
  </tr>
</table>

<details>
<summary><b>看目标树一步步长出来</b></summary>

<img alt="第 1 到第 23 批的回放：每一帧标出这一批的变化——新块是绿色描边，更新的块是蓝色描边、徽标和高亮文字" src="https://github.com/user-attachments/assets/cfb2cc28-8c2c-4986-98c2-c62e559c7426" width="880">

<sub>一个 Cursor 会话的第 1 → 23 批。每一帧标出这一批的变化：新块是绿色描边；更新的块是蓝色描边、徽标和高亮文字。</sub>

</details>

<details>
<summary><b>更多展示</b></summary>

<table>
  <tr>
    <td align="center"><a href="https://github.com/user-attachments/assets/a067c40d-35cc-4224-bfd3-aa09887caea2"><img alt="自动层级" src="https://github.com/user-attachments/assets/a067c40d-35cc-4224-bfd3-aa09887caea2" width="430"></a><br><sub><b>自动</b> · 展开放得下的部分，优先大的、有问题的和有变化的块</sub></td>
    <td align="center"><a href="https://github.com/user-attachments/assets/6bbe8cea-1128-4b07-9db1-0beb50c8b2b2"><img alt="全部折叠" src="https://github.com/user-attachments/assets/6bbe8cea-1128-4b07-9db1-0beb50c8b2b2" width="430"></a><br><sub><b>全部折叠</b> · 只显示顶层目标</sub></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/user-attachments/assets/fea2ca2d-75c1-4d17-a845-2ff16060d1b0"><img alt="展开 1 层" src="https://github.com/user-attachments/assets/fea2ca2d-75c1-4d17-a845-2ff16060d1b0" width="430"></a><br><sub><b>展开 1 层</b> · 顶层目标下的第一层</sub></td>
    <td align="center"><a href="https://github.com/user-attachments/assets/0880f15b-2db4-47cd-8d50-e6ae9e4e008a"><img alt="展开 2 层" src="https://github.com/user-attachments/assets/0880f15b-2db4-47cd-8d50-e6ae9e4e008a" width="430"></a><br><sub><b>展开 2 层</b> · 往下两层</sub></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/user-attachments/assets/2a00b7c5-b9ab-4c7a-a50b-79cc4c2f0e24"><img alt="展开 3 层" src="https://github.com/user-attachments/assets/2a00b7c5-b9ab-4c7a-a50b-79cc4c2f0e24" width="430"></a><br><sub><b>展开 3 层</b> · 往下三层</sub></td>
    <td align="center"><a href="https://github.com/user-attachments/assets/e5bd7bfe-59c4-43af-88aa-2f22f56bcf0a"><img alt="全部展开" src="https://github.com/user-attachments/assets/e5bd7bfe-59c4-43af-88aa-2f22f56bcf0a" width="430"></a><br><sub><b>全部展开</b> · 所有目标、约束和子目标</sub></td>
  </tr>
</table>

点击任意块，即可在树旁打开它的证据卡：

<table>
  <tr>
    <td align="center"><a href="https://github.com/user-attachments/assets/3f8862b9-659a-401d-afa8-ff4277e3475f"><img alt="“修复勾选框布局”的详情卡" src="https://github.com/user-attachments/assets/3f8862b9-659a-401d-afa8-ff4277e3475f" width="430"></a><br><sub><b>修复勾选框布局</b> · 有问题标记的块：问题、改动、证据</sub></td>
    <td align="center"><a href="https://github.com/user-attachments/assets/cbc31d10-e64e-4170-811e-949deb5286cd"><img alt="“让详情卡可选”的详情卡" src="https://github.com/user-attachments/assets/cbc31d10-e64e-4170-811e-949deb5286cd" width="430"></a><br><sub><b>让详情卡可选</b> · 顶层目标一览</sub></td>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/user-attachments/assets/ff36f0f1-deb5-49cc-ac63-8446384ce7af"><img alt="“查找变窄原因”的详情卡" src="https://github.com/user-attachments/assets/ff36f0f1-deb5-49cc-ac63-8446384ce7af" width="430"></a><br><sub><b>查找变窄原因</b> · 一个 bug 是怎么查出来的</sub></td>
    <td align="center"><a href="https://github.com/user-attachments/assets/edf66f30-75ad-489b-84f7-a0e690779215"><img alt="“检查并撤销 UI”的详情卡" src="https://github.com/user-attachments/assets/edf66f30-75ad-489b-84f7-a0e690779215" width="430"></a><br><sub><b>检查并撤销 UI</b> · 用户介入纠偏的地方</sub></td>
  </tr>
</table>

<details>
<summary><b>完整详情卡</b></summary>

<table>
  <tr>
    <td align="center" valign="top"><a href="https://github.com/user-attachments/assets/5b0baf28-e4f2-4fb5-a9ee-9e284ea3555d"><img alt="完整详情卡：修复勾选框布局" src="https://github.com/user-attachments/assets/5b0baf28-e4f2-4fb5-a9ee-9e284ea3555d" width="210"></a><br><sub>修复勾选框布局</sub></td>
    <td align="center" valign="top"><a href="https://github.com/user-attachments/assets/0417dc6d-2970-46d5-bc37-2c4ff0e2a0e3"><img alt="完整详情卡：让详情卡可选" src="https://github.com/user-attachments/assets/0417dc6d-2970-46d5-bc37-2c4ff0e2a0e3" width="210"></a><br><sub>让详情卡可选</sub></td>
    <td align="center" valign="top"><a href="https://github.com/user-attachments/assets/b690002a-f986-4f88-a1c8-f2fcd5135543"><img alt="完整详情卡：查找变窄原因" src="https://github.com/user-attachments/assets/b690002a-f986-4f88-a1c8-f2fcd5135543" width="210"></a><br><sub>查找变窄原因</sub></td>
    <td align="center" valign="top"><a href="https://github.com/user-attachments/assets/b13134d7-2500-4cc0-820d-01523a111346"><img alt="完整详情卡：检查并撤销 UI" src="https://github.com/user-attachments/assets/b13134d7-2500-4cc0-820d-01523a111346" width="210"></a><br><sub>检查并撤销 UI</sub></td>
  </tr>
</table>

</details>

</details>

</div>

<br>

把 TraceMetis 指向你电脑上的任意一条智能体会话，或者在它仍在运行时，跨越数小时乃至数天持续跟踪：

- _“最终的 `Proposal.md` 读起来很顺，但过程中有哪些悄悄做出的妥协或失败的尝试？”_
- _“Codex 在哪里放弃了最初的方案？是哪个具体错误迫使它转向？”_
- _“这次运行是否遵守了 `BRIEF.md` 和 `SKILL.md` 里的每条规则，还是悄悄跳过了某个验证阶段？”_
- _“我要接手远程 SSH 机器上一条 400 步的会话：哪些做完了，哪些失败了，哪些还没收尾？”_

TraceMetis 把底层事件合并成带编号的动作，在确定性的结构不变式约束下逐批重建缺失的**手段–目的目标层级**，生成 **30 秒证据卡片**，并导出**一个自包含的 `.html` 文件**，直接从磁盘打开，不发出任何网络请求。

---

## 安装

需要 **Node.js 24+**。

### 通过 npm 安装

```bash
npm install -g tracemetis
tracemetis web --open
```

也可以不安装直接运行一次：

```bash
npx tracemetis web --open
```

`web` 会在 `127.0.0.1` 上启动本地回环工作台，并在浏览器中打开。

### 让你的 Agent 帮你安装

复制下面的提示词，交给 WorkBuddy、Claude Code、Codex 等 Agent。它会在需要时安装 Node.js 24 或把它设为默认版本，再安装 TraceMetis，并告诉你启动它的命令。请在你自己的终端里启动工作台：Agent 的 shell 可能带有沙箱，在里面启动的服务会继承这个沙箱。

<details>
<summary><b>给 Agent 的提示词</b></summary>

```text
请帮我在这台电脑上安装 TraceMetis（https://www.npmjs.com/package/tracemetis），并打开它的本地 Web 工作台。TraceMetis 需要 Node.js 24 或更高版本。

1. 运行 `node -v` 和 `which -a node`（Windows 上用 `where node`），查看当前 Node.js 版本，以及 PATH 上所有的 node。
2. 如果没有 node，或者默认版本低于 v24：
   - 如果已经装了版本管理器（nvm、fnm、volta、asdf、mise 或 n），用它安装 Node.js 24 并设为默认，例如 `nvm install 24 && nvm alias default 24`、`fnm install 24 && fnm default 24` 或 `volta install node@24`。
   - 如果没有版本管理器，按这个系统的常规方式安装 Node.js 24（macOS 用 Homebrew，Windows 用官方安装包或 winget，Linux 用发行版的包管理器或 NodeSource），或者先装 nvm 再用它安装。
   - 如果已经装了 Node.js 24 但不是默认版本，把它设为默认：修改版本管理器的默认版本，或者调整 shell 配置文件里的 PATH 顺序，让它排在旧版本前面。
   - 不要卸载其他版本的 Node.js。
3. 打开一个新的 shell（或重新加载 shell 配置文件），确认 `node -v` 输出 v24 或更高。
4. 运行 `npm install -g tracemetis`。如果报 EACCES 权限错误，不要用 sudo，改用版本管理器里的 Node.js，或者设置一个属于当前用户的 npm 全局目录。
5. 确认 `tracemetis --version` 能正常输出。
6. 不要自己启动工作台。`tracemetis web` 是一个持续运行的服务：从你的工具 shell 里启动，它会继承你的沙箱和环境变量，可能中途出错，也可能在这次会话结束时被一起关掉。请告诉我打开一个新的终端窗口，运行 `tracemetis web --open`。

如果某一步被你的沙箱拦住（比如 `npm install -g` 不能写工作区以外的目录），请让我批准，或者把命令给我自己运行，不要绕过沙箱。

完成后告诉我：现在使用的 Node.js 版本、你对我的环境做了哪些改动，以及启动工作台的完整命令。
```

</details>

### 更新

- `tracemetis upgrade` 把全局安装替换为 npm 上的最新版本（先停止 `tracemetis web`）；`tracemetis upgrade --check` 只报告有没有新版本。
- `npx tracemetis@latest` 总是运行最新版本。
- 在终端里运行命令时，每天还会有一次在后台进程中向 npm 查询最新版本号，不等待结果；如果有更新的版本，下一条命令会打印一行提示。这项检查不会发送任何关于你会话的信息；设置 `TRACEMETIS_NO_UPDATE_CHECK=1` 即可关闭。

### 从源代码安装

需要 **npm 11+**；每个工作区包都在本地构建，不需要访问私有仓库。

```bash
git clone https://github.com/tencent/tracemetis.git
cd tracemetis
npm ci
npm run web -- --open
```

在源码检出中，下文所有命令里的 `tracemetis` 都可以换成 `npm start --`（`npm start -- analyze …`），`npm run web` 会先构建工作区再启动工作台。

### 智能体与登录

开箱即用：TraceMetis 直接使用你现有的 **Claude Code**、**Codex**、**Cursor**、**Pi**、**CodeBuddy** 或 **Antigravity** 登录，运行第一次分析不需要配置文件，也不需要单独的 API key。

<details>
<summary><b>Claude Code</b> 和 <b>Codex</b>：零配置的原生认证</summary>

TraceMetis 从 `~/.claude/projects` 和 `~/.codex/sessions`（以及 `~/.codex/archived_sessions`）读取会话，并遵循 `CLAUDE_CONFIG_DIR` 和 `CODEX_HOME`；**首页**上每个智能体的卡片，或**设置**中**扫描的智能体**下的铅笔图标，可以修改这些目录。运行模型阶段时，它直接复用你原生的 Claude（`~/.claude/settings.json`）或 Codex 登录，不复制凭据，也不重定向原生配置目录。

通过 AnyAgent 调用 Codex 模型时，请确保 `codex` 在 `PATH` 中。

</details>

<details>
<summary><b>Cursor</b>：工作区恢复、子智能体与对话记录改写</summary>

Cursor 的智能体对话记录（`~/.cursor/projects/<workspace>/agent-transcripts/`）记录了用户提示、助手回合和工具调用，但没有工具输出，也没有事件的挂钟时间戳。TraceMetis 从项目目录恢复工作区，以只读方式从 Cursor 本地的 `state.vscdb` 读取对话标题，根据 harness 的时间标记为用户回合定时，并去掉 `subagents/` 侧边对话中重复的父对话历史，让每个子智能体只显示它自己的工作。

Cursor 偶尔会原地去重某些行或移动回合结束标记；TraceMetis 的快照同步会吸收这类偶发改写，不会破坏增量 `--resume`。

</details>

<details>
<summary><b>WorkBuddy</b> 和 <b>CodeBuddy</b></summary>

`~/.workbuddy/projects/<project>/<id>.jsonl`（或 `WORKBUDDY_CONFIG_DIR`）中的 WorkBuddy 对话会被自动扫描。TraceMetis 提取 `<user_query>` 中的提示，把 harness 提醒和压缩摘要保留为上下文，并把退出码非零或出错的工具调用标为失败。`<id>/subagents/` 下的子智能体日志可以按路径单独导入。

在 CodeBuddy 上执行模型（`--agent codebuddy`）时，TraceMetis 用内置的 `@tencent-ai/agent-sdk`，基于你本地的 `CODEBUDDY_CONFIG_DIR` 登录，在隔离的纯文本会话中运行。

</details>

<details>
<summary><b>Antigravity</b>：应用、CLI 和 IDE 对话，以及 <code>agy</code> 引擎</summary>

TraceMetis 从 `~/.gemini/<app>/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`（`<app>` 为 `antigravity`、`antigravity-cli` 或 `antigravity-ide`）读取 Antigravity 应用、CLI 和 IDE 的对话，并以只读方式从各应用的 `conversation_summaries.db` 读取它们的标题、工作区和父对话。它从 `<USER_REQUEST>` 中取出请求，把应用的元数据和提醒保留为上下文，把每个工具调用与返回其输出的步骤配对（包括转到后台的工具），标出失败的工具和非零退出码，并把回退留下的步骤保留为单独的一个回合。子智能体和分叉都是独立的对话：子智能体的任务是它的第一条请求，它发回的消息在父对话中显示为汇报。

在 Antigravity 上执行模型（`--agent antigravity`）时，请确保 Antigravity CLI（`agy`）在 `PATH` 中（安装程序会把它放在 `~/.local/bin`），并运行一次 `agy` 完成登录。每个回合都以无界面方式运行 `agy`，使用一个带有 TraceMetis 指令、不带任何工具的工作区智能体，并按 ID 延续其对话。Antigravity 的模型名自带推理强度（`gemini-3.8-flash-medium`）；只有模型名不带推理强度时（`gemini-3.8-flash`）才设置 `--effort`。Antigravity 通过自己的登录提供模型，因此不适用 provider 配置。

</details>

<details>
<summary><b>Pi</b>：会话日志</summary>

TraceMetis 从 `~/.pi/agent/sessions/<cwd>/<timestamp>_<id>.jsonl` 读取 Pi 会话，遵循 `PI_CODING_AGENT_DIR` 和 `PI_CODING_AGENT_SESSION_DIR`，并用 `/name` 设置的名字作为标题。它把每个工具调用与其结果配对，把 `!` shell 命令转换为 bash 调用，把压缩摘要和分支摘要保留为上下文，并去掉图片字节。TraceMetis 自己的 Pi 会话保存在内存中，因此不会出现在日志里。

</details>

<details>
<summary><b>SSH 远程主机</b>：检查另一台机器上的运行，远端无需安装任何东西</summary>

在 Web 应用中选择**扫描 SSH 主机**，或在 CLI 中传入 `--ssh <host>`，即可列出 `~/.ssh/config` 中的任意主机（支持 `Include` 指令）。远程机器只需要 POSIX shell、标准文件工具和密钥 / agent 认证（`ControlMaster` 连接会自动共享）。

TraceMetis 把远程日志复制到 `~/.tracemetis/remote/<host>/` 并在本地转换；之后的扫描在确认前缀未变后，只传输追加的字节。远程主机上的任何东西都不会被修改。

</details>

<details>
<summary><b>自定义网关和 API key</b>（Anthropic、OpenAI、LiteLLM、OpenRouter）</summary>

更想用团队网关或特定的 provider，而不是智能体的原生登录？可以在**设置**（`tracemetis web`）中可视化地添加 provider，也可以用 CLI：

```bash
tracemetis config provider.team.protocol litellm
tracemetis config provider.team.baseURL https://gateway.example.org
tracemetis config provider.team.apiKeyEnv TEAM_MODEL_KEY
tracemetis config agent.provider team
tracemetis config agent.model claude-opus-5.5
```

如果要以 `0600`（仅所有者可读写）权限保存明文 key 而不是使用环境变量，请通过 stdin 传入，避免它留在 shell 历史中：

```bash
printf '%s' "$TEAM_KEY" | tracemetis config set --stdin provider.team.apiKey
```

所有支持的顶层字段见 [`config.example.json`](config.example.json)。

</details>

---

## 用户研究

在一项盲评两两比较研究中，14 名在日常工作中使用智能体的参与者，评判了六个 LLM 从他们自己的会话中重建出的目标树（142 个会话，每个 100–968 个动作，共 474 票）。**78.7% 的目标树让参与者比直接读对话记录更容易看懂一次运行。** 模型很关键：GPT-6.1 Sol、Gemini 4 Carbon 和 Claude Opus 5.5 构成第一梯队，在与另外三个模型的比较中约有 73% 被偏好。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/figures/user-study-models-dark.svg">
    <img alt="六个 LLM 的有帮助率和 Elo 评分及 95% 置信区间。GPT-6.1 Sol、Gemini 4 Carbon 和 Claude Opus 5.5 构成第一梯队，Elo 1070–1122，有帮助率 84–92%；Claude Sonnet 5.5、DeepSeek V4.1 Flash 和 GLM-5.3 构成第二梯队，Elo 904–926，有帮助率 66–71%" src="docs/figures/user-study-models-light.svg" width="880">
  </picture>
</p>

目标更多、层级更深的树帮助最大；某个目标下直接平铺一长串动作的树帮助最小。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/figures/user-study-structure-dark.svg">
    <img alt="各树结构特征两端分组的有帮助率：每 100 个动作少于 8 个目标为 57.2%，24–40 个为 95.6%；少于 3 层为 53%，7 层及以上为 91%；某个目标直接包含超过一半动作时为 37.5%，没有目标直接包含超过十分之一动作时为 90.3%。按会话长度：74.2%、81.1% 和 86.8%" src="docs/figures/user-study-structure-light.svg" width="880">
  </picture>
</p>

研究设计、统计方法、可靠性检验，以及什么样的目标树更有帮助的更多分析，请阅读[论文](https://arxiv.org/abs/2612.05953)。

---

## 与现有工具对比

|                          | 调用与 span 时间线<br><sub>Langfuse · LangSmith · claude-devtools</sub> | 一次性文字总结<br><sub>`/recap` · 会话总结工具</sub> | 智能体自报的树<br><sub>Atlas · MUSE · Graph of Trace</sub> | TraceMetis                                                   |
| ------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| **无需修改日志**         | 是（本地），或需要 SDK span                                             | 是                                                   | 否：需要修改智能体提示词或 MCP 工具                        | **是**：读取现有的本地或 SSH `.jsonl` 文件                   |
| **基本单位**             | 单次 LLM 调用、span 和 token                                            | 一段流畅的文字                                       | 一个回合或智能体声明的阶段                                 | **目标、尝试、轮次和约束**                                   |
| **交错的子任务**         | 按时间戳顺序被拆散                                                      | 被压平或省略                                         | 取决于智能体的自觉                                         | **跨越时间间隔，按手段–目的合并**                            |
| **失败的转向与保留条件** | 埋在扁平的错误日志里                                                    | 常为行文流畅而被删掉                                 | 未经核实的自我汇报                                         | **一等的 `attempt` 节点、意外与保留条件**                    |
| **证据与核查**           | 原始负载（约占轨迹 token 的 87%）                                       | 切断了与原始动作的联系                               | 信任被观察的智能体                                         | **15 种操作的编辑代数 + 代码把关 + 一键跳转 `#action` 链接** |
| **交付形式**             | 托管仪表盘或在线开发服务器                                              | Markdown 简介                                        | 定制的研究界面                                             | **本地工作台 + 1 个离线 `.html`（`default-src 'none'`）**    |

它的缺点也很实在。重建意图需要调用 LLM，使用前沿模型时每批大约 **1.5 分钟**：一条 750 个动作、跨 3 天的轨迹（27 批，9 次子树重组），在所有阶段都使用前沿模型时，需要约 39 分钟挂钟时间和约 11 美元 API 费用。因此 TraceMetis 适合**异步的里程碑抽检和事后审计**，不适合交互式结对编程中的亚秒级实时流。总结的保真度也受限于 harness 记录了什么（被省略的 GUI 截图或被脱敏的工具输出无法恢复），高风险决策始终应该通过链接的原始 `#action` 编号核查结论。

---

## 为什么做它

**Agent 可理解性不会随着基础模型变强而自动提升。** 能力更强的智能体运行得更久，交错处理更多子任务，并在受阻时通过*悄然的过程妥协*来追求完成：把文献检索缩小到恰好没被沙箱拦截的某个二级索引，把“外部”评审配置成调用和作者同一系列的模型，只让单个测试用例通过而绕开更大范围的测试失败，或者在一次中间报错后悄悄放宽用户的约束。

检查原始执行轨迹很少能发现这些妥协，因为原始轨迹是作为模型的只追加上下文缓冲区设计的（约 87% 是原始工具负载），而不是给人看的审计材料。阅读在两个维度上失效：

1. **表达障碍。** 轨迹条目依赖脱离上下文就看不懂的简写（`Check config`、`Write main text`），而模型的进度说明又把具体动作塞进密集的名词化文字里：明明实际情况是*“train.py 用硬编码的默认值覆盖了 config.yaml 中的学习率”_，却写成_“对训练流水线的参数校验发现了一处脚本级学习率覆盖，需要进行配置对齐”*。
2. **结构障碍。** 线性日志只记录两个极端：数百个视觉权重相同的底层操作，以及一个最终输出，**中间没有目标层**。更糟的是，真实运行会在时间上*交错*推进工作：智能体在 `#14` 遇到 API 限制，冷却期间花 25 步做无关的环境配置，到 `#40` 才完成搜索。按时间戳排列的时间线把同一项工作切成了零散的碎片。

<p align="center">
  <img src="docs/figures/three-readings.png" width="880" alt="同一条 12 个动作的生日派对运行的三种读法：原始时间顺序轨迹、按目标重新归组，以及带约束栏、链接到证据的目标树">
</p>

<p align="center"><sub>一条 12 个动作的示例运行的三种读法。TraceMetis 从未经修改的智能体日志中还原出第三种读法。</sub></p>

TraceMetis 基于活动理论和层级任务分析重建这个缺失的中间层，并为每个节点配上自包含的 `(Name, Result)` 标签：

| 依赖上下文的轨迹简写 | TraceMetis 自包含的 `Name` · 如实的 `Result`                  |
| -------------------- | ------------------------------------------------------------- |
| `Write the text`     | **撰写初版研究提案** · _第 0 轮草稿已写完_                    |
| `Run the review`     | **第 2 轮外部评审** · _7.25 分，需要修改_                     |
| `Search`             | **在沙箱外的终端中搜索** · _结果已记录_                       |
| `Test`               | **让词法分析器快照测试跑起来** · _一个用例通过，整套测试失败_ |

> _结构跟随意图，而不是画面平衡。_ 当且仅当智能体**为了**实现目标 _A_ 而执行目标 _B_ 时，_B_ 才嵌套在 _A_ 之内。常规操作留在其所属目标内部；正常完成的目标不加标记，因此失败的尝试、部分达成的结果和方法上的保留条件能在 30 秒内一眼看出。

---

## 它产出什么

同一个浏览器包同时驱动本地 Web 应用（`tracemetis web`）、`tracemetis analyze` 运行时附带的实时查看器，以及 `tracemetis export` 写出的独立文件。

| 界面                     | 显示什么                                                                                                                                                                           | 怎么用                                                                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **手段–目的目标画布**    | 嵌套的目标容器（边框粗细随深度递减）；灰色箭头只用于兄弟目标之间的先后顺序；**兄弟子目标**、**尝试**和**循环轮次**采用统一编码；顶栏显示会话**约束**；虚线带表示偏离主线的支线工作 | 兴趣度（DOI）自动折叠（`24`–`150` 个块的预算），按动作量、分支数和异常密度展开分支。按 `0`–`3`、`e`、`a` 调整深度，`f` 聚焦子树，`/` 搜索，或拖动平移 |
| **30 秒证据卡片**        | 问题驱动的侧边卡片（_解决了什么问题 → 智能体做了什么 → 结果与保留条件 → 记录的意外 → 可追溯的 `#action` 链接_），并为仓库内的术语附上通俗的行内解释                                | 在三个相互隔离的回合中生成（_提问 → 证据卡片 → 显著性布局_），禁用工具，确保排版不会编造事实。可以为所有块、指定 ID（`--details g3`）或按需生成       |
| **实时差异与批次时间线** | 每个提交的批次（`22`–`34` 个动作）是一帧：新方框以绿色升起，更新的结论闪烁蓝色，移动的子树滑动到位，退役的节点以红色淡出                                                           | 跨里程碑跟踪进行中的会话，或以 `0.5×`–`8×` 拖动、回放已完成的运行（`←`、`→`、`Space`）。选中任意目标，会在时间线上高亮它对应的动作位置                |
| **零网络 HTML 导出**     | 完整的目标层级、30 秒卡片、动作检查器、重建的文件片段和增量编码的时间线帧，全部在一个 `.html` 文件中                                                                               | 在 `default-src 'none'` 下直接从 `file://` 打开，并记住读者的浅色 / 深色切换                                                                          |

---

## 在真实长程运行上的验证

TraceMetis 已在跨度 **127 到 750 个动作**、包含多日续跑的编程和研究轨迹上经过压力测试：

| 轨迹                                                                                                                            | 规模                                                                        | TraceMetis 还原出了什么                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **提案打磨**                                                                                                                    | `128` 个动作 · `27` 个目标 · `1` 个约束 · `100%` 锚定                       | 跨越 25 步的冷却间隔，把被沙箱拦截的搜索（`#13–16`）与在外部终端中的重试（`#40–47`）合并；捕捉到 5 轮评审循环（`6.40 → 8.00 < 9.0` 目标）；把 12 次预算检查收拢为一个 `$50/day` 的顶层约束；标出评审与作者使用同一模型的保留条件。      |
| **Ghostty 标题栏缺陷修复**<br><sub>公开的 Amp 轨迹（[Hashimoto, 2025](https://mitchellh.com/writing/non-trivial-vibing)）</sub> | `127` 个动作 · `2` 个用户根目标                                             | 区分战术上的方法切换（根目标 1 下先后 4 次布局尝试：第 3 批的用户提示转向顶部附件视图时，把第 2 批已编译通过的修复改标为 `failed`）与任务的重新定义（根目标 2 的底部窗口叠层）。                                                        |
| **多模块工程**                                                                                                                  | `476` 个动作 · `12`+ 批                                                     | 克服*增量惯性*：11 批之后，13 个平铺的子目标像原始变更日志一样堆积起来，由结构债务触发的重组在一次不调用工具的调用中，把其中 12 个重新归为 4 个阶段级目标。                                                                             |
| **为期 3 天的 LLM 编译器研究**                                                                                                  | `750` 个动作 · `123` 个目标（深度 `7`）· `27` 批 · `9` 次重组（`0` 次回滚） | 把 `2` 个真正的任务根目标与 `16` 次运行中途的人工提醒和配额续跑区分开；每批提示保持在 **15k–30k 字符，而不是约 129k**；把第 1 天的基准准备从第 3 天的评估中移出；在根目标卡片上呈现负面结论（_没有哪条模型路线在总成本上胜过 Clang_）。 |

---

## 快速上手

### 1. 在本地工作台中浏览和分析

```bash
tracemetis web --open
```

1. 在首页点击**扫描本机**。扫描前，TraceMetis 会列出它将读取的确切目录；转换为规范化事件和合并后的动作**不调用任何模型，也不上传任何内容**。（只想看一个文件？用**添加会话文件**，支持路径补全。）
2. 点击任意会话行，在花费任何 token 之前查看它的编号动作、合并后的工具调用（例如 `Read ×3`）和失败的命令。
3. 选择一条或多条会话，选择**分析**（运行结束后）或**实时观察**（进行中）。选择**英文**或**中文**，确认各阶段的模型，并在每批提交时查看结果。

### 2. 把一份原始日志变成完整的离线页面

```bash
# 最简用法：使用你现有的 Claude/Codex 登录和默认设置
tracemetis analyze codex /path/to/rollout.jsonl --out /tmp/my-run

# 附上约束任务的规范（SKILL.md、任务说明），用于解释领域术语并标出被跳过的阶段
tracemetis analyze claude-code ~/.claude/projects/<project>/<session>.jsonl \
  --material BRIEF.md \
  --material SKILL.md \
  --out /tmp/proposal-run
```

`analyze` 运行时会打印一个本地 URL，你可以在浏览器里看着树逐步长出来（`--no-web` 可关闭）。完成后打开 `/tmp/proposal-run/session.html`。中断的运行可以从最后提交的批次或卡片干净地续跑：

```bash
tracemetis analyze codex /path/to/rollout.jsonl --out /tmp/my-run --resume
```

### 3. 跟踪进行中的运行和远程 SSH 主机

```bash
# 轮询进行中的日志；随时按 Ctrl+C 暂停，不会丢失进度
tracemetis analyze codex /path/to/rollout.jsonl --out /tmp/live-run --watch

# 智能体结束后，确定待定的归属并撰写详情卡
tracemetis analyze codex /path/to/rollout.jsonl --out /tmp/live-run --resume --finish

# 或者让 `tracemetis web` 在每新增 ≥22 个动作时自动续跑会话
tracemetis sessions follow <session-id>

# 通过 SSH 扫描或导入日志（增量追加字节同步，远端无需安装）
tracemetis sessions scan --ssh devbox
tracemetis sessions import --ssh devbox '~/projects/run/session.jsonl'
```

### 4. 重新导出或以确定性方式编写脚本

```bash
tracemetis export /tmp/proposal-run --out /tmp/proposal-share.html --title "Proposal Pipeline Audit"
tracemetis sessions list --json
tracemetis trajectory claude-code session.jsonl   # 确定性地提取动作（0 token）
```

---

## 模型、提供商与阶段

日志规范化和动作合并完全是确定性的。模型推理被拆成**四个明确的阶段**，因此你可以让前沿推理模型负责结构编辑，让快速模型负责命名和卡片：

| 阶段       | 职责                                                                                                                                           | 默认推理强度                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `label`    | 每批（`22`–`34` 个动作）发出一次不调用工具的调用，输出受约束的局部 `ops`；另外负责用户回合的根目标分派，以及最多 `2` 轮会话内的不变式修复      | `high`（用户回合分派为 `low`） |
| `organize` | 在一次限定范围、可安全回滚的调用中，重组越过结构债务阈值的静默子树                                                                             | `high`                         |
| `name`     | 为新增或移动的节点撰写自包含的动宾式名称和一句话结果，并按 [`NAMES.md`](packages/cli/standards/zh/incremental/NAMES.md) 逐字核对数字是否有依据 | `low`（修复时为 `medium`）     |
| `present`  | 分三个回合生成问题驱动的证据卡片（`questions` → `card` → `layout`）                                                                            | 按配置 / 原生默认值            |

每个阶段的 **agent**（`claude` · `codex` · `pi` · `cursor` · `codebuddy` · `antigravity`）、**provider**、**model** 和 **effort**（`low` · `medium` · `high`）按以下顺序解析：阶段参数（`--label-model`、`--present-agent`……）→ 共享参数（`--agent`、`--provider`、`--model`、`--effort`）→ 保存的 `stages.<stage>.*` → `~/.tracemetis/config.json` 中保存的 `agent.*`。

### 五个调节项

| 调节项             | 选项                                                                                                           | 控制什么                                                                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **语言**           | `--language en \| zh`（`tracemetis config language zh`）                                                       | 自包含的目标标题、一句话结果和 30 秒卡片使用的语言（默认 `en`）。                                                                                                                                                                  |
| **详情卡**         | 仅在请求时生成（默认）· `--details all` · `--details g3 --details c1` · `--resume --details-only --details g3` | 先只生成名称和结论，便于快速把握结构；或为所有块生成卡片（`tracemetis config details all`）；或只为指定的块生成卡片，请求卡片时只写这些卡片。卡片每次并发写 `concurrency.details` 张（默认 `2`）。                                 |
| **参考材料**       | `--material BRIEF.md --material SKILL.md`（可重复）                                                            | 冻结到 `inputs/materials/` 中作为弱先验，用于发现被跳过的阶段（`skipped`）和解释领域术语，但仍以观察到的动作为准。                                                                                                                 |
| **活跃前沿与分批** | `--batch-min 22 --batch-max 34` · `--compact-window 36` · `--no-reorg`                                         | 按自然话语划分的批次大小、活跃前沿折叠窗口（`0` 表示整棵树都不折叠），以及由结构债务触发的重组。                                                                                                                                   |
| **预算**           | `budgets.goals.*` · `budgets.presentation.*`                                                                   | 每次调用的硬上限：调用次数（`40` / `400`）、输入 token（`4M` / `6M`）、输出 token（`400k` / `500k`）和修复轮数（`--rounds` / `1`）。用完某项预算的运行会停止并说明触到了哪个上限；续跑时会重新开始计算预算，同时复用已接受的结果。 |

---

## 重建如何保持有界且不漂移

前向规划器在行动之前*前瞻地*分解目标；TraceMetis 则从观察到的动作中*回溯地*重建意图，把智能体的清单和 skill 规范严格视为弱先验（行为不一致时以观察到的动作为准）。让 LLM 在几十批中直接改写树的 JSON，会损坏 ID、丢失动作编号，并停滞在扁平列表里。TraceMetis 把**语义推断**与**状态管理**解耦：

- **活跃前沿折叠（750 个动作下保持 `15k–30k` 字符）。** 最近 `36` 个动作中涉及的目标连同其祖先完整展开；静默的子树折叠成一行摘要；出现更新的根目标后，休眠的根目标在 `60` 个动作后归档。如果智能体重新回到旧的工作，`reopen` 会在下一批恢复完整细节，而紧凑的 `brief` 备忘录保留会话全局的上下文。
- **15 种操作的局部编辑代数。** 每批输出一份不调用工具的 JSON 编辑列表，分四类：节点 / 归属（`add`、`set`、`label`、`merge`、`delete`），结构化属性（对 `requires`、`incidents`、`skipped`、`evidence` 执行 `push`、`drop`、`move`），先后顺序 / 认知状态（`order`、`unorder`、`uncertain`、`resolve`、`change`），以及上下文（`reopen`、`brief`）。未触及的分支在构造上严格保持不变。
- **硬性的确定性不变式。** 每批提交之前，代码会验证：每个引用的 ID 都存在，批内 100% 的动作都已锚定，父指针构成以用户为根的无环森林，且不存在空壳目标；如有问题，在同一对话中返回诊断信息，最多进行 `2` 轮修复。
- **延迟归属（`pending`）与结构债务触发的重组。** 归属不明确的早期动作先暂时挂上，并带有一个 `pending` 标记，说明之后什么证据可以确定它的归属（`40` 个动作后自动确定）。当一个不活跃的子树（`≥ 22` 个动作、`≥ 4` 个后代）越过结构债务阈值（例如 `≥ 6` 个平铺子目标）时，由确定性代码而不是 LLM 触发一次限定范围的重组；如果触及范围之外的任何节点，就原子性地回滚。

### 我们防范的五种组织失败模式

| 失败模式       | 没有防护时会出什么问题                                       | TraceMetis 的对策                                                                  |
| -------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| **按时间分块** | 固定的动作窗口变成节点；续做的工作出现两次                   | 跨越时间间隔按手段–目的合并 + 对折叠目标使用 `reopen`                              |
| **链式退化**   | 层层只有一个子节点的包装增加了嵌套，却没有增加意义           | 非平凡性标准 + 自动压平单子节点包装                                                |
| **层级错配**   | 常规探查（`format:check`、配额检查）与主要阶段并列           | 五条可操作的目标标准 + 非目标字段（`requires`、`incidents`、外置的 `constraints`） |
| **命名不透明** | 光秃秃的动词（`Check`）或满是路径的简写（`Write main text`） | 解耦的 `(Name, Result)` 字段、禁止路径，以及逐字核对数字                           |
| **增量惯性**   | 模型在推理中意识到平铺的兄弟目标需要归组，却仍让它们保持平铺 | 由程序触发的静默子树重组，带限定范围的原子回滚                                     |

检查点布局、字节前缀校验和恢复语义见 [`docs/incremental-analysis.md`](docs/incremental-analysis.md)。

---

## 架构

模块化的 TypeScript monorepo，显式组装，运行时没有任何服务定位器魔法。[`tooling/boundaries.js`](tooling/boundaries.js) 中的包边界同时由 ESLint 和 `npm test` 强制执行。

```text
tracemetis/
├── packages/
│   ├── contracts/          # 零依赖的数据与传输格式类型（TraceEvent、Action、GoalSnapshot）
│   ├── core/               # 阶段图、15 种操作的增量编辑代数、不变式检查与端口
│   ├── plugin-sdk/         # 六种扩展契约（source、model、stage、check、exporter、store）
│   ├── runtime/            # 写时复制的注册表和显式组装边界
│   └── cli/                # `tracemetis` 可执行程序、工作台宿主和内置的目标标准
├── plugins/
│   ├── trajectory/         # Claude Code、Codex、Cursor、WorkBuddy、Antigravity 与 Pi 的规范化，文件事实
│   ├── anyagent/           # 统一 Claude、Codex、Pi、Cursor、CodeBuddy 与 Antigravity 的会话运行时
│   ├── model-anyagent/     # 多阶段 AnyAgent 模型提供者，支持修复回合续接
│   ├── model-cli/          # 每次调用一个进程的独立 CLI 引擎，用于 Claude 与 Codex
│   ├── local-store/        # 内容寻址的产物和原子化、带修订校验的检查点
│   ├── presentation/       # 逐字核对的显示桥接和三回合 30 秒卡片生成
│   ├── web/                # 回环 Web 工作台、DOI 目标树画布和离线 HTML 导出器
│   └── template/           # 经过编译检查的新插件起步模板
├── docs/
│   ├── architecture.md     # 数据边界、阶段图和节点身份不变式
│   ├── incremental-analysis.md
│   └── plugins.md          # 自定义 source、check 和 exporter 的编写指南
├── tests/                  # 确定性的边界、编解码、工作台、SSH 和 SDK 夹具测试
└── tooling/                # 工作区依赖规则和语言包目录编译器
```

依赖方向严格单向：

```text
contracts ← core ← plugin-sdk ← runtime ← cli
               ↖───────────────┘
plugins → core + plugin-sdk
viewer  → contracts (bundled without Node APIs)
```

### 分析目录产物

每次 `tracemetis analyze` 运行都会写出一个可审计、可续跑的目录：

| 产物                                                                    | 内容                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `session.html`                                                          | 自包含的离线查看器：嵌套目标画布、30 秒卡片、动作检查器和批次时间线 |
| `session.events.jsonl`、`session.actions.jsonl`                         | 规范化的源事件和合并后的顺序动作（含从日志重建的文件事实）          |
| `session.goals.json`、`session.goals.check.json`、`session.goals.md`    | 验证过的目标树、硬 / 软不变式检查报告，以及 100% 动作归属报告       |
| `session.goals.display.json`、`session.presentation.json`               | 自包含的 `(Name, Result)` 对和三回合证据卡片                        |
| `inputs/`                                                               | 原始对话记录、`--material` 规范和目标标准的冻结字节副本             |
| `goals/`、`presentation/`                                               | 每批的编辑操作、修复回合、重组过程，以及每个节点的卡片对话记录      |
| `analysis.manifest.json`、`analysis.state.json`、`analysis.report.json` | 输入 / 模型哈希、实时进度游标，以及最终产物的 SHA-256 摘要          |

---

## 正常工作的标志

- `tracemetis web` 严格绑定到 `127.0.0.1`，拒绝外来的 `Host` / `Origin` 头，在明确同意扫描之前不读取任何智能体目录，并且从不向浏览器暴露保存的 API key。
- 每个提交的批次都把 100% 的动作锚定到以用户为根的无环森林上，没有悬空 ID 或空壳目标，未触及的分支严格保持不变。
- 未修改的目标节点在增量批次、`--watch` 检查和 `--resume` 之间同时保留其 ID 和 `(Name, Result)` 标签。
- 生成的方框标题或一句话结果中的每个数字，都能在该目标的支撑证据中逐字找到；每个导出的 `session.html` 都能在 `default-src 'none'` 下离线打开。
- `npm run check` 在离线、无需付费模型凭据的情况下通过格式检查、ESLint、工作区边界检查、TypeScript 项目引用和完整测试套件。

只要其中任何一条不成立，就值得提一个 bug。

## 目标与视觉语法（一段话版）

借鉴列昂季耶夫的三层活动模型（_活动 → 目标 → 操作_）、层级任务分析和人类事件切分研究，轨迹中的一个候选只有满足五条可操作的标准，才能成为树上的节点：**可完成的结果状态**、**做到一次即完成**、**行为证据**、**独立的结果**，以及相对于父目标的**非平凡性**。操作、要求（`requires`）、长期规则（`constraints`）、未执行的 skill 阶段（`skipped`）和一次性错误（`incidents`）记在结构化字段里，不挤占层级；**兄弟子目标**、失败的**尝试**和**循环轮次**共用一套统一的结构：节点状态加上带理由的先后顺序边。在屏幕上，相互正交的视觉通道避免互相干扰：空间包含表达手段–目的层级，淡灰色箭头表达明确的先后顺序，高饱和度颜色只留给异常和不足。这样，从没看过这次运行的监督者也能在约 30 秒内看懂任意一个块的目标、结果和保留条件。

---

## 什么时候*不*该用 TraceMetis

- **结对编程时的亚秒级实时流** → 使用前沿模型时每批约 1.5 分钟，请直接看终端或 IDE harness；TraceMetis 适合里程碑抽检、交接和事后审计。
- **10 步左右的小缺陷修复** → 直接读原始对话记录；没有值得重建的中间层级。
- **覆盖成千上万条生产轨迹的全量遥测**（p99 延迟、token 计费、告警）→ 使用 Langfuse、LangSmith 或 OpenTelemetry。
- **以 GUI 为主、日志中缺少截图、DOM 状态或工具输出被脱敏的运行** → harness 从未写到磁盘上的证据，重建也无法恢复。

---

## 参与贡献

```bash
npm ci
npm run build
npm run check                                           # format:check + lint + typecheck + test
npm pack --workspace tracemetis --dry-run --ignore-scripts
```

请把 Pull Request 提到 **`dev`** 分支；维护者会在发布时把 `dev` 合并到 `main`。请从 [`CONTRIBUTING.md`](CONTRIBUTING.md)、[`docs/architecture.md`](docs/architecture.md) 和 [`docs/plugins.md`](docs/plugins.md) 开始。领域逻辑不要依赖 Node 和 UI，每个阶段都要保留原始事件的来源，并把确定性的软件测试与真实模型评测分开。

---

## 许可证

[MIT](LICENSE)。Web 应用和导出页面中的图标与品牌标识保留各自的许可证，见 [`THIRD_PARTY_NOTICES`](THIRD_PARTY_NOTICES)。

---

## 引用

如果你在研究中使用了 TraceMetis，请引用[论文](https://arxiv.org/abs/2612.05953)：

```bibtex
@misc{zhang2026tracemetisagentcomprehensibility,
  title={TraceMetis: Towards Agent Comprehensibility},
  author={Zhao Zhang and Chao Peng and Peijie Dong and Laiheng Song and Guoqing Wang and Hande Dong and Qiang Lin and Yingfei Xiong},
  year={2026},
  eprint={2612.05953},
  archivePrefix={arXiv},
  primaryClass={cs.AI},
  url={https://arxiv.org/abs/2612.05953},
}
```
