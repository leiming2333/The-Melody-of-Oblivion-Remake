<div align="center">
  <img src="assets/app-icon.png" width="96" alt="忘却的旋律启动器图标">

# 忘却的旋律启动器

**经典国产 Minecraft Java 版启动器“忘却的旋律”的现代独立重制版。**

[English](README.en.md) · 简体中文

[下载启动器](https://melodyoblivion.xyz/#download) · [GitHub Releases](https://github.com/leiming2333/The-Melody-of-Oblivion-Remake/releases)

[![License: GPL v3](https://img.shields.io/badge/License-GPL_v3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![Node.js](https://img.shields.io/badge/Node.js-26.10.0-green.svg)](https://nodejs.org/)
[![Electron](https://img.shields.io/badge/Electron-43.10.1-9feaf9.svg)](https://www.electronjs.org/)
[![Minecraft](https://img.shields.io/badge/Minecraft-Java_Edition-62b74a.svg)](https://www.minecraft.net/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](#平台支持与使用前提)
[![Source](https://img.shields.io/badge/Source-v2.6.0-red.svg)](https://github.com/leiming2333/The-Melody-of-Oblivion-Remake)
</div>

> [!IMPORTANT]
> 本项目是非官方独立重制作品，与 Mojang Studios（麻将）、Microsoft 及原版启动器作者无关，也未获得其认可。代码与文档由 AI 编写，可能存在错误、遗漏或兼容性问题；使用前请备份存档、模组和配置。反馈问题时请提供版本号、复现步骤及脱敏日志，勿提交账户文件、密码或令牌。

## 项目简介

忘却的旋律启动器是一款从零开发的 Electron Minecraft Java 版启动器。它保留了旧版启动器安静、紧凑的气质，并使用现代的下载、账户、Java 运行时、模组加载器和游戏启动流程重写了内部实现。

本项目是一份独立致敬作品，并非原项目的官方更新或延续，也未使用原版源代码。本项目与原作者、Mojang Studios 及 Microsoft 均无隶属或认可关系。

## 名称与历史

“忘却的旋律”是国内 Minecraft 社区早期广泛使用的第三方启动器之一。现存公开资料通常将其描述为一款易语言程序，约在 2012 年流行，因体积小、界面简单、可更换背景及游戏配置方便而为人熟知。公开资料普遍称 `5.31` 为最终版本，并称项目于 2014 年停止维护。

现存资料并不完整，部分说法也互相矛盾，例如同一个百科页面同时提到了 2009 年和 2012 年。因此，本文将“约 2012 年”、最终版本 `5.31` 以及 2014 年停止维护视为社区流传的信息，而非经一手资料验证的事实。

当前仓库是全新的实现，其版本号与代码沿革均与历史启动器无关。

## 已实现功能

- **启动准备**：先检查核心静态资源，通过后进入主页；设置、账户、本地游戏列表和 Java 各自后台加载，单个模块失败或无响应不会阻止主页开放。核心资源错误可查看详情并重试，其他错误由对应模块提示。
- **模块隔离**：下载、加载器、Java、账户、设置、更新、日志等业务分别运行于独立后台进程。Forge 安装使用专用进程，取消或退出时等待 Java 子进程清理；共享游戏文件仍保留必要的写入互斥，详见[模块隔离说明](docs/module-isolation.md)。
- **游戏版本**：浏览 Mojang 版本清单，按正式版、快照、已安装或远古版本筛选；搜索优先显示精确版本与同系列结果，标出最新版本及待修复文件。支持下载原版、验证文件，并将可移除的配置移动到回收站；后台刷新保留当前选择，安装期间锁定目标。
- **模组加载器**：通过统一流程查询并安装 Fabric、Forge、NeoForge 与 Quilt。新装 Fabric 时可选择兼容的 Fabric API，也可跳过；已安装的普通 Fabric 配置可通过「添加 Fabric API」选择版本并单独补装，无需重装加载器，此入口不用于整合包实例。API 经摘要校验后写入该配置实际使用的 `mods` 目录；发现冲突文件时提示处理，不覆盖已有 Mod。Forge / NeoForge 的镜像优先与校验规则见[安装与排障说明](docs/loader-installation.md)。
- **可靠下载**：在 Mojang 官方源与 BMCLAPI 之间选择；自动模式会测速；支持任务并发、大文件 HTTP Range 分段、SHA-1 校验、取消下载及失败后切换来源重试。任务面板显示体积、文件数、速度及剩余时间，区分下载、校验、安装与等待补齐等阶段；小窗口中进度和操作按钮保持可见。
- **账户系统**：支持 Microsoft 设备代码登录、离线账户及 LittleSkin Yggdrasil；启动前刷新在线凭据，并阻止令牌进入渲染进程。LittleSkin 皮肤同步失败不影响已成功的登录。
- **Java 管理**：匹配游戏所需的 Java 主版本，检测系统安装与启动器托管环境。首页启动按钮实时显示所选版本的 Java 就绪状态；启动时缺少所需 Java 会提供一键下载并自动重试，也可在 Java 路径设置旁手动下载 Java 8、16、17、21 或 25（支持进度与取消；优先 Azul JRE，失败后切换 Adoptium，使用并行下载与 SHA-256 校验）。
- **启动核心**：处理版本继承、平台规则、参数与类路径、本地库安全解压、Java 进程启动及状态报告。LittleSkin 账户会自动准备经过 SHA-256 校验的 authlib-injector。
- **整合包**：检查并安装 Modrinth `.mrpack` 与 CurseForge `.zip`，使用独立实例目录并支持 overrides、Fabric、Forge、NeoForge 与 Quilt。导入确认显示游戏、加载器和文件数，可选文件默认不安装；可选文件的远端解析或下载失败仅警告，必需文件失败可重试；磁盘、权限或安全检查错误会中止安装。CurseForge 受限文件可从官方页面下载后选择本地文件，通过可信摘要校验再继续安装。
- **启动器更新**：启动时检测 GitHub Releases 新版本；提供三档更新策略（自动下载 / 仅提示 / 从不检查），发现新版本与更新就绪时发送系统通知，设置页可查看 Release 更新日志。更新前对 Blob、GitHub 镜像和官方源做小流量并行测速；大文件支持四段并发，切源时复用本次下载已完成的分段，不支持 Range 时回退单流。最近 3 个稳定版本存在时优先下载 bsdiff + Zstandard 增量补丁，校验旧文件与补丁后还原，再校验完整目标文件大小和官方 SHA-256；补丁优先从 R2 镜像读取，缺失或失败时回退 GitHub/镜像；补丁缺失、过期、损坏或当前文件被修改时自动回退完整包。macOS 保留一份已验证的官方 ZIP 作为补丁基线。低速判断参考实测结果，文件大小或 SHA-256 不匹配会清除分段并尝试其他源，通过校验后才可安装。旧版布尔更新设置会自动迁移为新策略，详见 [增量更新](docs/patch-updates.md)。
- **桌面界面**：固定为 760×466 的无边框 Electron 窗口，覆盖版本、账户、下载、启动及设置流程。通过「切换版本」重新查看后台安装任务，问题对话框提供重试和复制脱敏详情；关闭弹窗继续任务，面板内的取消按钮停止任务，最终提交期间禁用取消。

### 下载源覆盖

- **BMCLAPI**：版本清单、版本 JSON、客户端、资源索引、资源对象、依赖库，以及 Forge / NeoForge 安装器；所有请求都会保留 Mojang 官方地址作为回退。
- **不走 BMCLAPI**：日志配置（`piston-data.mojang.com/v1/objects`）和 Quilt 的按游戏版本元数据 / 依赖库。BMCLAPI 没有这些端点，因此会直接使用官方地址（依赖库仍保留聚合镜像作为最后回退），不会先发出必然失败的镜像请求。
- **Java 运行时**：由 Azul 与 Adoptium 提供，不属于 BMCLAPI 的镜像范围。

自动化测试覆盖账户、身份验证、下载、Java 选择、游戏启动、加载器、整合包、设置、本地版本管理及启动器更新等领域。

## 宣传片

宣传片不再存放于仓库中，请通过外部链接观看：<!-- TODO: 宣传片外链（由维护者填写） -->

## 实际界面

以下截图于 2026-11-24 使用 `2.2.0` Electron 启动器源码截取，使用隔离目录，尚未添加账户或安装游戏。

![沙漠湖泊默认壁纸与启动器主界面](assets/launcher-screenshot.png)

![当前源码账户管理实际界面](assets/launcher-accounts.png)

官网不展示启动器真实界面截图，上面的截图仅在 README 中展示。下载区可选择系统和架构，主按钮完成 Cloudflare Turnstile 真人验证后通过独立签名 Worker 进行 1 MiB 分块、默认 4 路并发下载，显示速度、进度及取消，并在固定源失败时回退。文件大小和官方 SHA-256 校验通过后才交给浏览器保存，取消或关闭页面不会保留分段。GitHub 原始下载和网盘仍公开，不经过网页下载器。版本更新公告默认展开，只展示最新一个版本。官网不展示 SHA-256 数值；启动器安装更新前也会校验文件。配置和配套部署完成前，验证下载按钮保持不可用。

## 平台支持与使用前提

- **平台覆盖**：Windows x64 / ia32 / ARM64、Linux x64 / ARM64 / ARMv7、macOS x64 / ARM64 均提供公开构建与 SHA-256 校验。除 Linux ARMv7 外，每个目标都由对应的原生 runner 执行启动与升级验收，未通过不发布。ARMv7 目前只做构建与文件校验：GitHub 不提供 32 位 ARM runner，且 AppImage 运行时在 QEMU 用户态下无法执行，因此该产物尚未完成启动验收。
- **更新替换**：更新下载完成后点击「重启并安装」才替换程序。Windows 保留当前 EXE 名称；macOS 使用系统 `ditto` 校验并替换 `.app`，在只读介质、目录不可写或 App Translocation 环境下提供 ZIP 手动替换入口；Linux 替换 AppImage。辅助进程握手成功后才退出旧程序。新版窗口实际显示、预加载桥接与本地界面加载完成、核心资源检查通过且主页就绪后，在后台确认更新；设置、账户和版本扫描独立加载。未确认时保留备份，按事务状态提供重试或保留当前版本；界面不再提供「恢复上一版」选项。
- **更新记录与清理**：每个安装路径独立记录更新状态。新版确认启动后，最近一份旧版备份会移到受管更新目录，本次更新暂存和更早的受管备份会清理。无记录的 Windows 历史 EXE 和 `.old` 可在设置中勾选后移入回收站。游戏数据不在更新清理范围内。
- **LittleSkin 验证服务**：Yggdrasil 仅在客户端和服务端使用相同验证服务时生效；LittleSkin 账户不能替代正版账户，也不会获得进入正版验证服务器的权限。参见 [LittleSkin 用户使用手册](https://manual.littleskin.cn/yggdrasil/)。
- **CurseForge 元数据**：安装依赖 CurseTools 提供的文件元数据，或配置 `CURSEFORGE_API_KEY`。临时查询失败会自动重试，已解析的元数据随补齐会话保存，重启后无需重新查询；缺少可信摘要时不会用本地文件顶替校验，已下架文件仍需从整合包发布页获取。
- **加载器兼容性**：支持 Fabric、Forge、NeoForge 与 Quilt 整合包，加载器版本安装前会向各自官方元数据校验；整合包能否正常运行最终取决于游戏版本与其中具体 Mod。
- **整合包补齐会话**：按游戏目录持久化，重启或切换回原目录后会自动恢复。会话进入等待补齐状态时，启动器会在 `launcher-cache` 保留一份校验过的归档副本，原始归档被移动、重命名或删除后仍可继续，副本在会话完成或放弃后删除；原归档内容被改动时才要求重新选择整合包。

## 运行要求

- Windows 10/11、macOS 或 Linux，安装包架构需与设备匹配；Electron 43 不支持 Windows 7/8/8.1
- 源码开发支持 Node.js `>=24 <27`、npm `11.x`；推荐版本由 `.nvmrc`、`.node-version` 与 `packageManager` 标明。
- Vercel 网站使用 Node.js `24.x`。正式构建与 CI 仍固定使用 Node.js `26.10.0`、npm `11.13.0`，由工具链检查保证输入一致。
- 用于元数据、游戏文件、账户验证及托管 Java 下载的网络连接
- 进行正版在线游戏时，需要合法拥有的 Minecraft Java 版账户

## 从源码运行

Windows 提供单文件便携 EXE，无需安装，打包文件名不带版本号（版本仍保留在程序及 Release 标签中）。首次运行将 Electron 和程序文件释放到 EXE 旁的 `Melody/runtime/` 子目录，后续复用已完成的运行目录。各构建按内容指纹独立存放，并发释放与清理由互斥锁协调；正在运行的版本不会被清理。启动准备成功、主页就绪后，在后台保留当前版本和最近一个旧版本，清理其余未使用的运行目录及超过一天的解压残留。若 EXE 旁无法写入，回退到 `%LOCALAPPDATA%\MelodyOfOblivion\runtime`。账号和设置仍保存在原用户数据目录；旧版的 `启动器运行文件` 不会自动迁移或删除，关闭所有旧版启动器后可手动删除。关闭所有启动器后可以删除运行目录，下次启动会重新释放。

运行发布包无需安装 Node.js，Java 仅用于运行 Minecraft。

```powershell
npm ci
npm run dev
```

系统目录模式使用操作系统默认的 Minecraft 应用数据目录（Windows 为 `%APPDATA%\.minecraft`）。本地目录模式使用启动器 EXE 旁的 `.minecraft`，不会因运行文件子目录或缓存回退而改变。整合包实例存放在所选 `.minecraft\melody-instances` 下。

窗口打开后先显示准备页，检查必要的界面、预加载和核心模块资源是否存在、非空且可读。核心检查通过后立即进入主页；可选资源、设置、账户或版本扫描异常由各自模块提示。Windows 便携 EXE 的运行文件释放发生在 Electron 启动之前，准备页在释放完成后显示。

设置与账户模块首次使用时准备各自的配置和备份；日志、游戏及缓存目录由所属模块按需创建。已有配置保留，主文件缺失或损坏时尝试恢复有效备份；无法恢复时保留损坏内容并提示对应模块错误。设置读取失败时不会用默认值覆盖原配置。核心资源缺失时需重新下载完整启动器；游戏目录不可写时可在设置中选择其他目录。准备流程不下载 Minecraft 或 Java，也不执行游戏文件完整校验；游戏文件补全见下文「诊断与安装重试」。

Java 检测在主页就绪后于后台进行，使用已保存的设置。设置页与游戏模块分别保存探测缓存，游戏模块按目录使用独立缓存文件，避免并发写入冲突。可执行文件或运行时文件变化时重新探测，设置中的「重新检测」会绕过缓存。缺少 Java 时以启动按钮状态与轻提示引导，不自动弹出阻塞对话框。版本列表会沿继承链解析每个版本的 Java 需求，首页据此在下载完成前就能提示 Java 是否就绪。

各业务模块的后台进程按需启动，并在当前游戏目录内复用；切换目录后创建新的服务。主页的版本扫描、Java 检测与加载器安装分开执行，模块进程异常退出后可重新调用以启动新进程；登录会话等临时状态需重新建立。活动下载期间保留切换游戏目录的保护。游戏原生库按归档内容与排除规则缓存在 `.minecraft\launcher-cache\native-archives`，每次复用会校验解压文件；归档变化或缓存损坏时重新解压。每个游戏进程使用独立副本，退出只清理该进程的副本，不删除共享缓存。缓存保留旧代，关闭游戏后可手动清理。

启动耗时记录在用户数据目录的 `logs\startup-latest.json`，包含主进程入口、Electron 就绪、窗口显示、准备页绘制、设置 / 账户 / 本地版本读取、主页就绪（`core-ready`）和后台 Java 检测阶段。记录从主进程开始执行时计时，无法测量便携 EXE 在启动 Electron 前的解压耗时；文件只保留最近一次记录，不包含账户凭据。

## 开发命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 以开发模式启动 Electron 应用 |
| `npm run check` | 检查 JavaScript 语法及未使用变量、不可达分支、危险 finally 等错误 |
| `npm run lint` | 运行完整 ESLint 检查 |
| `npm test` | 运行 Node.js 自动化测试 |
| `npm run smoke` | 在全新的临时用户数据与游戏目录中运行 Electron，确认准备完成、配置可读且主页可操作后退出并清理 |
| `npm run verify:toolchain` | 验证固定 Node、npm、Electron 和 electron-builder 版本 |
| `npm run verify:dev-toolchain` | 检查兼容的开发环境和锁文件完整性 |
| `npm run test:coverage` | 运行完整测试并检查高风险模块覆盖率门禁 |
| `npm run build -- --target windows-x64` | 使用统一入口构建单一目标，默认不发布 |
| `npm run build:win` | 构建 Windows 持久运行目录便携 EXE |
| `npm run build:linux` | 构建 Linux AppImage |
| `npm run build:mac` | 构建 macOS zip 包 |

持续检查、发布门槛与各平台启动验证范围见[持续检查与发布验证](docs/ci-release-validation.md)。

## 开发与贡献

欢迎通过 Issue 反馈问题、提出建议，或提交 PR 改进代码与文档。

- [开发指南](docs/development.md)：环境准备、代码入口、常见修改示例与检查命令。
- [开发与回归用例](docs/development-cases.md)：按功能列出的操作步骤、预期结果与自动化测试对应。
- [模块隔离说明](docs/module-isolation.md)：后台进程、界面边界、故障恢复、取消与共享文件约束。
- [贡献指南](CONTRIBUTING.md)：Fork、分支、PR 提交与评审流程。
- [行为准则](CODE_OF_CONDUCT.md)：社区行为标准、私密举报渠道与处理方式。
- [安全政策](SECURITY.md)：安全维护范围、漏洞报告与协调披露。

仓库提供 Bug／功能建议表单和 PR 模板；提交 PR 后会按改动范围运行现有自动检查与打包验证。

## 仓库结构

```text
src/
├── main/                 主进程装配与后台模块实现
│   ├── accounts/         Microsoft、离线与 LittleSkin 账户
│   ├── minecraft/        下载、Java、加载器、启动与整合包
│   ├── settings/         持久化设置
│   ├── updater/          启动器更新
│   ├── worker-modules/   各业务的独立后台入口
│   ├── module-process.js 后台进程管理与 RPC
│   └── module-worker.js  后台调用、进度与取消协议
├── preload/              沙箱化的渲染进程桥接层
└── renderer/             启动器界面
test/                     自动化测试
assets/                   共用美术资源
index.html                项目落地页
site.js                   落地页翻译与交互逻辑
styles.css                落地页样式
```

官网位于仓库根目录，Electron 启动器界面位于 `src/renderer`。官网不嵌入启动器截图，`assets/launcher-screenshot.png` 和 `assets/launcher-accounts.png` 两张真实截图仅供 README 展示；界面变化后需重新采集截图。

R2 公共对象存储保留八类安装包与发布清单，继续供启动器更新及官网签名下载网关读取；默认验证入口是独立的 `verified-downloads.melodyoblivion.xyz`，不接管公共 `downloads` 域名。GitHub 官方发布决定版本、大小和 SHA-256，R2 文件全部上传并回读校验后才更新下载清单。官网主按钮恢复真人验证与分段并发，GitHub 原始下载和网盘仍公开。配置、回填、部署与性能测试见 [对象存储下载](docs/object-storage-downloads.md) 和 [Cloudflare 下载网关](cloudflare/README.md)。

## 安全说明

- Electron 渲染进程启用了上下文隔离和沙箱，并关闭 Node.js 集成。
- LittleSkin 的访问令牌和客户端令牌不会出现在提供给渲染进程的账户对象中。
- 在线账户令牌使用 Electron `safeStorage` 加密保存。如果安全存储不可用，或 Linux 使用 `basic_text` 等无保护后端，启动器会拒绝保存或读取在线凭据。离线账户仍可使用。
- 启动器按用户数据目录限制多开；再次打开会聚焦已有窗口。同一文件的账户和设置修改也会在不同存储对象之间排队，避免互相覆盖。
- 下载目标、整合包路径、压缩包解压位置和远程模组 URL 均会经过验证，以降低路径穿越及不安全 URL 的风险。
- 上游元数据提供哈希时，SHA-1 校验可发现意外损坏，但不应将 SHA-1 视为现代的真实性保证。

安全漏洞请按[安全政策](SECURITY.md)私密报告至 [leiming2333@qq.com](mailto:leiming2333@qq.com)。请勿包含账户文件、访问令牌、刷新令牌、设备代码或个人 Minecraft 数据。

## 诊断与安装重试

启动前会验证客户端、继承依赖、原生库、日志配置及资源对象；文件缺失时，问题对话框提供「补全文件并启动」。补全只修复运行文件，不覆盖版本 JSON、存档、Mod 或实例配置。版本 JSON 自身损坏时需重新安装对应版本。验证会读取资源文件，首次启动或大型资源包的检查耗时取决于磁盘速度。

账户和设置以原子写入方式保存，保留上一份有效的 `.bak`；损坏文件会保留为 `.corrupt-摘要`。有效备份可自动恢复并显示提示；无有效备份时停止写入并展示恢复路径，不静默重置账户。备份中的在线凭据仍使用原有加密格式。

问题对话框可以导出 JSON 诊断报告，包含版本、系统、白名单设置、当前错误及启动阶段记录。报告不会读取账户文件或自动附加游戏日志，常见凭据字段会脱敏；路径等个人信息仍应在分享前检查。

Windows 超长命令使用 Java 9+ 参数文件或 Java 8 类路径清单。Java 9+ 参数文件按所选 Java 的本地编码写入，游戏令牌不写入参数文件；路径无法无损编码时明确提示更换目录。普通长度参数继续通过原生进程参数传递。32 位 Java 的实际堆上限为 1536 MiB；托管运行时按架构隔离，无可用的 ARM32/其他架构发行包时需手动安装兼容 Java。

本轮修复范围、验证结果和后续路线见[可靠性改进记录](docs/reliability-improvements-2026-10-31.md)。

Java 的标准输出和错误输出保存到游戏根目录的 `launcher-cache/game-logs`，单个日志最多 2 MiB，默认保留最近 5 次；正在运行游戏的日志不会被清理。日志隐藏已知账户令牌和常见凭据字段，不记录完整启动命令。异常退出提示提供日志路径；分享前仍应检查日志中的用户名、服务器地址等个人信息。

整合包预览和安装共用归档安全校验。经过摘要校验的下载缓存在游戏根目录的 `launcher-cache/modpack-files`，安装失败或取消后可供重试复用；每次复用都会重新校验。没有可信摘要的文件不进入此缓存。手动补齐先复制至临时文件再校验，文件名不同但摘要匹配的文件也可使用。等待补齐前会结束下载并清理半成品。

实例列表隐藏内部暂存目录。下次启动扫描或安装时仅回收带有本启动器归属标记、路径安全且非活跃的崩溃残留，保留已校验缓存；清理失败可在下次重试。需要释放缓存空间时，可在关闭游戏、停止安装后删除缓存目录。

构建使用固定工具链、锁文件与单一平台目标定义，产物写入独立的干净目录。手动 CI 生成八类安装包、校验侧文件、`SHA256SUMS`、构建清单和七类原生启动/升级报告，不公开发布；版本标签验证通过后才发布。可重复构建在此指输入固定且产物可追溯，不承诺字节完全一致。详见[发布验证说明](docs/ci-release-validation.md)。

v2.2.0 起，更新包与清单采用独立 Ed25519 签名，客户端内置公钥并在安装前验签。公钥指纹（SPKI DER / SHA-256）为 `7e5ccc6204ba9faad1b9afbb5baff26ff4ba2be922a0b32a8caed1e0987ca0fb`，首次迁移和密钥轮换说明见[发布签名](docs/release-signing.md)。Windows/macOS 平台签名、公证已接线，但尚未配置平台证书。内置 Microsoft Client ID 审核状态未知，设置页支持自己的 ID 并提供替代登录指引，详见[Microsoft 登录配置](docs/microsoft-client-id.md)。完成范围见[改进落实记录](docs/repository-improvements.md)。

## 历史资料

- [百度百科：忘却的旋律（《Minecraft》游戏启动器）](https://baike.baidu.com/item/%E5%BF%98%E5%8D%B4%E7%9A%84%E6%97%8B%E5%BE%8B/16496487)：社区编辑的二手资料，用于参考常见的 2012/2014 时间线与最终版本说法。
- [Minecraft: Java Edition is moving house](https://www.minecraft.net/en-us/article/java-edition-moving-house)：Mojang 关于 Mojang 账户迁移至 Microsoft 账户的公告。

这些链接仅用于说明历史背景，并不代表相关方认可本重制项目。请勿从未经验证的镜像下载旧启动器程序。

## 许可证与商标

本项目采用 [GNU General Public License v3.0](LICENSE) 许可。第三方名称、商标及素材仍受各自权利人的条款约束。

Minecraft 是 Microsoft 的商标。本项目为非官方项目，与 Microsoft 或 Mojang Studios 无隶属或认可关系。“忘却的旋律”名称仅用于指代和致敬历史启动器，本项目不主张拥有原项目。
