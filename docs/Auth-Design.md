# WebSculpt 认证实现设计决策

::: info 文档状态
本文记录认证与凭据能力的已拍板实现决策。账密自动登录、人工登录等待（`--wait`）、`ctx.clearDomainStorage()`、`logout`、双通道取消与会话生命周期均已实现；真实浏览器存储清理与受控站点验收记录见 7.10、7.11，真实终端 `Ctrl+C` 双段验收已完成（7.12，第二次按键分支的验证方式见该节）。面向用户和 AI Agent 的命令契约见 [`Auth.md`](./Auth.md)；本文面向实现者，解释决策背景、运行时边界和关键场景选择。
:::

## 1. 目标与非目标

第一版的目标是：在**可信本地命令**的前提下，复用浏览器会话，为账密平台提供自动登录，并防止凭据因普通返回值、异常或日志而意外进入 CLI 输出与 AI 上下文。

第一版明确不做：

- 防御恶意命令的凭据沙箱；
- KDBX / Argon2 / TOTP 的 npm 实现路线；
- 常驻解锁服务或 daemon 全局明文凭据缓存；
- KeePassXC 数据库的创建、编辑等写入能力；
- 系统密码管理器、Bitwarden、1Password 等其他后端；
- 单平台多账号切换；
- 对所有页签、所有存储介质的数据擦除保证。

## 2. 执行背景

CLI 与 daemon 是两个进程。CLI 负责接收命令和输出结果，daemon 负责连接现有浏览器并执行 `browser` 运行时命令。

账密登录的数据路径为：

```text
用户 / AI Agent
    │
    ▼
CLI ──不含凭据的本地 IPC──► daemon
                              │
                              ▼
                         平台登录命令
                              │ ctx.secrets.get()
                              ▼
                       keepassxc-cli 子进程
                              │
                              ▼
                       .kdbx + .keyx
```

`keepassxc-cli` 在短期子进程中解锁整个密码库，daemon 只接收当前命令需要的字段。密码随后由平台命令填入网页。无论使用官方 CLI 还是 npm 库，所选账号的明文密码最终都会进入登录命令；官方 CLI 方案缩小的是**整个密码库被解密的位置范围**，不是消除明文密码本身。

## 3. 决策总表

| 编号 | 决策 | 结论 |
| :--- | :--- | :--- |
| D01 | 安全边界 | 可信命令 + 防误泄露，不做恶意命令沙箱 |
| D02 | KeePassXC 启用范围 | 仅账密凭据读取与 `secret` 命令按需启用 |
| D03 | KDBX 读取实现 | 使用官方 `keepassxc-cli`，不引入 KDBX / Argon2 / TOTP npm 依赖 |
| D04 | 凭据进程与缓存 | daemon 内读取，不经 CLI IPC；仅单次命令缓存 |
| D05 | 输出脱敏 | 覆盖自身结构化输出与日志，不承诺阻止主动外泄 |
| D06 | 错误扩展字段 | 按错误码白名单传递，不透传任意 Error 属性 |
| D07 | 前台等待与取消 | 默认 120 秒；登录页直接关闭；同域认证写操作串行 |
| D08 | `logout` 清理目标 | 确保平台登录态失效，不承诺所有页签的数据擦除 |
| D09 | 配置规则 | 严格解析；绝对路径或 `~`；允许显式配置 CLI 路径 |
| D10 | 记录与字段规则 | 字段白名单、分组内精确匹配、重名冲突 |
| D11 | 登录态检测 | 无明确证据不得把异常判成未登录，不隐式自动登录 |

## 4. 已拍板决策

### D01：可信命令与防误泄露

**背景**：扩展命令是在 daemon 同进程执行的 JavaScript，并可使用 Node.js 内置模块。命令拿到密码后，技术上可以打印、写文件或发送到网络。输出脱敏无法把这些行为全部封锁。

**决策**：

- 第一版把命令视为可信本地代码，导入第三方命令与安装本地程序采用相同的信任前提。
- 运行时负责声明式读取、短期持有和结构化出口脱敏。
- 文档不得宣称命令运行在密码沙箱中，也不得承诺防御主动恶意外泄。
- 命令编写规范禁止打印、返回、抛出或持久化凭据。

### D02：KeePassXC 完全按需启用

**背景**：免登录、SSO、扫码和已有有效会话均不需要密码库。若 daemon 启动时强制初始化 KeePassXC，会让无关平台也依赖密码库环境。

**决策**：

- KeePassXC 不是 WebSculpt 或 daemon 的全局前置条件。
- `auth-status`、`logout`、SSO、Magic Link、扫码登录均不触发 KeePassXC。
- 账密 `login` 必须先检测登录态；已登录时直接成功，不读取密码库。
- 仅首次 `ctx.secrets.get()` 以及 `websculpt secret list/check` 触发后端初始化和 CLI 调用。
- 只有实际读取凭据时，缺少配置或 CLI 才返回 `SECRETS_UNAVAILABLE`。
- KeePassXC 桌面程序无需保持运行；它仍用于创建和维护密码库，CLI 是运行时读取依赖。

### D03：使用官方 `keepassxc-cli`

**背景**：npm 库可以提供结构化 API 并消除运行时 CLI 依赖，但会把整个密码库解密到 WebSculpt 进程，并引入格式、密钥派生和 TOTP 兼容责任。

**决策**：

- 使用 KeePassXC 自带的 `keepassxc-cli`，通过 `spawn` / `execFile` 参数数组调用，`shell: false`。
- 不引入 `kdbxweb`、`kdbx-wasm`、`hash-wasm`、`otpauth`、`otplib` 等 KDBX、Argon2 或 TOTP 依赖。
- 使用 CLI 的 keyfile-only 解锁、按字段读取和原生 TOTP 能力，不自行实现 TOTP。
- 默认从 `PATH` 查找 CLI；允许通过 `secrets.executable` 显式指定路径。
- 所有进程调用、输出解析、版本差异和错误映射集中在单一 backend adapter 内，平台命令不得直接启动 KeePassXC。
- 不使用长期交互式 KeePassXC shell；一次命令需要读取的字段在一次凭据加载流程中完成。

**选型时评估过的替代方案（2026-12-05）**：

| 方案 | 当时结论 |
| :--- | :--- |
| `kdbxweb` | KeeWeb 使用的成熟基础库，但 npm 最新版停留在 2021 年，KDBX4 Argon2 需要调用者补齐 |
| `@keenext/kdbxweb` | 活跃维护并修复多项兼容问题，但还需 DOM、Argon2、TOTP 组件；分支和 KeeNext 仍较新 |
| `kdbx-wasm` | 零依赖且支持 keyfile-only 所需格式，但仅支持 KDBX4，项目较新，Node 解密为同步路径，TOTP 仍需另配 |
| `@hazae41/kdbx` | API 较底层，现有文档不足以确认 KeePassXC keyfile 与条目兼容成本 |
| `@varlock/keepass-plugin` | 有文件与 CLI 双模式的参考价值，但属于 Varlock 插件，不是通用嵌入 API |

若未来重新选择 npm 路线，必须重新评估整个密码库在 daemon 内解密、KDF 阻塞和 KeePassXC TOTP 兼容，不得只替换读取函数。

### D04：daemon 读取凭据，仅单次命令缓存

**背景**：浏览器命令实际运行在 daemon。若 CLI 先读取密码再转发，会扩大明文传播路径；若 daemon 长期缓存，会使一次解锁变成长期明文持有。

**决策**：

- 浏览器命令的凭据在 daemon 内读取，CLI 不接触密码。
- CLI 与 daemon 的 IPC 只传命令、参数和非敏感配置，不传密码、TOTP 或密码库内容。
- daemon 每次命令执行时读取配置，配置变更无需重启 daemon。
- 凭据缓存挂在单次命令的 `ctx` 上，首次读取时加载当前 domain 和已声明字段。
- 同一次命令内重复读取相同字段复用结果，不重复启动子进程。
- TOTP 在命令实际请求时由 KeePassXC 生成，不做跨命令缓存。
- 命令结束后丢弃凭据引用，不为后续命令保留已解锁数据库或明文凭据。
- 不承诺 JavaScript 字符串的物理内存擦除，只承诺不主动长期缓存。

### D05：结构化出口统一脱敏

**背景**：密码可能通过返回值、异常、`log.jsonl`、`daemon.log` 或 CLI 原始 stderr 泄露。仅清理最终 stdout 不足以保护后续读取日志的 AI。

**决策**：

- 对本次实际读取的 `password`、`totp` 值执行精确替换，同时辅助识别明显的秘密字段名。
- 命令 `data` 在脱敏前先转换为跨 IPC 的 JSON 结构，因此类实例的公开字段与 `toJSON()` 结果同样在脱敏范围内。
- 覆盖扩展命令的 `data`、`error`、执行日志、daemon 错误日志和 backend adapter 的错误输出。
- `username` 按用户契约保留，不作为秘密脱敏。
- KeePassXC 原始 stdout/stderr 不直接进入 AI 上下文；只输出 adapter 归一化并脱敏后的诊断。
- 接受短 TOTP 值替换可能误伤结果中相同六位数字的次要风险。
- 脱敏是防误泄露措施，不是对命令 `console.log`、写文件、编码转换或网络外发的完整防御。
- 命令自行创建、脱离本次执行上下文的异步任务若触发 daemon 进程级 `unhandledRejection` / `uncaughtException`，不经过执行级 redactor；这属于 D01 信任边界，不作为可防御泄露路径。

### D06：结构化错误只传白名单字段

**背景**：`MANUAL_LOGIN_REQUIRED` 需要把 `loginUrl` 和 `reason` 从 daemon 传回 CLI，但任意透传 Error 属性会扩大泄密面。

**决策**：

- IPC 与最终执行结果必须保留错误扩展字段，不得在中间层丢成只有 `code/message`。
- `MANUAL_LOGIN_REQUIRED` 仅允许 `loginUrl`、`reason`。
- `SECRET_NOT_FOUND` 仅允许安全的 `domain`、`field` 等定位信息，不允许字段值。
- `SECRETS_UNAVAILABLE` 仅允许经过脱敏的环境诊断。
- 其他错误默认仍只有 `code/message`；新增扩展字段必须显式加入白名单。
- 密码库可解锁后的缺记录、重名或必填字段缺失返回 `SECRET_NOT_FOUND`；配置、CLI、文件、解锁、超时和非预期输出问题返回 `SECRETS_UNAVAILABLE`。

### D07：`--wait`、取消与认证并发

**背景**：CLI 等待 daemon、daemon 等待网页状态。若 `Ctrl+C` 只终止 CLI，可能留下后台等待和登录页签。

**决策**：

- `login --wait` 默认等待 120 秒，不提供无限等待，仍受 daemon 总命令超时约束。
- 扫码成功、超时、用户取消和手动关闭页签均结束等待。
- 登录专用页签在所有退出路径直接关闭，不回到普通页面池。
- 同一 domain 的 `login` 与 `logout` 串行执行；`auth-status` 保持只读。
- 第一次 `Ctrl+C` 执行协作取消：停止等待、回收页签，并返回 `MANUAL_LOGIN_REQUIRED`、`reason: "aborted"`。
- 协作取消的 CLI 进程退出码为 `130`；第二次 `Ctrl+C` 允许立即强制退出。
- 超时和手动关页分别使用 `reason: "timeout"`、`reason: "page_closed"`。

实现补充（2026-12-05）：

- `wait` 是 manifest 中 `type: "boolean"` 的无值参数；省略时进入 handler 的值为 `"false"`。
- executor 按 queued、preparing、handler、cleanup、settled 记录取消阶段。协作取消与断连使用独立通道，统一映射为 `MANUAL_LOGIN_REQUIRED`（aborted）/ `COMMAND_CANCELLED` / `CLIENT_DISCONNECTED`；已结算的业务异常不会被 signal 状态覆盖。
- 第一次 `Ctrl+C` 在同一连接上发送 `cancel` 并继续等待结构化结果；显式取消后，客户端不再向新 daemon 重放请求，daemon 的 stale-connection 重试也会停止。第二次 `Ctrl+C` 直接以 130 退出，socket 断开触发 daemon 的断连通道。
- 认证页关闭使用 5 秒上限与剩余总 deadline 的较小值；close 拒绝或挂起会返回清理错误或记录脱敏日志，但不会无限持有 active session 与同域锁。

### D08：`logout` 以登录态失效为目标

**背景**：Cookie 按域名保存，localStorage 按 origin 保存，sessionStorage 还按页签隔离。单个域名参数不能自然等价于所有存储的彻底擦除。

**决策**：

- 执行平台服务端注销，并清理明确属于本平台的 Cookie 和可定位的本地存储。
- 核心验收是本平台登录态失效，其他平台与共享主账号不受影响。
- 不承诺清除用户所有既有页签中的全部 sessionStorage，不把 `logout` 描述为绝对数据擦除。
- Cookie domain 与 storage origin 在实现中分别处理，不能假设二者是同一种匹配规则。
- YouTube 等共享主账号的平台不得登出或清理 Google 等共享会话。

实现补充（2026-12-05）：

- Cookie 按传入 domain 字符串精确清理；host-only `github.com` 与 `.github.com` 是两个独立目标，不做去点合并或后缀匹配。
- localStorage 使用 **page-level** CDP session 的 `Storage.clearDataForOrigin`，`storageTypes` 仅传 `local_storage`。Chrome 158 实测 browser-level session 对该命令返回 `Internal error`，因此采用 page-level session（见 7.10）。
- sessionStorage 在同一个 `page.evaluate` 任务中检查 `location.protocol` 与 `location.hostname` 后清理；导航到对照站不会误清。
- `login` 与 `logout` 共用 `auth-write:<domain>` 队列 key；普通命令与不同 domain 不进入该锁。

### D09：严格配置与统一路径

**背景**：CLI 与 daemon 工作目录可能不同；配置损坏若被当成空配置，会产生误导性的“未配置”错误。

**决策**：

- `secrets` 配置严格解析，损坏或类型错误不得静默回退为空配置。
- 配置不可用归入 `SECRETS_UNAVAILABLE`，诊断中不得包含凭据内容。
- `database`、`keyfile` 支持绝对路径与 `~`；第一版拒绝相对路径，避免 CLI 与 daemon 解释不一致。
- `secrets.executable` 为可选 CLI 绝对路径；省略时从 `PATH` 查找。
- `backend` 第一版仅接受 `keepassxc`，`unlock` 仅接受 `keyfile`。

### D10：记录、字段与 `secret check` 规则

**决策**：

- `secrets.required` / `secrets.optional` 仅允许 `username`、`password`、`totp`，同一字段不得重复出现在两组中。
- 未声明 `secrets` 时不注入 `ctx.secrets`；未声明字段不可读取。
- `required` 缺记录、重名或字段为空即 `SECRET_NOT_FOUND`；`optional` 缺失返回 `undefined`。
- 只在根目录或配置的 `group` 的直接子项中查找，不递归搜索其他分组。
- domain 与记录标题采用精确匹配，不做大小写折叠或模糊匹配；同目录重名属于冲突。
- `secret check` 检查完整有效命令注册表，不受项目 scope 过滤影响；User 覆盖 Builtin 后只检查生效命令。
- 省略 domain 时，按 domain 合并所有生效命令的 `required` 字段；指定 domain 时检查唯一同名记录及已声明必填字段。
- `secret list/check` 只输出 domain、字段名和状态，不输出字段值。

### D11：登录态检测与自动登录边界

**决策**：

- `auth-status` 只有在明确登录跳转、401 或平台等价证据下才返回 `loggedIn: false`。
- 网络错误、页面结构变化和检测失败必须报错，不得误判为未登录并触发重复登录。
- 业务命令返回 `AUTH_REQUIRED` / `AUTH_EXPIRED` 后，由调用者显式执行 `<domain>/login`；运行时不隐式自动登录。
- `AUTH_EXPIRED` 仅在平台能够区分会话过期时使用，否则使用 `AUTH_REQUIRED`，不为此持久化额外历史状态。

## 5. 关键场景触发表

| 场景 | 是否调用 `keepassxc-cli` | 预期行为 |
| :--- | :--- | :--- |
| 命令未声明 `secrets` | 否 | 不注入 `ctx.secrets` |
| 任意平台 `auth-status` | 否 | 只读检测；异常不冒充未登录 |
| `login` 检测已登录 | 否 | 直接返回 `loggedIn: true` |
| SSO 一键登录 | 否 | 复用浏览器主账号 |
| Magic Link | 否 | 优先 SSO，否则进入人工登录契约 |
| 扫码 `login` 不带 `--wait` | 否 | 返回 `MANUAL_LOGIN_REQUIRED` 与 `loginUrl`，回收页签 |
| 扫码 `login --wait` | 否 | 前台轮询，结束路径统一回收页签 |
| 账密登录且尚未登录 | **是，首次 `get()` 时** | 只读当前 domain 的已声明字段 |
| 账密登录请求 TOTP | **是，按需** | 使用 KeePassXC 原生 TOTP 生成 |
| optional TOTP 未配置 | 可读取其他字段 | `get("totp")` 返回 `undefined`，后续由平台命令判断 |
| required 字段或记录缺失 | 是，尝试读取 | 返回 `SECRET_NOT_FOUND` |
| 记录重名 | 是，尝试读取 | 返回 `SECRET_NOT_FOUND`，不任意选择一条 |
| 未配置 backend、CLI 不存在或无法解锁 | 是，尝试初始化 | 返回 `SECRETS_UNAVAILABLE`，不影响无关平台 |
| `logout` | 否 | 服务端注销并清理本平台会话 |
| `secret list/check` | **是** | CLI 进程直接调用 adapter，不经过浏览器 daemon |
| 修改 `secrets` 配置 | 下一次需要时生效 | 不要求重启 daemon |
| 业务命令返回 `AUTH_REQUIRED` | 否 | 等待调用者显式执行 `login` |
| `--wait` 中第一次 `Ctrl+C` | 否 | 协作取消，`reason: "aborted"`，退出码 130 |

## 6. KeePassXC 子进程约束

实现 adapter 时必须遵守：

- 使用参数数组，不拼接 shell 命令，不把密码放入命令行参数。
- keyfile-only 模式显式禁用密码 key，禁止等待交互式主密码输入。
- 子进程必须有超时、stdout/stderr 大小上限和取消终止逻辑。
- 非预期退出码、输出格式或版本行为归类为 backend 不可用，不能误报成“记录不存在”。
- 原始输出只能留在 adapter 内部；日志与异常只保留归一化、脱敏后的信息。
- `secret list/check` 与 daemon 复用同一 adapter 语义，但分别在自己的进程中实例化，不共享明文缓存。
- `show -a` 以行分隔返回属性，无法可靠表示含换行的属性值；adapter 检测到行数多于请求字段时归类为 `SECRETS_UNAVAILABLE`，不静默截断密码。

## 7. KeePassXC 可行性实验记录（2026-12-05）

### 7.1 实验范围与环境

实验只验证最可能推翻官方 CLI 选型的底层能力，不验证尚未实现的 WebSculpt 集成。全部使用专用测试库、假用户名、假密码和公开测试 TOTP 密钥，未读取真实账号凭据。

- 操作系统：Windows，通过 Git Bash 执行命令。
- KeePassXC：`2.8.0`，`keepassxc` 与 `keepassxc-cli` 均可从 `PATH` 找到。
- 测试资产：`.tmp/auth-experiment/`，仅用于本地实验，不属于产品实现。
- 测试库：`.kdbx` 仅使用 `.keyx` 解锁，从未设置主密码。

### 7.2 已执行验证与结果

| 验证项 | 实际操作 | 结果与结论 |
| :--- | :--- | :--- |
| keyfile-only 建库 | `keepassxc-cli db-create --set-key-file <keyx> --decryption-time 100 <kdbx>` | 成功；未出现主密码、Windows PIN 或桌面确认。该版本的解密时间参数下限为 100ms |
| 创建分组与条目 | 使用 `mkdir` 和 `add --generate` 创建 `WebSculpt/github` 假条目 | 成功；全程非交互 |
| 读取用户名与密码 | `show -q -k <keyx> --no-password -a username -a password <kdbx> WebSculpt/github` | 成功按声明顺序逐行返回两个字段，无需主密码 |
| 省略 `--no-password` | 仅提供 keyfile，并将 stdin 置为无输入 | 立即失败；实现必须显式禁用密码 key，不能依赖数据库未设主密码而隐式跳过 |
| TOTP 生成 | 导入带公开 `otpauth://` 配置的条目，执行 `show ... -a username -a password -t` | 成功依次返回用户名、假密码和当前六位验证码，无需额外 TOTP 依赖 |
| 桌面程序独立性 | 确认不存在 `keepassxc.exe` 进程后执行读取 | 成功；CLI 不依赖 KeePassXC 桌面程序已打开或已解锁 |
| Windows 锁屏读取 | 后台延迟执行只读 `username` 的 CLI 命令，用户在执行期间保持 `Win+L` 锁屏 | 成功返回假用户名；锁屏不阻断 keyfile-only 凭据读取，也不需要重新输入 PIN |
| 缺记录 | 对不存在的条目执行 `show` | 退出码 1，并返回找不到条目的诊断；可在解锁成功后归类为缺记录 |
| 错误或缺失 keyfile | 使用另一测试库的 keyfile、不存在的 keyfile 路径分别读取 | 均失败；静默模式下仅观察到退出码 1，适配器仍需文件预检和完整错误映射 |
| 同组同名条目 | 在同一分组再次 `add` 同名条目 | KeePassXC 拒绝创建；正常 CLI 流程不会产生同组重名，但 adapter 仍保留冲突防御 |

锁屏实验第一次执行时电脑并未处于锁屏状态，不计入结论；第二次由用户确认整个探针期间处于锁屏状态，结果通过。

### 7.3 实验已经排除的风险

- 官方 CLI 无法非交互读取 keyfile-only 数据库。
- 每次读取都必须启动并手动解锁 KeePassXC 桌面程序。
- TOTP 必须额外引入 npm 库才能生成。
- Windows 锁屏必然阻止后台凭据读取。
- 省略主密码参数也能可靠跳过交互提示。

这些结果支持继续使用官方 `keepassxc-cli`，不需要为了上述问题重新打开 npm KDBX 选型。

### 7.4 实验结论边界

本次结果**不等于完整自动登录已经验证**，也不代表所有 KeePassXC 环境均已覆盖：

- 只验证了 Windows + KeePassXC 2.8.0，未验证其他版本、macOS 或 Linux。
- 只验证了新建的 keyfile-only 专用库，未验证受主密码保护的现有数据库；后者不能通过 `--no-password` 免密读取。
- 建库最初使用 CLI；图形界面的空主密码 + keyfile 建库流程随后由 7.8 验证。
- 锁屏验证最初只覆盖凭据读取；锁屏下的 Chrome / CDP 浏览器自动化由 7.7 单独验证通过。
- 未验证关机重启、睡眠、休眠后的完整恢复流程。
- 未验证 `ctx.secrets`、daemon adapter、脱敏、`secret list/check` 等产品实现（该条为实验当时的结论，随后由 7.5 输出契约复核与 7.6 受控链路验收覆盖）。
- 当时未使用真实网站验证账号密码填写、TOTP 提交、CAPTCHA 或其他风控分支；随后由 7.9 覆盖真实站点账密与 CAPTCHA 分支，真实站点 TOTP 仍未覆盖。

因此，后续高价值实验应针对可能改变自动化承诺的风险，而不是重复证明常规调用链：优先验证锁屏下浏览器自动化，以及一个真实网站的账密 + TOTP 登录。

### 7.5 实现前补充复核（2026-12-05）

在编写 adapter 与执行链路的代码前，使用专用 keyfile-only 测试库补充复核了输出契约：

| 验证项 | 实际操作 | 结果与结论 |
| :--- | :--- | :--- |
| 默认 `show` 摘要与 TOTP | 对含 `otp` 属性的条目分别执行默认 `show` 与 `show --all` | 默认摘要不含 `otp`；`show --all` 输出 `otp: otpauth://...`。字段识别必须依赖 `--all`，不能从默认摘要猜测 |
| TOTP 生成 | `show ... -t` | 返回当前 6 位验证码，退出码 0；不需要额外 TOTP 依赖 |
| 不存在的 `otp` 属性 | 对无 TOTP 条目执行 `show -a otp` | 退出码 1，提示未知属性；adapter 因此先用 `--all` 判断是否存在 TOTP 配置 |
| 空静态字段 | 创建空密码条目后执行 `show -a username -a password` | 输出两行，第二行为空行（Windows 下为 CRLF）。解析必须按位置保留空行并去除 `\r` |
| 带 TOTP 的静态字段顺序 | `show -a username -a password` | 按 `-a` 参数顺序逐行返回，可用于按声明顺序读取 |
| 错误分类 | 缺条目、错误 keyfile、缺失 keyfile、缺失数据库 | 均以退出码 1 失败。adapter 必须先成功 `ls` 证明数据库可解锁，再把之后的 `show` 失败归类为不可用，而不是缺记录 |

需要人工配合的两项随后已覆盖：Windows 锁屏下的浏览器自动化见 7.7，KeePassXC 图形界面建库见 7.8。

### 7.6 受控登录页端到端验收（2026-12-05）

使用编译后的 `dist` 执行真实链路 `node dist/cli/index.js → daemon → browser handler`。脚本位于 `tests/e2e/manual/run-secret-login-acceptance.mjs`，可复核命令：

```bash
npm run build
node tests/e2e/manual/run-secret-login-acceptance.mjs
```

环境：Windows 11、Node.js 22、KeePassXC 2.8.0（`keepassxc-cli` 在 PATH）。9222 未被占用时脚本自启 headless Chrome 并在结束时关闭。测试库、keyfile、假账号和密码均在运行时生成于隔离的临时 HOME；密码随机生成，TOTP 使用公开 RFC 测试密钥，未使用任何真实凭据。

结果：34 项检查全部通过。

- 账密 + 可选 TOTP 登录成功，登录页签在结束后关闭（0 残留）。
- 第二次登录在移走 keyfile 后仍成功，且只访问 `/whoami`，证明已登录时不读取密码库。
- 未声明 `secrets` 的命令在配置损坏且 keyfile 缺失时仍正常执行。
- 同域两个并发 login 仅产生 1 次表单提交，后一个在前一个完成约 2.9 秒后才开始。
- CLI stdout/stderr、`log.jsonl` 与 `daemon.log` 均不含随机密码、TOTP 或 `otpauth://` URI。

未覆盖：真实第三方网站账密 + TOTP 登录（需要用户真实账号）；复用既有 9222 浏览器的分支（本次端口空闲，脚本走自启分支）；macOS/Linux。

### 7.7 Windows 锁屏下浏览器自动化验证（2026-12-05）

方法：使用独立 `--user-data-dir` 启动 Chrome 158 并开启 CDP（`127.0.0.1:9333`），启动本地登录页；通过 `rundll32 user32.dll,LockWorkStation` 触发锁屏，并以 `LogonUI.exe` 进程确认进入锁屏状态；随后在锁屏期间通过 CDP 完成页面导航、填写、提交与登录态检测。

结果：成功。锁屏确认后填写并提交耗时约 234 ms，提交返回 `ok`，`/whoami` 返回 `loggedIn: true`。脚本位于 `tests/e2e/manual/run-lock-screen-probe.mjs`，结果写入运行时的 `.tmp/lock-screen-result.json`，不写入任何真实凭据。

边界：仅验证 Windows 11 + Chrome 158 + 本地受控页面；未覆盖其他浏览器、其他操作系统、锁屏下的真实网站风控分支。该验证在自动登录运行时代码完成后补做（与任务 1.1 原计划顺序不同），未发现核心能力不成立。

### 7.8 KeePassXC 图形界面建库验证（2026-12-05）

方法：在 KeePassXC 2.8.0 图形界面中新建数据库，Database Credentials 页不填写主密码，通过 “Add additional protection…” 添加随机生成的密钥文件，保存为 `.kdbx`；随后创建分组 `WebSculpt` 与记录 `github`，填入假用户名和假密码。

结果：`keepassxc-cli ls -q -k <keyx> --no-password <kdbx>` 列出 `WebSculpt/`（退出码 0）；`show -q -k <keyx> --no-password -a username -a password` 按顺序返回假用户名和密码（退出码 0）；省略 keyfile 的调用立即失败（退出码 1），未出现主密码交互提示。

结论：图形界面按“空主密码 + 仅密钥文件”创建的数据库可被 CLI 非交互读取，与 CLI 建库行为一致。测试库位于 `.tmp/gui-vault/`，仅含假凭据，未进入仓库。未验证其他 KeePassXC 版本的 GUI 文案或流程差异。

### 7.9 真实网站账密登录验证（2026-12-05）

站点：Hacker News（`news.ycombinator.com`），仅账号密码，不支持 TOTP。使用用户的真实浏览器（Chrome 158.0.8127.108，CDP `127.0.0.1:9222`）、真实账号与 keyfile-only 测试库，执行真实链路 `websculpt hackernews login`。

结果：首次登录从密码库读取账密并提交，成功建立会话；移走 keyfile 后再次执行 login，仍成功且返回 `via: "existing-session"`，未读取密码库；登录页签执行后关闭（0 残留）；CLI 输出、`log.jsonl`、`daemon.log` 均不含密码。

风控分支：同一账号在全新 headless Chrome 配置中提交账密时，HN 返回 “Validation required.” 并嵌入 Google reCAPTCHA，登录未完成；运行时不尝试绕过 CAPTCHA，命令返回失败而不会误报成功。复用用户的受信任浏览器后未触发 CAPTCHA。

边界：HN 不支持 TOTP，因此本次只覆盖真实站点的账密路径，真实站点 TOTP 仍未验证。环境还暴露出监听地址问题：使用 `--remote-debugging-port=9222` 启动的 Chrome 158 实例可能只监听 `[::1]:9222`，而 daemon 使用 `127.0.0.1:9222`；在快捷方式中补充 `--remote-debugging-address=127.0.0.1` 后恢复正常。

### 7.10 真实浏览器存储清理探针（2026-12-05）

脚本：`node tests/e2e/manual/run-auth-storage-probe.mjs`。环境：Windows 11、Chrome 158.0.8127.108（复用 9222），受控主机 `target.localhost` 与 `control.localhost` 均解析到回环地址。结果：14 项检查全部通过。

- host-only Cookie 的 domain 为 `target.localhost`，`Domain=target.localhost` 的 Cookie 为 `.target.localhost`；按裸域清理只移除 host-only Cookie，按前导点域清理只移除 domain Cookie。
- browser-level CDP session 调用 `Storage.clearDataForOrigin(origin, "local_storage")` 返回 `Internal error`；改用 page-level CDP session 后成功清空 localStorage。
- `local_storage` 清理在本版本还会清空当前页同 origin 的 sessionStorage；页面级清理仍按设计保留，额外清空当前页 sessionStorage 不违背边界。
- 同一 `page.evaluate` 任务中检查协议与 hostname 后清理 sessionStorage：匹配页被清空；导航到对照站后同一守卫返回 false，对照站 sessionStorage 保留。
- CDP session 在 finally 中 detach 成功。

边界：未在真实 HTTPS origin 上预置 localStorage（受控页为 HTTP，通过“当前页 origin”分支覆盖）；规范 HTTPS origin 的构造由单元测试覆盖。其他 Chrome 版本可能支持 browser-level session，当前实现不依赖该行为。

### 7.11 受控人工登录与 logout 验收（2026-12-05）

脚本：`node tests/e2e/manual/run-auth-lifecycle-acceptance.mjs`。真实链路为编译后的 `node dist/cli/index.js → daemon → browser handler`，受控站点使用 `target.localhost`、`control.localhost`、`idp.localhost` 三个独立 Cookie 域。结果：42 项检查全部通过。

- 默认立即返回：`login` 返回 `MANUAL_LOGIN_REQUIRED` 与 `loginUrl`，登录页签关闭。
- 等待成功：`login --wait` 保持登录页，模拟扫码完成后返回 `loggedIn: true`，页签关闭。
- 超时与手动关页：分别返回 `reason: "timeout"` 与 `"page_closed"`，均无残留页签。
- 直接断连：强制结束等待中的 CLI 后，daemon 有界回收页签，随后普通命令仍可执行（会话与同域锁已释放）。
- `auth-status` 检测异常返回错误，不误判为 `loggedIn: false`。
- 同域 `login` / `logout` 串行：登录等待期间 logout 未到达服务端；登录结算后 logout 恰好执行一次。
- `logout`：服务端旧会话凭据重放被拒绝；对照平台与共享 IdP 旧会话仍被接受；目标 host-only 与 domain Cookie、当前页 localStorage/sessionStorage 全部清除；重复 logout 幂等且不重复调用服务端；无效存储目标返回错误；不可拆分共享账号不返回虚假成功；0 残留页签。
- 全流程不读取 KeePassXC（命令未声明 `secrets`）。

边界：扫码通过 CDP 注入受控站点 Cookie 模拟，不是真实第三方平台；仅覆盖 Windows + Chrome 158；不包含真实终端 `Ctrl+C`。

### 7.12 真实终端双段 Ctrl+C（2026-12-05，Windows 11）

环境：Windows 11 + PowerShell，编译后的 `node dist/cli/index.js`，daemon 与 Chrome 158 共享浏览器会话。

- 控制台信号探针：`node tests/e2e/manual/run-sigint-probe.mjs` 7/7 通过。第一次 CTRL_C 到达运行中的子进程且进程继续运行；第二次 CTRL_C 使进程立即退出、退出码 130，随后子进程 socket 关闭。
- 第一次 `Ctrl+C`：临时 `localtest/login --wait` 命令在真实终端等待时按一次 `Ctrl+C`。`log.jsonl` 记录 `MANUAL_LOGIN_REQUIRED`、`reason: "aborted"`（耗时约 4.3 秒），daemon 日志记录同一错误，认证页签关闭，CLI 退出码 130。
- 回收：取消后立即执行同域的不等待命令，170ms 内成功；`daemon status` 的 `sessions.active` 回到 0，浏览器无残留测试页签。
- 第二次 `Ctrl+C`：同一次真实运行中连按两次时，第一次按下先完成结算（daemon 返回 aborted），进程在第二次按下前退出，因此该次运行没有走到强制退出分支。该分支由两项独立证据覆盖：上述真实控制台探针（第二次事件使进程以 130 立即退出并关闭 socket），以及处理器级验证（第一次 SIGINT 中止等待、第二次调用 `process.exit(130)`；子进程实测输出 `first-aborted=true` 且退出码 130）。

边界：健康 daemon 下第一次取消通常先完成，第二次按键主要作为 daemon 无响应时的强制出口；CLI 级第二次按键与 daemon 未在同一真实运行中同时观测。

## 8. 未覆盖与后续验证事项

以下事项不属于本次变更的已交付范围，或仍需后续环境验证：

1. 最低支持的 KeePassXC 版本，以及其他版本中 `show` 字段和 TOTP 输出格式。
2. macOS、Linux 和无桌面 Linux 环境的 keyfile-only 非交互行为。
3. 缺记录、重名、错误 keyfile、缺文件等场景的完整错误分类与退出码映射。
4. KeePassXC 图形界面按用户文档创建空主密码 + keyfile 数据库的实际流程（已由 7.8 覆盖）。
5. Windows 锁屏时，现有 Chrome / CDP 能否完成受控登录页的填写、提交和状态检测（已由 7.7 覆盖）。
6. 一个代表性真实网站的账密 + TOTP 登录，确认风控分支和平台命令维护成本（账密部分已由 7.9 在 Hacker News 覆盖；Hacker News 不支持 TOTP，真实站点 TOTP 仍未覆盖）。
7. Cookie、localStorage、sessionStorage 的实际清理能力与 `logout` 验收口径的一致性（已由 7.10、7.11 覆盖；规范 HTTPS origin 与真实第三方平台仍未覆盖）。
8. CLI `Ctrl+C`、socket 断连、daemon 页签回收之间的端到端取消行为（断连与协作取消已由 7.11 的有界清理覆盖；真实终端双段 `Ctrl+C` 已完成，见 7.12）。
9. 关机重启、睡眠或休眠后，daemon 与浏览器连接的恢复行为。

其中第 3 项已在本变更中按“先列表定位、后读值”落实；第 6 项的账密部分已由 7.9 覆盖，真实站点 TOTP 仍未覆盖。

若验证发现官方 CLI 无法满足已拍板的用户契约，应先修改本文记录新的决策，再改变实现路线。

## 9. 支持矩阵

| 维度 | 状态 | 说明 |
| :--- | :--- | :--- |
| Windows 11 + KeePassXC 2.8.0（CLI，keyfile-only） | 已验证基线 | 凭据读取、字段顺序、空字段、TOTP 生成与错误退出码已实测 |
| Windows 锁屏下的凭据读取 | 已验证 | 后台只读命令在用户锁屏期间返回假用户名 |
| 本地受控登录页账密 + TOTP 自动登录 | 已验证（2026-12-05） | 真实 CLI→daemon→browser 链路 34 项检查全部通过：登录、二次免密钥库、页签关闭、同域串行、日志无明文 |
| Windows 锁屏下的浏览器自动化 | 已验证（2026-12-05） | 独立 Chrome + CDP 与本地登录页；LogonUI 确认锁屏后完成填写、提交与登录态检测 |
| KeePassXC 图形界面建库（空主密码 + keyfile） | 已验证（2026-12-05） | GUI 创建的空主密码 + keyfile 数据库可由 CLI 非交互列出分组并读取字段；省略 keyfile 时立即失败 |
| 其他 KeePassXC 版本 | 未覆盖 | 未声明最低版本，也未验证兼容范围 |
| macOS / Linux / 无桌面 Linux | 未覆盖 | 仅按跨平台代码约束实现，未实测 |
| 受主密码保护的现有数据库 | 未支持 | 第一版仅支持 keyfile-only 解锁 |
| 真实网站账密登录 | 已验证（2026-12-05，Hacker News） | 真实浏览器与真实账号：凭据登录成功，二次登录复用会话且不读库；全新 headless 环境触发 CAPTCHA，运行时不绕过；Hacker News 不支持 TOTP，真实站点 TOTP 仍未覆盖 |
| 人工登录、`--wait`、`logout` | 已验证（2026-12-05，受控站点） | 真实 CLI→daemon→browser 链路 42 项检查通过：立即返回、等待成功、超时、手动关页、断连清理、login/logout 串行、服务端撤销与旧凭据重放、Cookie/storage 清理、平台隔离、幂等 logout；真实终端双段 `Ctrl+C` 已完成（7.12） |

## 10. 实现变更拆分计划

> 本节记录两个变更的拆分依据与验收划分；两者均已实现，状态与验证记录见 7.6–7.12。

认证与凭据能力拆为两个串行的 OpenSpec 变更，按可独立验收的用户能力纵向划分，而不是按 CLI、daemon 等内部模块横向划分。变更一先打通账密自动登录，变更二再补齐人工登录与会话退出。

### 10.1 变更一：KeePassXC 凭据与自动登录

**目标**：配置密码库后，账密平台能够真正完成自动登录，且密码与 TOTP 不进入结构化输出和日志。

包含：

- 严格的 `secrets` 配置解析与 KeePassXC CLI adapter。
- `manifest.json` 的 `secrets.required` / `secrets.optional` 声明和校验。
- `websculpt secret list/check`。
- daemon 端 `ctx.secrets.get()`：首次调用才读取、字段权限、单次命令缓存和 TOTP 按需生成。
- 凭据不经过 CLI 与 daemon 之间的 IPC。
- `SECRET_NOT_FOUND`、`SECRETS_UNAVAILABLE` 及安全错误扩展字段传递。
- 命令结果、错误、CLI 日志和 daemon 日志的完整脱敏。
- 自动登录所需的页签回收、同 domain 登录串行等基础保障。

不包含：

- `ctx.waitUntil()` 和扫码登录的 `--wait`。
- `MANUAL_LOGIN_REQUIRED` 的完整交互契约。
- 等待期间的 Ctrl+C 协作取消。
- `ctx.clearDomainStorage()` 和完整 logout 生命周期。

**独立验收**：

1. `secret list/check` 能发现缺记录、缺字段和密码库不可用。
2. 使用专用测试库和受控登录页执行真实 browser 命令，完成账密及可选 TOTP 登录。
3. 已登录时再次执行不调用 KeePassXC；未声明凭据的普通命令不依赖 KeePassXC。
4. 密码和 TOTP 不出现在结果、错误、CLI 日志或 daemon 日志中。

该变更交付的不只是内部 adapter，而是可实际使用的账密自动登录能力。

### 10.2 变更二：人工登录与会话生命周期

**目标**：无法通过账密自动登录的平台，也能可靠完成人工补登和退出。

包含：

- `ctx.waitUntil()` 与 `login --wait` 的成功、超时、页签关闭和取消语义。
- `MANUAL_LOGIN_REQUIRED` 的 `loginUrl` / `reason` 白名单传递。
- 第一次 Ctrl+C 协作取消并返回退出码 130，第二次 Ctrl+C 允许强制退出。
- socket 断连后的 daemon 等待终止与页签回收。
- 登录页在所有退出路径直接关闭，不回到普通页面池。
- 同 domain 的 `login` 与 `logout` 串行。
- `ctx.clearDomainStorage()` 与平台服务端注销配合。
- `auth-status`、`login`、`logout` 的完整命令编写与验收契约。

**独立验收**：

1. 使用受控测试页面模拟扫码：人工确认后成功，超时、关页和 Ctrl+C 均能退出且无残留页签。
2. 不配置 KeePassXC 时，扫码、SSO 和 Magic Link 流程仍然可用。
3. logout 后目标平台登录态失效，其他平台及共享主账号不受影响。

变更二在代码上依赖变更一，但其功能验收不需要密码库，可独立验证人工登录和会话生命周期。两个变更按上述顺序实施。
