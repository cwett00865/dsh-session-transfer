# dsh-session-transfer（对话迁移）

把一台电脑上的**单个或多个 DSH 对话**，或者**整个工作区（该工作区下全部独立对话 + 附件 + 工作区文件，可选子智能体会话层级）**，打包成一个通用 `.zip` 文件，发给另一台电脑后**免关闭、免重启 DSH** 一键恢复为可点击继续聊的会话。图片与文件附件通过 DSH 官方 `attachments` 服务迁移，工作区文件按需打包并防覆盖解压；默认「只导出独立对话」不打包子智能体，取消勾选后子智能体会话会连同父子关系一起打包还原。

## 功能特性

- **三种导出入口**：
  1. 左侧边栏「对话迁移」面板：勾选一条或多条对话批量打包，支持按标题/目录/ID 搜索、显示子代理会话。
  2. 对话右上角「分享/导出」按钮：直接为当前对话打开导出弹窗。
  3. 会话列表右键菜单「导出/迁移此对话」：原生 `contextMenus` 菜单项（旧版 DSH 自动回退到插槽菜单）。
- **按工作区一键打包（v0.2.0 新增）**：
  - 导出面板顶部新增「按工作区一键打包」下拉框，自动列出本机所有工作区（标题、路径、对话条数）。选一个工作区即**自动勾选该工作区下全部对话**并勾选「附带工作区文件」，按钮变为「打包整个工作区并下载 (N)」。
  - 服务端 `GET /session-transfer/api/workspaces` 按会话 `cwd` 归组；`POST /session-transfer/api/export` 支持只传 `workspacePaths`，由服务端自行解析该工作区下全部对话，并生成带 `mode: "workspace"` 与 `workspaceTargets` 的「工作区迁移包」（文件名形如 `工作区名-工作区迁移包.zip`）。
  - 导入页识别到工作区迁移包后会显示「工作区迁移包」徽标与来源路径，默认恢复到一个新目录（原路径在本机已存在时自动建议同级的 `-导入` 目录，避免覆盖本机原工作区）；恢复完成后对话、附件、工作区文件与工作区登记全部就位。
- **导入时自由选择本机已有工作区（v0.3.0 新增）**：
  - 导入面板新增「导入到」下拉框，自动列出本机全部工作区（标题 — 路径 — 当前对话条数），无论包是「工作区迁移包」还是普通的单条/多条对话包，都可以把包内对话直接并入任意一个已有工作区；也可以保持默认「新目录」并点「浏览…」自由挑选任意目录。
  - 选中已有工作区后，目标目录自动填入该工作区路径并显示提示，主按钮变为「导入到该工作区」；服务端复用该工作区的登记（`workspaceRegistry.resolveByPath`），不会新建或重复登记工作区，也不会覆盖该工作区已有的对话（每条导入对话仍分配全新 Session ID 并挂到该工作区下）。
  - 并入已有工作区时，工作区文件默认切换为「保留本机已有文件并跳过」：只补充包内新增的文件，本机同名文件保持原样；仍可手动改成自动改名或覆盖。
  - 包内对话来自多个不同原目录时，每个原目录的映射行也升级为下拉选择：可分别映射到不同已有工作区、与主目标相同，或手动输入其他目录。
- **子智能体层级完整迁移（v0.4.0 新增，v0.4.1 改进）**：
  - **默认只导出独立对话**：导出面板默认勾选「只导出独立对话（不含子智能体）」，工作区下拉框、勾选列表与结果只统计/展示独立对话，子智能体（subagent、side 会话）不会进入迁移包；即使只勾选了子智能体，也会提示改选独立对话或取消该选项。助手工具对应 `include_subagents: false`。取消勾选后恢复 v0.4.0 行为：导出所选对话并自动带上它们的全部后代子智能体会话（子、孙……），迁移包 `manifest.json` 为每条会话记录 `parentSession`、`origin`、`delegationDepth`。
  - 导入时先为包内所有会话统一分配全新 Session ID，再按「父先子后」重建：子会话以 `parentSession`、`origin`、`delegationDepth` 写入会话头；父会话日志里的 `subagent/catalog`（`childId`）、`subagent-settled` 通知（`senderSessionId`）以及子会话里回指父会话的 `senderSessionId` 等跨会话引用，全部改写为新 ID。导入后父子层级、子智能体面板与通知关联随之还原，无需重启 DSH。
  - **孤儿/失联子智能体不再变成顶层对话（v0.4.1 修复）**：若包里某个子智能体的父会话不在包内或导入失败，它仍保留 `origin: "subagent"` 和原 `delegationDepth`（只是不写 `parentSession`），继续作为隐藏子智能体保存，不会出现在 DSH 侧边栏/未分组列表里；结果 `subagentLinkedCount` / `subagentDetachedCount` 分别统计已挂回父会话与无父会话的隐藏子智能体，`conversationCount` 只计独立对话。它自己的后代仍会挂到它下面。
  - 导入预览与结果只列出独立对话并显示「独立对话 N 个、子智能体 M 条（随包还原/隐藏保存）」；工作区下拉框的对话条数也只计独立对话。
  - 向后兼容：旧版（v0.3.0 及更早）生成的迁移包仍可正常导入，只是按扁平结构导入（`formatVersion` 仍为 1）。
- **助手工具**：向模型注册 `session_export` 和 `session_import` 工具，直接对 AI 说「把当前对话导出成迁移包放到桌面」或「把这个迁移包导入到某个目录」也能完成。
  - `session_export` 新增 `workspace_path`（单个工作区路径）与 `workspace_paths`（多个工作区）参数；传工作区时无需再列 `session_ids`，默认附带工作区文件，导出的是工作区迁移包。
  - `session_export` 的 `include_subagents`（默认 `true`，助手调用时可按需关闭）控制是否附带子智能体：`false` 时只导出独立对话（排除全部子智能体/side 会话，工作区模式同样适用）；`session_import` 会自动还原包内记录的父子层级，失联子智能体保持隐藏。
  - `session_import` 的 `target_path` 既可以是本机已有工作区的路径（并入该工作区），也可以是不存在的新目录（新建工作区）；并入已有工作区时建议传 `conflict_policy: "skip"` 保留本机同名文件。
- **免重启热导入**：导入通过 `ctx.sessionData.create` 写入官方会话存储、通过 `ctx.attachments.saveImage/saveFile` 重新落盘附件、通过 `ctx.workspaceRegistry` 绑定工作区并调用 `ws.attachSession`。导入完成后刷新会话列表立即可见，点击「打开对话」即可继续对话。
- **不覆盖本机任何现有会话**：每次导入都会为对话分配全新 Session ID，并重写日志内的会话 ID 与附件引用。
- **目录重映射**：默认恢复到指定主目录；当压缩包内对话来自多个不同原目录时，可为每个原目录单独指定本机映射目录。若原 `agentPreset` 在目标机器不存在会自动回退默认预设，避免报错。
- **安全的文件与压缩包处理**：
  - 打包工作区文件时排除 `.git*`、`node_modules`、`dist`、`build`、`venv`、`__pycache__` 等依赖/版本控制/构建目录，不跟随符号链接；单文件默认上限 16 MiB、总文件数默认上限 20000、总量默认上限 512 MiB。
  - 解压时校验每条相对路径，拒绝绝对路径、盘符路径与 `..` 穿越，并检查父目录符号链接。
  - ZIP 读取限制单条目解压大小与总解压大小（防 ZIP bomb）；重名策略支持 `rename`（自动改名，默认）、`skip`（保留本机已有并跳过）、`overwrite`（覆盖）。

## 安装

本插件是标准 DSH bundle（`dsh.bundle.patch`），无需编译，`host` 与 `client` 均为纯 ESM JavaScript。

### 方式一：命令行安装本地目录 / GitHub 仓库

```bash
dsh plugin --profile web add link:/绝对路径/dsh-session-transfer
# 或从 GitHub 安装
dsh plugin --profile web add github:<owner>/dsh-session-transfer
```

桌面版用户可把 `--profile web` 换成自己的 profile 名称（例如 `desktop`）。安装后重启 DSH 生效。

### 方式二：在 DSH 会话中通过插件管理器安装

让助手调用 `plugin_manager`（`install_bundle`），`target` 传本插件目录的绝对路径或 `github:<owner>/dsh-session-transfer`，或打包后的 `.tgz` 路径。

## 使用流程

### 机器 A（导出）

1. 打开左侧边栏的下载箭头图标「对话迁移」（或点对话右上角「分享/导出」，或右键某条会话选「导出/迁移此对话」）。
2. 勾选要导出的对话。默认勾选「只导出独立对话（不含子智能体）」和「打包图片与文件附件」；如果确实需要连同子智能体层级一起迁移，取消勾选「只导出独立对话」即可（此时勾选父对话会自动连同它的全部后代子智能体会话一起打包）。如果还需要带走代码/文档文件，勾选「附带工作区文件」。
3. 点击「打包并下载」，浏览器下载 `标题-迁移包.zip`（多选时为 `首标题等N个对话-迁移包.zip`）。把这个 `.zip` 通过微信、网盘、U 盘或 Git 发给另一台电脑即可。
4. **或者更省事**：在顶部「按工作区一键打包」里选一个工作区，全部独立对话和文件会自动勾好，直接点「打包整个工作区并下载 (N)」，得到 `工作区名-工作区迁移包.zip`（默认不含子智能体；取消「只导出独立对话」后才会带上）。

### 机器 B（导入）

1. 同样安装 `dsh-session-transfer` 插件。
2. 打开「对话迁移 → 📥 导入迁移包」，选择或拖入 `.zip` 文件。
3. 核对包内对话列表，在「导入到」下拉框里选择一个本机已有工作区，或保持「新目录」并填写/点「浏览…」选择本机恢复目录（多原目录时可分别映射）。如果是工作区迁移包，会看到「工作区迁移包」徽标；默认恢复到一个新目录（不覆盖已有工作区）。
4. 点击「导入对话」/「恢复整个工作区」/「导入到该工作区」，成功后点「打开对话 →」直接进入会话继续聊，无需重启 DSH。

## 隐私与安全边界

- **不包含 API Key、登录 Token 或本机凭据**：插件只读取会话事件日志（`sessionData`）、对话引用的二进制附件（`attachments`）以及用户主动勾选打包的工作区文件，从不读取 `credentials` 或 `.credentials.yaml`。
- **工作目录重绑定**：会话头部 `cwd` 指向你在目标机器指定的目录，日志正文中引用到的旧路径文本不会被盲目改写（模型可通过上下文或工作目录工具感知新目录）。
- **HTTP 接口**：`/session-transfer/api/*` 仅挂载在 DSH 自带 `webServer` 上，带 DSH 连接信任校验（非匿名开放接口）。
- **版本兼容**：迁移包 `formatVersion = 1`。若目标机器 DSH 版本过旧、不认识日志中的新事件类型，导入会返回明确提示，请先升级目标机器的 DSH。跨主版本迁移前建议先用少量对话试迁。

## 迁移包格式

```text
manifest.json            # kind="dsh-session-transfer", formatVersion=1, mode("workspace"|"sessions"), workspaceTargets, sessions, workspaces, attachments, workspaceFiles
                         # sessions[] 每条含 id/title/cwd/createdAt/eventCount/agentPreset/parentSession/origin/delegationDepth（后三项 v0.4.0 起；旧包可缺省）
sessions/0.json          # { id, events } 完整事件序列（可含 surfaceOp / sourceEventSeqs）
attachments/0000-xxx.png # 原始附件字节
workspace/<index>/<rel>  # 可选的工作区文件
```

## 开发与测试

- 运行单元测试（零第三方依赖，Node 内置 `node:test`）：
  ```bash
  node --test --test-isolation=none test/core.test.js test/zip.test.js test/workspace.test.js test/subagent.test.js
  ```
- `test/workspace.test.js` 用内存 mock 的 DSH 服务验证工作区归组、`workspacePaths` 导出、工作区迁移包识别、恢复到新目录及重名不覆盖；并验证工作区包与普通对话包都能并入本机已有工作区（复用登记、不新建工作区、`skip` 策略保留本机同名文件、只补充新增文件）。
- `test/subagent.test.js` 验证子智能体层级与独立对话统计：工作区列表/下拉框只计独立对话并单列子智能体数；默认「只导出独立对话」时工作区包、单会话包均不含子智能体，显式只选子智能体会被拒绝；导入后父子会话头指向新 ID、层级深度正确、父日志的 `childId`/`senderSessionId` 与子日志回指父 ID 均被改写为新 ID；父会话不在包内或只导出子会话时，孤儿保持隐藏的 subagent 身份与原层级深度、不会被提升为顶层、给出隐藏保存提示；以及旧版无层级字段的迁移包仍按扁平结构导入。
- `test/e2e.mjs` 使用两个隔离的 `DSH_HOME` Web 实例模拟跨机器导出→下载→检查→导入→校验事件/标题/附件哈希/工作区绑定；同时覆盖「按工作区一键打包 → 另一台机器恢复整个工作区」全链路。
- `test/e2e_ui.py` 使用 Playwright 在真实浏览器中验证侧边栏入口、右上角按钮、弹窗导出下载与 UI 导入打开流程；并验证在导入页选择已有工作区后，对话并入该工作区、工作区总数不变、本机同名文件保持不变。

## License

MIT
