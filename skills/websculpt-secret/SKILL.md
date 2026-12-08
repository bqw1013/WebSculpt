---
name: websculpt-secret
description: 需要为 WebSculpt 托管网站账号密码以支持自动登录，配置、迁移或排查本机 KeePassXC 密码库与平台凭据条目，或遇到 `SECRETS_UNAVAILABLE`、`SECRET_NOT_FOUND`、`SECRETS_CHECK_RECOMMENDED` 时加载。
---

# WebSculpt Secret

部分站点需要登录后才能采集，长期使用中登录态会过期、换机也需重登，因此需要 WebSculpt 自动完成登录与续期。若将账号密码直接写进命令参数或发进对话，明文就会暴露在对话上下文与日志中。

为此，WebSculpt 通过本地 KeePassXC 密码库隔离凭据：运行时只读消费密码库，明文凭据全程留在本地密码库内部，不经过对话与命令行。

---

## 一、诊断现状与路由

仅账密登录平台需要密码库；若用户目标仅为扫码、短信风控、SSO 或免登录平台，直接说明无需配置并结束。

确认需要账密托管后，先查连接配置，已配置时继续校验密码库与凭据：

```bash
websculpt -f json secret config        # 未配置返回 configured: false；配置损坏时报错
websculpt -f json secret check         # 已配置时执行，校验解锁与必填凭据
```

按结果分流（向用户转述时用自然语言，不直接暴露 `configured: false` 等内部状态码）：

- **全部通过（`success: true`）** → 无新增平台需求时直接结束；要为新平台预建条目，跳到 **三、补齐平台条目与验收**
- **未配置（`configured: false`）** → 进入 **二、接入或新建密码库**
- **`SECRETS_UNAVAILABLE`** → 按报错提示修复：配置损坏则先运行 `websculpt secret config clear` 清理，再进入 **二、接入或新建密码库**；解锁失败则重点排查是否误设主密码或密钥文件不配套，同时告知用户清空主密码不会丢失已有条目、无需重建库，保存后复核即可
- **`SECRET_NOT_FOUND`** → 密码库已就绪，直接跳到 **三、补齐平台条目与验收**

---

## 二、接入或新建密码库

自动登录在后台运行时无法弹窗输主密码，而日常个人密码库又不能去掉主密码。因此需要单独建一个无主密码的**专用库**——由本地一对文件组成，`.kdbx` 加密存放各平台账号，`.keyx` 作为密钥文件负责自动解锁。

先检测本机是否已安装 KeePassXC（`keepassxc-cli` 可用）。未安装时先告知用户下载安装，提醒装完后回来继续、先不必在软件里建库，就绪后再按情况分流：

- **已有符合要求的专用库**（如换机迁移过来的库） → 直接跳到 **2. 绑定到 WebSculpt**
- **没有专用库** → 确认用户偏好**由你代建**还是**用户自建**，进入第 1 步；若用户已明确偏好，直接进入对应分支，不必重复推销另一方式

### 1. 新建专用密码库

无论哪种方式，先按以下默认建议定好存放位置与分组（避开当前代码仓库目录）：

| 配置项 | 默认建议 | 说明 |
|---|---|---|
| 数据库 `.kdbx` | `~/websculpt-vault/websculpt.kdbx` | 放在用户主目录下 |
| 密钥文件 `.keyx` | `~/.websculpt/websculpt.keyx` | 与 `.kdbx` 分目录存放 |
| 分组名 `group` | `WebSculpt`（可选） | 留空则放根目录；须与绑定配置一致 |

> **面向用户表达**：对方不熟悉 KeePassXC 时，用“密码本、密钥文件、文件夹”等日常说法简要交代上述概念，默认路径按当前操作系统展示具体主目录写法而非仅写 `~/`。

#### 由你代建

一次性把上述默认方案发给用户确认或微调，不要拆成多轮发问。确认后按当前操作系统生成 `.keyx` 密钥文件，再调用 `keepassxc-cli` 创建无主密码 `.kdbx` 及分组。

#### 用户自建

只给用户以下精简步骤，明确告知向导中的加密设置等其余选项一律保持默认：

1. 打开 KeePassXC 新建数据库，按上表选好 `.kdbx` 位置。
2. 到设置凭据一步时，**主密码留空**，勾选密钥文件并生成 `.keyx`。
3. 按需新建分组，完成后将两个文件路径与分组名回复给你（或自行执行第 2 步绑定）。

若目标账密平台此时已明确，可先按第三章完成筛查并一并附上精确 `domain` 名单，方便用户在 GUI 建库时顺手录入保存，减少往返。

### 2. 绑定到 WebSculpt

禁止手改 `~/.websculpt/config.json`，统一通过 CLI 写入与验证：

```bash
websculpt secret config set --database <path> --keyfile <path> --group <name>  # 首次绑定，--group 可选
websculpt secret config set --group <name>                                     # 已有配置时增量更新单项
```

绑定完成后运行 `websculpt -f json secret check`：若有缺失条目直接进入下一章；若全部通过，顺带询问用户是否需要为某个账密平台准备条目，需要则进入下一章，否则收尾。

---

## 三、补齐平台条目与验收

建好密码库后不必为所有平台预建条目，仅在已有账密命令缺少凭据，或用户主动提出为特定平台启用账密登录时按需补齐。由于运行时按命令的 `domain` 严格定位账号，手建容易拼错大小写或放错分组，因此默认先由你核对精确 `domain` 并建好空占位，再交由用户在 GUI 填入账密。

### 1. 筛查适用平台并确认名单

1. **筛除不适用平台**：只为确认可走账密登录的平台建条目。依赖扫码、短信验证码、强风控、SSO 或免登录的平台无法通过密码库自动登录，直接排除，不向用户建议建条目。
2. **核对精确 `domain` 并排重**：已有命令缺凭据时，以 `websculpt -f json secret check` 的缺失清单为准；用户新提已有命令的平台时，对照 `manifest.json` 或 `websculpt command domains` 确认准确名称；尚未录制命令的平台，与用户约定精确 `domain` 并提醒后续录命令时严格沿用大小写。最后用 `websculpt -f json secret list` 盘点已有条目，不调用 `keepassxc-cli show` 读取密码值，同名条目直接跳过。
3. **经用户同意后再动手**：将筛出的待建 `domain` 建议给用户，待用户同意后再进入下一步。

### 2. 创建空占位条目

> **防覆盖注意**：通过 `keepassxc-cli` 写入占位条目前，先提醒用户**关闭 KeePassXC GUI 中打开的该数据库**。GUI 不会热重载外部修改，保存时会覆盖新建条目。

- 在配置 `group`（省略时为根目录）下直接按确认后的 `domain` 创建空条目，不嵌套子分组，标题严格区分大小写，不写入任何明文凭据。
- 若用户希望自己在 GUI 新建条目（或此前选择用户自建），跳过本步，直接将目标分组名与精确 `domain` 名单交给用户进入下一步。

### 3. 引导用户在 GUI 录入并保存

真实账号密码与 TOTP 始终由用户在 KeePassXC GUI 中亲自录入，严禁索要、接收或通过 CLI 写入明文：

1. 打开对应 `.kdbx`，解锁时**主密码留空并选择 `.keyx`**。
2. 在目标分组下打开（或按名单严格区分大小写新建）对应的 `domain` 条目，填入单行的 `username`、`password`（有 2FA 则设置 `totp`）。
3. **保存数据库**后通知你验收。

### 4. 验收

用户保存后复核结果，全部为 `ok` 即收尾：

```bash
websculpt secret check [domain]        # 省略 domain 核对全库，指定 domain 核对单平台
```

---

- `websculpt secret` 与 `keepassxc-cli` 各子命令的完整参数与行为，调用前均以各自 `--help` 为准。
- 编写或修复 `<domain>/auth-status`、`login`、`logout` 认证命令加载 `websculpt-capture` 或 `websculpt-maintain` Skill；导入或导出命令包加载 `websculpt-library` Skill。
