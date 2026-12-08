# 认证命令契约

> 适用于沉淀 `auth-status`、`login`、`logout` 或声明了 `secrets` 的 `browser` runtime 命令。与 `browser-contract.md` 配套使用，不重复基础运行时规则。

## 1. 三条认证命令契约

每个平台的登录态由 `auth-status`、`login`、`logout` 三条独立命令管理，业务采集命令只管采集本身。三条认证命令自身不要求预先登录，因此 `manifest.json` 中 `authRequired` 均填 `"not-required"`。

| 命令 | 职责 | 返回 `data` | 关键约定 |
|------|------|------------|---------|
| `<domain>/auth-status` | 只读检测当前会话是否有效 | `{ loggedIn: boolean, account?: string }` | 未登录正常返回 `loggedIn: false`，不抛错；页面结构异常或检测失败必须抛错（如 `DRIFT_DETECTED`），不可冒充未登录；不要仅靠 Cookie 判登 |
| `<domain>/login` | 建立或续期平台会话 | `{ loggedIn: true, account?: string }` | 先检测状态，已登录直接返回成功（不填表、不等待、不读密码库）；同域 `login`/`logout` 由运行时自动串行 |
| `<domain>/logout` | 服务端注销并清理本平台存储 | `{ loggedOut: true }` | 未登录时直接返回成功；清理失败必须抛错，不可返回虚假成功；不得登出 Google 等共享主账号（无法拆分时不提供 `logout`） |

## 2. `ctx` 认证接口

实现上述命令时，运行时通过第 4 参数 `ctx` 提供三项专用能力——账密 `login` 读凭据、扫码/风控 `login --wait` 做交互等待、`logout` 清本平台存储（SSO 等直接复用浏览器主账号的平台无需调用它们）：

| 接口 | 用途 | 关键约束 |
|------|------|---------|
| `await ctx.secrets.get(field)` | 读取当前 `domain` 已声明的 `username` / `password` / `totp` | 首次调用才解锁密码库；`optional` 缺失返回 `undefined`；`totp` 返回实时 6 位动态码。**严禁**打印、返回、写文件或拼进错误消息 |
| `await ctx.waitUntil(check, options?)` | 轮询等待扫码或人工验证完成（默认 `timeoutMs: 120000`, `intervalMs: 1000`） | 立即首检；返回 `{ ok: true, value }` 或 `{ ok: false, reason: "timeout" \| "aborted" \| "page_closed" }`。`check` 抛出的异常原样传播，不要把检测异常吞成 `null` |
| `await ctx.clearDomainStorage(domains, options?)` | 清除指定域名的 `localStorage` 与当前页 `sessionStorage`；可选通过 `{ cookies: ["name"] }` 或 `{ cookies: true }` 清理 Cookie | 默认不动 Cookie（避免误删 Cloudflare 等风控 Cookie）；仅在服务端注销后实测仍有认证 Cookie 残留时显式传 `cookies`（domain 精确匹配） |

## 3. 关键写法参考

以下给出常见认证命令骨架，其中 `checkAuthStatus` 为复用该平台 `auth-status` 逻辑的内部辅助函数（写在 `command.js` 内，不要跨命令 import `auth-status`）；SSO `login` 流程较直接，按前两节契约组合即可。

### 账密登录（含可选 2FA）

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true, account: status.account };

const user = await ctx.secrets.get("username");
const pass = await ctx.secrets.get("password");
// ... 填写并提交表单
if (page.url().includes("/two-factor")) {
  const totp = await ctx.secrets.get("totp");
  if (totp) await page.fill("#app_totp", totp);
}
// 等待跳转后复核登录态再返回成功；遇 CAPTCHA / 异常验证直接抛 MANUAL_LOGIN_REQUIRED 或 BLOCKED，不尝试绕过
const verified = await checkAuthStatus(page);
if (!verified.loggedIn) {
  const err = new Error("[EXEC_FAILED] 提交登录后会话未建立");
  err.code = "EXEC_FAILED";
  throw err;
}
return { loggedIn: true, account: verified.account ?? user };
```

### 扫码 / 风控登录（`--wait`）

`manifest.json` 需声明 `{ "name": "wait", "type": "boolean" }`；IPC 对 `MANUAL_LOGIN_REQUIRED` 仅白名单透传 `loginUrl` 与 `reason` 两个附加字段：

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true, account: status.account };

const loginUrl = "https://example.com/login";
await page.goto(loginUrl);
if (params.wait !== "true") {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] 该平台需要人工完成验证");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  throw err;
}

const res = await ctx.waitUntil(async () => {
  const s = await checkAuthStatus(page);
  return s.loggedIn ? s : null;
}, { timeoutMs: 120000 });

if (!res.ok) {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] 人工验证未完成");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  err.reason = res.reason;
  throw err;
}
return { loggedIn: true, account: res.value.account };
```

### 退出登录（`logout`）

```js
await page.goto("https://example.com/logout");
await page.click("button[type=submit]");
// 默认只清 localStorage / sessionStorage；若实测 auth-status 仍为 true，再按残留名传 { cookies: ["sid"] }
await ctx.clearDomainStorage(["example.com"]);
return { loggedOut: true };
```

## 4. 编写前检查与安装后测试

认证命令依赖本机密码库或真实登录态且通常参数极少，按以下口径配合 `SKILL.md` 的 capture 流程执行：

- **编写账密 `login` 前**：先运行 `websculpt secret check <domain>` 确认本机密码库记录齐全；缺库或漏录时加载 `websculpt-secret` 引导补齐，再继续实测。
- **沉淀顺序与会话保护**：推荐按 `auth-status` → `login` → `logout` 顺序沉淀；测试会注销现有登录态的分支前，先确认可恢复（扫码类需提前告知用户），测完按需恢复登录态。
- **安装后测试**：按状态与分支覆盖验收，替代普通命令的“多组参数组合”：
  - `auth-status`：未登录返回 `loggedIn: false`（不抛错）；已登录返回 `loggedIn: true`；检测异常时抛错。
  - `login`（账密 / SSO）：未登录成功登录；连续执行两次，第二次直接返回（不重复填表或读库）；输出与日志无明文密码。
  - `login`（扫码 / 风控）：不带 `--wait` 立即返回 `MANUAL_LOGIN_REQUIRED` 与 `loginUrl`；带 `--wait`（后台启动）覆盖扫码成功及超时/关页/取消退出。
  - `logout`：注销后本平台登录态及服务端旧会话均失效；重复执行幂等成功；其他平台与共享主账号不受影响。
