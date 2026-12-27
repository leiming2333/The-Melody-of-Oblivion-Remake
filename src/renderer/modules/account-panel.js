(function exposeUiModules(root) {
  // 账户界面：账户名片、皮肤头像、账户操作、账户列表、离线账户、账户管理入口与设备代码复制。
  // 账户状态通过 state 的读写器与 renderer.js 共享同一份；页面元素、皮肤数据表与提示函数
  // 全部由 context 注入，本模块不反向依赖 renderer.js 的启动流程。
  function createAccountPanel(context) {
    const { state, accountsApi, showToast, showProblem, readableError, defaultSkinUrls,
      skinModelNames, importAccountUi, loadAccountState, refreshMicrosoftConfiguration,
      playerAvatar, accountName, accountType, accountDialog, accountList, accountEmpty,
      offlineNameInput, offlineSkinModelInputs, addOfflineButton, accountFormHint,
      microsoftDeviceCode, microsoftCopyCodeButton, microsoftLoginButton } = context;

    let accountUiModule;

    function normalizedOnlineSkinUrl(value) {
      try {
        const parsed = new URL(String(value ?? ''));
        const hostname = parsed.hostname.toLowerCase();
        const isMinecraftTexture = hostname === 'textures.minecraft.net'
          && /^\/texture\/[a-f0-9]+$/i.test(parsed.pathname);
        const isLittleSkinTexture = hostname === 'littleskin.cn'
          || hostname.endsWith('.littleskin.cn');
        if (!isMinecraftTexture && !isLittleSkinTexture) return undefined;
        if (!['http:', 'https:'].includes(parsed.protocol)) return undefined;
        parsed.protocol = 'https:';
        parsed.hash = '';
        return parsed.toString();
      } catch {
        return undefined;
      }
    }

    function skinUrlForAccount(account) {
      if (account?.type === 'offline') {
        return defaultSkinUrls[account.skinModel] ?? defaultSkinUrls.steve;
      }
      return normalizedOnlineSkinUrl(account?.skinUrl)
        ?? defaultSkinUrls[account?.skinModel] ?? defaultSkinUrls.steve;
    }

    function applySkinAvatar(element, account) {
      const skinUrl = skinUrlForAccount(account);
      element.style.backgroundImage = skinUrl ? `url("${skinUrl}"), url("${skinUrl}")` : '';
      element.classList.toggle('has-player-skin', Boolean(skinUrl));
      element.classList.toggle('is-alex', account?.skinModel === 'alex');
    }

    function setAccountHint(message, isError = false) {
      accountFormHint.textContent = message;
      accountFormHint.classList.toggle('is-error', isError);
    }

    function updateAccountCard() {
      if (state.accountState.current) {
        accountName.textContent = state.accountState.current.name;
        accountType.textContent = state.accountState.current.type === 'microsoft'
          ? 'Microsoft'
          : state.accountState.current.type === 'yggdrasil'
            ? 'LittleSkin 外置登录'
            : '离线账户';
      } else {
        accountName.textContent = '未添加账户';
        accountType.textContent = '游戏账户';
      }
      applySkinAvatar(playerAvatar, state.accountState.current);
    }

    async function refreshCurrentOnlineSkin() {
      if (!['microsoft', 'yggdrasil'].includes(state.accountState.current?.type)
        || !accountsApi?.refreshSkin) return;
      try {
        state.accountState = await accountsApi.refreshSkin(state.accountState.current.id);
        updateAccountCard();
        renderAccountList();
      } catch (error) {
        showProblem(error);
      }
    }

    async function selectAccount(accountId) {
      try {
        if (accountsApi) {
          state.accountState = await accountsApi.select(accountId);
        } else {
          state.accountState.currentId = accountId;
          state.accountState.current = state.accountState.accounts.find((account) => account.id === accountId) ?? null;
        }
        updateAccountCard();
        renderAccountList();
        void refreshCurrentOnlineSkin();
        showToast(`已切换账户：${state.accountState.current?.name ?? '未选择'}`);
      } catch (error) {
        showProblem(error);
      }
    }

    async function removeAccount(accountId) {
      try {
        if (accountsApi) {
          state.accountState = await accountsApi.remove(accountId);
        } else {
          state.accountState.accounts = state.accountState.accounts.filter((account) => account.id !== accountId);
          state.accountState.currentId = state.accountState.accounts[0]?.id ?? null;
          state.accountState.current = state.accountState.accounts[0] ?? null;
        }
        updateAccountCard();
        renderAccountList();
        void refreshCurrentOnlineSkin();
      } catch (error) {
        showProblem(error);
      }
    }

    async function signOutAccount(accountId) {
      try {
        if (!accountsApi?.signOut) {
          showToast('当前版本不支持安全退出登录', true);
          return;
        }
        state.accountState = await accountsApi.signOut(accountId);
        updateAccountCard();
        renderAccountList();
        showToast('已退出登录，登录凭据与缓存已清除');
      } catch (error) {
        showProblem(error, '退出登录失败');
      }
    }

    async function setAccountSkinModel(accountId, skinModel) {
      try {
        if (accountsApi?.setSkinModel) {
          state.accountState = await accountsApi.setSkinModel(accountId, skinModel);
        } else {
          state.accountState.accounts = state.accountState.accounts.map((account) => (
            account.id === accountId ? { ...account, skinModel } : account
          ));
          state.accountState.current = state.accountState.accounts
            .find((account) => account.id === state.accountState.currentId) ?? null;
        }
        updateAccountCard();
        renderAccountList();
        showToast(`默认皮肤已切换为${skinModelNames[skinModel]}`);
      } catch (error) {
        showProblem(error);
      }
    }

    async function renderAccountList() {
      if (!accountDialog.open) return;
      try {
        accountUiModule ??= importAccountUi().catch((error) => {
          accountUiModule = undefined;
          throw error;
        });
        const { renderAccountList } = await accountUiModule;
        renderAccountList({ state: {
          get accountState() { return state.accountState; },
          set accountState(value) { state.accountState = value; }
        }, accountList, accountEmpty, skinUrlForAccount, applySkinAvatar, accountsApi,
          updateAccountCard, showToast, readableError, selectAccount, skinModelNames,
          setAccountSkinModel, removeAccount, signOutAccount });
      } catch (error) {
        showToast('账户界面加载失败：' + readableError(error), true);
      }
    }

    async function addOfflineAccount() {
      const playerName = offlineNameInput.value.trim();
      const skinModel = offlineSkinModelInputs.find((input) => input.checked)?.value ?? 'steve';
      if (!/^[A-Za-z0-9_]{3,16}$/.test(playerName)) {
        setAccountHint('用户名需为 3–16 位英文字母、数字或下划线。', true);
        return;
      }

      addOfflineButton.disabled = true;
      setAccountHint('正在保存离线账户…');
      try {
        if (accountsApi) {
          state.accountState = await accountsApi.addOffline(playerName, skinModel);
        } else {
          const account = {
            id: `offline:preview-${playerName.toLowerCase()}`,
            type: 'offline',
            name: playerName,
            uuid: '00000000-0000-3000-8000-000000000000',
            skinModel
          };
          state.accountState.accounts = [
            ...state.accountState.accounts.filter((item) => item.name.toLowerCase() !== playerName.toLowerCase()),
            account
          ];
          state.accountState.currentId = account.id;
          state.accountState.current = account;
        }
        offlineNameInput.value = '';
        setAccountHint('离线账户已添加并设为当前账户。');
        updateAccountCard();
        renderAccountList();
        showToast(`当前账户：${state.accountState.current.name}`);
      } catch (error) {
        setAccountHint(readableError(error), true);
      } finally {
        addOfflineButton.disabled = false;
      }
    }

    async function copyMicrosoftDeviceCode(code = microsoftDeviceCode.textContent, notify = true) {
      const normalizedCode = String(code ?? '').trim();
      if (!/^[A-Z0-9-]{6,24}$/i.test(normalizedCode)) return false;
      try {
        await accountsApi?.copyMicrosoftCode?.(normalizedCode);
        microsoftCopyCodeButton.textContent = '已复制';
        window.setTimeout(() => {
          microsoftCopyCodeButton.textContent = '复制';
        }, 1600);
        if (notify) showToast('登录代码已复制');
        return true;
      } catch (error) {
        if (notify) showToast(readableError(error));
        return false;
      }
    }

    function openAccountManagement() {
      if (!accountDialog.open) accountDialog.showModal();
      void renderAccountList();
      void loadAccountState();
      void refreshMicrosoftConfiguration();
      microsoftLoginButton.focus();
    }

    return { updateAccountCard, renderAccountList, refreshCurrentOnlineSkin, addOfflineAccount,
      openAccountManagement, copyMicrosoftDeviceCode, setAccountHint,
      skinUrlForAccount, applySkinAvatar, normalizedOnlineSkinUrl };
  }

  const exported = { createAccountPanel };
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else Object.assign(root.launcherUiModules ??= {}, exported);
})(globalThis);
