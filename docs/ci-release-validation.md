# 持续检查与发布验证

## 固定输入与构建入口

开发支持 Node.js `>=24 <27` 和 npm `11.x`，通过 `npm run verify:dev-toolchain` 检查。CI 和发布固定使用 Node.js `26.10.0`、npm `11.13.0`、Electron `43.10.1`、electron-builder `26.18.0`。直接依赖固定版本，`package-lock.json` 保存已有解析版本、registry 来源和完整性信息。使用 `npm ci` 安装，`npm run verify:toolchain` 检查固定工具链。这里的可重复构建指固定环境与可追溯产物，不要求两次输出的字节完全一致。

`scripts/release-targets.cjs` 是构建矩阵和预期文件名的唯一来源。`npm run build -- --target windows-x64` 等命令先验证工具链，再清空该目标自己的输出目录；所有构建显式禁用 electron-builder 发布。正式包位于 `release/build/<目标>/`。不要直接调用 electron-builder 绕过检查。

| 目标 | 固定 runner 标签 | 产物 | 原生启动与升级门槛 |
| --- | --- | --- | --- |
| Windows x64 | `windows-2022` | portable EXE 和 ZIP | 必须通过 |
| Windows ia32 | `windows-2022` | portable EXE 和 ZIP | 必须通过，在 x64 系统运行 ia32 程序 |
| Windows arm64 | `windows-11-arm` | portable EXE 和 ZIP | 必须通过 |
| Linux x64 | `ubuntu-24.04` | AppImage 和 ZIP | 必须通过 |
| Linux arm64 | `ubuntu-24.04-arm` | AppImage 和 ZIP | 必须通过 |
| Linux armv7l | `ubuntu-24.04`，交叉构建 | AppImage 和 ZIP | 尚无运行时验收 |
| macOS x64 | `macos-15-intel` | ZIP | 必须通过 |
| macOS arm64 | `macos-15` | ZIP | 必须通过 |

runner 标签不是不可变镜像；每个构建另记实际 `ImageOS`、`ImageVersion`、操作系统、架构和工具版本。工具或 runner 不可用时流程失败，不静默换用其他版本。

## CI 与产物

- [check.yml](../.github/workflows/check.yml) 对分支提交、PR 和手动运行执行语法与自动化测试。
- [package-smoke.yml](../.github/workflows/package-smoke.yml) 提供 PR 和手动运行的原生打包检查。
- [build.yml](../.github/workflows/build.yml) 的手动构建可在 `targets` 输入单个目标或逗号分隔的列表，例如 `windows-x64,linux-arm64`。留空或填 `all` 构建全部平台。正式版本标签构建八个公开下载目标。[release-smoke.yml](../.github/workflows/release-smoke.yml) 检查有原生验收环境的所选目标。手动分支构建交付 Actions 产物。

每个 `dist-<目标>` 包含启动器文件、官网下载用的 ZIP 和 `build-metadata.json`。macOS 的构建产物已经是 ZIP，可直接用于官网。`smoke-<目标>` 保存启动与升级报告。`verified-release-bundle` 汇总通过验证的产物、校验文件、排序后的 `SHA256SUMS`、内含验证报告的 `release-manifest.json` 以及确定性 `sbom.cdx.json`（稳定标签构建同时包含其 `.sig`）。汇总时校验 Windows 和 Linux ZIP 内的文件与已验收的 EXE 或 AppImage 字节一致。标签构建还会下载最近 3 个稳定 Release，生成并实际还原验证 bsdiff + Zstandard 增量补丁。补丁、`patch-manifest.json` 与其 `.sha256` 一并进入发布目录。超过新包大小 60% 的补丁会被丢弃，全部超限时更新回退完整包。Actions 产物有保留期限，交付时需下载保存。

汇总器严格检查预期文件名、非空内容、重复或缺失文件、源码提交、锁文件摘要、工具链、包内版本以及报告与安装包摘要的对应关系。构建清单记录文件大小、SHA-256、runner、源提交和验证状态。校验文件的文件项只包含文件名，不含构建机器绝对路径。ARMv7 没有运行时验收，清单中记为 `not-verified`。

## 供应链固定、SBOM 与证明

- 所有第三方 Actions 均固定到完整 40 位 commit SHA 并保留 `# vN` 版本注释，本地 `./` 动作不变；`scripts/verify-ci-policy.cjs` 扫描 `.github/workflows/*.yml` 与 `.github/actions/**/*.yml`，拒绝未固定 SHA 的 `uses:` 和浮动 `node-version: N.x`。`check.yml` 在检查任务中执行该脚本，网站任务固定 Node `26.10.0` 并执行 `npm run verify:toolchain`。`.github/dependabot.yml` 按月更新 github-actions 与 npm 依赖。
- ARMv7 模拟烟测使用的容器镜像固定为 `node:20-bookworm-slim@sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0`。官方 `node:26-bookworm-slim`（`sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214`）当前清单不包含 `linux/arm/v7`，因此该 armhf 路径不能直接换成 Node 26 镜像。
- `scripts/generate-sbom.cjs` 从 `package.json` 与 `package-lock.json` 生成确定性的 CycloneDX 1.5 JSON，列出根组件和全部锁定包的名称、版本、许可证与 `pkg:npm/...` purl，按名称/版本排序，不写时间戳或绝对路径。`assemble` 在验证/补丁/sign 之后生成 `sbom.cdx.json`，稳定标签构建再次用 `scripts/sign-release.cjs` 签名；`publish-release.cjs` 允许旧发布包不含 SBOM，但新包若包含 `sbom.cdx.json` 则必须具备通过校验的 `sbom.cdx.json.sig`。
- `assemble` 作业增加最小权限 `id-token: write` 与 `attestations: write`。仅标签构建使用固定 SHA 的 `actions/attest-build-provenance` 与 `actions/attest-sbom` 为最终便携 EXE、AppImage、macOS ZIP 生成构建来源与 SBOM 证明，并为 `sbom.cdx.json`、`release-manifest.json`、`SHA256SUMS` 生成来源证明；随后用 `gh attestation verify ... --repo "$GITHUB_REPOSITORY"` 验证。实际标签运行中的生成与验证结果仍需在下次正式发布时记录。
- `scripts/configure-github-topics.cjs` 默认只做 dry-run，打印当前与期望 topics（`minecraft`、`minecraft-launcher`、`electron`、`fabric`、`forge`、`neoforge`、`quilt`、`modpack`、`launcher`）；`--apply` 通过 `PUT /repos/{owner}/{repo}/topics` 更新。写入需要来自 PAT 或 GitHub App 的 `GITHUB_TOKEN` 并具备仓库管理/topics 权限，默认 Actions token 没有仓库管理权限。远端 topics 的实际修改仍是外部待办，不在 CI 中自动执行。

平台签名门禁与构建后验证见[发布签名](release-signing.md)；证书、Apple 凭据、真实平台实机验证、标准 NSIS 签名、真实标签 attestation 运行和远端 topics 写入仍需维护者在仓库外完成。

## 启动与升级验收范围

启动检查调用最终包的 `--smoke-test`，必须成功退出并生成 `ok:true`、`startupReady:true` 且平台、架构、包内版本相符的报告；仅零退出码或页面加载完成不算通过。每次使用全新的隔离用户数据和游戏目录，检查窗口、preload、renderer 和四个延迟加载界面模块，并等待核心静态资源检查成功、准备页关闭、主页区域恢复交互。随后显式等待设置和账户模块准备完成，读取新建的 `settings.json` 与 `accounts.json` 确认 JSON 可解析；这些额外断言属于烟测门槛，产品主页不等待业务数据读取。检查实际启动通用模块工作进程及加载器安装工作进程，覆盖最终包内 `app.asar` 的入口路径；加载器以无效版本输入验证错误返回，不执行完整 Forge 安装。核心准备、模块调用或断言失败及超时都会使检查失败。该检查不验证真实账户登录、远程游戏下载、完整加载器安装或 Java 游戏启动。

源码检查 `npm run smoke` 通过 `scripts/smoke.cjs` 调用同一验收程序，允许源码运行时的 `packaged:false`，仍要求 `startupReady:true`。源码与最终包检查均由验收程序在应用退出后清理临时目录，避免 Windows 下 Chromium 文件仍被占用。

原生升级检查额外构建隔离的旧测试包：同一源码通过打包元数据设为 `0.0.0`，输出到 `release/upgrade-fixtures/<目标>/`，不进入发布集合。先实际启动旧测试包，再用真实更新管理器和辅助进程安装当前包，实际启动新版后确认健康；再升级一次检查唯一备份、最近一代保留与更旧受管备份清理。它验证不同包内版本和真实替换流程，不代表与任意历史公开版本兼容。

ARMv7 曾尝试用 QEMU 用户态替代原生验收：`ubuntu-24.04` 上注册 binfmt 后，armhf 容器可以执行自身工具链，但 AppImage 运行时（ELF 带尾部 squashfs）在 qemu-user 下始终返回 `ENOEXEC`，因此该路线暂时不纳入发布门槛，armv7 产物只做构建与校验。`verify-packaged.cjs` 与 `verify-upgrade.cjs` 保留 `--emulated <机制>` 参数，报告写入 `native:false` 与 `emulatedBy`，汇总时记为 `passed-emulated`；重新启用时不需要改脚本。待 AppImage 运行时可在模拟环境中执行后，把 `linux-armv7l` 的 `smokeRunner` 与 `emulatedBy` 加回 `scripts/release-targets.cjs` 即可恢复门槛。

测试使用隔离安装目录和用户数据目录。健康确认由测试程序在新版启动报告成功后调用；实际产品要求新版窗口显示、主框架本地页面加载、预加载桥接就绪和核心静态资源检查成功，主页解除交互限制后，渲染进程在后台报告就绪。健康确认不等待设置、账户、本地游戏列表、Java 检测、在线皮肤刷新或网络更新检查；业务模块故障各自报告，不阻止其他模块或主页使用。更新模块的健康确认本身也不阻挡主页开放。开发模式和 smoke 模式不自动确认更新健康。两类 macOS runner 还实际撤销隔离应用目录的写权限，要求系统拒绝写入后保留已校验 ZIP、降级为手动替换入口，且不退出或启动辅助进程；报告必须包含 `manualPermissionFallbackPassed:true`。App Translocation 降级、Windows 文件锁与辅助进程错误、回滚错误、不同安装路径隔离等故障分支另由事务测试覆盖。

启动准备回归测试覆盖核心资源缺失 / 空文件 / 目录占位时阻止就绪、修复重试、并发资源检查，以及可选资源损坏或业务存储无响应时仍可完成核心准备；核心准备不读取业务配置，也不创建用户、游戏或日志目录。配置与备份生成、已有配置保留、缺失配置恢复和损坏配置重试由各存储模块单独验证。界面测试覆盖准备页先显示、核心失败时主页保持禁用，以及设置、账户、版本扫描或窗口健康确认失败或挂起时其他功能仍可使用；同时检查设置共享读取和迟到结果不会覆盖编辑草稿。通用工作进程和加载器安装进程测试另覆盖真实进程启动、崩溃恢复、取消与子进程清理。相关测试位于 `test/startup-preparation.test.js`、`test/renderer.test.js`、`test/ui-module-boundaries.test.js`、`test/background-account-settings.test.js`、`test/module-process.test.js`、`test/loader-install-process.test.js`、`test/window-health.test.js` 与 `test/packaged-smoke.test.js`，模块职责见 [模块隔离说明](module-isolation.md)。

## 公开发布与对象存储

版本标签 `v<package.json.version>` 触发公开发布。流程校验标签与检出的源码、锁文件及包内版本，等待八个目标的产物和七类原生报告验证通过，再生成并验证增量补丁，最后上传 draft 并公开。已有公开版本仅允许相同摘要的幂等重跑。发布前还会核对补丁清单、目标包摘要、补丁文件大小与 SHA-256。

GitHub Release 提供六个 Windows EXE 和 Linux AppImage，以及已签名的完整发布清单和校验文件。完整 Actions 产物会同步至对象存储，其中包含八个官网 ZIP、增量补丁及其签名。同步器回读并校验大小与 SHA-256，更新 `releases/latest.json` 成功后才公开 GitHub Release。Vercel Blob 可用作 R2 的备用镜像。手动回填优先恢复同一标签的完整 Actions 产物，历史版本也可从 GitHub Release 恢复。详见 [对象存储下载](object-storage-downloads.md)。

## 本地交付检查

```powershell
npm run verify:toolchain
npm run check
npm test
npm run smoke
npm run build -- --target windows-x64
```

在 Windows 实际运行便携包检查首次释放、再次复用、活动版本保护，再运行 `scripts/verify-upgrade.cjs` 验证隔离双版本升级。界面在实际 `760×466` 窗口检查首次准备、核心资源失败详情与重试、各业务模块故障隔离及设置中的游戏目录切换，再检查导入确认、缺失文件列表、取消状态、错误建议及更新恢复入口。发布验收记录应附源码提交、CI 链接、八类产物、校验清单和原生报告，并清楚列出未执行或失败的项目。
