# WebSculpt CLI 命令参考

本文档是 WebSculpt CLI 的参考手册，覆盖所有 Meta 命令的用法、参数、输出契约及已知限制。扩展命令的编写规范见 `skills/websculpt-capture`下的文档。

WebSculpt CLI 是命令的发现、执行与管理入口。它面向人类用户和 AI Agent 提供同一套界面，核心能力分为两类：

- **Meta 命令**：管理 CLI 本身和命令库，如安装、创建、卸载命令。
- **扩展命令**：可复用的信息获取工作流，封装了"如何从特定网站或 API 获取信息"的逻辑。首次由 AI 探索沉淀，后续直接复用，无需重复消耗 Token。

## 1. 命令分类与解析规则

### 1.1 分类

| 分类 | 位置 | 说明 |
|------|------|------|
| **Meta（元命令）** | 系统内置 | 管理 CLI 本身和命令库，如 `config init`、`command list`、`scope show` |
| **Builtin（内置扩展命令）** | `src/cli/builtin/` | 随项目分发的默认能力或示例 |
| **User（用户自定义命令）** | `~/.websculpt/commands/` | 用户或 AI 在具体任务中沉淀的自定义工作流，可覆盖 builtin |

### 1.2 查找优先级

当输入 `websculpt <domain> <action>` 时，系统按以下优先级解析：

1. **User** — 最高优先级，允许覆盖同名的 builtin 命令
2. **Builtin** — 项目内置的默认实现

**关键规则**：

- Meta 命令（`capture`、`command`、`config`、`daemon`、`explore`、`scope`、`secret`、`skill`）在系统层面直接注册，不参与扩展命令扫描，因此不会被 User 或 Builtin 覆盖。
- User 与 Builtin 的冲突以 User 为准。

## 2. 扩展命令结构

一个扩展命令由以下文件组成：

| 文件 | 职责 | 是否必填 |
|------|------|----------|
| `manifest.json` | 元数据：描述命令用途、运行时、参数列表等 | 是 |
| `command.js`（或 runtime 对应入口） | 执行逻辑：实际的信息获取代码 | 是 |
| `README.md` | 面向调用者的文档：参数说明、返回值、调用示例 | 否（缺失时 warning） |
| `context.md` | 面向修复者的上下文：沉淀背景、复用价值、页面结构、失效信号 | 否（缺失时 warning） |
| `evidence.md` | 探索证据：已验证 URL、选择器、失效信号等（capture 路径 finalize 时复制） | 否（路径 A 无此文件） |

**目录结构**：

```
~/.websculpt/commands/<domain>/<action>/
  ├── manifest.json
  ├── command.js
  ├── README.md
  ├── context.md
  └── evidence.md
```

Builtin 命令的物理位置在 `src/cli/builtin/<domain>/<action>/`，结构与 User 命令一致。

**调用逻辑**：

输入 `websculpt <domain> <action>` 时，系统按优先级找到对应的命令目录，读取 `manifest.json` 了解参数和运行时，然后加载入口文件执行。

**创建路径**

扩展命令可通过两条路径创建：

| 路径 | 命令系列 | 草稿位置 | 特点 |
|------|---------|---------|------|
| **A：直接创建** | `command draft / validate / create` | `.websculpt-drafts/` | 人工编写或脚本化场景，自主控制流程 |
| **B：沉淀工作流** | `capture new / status / validate / finalize` | `.websculpt/captures/<name>/draft/` | Agent 驱动，额外要求 `evidence.md` 和状态机推进；底层复用 `command` 的校验与安装能力，增加 evidence 审计和 draft 指纹防篡改 |

`~/.websculpt/commands/` 是系统的正式档案，只有通过校验的命令才能进入。草稿阶段的 `manifest.json` 不注入 `id`/`domain`/`action`；安装时以 CLI 参数为权威强制注入。

**`manifest.json` 关键字段**：

| 字段 | 类型 | 说明 |
|------|------|------|
| `description` | `string` | 命令用途，必填且不能为空字符串 |
| `runtime` | `string` | `node`（默认）、`browser`、`shell`、`python` |
| `parameters` | `array` | 参数列表，元素为 `{ name, required?, default?, description?, type? }`。`type` 仅接受 `"string"` 或 `"boolean"`；省略时保持值参数 `--name <value>`，声明 `"boolean"` 时注册为无值开关，省略该开关时 handler 收到 `"false"`；其他 `type` 值会返回 `INVALID_PARAM_TYPE` |
| `prerequisites` | `string[]` | 可选，命令特定的前置条件说明 |
| `requiresBrowser` | `boolean` | 是否需要浏览器环境；`browser` 运行时必须为 `true`，其他运行时必须为 `false` |
| `authRequired` | `string` | 可选，命令是否需要登录/认证：`"required"`、`"not-required"`、`"unknown"`（默认） |
| `secrets` | `object` | 可选，声明命令需要读取的凭据字段：`{ required?: string[], optional?: string[] }` |

`secrets.required` 与 `secrets.optional` 仅允许 `username`、`password`、`totp`，同一字段不得同时出现在两组中；仅 `browser` 运行时命令可以声明 `secrets`。未声明的字段无法通过 `ctx.secrets` 读取，详见 [`Auth.md`](./Auth.md#_4-1-声明凭据依赖-manifest-json)。

`id`、`domain`、`action` 为系统维护字段，由 `command create` 自动注入，草稿阶段无需填写。`requiresBrowser` 由 `command draft` 和 `capture new` 根据所选运行时自动推导，通常无需手动修改。

## 3. 输出格式与全局选项

### 扩展命令

执行结果默认以 JSON 格式输出，便于程序化和 AI 消费；成功与失败均包含结构化字段（如 `success`、`data`、`error`、`code`、`meta` 等）。

扩展命令执行失败（`success: false`）时进程退出码为 `1`；成功（包括空结果、`success: true`）时为 `0`。失败结果中的 `error` 只保留统一错误码、消息和白名单扩展字段（如 `SECRET_NOT_FOUND` 的 `domain`/`field`、`MANUAL_LOGIN_REQUIRED` 的 `loginUrl`/`reason`）。`login --wait` 被第一次 `Ctrl+C` 协作取消时返回 `MANUAL_LOGIN_REQUIRED`、`reason: "aborted"`，进程退出码为 `130`；调用方通过 daemon 协议 `cancel` 取消其他 run 时返回 `COMMAND_CANCELLED`（CLI 自身只对 `login --wait` 发送取消）。

### Meta 命令

默认以人类可读的文本输出（如简洁列表、状态提示），可通过全局选项切换为结构化 JSON：

Meta 命令失败时同样以退出码 `1` 结束。

```bash
websculpt --format json <meta-command>    # 或 -f json
```

## 4. 元命令一览

### 4.1 `config`

#### `config init`

初始化 `~/.websculpt` 目录结构，包含配置、命令库和日志文件。

```bash
websculpt config init
```

> **凭据配置：** 使用 `websculpt secret config set` 写入 `config.json` 的 `secrets` 字段以定位 KeePassXC 密码库，供声明凭据依赖的浏览器命令及 `websculpt secret` 命令使用；未配置时这些命令返回 `SECRETS_UNAVAILABLE`。

---

### 4.2 `daemon`

管理后台浏览器 daemon 进程。`browser` 运行时的扩展命令实际由该 daemon 执行。

#### `daemon status`

查询 daemon 健康与资源状态。

```bash
websculpt daemon status
```

**输出字段**

| 字段 | 说明 |
|------|------|
| `pid` | 进程 ID |
| `uptime` | 运行时长（秒） |
| `healthy` | 整体健康状态 |
| `degraded` | 最近一次内存采样是否达到 warning 阈值；与执行次数触发的重启无关 |
| `browser.connected` | 浏览器是否已连接 |
| `browser.lazy` | daemon 本次启动后是否从未尝试建立浏览器连接 |
| `browser.pages` | 当前打开页签数 |
| `sessions.active` | 当前活跃会话数 |
| `sessions.max` | 最大并发会话数 |
| `sessions.total` | daemon 本次启动后的累计执行数 |
| `resources.rssMB` | 进程 RSS 内存（MB） |
| `resources.heapUsedMB` / `heapTotalMB` | V8 heap 已用量与总量（MB） |
| `limits` | 当前生效的超时、并发、页面、内存和执行次数限制 |

JSON 模式返回完整的 `limits` 对象，包括 500/800/1200 MB 内存阈值和 Limit 连续采样次数。human 模式目前显示命令超时、最大会话数、最大页面数和执行次数重启阈值；完整内存限制请使用 JSON 模式查看。

**关键行为**

- daemon 未运行时报错 `DAEMON_NOT_RUNNING`
- daemon 在运行但健康端点不可达，或返回的 health 响应结构无效时报错 `DAEMON_UNREACHABLE`

---

#### `daemon logs [--lines <n>]`

显示 daemon 日志文件最近条目。

```bash
websculpt daemon logs [--lines <n>]
```

| 选项 | 说明 |
|------|------|
| `--lines <n>` | 显示行数，默认 50 |

日志不存在或无法读取时报错 `NO_LOGS_AVAILABLE`。

---

#### `daemon start`

启动后台 daemon（如尚未运行）。

```bash
websculpt daemon start
```

已运行且健康时返回提示，不会重复启动。

---

#### `daemon restart`

重启后台 daemon。先执行优雅停止，等待 500ms 后启动新实例，确保操作系统释放 socket 等资源。

```bash
websculpt daemon restart
```

---

#### `daemon stop`

停止运行中的 daemon 进程。

```bash
websculpt daemon stop
```

**关键行为**

- 向 daemon 发送优雅停止请求，并等待进程退出
- 若进程未响应，执行强制终止并清理状态文件
- 目标进程不存在时返回"Daemon was not running"

失败时返回 `DAEMON_STOP_FAILED`（仅当进程抵抗强制终止时）。

---

### 4.3 `command`

#### `command list [<domain>]`

列出当前环境中可用的扩展命令，并标注来源（builtin / user）。

默认情况下，若当前工作目录或其祖先目录存在 `.websculpt/scope.json`，仅返回白名单内的命令；无 scope 时返回全部。使用 `--all` 可绕过 scope 过滤。

提供 `[domain]` 位置参数时，在 scope 过滤之后追加 domain 精确匹配过滤，只列出该 domain 下的命令。`--all` 只绕过 scope 过滤，不影响 domain 过滤。未知 domain 返回空列表（退出码 0），不报错。

```bash
websculpt command list [<domain>] [--all]
```

| 参数/选项 | 说明 |
|------|------|
| `[domain]` | 可选，只列出指定 domain 的命令（精确匹配） |
| `--all` | 显示全部命令，忽略 scope 白名单 |

---

#### `command domains`

列出当前可见命令集合中的全部 domain，去重并按字母序排序。

默认受 scope 约束：domain 列表从 scope 过滤后的命令集合中提取，scope 白名单中声明但无实际命令的 domain 不会出现在输出中。使用 `--all` 可绕过 scope 过滤，列出注册表中的全部 domain。

```bash
websculpt command domains [--all]
```

| 选项 | 说明 |
|------|------|
| `--all` | 显示全部 domain，忽略 scope 白名单 |

**输出**

- human：计数标题 + 逗号分隔列表（自动换行），如 `Domains (7):`
- JSON：`{ "success": true, "domains": ["bilibili", "zhihu", ...] }`

---

#### `command draft`

生成合规的命令骨架目录。

```bash
websculpt command draft <domain> <action> [options]
```

| 选项 | 说明 |
|------|------|
| `--runtime <rt>` | `node`（默认）、`browser`、`shell`、`python` |
| `--to <path>` | 输出目录（默认 `.websculpt-drafts/<domain>-<action>/`） |
| `--param <spec>` | 预声明参数（可重复），如 `name:required`、`limit:default=10` |
| `--force` | 覆盖已存在的草稿目录 |

**关键行为**

- 保留域（`command`、`config`、`skill`、`daemon`、`capture`、`scope`、`explore`、`secret`）报错 `RESERVED_DOMAIN`；目标目录已存在且无 `--force` 时报错 `ALREADY_EXISTS`
- 生成 `manifest.json`（不含 `id`/`domain`/`action`）、入口文件、`README.md`、`context.md`
- `shell`/`python` 运行时会附带 `RUNTIME_NOT_EXECUTABLE` 警告（不可执行）

> **Limitation:** 仅输出确定性模板，不做 L1-L3 校验；修改后如需预检，调用 `command validate`。

---

#### `command create`

从目录创建用户自定义命令，安装到 `~/.websculpt/commands/<domain>/<action>/`。

```bash
websculpt command create <domain> <action> --from-dir <path> [options]
```

| 选项 | 说明 |
|------|------|
| `--from-dir <path>` | 源目录路径（**必填**） |
| `--force` | 覆盖已存在的同名命令 |

**关键行为**

- 保留域报错 `RESERVED_DOMAIN`；同名命令无 `--force` 时报错 `ALREADY_EXISTS`
- 以 CLI 参数为权威，强制覆盖/注入 manifest 的 `id`/`domain`/`action`
- 执行 L1-L3 分层校验，失败阻止落盘；无 `--skip-validation` 选项

> **Limitation:** `shell` 和 `python` 运行时目前无法实际执行。

---

#### `command validate`

预检命令包合规性，只校验不落盘。

```bash
websculpt command validate --from-dir <path> [domain] [action]
```

**关键行为**

- **不带 `[domain] [action]`**：校验 manifest 自洽性 + L2 合规 + L3 契约；`id`/`domain`/`action` 缺失时发 warning（`create` 会注入）
- **带 `[domain] [action]`**：额外校验注入后的完整状态（含一致性），模拟 `create` 的落盘预览
- 浏览器命令中静态可识别的 `ctx.secrets.get("...")` 读取若未在 `manifest.secrets.required` / `optional` 声明，返回 `UNDECLARED_SECRET`；动态读取仅在运行时校验，完整边界见 [`Auth.md`](./Auth.md#_4-1-声明凭据依赖-manifest-json)
- 校验失败返回 `VALIDATION_ERROR` 及 details 列表；通过但有 warnings 时返回 `success: true` 并附带 `warnings`

---

#### `command show`

查看某个扩展命令的完整契约卡片，包含元数据、参数、运行时前置条件和资产完整性。

```bash
websculpt command show <domain> <action> [options]
```

| 选项 | 说明 |
|------|------|
| `--include-readme` | 将命令目录下的 `README.md` 原文追加到输出中 |

**输出字段**

| 字段 | 说明 |
|------|------|
| `id` / `domain` / `action` | 命令身份 |
| `description` | 命令用途 |
| `runtime` | 执行运行时 |
| `source` | 来源（`builtin` / `user`） |
| `parameters` | 完整参数契约（含 `required`、`type`、`default`、`description`） |
| `prerequisites` | 合并后的前置条件（系统级 + 命令级） |
| `secrets` | 凭据依赖声明（`required` / `optional`）；未声明时省略 |

**关键行为**

- 命令不存在时报错 `NOT_FOUND`
- `prerequisites` 自动合并运行时系统前置条件与 `manifest.prerequisites`
- 声明 `secrets` 时，文本输出增加凭据区域，按 `required` / `optional` 展示字段，空组显示 `-`；JSON 原样保留声明
- 文本参数列表展示参数类型，未声明 `type` 的参数显示为 `string`
- 凭据输出仅包含声明元数据，不读取或展示任何凭据值
- `--include-readme` 为 opt-in：默认不读取 `README.md`

---

#### `command remove`

卸载用户自定义命令，删除 `<domain>/<action>/` 目录，并在 domain 为空时自动清理父目录。

```bash
websculpt command remove <domain> <action>
```

**关键行为**

- 不能删除 builtin 命令（报错 `CANNOT_REMOVE_BUILTIN`）
- 目标命令不存在时报错 `NOT_FOUND`
- 删除后自动重建 registry index

---

#### `command export`

将当前可见的扩展命令导出为一个可移植的目录包，便于在不同 WebSculpt 安装之间共享或通过 Git 版本管理。

```bash
websculpt command export [identifiers...] --to <dir> [--force]
```

| 选项 | 说明 |
|------|------|
| `--to <dir>` | 导出目标目录（**必填**） |
| `--force` | 覆盖非空目标目录 |

| 参数（定位参数） | 说明 |
|------|------|
| `[identifiers...]` | 可选，要导出的命令标识符，可混合域和命令：`domain`（导出该域下全部命令）或 `domain/action`（导出单个命令）。省略时导出全部可见命令 |

**导出包结构**

```
<dir>/
  ├── index.json          ← commands 数组
  └── commands/
      └── <domain>/
          └── <action>/
              ├── manifest.json
              ├── command.js
              ├── README.md      （如存在）
              ├── context.md     （如存在）
              └── evidence.md    （如存在）
```

**关键行为**

- 导出以 User 覆盖 Builtin 后的最终生效视图为准（等价于 `command list --all`，不受 scope 白名单限制）
- 未匹配到任何命令时返回错误 `NO_COMMANDS_MATCHED`
- 目标目录已存在且非空，且未使用 `--force` 时返回错误 `DIRECTORY_NOT_EMPTY`；`--force` 会清空目标目录后重新写入
- 导出的命令中包含 `evidence.md` 时，结果附带 `EVIDENCE_INCLUDED` warning，提醒用户在分享前检查内容

---

#### `command import`

将导出的命令包安装到本地用户命令库。

```bash
websculpt command import --from <dir> [--force] [--dry-run]
```

| 选项 | 说明 |
|------|------|
| `--from <dir>` | 导出包目录路径（**必填**） |
| `--force` | 覆盖已存在的同名用户命令 |
| `--dry-run` | 仅校验和报告冲突，不写入任何文件，不修改 registry |

**关键行为**

- 包目录下必须存在 `commands/` 子目录，否则返回错误 `MISSING_COMMANDS_DIR`
- 如果包目录下存在 `index.json`，其 `commands` 数组必须与 `commands/` 下的实际目录完全一致，否则返回错误 `INDEX_MISMATCH`
- 如果不存在 `index.json`，import 会直接扫描 `commands/` 目录发现命令
- 导入前对所有命令执行 L1–L3 分层校验：任一命令校验不通过则整体终止，不写入任何文件，返回 `VALIDATION_ERROR` 及 per-command 错误详情
- 保留域命令（`command`、`config`、`skill`、`daemon`、`capture`、`scope`、`explore`、`secret`）在校验阶段被拒绝
- 同名用户命令已存在时：默认跳过（状态 `skipped`），`--force` 覆盖（状态 `overwritten`）
- 覆盖前先完整写入新版本，成功后才替换旧版本；提交失败时不会破坏旧版本，并会尝试恢复
- 批量导入在首个写入失败后停止：已完成命令保留实际状态，失败命令标记 `failed`，未执行命令标记 `not_attempted`；响应 `success: false`，顶层错误码仍为 `IMPORT_ERROR`，并包含完整的 `results`
- 旧版本恢复失败时，失败条目附带 `recoveryPath`，指向保留的副本
- 非 dry-run 导入成功且实际安装或覆盖了声明凭据字段的命令时，结果附带 `SECRETS_CHECK_RECOMMENDED` warning，提示运行 `websculpt secret check`；JSON 与文本输出都会展示，导入过程不会访问密码库
- `--dry-run` 模式下不执行任何写入操作，也不重建 registry index

**结果状态**

导入结果中每个命令会标记状态：

| 状态 | 说明 |
|------|------|
| `installed` | 新安装的命令 |
| `overwritten` | 使用 `--force` 覆盖的已有命令 |
| `skipped` | 已存在且未使用 `--force` 而跳过的命令 |
| `failed` | 写入失败的命令，附带 `error: { code, message }`；旧版本恢复失败时附带 `recoveryPath` |
| `not_attempted` | 因前序命令写入失败而未执行的命令 |

---

### 4.4 `explore`

管理 explore 工作区，为 Agent 的探索阶段提供文件系统真实性和 CLI 硬约束。

```bash
websculpt explore new <name> --intent <intent> [--force]
websculpt explore assess <name>
```

| 子命令 | 作用 |
|--------|------|
| `new` | 创建工作区，生成 `explore.yaml` 和 `trace.md` 模板 |
| `assess` | 审计 `trace.md` 的结构完整性和安全规则，将结果写入 `explore.yaml` |

**选项**

| 选项 | 说明 |
|------|------|
| `--intent <intent>` | `new` 必填，探索目标的描述 |
| `--force` | `new` 覆盖已存在工作区 |

**关键行为**

- `explore new` 要求名称匹配 `^[a-z0-9-]+$`，否则报错 `INVALID_EXPLORE_NAME`
- 工作区已存在且无 `--force` 时报错 `EXPLORE_ALREADY_EXISTS`
- `explore assess` 工作区不存在时报错 `NOT_FOUND`
- `trace.md` 缺失时报错 `EXPLORE_AUDIT_FAILED`
- 审计逻辑：L1（5 个强制 H2 标题）→ L2（内容非空）→ L3（关键词安全规则）→ Assessment H3 子节完整性检查

---

### 4.5 `capture`

管理命令沉淀工作区，将已验证的信息获取路径转换为可复用的扩展命令。

```bash
websculpt capture new <name> --domain <domain> --action <action> --runtime <runtime> [--force]
websculpt capture import <domain> <action> [--name <name>]
websculpt capture restore <workspace-name>
websculpt capture status <name>
websculpt capture validate <name>
websculpt capture finalize <name> [--force]
```

| 子命令 | 作用 |
|--------|------|
| `new` | 创建工作区，生成 `capture.yaml`、`evidence.md` 和 `draft/` 骨架 |
| `import` | 将已安装的命令反向导入为 capture 工作区，用于修改或维护已有命令 |
| `restore` | 从工作区的 `backup/` 恢复已安装命令到 `capture import` 时的快照 |
| `status` | 查询工作区状态，返回 6 个 artifact 的完成度、`readyToFinalize` 和 `next.action` |
| `validate` | 预检 draft 合规性，通过后写入带指纹的 `validation.json` |
| `finalize` | 安装到命令库；仅在 `status` 返回 `readyToFinalize: true` 时才可执行 |

**选项**

| 选项 | 说明 |
|------|------|
| `--domain <domain>` | `new` 必填，目标命令 domain |
| `--action <action>` | `new` 必填，目标命令 action |
| `--runtime <runtime>` | `new` 必填，`node` / `browser` / `shell` / `python` |
| `--name <name>` | `import` 可选，自定义工作区名称（默认 `<domain>-<action>-<YYMMDD>`，碰撞时自动加 `-1`、`-2` 后缀） |
| `--force` | `new` 覆盖已存在工作区；`finalize` 覆盖已有 user 命令 |

**关键行为**

- `import` 查找优先级：User > Builtin；被导入命令必须包含 `evidence.md`，否则报错 `EVIDENCE_MISSING`
- `import` 成功后会将原命令复制到工作区的 `backup/` 目录，并在 `capture.yaml` 中记录 `sourceType`（`user` 或 `builtin`）
- `restore` 根据 `sourceType` 回滚：用户命令用 `backup/` 覆盖安装目录；内置命令删除用户覆盖使其重新生效
- 工作区不存在、缺少 `sourceType` 或缺少 `backup/` 时，`restore` 分别报错 `NOT_FOUND`、`WORKSPACE_NOT_RESTORABLE`、`BACKUP_NOT_FOUND`
- `import` 成功后工作区所有 artifact 预置为 `done`，`capture status` 直接返回 `nextAction: finalize`
- 修改 imported 工作区的 draft 文件后，指纹失效，`capture status` 会让 `validation` 回退到 `blocked`，需重新执行 `validate → finalize --force`

详细的状态机与校验逻辑见 [`Capture.md`](./Capture.md)。

---

### 4.6 `skill`

#### `skill install`

将内置的 WebSculpt skills 安装到 agent 目录。

```bash
websculpt skill install [name] [options]
```

| 参数 | 说明 |
|------|------|
| `name` | 可选，指定单个 skill 名称（如 `capture`、`explore`、`scope`）；省略则安装所有内置 skills |

| 选项 | 说明 |
|------|------|
| `-g, --global` | 安装到全局 agent 目录 |
| `-a, --agents <agents>` | 指定目标 agent，逗号分隔（`claude`、`codex`、`agents`、`workbuddy`、`all`） |
| `--from <path>` | 显式指定 skill 源目录，覆盖自动检测 |
| `--lang <lang>` | 语言版本：`en`（默认）或 `zh` |
| `--force` | 覆盖已存在的安装 |

**关键行为**

- 默认 local scope，自动扫描当前目录下已存在的 agent 目录；若无则报错 `AGENT_DIRS_NOT_FOUND`
- 未提供 `--force` 时，目标已存在则跳过（`skipped`）
- 按 agent + skill 逐条报告结果（`installed` / `skipped` / `replaced`）

---

#### `skill uninstall`

从 agent 目录移除 WebSculpt skills。

```bash
websculpt skill uninstall [name] [options]
```

| 参数 | 说明 |
|------|------|
| `name` | 可选，指定单个 skill 名称（如 `capture`、`explore`、`scope`）；省略则移除所有 `websculpt-*` skills |

| 选项 | 说明 |
|------|------|
| `-g, --global` | 从全局 agent 目录卸载 |
| `-a, --agents <agents>` | 指定目标 agent |

**关键行为**

- 默认 local scope
- 按 agent + skill 逐条报告结果（`removed` / `not_found`）
- 若所有目标均报告 `not_found`，命令以 exit code 1 退出

---

#### `skill status`

查看各 agent 的 skill 安装状态。

```bash
websculpt skill status
```

**关键行为**

- 按 agent 分组，逐 skill 报告安装状态（`installed` / `not installed`）及生效范围（`local` / `global`）
- local 安装优先于 global

---

### 4.7 `scope`

管理项目级命令可见性。通过在当前目录维护 `scope.json` 白名单，控制 `command list`、`command domains` 和 CLI 帮助中显示的扩展命令。`command list <domain>` 的 domain 过滤在 scope 过滤之后执行；两个命令的 `--all` 都只绕过 scope 过滤。

```bash
websculpt scope init
websculpt scope destroy
websculpt scope show
websculpt scope add <identifier>
websculpt scope remove <identifier>
```

| 子命令 | 作用 |
|--------|------|
| `init` | 在当前目录初始化 scope（创建 `.websculpt/scope.json`） |
| `destroy` | 销毁当前目录的 scope |
| `show` | 显示当前生效的 scope 配置及白名单有效性 |
| `add` | 将命令加入白名单；`identifier` 可为 `domain/action` 或 `domain`（批量添加该域下全部命令） |
| `remove` | 将命令从白名单移除；支持 `domain/action` 或 `domain`（批量移除该域下全部命令） |

#### `scope init`

在当前目录初始化 scope。

```bash
websculpt scope init
```

**关键行为**

- 在当前目录创建 `.websculpt/scope.json`（白名单初始为空）
- 已存在时报错 `SCOPE_ALREADY_EXISTS`

---

#### `scope destroy`

销毁当前目录的 scope。

```bash
websculpt scope destroy
```

**关键行为**

- 仅删除当前目录的 `.websculpt/scope.json`，不删除祖先目录的 scope
- 不存在时报错 `NO_SCOPE_FOUND`

---

#### `scope show`

显示当前生效的 scope 配置。

```bash
websculpt scope show
```

**关键行为**

- 从当前目录向上遍历，显示最近一个 `scope.json` 的白名单及每条命令的可用状态（`valid`）
- 无 scope 时返回提示"No scope configured in this directory. All commands are visible."

---

#### `scope add <identifier>`

将命令加入当前生效的 scope 白名单。

```bash
websculpt scope add <identifier>
```

| 参数 | 说明 |
|------|------|
| `identifier` | `domain/action` 或 `domain`（批量添加该域下全部现有命令） |

**关键行为**

- 操作对象为向上遍历找到的**最近**一个 scope
- 无 scope 时报错 `NO_SCOPE_FOUND`
- 重复的命令自动去重

---

#### `scope remove <identifier>`

将命令从当前生效的 scope 白名单中移除。

```bash
websculpt scope remove <identifier>
```

| 参数 | 说明 |
|------|------|
| `identifier` | `domain/action` 或 `domain`（批量移除该域下全部命令） |

**关键行为**

- 操作对象为向上遍历找到的**最近**一个 scope
- 无 scope 时报错 `NO_SCOPE_FOUND`

---

### 4.8 `secret`

管理 KeePassXC 连接配置，并提供凭据自检与清单查询。凭据本身在 KeePassXC 客户端中录入，`secret` 不写密码库。完整契约见 [`Auth.md`](./Auth.md#_6-凭据命令与错误码参考)。

#### `secret config`

查看当前 KeePassXC 连接配置，不输出任何凭据值。

```bash
websculpt secret config
websculpt -f json secret config
```

**输出**

- human：逐行输出 `backend`、`unlock`、`database`、`keyfile`，以及可选的 `group`、`executable`；未配置时输出 `secrets: not configured` 和配置引导
- JSON：`{ "success": true, "configured": true, "config": { ... } }`；未配置时为 `{ "success": true, "configured": false }`

---

#### `secret config set`

首次写入或增量更新 `~/.websculpt/config.json` 中的 `secrets` 配置。写入始终使用绝对路径。

```bash
# 首次配置
websculpt secret config set --database ~/vault/websculpt.kdbx --keyfile ~/vault/websculpt.keyx

# 后续调整（假设已有配置）
websculpt secret config set --group WebSculpt
websculpt secret config set --clear-group
websculpt secret config set --clear-executable --no-verify   # 清除后回退 PATH；PATH 中无 CLI 时跳过验证

# 先保存、稍后验证
websculpt secret config set --database ~/vault/websculpt.kdbx --keyfile ~/vault/websculpt.keyx --no-verify
```

| 参数 | 说明 |
|------|------|
| `--database <path>` | `.kdbx` 路径；首次配置必填 |
| `--keyfile <path>` | `.keyx` 路径；首次配置必填 |
| `--group <name>` | 可选分组名；与 `--clear-group` 互斥 |
| `--executable <path>` | `keepassxc-cli` 路径；与 `--clear-executable` 互斥 |
| `--clear-group` | 移除已保存的 `group` |
| `--clear-executable` | 移除已保存的 `executable`，并跳过本次自动探测 |
| `--no-verify` | 跳过落盘前的文件检查与 KeePassXC 解锁验证 |

**关键行为**

- 首次配置补齐 `backend: "keepassxc"`、`unlock: "keyfile"`，文件缺失时初始化 `"version": "1"`；已有配置时只合并本次传入的字段（自动探测到的 `executable` 除外）。
- `--database`、`--keyfile`、`--executable` 支持 `~` 与相对路径，写入前转换为绝对路径；保留 `secrets` 以外的其他配置字段。
- 未指定 `--executable` 且配置中也没有时，先探测 `PATH`，再按平台检查常见安装位置：Windows 为 Program Files、Program Files (x86)、`%LOCALAPPDATA%\Programs` 下的 KeePassXC 目录；macOS 为 `/Applications/KeePassXC.app/Contents/MacOS`、`/opt/homebrew/bin`、`/usr/local/bin`；Linux 为 `/usr/bin`、`/usr/local/bin`、`/snap/bin`。成功时结果包含 `detectedExecutable`。
- 默认会检查文件可读性，并执行 KeePassXC 解锁验证（仅用 keyfile 解锁；配置了分组时验证该分组存在）；失败时返回 `SECRETS_UNAVAILABLE`，且不修改原文件。
- `--clear-executable` 移除后配置回退到 `PATH`；若 `PATH` 中找不到 `keepassxc-cli`，默认解锁验证会失败且不写入，可配合 `--no-verify`。
- `--no-verify` 仅校验参数、合并后结构和路径格式后写入，结果标记 `verified: false`；自动探测仍会执行。
- 参数互斥、损坏的配置或写入失败都会拒绝执行，不留下部分写入的配置。

---

#### `secret config clear`

幂等移除 `secrets` 字段并保留其他配置；原本未配置时也返回成功。只要求原文件是合法 JSON 对象，结构非法的 `secrets` 也可直接清除；损坏的 JSON 返回 `SECRETS_UNAVAILABLE` 且不改文件。

```bash
websculpt secret config clear
```

---

#### `secret list`

列出密码库中已录入的 domain 及其字段名，不输出任何字段值。默认输出人类可读文本，`-f json` 输出结构化结果。

```bash
websculpt secret list
websculpt -f json secret list
```

**输出**

- human：每个 domain 一行，形如 `<domain>: <field-names>`
- JSON：`{ "success": true, "backend": "keepassxc", "entries": [{ "domain": "github", "fields": ["username", "password", "totp"] }] }`

结果按 domain 字典序排列，字段按 `username`、`password`、`totp` 固定顺序输出。

---

#### `secret check [domain]`

验证凭据后端是否可用，并核对生效命令声明的 `secrets.required` 字段。

```bash
websculpt secret check
websculpt secret check github
```

| 参数 | 说明 |
|------|------|
| `[domain]` | 可选，只检查指定 domain 的唯一同名记录及已声明必填字段 |

**检查范围**

- 省略 `domain` 时检查完整生效注册表，**不受**当前项目 scope 过滤；检查范围与输出契约见 [`Auth.md`](./Auth.md#_6-凭据命令与错误码参考)。
- 指定 `domain` 时检查密码库中唯一同名记录；若有生效命令为该 domain 声明必填字段，同时校验这些字段。

**关键行为**

- 缺少某个 domain 的记录或必填字段时，继续核对其他 domain，最终返回 `SECRET_NOT_FOUND`；`results` 保留逐 domain 状态，缺失时带 `missing` 字段列表。
- 密码库不可用（未配置、`secrets` 配置非法、缺少 `keepassxc-cli`、`.kdbx` / `.keyx` 无法读取或解锁失败）时停止检查并返回 `SECRETS_UNAVAILABLE`。
- 生效命令包含非法的 `secrets` 声明（非法字段、重复声明或错误结构）时返回 `VALIDATION_ERROR`，并指出对应命令；指定 `domain` 时只校验该 domain 的声明。
- 仅在全部检查通过时返回 `success: true`；`optional` 字段缺失不导致失败。

---

## 5. 使用示例

### 5.1 调用一个 builtin 命令

```bash
websculpt github get-trending
```

### 5.2 查看帮助

使用 `--help` 查看全局帮助或指定命令的帮助。

```bash
websculpt --help
websculpt github --help
websculpt github get-trending --help
```

---

### 5.3 创建扩展命令：两条路径对比

以创建 `mysite fetch` 命令为例。两条路径最终都安装到 `~/.websculpt/commands/mysite/fetch/`，命令包结构完全一致。

**路径 A：直接创建（`command` 系列）**

适合人工编写或已知明确需求的场景。

```bash
# 1. 生成骨架
websculpt command draft mysite fetch --runtime browser --param url:required

# 2. 编辑 .websculpt-drafts/mysite-fetch/ 下的业务逻辑

# 3. 预检并安装
websculpt command validate --from-dir .websculpt-drafts/mysite-fetch/ mysite fetch
websculpt command create mysite fetch --from-dir .websculpt-drafts/mysite-fetch/
```

**路径 B：沉淀工作流（`capture` 系列）**

适合 Agent 驱动，要求记录探索证据并通过状态机逐步推进。

```bash
# 1. 创建工作区
websculpt capture new mysite-fetch --domain mysite --action fetch --runtime browser

# 2. 状态驱动循环：按 capture status 返回的 next.action 逐步推进
websculpt capture status mysite-fetch   # → fill-evidence
# 编辑 evidence.md
websculpt capture status mysite-fetch   # → fill-command
# 编辑 draft/command.js
# ... 继续按 status 推进直到 finalize

# 3. 校验并安装
websculpt capture validate mysite-fetch
websculpt capture finalize mysite-fetch
```

**路径 C：反向导入（`capture import`）**

适合修改或维护已有命令。从命令库反向重建 capture 工作区，保留原始 `evidence.md`，draft 文件预填充为当前安装版本。

```bash
# 1. 反向导入
websculpt capture import mysite fetch --name mysite-maintain

# 2. 修改 draft/ 文件...

# 3. 校验并安装（修改后需重新校验）
websculpt capture status mysite-maintain    # → validate（如果 draft 被修改过）
websculpt capture validate mysite-maintain
websculpt capture finalize mysite-maintain --force

# 4. 若修复失败，回滚到导入时的快照
websculpt capture restore mysite-maintain
```

### 5.4 调用与卸载

```bash
# 调用
websculpt mysite fetch --url https://example.com

# 查看全部已安装命令
websculpt command list

# 卸载
websculpt command remove mysite fetch
```

## 6. 日志规则

扩展命令执行结果追加写入 `~/.websculpt/log.jsonl`，Meta 命令不写。目前无自动清理或轮转机制。
