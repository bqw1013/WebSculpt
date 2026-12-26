# WebSculpt Daemon Technical Documentation

> This document is intended for developers and describes the architecture design, process model, and resource management strategy of the WebSculpt background daemon process.

---

## 1. Role and Responsibilities

The daemon is the command execution engine of the CLI, responsible for running user command modules in an existing browser instance via Playwright.

Division of labor between CLI and daemon:

- **CLI**: Command discovery, parsing, and scheduling; launching the daemon on demand; sending execution requests via IPC.
- **daemon**: Maintaining browser CDP connections; assigning a page for exclusive use by each command; managing the page pool, memory, sessions, and logs.

> **Relationship with `@playwright/cli`**: `@playwright/cli` is a standalone CLI tool used by the Agent during the **exploration phase** (providing commands such as `attach`, `eval`, `snapshot`). The WebSculpt daemon connects directly to the browser via `connectOverCDP` from `playwright-core` during the **execution phase**, and does not depend on any process or session management from the `@playwright/cli` package.

---

## 2. Process Model

### 2.1 Auto-Start

When a command with `runtime: "browser"` is executed for the first time, the CLI automatically detects and starts the daemon via `ensureDaemonClient()`:

1. Read the daemon status file (`daemon.json`) to check for an existing daemon instance.
2. If the PID is alive and the socket is reachable, reuse the existing instance.
3. If it does not exist or is unreachable, acquire a cross-process lock and start a new daemon.
4. After the new daemon starts and writes the status file, the CLI establishes an IPC connection.

The cross-process lock (`daemon-start.lock`) prevents multiple CLI processes from starting multiple daemon instances simultaneously.

### 2.2 Lifecycle Management

The daemon provides the following lifecycle interfaces:

- `daemon start`: Manual start
- `daemon stop`: Graceful shutdown (graceful shutdown -> poll for confirmation -> SIGKILL fallback)
- `daemon restart`: Stop then start
- `daemon status`: Query health status
- `daemon logs`: Read recent logs

### 2.3 Graceful Shutdown

When a stop signal is received, the daemon shuts down in the following order:

1. Stop monitoring and flush metrics.
2. Clean up the status file, close the browser, and close the socket.
3. Force exit after a 5-second timeout.

---

## 3. IPC Protocol

The CLI and daemon communicate via **Unix Domain Socket** (Linux/macOS) or **Windows Named Pipe**, using **NDJSON** (newline-delimited JSON) as the transport format. Messages are split by line to support streaming processing of multiple requests/responses.

### 3.1 Request Format

```typescript
interface SocketRequest {
  id: number;      // Request identifier
  method: string;  // Method name
  params?: Record<string, unknown>;
}
```

### 3.2 Response Format

```typescript
interface SocketResponse {
  id: number;
  result?: unknown;
  error?: { message: string; code: string; domain?: string; field?: string; loginUrl?: string; reason?: "timeout" | "aborted" | "page_closed" };
}
```

### 3.3 Main Methods

- `run`: Execute a command
  - Parameters: `{ commandPath: string, params: Record<string, string>, cwd?: string, command: { domain: string, action: string, secrets?: { required?: string[], optional?: string[] } } }`
  - `command` carries only non-sensitive metadata such as domain, action, and the secrets declaration; credential values, vault contents, and unlock material never cross IPC
  - On success: The protocol layer wraps the response as `{ success: true, data: unknown }`, and the client unpacks and returns `data`
  - The overall execution deadline starts after dequeue and covers browser attachment, page acquisition, module loading, the handler, and bounded cleanup; queue wait time does not count against it. The client socket fallback timeout is 25 minutes; for a normal execution this deadline fires first and returns the structured `COMMAND_TIMEOUT`. Same-domain queue wait counts only against the socket fallback, so a long queue can still surface `SOCKET_TIMEOUT` first
  - `login` and `logout` for the same domain serialize on `auth-write:<domain>`; different domains and ordinary commands are not blocked by that lock
- `cancel`: Cooperatively cancel a run request on the same connection
  - Parameters: `{ requestId: number }`; only a still-active run on this connection can be targeted
  - Returns `{ cancelled: boolean }`; an unknown or completed target returns `cancelled: false` without affecting other requests
  - The connection remains open and the original run response is still delivered; the cancel acknowledgement and the run response use different request IDs
  - An unsettled `login --wait` returns `MANUAL_LOGIN_REQUIRED` with `reason: "aborted"`; other cooperative cancellations return `COMMAND_CANCELLED`
  - Socket close independently triggers the disconnect channel: a run that is not yet cancelled terminates with `CLIENT_DISCONNECTED` and enters bounded cleanup; an already recorded cooperative cancellation keeps its first cause
  - A duplicate active run request ID on the same connection is rejected
- `health`: Query daemon health status; no parameters required
- `stop`: Request graceful shutdown; returns `{ shuttingDown: true }`; no parameters required

### 3.4 Health Endpoint Response Structure

```typescript
{
  pid: number;
  uptime: number;           // Seconds since start
  healthy: true;
  degraded: boolean;        // Whether memory exceeds the warning threshold
  browser: {
    connected: boolean;     // Whether a CDP connection has been established
    lazy: boolean;          // Whether a connection has never been made
    pages: number;          // Number of currently open pages
  };
  sessions: {
    active: number;         // Number of currently executing sessions
    max: number;            // Maximum concurrent sessions
    total: number;          // Cumulative executions since this start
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

## 4. Page and Session Management

### 4.1 Browser Connection

The daemon internally maintains a single browser CDP connection via `browser-manager` (`chromium.connectOverCDP("chrome")`). It does not launch a new browser; instead, it connects to the user's existing Chrome instance.

The connection includes the following fault-tolerance mechanisms:

- **Lazy connection**: The CDP connection is established only when a command is executed for the first time.
- **Concurrent deduplication**: Multiple simultaneous requests share the same connection attempt, preventing multiple browser windows from popping up.
- **Connection-aware reconnect**: When the `withBrowser` wrapper encounters connection-related errors such as `TargetClosedError`, `ECONNRESET`, `ECONNREFUSED`, or `EPIPE`, it first checks whether the Browser CDP connection itself is still alive. It clears the cache and reconnects once only when the entire connection has been lost. If only a page or target was closed while the Browser remains connected, the original error is returned without rebuilding the CDP connection, avoiding another remote-debugging authorization prompt.
- **Recoverable attach failure**: If no browser CDP session is available, the daemon returns `BROWSER_ATTACH_REQUIRED`. This error does not stop the daemon; after the user authorizes remote debugging, a later request attempts the connection again.

### 4.2 Page Isolation

When each command is executed:

1. Reuse the browser's default context (preserving user login state, cookies, localStorage).
2. Prefer an idle page from the pool; create a new page in the default context only when none is available.
3. Load the user command module via dynamic `import()`, execute its default exported function in the Node.js process, and manipulate the page through the Playwright API.
4. After successful execution, navigate the page to `about:blank` and return it to the pool; close it when it is invalid, already closed, or the pool is full.

A run interrupted by cancellation or timeout never returns its page to the pool; the page is closed within the bounded cleanup time.

A page is not shared with another command during an execution. The pool retains at most as many idle pages as the maximum concurrent session count, and all idle pages are drained when memory reaches the warning threshold.

Command modules are cached by file modification time (mtime). Unchanged files reuse the loaded module; modified files are reloaded with `?t=${mtime}`, avoiding a new Node.js ESM loader record on every execution.

### 4.3 Session Limits

| Limit | Value | Description |
|-------|-------|-------------|
| Max concurrent sessions | 20 | Upper limit on the number of commands being executed simultaneously |
| Max total pages | 50 | Upper limit on the total number of open pages in the browser (commands may internally create additional pages) |
| Command execution timeout | 20 minutes | Can be overridden in test environments via `WEBSCULPT_TEST_COMMAND_TIMEOUT_MS` |

When limits are reached, the daemon does not queue requests but returns errors directly:

- Concurrent sessions full -> `DAEMON_BUSY`
- Total pages full -> `DAEMON_PAGE_LIMIT`

### 4.4 Timeout and Client Disconnect

- When a command exceeds the 20-minute execution timeout, the daemon closes its page, returns `COMMAND_TIMEOUT`, and then releases the session.
- If the IPC client socket closes before a command completes, the daemon signals cancellation to requests still running on that socket and closes their pages. Playwright operations that depend on the page terminate as a result; session and page resources are released after the command handler unwinds.
- The internal error code for this condition is `CLIENT_DISCONNECTED`. Because the client connection is already closed, this error normally appears only in daemon logs and cannot be returned over the original socket.

### 4.5 Authenticated Execution and Credentials

In addition to the command path and parameters, a browser execution request carries `command: { domain, action, secrets? }` metadata; credential values and vault contents never cross IPC between the CLI and daemon.

The daemon provides runtime authentication utilities through the handler's optional fourth parameter `ctx` (`ctx.waitUntil`, `ctx.clearDomainStorage`, and `ctx.secrets.get(field)` injected on demand when `secrets` is declared):

- The credential configuration is read and the declared fields of the current domain are unlocked only on the first `get()`; repeated reads within one command reuse the cache or the in-flight read, and references are dropped after the command ends, so plaintext is never retained across commands.
- Undeclared fields are rejected with `COMMAND_EXECUTION_ERROR` before the backend starts; a missing `optional` field returns `undefined`, and a missing `required` field returns `SECRET_NOT_FOUND`.
- Commands that do not declare `secrets` do not receive `ctx.secrets`; existing three-parameter handlers are unaffected.

Execution policy:

- A page whose action is `login` or `logout` is treated as an authentication-only tab: it is closed directly whether the command succeeds, throws, times out, is cooperatively cancelled, or the client disconnects, and never returns to the page pool; ordinary commands keep reusing the page pool.
- `login` and `logout` commands for the same domain share the `auth-write:<domain>` lock and execute serially; different domains and ordinary commands run concurrently under the existing limits. Queued requests count toward active session capacity, and the page-count limit is re-checked after dequeue and before acquiring a page.

Exit redaction:

- Before command `data` and captured `error` leave the daemon, the `password` / `totp` values actually read in this execution are replaced with `***`; `username` is preserved as an account identifier.
- Error extension fields follow an allowlist: `SECRET_NOT_FOUND` additionally keeps only `domain` / `field`; `SECRETS_UNAVAILABLE` carries a redacted diagnostic only in `message` and adds no extension fields; other errors default to only `code` / `message`.

---

## 5. Resource Management and Monitoring

### 5.1 Memory Monitoring

Three-tier memory threshold (monitored object is daemon process RSS):

| Level | Threshold | Behavior |
|-------|-----------|----------|
| Warning | 500 MB | Marks the daemon as degraded, logs diagnostics including heap, external, and array buffer usage, and makes a best-effort attempt to drain idle pages; request processing continues |
| Limit | 800 MB | After 2 consecutive samples at or above the threshold, marks the daemon as restartPending and enters drain mode (rejects new requests and closes after existing sessions complete) |
| Emergency | 1200 MB | A single sample at or above the threshold cleans up the state file and forces exit to prevent OOM |

The sampling interval is 60 seconds. The consecutive over-limit count resets when RSS falls below 800 MB, so a single transient serialization or external-memory spike does not trigger a normal restart. Restarting the daemon drops its CDP connection; the new instance must attach again when the next browser command arrives. Whether the browser asks for remote-debugging authorization again depends on its current state.

### 5.2 Execution Count Threshold

After accumulating 2000 command executions, the daemon is marked as `restartPending`. At this point:

- New requests are rejected and return `DAEMON_RESTARTING`
- Existing executing sessions continue to complete
- When the number of active sessions drops to 0, graceful shutdown is automatically triggered
- The CLI automatically retries after receiving `DAEMON_RESTARTING`, launching a new daemon instance

### 5.3 Metrics and Logs

- **Logs**: Structured events during runtime are written to `daemon.log` in NDJSON format, including start/stop events, request start/end, memory alarms, browser connect/disconnect, etc.
- **Metrics**: When the daemon shuts down, it flushes summary metrics for the current session (start time, uptime, execution count, peak concurrency, peak page count, peak RSS, shutdown reason) to `daemon-metrics.json`.

---

## 6. Error Codes

### Daemon Returns (IPC Response)

| Error Code | Scenario |
|------------|----------|
| `INVALID_PARAMS` | Request parameters missing or malformed |
| `INVALID_REQUEST_ID` | A run request lacks a numeric id |
| `UNKNOWN_METHOD` | Requested IPC method does not exist |
| `PARSE_ERROR` | Received data is not valid JSON |
| `INTERNAL_ERROR` | Internal socket server processing exception |
| `DAEMON_BUSY` | Concurrent session limit reached |
| `DAEMON_PAGE_LIMIT` | Total page limit reached |
| `DAEMON_RESTARTING` | Daemon is in restartPending drain state |
| `COMMAND_TIMEOUT` | Command execution timeout (20 minutes) |
| `CLIENT_DISCONNECTED` | Client socket closed before command completion; normally recorded only in daemon logs |
| `COMMAND_CANCELLED` | A run other than `login --wait` was cooperatively cancelled by the caller via `cancel` |
| `MANUAL_LOGIN_REQUIRED` | Manual login is required or a manual wait did not complete; carries `loginUrl` and optional `reason` |
| `DUPLICATE_REQUEST_ID` | A request ID reused by an active run on the same connection |
| `BROWSER_ATTACH_REQUIRED` | Need to attach to an existing CDP session |

### Client and Communication Layer

| Error Code | Scenario |
|------------|----------|
| `DAEMON_START_FAILED` | Daemon failed to start |
| `DAEMON_UNREACHABLE` | Daemon is started, but the health check cannot connect or the health response has an invalid structure |
| `SOCKET_TIMEOUT` | Client socket communication fallback timeout (25 minutes, longer than the daemon execution budget; same-domain queue wait counts against it) |

---

## 7. CLI-Side Mechanisms

### Cross-Platform Startup

- **Linux/macOS**: Uses `child_process.spawn` with `detached: true` to start the daemon process, and the parent process immediately calls `unref()`.
- **Windows**: Starts the daemon via a temporary VBScript invoking `WScript.Shell.Run`, detaching the daemon from the parent process's Job Object to avoid the shell hanging while waiting for the daemon to exit. The launched node process has no parent-child relationship with the CLI, so the daemon writes its PID to the status file itself for subsequent CLI processes to discover.

### Fault-Tolerance Retry

The client automatically retries once for `DAEMON_UNREACHABLE` and `DAEMON_RESTARTING`. For the unreachable scenario, the client compares the PID in the status file: if it matches the PID recorded when the request was initiated, it sends `SIGTERM` to clean up the zombie process and deletes the status file, then launches a new instance; if the PID has changed, it means another process has already completed the restart, so it skips cleanup and uses the new instance directly.
