# WebSculpt 认证与凭据

> 本文档面向 WebSculpt 用户与 AI Agent，说明多平台登录态管理的设计边界、日常使用方式、环境准备、认证命令接口与编写规范，以及 CLI 错误码契约。

---

## 1. 定位与设计边界

WebSculpt 复用已打开浏览器的登录态，但长期使用中登录态会过期、换机需重登；若把账密写进脚本或命令行，又会将明文暴露给日志和 AI 上下文。

本设计以 **统一认证命令 + 外部密码库隔离** 解决这两个问题：可自动登录的平台静默续期，扫码、短信等需人工验证的平台支持交互等待，明文密码全程留在本地运行时内部。

![WebSculpt 认证与凭据隔离边界](assets/auth-boundary-zh.svg)

核心设计分工：

- **按平台独立管理**：每个平台按其命令域 `domain`（如 `github`、`zhihu`）提供 `<domain>/auth-status`、`<domain>/login`、`<domain>/logout` 三条**认证命令**，业务采集命令保持纯只读。
- **平台逻辑与运行时分离**：各平台的登录步骤写在对应命令中；运行时统一提供凭据隔离、输出脱敏与页签回收能力。

---

## 2. 认证机制与日常使用

每个平台的登录态由 `auth-status`、`login`、`logout` 三条认证命令管理。由于各站点的登录方式差异很大，实际执行行为会随认证形态而变化。

### 2.1 三条认证命令

平台命令默认直接输出 JSON（含耗时与完成时间 `meta`）。三条认证命令的定位与典型 `data` 返回如下：

| 命令 | 定位 | 状态约定 | 典型 `data` 返回 |
| :--- | :--- | :--- | :--- |
| `<domain>/auth-status` | 只读检测当前浏览器会话是否有效 | 未登录属于正常结果，同样返回 `success: true` | `{ "loggedIn": false }` |
| `<domain>/login` | 建立或续期平台会话 | 先检测状态，已登录时直接返回成功 | `{ "loggedIn": true, "account": "alice" }` |
| `<domain>/logout` | 执行服务端注销并清理本平台存储 | 未登录时直接返回成功 | `{ "loggedOut": true }` |

完整 JSON 输出示例（`websculpt github login`）：

```json
{
  "success": true,
  "command": "github/login",
  "data": {
    "loggedIn": true,
    "account": "alice"
  },
  "meta": {
    "duration": 3180,
    "finishedAt": "2026-06-01T08:00:05.000Z"
  }
}
```

### 2.2 五类平台的认证形态

同样一条 `<domain>/login` 命令，在不同登录机制的平台上表现不同，整体分为五类：

| 认证形态 | 典型平台 | `login` 行为 | 是否需要密码库 |
| :--- | :--- | :--- | :--- |
| **SSO 一键登录** | Medium、Product Hunt | 复用浏览器中已登录的 Google / GitHub 主账号一键完成 | 否 |
| **账密（+ 可选 2FA）** | GitHub、Reddit | 读取当前 `domain` 的凭据与动态验证码自动提交，并校验登录态 | 是 |
| **邮箱 Magic Link** | Substack | 优先改走该平台 SSO；无 SSO 时交由人工登录 | 否 |
| **扫码 / 短信 / 强风控** | 知乎、小红书、抖音、B站、微博 | 默认立即返回需人工登录；可配合 `--wait` 等待人工验证 | 否 |
| **免登录** | arXiv、Hacker News（只读） | 无需提供 `login` 与 `logout` 命令 | 否 |

### 2.3 扫码与交互等待（`--wait`）

对扫码、短信验证码或滑块风控类平台，`login` 命令支持布尔参数 `--wait`，区分立即返回与等待人工验证：

- **默认立即返回**（`websculpt xiaohongshu login`）：打开登录页确认需人工介入后，立即关闭页签并返回需人工登录错误。
- **等待模式**（`websculpt xiaohongshu login --wait`）：打开登录页并保持等待，在页面中完成扫码或验证后，命令自动结束并回收页签，返回 `loggedIn: true`。
- **异常退出回收**：等待期间若超时或手动关闭浏览器页签，运行时立即中止等待、回收页签，并返回 `MANUAL_LOGIN_REQUIRED`（`reason` 为 `"timeout"` / `"page_closed"`）。
- **取消（`Ctrl+C`）**：第一次 `Ctrl+C` 发起协作取消，命令返回 `reason: "aborted"`，CLI 退出码为 `130`；第二次 `Ctrl+C` 立即强制退出，daemon 在断连后继续完成有界页签清理。

### 2.4 日常使用流程

日常采集直接执行业务命令，仅在遇到未登录或会话过期时进入认证流程：

1. 运行业务命令（如 `websculpt github list-notifications`），若未登录或会话过期，命令返回 `AUTH_REQUIRED` 或 `AUTH_EXPIRED`。
2. 执行对应平台的 `websculpt <domain> login`：
   - 账密或 SSO 平台静默完成登录并返回成功。
   - 扫码或风控平台返回 `MANUAL_LOGIN_REQUIRED` 与登录页地址。
3. 若返回 `MANUAL_LOGIN_REQUIRED`，启动 `websculpt <domain> login --wait`，在打开的页面中完成扫码或验证，等待命令自动结束。
4. 登录恢复后，重新运行原业务命令。

---

## 3. 环境准备

上述认证流程依赖两个本地前提：承载登录态的浏览器会话，以及供账密平台自动登录的 KeePassXC 密码库。

::: details 为什么默认选用 KeePassXC 密钥文件模式？
- **依赖链简单**：仅依赖 `keepassxc-cli` 与本地 `.keyx` 文件，无需适配各操作系统的系统密码管理器。
- **跨平台一致**：Windows、macOS 与 Linux（含无桌面环境的服务器）上均无系统授权弹窗，桌面与服务器环境行为统一。
- **支持动态验证码且易迁移**：原生实时生成 6 位双因素动态验证码（TOTP）；`.kdbx` 密码库独立于浏览器会话，可跨机同步。

后续可扩展支持系统原生凭据管理器、KeePassXC 主密码托管模式、Bitwarden / 1Password CLI 适配器以及单平台多账号切换。
:::

### 3.1 准备浏览器会话

WebSculpt 不会每次新开空白浏览器，而是直接连接你日常运行的 Chrome 或 Edge，复用其中的**浏览器个人资料（Profile）**——即浏览器在本地持久保存 Cookie 与登录状态的用户目录。

1. **开启远程调试**：启动 Chrome 或 Edge，在地址栏打开 `chrome://inspect/#remote-debugging`，勾选允许远程调试并保持浏览器运行。之后 WebSculpt 会自动连接该浏览器（连接容错与重连机制见 [`Daemon.md`](./Daemon.md#_4-1-浏览器连接)）。
2. **预登常用主账号（可选）**：不少平台支持“用 Google / GitHub 一键登录”（即 SSO 单点登录）。提前在该浏览器中手动登录常用主账号，这类平台即可直接一键复用，无需配置密码库。

### 3.2 创建并录入 KeePassXC 专用库

如果只使用免登录、SSO 或扫码平台，完成浏览器准备即可使用；若涉及账密自动登录，使用本地离线密码管理器 [KeePassXC](https://keepassxc.org/) 托管账号：

1. **安装并建库**：安装 KeePassXC；若 `keepassxc-cli` 不在 `PATH`，配置阶段会自动探测常见安装位置，也可用 `--executable` 指定路径。新建一个专用于自动化的 `.kdbx` 密码库。桌面程序仅用于建库与维护记录，日常登录时无需保持运行。
2. **仅用密钥文件解锁**：在设置解锁凭据时，主密码保持留空（暂不支持带主密码的既有密码库），勾选密钥文件并生成 `.keyx`，将其与 `.kdbx` 分离存放并备份：

   ![KeePassXC 密钥文件解锁设置](assets/keepass-keyfile-zh.svg)

3. **按命令域录入账号**：在根目录或自定义分组（如 `WebSculpt`）下，为每个平台建一条记录，标题与命令域 `domain` 一致（同目录下不可重名），填入账号与密码；若站点启用了 2FA，在记录上通过「设置 TOTP」录入站点提供的密钥：

   ![KeePassXC 专用密码库结构](assets/keepass-vault-zh.svg)

### 3.3 配置并验证 KeePassXC 连接

使用 `websculpt secret config set` 写入 `~/.websculpt/config.json` 的 `secrets` 字段，无需手动编辑 JSON：

```bash
websculpt secret config set \
  --database /path/to/websculpt.kdbx \
  --keyfile /path/to/websculpt.keyx
```

首次配置必须同时提供 `--database` 与 `--keyfile`；记录不在根目录时加 `--group <name>`，`keepassxc-cli` 不在 `PATH` 时加 `--executable <path>`。

命令默认先确认文件可读、密码库能仅用 keyfile 解锁（配置了分组时确认该分组存在）；通过后才写入，失败不会修改原配置。密码库文件尚未就绪时，可先加 `--no-verify` 保存配置，之后再运行 `websculpt secret check` 验证。查看或清除配置：

```bash
websculpt secret config          # 只读查看，不输出任何凭据值
websculpt secret config clear    # 移除 secrets 字段，保留其他配置
```

完整参数与行为见 [`CLI.md`](./CLI.md#_4-8-secret)。

配置完成后运行自检命令确认密码库可正常解锁、账号记录齐全：

```text
$ websculpt secret list
github: username, password, totp
reddit: username, password

$ websculpt secret check
backend: keepassxc (ready)
  github: ok
  reddit: ok
```

配置说明：

- 通过 CLI 写入的路径始终是绝对路径；手动编辑配置文件时，`database`、`keyfile` 必须是绝对路径或以 `~` 开头，相对路径会被拒绝。
- `executable` 可选；省略时从 `PATH` 查找，找不到时会按平台探测常见安装位置并给出可执行的配置建议。
- 修改 `secrets` 配置后无需重启 daemon，下一次读取凭据时直接生效。

---

## 4. 认证命令接口与编写

本地环境就绪后，即可为目标平台生成或编写 `auth-status`、`login`、`logout` 命令。每条命令由元数据 `manifest.json` 与入口脚本 `command.js` 组成，认证场景在这两处各有一套配套接口。

### 4.1 声明凭据依赖（`manifest.json`）

需要读取密码库的命令在 `manifest.json` 中通过 `secrets` 声明所需字段，运行时仅对已声明字段放行读取权限：

```jsonc
{
  "id": "github-login",
  "domain": "github",                     // 匹配 KeePassXC 同名记录
  "action": "login",
  "description": "Log in to GitHub using configured credentials",
  "runtime": "browser",
  "requiresBrowser": true,
  "authRequired": "not-required",
  "secrets": {
    "required": ["username", "password"], // 必填字段
    "optional": ["totp"]                  // 可选字段
  }
}
```

| 声明状态 | `secret check`（按 `domain` 对账密码库） | `ctx.secrets.get` |
| :--- | :--- | :--- |
| **`required`** | 缺记录、重名或字段为空即报缺失 | 读不到抛出 `SECRET_NOT_FOUND` |
| **`optional`** | 未填不算缺失 | 读不到返回 `undefined` |
| **未声明** | 不检查 | 无权读取（未写 `secrets` 时不注入 `ctx.secrets`） |

校验命令时会静态检查字面量 `ctx.secrets.get("...")` 是否已在 `secrets` 中声明，未声明报错 `UNDECLARED_SECRET`；动态写法由运行时按声明校验。

需要无值开关的命令（如人工登录的 `wait`）在 `parameters` 中显式声明 `type`：

```jsonc
"parameters": [
  { "name": "wait", "type": "boolean", "description": "Wait for manual verification" }
]
```

- `type` 仅接受 `"string"` 或 `"boolean"`，声明其他值会返回 `INVALID_PARAM_TYPE`；省略时按值参数（`--name <value>`）处理。
- `type: "boolean"` 的参数省略时，handler 收到的值为 `"false"`；若声明 `default`，必须是 JSON boolean。

### 4.2 运行时工具接口（`ctx`）

浏览器命令通过可选第 4 参数 `ctx` 使用运行时提供的认证工具，兼容既有三参数脚本：

```js
export default async (page, params, cwd, ctx) => {
  // 读取当前 domain 的凭据字段（"username" | "password" | "totp"；totp 返回实时生成的 6 位动态码）
  const value = await ctx.secrets.get(field);

  // 轮询直到 check() 返回真值（默认超时 120 秒）
  // 返回 { ok: true, value } 或 { ok: false, reason: "timeout" | "aborted" | "page_closed" }
  const res = await ctx.waitUntil(check, { timeoutMs: 120000, intervalMs: 1000 });

  // 默认清除指定域名的 localStorage 与当前页 sessionStorage（不动 Cookie）
  await ctx.clearDomainStorage(["github.com"]);
  // 若服务端注销后仍有残留认证 Cookie，按名称显式清理（或传 cookies: true 清全域）
  await ctx.clearDomainStorage(["github.com", ".github.com"], { cookies: ["user_session"] });
};
```

| 方法 | 适用场景 | 运行时保障 |
| :--- | :--- | :--- |
| `ctx.secrets.get(field)` | 账密自动登录 | 首次调用时才解锁密码库；输出与异常中的 `password` / `totp` 自动脱敏为 `***`（保留 `username`） |
| `ctx.waitUntil(check, options?)` | 扫码等交互式等待 | 立即首检、检测不重叠；统一监听超时、协作取消与手动关页。等待本身不关闭页面，`login` 页签由执行器在任意退出路径关闭 |
| `ctx.clearDomainStorage(domains, options?)` | `logout` 清理本地会话 | 默认仅清 `localStorage` 与当前页 `sessionStorage`；按需通过 `options.cookies` 精准删指定 Cookie，避免误删风控通行证，且不影响其他平台及共享主账号 |

补充边界：

- `ctx.waitUntil()` 的 `timeoutMs` / `intervalMs` 须为有限正数；`check` 抛出的异常原样传播，不会转为未登录、超时或关页。
- `ctx.clearDomainStorage()` 清理 Cookie 时 domain 大小写不敏感（`github.com` 与 `.github.com` 互不包含），不清除 IndexedDB 或 Service Worker；无效输入在修改任何存储前即报错。

### 4.3 典型命令示例

以下示例展示了 `auth-status`、账密 `login`、扫码 `login (--wait)` 与 `logout` 的基本结构（`login` 中的 `checkAuthStatus` 为各平台复用的登录态检测逻辑）。

::: code-group

```js [auth-status]
// 只读检测；未登录时正常返回 loggedIn: false，不抛错
export default async (page, params, cwd, ctx) => {
  await page.goto("https://github.com/settings/profile", { waitUntil: "domcontentloaded" });
  if (page.url().includes("/login")) {
    return { loggedIn: false };
  }
  const account = await page.locator('meta[name="user-login"]').getAttribute("content");
  return account ? { loggedIn: true, account } : { loggedIn: false };
};
```

```js [账密 login]
// manifest.json 声明 secrets: { required: ["username", "password"], optional: ["totp"] }
export default async (page, params, cwd, ctx) => {
  const status = await checkAuthStatus(page);
  if (status.loggedIn) return { loggedIn: true, account: status.account };

  const user = await ctx.secrets.get("username");
  const pass = await ctx.secrets.get("password");
  await page.goto("https://github.com/login");
  await page.fill("#login_field", user);
  await page.fill("#password", pass);
  await page.click("input[type=submit]");
  // 若出现 2FA 页面，再按需读取实时 6 位动态码（未配置时返回 undefined）
  if (page.url().includes("/two-factor")) {
    const totp = await ctx.secrets.get("totp");
    if (totp) await page.fill("#app_totp", totp);
  }
  return { loggedIn: true, account: user };
};
```

```js [扫码 login (--wait)]
// manifest.json 在 parameters 中声明 { "name": "wait", "type": "boolean" }；省略时进入 handler 的值为 "false"
export default async (page, params, cwd, ctx) => {
  const status = await checkAuthStatus(page);
  if (status.loggedIn) return { loggedIn: true, account: status.account };

  const loginUrl = "https://www.xiaohongshu.com/";
  await page.goto(loginUrl);
  if (params.wait !== "true") {
    const err = new Error("[MANUAL_LOGIN_REQUIRED] 该平台需要人工扫码完成登录");
    err.code = "MANUAL_LOGIN_REQUIRED";
    err.loginUrl = loginUrl; // 附加字段会原样写入输出 JSON 的 error 中
    throw err;
  }

  const res = await ctx.waitUntil(
    async () => {
      const s = await checkAuthStatus(page);
      return s.loggedIn ? s : null;
    },
    { timeoutMs: 120000 },
  );
  if (!res.ok) {
    const err = new Error("[MANUAL_LOGIN_REQUIRED] 扫码登录未完成");
    err.code = "MANUAL_LOGIN_REQUIRED";
    err.loginUrl = loginUrl;
    err.reason = res.reason;
    throw err;
  }
  return { loggedIn: true, account: res.value.account };
};
```

```js [logout]
export default async (page, params, cwd, ctx) => {
  await page.goto("https://github.com/logout");
  await page.click("button[type=submit]");
  await ctx.clearDomainStorage(["github.com"]);
  return { loggedOut: true };
};
```

:::

### 4.4 编写与验收规范

编写认证命令时需遵循以下要点：

- **写账密 `login` 前先查凭据**：先运行 `websculpt secret check <domain>` 确认密码库记录就绪，缺库或漏录时先在 KeePassXC 中补齐再实测。
- **`auth-status` 不靠 Cookie 判登**：优先通过站点轻量用户信息接口或受保护页面校验登录态，避免游客 Cookie 导致误判。账号元信息元素（如 `meta[name="user-login"]`）缺失属于页面结构或检测异常，应报错，不能返回 `loggedIn: false`。
- **`logout` 不退出共享主账号**：对 YouTube 等与主账号共享会话的平台，仅清理本平台站点域名，不登出 Google 等共享主账号。只有目标平台可以独立撤销会话时才返回 `loggedOut: true`；无法拆分共享会话时不提供 `logout` 或返回明确的不支持错误。
- **清理失败不返回虚假成功**：服务端注销已执行但本地 Cookie 或存储清理失败时，`logout` 必须返回错误；已发生的服务端注销和部分本地清理不做事务回滚。

交付前完成以下最小验收：

1. 未登录时，`auth-status` 返回 `loggedIn: false`（不抛错）；检测异常时返回错误而不是 `loggedIn: false`。
2. 连续执行两次 `login` 均成功，且第二次直接返回（不重复填表或等待）。
3. `login --wait` 在扫码成功、超时、手动关页和第一次 `Ctrl+C` 时均结束并回收页签；第一次 `Ctrl+C` 返回 `reason: "aborted"` 且退出码为 `130`。
4. 全程输出与日志中无明文密码。
5. 执行 `logout` 后仅本平台登录态失效，旧会话凭据被服务端拒绝，其他已登录平台与共享主账号不受影响。

---

## 5. 跨机迁移与共享

命令资产与凭据数据严格分离。更换设备或与他人共享命令库时，按三步完成迁移：

1. **导出命令包**（仅含命令代码与元数据，不含凭据数据）：

   ```bash
   websculpt command export --to ./commands-bundle
   ```

2. **准备目标环境的密码库**：自己换机时，通过安全渠道将 `.kdbx` 与 `.keyx` 同步到新机器并配置 `~/.websculpt/config.json`；与他人共享时，对方直接使用各自本地的密码库即可。

3. **导入命令并核对凭据**：

   ```bash
   websculpt command import --from ./commands-bundle
   websculpt secret check
   ```

   若存在尚未录入的平台记录或必填字段，`secret check` 会列出缺失清单，按提示在 KeePassXC 中补齐即可。非 dry-run 导入实际安装或覆盖了声明凭据的命令时，CLI 也会返回 `SECRETS_CHECK_RECOMMENDED` 提示，提醒执行上述核对。

::: warning 浏览器会话不可跨系统复制
浏览器登录态（Cookie）绑定当前系统密钥，不可跨操作系统直接复制 Profile。跨系统换机时仅同步 `.kdbx` 密码库，浏览器会话需在新机器重建（账密平台可直接用 `<domain>/login` 自动恢复）。
:::

---

## 6. 凭据命令与错误码参考

面向脚本集成与排错，以下汇总 `websculpt secret` 的结构化输出与统一错误码。

### 6.1 `websculpt secret` 命令

凭据的增删改在 KeePassXC 客户端中完成，CLI 提供配置管理与只读核对命令；默认输出文本，在子命令前加 `-f json` 输出 JSON：

| 命令 | 作用 | 检查范围 / 说明 |
| :--- | :--- | :--- |
| `websculpt secret config` | 查看当前 KeePassXC 连接配置 | 未配置时返回 `configured: false`；不输出任何凭据值 |
| `websculpt secret config set` | 首次写入或增量更新 `secrets` 配置 | 参数、互斥选项与验证行为见 [`CLI.md`](./CLI.md#_4-8-secret) |
| `websculpt secret config clear` | 幂等移除 `secrets` 配置 | 保留其他字段；合法 JSON 中结构非法的 `secrets` 也可直接清除 |
| `websculpt secret check [domain]` | 检查密码库能否正常解锁，并核对平台账号记录是否齐全 | 省略 `domain` 时按完整有效命令注册表的 `secrets.required` 核对（不受项目 scope 过滤）；指定 `domain` 时查唯一同名记录（有命令声明时同时校验必填字段） |
| `websculpt secret list` | 列出密码库中已录入的平台与字段 | 仅输出 `domain` 与字段名 |

`secret check` 仅在密码库可用且全部检查通过时返回 `success: true`，典型 JSON 输出如下：

::: code-group

```json [secret check 缺漏]
{
  "success": false,
  "backend": "keepassxc",
  "error": {
    "code": "SECRET_NOT_FOUND",
    "message": "Missing required credentials for 1 domain: reddit"
  },
  "results": [
    { "domain": "github", "status": "ok" },
    { "domain": "reddit", "status": "missing", "code": "SECRET_NOT_FOUND", "missing": ["username", "password"] }
  ]
}
```

```json [secret check 密码库不可用]
{
  "success": false,
  "error": {
    "code": "SECRETS_UNAVAILABLE",
    "message": "KeePassXC CLI \"keepassxc-cli\" was not found on PATH. Install KeePassXC or run \"websculpt secret config set --executable <path>\"."
  }
}
```

```json [secret config set]
{
  "success": true,
  "config": {
    "backend": "keepassxc",
    "unlock": "keyfile",
    "database": "/path/to/websculpt.kdbx",
    "keyfile": "/path/to/websculpt.keyx",
    "executable": "/usr/bin/keepassxc-cli"
  },
  "verified": true,
  "detectedExecutable": "/usr/bin/keepassxc-cli"
}
```

```json [secret list]
{
  "success": true,
  "backend": "keepassxc",
  "entries": [
    { "domain": "github", "fields": ["username", "password", "totp"] },
    { "domain": "reddit", "fields": ["username", "password"] }
  ]
}
```

:::

读取凭据时（`secret list` / `secret check`），`SECRETS_UNAVAILABLE` 的 message 会区分未配置、配置非法、CLI 缺失、database/keyfile 不可读和解锁失败五类诊断，并给出对应修复方向；这类错误的 error 对象只包含 code 与 message，不透传 KeePassXC 原始输出。`secret config set` 的参数或写入错误同样使用该错误码，但 message 直接说明问题。

### 6.2 统一错误码

以下错误与认证、环境或 CLI 与 daemon 的连接状态有关，需先按建议动作处理后再重试（业务命令遇站点拦截或验证码仍返回 `BLOCKED`）：

| 错误码 | 触发来源 | 触发场景 | 建议处理动作 |
| :--- | :--- | :--- | :--- |
| `AUTH_REQUIRED` / `AUTH_EXPIRED` | 业务采集命令 | 检测到未登录或会话已失效 | 调用 `<domain>/login`（不带 `--wait`）尝试续期 |
| `MANUAL_LOGIN_REQUIRED` | `<domain>/login` | 遇到扫码、短信、滑块、Magic Link，或 `--wait` 未完成（`reason` 为 `timeout` / `aborted` / `page_closed`） | 展示 `loginUrl`，或执行 `websculpt <domain> login --wait` 等待扫码完成 |
| `COMMAND_CANCELLED` | daemon（协议级 `cancel`） | 调用方通过 `cancel` 协作取消非 `login --wait` 的 run；CLI 自身只在 `login --wait` 时发送取消 | 按需重试；`login --wait` 的协作取消返回 `MANUAL_LOGIN_REQUIRED` 与 `reason: "aborted"` |
| `CLIENT_DISCONNECTED` | daemon | 调用方连接断开，命令被强制终止 | 重新连接后重试；daemon 会在有界清理后释放会话与同域锁 |
| `SECRETS_UNAVAILABLE` | 需要凭据的命令 | 未配置 `secrets`、`secrets` 配置非法、缺少 `keepassxc-cli`、`.kdbx` / `.keyx` 无法读取或解锁失败 | 按 message 诊断使用 `websculpt secret config set` 修复配置，或运行 `websculpt secret check` 复验环境 |
| `SECRET_NOT_FOUND` | 需要凭据的命令 | 密码库可正常解锁，但缺少对应 `domain` 记录、缺少字段或存在同名冲突 | 在 KeePassXC 中补录记录或清理重复项 |

扩展命令失败输出示例（`reason` 仅在人工等待未完成时出现）：

```json
{
  "success": false,
  "command": "xiaohongshu/login",
  "error": {
    "code": "MANUAL_LOGIN_REQUIRED",
    "message": "该平台需要人工扫码完成登录",
    "loginUrl": "https://www.xiaohongshu.com/",
    "reason": "timeout"
  },
  "meta": {
    "duration": 1240,
    "finishedAt": "2026-06-01T08:01:00.000Z"
  }
}
```
