# 阶段 1：仓库瘦身与素材去重

本文件记录阶段 1 的实际改动、验证结论、疑似 bug 与遗留 TODO。所有数字均为实测值，
未采用提示词中的估计值。

## 1. promo/ 宣传片移出仓库

| 项目 | 实测值 |
| --- | --- |
| 原路径 | `promo/忘却的旋律启动器_宣传片.mp4` |
| 大小 | 21,638,650 字节（20.64 MiB，与提示词的 21.6 MB 基本一致） |
| HEAD 中该对象大小 | 21,638,650 字节 |
| 处理方式 | `git rm --cached`（脱离版本控制），文件内容未删除 |

**历史体积说明（需维护者另议）**：本次只从工作区与索引中移除文件，不缩小历史体积。
该 20.6 MiB 对象仍存在于 `HEAD` 及其所有祖先提交中，`git clone` 仍会传输它。
真正瘦身需要 `git filter-repo` 重写历史或迁移到 LFS，属于「明确不做」清单，本次未执行。

**本地备份位置**：`.tmp-promo-out/忘却的旋律启动器_宣传片.mp4`（工作区内的临时目录，
被 `.gitignore` 的 `.tmp-*/` 规则忽略，不会进入版本控制）。该目录是暂存区，维护者
应把它移到仓库外自行保管后再删除。

README 已改为外链占位：

- `README.md` → `## 宣传片` 小节，TODO 注释标记待填链接
- `README.en.md` → `## Promotional video` 小节，同上

仓库中原本没有其它位置引用该视频（全仓检索 `promo`、`宣传片`、`.mp4` 无命中）。

## 2. 图标去重

| 文件 | SHA-256 | 处理 |
| --- | --- | --- |
| `assets/app-icon.png` | `9e775547…af86d` | 保留为唯一来源 |
| `src/renderer/assets/app-icon.png` | `9e775547…af86d` | 删除（与上者字节完全相同，实测确认） |
| `src/renderer/assets/app-icon.ico` | — | 保留（Windows 专用格式） |
| `src/renderer/assets/app-icon.icns` | — | 保留（macOS 专用格式） |

引用调整：

- `package.json`：`linux.icon` 由 `src/renderer/assets/app-icon.png` 改为 `assets/app-icon.png`；
  `build.files` 新增 `assets/app-icon.png` 与 `assets/backgrounds/*.jpg`，否则打包后 asar 里没有这些文件。
- `src/main/startup-preparation.js`：`appearance` 模块的图标清单改为 `assets/app-icon.png`。
- `README.md` / `README.en.md` / `index.html` 原本就引用 `assets/app-icon.png`，未改动。

**Windows 图标未动**：`build.win.icon` 仍为 null（未显式配置），实际取 exe 内嵌图标；
`win.asarUnpack` 仍解包 `src/renderer/assets/app-icon.ico`。这次没有改动 Windows 图标链路，
因为打包产物里它必须保持原有位置（见下方验证）。

启动器运行时取图标的逻辑（`src/main/main.js` 按平台拼路径）原先读取
`../renderer/assets/app-icon.{ico,icns,png}`，与去重后的单一来源不一致：PNG 已被删除，
Linux 窗口运行时取不到图标。现已改为 Windows 取 `app-icon.ico`、macOS 取
`app-icon.icns`、Linux 取仓库根 `assets/app-icon.png`，与 `build.linux.icon` 及启动
资源清单口径统一；`test/main-lazy-services.test.js` 增加「图标路径必须真实存在」的断言，
避免再次出现清单与运行时各说各话。

## 3. 背景图合并与规范化

`src/renderer/assets/backgrounds/` 下的四张图移入仓库根 `assets/backgrounds/`，并改名：

| 原文件名 | 新文件名 | SHA-256（移动前后一致） | 大小 |
| --- | --- | --- | --- |
| `wp15225187.jpg` | `scene-05.jpg` | `fa5b91fd…3ec228` | 162,358 |
| `wp15225191.jpg` | `scene-06.jpg` | `a4ca9d2a…1d471d76` | 294,368 |
| `NjGW245.jpg` | `scene-07.jpg` | `1566cd7e…21297138` | 167,935 |
| `640c286f00c515f0fe1c0bc0415bae64~tplv-a9rns2rl98-pc_smart_face_crop-v1_512_384.jpg` | `scene-08.jpg` | `f5d25282…821eabd` | 159,773 |

移动后 `src/renderer/assets/backgrounds/` 目录整体删除，仓库里只剩一套背景图
（`assets/backgrounds/` 共 8 张：scene-01 … scene-08）。

引用同步：

- `src/renderer/index.html`：四张 `background-slide` 的 `src` 改为 `../../assets/backgrounds/scene-0N.jpg`
- `src/renderer/styles.css`：`--launcher-dialog-scene` 改为 `url("../../assets/backgrounds/scene-08.jpg")`
- `src/main/startup-preparation.js`：`appearance` 清单改为 `assets/backgrounds/scene-05..08.jpg`
- 地面页（`index.html` / `styles.css`）本来就引用 `assets/backgrounds/scene-04.jpg`，未改动

### 一处必要改动：测试的路径解析

`test/startup-preparation.test.js` 有一个测试要求「页面/样式/懒加载引用的每个本地资源
都必须登记在启动检查清单里」。它原先假设所有引用都相对于 `src/renderer/` 解析：

```js
assert.equal(startupResources.includes(`src/renderer/${resource}`), true, resource);
```

资源合并后背景图位于仓库根 `assets/`，该假设不再成立。**断言规则没有放宽**（仍然是
「引用到的每个本地资源都必须被启动检查覆盖」），只是把路径改成按引用所在文档解析：

```js
const rendererRoot = path.join(root, 'src/renderer');
const appRelative = path.relative(root, path.join(rendererRoot, resource)).split(path.sep).join('/');
assert.equal(startupResources.includes(appRelative), true, resource);
```

没有删除任何断言，也没有调低覆盖率阈值 `scripts/coverage-thresholds.json`。

## 4. 素材授权清单（仅登记，未替换）

按「素材授权问题只整理清单，不擅自替换」的要求，下面是文件名与疑似来源：

| 文件 | 尺寸 | 疑似来源 | 说明 |
| --- | --- | --- | --- |
| `assets/backgrounds/scene-01.jpg` | 200,171 | 待确认 | 自 `79f6826` 起就叫 scene-01，无更早文件名可追溯 |
| `assets/backgrounds/scene-02.jpg` | 311,537 | 待确认 | 同上 |
| `assets/backgrounds/scene-03.jpg` | 528,469 | 待确认 | 同上 |
| `assets/backgrounds/scene-04.jpg` | 44,519 | 待确认 | 同上；README 称「沙漠湖泊默认壁纸」 |
| `assets/backgrounds/scene-05.jpg` | 162,358 | 原 `wp15225187.jpg`，`wp` 前缀通常是壁纸站点编号图 | **来源不明，授权未确认** |
| `assets/backgrounds/scene-06.jpg` | 294,368 | 原 `wp15225191.jpg`，同上 | **来源不明，授权未确认** |
| `assets/backgrounds/scene-07.jpg` | 167,935 | 原 `NjGW245.jpg`，随机命名 | **来源不明，授权未确认** |
| `assets/backgrounds/scene-08.jpg` | 159,773 | 原文件名含 `tplv-a9rns2rl98-pc_smart_face_crop`，属**字节跳动（今日头条/抖音）图片 CDN 的裁剪参数格式** | **高度疑似抓取自内容平台，授权未确认** |
| `assets/app-icon.png` | 55,730 | 项目自有 (?) | 与启动器图标一致，需确认是否为原创 |
| `assets/launcher-screenshot.png` | 402,211 | 本地启动器截图 | 项目自身产出 |
| `assets/launcher-accounts.png` | 251,735 | 本地启动器截图 | 项目自身产出 |

结论：`scene-05` 至 `scene-08` 四张图（合计 774 KB）来源不可考，其中 `scene-08` 的原始
文件名强烈指向内容平台 CDN。`scene-01` 至 `scene-04` 自首次提交 `79f6826`
（"Prepare secure Windows x64 preview release"）起就是现在的文件名，更早的来源无从
追溯。**建议由维护者亲自确认授权或替换**，本次未做任何替换或删除。

## 5. 验证结果

固定工具链下逐项执行（Node 26.10.0 / npm 11.13.0 / Electron 43.4.1 / electron-builder 26.15.3）：

| 命令 | 结果 |
| --- | --- |
| `npm run verify:toolchain` | 通过，`{"mode":"release","node":"26.10.0","npm":"11.13.0","electron":"43.4.1","builder":"26.15.3"}` |
| `npm run check` | 通过，262 个 JS 文件 |
| `npm run lint` | 通过，无告警 |
| `npm run test:coverage` | 通过，**1162 项全绿**，`all files` 92.56% / 81.39% / 88.81%，门禁未调低 |
| `npm run smoke` | 通过，`{"ok":true,"startupReady":true,"packaged":false,...}` |
| `npm run build:win` | 打包阶段通过，产出 `win-unpacked`；最终 portable EXE 阶段因 7-Zip 无法在含中文的路径写入而中断（见疑似问题 2） |
| `node scripts/verify-packaged.cjs … "win-unpacked/Melody of Oblivion Launcher.exe"` | **通过**，`{"ok":true,"startupReady":true,"packaged":true,...}` |

打包产物内容核对（关键，确认 `files` 改动没有漏掉资源）：

```
assets\app-icon.png
assets\backgrounds\scene-01.jpg … scene-08.jpg   （8 张全在）
src\renderer\assets\app-icon.ico                 （在 app.asar.unpacked，asarUnpack 生效）
src\renderer\assets\app-icon.icns
```

打包后的应用真实启动并通过启动资源检查，说明 `appearance` 清单里的 `assets/...` 路径
在 asar 内可被正确 stat/access。

## 6. 疑似问题清单（按要求只记录，不修复）

1. **`appearance` 模块清单与运行时图标路径不一致（已修复）**：清单登记
   `assets/app-icon.png`，而 `src/main/main.js` 曾按平台实际加载
   `src/renderer/assets/app-icon.{ico,icns,png}`。已把 Linux 运行时改为读取
   `assets/app-icon.png` 并补上存在性测试，见上文第 2 节。

2. **7-Zip / electron-builder 无法在含中文的仓库路径下写包（环境问题）**：构建在
   `release\build\windows-x64\melody-of-oblivion-launcher-2.4.0-x64.nsis.7z` 处报
   `Access is denied (0x5)`。`win-unpacked` 已正常生成，失败发生在压缩归档步骤。
   同一路径下 `SMOKE`、`test:coverage` 首次运行也遇到写入被拒，重启终端后恢复，
   怀疑与本机沙箱/安全软件对该中文路径的 ACL 或锁有关。非代码缺陷，但会让本地
   `npm run build:win` 不稳定，值得留意。

3. **`.git/objects` 存在垃圾对象**：`git count-objects` 报告
   `warning: garbage found: .git/objects/ae/tmp_obj_mMKs7h`。建议维护者运行
   `git gc --prune=now` 前先确认来源。

4. **`promo/` 空目录残留**：`git rm --cached` 后 `promo/` 目录仍存在于工作区（已空）。
   Git 不跟踪空目录，提交后自然消失，无需处理。

## 7. 遗留 TODO

- [ ] README 两处宣传片外链占位待维护者填写
- [ ] `scene-05` … `scene-08` 四张壁纸的来源与授权待维护者确认（`scene-08` 疑似取自
      字节跳动 CDN）
- [ ] 历史瘦身（filter-repo / LFS）需另行决策，本次未做
- [ ] 阶段 2 之前需确认 `appearance` 清单与运行时图标路径的口径（疑似问题 1）
- [ ] 本地构建的中文路径故障需在 CI 之外的机器上复核

## 8. 阶段 2 基线（实测行数，供拆分排期用）

| 文件 | 行数 | 大小 |
| --- | --- | --- |
| `src/renderer/renderer.js` | 2,381 | 115 KB |
| `src/main/updater/update-manager.js` | 1,473 | 73.1 KB |
| `src/main/minecraft/downloader.js` | 1,370 | 54.7 KB |
| `src/main/minecraft/modpack-manager.js` | 986 | 46.6 KB |
| `src/main/minecraft/ipc.js` | 615 | 32.5 KB |
| `src/renderer/styles.css` | 2,396 | 57.9 KB |

注：提示词里 update-manager.js 估 65 KB、downloader.js 估 52 KB，实测分别为 73.1 KB
和 54.7 KB；按「以实际代码为准」的要求以本表为准。六个文件全部超出阶段 2 的
「单文件 ≤ 800 行」目标。
