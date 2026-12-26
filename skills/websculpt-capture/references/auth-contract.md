# 认证命令契约

> 适用于沉淀 `auth-status`、`login`、`logout` 或声明了 `secrets` 的 `browser` runtime 命令。与 `browser-contract.md` 配套使用，不重复基础运行时规则。

## 1. 三条认证命令契约

每个平台的登录态由 `auth-status`、`login`、`logout` 三条独立命令管理，业务采集命令只管采集本身。三条认证命令自身不要求预先登录，因此 `manifest.json` 中 `authRequired` 均填 `"not-required"`。

| 命令 | 职责 | 返回 `data` | 关键约定 |
|------|------|------------|---------|
| `<domain>/auth-status` | 只读检测当前会话是否有效 | `{ loggedIn: boolean, account?: string }` | `account` 默认不返回（返回值会写入执行日志，避免 PII 泄露），仅调用方明确需要时返回；未登录正常返回 `loggedIn: false`，不抛错；失败分类优先看导航 HTTP 状态码（403 → `BLOCKED`、429 → `RATE_LIMITED`、5xx → `UPSTREAM_ERROR`）再判结构漂移，不可将异常或拦截冒充未登录；以互斥页面结构或官方状态 API（区分业务码）为准，不单靠 Cookie / title / URL 判登 |
| `<domain>/login` | 建立或续期平台会话 | `{ loggedIn: true, account?: string }` | 先检测状态，已登录无论参数直接幂等返回（不填表、不等待、不读密码库）；判态不明或矛盾时抛 `DRIFT_DETECTED`，不盲目跳转填表；单次调用只做一次自动尝试，遇风控、验证码或需人工介入时转 `MANUAL_LOGIN_REQUIRED`，账密提交失败抛 `EXEC_FAILED`，不在命令内重试；同域 `login`/`logout` 由运行时自动串行 |
| `<domain>/logout` | 服务端注销并清理本平台存储 | `{ loggedOut: true }` | 未登录或点击前会话已过期均按幂等成功返回并继续清理存储；清理失败必须抛错，不可返回虚假成功；不得登出 Google 等共享主账号（无法隔离时不提供 `logout`；若确需提供，仅允许清理本域会话，并在文档与 manifest 中明确声明为本地登出、不注销主账号） |

## 2. 多方式登录参数约定

同一平台同时提供多种登录入口时，应将页面实际提供的可用方式与第三方入口纳入 `--method` / `--provider` 统一控制；仅有一条入口的平台可省略 `--method`。`auth-status` 与 `logout` 不接受这些参数。

- **`--method`（`string`，可选）**：取值限定为 `password` / `sso` / `sms` / `qr` / `email`，**不设 `auto`**。不传时使用 `manifest.json` 中声明的 `default`；一次调用只走一条路径，失败**禁止**自动 fallback 到其他方式。选中具体方式后应自动切入对应登录视图。
- **`--provider`（`string`，可选，仅对 `--method sso` 生效）**：同一平台提供多个第三方授权入口（如 `google` / `github` / `apple`）时使用，默认取 `manifest.json` 的 `default`；支持 `manual`（仅打开登录页由用户自选）。传具体 Provider 时应自动跳转至该 Provider 的授权页；失败**禁止**自动切换其他 Provider；不支持的值抛 `INVALID_PARAM` 并列出 `supported providers: ...`。
- **`--wait`（`type: "boolean"`）**：保持页面并等待人工完成验证，建议在命令层显式传 `timeoutMs: 300000`（5 分钟，覆盖引擎默认 120s）。**仅限真正需要人工输入凭据或过验证的场景**（人工输密码/2FA、验证码/滑块/人机校验、扫码、短信/邮件动态码、第三方 SSO 授权确认）；对这类方式，不带 `--wait` 时只打开登录页并返回 `MANUAL_LOGIN_REQUIRED` + `loginUrl`。
- **凭据与错误处理**：
  - 多入口平台中，仅 `password` 依赖账密，其他方式不依赖，因此 `manifest.secrets` 应放进 `optional`，由命令按 `--method` 检查，避免非账密方式受密码库校验阻断。
  - `--method password` 缺凭据时由命令抛 `AUTH_REQUIRED`（不主动抛运行时错误 `SECRET_NOT_FOUND`），错误消息须包含 `supported methods: ...` 与可直接重试的命令示例。
  - 不支持的 `--method` 值抛 `INVALID_PARAM`，错误消息列出 `supported methods: ...`。

## 3. `ctx` 认证接口

实现上述命令时，运行时通过第 4 参数 `ctx` 提供三项专用能力——账密 `login` 读凭据、扫码/风控 `login --wait` 做交互等待、`logout` 清本平台存储（SSO 等直接复用浏览器主账号的平台无需调用它们）：

| 接口 | 用途 | 关键约束 |
|------|------|---------|
| `await ctx.secrets.get(field)` | 读取当前 `domain` 已声明的 `username` / `password` / `totp` | 首次调用才解锁密码库；`optional` 缺失返回 `undefined`；`totp` 返回实时 6 位动态码。**严禁**打印、返回、写文件或拼进错误消息 |
| `await ctx.waitUntil(check, options?)` | 轮询等待扫码或人工验证完成（引擎默认 `timeoutMs: 120000`, `intervalMs: 1000`；人工 `--wait` 建议显式传 `{ timeoutMs: 300000, intervalMs: 2000 }`） | 立即首检；返回 `{ ok: true, value }` 或 `{ ok: false, reason: "timeout" \| "aborted" \| "page_closed" }`。`check` 抛出的异常原样传播，不要把检测异常吞成 `null` |
| `await ctx.clearDomainStorage(domains, options?)` | 清除指定域名的 `localStorage` 与当前页 `sessionStorage`；可选通过 `{ cookies: ["name"] }` 或 `{ cookies: true }` 清理 Cookie | 默认不动 Cookie（避免误删 Cloudflare 等风控 Cookie）；仅在服务端注销后实测仍有认证 Cookie 残留时显式传 `cookies`（domain 精确匹配），**禁止**在 Cloudflare 等风控站点使用 `{ cookies: true }` |

## 4. 实现要点与写法参考

通用实现要点：

- **表单与登出交互**：操作真实可见 UI——填表前先清空字段（防密码管理器自动填充）、将 `username` 视作不透明标识符、点击页面真实提交按钮（保留隐藏 CSRF）且不主动勾选 remember me；登出优先点击可见菜单项或从页面读取实时 `href`（不硬编码或拼接带会话 token 的 URL，也不写入日志或错误消息）；交互触发 POST 跳转时容忍导航中断，以最终状态复核为准。
- **轻度拟人化与 SSO 边界**：账密填写与站点内登录/登出点击可加入轻度拟人化（2 秒上限仅计人为随机停顿，不压缩页面渲染、水合等功能性等待），像真实用户即可；SSO 触发新弹窗/页面时仅跟踪本次新开页面、不碰用户已有标签页；若第三方账号选择页仅存在唯一已登录账号（无选择歧义），允许自动点击继续；进入多账号选择、第三方未登录/2FA/验证码风控，或 OAuth 权限授权确认页即转人工（**严禁自动点击第三方权限授权同意，也不在 `--wait` 人工路径下做任何自动鼠标/输入操作**）。
- **风控、弹窗与中间页**：风控元素存在不等于生效，以实际可见且阻断流程为准（如忽略后台常驻的不可见验证码 iframe）；遇验证码/滑块/Cloudflare 即转 `MANUAL_LOGIN_REQUIRED`，不重试、不绕过。Cookie 同意条、引导/公告或可恢复的普通提示框、协议勾选、切换登录方式 Tab 等**常规 UI 交互应由代码自行处理**，不要当作人工介入轻易抛 `MANUAL_LOGIN_REQUIRED` 或拉起 `--wait`；表单校验错误、未知报错弹窗等非人工验证类失败应按实情抛 `EXEC_FAILED` / `DRIFT_DETECTED`（附页面提示文本）。`--wait` 轮询期间须容忍跨域/回调/拦截中间页（`checkAuthStatus` 返回 `null` 继续等待，不误判 `DRIFT_DETECTED`），并在文档中提示用户在 daemon 打开的同一页面完成操作。

以下给出常见认证命令骨架，其中 `checkAuthStatus` 为复用该平台 `auth-status` 逻辑的内部辅助函数（写在 `command.js` 内，不要跨命令 import `auth-status`）；SSO `login` 流程较直接，按前文契约组合即可。

### 账密登录（含可选 2FA）

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true };

const user = await ctx.secrets.get("username");
const pass = await ctx.secrets.get("password");
// ... 先清空输入框，再轻度拟人化填写并点击页面提交按钮
if (page.url().includes("/two-factor")) {
  const totp = await ctx.secrets.get("totp");
  if (totp) await page.fill("#app_totp", totp);
}
// 等待跳转后复核登录态再返回成功；遇 CAPTCHA / 异常验证直接抛 MANUAL_LOGIN_REQUIRED，不重试不绕过
const verified = await checkAuthStatus(page);
if (!verified.loggedIn) {
  const err = new Error("[EXEC_FAILED] 提交登录后会话未建立");
  err.code = "EXEC_FAILED";
  throw err;
}
return { loggedIn: true };
```

### 扫码 / 短信 / 邮件 / 风控登录（`--wait`）

`manifest.json` 需声明 `{ "name": "wait", "type": "boolean" }`；IPC 对 `MANUAL_LOGIN_REQUIRED` 仅白名单透传 `loginUrl` 与 `reason` 两个附加字段：

```js
const status = await checkAuthStatus(page);
if (status.loggedIn) return { loggedIn: true };

const loginUrl = "https://example.com/login";
await page.goto(loginUrl);
if (params.wait !== "true") {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] 该平台需要人工完成验证");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  throw err;
}

const res = await ctx.waitUntil(async () => {
  const s = await checkAuthStatus(page); // 跨域/中间页返回 null 继续等待
  return s?.loggedIn ? { loggedIn: true } : null;
}, { timeoutMs: 300000, intervalMs: 2000 });

if (!res.ok) {
  const err = new Error("[MANUAL_LOGIN_REQUIRED] 人工验证未完成");
  err.code = "MANUAL_LOGIN_REQUIRED";
  err.loginUrl = loginUrl;
  err.reason = res.reason;
  throw err;
}
return res.value;
```

### 退出登录（`logout`）

```js
await page.goto("https://example.com/logout");
await page.click("button[type=submit]");
// 复核未登录状态后，默认只清 localStorage / sessionStorage；若实测仍有认证 Cookie 残留，再按名传 { cookies: ["sid"] }
await ctx.clearDomainStorage(["example.com"]);
return { loggedOut: true };
```

## 5. 沉淀顺序与安装后测试

认证命令依赖本机密码库或真实登录态且通常参数极少，按以下口径配合 `SKILL.md` 的 capture 流程执行：

- **编写账密 `login` 前**：先运行 `websculpt secret check <domain>` 确认本机密码库记录齐全（注意该命令仅校验条目与字段存在，不校验密码值正确）；缺库或漏录时加载 `websculpt-secret` 引导补齐，再继续实测。
- **沉淀与发布顺序**：检测逻辑需先写好，发布顺序按浏览器当前登录态决定——**已登录时按 `logout` → `login` → `auth-status`，未登录时按 `login` → `logout` → `auth-status`**，用前一条命令制造下一条的验收状态，减少人工切换与登录态抖动。
- **测试编排与风控**：
  - 测试前记录初始登录态，明确结束状态与恢复路径；注销前先确认可恢复（扫码/短信类提前告知用户），测完按需恢复。
  - **控制认证切换频率**：同一平台的真实 `logout` 与 `login` 之间建议间隔 1–3 分钟（强风控站点取上限）；遇失败、挑战或限流时立即停止连续重试，待排查或冷却后再试，避免短时间反复切换登录态。多方式登录先自动跑完无副作用分支（no-wait / 缺凭据 / 非法 `--method`），最后在用户确认就绪后只跑一次真实 `--wait`（二维码是一次性凭据，不得写入日志、命令输出或共享渠道）。
  - 禁止为了测试错误分支提交假凭据制造失败登录；遇到主页面/核心接口 403 或 CAPTCHA 拦截时暂停自动重试，交由用户人工处理或冷却后再继续。
- **安装后测试**：按状态与分支覆盖验收，替代普通命令的“多组参数组合”：
  - `auth-status`：未登录返回 `loggedIn: false`（不抛错）；已登录返回 `loggedIn: true`；拦截或检测异常时抛对应错误码。
  - `login`（账密 / SSO）：未登录成功登录；连续执行两次，第二次直接返回（不重复填表或读库）；输出与日志无明文密码。
  - `login`（扫码 / 短信 / 邮件 / 风控）：不带 `--wait` 立即返回 `MANUAL_LOGIN_REQUIRED` 与 `loginUrl`；带 `--wait`（后台启动）覆盖人工完成及超时/关页/取消退出。
  - `logout`：注销后本平台登录态及服务端旧会话均失效；重复执行幂等成功；其他平台、风控 Cookie 与共享主账号不受影响。
