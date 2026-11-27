import assert from 'node:assert/strict';
import test from 'node:test';
import { initLibraryAdmin } from '../src/library-admin.mjs';

function jsonResponse(value, { status = 200 } = {}) {
  return new Response(status === 204 ? null : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

class FakeClassList {
  constructor() { this.values = new Set(); }
  toggle(name, enabled) {
    if (enabled) this.values.add(name);
    else this.values.delete(name);
  }
  contains(name) { return this.values.has(name); }
}

class FakeElement {
  constructor() {
    this.attributes = new Map();
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.queries = new Map();
    this.queryLists = new Map();
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.value = '';
    this.textContent = '';
  }
  querySelector(selector) { return this.queries.get(selector) || null; }
  querySelectorAll(selector) { return this.queryLists.get(selector) || []; }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'open') this.open = true;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'open') this.open = false;
  }
  hasAttribute(name) { return this.attributes.has(name); }
  addEventListener(event, listener) {
    const entries = this.listeners.get(event) || [];
    entries.push(listener);
    this.listeners.set(event, entries);
  }
  removeEventListener(event, listener) {
    this.listeners.set(event, (this.listeners.get(event) || []).filter((entry) => entry !== listener));
  }
  async emit(event) {
    const payload = { preventDefault() {}, stopPropagation() {} };
    await Promise.all((this.listeners.get(event) || []).map((listener) => listener(payload)));
  }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function adminDom() {
  const selectors = [
    '#adminButton', '#adminDialog', '#adminLoginView', '#adminLoginForm',
    '#adminPassword', '#adminLoginError', '#adminSessionView',
    '#adminLogoutButton', '#historyList', '#scoreAdminDialog',
    '#scoreAdminForm', '#scoreAdminTitle', '#scoreAdminDescription',
    '#scoreAdminNameField', '#scoreAdminName', '#scoreAdminError',
    '#scoreAdminSubmit',
  ];
  const elements = Object.fromEntries(selectors.map((selector) => [selector, new FakeElement()]));
  const submit = new FakeElement();
  elements['#adminLoginForm'].queries.set('[type="submit"]', submit);
  elements['#adminDialog'].queryLists.set('[data-admin-close]', []);
  elements['#scoreAdminDialog'].queryLists.set('[data-score-admin-close]', []);
  return {
    elements,
    root: { querySelector: (selector) => elements[selector] || null },
  };
}

test('authenticated admins can rename and delete through in-page dialogs', async () => {
  const { elements, root } = adminDom();
  const requests = [];
  const responses = [
    { authenticated: true, configured: true },
    { id: 'score-1', fileName: 'source.musicxml', displayName: '新名字' },
    {},
  ];
  const renamed = [];
  const deleted = [];
  const admin = initLibraryAdmin({
    documentRoot: root,
    fetchImpl: async (url, options = {}) => {
      requests.push([url, options.method || 'GET']);
      return jsonResponse(responses.shift());
    },
    onRenamed: (updated, previous) => renamed.push([updated, previous]),
    onDeleted: (job) => deleted.push(job),
  });
  await admin.ready;
  assert.equal(admin.authenticated, true);
  assert.equal(elements['#historyList'].classList.contains('is-admin'), true);
  assert.equal(elements['#adminLoginError'].hidden, true);

  const renameButton = new FakeElement();
  const deleteButton = new FakeElement();
  const item = new FakeElement();
  item.queries.set('[data-score-action="rename"]', renameButton);
  item.queries.set('[data-score-action="delete"]', deleteButton);
  admin.enhanceHistoryItem(item, { id: 'score-1', fileName: 'source.musicxml', displayName: '旧名字' });

  await renameButton.emit('click');
  assert.equal(elements['#scoreAdminDialog'].open, true);
  assert.equal(elements['#scoreAdminName'].value, '旧名字');
  elements['#scoreAdminName'].value = '  新名字  ';
  await elements['#scoreAdminForm'].emit('submit');
  assert.equal(renamed[0][0].displayName, '新名字');
  assert.equal(renamed[0][1].displayName, '旧名字');
  assert.equal(elements['#scoreAdminDialog'].open, false);
  assert.equal(renameButton.focused, true);

  await deleteButton.emit('click');
  assert.match(elements['#scoreAdminDescription'].textContent, /无法恢复/);
  await elements['#scoreAdminForm'].emit('submit');
  assert.equal(deleted[0].displayName, '旧名字');
  assert.deepEqual(requests, [
    ['/api/admin/session', 'GET'],
    ['/api/scores/score-1', 'PATCH'],
    ['/api/scores/score-1', 'DELETE'],
  ]);
});

test('login feedback stays in the dialog and successful login enables management', async () => {
  const { elements, root } = adminDom();
  const admin = initLibraryAdmin({
    documentRoot: root,
    fetchImpl: async (url, options = {}) => {
      if ((options.method || 'GET') === 'GET') return jsonResponse({ authenticated: false, configured: true });
      const { password } = JSON.parse(options.body);
      assert.equal(options.credentials, 'same-origin');
      return password === 'correct'
        ? jsonResponse({ authenticated: true, configured: true })
        : jsonResponse({ error: '超级管理员密码错误。' }, { status: 401 });
    },
  });
  await admin.ready;

  elements['#adminPassword'].value = 'wrong';
  await elements['#adminLoginForm'].emit('submit');
  assert.equal(admin.authenticated, false);
  assert.equal(elements['#adminLoginError'].hidden, false);
  assert.match(elements['#adminLoginError'].textContent, /密码不正确/);

  elements['#adminPassword'].value = 'correct';
  await elements['#adminLoginForm'].emit('submit');
  assert.equal(admin.authenticated, true);
  assert.equal(elements['#adminLoginError'].hidden, true);
  assert.equal(elements['#historyList'].classList.contains('is-admin'), true);
});

test('an expired mutation session hides admin actions and opens login', async () => {
  const { elements, root } = adminDom();
  const admin = initLibraryAdmin({
    documentRoot: root,
    fetchImpl: async (url, options = {}) => {
      if ((options.method || 'GET') === 'GET') return jsonResponse({ authenticated: true, configured: true });
      return jsonResponse({ error: 'unauthorized' }, { status: 401 });
    },
  });
  await admin.ready;
  const renameButton = new FakeElement();
  const deleteButton = new FakeElement();
  const item = new FakeElement();
  item.queries.set('[data-score-action="rename"]', renameButton);
  item.queries.set('[data-score-action="delete"]', deleteButton);
  admin.enhanceHistoryItem(item, { id: 'score-1', fileName: '原名' });

  await renameButton.emit('click');
  elements['#scoreAdminName'].value = '新名字';
  await elements['#scoreAdminForm'].emit('submit');
  assert.equal(admin.authenticated, false);
  assert.equal(elements['#historyList'].classList.contains('is-admin'), false);
  assert.equal(elements['#adminDialog'].open, true);
  assert.equal(elements['#scoreAdminDialog'].open, false);
  assert.equal(elements['#adminPassword'].focused, true);
  assert.match(elements['#adminLoginError'].textContent, /登录已失效/);
  assert.equal(elements['#adminLoginError'].hidden, false);
});

test('an earlier mutation cannot close a newly opened score dialog', async () => {
  const { elements, root } = adminDom();
  let finishRename;
  const renameResponse = new Promise((resolve) => { finishRename = resolve; });
  const renamed = [];
  const admin = initLibraryAdmin({
    documentRoot: root,
    fetchImpl: async (url, options = {}) => {
      if ((options.method || 'GET') === 'GET') return jsonResponse({ authenticated: true, configured: true });
      if (options.method === 'PATCH') return renameResponse;
      return jsonResponse({});
    },
    onRenamed: (job) => renamed.push(job),
  });
  await admin.ready;

  const renameButton = new FakeElement();
  const deleteButton = new FakeElement();
  const item = new FakeElement();
  item.queries.set('[data-score-action="rename"]', renameButton);
  item.queries.set('[data-score-action="delete"]', deleteButton);
  admin.enhanceHistoryItem(item, { id: 'score-1', fileName: '原名' });

  await renameButton.emit('click');
  elements['#scoreAdminName'].value = '新名字';
  const pendingRename = elements['#scoreAdminForm'].emit('submit');
  await elements['#scoreAdminDialog'].emit('cancel');
  await deleteButton.emit('click');
  assert.match(elements['#scoreAdminDescription'].textContent, /无法恢复/);

  finishRename(jsonResponse({ id: 'score-1', fileName: '原名', displayName: '新名字' }));
  await pendingRename;
  assert.equal(renamed.length, 1);
  assert.equal(elements['#scoreAdminDialog'].open, true);
  assert.match(elements['#scoreAdminDescription'].textContent, /无法恢复/);
});

test('a stale session refresh cannot overwrite a newer successful login', async () => {
  const { elements, root } = adminDom();
  let resolveStaleRefresh;
  const staleRefresh = new Promise((resolve) => { resolveStaleRefresh = resolve; });
  let getCount = 0;
  const admin = initLibraryAdmin({
    documentRoot: root,
    fetchImpl: async (url, options = {}) => {
      if ((options.method || 'GET') === 'GET') {
        getCount += 1;
        return getCount === 1
          ? jsonResponse({ authenticated: false, configured: true })
          : staleRefresh;
      }
      return jsonResponse({ authenticated: true, configured: true });
    },
  });
  await admin.ready;

  const pendingRefresh = admin.refreshSession();
  elements['#adminPassword'].value = 'correct';
  await elements['#adminLoginForm'].emit('submit');
  assert.equal(admin.authenticated, true);

  resolveStaleRefresh(jsonResponse({ authenticated: false, configured: true }));
  await pendingRefresh;
  assert.equal(admin.authenticated, true);
  assert.equal(elements['#historyList'].classList.contains('is-admin'), true);
});

test('stale login and logout completions cannot enable controls owned by newer requests', async () => {
  const { elements, root } = adminDom();
  const pending = [];
  const admin = initLibraryAdmin({
    documentRoot: root,
    fetchImpl: async (url, options = {}) => {
      if ((options.method || 'GET') === 'GET') return jsonResponse({ authenticated: false, configured: true });
      return new Promise((resolve) => pending.push({ method: options.method, resolve }));
    },
  });
  await admin.ready;

  elements['#adminPassword'].value = 'first';
  const firstLogin = elements['#adminLoginForm'].emit('submit');
  elements['#adminPassword'].value = 'second';
  const secondLogin = elements['#adminLoginForm'].emit('submit');
  pending[0].resolve(jsonResponse({ authenticated: true, configured: true }));
  await firstLogin;
  assert.equal(elements['#adminPassword'].disabled, true);
  pending[1].resolve(jsonResponse({ authenticated: true, configured: true }));
  await secondLogin;
  assert.equal(elements['#adminPassword'].disabled, false);

  const firstLogout = elements['#adminLogoutButton'].emit('click');
  const secondLogout = elements['#adminLogoutButton'].emit('click');
  pending[2].resolve(jsonResponse({ authenticated: false, configured: true }));
  await firstLogout;
  assert.equal(elements['#adminLogoutButton'].disabled, true);
  pending[3].resolve(jsonResponse({ authenticated: false, configured: true }));
  await secondLogout;
  assert.equal(elements['#adminLogoutButton'].disabled, false);
});
