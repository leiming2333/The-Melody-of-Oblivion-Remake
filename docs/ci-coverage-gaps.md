# CI 覆盖缺口审查（v2.7.0）

审查目标：找出「代码写了，但从未在任何机器上验证过」的路径。这类缺口最危险，因为它们永远是绿的。

审查范围：`.github/workflows/**`、`.github/actions/**`、`scripts/ci-matrix.cjs`、`scripts/release-targets.cjs`、`scripts/test-coverage.cjs`、`scripts/coverage-thresholds.json`、`package.json`、`test/**` 中的平台条件。

审查日期：2026-12-27。本文件只做记录与建议，未改动任何生产代码或 CI 配置。

---

## 结论速览

| # | 声称 | 核实结论 | 严重度 |
| --- | --- | --- | --- |
| 1 | `java-launch-arguments` 的 Windows 原生测试在 CI 上从不执行 | **成立** | 高 |
| 2 | macOS 代码签名永远拿不到证书 | **不成立**（条件可为真） | — |
| 3 | `linux-armv7l` 的 AppImage 从未启动过 | **成立** | 高 |
| 4 | Windows-only 测试在 PR 阶段不跑 | **部分成立**（需拆分：文件级 vs 用例级） | 高 |
| 5 | （额外发现）`release-smoke.yml` 被 `build.yml` 调用时从未传入 `emulated` 相关输入 | **成立**（与 #3 同源） | 高 |
| 6 | （额外发现）覆盖率门禁只覆盖 4 个目录，`src/main/minecraft/java-*.js`、`src/main/portable-runtime.js` 等无门禁 | **成立** | 中 |
| 7 | （额外发现）`check.yml` 的 `pull_request` 与 `package-smoke.yml` 的 `paths` 过滤导致部分 PR 完全不跑原生包冒烟 | **成立** | 中 |
| 8 | （额外发现）`package-smoke.yml` 用的是 **smoke 矩阵**（`ci-matrix.cjs:6` 已过滤 `smokeRunner`），故 `linux-armv7l` 在 PR 阶段连包都不打；macOS 签名/公证在任何阶段都无断言 | **成立** | 中 |

---

## 缺口 1：`java-launch-arguments` 的 Windows 原生端到端测试从未执行（成立）

### 位置

- `test/java-launch-arguments.test.js:116-118`
- `docs/reliability-improvements-2026-10-31.md:42`（唯一出现该变量的地方，且是给开发者看的手工命令）

### 证据

测试用 `skip` 条件自我禁用：

```js
// test/java-launch-arguments.test.js:116
test('native Java executes Unicode long classpaths through both argfiles and Java 8 manifest JARs', {
  skip: process.platform !== 'win32' || !process.env.MELODY_JAVA_TEST_HOME
}, async (t) => {
```

全仓库对 `MELODY_JAVA_TEST_HOME` 的搜索只有 3 处命中：

| 文件 | 行 | 性质 |
| --- | --- | --- |
| `test/java-launch-arguments.test.js` | 117, 121 | 读取变量 |
| `docs/reliability-improvements-2026-10-31.md` | 42 | PowerShell 文档里的一行示例命令 |
| — | — | **没有任何 CI 配置、`package.json` 脚本或 `scripts/**` 设置它** |

另外，同文件 `test/java-launch-arguments.test.js:152-153` 还读取 `MELODY_JAVA8_TEST_HOME`（Java 8 分支），该变量同样在全仓库没有任何 CI 设置点，只有 `docs/reliability-improvements-2026-10-31.md:44` 的一行注释。

CI 中确实存在 Windows runner：`build.yml:46` 的 `runs-on: ${{ matrix.runner }}` 会调度 `windows-2022` / `windows-11-arm`（见 `scripts/release-targets.cjs:10-12`），并在 `build.yml:55` 执行 `npm test`。所以 `process.platform === 'win32'` 这一半条件是**满足的**；不满足的是 `MELODY_JAVA_TEST_HOME` 这一半。缺的是 JDK 安装与环境变量注入，不是运行器。

### 为什么是缺口

这是全仓库唯一一条真正验证「Windows 命令行长度/编码在真实 JVM 上行为」的测试，而不是对纯函数 `prepareJavaArguments()` 的字符串断言。它验证的三件事在生产里最易炸：

1. 600 个中文+空格路径拼成的 classpath 能否真的被 `java.exe` 接受；
2. argfile（`@argfile`）路径下 JVM 是否真按预期解析；
3. Java 8 的 manifest JAR 回退路径是否真的可执行。

上游的纯函数测试（同文件 19-111 行）只断言 `prepareJavaArguments()` 返回什么字符串，**完全不启动 JVM**。这意味着：如果参数拼装正确但实际传给 `java.exe` 的方式在某个 JDK 版本上不被接受（典型的编码/引号层问题），所有测试依然是绿的。

### 影响

- 启动失败类回归（玩家点「启动游戏」无反应）不会被 CI 拦截，只会在用户机器上出现。
- 与 GBK 系统区域设置相关的编码 bug 完全不可回归测试。
- `ARGUMENT_ENCODING_UNSUPPORTED` / `COMMAND_LINE_TOO_LONG` 这两条错误路径只有纯函数层的假数据覆盖。

---

## 缺口 2：macOS 代码签名拿不到证书 —— **经核实不成立**

### 位置

- `.github/workflows/build.yml:60-61`
- `scripts/release-targets.cjs:16-17`

### 核实过程

声称的核心是「没有任何 target id 以 `macos-` 开头」。实际读取 `scripts/release-targets.cjs:9-26`，8 个 target 的 `id` 依次为：

```
windows-x64
windows-ia32
windows-arm64
linux-x64
linux-arm64
linux-armv7l
macos-x64
macos-arm64
```

`macos-x64` 与 `macos-arm64` **确实以 `macos-` 开头**。因此：

```yaml
# build.yml:60
CSC_LINK: ${{ startsWith(matrix.id, 'macos-') && secrets.MAC_CSC_LINK || ... }}
```

对这两个 target，`startsWith(matrix.id, 'macos-')` 为 **true**，表达式会取 `secrets.MAC_CSC_LINK`。声称中「前缀不匹配」的推理链断了。

### 结论

**经核实不成立。** target id 与工作流中的字符串前缀是匹配的，`macos-` 前缀在这里既是 GitHub 托管运行器名的前缀，也恰好是 target id 的前缀，两者一致。

### 但存在一个真实的相关风险（值得记录，但不是声称里的那个）

前缀能匹配上，**不等于证书一定能到位**。真正的风险在别处：

1. `secrets.MAC_CSC_LINK` 若未在仓库/环境保护中配置，`startsWith(...) && secrets.X` 会得到空字符串，构建静默转为未签名。`build.yml:65` 的 `MELODY_REQUIRE_CODE_SIGNING` 默认值是 `'false'`，所以**未签名构建不会失败**。
2. macOS 的 `smoke` 步骤（`.github/actions/package-smoke/action.yml:145-160`）只做 `ditto -x -k` 解包 + 运行二进制 + 版本/架构校验，**没有任何 `codesign --verify` / `spctl` / `stapler validate` 断言**。也就是说签名与公证即使在本地配置错误，冒烟也是绿的。

这是「配置缺失时静默降级」而非「前缀写错」，性质不同，修复方向也不同（见建议 P2）。

---

## 缺口 3：`linux-armv7l` 的 AppImage 从未启动过（成立）

### 位置

- `scripts/release-targets.cjs:15` 与 `:4-8` 的注释
- `.github/workflows/build.yml:78`、`:84`
- `.github/workflows/release-smoke.yml:30`
- `.github/actions/package-smoke/action.yml:13-16`、`:42`、`:83`、`:91`

### 证据链（逐个核实）

**第一点：`linux-armv7l` 的 `smokeRunner` 为 `null`。** `scripts/release-targets.cjs:15`：

```js
['linux-armv7l', 'linux', 'armv7l', 'ubuntu-24.04', null, 'AppImage'],
//                                              ^^^^ smokeRunner = null
```

`matrix(smoke = true, ...)` 在 `release-targets.cjs:39` 过滤 `target.smokeRunner`，因此该 target 永远不出现在 smoke 矩阵里。

**第二点：没有任何 target 使用 `emulated`。** `release-targets.cjs:18-21` 中 `emulatedBy` 来自元组的**第 7 个元素**，而全部 8 个 target 元组都只有 **6 个元素**，第 7 位全是 `undefined`，于是 `emulatedBy: null`、`emulated: false`。文件注释 `release-targets.cjs:4-8` 明确写着：

> No target uses it today: an AppImage runtime cannot be executed under qemu-user, verified in run 39915177005, so linux-armv7l ships without a runtime gate.

**第三点：`emulated` 这条路径整体是死代码。** `.github/actions/package-smoke/action.yml:83` 与 `:91` 两个步骤的 `if` 都是 `runner.os == 'Linux' && inputs.emulated == 'true'`。由于唯一会传 `emulated` 的调用点（`release-smoke.yml:30` 传 `matrix.emulated`）拿到的永远是 `false`，且 `linux-armv7l` 根本不进 smoke 矩阵，这两个步骤（QEMU 注册 + armhf 容器内冒烟）**在仓库历史上从未执行过**。

注意 `package-smoke.yml:38-42` 调用该 action 时**根本没传** `emulated` 输入，走默认值 `'false'`。

**第四点：`linux-armv7l` 甚至不会被冒烟，且发布时的豁免是显式的。** `build.yml:78` 的 `smoke` job 条件是 `needs.targets.outputs.has_smoke == 'true'`；`build.yml:84` 的 `assemble` 允许 `has_smoke == 'false'` 且 smoke 为 `skipped` 时继续。由于其余 7 个 target 都有 `smokeRunner`，`has_smoke` 仍是 `true`，但 `linux-armv7l` 只是被排除在矩阵外——它产出的 AppImage 会**直接进入 `release-input` 并被发布**（`build.yml:125-142`），从未在任何机器上启动过。

豁免确实是显式的，不是校验漏洞。`scripts/release-assets.cjs:140-142`：

```js
let smoke = { status: 'not-verified', reason: 'No runtime acceptance for this target' };
let upgrade = { status: 'not-verified', reason: 'No runtime acceptance for this target' };
if (item.target.smokeRunner) {
```

只有 `smokeRunner` 为真的 target 才要求 `smoke-<id>.json` 与 `upgrade-<id>.json` 证据（`:149`、`:155` 在证据缺失时直接 throw）。`linux-armv7l` 的 `smokeRunner` 为 `null`，因此**合法地跳过全部运行时证据校验**，以 `status: 'not-verified'` 记入 `release-manifest.json`。

这一设计本身是自洽且诚实的（不伪造证据），本报告据此把缺口 3 定性为**有意识的取舍**而非疏忽。但风险结论不变：**产物会发布，且从未启动过**。`release-manifest.json` 里的 `not-verified` 是机器可读的，但不会有任何用户去看它。

### 为什么是缺口

`linux-armv7l` 的产物完全绕过了「最终包可启动」这一层验证。`build.yml:54-55` 的 `npm run check` 与 `npm test` 是**源码级**验证，不涉及打包产物；`package-smoke` 才是唯一验证「打出来的包能起来」的地方。

### 影响

- 32 位 ARM Linux 发布物可能是坏的（依赖缺失、Electron 二进制不匹配、AppImage 挂载失败等）。
- 失败模式是静默的：`release-manifest.json` 会把它记为 `not-verified`（`release-assets.cjs:140`），但**构建与发布流程完全不为它停下**，也不会在任何 UI 提示处告知用户。
- 该 target 在 PR 阶段连包都不打（见缺口 8），发布阶段打了包但不验——两个阶段都没有任何运行时信号。

---

## 缺口 4：Windows-only 测试在 PR 阶段的状态（部分成立，需要精确拆分）

原始的「PR 阶段完全不跑」表述**过强**，需要按文件级与用例级拆开看。核实如下。

### PR 阶段实际会跑什么

| 工作流 | 触发 | 运行器 | 执行内容 |
| --- | --- | --- | --- |
| `check.yml` | `pull_request`（无条件，`check.yml:5`） | `ubuntu-24.04`（`:14`） | `npm run check`、`verify:version`、`npm run test:coverage` |
| `package-smoke.yml` | `pull_request` + **`paths` 过滤**（`:4-12`） | 各 target runner，含 `windows-2022` | `npm run build` + `package-smoke` action |
| `build.yml` | 仅 `push: tags: v*` 与 `workflow_dispatch`（`:4-7`） | 各 target runner | `npm run check` + `npm test` |

关键结论：

1. **`npm test` 在 PR 阶段的确不在任何 Windows runner 上执行。** `check.yml:25` 只跑 `test:coverage`，而 `test:coverage`（`scripts/test-coverage.cjs:85-91`）虽然确实执行 `test/*.test.js` 全量测试，但运行器是 `ubuntu-24.04`。
2. **`package-smoke.yml` 虽然用 Windows runner，但它不跑 `npm test`。** 它只执行 `npm run build`（`:37`）和 `package-smoke` action。action 内部执行的是 `scripts/verify-packaged.cjs`、`test-portable-runtime.ps1`、`verify-upgrade.cjs`——这些是**打包产物**级验证，不是 `test/**/*.test.js`。
3. **`build.yml` 的 `npm test` 只在打 tag 或手工 dispatch 时发生。** 即：Windows 上的 `npm test` 只在**发布时**执行，PR 阶段没有。

所以「Windows-only 测试在 PR 阶段不跑」对 `npm test` 而言**成立**。原始声称的问题在于它列举的例子里混入了不准确的项：

| 声称举例 | 核实结果 |
| --- | --- |
| `portable-runtime.test.js` | **正确**。`test/portable-runtime.test.js:11` 有 `skip: process.platform !== 'win32'`，在 ubuntu 上整文件跳过。 |
| `update-transactions.test.js`「部分」 | **正确**。该文件大量用 `platform: 'win32'` 作为*参数*（如 `:91`、`:114`、`:162`），这些**在 ubuntu 上照常执行**（因为 platform 是传给被测代码的字符串，不是宿主判断）。真正被跳过的是 `:304`、`:327`、`:340`、`:359`、`:381`、`:401`、`:420` 这 7 条带 `skip: process.platform !== 'win32'` 的用例。 |
| `update-manager.test.js`「部分」 | **正确**。`:29`、`:104`、`:130` 三条用例带 skip。 |

### 额外发现：PR 阶段有更多 Windows 用例被跳过

同类「文件名不带 windows、但内部有 Windows-only 用例」的情况比声称里列的更多：

- `test/update-manager-delta.test.js:291` —— `skip: process.platform !== 'win32'`
- `test/packaged-smoke.test.js:47` —— 反向条件 `skip: process.platform === 'win32'`（这条是 **Linux-only**，即在 `build.yml` 的 Windows runner 上永远跳过）
- `test/java-launch-arguments.test.js:116` —— 见缺口 1
- `test/launch-core.test.js:502` —— `skip: process.platform === 'win32'`（同样 Linux-only）

### 为什么是缺口

`update-transactions.test.js` 里被跳过的 7 条用例，测的是**真实 Windows 进程句柄、junction 重定向、隐藏 helper 握手、父进程退出后 helper 存活**——这些恰恰是「更新把用户安装目录搞坏」这类事故的高发区，也是最难在 Linux 上模拟的部分。它们只在发布 tag 时才跑一次；等到那时，问题已经晚于 PR 反馈窗口，且发现者是发布流程而非提交者。

更关键：**这些用例一旦在 tag 上失败，修复成本是「重新发版」而不是「改一行再推」**。

---

## 缺口 5（额外发现）：`release-smoke.yml` 的 `emulated` 输入在真实调用链上是死的

`release-smoke.yml:30` 把 `emulated: ${{ matrix.emulated }}` 传给 action，但 `matrix` 来自 `build.yml:81` 的 `needs.targets.outputs.smoke`，而该输出由 `scripts/ci-matrix.cjs:6` 的 `matrix(true, selectedTargets)` 生成，其 `emulated` 字段恒为 `false`（见缺口 3 第二点）。`package-smoke.yml:38-42` 则完全不传该输入。

**结果**：`package-smoke` action 中 `.github/actions/package-smoke/action.yml:82-144` 的整套 QEMU 机制（含 `docker/setup-qemu-action`、armhf 容器、`qemu-user` 机制标注）是**从未被执行过的死代码**，且它自身还带注释描述了一次失败的尝试（`run 39915177005`）。维护者会误以为「armv7 有 emulated 兜底」，实际上没有。

---

## 缺口 6（额外发现）：覆盖率门禁的目录范围过窄

`scripts/coverage-thresholds.json` 只定义了 4 组：`accounts`、`updater`、`downloader`、`modpacks`。`scripts/test-coverage.cjs:26` 对未匹配到源文件的组会报失败，`:33` 对从未被执行的源文件报失败——但**只对出现在这 4 组 `include` 里的文件生效**。

未被任何门禁保护的、且承载核心启动/更新逻辑的文件至少包括：

- `src/main/minecraft/java-launch-arguments.js`（缺口 1 的被测对象，仅有纯函数断言）
- `src/main/minecraft/java-runtime.js`
- `src/main/portable-runtime.js`（Windows-only 测试，PR 阶段被执行的是自禁用版本）
- `src/main/updater/windows-replacement.js`、`install-helper.js`、`transaction-store.js`（`updater/**` 组确实包含这些，但 Windows-only 用例在 ubuntu 上不执行，覆盖率因此**结构性偏低但不会被门禁发现**——阈值是 `lines: 90`，若这些文件的 Windows 分支占比较高，ubuntu 上却仍能过线，说明门禁对平台差异不敏感）

最后一点值得警惕：**覆盖率门禁在 Linux 上通过，不能推断 Windows 分支被覆盖**。阈值是平台无关的固定数字。

---

## 缺口 7（额外发现）：`package-smoke.yml` 的 `paths` 过滤会漏掉部分 PR

`package-smoke.yml:4-12` 的 `paths` 只匹配 `src/**`、`scripts/**`、`build/**`、`package*.json`、`.node-version`、`.github/workflows/**`、`.github/actions/**`。

**不匹配但会影响打包产物的路径**：`assets/**`（`package.json:56-57` 的 `files` 里包含 `assets/app-icon.png` 与 `assets/backgrounds/*.jpg`）、`test/**`、根目录 `index.html`、`styles.css`。

后果：一个只改 `assets/app-icon.png` 或只改测试的 PR，**不会触发任何原生包冒烟**，`check.yml` 只做源码检查。图标类改动导致打包失败（例如 ico/icns 格式问题）只能在 `build.yml` 的 tag 流程暴露。

---

## 缺口 8（额外发现）：macOS 与 32 位 ARM 在 PR 阶段零覆盖

先厘清 `package-smoke.yml` 用的到底是哪个矩阵。`package-smoke.yml:19` 声明输出 `smoke: ${{ steps.matrix.outputs.smoke }}`，`:33` 用 `matrix: ${{ fromJSON(needs.targets.outputs.smoke) }}`，而 `scripts/ci-matrix.cjs:6,9` 输出的 `smoke` 字段来自 `matrix(true, selectedTargets)`——即**已按 `smokeRunner` 过滤后的矩阵**。

因此 PR 阶段的 `package-smoke` 只覆盖 7 个 target（含 `macos-x64`、`macos-arm64`），**`linux-armv7l` 连包都不打**。缺口在 PR 阶段表现为「完全无感知」，在发布阶段表现为「打了包但没验」——两阶段都缺。

在此基础上：

- macOS **打包**在 PR 阶段会被验证（`macos-x64` / `macos-arm64` 的 `smokeRunner` 非 null）。
- macOS **签名/公证**完全不被验证（缺口 2 的相关风险）。`package-smoke` 的 macOS 步骤（`action.yml:145-160`）无 `codesign` / `spctl` / `stapler` 断言。
- macOS **更新事务**已有 `verify-upgrade.cjs` 覆盖（`action.yml:159-160`），这部分是好的。

---

## 待确认项

1. `.github/workflows/build.yml:55` 的 `npm test` 在 `windows-11-arm` 上的实际耗时与稳定性（`timeout-minutes: 30`，`:47`）。

> 原待确认项「`release-assets.cjs` 是否对 `linux-armv7l` 豁免」**已核实并撤销**：见缺口 3 「豁免是显式的」一段。豁免是有意的、显式记录的，不是校验漏洞——这让缺口 3 的定性更清晰（它是有意识的取舍，而非疏忽），但风险结论不变。

---

## 建议修复方向（按优先级，均未实施）

### P1 —— 让 Windows-only 验证在 PR 阶段发生

1. 在 `check.yml` 增加一个 `windows-2022` 的 job，跑 `npm run check` + `npm test`。这是缺口 1 / 4 的**共同**解法：一旦 Windows runner 上跑 `npm test`，`update-transactions` / `update-manager` / `update-manager-delta` 的 Windows 用例全部激活。
2. 同 job 中用 `actions/setup-java` 安装 JDK（17 与 8 各一），并导出 `MELODY_JAVA_TEST_HOME` / `MELODY_JAVA8_TEST_HOME` 环境变量，把 `java-launch-arguments.test.js:116` 的原生用例从「永久跳过」变成「持续执行」。**这是投入产出比最高的一项**：成本是一个 job 加两个环境变量，收益是把全仓库唯一真实的 JVM 端到端测试接入 CI。
3. 若担心 PR 阶段耗时，可对 Windows job 使用 `paths` 过滤（`src/main/minecraft/**`、`src/main/updater/**`、`test/**`），但**不应**让它成为 tag-only。

### P2 —— 让 macOS 签名可验证（对应缺口 2 的真实风险）

1. 在 `package-smoke` action 的 macOS 步骤追加 `codesign --verify --deep --strict`、`spctl --assess`、`xcrun stapler validate`。
2. 明确「无证书时是否允许出包」：当前 `MELODY_REQUIRE_CODE_SIGNING` 默认 `'false'`（`build.yml:65`）。建议让 release tag 流程强制为 `true`，PR 阶段保持 `false` 并显式 `::notice::` 说明「未验签」。
3. 把 `startsWith(matrix.id, 'macos-')` 这类**基于字符串前缀的隐式耦合**改为显式字段（例如在 `release-targets.cjs` 元组中增加 `signing: 'darwin' | 'win32' | null`），避免未来新增 target 时再次踩坑——顺便说明，本次审查正是因为这个前缀恰好成立才判定声称不成立，属于「靠巧合正确」。

### P3 —— 处理 armv7l（对应缺口 3 / 5）

两条互斥路线，需产品决策。注意 `release-assets.cjs:140-142` 已经实现了「无 smokeRunner 即 `not-verified`」的豁免机制，因此下面两条路线**都不需要**先修 `release-assets.cjs`：

- **路线 A（推荐）**：停止发布 `linux-armv7l`。理由是它无法被验证（AppImage 在 qemu-user 下无法运行，见 `release-targets.cjs:4-8`），且 GitHub 无 32 位 ARM 宿主。无法验证的产物不应发布。
- **路线 B**：保留发布，但把 `not-verified` 状态**上浮到用户可见处**（网站下载页 / Release Notes / 启动器更新提示），并删除 `package-smoke` action 里那套从未执行的 QEMU 死代码（`action.yml:82-144`）以免误导维护者以为存在兜底。

无论哪条，都建议删除或明确标注 `release-targets.cjs` 的 `emulatedBy` / `emulated` 机制——当前它是**完全死的基础设施**（暂无 target 使用）。保留一个从未被激活的代码路径，会让后来的维护者误判验证覆盖面。

### P4 —— 扩展覆盖率门禁（对应缺口 6）

1. 在 `scripts/coverage-thresholds.json` 增加 `launcher-runtime` 组，覆盖 `src/main/minecraft/java-*.js` 与 `src/main/portable-runtime.js`。
2. 更重要：让覆盖率**区分平台**。可在 `test-coverage.cjs` 汇总时输出「平台条件用例」清单（扫描 `skip: process.platform`），并在报告里列出「在本次运行器上被跳过的用例数」，使覆盖率报告不再让人误以为全平台都覆盖了。

### P5 —— 修补 `paths` 过滤（对应缺口 7）

`package-smoke.yml:5-12` 的 `paths` 增加 `assets/**`。其余路径（`test/**`、根 `index.html`、`styles.css`）不影响打包产物，可不加。

---

## 方法论备注

- 本报告所有 CI 行为结论均来自静态阅读 `.github/**` 与 `scripts/**`，未执行任何 workflow。
- 「从未执行过」的判定依据是：调用链上所有可枚举的输入组合都无法使条件为真（例如 `emulatedBy` 恒为 null）。这是静态可证的，不依赖历史运行记录。
- 关于缺口 2 的判定，本报告只否定「前缀不匹配」这一具体机制，**不**否定 macOS 签名存在其他风险（已在缺口 2 的相关风险段单独列出）。
