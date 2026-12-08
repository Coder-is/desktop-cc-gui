# 发版流程

本仓库（Coder-is/desktop-cc-gui）的发版步骤。工作流是 `.github/workflows/release.yml`，只能手动触发。应用内自动更新读取本仓库最新 Release 里的 `latest.json`（`src-tauri/tauri.conf.json` 的 `plugins.updater.endpoints`），所以**没有发布过 Release 时，「检查更新」会提示暂时没有可用的发布版本**。

## 一次性准备

### 更新签名密钥（必需）

应用内更新用 minisign 校验更新包。公钥写在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`（ID `25D75C85C2615CB8`），对应的私钥在维护者本机 `~/.tauri/ccgui-fork.key`。

在仓库 **Settings → Secrets and variables → Actions → Repository secrets** 添加：

| Secret | 内容 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY_B64` | 私钥文件的全部内容（文件本身已是 base64 文本，原样粘贴） |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 生成私钥时设置的密码；没设密码就不用添加 |

复制私钥时不要让内容出现在终端输出或聊天记录里，例如在 Windows 上执行 `clip < ~/.tauri/ccgui-fork.key`，粘贴后再复制别的内容覆盖剪贴板。私钥泄露后任何人都能伪造更新包；私钥丢失则只能重新生成密钥对、替换 `pubkey`，已安装的旧版本需要手动重装一次才能继续收到更新。

缺少 `TAURI_SIGNING_PRIVATE_KEY_B64` 时，预检会直接终止发版。

### 允许工作流开 PR

**Settings → Actions → General → Workflow permissions**，勾选 **Allow GitHub Actions to create and approve pull requests**。发布完成后工作流会自动开一个升级版本号的 PR；不开这个权限时 Release 照常发布，只有最后这一步失败。

### 可选：平台签名

| 平台 | 需要配置 | 不配置时 |
| --- | --- | --- |
| macOS | Secrets：`APPLE_CERTIFICATE_P12`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER_ID`、`APPLE_API_PRIVATE_KEY_B64`；Variables：`CODESIGN_IDENTITY`、`NOTARY_PROFILE_NAME`、`APPLE_TEAM_ID` | 预检告警并**跳过 macOS 构建**，只发布 Windows 与 Linux；`latest.json` 里没有 darwin 平台 |
| Windows（Authenticode） | Azure Trusted Signing（`AZURE_SIGNING_*` 等），或 `WINDOWS_CERTIFICATE_PFX_B64` + `WINDOWS_CERTIFICATE_PASSWORD`，或 `WINDOWS_CERTIFICATE_THUMBPRINT`，见 `scripts/windows-sign.ps1` | 构建只告警、照常发布；用户首次安装会看到 SmartScreen 提示 |

AGENTS.md 要求 Windows 发布带 Authenticode 签名，未签名不应成为常态，有条件时尽快补上。

## 每次发版

1. **确认 `main` 上的改动都已验证**：`pnpm build`、`pnpm test`，动了 Rust 再跑 `cargo test`；按 `docs/security-incidents/2026-11-v1.2.0-edr-alert.zh-CN.md` 第 8 节做一次发版前自查。

2. **升级版本号**，四处保持一致：
   - `package.json` 的 `version`
   - `src-tauri/tauri.conf.json` 的 `version`
   - `src-tauri/Cargo.toml` 的 `[package] version`
   - `src-tauri/Cargo.lock` 里 `name = "ccgui-next"` 下的 `version`

   新版本号必须高于用户已安装的版本，否则客户端不会提示更新。

3. **写版本记录**：在 `src/version/changelog.ts` 的 `CHANGELOG_DATA` 最前面加一条，含 `zh` 与 `en` 两段，日期写发版当天。这是应用内「版本更新」页、GitHub Release 正文和 `latest.json` 的 `notes` 的**唯一来源**（工作流用 `scripts/release-notes.mjs` 提取，中文在前、英文在后）。缺这一条时预检会终止发版。可以先在本地检查：

   ```bash
   node scripts/release-notes.mjs 1.2.8
   ```

4. **提交并推送到 `main`**。

5. **运行工作流**：仓库 **Actions → Release → Run workflow**，分支选 `main`，版本号填刚才的版本（不带 `v`）。预检会校验：版本号格式、与 `tauri.conf.json` 一致、远端还没有同名 tag、更新签名密钥已配置、版本记录存在。

   之后依次是各平台构建（约 20–40 分钟）、发布 `vX.Y.Z` Release（含安装包、`.sig` 与 `latest.json`），最后在 `release/bump-<下一版本>` 分支上开一个把版本号升到下一版的 PR。`latest.json` 必须包含 `windows-x86_64`，否则发布步骤失败，避免 Windows 用户收不到更新而没人发现。

6. **验证**：
   - 打开 `https://github.com/Coder-is/desktop-cc-gui/releases/latest/download/latest.json`，确认 `version` 是新版本，`platforms` 里有预期的平台。
   - 在旧版本应用里点「检查更新」，应提示有新版本，下载安装后重启，应用内会自动打开这一版的版本更新说明。

7. **合并升级版本号的 PR**，下一版在 `main` 上继续开发。

## 常见失败

| 现象 | 原因与处理 |
| --- | --- |
| 预检报「tag vX.Y.Z 已存在」 | 该版本已发布过，换一个更高的版本号 |
| 预检报版本号与 `tauri.conf.json` 不一致 | 输入的版本号和配置不符，或改完版本号还没推送 |
| 预检报缺少版本记录 | `CHANGELOG_DATA` 里没有这个版本的条目 |
| 客户端下载更新后提示签名无效 | Secret 里的私钥与 `tauri.conf.json` 的公钥不配对 |
| 客户端「检查更新」报暂无可用版本 | 还没有成功发布过 Release，或 `latest.json` 未上传 |
| 最后开 PR 的步骤失败 | 未勾选允许 GitHub Actions 创建 PR；Release 已发布，可手动开 PR 升级版本号 |

本地拉取过原版仓库（`upstream`）时，本地会有原版的 `v*` 标签。推送时只推分支（`git push origin main`），不要用 `--tags`，否则原版标签会让预检误判版本已发布。
