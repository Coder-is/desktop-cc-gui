# `ccgui://` 深链接

网页（比如 ccpl 号池的「在 CC GUI 中登录」按钮）或别的程序可以用 `ccgui://` 链接把 ccpl 令牌或一个渠道交给 CC GUI。CC GUI 收到后弹确认框，**用户核对并点「导入」之后才执行**，绝不自动导入。

实现：`src-tauri/src/deep_link.rs`（注册、校验、排队）、`src/features/deep-link/`（确认框）。

## 两种链接

```
ccgui://v1/ccpl-login?baseUrl=<地址>&token=<sk-…>&name=<可选显示名>
ccgui://v1/channel?engine=<引擎>&name=<名称>&baseUrl=<地址>&apiKey=<Key>&model=<可选>&remark=<可选>
```

- `v1` 是协议版本，后面是动作（`ccpl-login` / `channel`），写错都会被拒绝。
- 参数名区分大小写（`baseUrl` 不能写成 `baseurl` / `base_url`）。
- 值的首尾空白会去掉，空值当作没写；文档以外的参数（比如 `utm_source`）不认也不报错。

### `ccpl-login`：用 ccpl 令牌登录

| 参数 | 必填 | 说明 |
|---|---|---|
| `baseUrl` | 是 | ccpl 服务器根地址，如 `https://pool.example.com`（带不带结尾的 `/v1` 都行） |
| `token` | 是 | 令牌，`sk-` 开头、不含空白 |
| `name` | 否 | 只在确认框里显示的名称（比如号池名），写入的渠道仍叫 `ccpl` |

确认后走「设置 → 账号」同一套流程：先用令牌请求 `GET /v1/me` 验证，服务器认了才保存账号，再按令牌所属分组写对应引擎（Claude / Codex / Grok / 反重力）的 ccpl 渠道。验证失败什么都不保存，服务器给的原因显示在确认框里。

- **不切换当前渠道**：账号页的「设为当前渠道」默认是开的，链接导入不开；用户可在「设置 → 账号 → 渠道」里点「切回 ccpl」。
- 已经登录了别的服务器或令牌时，确认框提示「会替换当前账号」。
- 明文 http 地址只允许本机（`localhost` / `127.0.0.1` / `[::1]`），这是账号登录本身的规则：链接能打开确认框，但导入会报「明文 http 会泄露密码」。

### `channel`：导入一个渠道

| 参数 | 必填 | 说明 |
|---|---|---|
| `engine` | 是 | `claude` / `codex` / `grok` / `agy`（反重力）/ `kimi` / `codebuddy` |
| `name` | 是 | 渠道名 |
| `baseUrl` | 是 | 接口地址，按该 CLI 的惯例写（见下） |
| `apiKey` | 是 | Key，不含空白 |
| `model` | 否 | 默认模型，不含空白；不写就用 CLI 自己的默认模型 |
| `remark` | 否 | 备注 |

只收渠道里地址和 Key 会真正生效的引擎（`provider_files::env_mapping` 给它们映射了地址和 Key）。pi、omp、opencode 等的地址写在它们自己的配置文件里，平铺的渠道对它们不起作用，这类引擎会被拒绝（`unknownEngine`）。

写入的渠道只包含链接里的字段，不额外加模型映射或模板设置（中转站提供的若是 CLI 自己的模型 id，模型列表照旧是 CLI 自己的）；它在「设置 → CLI」的渠道列表里和手动添加的渠道一样显示、编辑：

| 引擎 | `baseUrl` 怎么写 | 写入内容 |
|---|---|---|
| `claude` | Anthropic 接口根地址，不带 `/v1`，如 `https://api.example.com` | `name` / `baseUrl` / `apiKey` / `model` / `remark`，发送时映射成 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` |
| `codex` | OpenAI Responses 接口，一般带 `/v1` | 另带 `config.toml`（`wire_api = "responses"`、`model` 只在链接写了时才有）和 `auth.json`，与渠道对话框写的一致 |
| `grok` | OpenAI 兼容接口，一般带 `/v1` | 平铺字段 |
| `agy` | Gemini 原生接口根地址（agy 自己拼 `/v1beta`） | 平铺字段，发送时映射成 `GOOGLE_GEMINI_BASE_URL` / `GEMINI_API_KEY` |
| `kimi` | 该引擎的接口地址 | 平铺字段 |
| `codebuddy` | 该引擎的接口地址 | 平铺字段 |

确认框里：

- 「导入后切换到这个渠道」默认不勾；勾上则导入后设为该引擎的当前渠道（新会话默认用它）。引擎在 CLI 管理里被停用时这一项置灰，导入不会重新启用引擎。
- 已有同名渠道（不分大小写）时让用户选「覆盖」（用链接内容替换那个渠道，原有的其他设置不保留）或「另存为新渠道」（默认）。

## 编码与长度

- 每个参数值都要做 URL 转义（`application/x-www-form-urlencoded` 规则）。用 `URLSearchParams` 或 `encodeURIComponent` 拼，不要手拼字符串。`+` 会被当成空格。
- 链接原文里不能有空白或控制字符（值里的空格写成 `%20` 或 `+`）。
- 整个链接不超过 **8KB**，每个值解码后不超过 **2KB**。

```js
// 生成 ccpl 登录链接（在用户登录后的控制台里，用这个用户自己的令牌生成）
function ccguiLoginLink(baseUrl, token, name) {
  const params = new URLSearchParams({ baseUrl, token });
  if (name) params.set("name", name);
  return `ccgui://v1/ccpl-login?${params}`;
}

// 生成渠道链接
function ccguiChannelLink({ engine, name, baseUrl, apiKey, model, remark }) {
  const params = new URLSearchParams({ engine, name, baseUrl, apiKey });
  if (model) params.set("model", model);
  if (remark) params.set("remark", remark);
  return `ccgui://v1/channel?${params}`;
}
```

例（令牌、Key 都是假的）：

```
ccgui://v1/ccpl-login?baseUrl=https%3A%2F%2Fpool.example.com&token=sk-ccpl-0123456789abcdef&name=%E5%9B%A2%E9%98%9F%E5%8F%B7%E6%B1%A0
ccgui://v1/channel?engine=claude&name=Example+Relay&baseUrl=https%3A%2F%2Fapi.example.com&apiKey=sk-example-0123456789&remark=%E6%B5%8B%E8%AF%95
```

## 会被拒绝的链接

被拒绝的链接只弹一个说明框（原因 + 出错的参数名，不回显链接内容），什么都不导入。

| 原因代码 | 情形 |
|---|---|
| `tooLong` | 整个链接超过 8KB |
| `malformed` | 不是 `ccgui://v1/<动作>?…`：协议不对、原文里有空白或控制字符、带账号或端口 |
| `unsupportedVersion` | `ccgui://` 后面不是 `v1` |
| `unknownAction` | 动作不是 `ccpl-login` / `channel` |
| `duplicateParam` | 同一个参数出现两次（哪怕值相同；文档以外的参数也算） |
| `missingParam` | 缺必填参数（值是空的也算缺） |
| `valueTooLong` | 某个值超过 2KB |
| `controlCharacter` | 值里有换行（含 U+2028 / U+2029）、其他控制字符，或改写文字方向的字符（U+202A–U+202E、U+2066–U+2069 等） |
| `invalidUrl` | 地址不是完整网址：没有主机、夹空白、带账号密码、带查询串或 `#` |
| `unsupportedScheme` | 地址不是 http / https（`javascript:`、`file:`、`ftp:`、`data:` 等） |
| `invalidToken` | 令牌不是 `sk-` 开头或夹空白 |
| `invalidValue` | Key / 模型夹空白，或百分号编码解出来不是 UTF-8 |
| `unknownEngine` | `engine` 不在上面的六个里（区分大小写） |

## 确认框里的提示（标黄，不拦截）

- **明文 http**：令牌或 Key 会不加密地在网络上传输。
- **本机 / 内网地址**：`localhost`、`*.local` / `*.internal` / `*.lan` / `*.home.arpa`、`127.0.0.0/8`、`10/8`、`172.16/12`、`192.168/16`、`169.254/16`、`100.64/10`、`0.0.0.0`、`::1`、`fc00::/7`、`fe80::/10` 及内嵌这些 IPv4 的 IPv6 写法。只看字面量，不做 DNS 解析。
- **名称和主机对不上**：名称里写了域名而主机不是它（也不是它的子域名），或名称里认出了服务商（OpenAI、Anthropic、Google、智谱、Kimi、DeepSeek 等公司 / 平台名）而主机里没有它们的影子。只是提醒：借名的主机（如 `anthropic.example.net`）认不出来，完整地址始终显示在确认框里。
- **会替换当前 ccpl 账号**（仅 `ccpl-login`）。

## 用户点了链接之后

1. 系统把链接交给 CC GUI：没开会先启动；已经开着时，系统新起的进程把链接交给正在运行的那个后立即退出，窗口提到前台。
2. 确认框列出链接的全部内容：完整地址、令牌 / Key 只显示头 6 位和尾 4 位（不超过 12 个字符的整段打码）、引擎、模型、备注和上面的提示。
3. 点「导入」之前不发任何网络请求、不写任何配置（打开框只读本地渠道配置，用来发现同名渠道）。
4. 导入失败（服务器不认令牌、写配置失败）时原因留在框里，可以再试；成功后显示结果，点「完成」关闭。

站点接入要点：

- 链接只能由用户点击触发；页面加载时自动跳转 `ccgui://` 多半会被浏览器拦下。
- 一次点一个：同时到达的多条链接会排队、一次只弹一个框（最多排 10 条，再多的丢掉）；同一条链接在等确认时又来一次只算一次。
- 网页无法可靠地判断用户装没装 CC GUI，按钮旁写一句提示并附下载地址。
- 链接里有令牌：按用户生成、只放在登录后的页面，不要放进公开页面或分享出去。

## 各平台的协议注册

| 平台 | 安装包 | 运行时 |
|---|---|---|
| Windows | NSIS 安装包按 `tauri.conf.json` 的 `plugins.deep-link` 写注册表 | release 构建启动时，若 `ccgui://` 没注册到当前这个程序（免安装版、换了位置、另一份副本最后注册过）就写 `HKCU\Software\Classes\ccgui`，最后启动的那份接收链接 |
| Linux | deb / rpm / AppImage 的 `.desktop` 里声明 `x-scheme-handler/ccgui` | release 构建启动时，若用户目录下的处理器条目（`~/.local/share/applications/<程序名>-handler.desktop`）不是指向当前程序（AppImage 指向 AppImage 文件），就重写它并用 `xdg-mime` 设为默认 |
| macOS | 打包时写进 `Info.plist`（`CFBundleURLTypes`） | 不支持运行时注册 |

**单实例与开发版**：开发版（`pnpm dev` / `tauri dev`）和安装版共用同一个 identifier（`com.zhukunpenglinyutong.ccgui`），所以：

- 单实例只在 release 构建启用。开发版不会被转发给安装版后自己退出，也可以和安装版同时开。
- 开发版不在运行时注册协议，浏览器里点的链接仍交给安装版；开发版想试，可以把链接作为唯一参数启动开发版程序（Windows / Linux 冷启动路径）。macOS 开发版不是 .app，收不到链接。
- 副作用：release 构建同一时间只能开一个 CC GUI，再次启动（包括另一份免安装副本）只会把已开的窗口提到前台。

## 手动测试

先装好 release 版（或本地 `pnpm tauri build` 出的安装包）。

- Windows（cmd，`&` 必须在引号里）：`start "" "ccgui://v1/channel?engine=claude&name=Test&baseUrl=https://api.example.com&apiKey=sk-test-0123456789"`
- Windows（PowerShell）：`Start-Process "ccgui://v1/ccpl-login?baseUrl=https://pool.example.com&token=sk-ccpl-0123456789abcdef"`
- macOS：`open "ccgui://v1/channel?engine=codex&name=Test&baseUrl=https://api.example.com/v1&apiKey=sk-test-0123456789"`
- Linux：`xdg-open "ccgui://v1/channel?engine=kimi&name=Test&baseUrl=http://127.0.0.1:8080/v1&apiKey=sk-test-0123456789"`

建议各试一遍：应用没开时点（冷启动后弹框）、开着时点（窗口到前台并弹框）、连点两条不同的链接（排队）、同一条点两次（只弹一次）、`http://` 与内网地址（标黄）、同名渠道（覆盖 / 另存）、被拒绝的链接（如 `engine=pi`、少 `apiKey`、`baseUrl=javascript:alert(1)`）。

## 安全约定

- 深链接是任何网页都能触发的不可信输入：后端先校验，确认前不联网、不写配置。
- 日志只记动作名和拒绝原因，不记链接原文、令牌或 Key。
- 新链接只通知主窗口（`emit_to("main")`），不经网页访问的事件广播；取队列 / 确认删除的命令只认主窗口，也不进网页访问的命令分发（`web/dispatch.rs`）。前端没有引入深链接插件的 JS 接口，能力配置（capabilities）不需要为它加权限。
