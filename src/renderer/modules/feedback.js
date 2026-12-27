(function exposeUiModules(root) {
  // 提示条与问题对话框。它们不持有业务状态，只依赖 toast 元素和「下载 Java 并启动」
  // 这个跨域动作，因此可以通过回调注入，保持叶子依赖。
  function createFeedback({ toast, onJavaFix = () => {} } = {}) {
    let toastTimer;

    function showToast(message, isError = false) {
      window.clearTimeout(toastTimer);
      if (toast.matches(':popover-open')) toast.hidePopover();
      toast.textContent = message;
      toast.classList.toggle('is-error', isError);
      toast.setAttribute('role', isError ? 'alert' : 'status');
      toast.setAttribute('aria-live', isError ? 'assertive' : 'polite');
      toast.showPopover();
      toast.classList.add('is-visible');
      toastTimer = window.setTimeout(() => {
        toast.classList.remove('is-visible');
        if (toast.matches(':popover-open')) toast.hidePopover();
      }, isError ? 6000 : 2800);
    }

    function delay(milliseconds) {
      return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
    }

    function readableError(error) {
      const message = error?.message ?? String(error);
      globalThis.window?.launcherEnvironment?.diagnostics?.reportError?.(message);
      return message.replace(/^Error invoking remote method '[^']+': Error: /, '')
        .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/((?:access[_-]?token|refresh[_-]?token|password|clientToken)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
        .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]');
    }

    function problemGuidance(message, code, domain) {
      if (code === 'CONFIG_CORRUPT' || /已损坏，且没有有效备份/.test(message)) {
        return { title: '配置文件需要恢复', message: '账户或设置文件已损坏，原文件已保留。',
          advice: '请展开错误详情查看原文件和备份路径，恢复有效备份后重试；不要删除账户文件来尝试修复。' };
      }
      if (code === 'ENOSPC' || /ENOSPC|空间不足|磁盘已满/.test(message)) {
        return { title: '存储空间不足', message: '当前目录没有足够空间完成操作。',
          advice: '释放磁盘空间后重试。已通过校验的整合包缓存会保留；请勿删除存档来处理此问题。' };
      }
      if (code === 'MODPACK_OPTIONAL_SKIPPED') {
        return { title: '部分可选文件未安装', message: '整合包已安装完成，部分可选内容暂时不可用。',
          advice: '可以先启动游戏。下方列出未安装的可选文件及原因。' };
      }
      if (/SESSION|SOURCE_CHANGED|ARCHIVE_CHANGED/.test(code ?? '')) {
        return { title: '需要重新导入整合包', message: '原整合包文件、游戏目录或恢复会话已改变。',
          advice: '重新拖入整合包。之前已校验的下载仍可复用。' };
      }
      if (/需要 Java|未找到可用的 Java|未检测到.*Java|无法启动 Java|不是可用的 Java/.test(message)) {
        return { title: 'Java 环境不可用', message: '当前 Java 环境不符合游戏要求，或所选程序无法运行。',
          advice: '可直接下载游戏所需的 Java 并自动重试启动，也可打开「启动设置」重新检测或手动选择 Java 可执行文件。', settings: true };
      }
      if (/SHA-?\d+|校验失败|校验.*不符|文件.*损坏|清单已损坏|文件缺失|不完整/i.test(message)) {
        if (domain === 'update') return { title: '更新包校验未通过', message: '更新包不完整或与官方摘要不符。',
          advice: '重新下载更新包后再安装，当前启动器和回退备份会保留。' };
        return { title: '游戏文件不完整', message: '文件缺失、损坏或校验不匹配，当前操作无法完成。',
          advice: '在版本管理中重新验证或下载该版本；整合包请重新获取可信来源的文件。保留存档和 mods，不要直接删除整个游戏目录。' };
      }
      if (/用户名或密码错误|登录被拒绝|invalid credentials|access_denied/i.test(message)) {
        return { title: '登录未完成', message: '登录信息不正确，或账户服务拒绝了本次请求。',
          advice: '前往「账户管理」确认登录方式并重新登录；检查账户是否可正常访问对应服务。', account: true };
      }
      if (/EACCES|EPERM|权限不足|拒绝访问/i.test(message)) {
        return { title: '无法访问文件', message: '启动器没有访问所需文件或目录的权限，或文件正在被其他程序使用。',
          advice: '关闭占用文件的游戏或程序，并选择可写目录后重试。不要通过关闭系统安全防护来解决。', settings: true };
      }
      if (/Microsoft 登录已过期|登录凭据不可用|invalid_grant|Xbox.*账户/.test(message)) {
        return { title: '账户需要重新授权', message: '登录凭据已过期或账户设置尚未完成。',
          advice: '请前往账户管理重新登录；Xbox 账户请先完成网页上的账户或家庭设置。', account: true };
      }
      if (/登录代码已过期|登录会话不存在或已过期/.test(message)) {
        return { title: '登录代码已过期', message: '浏览器授权未在有效时间内完成。',
          advice: '再次点击「Microsoft 登录」，使用新代码完成授权，旧代码已不能使用。', account: true };
      }
      if (/登录已失效|登录已过期|登录凭据不可用|grant.*expired|must sign in again|invalid_grant|AADSTS(?:700082|700084|50173)\b/i.test(message)) {
        return { title: '需要重新登录', message: '账户的登录授权已失效，暂时无法启动游戏。',
          advice: '前往「账户管理」，重新登录同一账户以更新授权。Microsoft 账户无需先删除；登录成功后再启动游戏。若反复出现，请检查系统日期、时间和时区并同步时间。', account: true };
      }
      if (/未拥有 Minecraft Java 版|没有可用的 Minecraft Java 游戏档案/.test(message)) {
        return { title: '无法使用此游戏账户', message: '此账户未拥有 Minecraft Java 版，或尚未创建 Java 版游戏档案。',
          advice: '确认登录的是拥有 Java 版的 Microsoft 账户，并在 Minecraft 官网完成游戏档案设置后重新登录。', account: true };
      }
      if (/Xbox 档案|成人验证|未成年账户|儿童账户|额外验证/.test(message)) {
        return { title: '账户需要完成设置', message,
          advice: '在 Microsoft / Xbox 官方页面完成提示的账户设置或安全验证；未成年账户请由家庭组织者处理。完成后重新登录启动器。', account: true };
      }
      if (/授权被拒绝|登录已被拒绝/.test(message)) {
        return { title: '未完成登录授权', message: 'Microsoft 登录授权被拒绝。',
          advice: '再次点击「Microsoft 登录」，在浏览器中确认账户并允许授权。', account: true };
      }
      if (/注册审核|登录配置不可用|Client ID|登录未配置/.test(message)) {
        return { title: '启动器登录配置异常', message: '启动器的 Microsoft 登录配置或应用注册需要维护者处理。',
          advice: '这通常与账户密码或网络无关。请联系维护者；应用所有者可在高级登录设置中使用自己的 Client ID。也可在账户管理中使用离线账户或 LittleSkin，二者均不能提供正版验证。', account: true, settings: true };
      }
      if (/登录已失效|登录已过期|账户令牌已失效/.test(message)) {
        return { title: '需要重新登录', message: '账户的登录授权已失效，暂时无法启动游戏。',
          advice: '前往「账户管理」，重新登录 LittleSkin 账户后再启动游戏。若反复出现，请检查系统日期、时间和时区并同步时间。', account: true };
      }
      if (/连接超时|连接失败|fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT/i.test(message)) {
        return { title: '无法连接服务', message: '请求未能完成，可能是网络中断、连接超时或服务暂时不可用。', advice: '检查网络连接和系统时间后重试；如使用代理，请检查代理设置。网络正常但仍失败时，请稍后再试。' };
      }
      if (/服务暂时不可用/.test(message)) {
        return { title: '登录服务暂时不可用', message, advice: '等待一段时间后重新尝试登录。' };
      }
      return { title: '操作未完成', message, advice: '请根据错误信息检查账户、网络或启动设置。若重试后仍失败，请将下方错误信息反馈给启动器维护者。' };
    }

    function showProblem(error, title = '操作未完成', options = {}) {
      const message = readableError(error);
      const guidance = problemGuidance(message, error?.code, options.domain);
      const dialog = document.querySelector('#problemDialog');
      document.querySelector('#problemTitle').textContent = guidance.title === '操作未完成' ? title : guidance.title;
      document.querySelector('#problemMessage').textContent = guidance.message;
      document.querySelector('#problemAdvice').textContent = guidance.advice;
      document.querySelector('#problemError').textContent = [error?.code ? `错误代码：${error.code}` : '',
        error?.phase ? `阶段：${error.phase}` : '', message].filter(Boolean).join('\n');
      document.querySelector('#problemDetails').open = false;
      document.querySelector('#problemAccountButton').hidden = !guidance.account;
      const settingsButton = document.querySelector('#problemSettingsButton');
      if (settingsButton) settingsButton.hidden = !guidance.settings;
      const javaFixButton = document.querySelector('#problemJavaFixButton');
      if (javaFixButton) {
        const majorVersion = Number.isInteger(options.javaFix) ? options.javaFix : undefined;
        javaFixButton.hidden = !Number.isInteger(majorVersion);
        javaFixButton.textContent = `下载 Java ${majorVersion} 并启动`;
        javaFixButton.onclick = majorVersion === undefined
          ? null
          : () => {
              dialog.close();
              onJavaFix(majorVersion);
            };
      }
      const retryButton = document.querySelector('#problemRetryButton');
      if (retryButton) {
        retryButton.textContent = options.retryLabel ?? '重试';
        retryButton.hidden = typeof options.retry !== 'function';
        retryButton.onclick = typeof options.retry !== 'function' ? null : () => {
          dialog.close(); void options.retry();
        };
      }
      if (!dialog.open) dialog.showModal();
    }

    return { showToast, delay, readableError, problemGuidance, showProblem };
  }

  const exported = { createFeedback };
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else Object.assign(root.launcherUiModules ??= {}, exported);
})(globalThis);
