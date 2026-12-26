(function exposeUiModules(root) {
  // 拖入导入：把 Mod .jar 或整合包拖到窗口上的提示与导入流程。整合包安装本身由
  // renderer.js 的 withModpackUi 负责，这里只按回调注入，保持叶子依赖；
  // 「导入进行中」与其他任务互斥，因此通过 state 的读写器与 renderer.js 共享同一份。
  function createModImportUi(context) {
    const { state, document, filesApi, minecraft, versionSelect, modpackDropOverlay,
      showToast, readableError, installDroppedModpack } = context;

    let modpackDragDepth = 0;

    document.addEventListener('dragenter', (event) => {
      if (!document.querySelector('#startupScreen').hidden) return;
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      modpackDragDepth += 1;
      modpackDropOverlay.hidden = false;
    });

    document.addEventListener('dragover', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });

    document.addEventListener('dragleave', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      modpackDragDepth = Math.max(0, modpackDragDepth - 1);
      if (modpackDragDepth === 0) modpackDropOverlay.hidden = true;
    });

    document.addEventListener('drop', async (event) => {
      event.preventDefault();
      if (!document.querySelector('#startupScreen').hidden) return;
      modpackDragDepth = 0;
      modpackDropOverlay.hidden = true;
      const files = Array.from(event.dataTransfer?.files ?? []);
      const paths = files.map(file => filesApi?.getPath?.(file));
      if (!paths.length || paths.some(filePath => !filePath || !/\.(jar|mrpack|zip)$/i.test(filePath))) {
        showToast('请拖入 Mod .jar，或 Modrinth .mrpack / CurseForge .zip 整合包');
        return;
      }
      if (state.modImportActive || state.versionDownloadActive || state.versionDeleteActive
        || state.launchRequestActive || state.javaFixActive) {
        showToast('请先等待当前任务完成后再导入');
        return;
      }
      if (paths.some(filePath => /\.(mrpack|zip)$/i.test(filePath))) {
        if (paths.length !== 1) { showToast('整合包请一次拖入一个；多个 Mod 可以一起拖入'); return; }
        await installDroppedModpack(paths[0]);
        return;
      }
      const targetId = versionSelect.value;
      if (!targetId) { showToast('请先在游戏列表中选择已安装的游戏，再拖入 Mod'); return; }
      if (!minecraft?.importModFile) { showToast('Mod 导入需在启动器应用中使用'); return; }
      state.modImportActive = true;
      let imported = 0;
      const failures = [];
      try {
        showToast(`正在导入 ${paths.length} 个 Mod…`);
        for (const filePath of paths) {
          try { await minecraft.importModFile(targetId, filePath); imported++; }
          catch (error) { failures.push(readableError(error)); }
        }
        showToast(failures.length
          ? `已导入 ${imported} 个 Mod，${failures.length} 个失败：${failures[0]}`
          : `已将 ${imported} 个 Mod 导入当前游戏，启动游戏后生效`, failures.length > 0);
      } finally { state.modImportActive = false; }
    });

    return {};
  }

  const exported = { createModImportUi };
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else Object.assign(root.launcherUiModules ??= {}, exported);
})(globalThis);
