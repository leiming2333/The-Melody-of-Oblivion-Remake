# Windows 发布与上线检查清单

本文区分“仓库当前真实状态”与“上线前必须完成的工作”。Ed25519 发布签名只证明发布资产由持有项目私钥的人签名，不提供 Windows Authenticode 发布者身份，也不能提前在代码中声称证书已配置。

## 当前状态（2026-12-26，源码版本 2.6.0）

| 项目 | 状态 | 证据 |
| --- | --- | --- |
| 版本身份 | `package.json`、`package-lock.json`、中英文 README、Git 标签 `v2.6.0` 与 GitHub 最新稳定 Release `v2.6.0` 一致 | `npm run verify:version -- --tag v2.6.0`；发布时由 CI 再校验标签 |
| 官网与启动器版本显示 | 动态读取最新 Release / 打包后的 `app.getVersion()`，没有另写一份版本号 | `site.js`、`src/main/updater/update-manager.js`、`src/renderer/modules/launcher-update-ui.mjs`、`package.json` |
| Windows 正式包 | 仅单文件便携 EXE（electron-builder 的 `portable` 目标）；官网另提供 ZIP | `package.json` 的 `build.win.target`、`scripts/release-targets.cjs` |
| 标准 NSIS 安装版 | **未实现**；NSIS 只作为便携 EXE 的自解压封装，不安装开始菜单、不写卸载项、不安装到 Program Files | `package.json` 的 `build.portable`、`scripts/portable-build-hook.js` |
| Authenticode / Apple 公证 | 已实现凭据校验、强制门禁、构建后 `platformSignature` 验证脚本与结构化元数据，但**未配置证书、未实机验收**；默认不强制 | `.github/workflows/build.yml`、`scripts/platform-signing.cjs`、`scripts/verify-platform-signing.cjs`、`scripts/build.cjs`、`docs/release-signing.md` |
| 自定义 Ed25519 资产签名 | v2.2.0 起启用，信任根为 `src/main/updater/release-trust.json` | `scripts/sign-release.cjs`、`src/main/updater/release-signature.js` |
| Linux ARMv7 | 只构建与校验，**没有运行时验收**；是否允许公开属于未关闭的发布风险 | `scripts/release-targets.cjs`、`docs/ci-release-validation.md` |
| GitHub Actions 固定与策略检查 | 第三方 Actions 固定完整 40 位 commit SHA，`verify-ci-policy.cjs` 与测试扫描工作流/复合动作，Dependabot 按月更新；ARMv7 模拟烟测镜像按 digest 固定 | `scripts/verify-ci-policy.cjs`、`test/ci-policy.test.js`、`.github/dependabot.yml`、`.github/actions/package-smoke/action.yml` |
| SBOM 与 GitHub Attestations | 确定性 CycloneDX 1.5 SBOM 生成、稳定标签签名、发布白名单可选校验，以及仅标签构建运行的 provenance/SBOM attestation 与 `gh attestation verify` 步骤已接入；**真实标签运行尚未验收** | `scripts/generate-sbom.cjs`、`test/sbom.test.js`、`scripts/publish-release.cjs`、`.github/workflows/build.yml` |
| GitHub 仓库 topics | `scripts/configure-github-topics.cjs` 默认 dry-run，`--apply` 需要具备仓库管理权限的 PAT/GitHub App token；默认 Actions token 权限不足；**远端 topics 尚未实际修改** | `scripts/configure-github-topics.cjs`、`test/configure-github-topics.test.js` |

## 短期缓解：只从官方链路取得便携版

1. 优先使用 [GitHub Releases](https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases) 的 `v2.6.0` 资产，或官网经校验的下载入口。不要从第三方网盘、群文件或“加速下载站”取得可执行文件。
2. 下载 `.exe`、对应的 `.sha256`、`.exe.sig`，以及受信任源码中的 `src/main/updater/release-trust.json`。先核对公钥指纹 `7e5ccc6204ba9faad1b9afbb5baff26ff4ba2be922a0b32a8caed1e0987ca0fb`，再验签，不能只比较同源下载的哈希。
3. 在仓库根目录、已放置官方资产的 PowerShell 中可用现有验签函数核对 Ed25519 元数据与文件字节：

```powershell
$tag = 'v2.6.0'
$name = 'The-Melody-of-Oblivion-Remake-Windows-x64.exe'
$expected = @{ tag = $tag; name = $name; size = (Get-Item -LiteralPath $name).Length }
$signature = & node -e "const fs=require('fs');const {verifyAssetSignature}=require('./src/main/updater/release-signature');const sig=verifyAssetSignature(fs.readFileSync(process.argv[1],'utf8'),{tag:process.argv[2],name:process.argv[3],size:Number(process.argv[4])},JSON.parse(fs.readFileSync('src/main/updater/release-trust.json','utf8')).keys);console.log(sig.sha256);" "$name.sig" $tag $name $expected.size
$actual = (Get-FileHash -LiteralPath $name -Algorithm SHA256).Hash.ToLowerInvariant()
if ($LASTEXITCODE -ne 0 -or $actual -ne $signature) { throw 'Ed25519 验签或 SHA-256 比对失败，请勿运行该文件' }
```

   同一资产的 `.sha256` 与 `SHA256SUMS` 用于额外交叉核对；`SHA256SUMS` 本身也有 `.sig`。MD5 或单独的“在线哈希”不能替代发布者签名。正式性以固定的仓库公钥和可信获取的签名元数据为准，旧版首次引导信任边界见[发布签名](release-signing.md)。
4. **SmartScreen 提示**：仅在官方来源、哈希和 Ed25519 均通过后，才按系统提示核对发布者/文件并选择继续；不要把“更多信息 → 仍要运行”当作安全验证，也不要关闭 SmartScreen、Defender 或添加宽泛排除项。仓库目前没有 Authenticode 证书，因此 Windows 不能通过系统签名证明发布者，出现“未知发布者”是当前事实。
5. **杀毒软件误报缓解**：保留被隔离文件的检测名、引擎版本与 SHA-256，向 Microsoft Defender 安全智能和对应厂商误报渠道提交；用干净 Windows 10/11 虚拟机及多引擎扫描复核。向维护者反馈时不要附账户目录、令牌或未脱敏日志。正式缓解是取得受信任代码签名证书、对最终 NSIS 安装器与卸载器签名并带可信时间戳，维持稳定的产品名称、图标、签名主体和下载域名；不能保证某款安全软件一定不误报。
6. 便携版不需要管理员权限；不要以管理员身份运行来源不明的 EXE。卡巴斯基、火绒、360 等第三方拦截不在仓库自动化验收范围内，发布前由维护者在干净环境记录结果。

## 标准 NSIS 安装版：实施前必须一起改的链路

仅把 `nsis` 加入 electron-builder 目标会生成一个更新器不认识、发布清单不接受、与便携版可能重复注册的产物。必须作为一个独立 PR 完成并验收：

- **打包**：新增 `nsis` 目标和 `-Windows-Setup-${arch}.exe` 命名，启用卸载器签名；安装范围、是否可改目录、开始菜单/桌面快捷方式、是否自动启动均需产品确认。默认建议每用户安装、卸载保留用户数据。为 `ia32`、`x64`、`arm64` 分别验证，不在 ARM 设备上假定 x64 模拟安装路径。
- **安装身份与更新隔离**：现有更新器只从 `PORTABLE_EXECUTABLE_FILE` 或 `APPIMAGE` 识别安装目标，`pickAsset` 还会显式跳过名称含 `Windows-Setup` 的资产。安装版需写入明确的安装类型/路径清单，使用与便携版不同的更新通道/产物选择，禁止把便携 EXE 覆盖到安装目录，也禁止从安装版跳转到便携版的全量更新。卸载与升级必须校验 Authenticode 和现有 Ed25519 签名。
- **并存策略**：同一 Windows 用户建议只保留一种正式渠道。若产品要求并存，两套程序必须使用不同安装位置、快捷方式名称和更新记录，并明确是否共享 `%APPDATA%` 的账户/设置；共享时单实例锁意味着二者不能同时运行，卸载任一方不得删除另一方程序或用户数据。便携版继续在 EXE 旁使用 `Melody/runtime`，安装版使用自身的受版本化安装目录与卸载器。
- **发布管线**：同步修改 `scripts/release-targets.cjs`、`scripts/release-assets.cjs`、`.github/workflows/build.yml`、`scripts/download-archive.cjs`、`publish-release.cjs`、对象存储同步、`api/latest-release.js`、官网下载选择、`update-manager.js` 的 `pickAsset`/签名验证/自更新、事务与回滚测试。发布清单继续绑定每个产物的 SHA-256、大小、版本与验收报告。
- **原生验收**：安装、首次启动、升级安装、卸载、卸载保留用户数据、安装版与便携版并存/互斥、回滚/手动重新安装、中文用户名与长路径、SmartScreen/Defender 干净虚拟机检查。GitHub Releases 的 v2.6.0 旧资产没有此链路，不能倒推历史版本已支持。

## 平台证书与公证 checklist

- [ ] **Windows 代码签名证书**：由受公开信任 CA 签发、项目实体持有且私钥受 HSM/硬件令牌或受控云签名保护的 Authenticode 证书；确认证书主体、有效期、续签与吊销流程。
- [ ] **GitHub Secrets**：`WIN_CSC_LINK`（证书内容或可访问链接）与 `WIN_CSC_KEY_PASSWORD`（或 `WIN_CSC_*` 回退）；`scripts/platform-signing.cjs` 在强制模式下要求证书与密码非空，缺失即中止。确认 Actions 日志、构建元数据与制品不泄露证书文件、密码或私钥。仓库当前未配置或验证这些真实 secrets。
- [ ] **强制门禁**：证书与真实凭据就绪后，将仓库变量 `MELODY_REQUIRE_CODE_SIGNING=true`；`scripts/build.cjs` 会在 electron-builder 后调用 `scripts/verify-platform-signing.cjs`，验证失败中止构建且不写 `build-metadata.json`。分支测试包可显式豁免，并在发布说明标记“未平台签名”。
- [ ] **Windows 实机验证**：对最终便携 EXE、标准 NSIS 安装器/卸载器（实现后）及补丁恢复出的最终文件执行 `signtool verify /pa /all /v`（或等价工具），确认 SHA-256 时间戳、签名主体与文件版本。构建后脚本已对便携 EXE 调用 PowerShell `Get-AuthenticodeSignature` 并要求 `Status=Valid`，可配置 `MELODY_WINDOWS_SIGNER_THUMBPRINT` 核对指纹；真实证书签名、时间戳与干净 Windows 10/11 虚拟机 SmartScreen/Defender 检查仍需维护者完成，不以开发者机器缓存代替。
- [ ] **macOS Developer ID Application 证书**：`MAC_CSC_LINK`、`MAC_CSC_KEY_PASSWORD` 仅存为受控 Secrets，配置 `hardenedRuntime` 所需 entitlements 并完成签名。
- [ ] **Apple 公证凭据**：`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`，或 `APPLE_API_KEY`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER` 二选一完整配置；缺任一项不得把正式 macOS 包称为已公证。`scripts/platform-signing.cjs` 已校验上述两组凭据的完整性，实际凭据仍未配置。
- [ ] **macOS 实机验证**：`codesign --verify --deep --strict --verbose=2`、`spctl --assess --type execute --verbose`、`xcrun stapler validate` 与隔离出来的 `.app` 首次启动；分别覆盖 x64、arm64，确认 ZIP 更新后仍通过。构建后脚本已对 `.app` 执行上述三项检查并从 `codesign -dv --verbose=4` 核对 `TeamIdentifier` 与 `APPLE_TEAM_ID`，但真实签名/公证产物和实机验证仍待完成。
- [ ] **发布证据**：保存 CI run、发布清单、SBOM 与 attestation 验证输出、签名/公证验证输出与未验收项。仓库文档和本清单勾选不能替代实际证书、实际构建、真实标签运行与平台验证。

<a id="known-reliability-gaps"></a>

## 已知可靠性缺口（上线前必须处理或书面豁免）

- **不会自动回滚打不开的新版本**：当前在替换后写 `awaiting-health` 并启动新版；只有新版能进入应用内恢复流程时才可手动回滚，Windows/macOS helper 没有独立 watchdog。需要带一次性 nonce 的健康确认与超时自动恢复，保留失败现场，并补真实打包崩溃/白屏/挂起验收。
- **跨重启续传已补但暂停/限速/孤儿 GC 未完成**：完整包分段的完成区间会原子持久化，进程被强杀后下一次 `download()` 可复用仍匹配已签名摘要和文件大小的分段；下载完成、取消或损坏后清理续传记录。仍未实现用户暂停/恢复、总带宽上限、旧版本/过期续传会话的定时 GC，也没有 beta/灰度。
- **磁盘预检已含 Linux/macOS 安装预留但仍是估算**：预检计入 Linux 旧 AppImage 备份与 macOS ZIP 基线/解压预留，但回滚恢复前没有再预检，且实际解压大小无法精确预知。
- **频道与灰度缺失**：只有稳定版三档检查策略，没有 stable/beta 渠道、分批放量、撤回或独立签名的单调最新版本指针，存在合法旧元数据重放/冻结风险。
- **镜像健康仅在单轮测速**：没有持久成功率/坏摘要惩罚/冷却半开；第三方 GitHub 镜像只应作为传输层并继续严格验签。
- **ARMv7 与端到端安全证据**：Linux ARMv7 仍无运行时验收；真实 Electron E2E、断网/强杀/磁盘满注入、非 ASCII 长路径 Java 原生矩阵仍待补齐；SBOM 生成/签名与 provenance/attestations 流水线代码已接入，但尚未在真实标签发布中执行并核对 attestation 验证结果。

## 上线前最小验证命令

```powershell
npm run verify:dev-toolchain
npm run verify:version -- --tag v2.6.0
node scripts/verify-ci-policy.cjs
npm run check
npm run lint
npm test
npm run smoke
npm run build -- --target windows-x64
node scripts/configure-github-topics.cjs
```

涉及安装器摘要、更新、下载、账户的改动还要运行对应专项测试；具体命令与本次审查验证结果见各 PR 说明。正式发布应另有干净检出、固定工具链的原生 CI 证据，不把本地未签名或 dirty 工作树构建当作已发布。

## 2026-12-20 第二、三轮审查修复状态

| 领域 | 已完成 | 仍需处理/外部阻塞 |
| --- | --- | --- |
| 账户 | 显式退出登录（Microsoft/LittleSkin）清除访问/刷新/客户端令牌及皮肤缓存；`signOut`/`remove` 把 `.bak` 轮换为脱敏后的有效状态；旧版明文令牌在受保护后端下重新加密，不可用时删除并强制重登；刷新使用凭据 CAS，迟到结果不能复活/覆盖已退出或更新的账户；登录界面新增退出按钮与已退出状态提示。账户存储提供 scrypt + AES-256-GCM 加密导出/导入服务（可选用独立口令包含凭据、冲突策略与输入校验）；新建 `.corrupt-*` 副本脱敏令牌，并在启动准备时按最近 3 份/30 天清理旧副本。 | 加密导出/导入尚无界面入口与文件选择流程，也没有真实跨设备/跨平台恢复验收；升级前已存在的历史 `.corrupt-*` 不会被追溯改写；真实 packaged Electron 中 safeStorage 后端端到端验收仍需平台测试。 |
| 日志/诊断 | 统一共享脱敏器覆盖 snake/camel/kebab 键、Basic、Cookie、URL userinfo、签名查询参数与转义引号；错误日志改为 0700/0600 原子写；游戏日志掩码玩家名、聊天、服务器地址，日志 worker 只接收 access/client 令牌而非长期 refresh token。 | 仍需真实 Electron/原生 Java 端到端日志回归；脱敏规则不是通用 DLP，未知自定义格式仍应避免写入日志。 |
| 更新器 | 完整包分段续传状态原子落盘并经 `SIGKILL` 重启测试；Linux/macOS 磁盘预留含安装峰值；Windows helper 启动前与替换前重算 SHA-256；更新 worker 异常退出会取消未完成 helper；单镜像候选仍先执行低速约束；macOS notify 模式签名发现失败不再显示幽灵更新。 | 打不开/白屏/卡死时的独立 watchdog 自动回滚、用户暂停/限速、持久镜像健康评分、stable/beta 灰度与防重放指针仍未实现。 |
| 下载器/加载器/整合包 | 下载 ENOSPC/EACCES 等本地错误保留错误码、不扣镜像健康且不切换源；按文件有限重试与 429 信息；加载器仅在成功解析且无匹配构建时缓存“不支持”；CurseForge 配置官方 Key 时优先官方 API，可选远端元数据错误降级警告；键盘可达的“导入整合包”按钮与恢复面板焦点/aria 标签；tar.gz 流式解压预算；保留名/控制字符校验加强。 | 无低磁盘水位预检、无逐文件持久失败清单；第三方 CurseTools 仍是未配置 Key 时的默认来源；实例备份/重命名/导出 `.mrpack`/zip 仍未实现；TAR 解压仍有内存缓冲上限，未做完整 fuzz。 |
| 发布/供应链 | 版本一致性门禁；Actions 全量 commit SHA 固定、CI 策略脚本与测试、Dependabot；便携 EXE/.app 构建后平台签名验证与 `platformSignature` 元数据；确定性 CycloneDX SBOM、稳定标签签名、发布可选白名单校验与标签专属 attestation/验证步骤；GitHub topics dry-run/apply 脚本；Windows 证书/NSIS/误报缓解/验签清单。 | 仍需外部完成：真实 Windows 证书与 macOS 证书/Apple 公证凭据配置及实机验收、签名 NSIS 安装器、ARMv7 运行时验收、真实标签运行 attestation 验证，以及用具备仓库管理权限的 PAT/GitHub App token 实际修改远端 GitHub topics。 |

### 第三轮补充：IPC 契约与账户清理

- **IPC 发送者与参数边界**：`src/main/ipc-sender.js` 在 `main.js` 注册任何通道前包装 `handle/handleOnce/on/once/addListener`，仅接受启动器主窗口主框架且当前 URL 匹配的调用，任务通道保持错误信封。`src/shared/ipc-contract.js` 登记全部调用/单向通道，并在服务代码前拒绝未登记通道、错误注册方式、超长/错误类型参数、过深/含危险键的对象；`test/ipc-sender.test.js`、`test/ipc-contract.test.js` 覆盖并校验主进程注册、preload 桥接与渲染事件列表一致。
- **账户迁移边界**：`AccountStore.exportEncrypted` / `importEncrypted` 通过独立口令加密（scrypt N=2^17, r=8, p=1；AES-256-GCM；AAD 绑定头部），不导出不可读或已退出的凭据；导入经目标 `safeStorage` 重加密并保留当前选中账户。目前没有 IPC/界面入口，仍属于库级能力。
- **损坏副本治理**：`RecoverableJsonStore` 支持创建时脱敏和 `pruneQuarantine` 精确文件名/普通文件/活跃恢复副本保护；`prepareStore` 在成功读取后 best-effort 清理，不会因清理失败阻断准备，也不在未读取的损坏主文件上执行。
- **验证边界**：这些是单元/集成测试与本地源码烟测证据；真实标签的 attestations、真实平台证书/公证、标准 NSIS、ARMv7 原生启动以及实际 GitHub topics 更新仍未在本环境执行。
