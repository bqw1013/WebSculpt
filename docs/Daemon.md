# WebSculpt Daemon 技术文档

> 本文档面向开发者，描述 WebSculpt 后台 daemon 进程的架构设计、进程模型与资源管理策略。

---

## 1. 定位与职责

daemon 是 CLI 的命令执行引擎，负责通过 Playwright 在已有浏览器实例中运行用户命令模块。

CLI 与 daemon 的分工：

- **CLI**：命令的发现、解析、调度；按需拉起 daemon；通过 IPC 发送执行请求。
- **daemon**：维护浏览器 CDP 连接；为每个命令分配独立使用的页面并执行；管理页面池、内存、会话和日志。

> **与 `@playwright/cli` 的关系**：`@playwright/cli` 是 Agent 在**探索阶段**使用的独立 CLI 工具（提供 `attach`、`eval`、`snapshot` 等命令）。WebSculpt daemon 在**执行阶段**直接通过 `playwright-core` 的 `connectOverCDP` 连接浏览器，不依赖 `@playwright/cli` 包的任何进程或会话管理。

---

## 2. 进程模型

### 2.1 自动拉起

首次执行 `runtime: "browser"` 的扩展命令时，CLI 通过 `ensureDaemonClient()` 自动检测并拉起 daemon：

1. 读取 daemon 状态文件（`daemon.json`）检查已有 daemon 状态
2. 若 PID 存活且 socket 可达，复用现有实例
3. 若不存在或不可达，获取跨进程锁后启动新 daemon
4. 新 daemon 启动并写入状态文件后，CLI 建立 IPC 连接

跨进程锁（`daemon-start.lock`）防止多个 CLI 进程同时启动多个 daemon 实例。

### 2.2 生命周期管理

daemon 提供以下生命周期接口：

- `daemon start`：手动启动
- `daemon stop`：优雅关闭（ graceful shutdown → 轮询确认 → SIGKILL 兜底 ）
- `daemon restart`：先停止再启动
- `daemon status`：查询健康状态
- `daemon logs`：读取最近日志

### 2.3 优雅关闭

收到停止信号时，daemon 按以下顺序关闭：

1. 停止监控并 flush metrics
2. 清理状态文件、关闭浏览器与 socket
3. 5 秒超时后强制退出

---

## 3. IPC 协议

CLI 与 daemon 通过 **Unix Domain Socket**（Linux/macOS）或 **Windows Named Pipe** 通信，传输格式为 **NDJSON**（换行分隔的 JSON），按行分割以支持流式处理多个请求/响应。

### 3.1 请求格式

```typescript
interface SocketRequest {
  id: number;      // 请求标识
  method: string;  // 方法名
  params?: Record<string, unknown>;
}
```

### 3.2 响应格式

```typescript
interface SocketResponse {
  id: number;
  result?: unknown;
  error?: { message: string; code: string; domain?: string; field?: string; loginUrl?: string; reason?: "timeout" | "aborted" | "page_closed" };
}
```

### 3.3 主要方法

- `run`：执行命令
  - 参数：`{ commandPath: string, params: Record<string, string>, cwd?: string, command: { domain: string, action: string, secrets?: { required?: string[], optional?: string[] } } }`
  - `command` 仅携带 domain、action 与 secrets 声明等非敏感元数据；凭据值、密码库内容与解锁材料不经过 IPC
  - 成功返回：协议层包装为 `{ success: true, data: unknown }`，客户端解包后返回 `data`
  - 出队后启动总执行 deadline，覆盖浏览器连接、页面获取、模块加载、handler 与有界清理；排队时间不计入该 deadline。客户端 socket 兜底超时为 25 分钟；正常执行时该 deadline 先触发并返回结构化 `COMMAND_TIMEOUT`。同域排队只计入 socket 兜底，排队过久时仍可能先收到 `SOCKET_TIMEOUT`
  - 同 domain 的 `login` 与 `logout` 使用 `auth-write:<domain>` 串行；不同 domain 与普通命令不受该锁影响
- `cancel`：协作取消同一连接上的 run 请求
  - 参数：`{ requestId: number }`，只能取消本连接上仍在活跃的 run
  - 返回 `{ cancelled: boolean }`；未知或已完成的请求返回 `cancelled: false`，不影响其他请求
  - 连接保持打开，原 run 响应仍会返回；cancel 确认与原 run 响应使用不同请求 ID
  - 未结算的 `login --wait` 返回 `MANUAL_LOGIN_REQUIRED` 与 `reason: "aborted"`，其他协作取消返回 `COMMAND_CANCELLED`
  - socket 关闭独立触发断连通道：尚未取消的 run 以 `CLIENT_DISCONNECTED` 终止并进入有界清理；已记录协作取消时保留首个取消原因
  - 同一连接上活跃 run 的请求 ID 重复会被拒绝
- `health`：查询 daemon 健康状态，无需参数
- `stop`：请求优雅关闭，返回 `{ shuttingDown: true }`，无需参数

### 3.4 Health 端点返回结构

```typescript
{
  pid: number;
  uptime: number;           // 运行秒数
  healthy: true;
  degraded: boolean;        // 内存是否超过 warning 阈值
  browser: {
    connected: boolean;     // 是否已建立 CDP 连接
    lazy: boolean;          // 是否从未连接过
    pages: number;          // 当前打开页面数
  };
  sessions: {
    active: number;         // 当前执行中会话数
    max: number;            // 最大并发会话数
    total: number;          // 本次启动累计执行数
  };
  resources: {
    rssMB: number;
    heapUsedMB: number;
    heapTotalMB: number;
  };
  limits: {
    commandTimeoutSec: number;
    maxConcurrentSessions: number;
    maxTotalPages: number;
    memoryWarningMB: number;
    memoryLimitMB: number;
    memoryEmergencyMB: number;
    memoryLimitConsecutiveSamples: number;
    restartAfterExecutions: number;
  };
}
```

---

## 4. 页面与会话管理

### 4.1 浏览器连接

daemon 内部通过 browser-manager 维护单一浏览器 CDP 连接（`chromium.connectOverCDP("chrome")`），不启动新浏览器，而是连接用户已有的 Chrome 实例。

连接具备以下容错机制：

- **惰性连接**：首次执行命令时才建立 CDP 连接。
- **并发去重**：多个同时到达的请求共享同一次连接尝试，避免弹出多个浏览器窗口。
- **按连接状态重连**：`withBrowser` 包装器遇到 `TargetClosedError`、`ECONNRESET`、`ECONNREFUSED`、`EPIPE` 等连接类错误时，会先检查 Browser CDP 连接本身是否仍然存活。只有整个连接已经断开时才清理缓存并重连一次；若只是单个 page/target 被关闭而 Browser 仍然连接，则原样返回该错误，不重建整个 CDP 连接，避免再次触发浏览器远程调试授权。
- **附加失败可恢复**：若当前没有可用的浏览器 CDP 会话，则返回 `BROWSER_ATTACH_REQUIRED`。该错误不会关闭 daemon；用户完成远程调试授权后，后续请求会重新尝试连接。

### 4.2 页面隔离

每个命令执行时：

1. 复用浏览器的默认上下文（保留用户登录态、cookie、localStorage）
2. 优先从页面池取得空闲页面；没有可用页面时才在默认上下文中创建新页面
3. 通过动态 `import()` 加载用户命令模块，在 Node.js 进程中执行其默认导出函数，通过 Playwright API 操控页面
4. 正常完成后将页面导航至 `about:blank` 并放回池中；页面异常、已关闭或页面池已满时直接关闭

被协作取消或超时中断的执行不把页面放回池中，而是在有界清理时间内直接关闭。

页面在单次命令执行期间不会被其他命令共享。页面池最多保留与最大并发会话数相同数量的空闲页面；内存达到 warning 阈值时会清空空闲页面池。

命令模块按文件修改时间（mtime）缓存。文件未修改时复用已加载模块；文件修改后使用 `?t=${mtime}` 重新加载，避免每次执行都在 Node.js ESM loader 中产生新的模块记录。

### 4.3 会话限制

| 限制项 | 值 | 说明 |
|--------|-----|------|
| 最大并发会话数 | 20 | 同时执行中的命令数上限 |
| 最大总页面数 | 50 | 浏览器中打开的总页面数上限（命令内部可能额外创建页面） |
| 命令执行超时 | 20 分钟 | 测试环境可通过 `WEBSCULPT_TEST_COMMAND_TIMEOUT_MS` 覆盖 |

当达到限制时，daemon 不会排队，而是直接返回错误：

- 并发会话满 → `DAEMON_BUSY`
- 总页面数满 → `DAEMON_PAGE_LIMIT`

### 4.4 超时与客户端断连

- 命令执行超过 20 分钟时，daemon 关闭对应页面并返回 `COMMAND_TIMEOUT`，随后释放会话。
- IPC 客户端 socket 在命令完成前关闭时，daemon 会向该 socket 上仍在运行的请求发送取消信号并关闭对应页面。依赖页面的 Playwright 操作会因此终止；待命令处理函数退出后，会话与页面资源被释放。
- 断连产生的内部错误码为 `CLIENT_DISCONNECTED`。由于客户端连接此时已经关闭，该错误通常只出现在 daemon 日志中，不会再通过原 socket 返回给客户端。

### 4.5 认证执行与凭据

browser 执行请求除命令路径与参数外，还携带 `command: { domain, action, secrets? }` 元数据；凭据值与密码库内容不经 CLI 与 daemon 之间的 IPC 传输。

daemon 通过 handler 的可选第 4 参数 `ctx` 提供运行时认证工具（`ctx.waitUntil`、`ctx.clearDomainStorage`，以及在声明 `secrets` 时按需注入的 `ctx.secrets.get(field)`）：

- 仅在第一次 `get()` 时读取凭据配置并解锁当前 domain 的已声明字段；同一命令内重复读取复用缓存或进行中的读取，命令结束后丢弃引用，不跨命令保留明文。
- 未声明字段在启动后端前以 `COMMAND_EXECUTION_ERROR` 拒绝；`optional` 字段缺失返回 `undefined`，`required` 字段缺失返回 `SECRET_NOT_FOUND`。
- 未声明 `secrets` 的命令不注入 `ctx.secrets`；既有三参数 handler 不受影响。

执行策略：

- action 为 `login` 或 `logout` 的页签视为认证专用页签：无论成功、抛错、超时、协作取消还是客户端断连，均直接关闭，不回到页面池；普通命令继续复用页面池。
- 同一 domain 的 `login` 与 `logout` 共用 `auth-write:<domain>` 锁串行执行；不同 domain 与普通命令按现有限流规则并发。排队请求计入 active session 容量，并在出队后、获取页面前重新检查页面数上限。

出口脱敏：

- 命令的 `data` 与捕获的 `error` 在离开 daemon 前，按本次实际读取的 `password` / `totp` 值替换为 `***`；`username` 按账号标识保留。
- 错误扩展字段按白名单传递：`SECRET_NOT_FOUND` 仅额外保留 `domain` / `field`；`SECRETS_UNAVAILABLE` 仅在 message 中携带脱敏诊断，不增加扩展字段；其他错误默认仅 `code` / `message`。

---

## 5. 资源管理与监控

### 5.1 内存监控

内存三级阈值（监控对象为 daemon process RSS）：

| 级别 | 阈值 | 行为 |
|------|------|------|
| Warning | 500 MB | 标记为 degraded，记录包含 heap、external、arrayBuffers 的诊断日志，并尽力清空空闲页面池；继续处理请求 |
| Limit | 800 MB | 连续 2 次采样达到阈值后标记为 restartPending，进入 drain 模式（拒绝新请求，现有会话完成后关闭） |
| Emergency | 1200 MB | 单次采样达到阈值即清理状态文件并强制退出，防止 OOM |

采样间隔为 60 秒。RSS 降回 800 MB 以下时，连续超限计数归零；因此一次短暂的序列化或外部内存峰值不会触发普通重启。daemon 重启会断开其持有的 CDP 连接，新实例在下一次浏览器命令到达时需要重新附加；浏览器是否再次要求远程调试授权取决于浏览器当前状态。

### 5.2 执行次数阈值

累计执行 2000 次命令后，daemon 标记为 `restartPending`。此时：

- 新请求被拒绝并返回 `DAEMON_RESTARTING`
- 现有执行中的会话继续完成
- 当活跃会话数降为 0 时，自动触发 graceful shutdown
- CLI 收到 `DAEMON_RESTARTING` 后会自动重试，拉起新 daemon 实例

### 5.3 Metrics 与日志

- **日志**：运行期间的结构化事件以 NDJSON 格式写入 `daemon.log`，包含启动/关闭事件、请求起止、内存告警、浏览器连接/断开等。
- **Metrics**：daemon 关闭时，将本次会话的汇总指标（启动时间、运行时长、执行次数、峰值并发、峰值页面数、峰值 RSS、关闭原因）flush 到 `daemon-metrics.json`。

---

## 6. 错误码

### Daemon 返回（IPC 响应）

| 错误码 | 场景 |
|--------|------|
| `INVALID_PARAMS` | 请求参数缺失或格式错误 |
| `INVALID_REQUEST_ID` | run 请求缺少数字 id |
| `UNKNOWN_METHOD` | 请求了不存在的 IPC 方法 |
| `PARSE_ERROR` | 收到的不是合法 JSON |
| `INTERNAL_ERROR` | socket server 内部处理异常 |
| `DAEMON_BUSY` | 并发会话数达到上限 |
| `DAEMON_PAGE_LIMIT` | 总页面数达到上限 |
| `DAEMON_RESTARTING` | daemon 处于 restartPending drain 状态 |
| `COMMAND_TIMEOUT` | 命令执行超时（20 分钟） |
| `CLIENT_DISCONNECTED` | 命令完成前客户端 socket 已关闭；通常只记录在 daemon 日志中 |
| `COMMAND_CANCELLED` | 非 `login --wait` 的 run 被调用方通过 `cancel` 协作取消 |
| `MANUAL_LOGIN_REQUIRED` | 需要人工登录或人工等待未完成；附带 `loginUrl` 及可选的 `reason` |
| `DUPLICATE_REQUEST_ID` | 同一连接上活跃 run 的请求 ID 重复 |
| `BROWSER_ATTACH_REQUIRED` | 需要附加到现有 CDP 会话 |

### 客户端与通信层

| 错误码 | 场景 |
|--------|------|
| `DAEMON_START_FAILED` | daemon 启动失败 |
| `DAEMON_UNREACHABLE` | daemon 已启动，但健康检查无法连接或返回的 health 响应结构无效 |
| `SOCKET_TIMEOUT` | 客户端 socket 通信兜底超时（25 分钟，长于 daemon 执行预算；同域排队时间计入其中） |

---

## 7. CLI 侧机制

### 跨平台启动

- **Linux/macOS**：使用 `child_process.spawn` 以 `detached: true` 启动 daemon 进程，父进程立即 `unref()`。
- **Windows**：通过临时 VBScript 调用 `WScript.Shell.Run` 启动 daemon，将 daemon 从父进程的 Job Object 中脱离，避免 shell 挂起等待 daemon 退出。启动后的 node 进程与 CLI 无父子关系，因此由 daemon 自行将 PID 写入状态文件供后续 CLI 进程发现。

### 容错重试

客户端对 `DAEMON_UNREACHABLE` 和 `DAEMON_RESTARTING` 自动重试一次。对于 unreachable 场景，客户端会比对状态文件中的 PID：若与发起请求时记录的 PID 一致，则发送 `SIGTERM` 清理僵尸进程并删除状态文件，再拉起新实例；若 PID 已变更，说明已有其他进程完成了重启，则跳过清理直接使用新实例。
