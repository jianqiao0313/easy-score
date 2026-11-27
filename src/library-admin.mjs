const DEFAULT_SESSION = Object.freeze({ authenticated: false, configured: true });

function adminError(message, status = 0) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalizeScoreName(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ');
}

async function requestAdminJson(url, options = {}, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(url, {
    credentials: 'same-origin',
    ...options,
    headers: options.body === undefined
      ? options.headers
      : { 'content-type': 'application/json', ...options.headers },
  });
  const body = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) {
    throw adminError(body.error || body.message || `请求失败（${response.status}）`, response.status);
  }
  return body;
}

function requireElement(root, selector) {
  const element = root.querySelector(selector);
  if (!element) throw new Error(`管理界面缺少必要元素：${selector}`);
  return element;
}

function openDialog(dialog) {
  if (dialog.open) return;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function closeDialog(dialog) {
  if (!dialog.open && !dialog.hasAttribute('open')) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

export function initLibraryAdmin({
  documentRoot = globalThis.document,
  fetchImpl = globalThis.fetch,
  onRenamed = () => {},
  onDeleted = () => {},
  onSessionChange = () => {},
} = {}) {
  const request = (url, options) => requestAdminJson(url, options, fetchImpl);
  const client = {
    session: () => request('/api/admin/session'),
    login: (password) => request('/api/admin/session', { method: 'POST', body: JSON.stringify({ password }) }),
    logout: () => request('/api/admin/session', { method: 'DELETE' }),
    rename: (id, name) => request(`/api/scores/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
    remove: (id) => request(`/api/scores/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  };
  const adminButton = requireElement(documentRoot, '#adminButton');
  const dialog = requireElement(documentRoot, '#adminDialog');
  const loginView = requireElement(documentRoot, '#adminLoginView');
  const loginForm = requireElement(documentRoot, '#adminLoginForm');
  const passwordInput = requireElement(documentRoot, '#adminPassword');
  const loginError = requireElement(documentRoot, '#adminLoginError');
  const sessionView = requireElement(documentRoot, '#adminSessionView');
  const logoutButton = requireElement(documentRoot, '#adminLogoutButton');
  const historyList = requireElement(documentRoot, '#historyList');
  const scoreDialog = requireElement(documentRoot, '#scoreAdminDialog');
  const scoreForm = requireElement(documentRoot, '#scoreAdminForm');
  const scoreTitle = requireElement(documentRoot, '#scoreAdminTitle');
  const scoreDescription = requireElement(documentRoot, '#scoreAdminDescription');
  const scoreNameField = requireElement(documentRoot, '#scoreAdminNameField');
  const scoreNameInput = requireElement(documentRoot, '#scoreAdminName');
  const scoreError = requireElement(documentRoot, '#scoreAdminError');
  const scoreSubmit = requireElement(documentRoot, '#scoreAdminSubmit');
  const loginButton = loginForm.querySelector('[type="submit"]');
  let state = { ...DEFAULT_SESSION };
  let scoreAction = null;
  let sessionRevision = 0;

  const listen = (element, event, handler) => {
    element.addEventListener(event, handler);
  };

  function renderSession(next = state) {
    state = {
      authenticated: Boolean(next.authenticated),
      configured: next.configured !== false,
    };
    loginView.hidden = state.authenticated;
    sessionView.hidden = !state.authenticated;
    historyList.classList.toggle('is-admin', state.authenticated);
    adminButton.classList.toggle('is-authenticated', state.authenticated);
    adminButton.setAttribute('aria-pressed', String(state.authenticated));
    adminButton.title = state.authenticated ? '管理员已登录' : '管理员登录';
    passwordInput.disabled = !state.configured;
    if (loginButton) loginButton.disabled = !state.configured;
    loginError.textContent = state.configured ? '' : '服务器尚未配置超级管理员密码。';
    loginError.hidden = state.configured;
    onSessionChange({ ...state });
  }

  function showLoginError(message) {
    loginError.textContent = message;
    loginError.hidden = false;
    loginView.hidden = false;
    sessionView.hidden = true;
  }

  function requireLogin(error) {
    if (error?.status !== 401 && error?.status !== 403) return false;
    sessionRevision += 1;
    renderSession({ authenticated: false, configured: state.configured });
    showLoginError('管理登录已失效，请重新输入密码。');
    openDialog(dialog);
    passwordInput.focus();
    return true;
  }

  function closeScoreDialog(expectedAction = scoreAction) {
    if (expectedAction !== scoreAction) return;
    const trigger = expectedAction?.trigger;
    scoreAction = null;
    closeDialog(scoreDialog);
    trigger?.focus();
  }

  function showScoreAction(type, job, trigger) {
    const name = job.displayName || job.fileName || '未命名乐谱';
    scoreAction = { type, job, trigger };
    scoreError.textContent = '';
    scoreError.hidden = true;
    scoreSubmit.disabled = false;
    scoreNameField.hidden = type !== 'rename';
    scoreTitle.textContent = type === 'rename' ? '修改乐谱名称' : '删除乐谱';
    scoreDescription.textContent = type === 'rename'
      ? '名称只影响乐谱库中的显示，原始文件会继续保留。'
      : `确定删除《${name}》吗？删除后无法恢复。`;
    scoreSubmit.textContent = type === 'rename' ? '保存名称' : '确认删除';
    scoreSubmit.classList.toggle('is-danger', type === 'delete');
    scoreNameInput.value = name;
    openDialog(scoreDialog);
    if (type === 'rename') {
      scoreNameInput.focus();
      scoreNameInput.select();
    } else scoreSubmit.focus();
  }

  async function handleScoreAction(event) {
    event.preventDefault();
    if (!scoreAction) return;
    const { type, job } = scoreAction;
    const name = normalizeScoreName(scoreNameInput.value);
    if (type === 'rename' && !name) {
      scoreError.textContent = '乐谱名称不能为空。';
      scoreError.hidden = false;
      scoreNameInput.focus();
      return;
    }
    if (type === 'rename' && name === (job.displayName || job.fileName || '')) {
      closeScoreDialog();
      return;
    }
    scoreSubmit.disabled = true;
    scoreError.textContent = '';
    scoreError.hidden = true;
    const action = scoreAction;
    try {
      if (type === 'rename') {
        const updated = await client.rename(job.id, name);
        closeScoreDialog(action);
        await onRenamed(updated, job);
      } else {
        await client.remove(job.id);
        closeScoreDialog(action);
        await onDeleted(job);
      }
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        closeScoreDialog();
        requireLogin(error);
      } else if (scoreAction === action) {
        scoreError.textContent = `${type === 'rename' ? '修改名称' : '删除'}失败：${error.message}`;
        scoreError.hidden = false;
      }
    } finally {
      if (scoreAction === action) scoreSubmit.disabled = false;
    }
  }

  async function refreshSession({ reportError = false } = {}) {
    const revision = sessionRevision;
    try {
      const session = await client.session();
      if (revision === sessionRevision) renderSession(session);
      return session;
    } catch (error) {
      if (revision === sessionRevision) {
        renderSession(DEFAULT_SESSION);
        if (reportError) showLoginError(error.message || '无法读取管理员状态。');
      }
      throw error;
    }
  }

  async function handleLogin(event) {
    event.preventDefault();
    const password = passwordInput.value;
    if (!password) {
      showLoginError('请输入超级管理员密码。');
      passwordInput.focus();
      return;
    }
    passwordInput.disabled = true;
    if (loginButton) loginButton.disabled = true;
    loginError.textContent = '';
    loginError.hidden = true;
    const revision = ++sessionRevision;
    try {
      const session = await client.login(password);
      if (revision !== sessionRevision) return;
      passwordInput.value = '';
      renderSession(session);
      logoutButton.focus();
    } catch (error) {
      if (revision !== sessionRevision) return;
      showLoginError(error.status === 401 ? '密码不正确，请重新输入。' : error.message);
      passwordInput.select();
    } finally {
      if (revision === sessionRevision) {
        passwordInput.disabled = !state.configured;
        if (loginButton) loginButton.disabled = !state.configured;
      }
    }
  }

  async function handleLogout() {
    logoutButton.disabled = true;
    const revision = ++sessionRevision;
    try {
      const session = await client.logout();
      if (revision !== sessionRevision) return;
      renderSession(session);
      passwordInput.focus();
    } catch (error) {
      if (revision !== sessionRevision) return;
      showLoginError(error.message || '退出管理员模式失败。');
    } finally {
      if (revision === sessionRevision) logoutButton.disabled = false;
    }
  }

  function enhanceHistoryItem(root, job) {
    const renameButton = root.querySelector('[data-score-action="rename"]');
    const deleteButton = root.querySelector('[data-score-action="delete"]');
    if (!renameButton || !deleteButton) return () => {};

    const title = job.displayName || job.fileName || '未命名乐谱';
    renameButton.setAttribute('aria-label', `重命名《${title}》`);
    deleteButton.setAttribute('aria-label', `删除《${title}》`);

    const rename = (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (state.authenticated) showScoreAction('rename', job, renameButton);
    };

    const remove = (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (state.authenticated) showScoreAction('delete', job, deleteButton);
    };

    renameButton.addEventListener('click', rename);
    deleteButton.addEventListener('click', remove);
    return () => {
      renameButton.removeEventListener('click', rename);
      deleteButton.removeEventListener('click', remove);
    };
  }

  listen(adminButton, 'click', () => {
    openDialog(dialog);
    if (!state.authenticated) passwordInput.focus();
    void refreshSession({ reportError: true }).catch(() => {});
  });
  listen(loginForm, 'submit', handleLogin);
  listen(logoutButton, 'click', handleLogout);
  listen(scoreForm, 'submit', handleScoreAction);
  listen(scoreDialog, 'cancel', (event) => {
    event.preventDefault();
    closeScoreDialog();
  });
  for (const closeButton of dialog.querySelectorAll('[data-admin-close]')) {
    listen(closeButton, 'click', () => closeDialog(dialog));
  }
  for (const closeButton of scoreDialog.querySelectorAll('[data-score-admin-close]')) {
    listen(closeButton, 'click', closeScoreDialog);
  }

  renderSession(DEFAULT_SESSION);
  const ready = refreshSession().catch(() => DEFAULT_SESSION);

  return {
    ready,
    refreshSession,
    enhanceHistoryItem,
    get authenticated() { return state.authenticated; },
  };
}
