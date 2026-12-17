# 待定事项（2026-12-17 一批新功能）

CLI 管理、渠道额度、`ccgui://` 深链接、会话导出、MCP 全部引擎 / 全局记忆文件、用量统计这批改动里，有 5 处需要项目负责人拍板。代码里已经按「现在的做法」实现；定了以后按「改哪里」调整，改完把对应条目从本文删掉，行为写进 `docs/ui-ux-spec.zh-CN.md` 或 `docs/deep-link.zh-CN.md` 正文。

## 1. 正式版只允许开一个实例（深链接需要）

- **现在**：正式版（release 构建）启用单实例插件。应用开着时再启动它，或在网页上点 `ccgui://` 链接，只会把已开的窗口提到前台、把链接交给它，不会开第二个。开发版（debug 构建）不启用，避免开发时启动的程序被转给已安装的正式版后自己退出。
- **为什么**：Windows / Linux 上点链接时，系统会新起一个进程，要靠单实例把链接转给正在运行的那个。macOS 由系统直接交给已开的应用，本来就只开一个。
- **另一种做法**：去掉单实例，允许同时开多个。代价是 Windows / Linux 上应用开着时点链接，会再开一个应用，链接落在新开的那个里。
- **改哪里**：`src-tauri/src/deep_link.rs` 的 `SINGLE_INSTANCE`；`docs/deep-link.zh-CN.md` 的单实例说明。

## 2. 网页访问端能不能看「CLI 管理」列表

- **现在**：`cli_installations` 进了网页访问分发，网页端能看列表：每个 CLI 的各处安装、版本和来源。在网页端点「检查更新」，会在桌面这台电脑上对每处安装运行一次 `--version`（10 秒超时，同时最多 4 个）。下载、升级、全部升级、在文件夹中显示只在桌面端有。
- **另一种做法**：网页端不提供这一页，也就不会从远程触发本机运行 CLI。
- **改哪里**：从 `src-tauri/src/web/dispatch.rs` 去掉 `"cli_installations"`；`src/features/settings/CliManageSection.tsx` 给网页端改成「仅桌面端可用」的提示。

## 3. 会话导出到工作区以外的目录要不要再确认

- **现在**：会话右键「导出为 Markdown…」先用系统保存对话框选位置，再用现有的 `write_file` 写入。`write_file` 只允许写已登记的工作区和已授权的目录，所以存到别处（比如桌面）会先弹一次目录授权确认，同意后才写。导出 Bot 记忆也是这样。
- **另一种做法**：用户在保存对话框里亲手选的路径直接写，不再确认。这需要一个只接受保存对话框返回路径的写入命令，不能放宽 `write_file` 本身。
- **改哪里**：`src/features/chat/session-kit/session-export.ts`；`src-tauri/src/files.rs`（`ensure_allowed`）。

## 4. 网页访问端能不能刷新第三方余额

- **现在**：`channel_quota_services`、`channel_quota_get` 进了网页访问分发，网页端能看第三方余额，也能点刷新。后端按渠道缓存 5 分钟；强制刷新时，20 秒内查过的直接用缓存；查询失败按 1 → 2 → 5 → 10 分钟退避。请求只用该渠道自己保存的 Key，发给它所属服务商写死的官方地址。官方订阅额度和 ccpl 额度网页端不提供。
- **另一种做法**：网页端只显示已有的查询结果，不能触发新的查询。
- **改哪里**：`src-tauri/src/web/dispatch.rs`（网页来的 `channel_quota_get` 忽略强制刷新）；`src-tauri/src/channel_quota.rs`；`src/features/quota/` 在网页端隐藏刷新入口。

## 5. 账号页「重新扫描全部」要不要冷却

- **现在**：扫描进行中按钮不能点，扫完可以马上再点。插件 API 里的同一操作有 60 秒冷却（`src-tauri/src/plugin_usage.rs` 的 `RESCAN_COOLDOWN`）。
- **另一种做法**：账号页也加 60 秒冷却，冷却中按钮提示还要等多久。
- **改哪里**：`src-tauri/src/ccpl_account.rs` 的 `account_usage_rescan` 复用同一个冷却；`src/features/settings/AccountUsagePanel.tsx` 显示剩余时间。
