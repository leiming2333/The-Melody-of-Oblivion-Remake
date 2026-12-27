(function exposeUiModules(root) {
  // 版本目录的离线预览数据与版本类型文案。只包含常量与纯函数，不持有任何状态，
  // 供 renderer.js 注入给 modules/version-catalog-ui.js 的上下文使用。
  const versionTypeNames = Object.freeze({
    release: '正式版',
    snapshot: '快照',
    old_beta: '早期测试版',
    old_alpha: '早期版本'
  });

  function versionTypeName(type) {
    return versionTypeNames[type] ?? '其他版本';
  }

  function fallbackVersionResult() {
    return {
      source: { id: 'preview', label: '界面预览', latency: 0 },
      versions: [
        { id: '1.21.5', type: 'release', releaseTime: '2025-03-25T00:00:00Z', installed: true },
        { id: '1.21.4', type: 'release', releaseTime: '2024-12-03T00:00:00Z', installed: false },
        { id: '1.20.1', type: 'release', releaseTime: '2023-06-12T00:00:00Z', installed: true },
        { id: '25w10a', type: 'snapshot', releaseTime: '2025-03-05T00:00:00Z', installed: false }
      ]
    };
  }

  function fallbackLocalVersionResult() {
    return {
      profiles: [
        {
          profileId: '1.21.5',
          type: 'release',
          loaderType: 'vanilla',
          valid: true,
          complete: true
        },
        {
          profileId: 'fabric-loader-0.16.10-1.20.1',
          type: 'release',
          inheritsFrom: '1.20.1',
          loaderType: 'fabric',
          valid: true,
          complete: true
        }
      ]
    };
  }

  function fallbackLoaderResult(gameVersion, loaderType) {
    const examples = {
      fabric: ['0.16.10', '0.16.9'],
      quilt: ['0.26.4'],
      forge: gameVersion === '1.20.1' ? ['47.3.22', '47.3.12'] : ['52.0.28'],
      neoforge: gameVersion === '1.20.1' ? [] : ['21.1.93', '21.1.90']
    };
    return {
      gameVersion,
      loaderType,
      versions: (examples[loaderType] ?? [gameVersion]).map((version) => ({
        version,
        stable: true,
        installed: false
      }))
    };
  }

  const exported = { versionTypeNames, versionTypeName, fallbackVersionResult,
    fallbackLocalVersionResult, fallbackLoaderResult };
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else Object.assign(root.launcherUiModules ??= {}, exported);
})(globalThis);
