import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const SESSION_COOKIE = 'easy_score_admin';
const MAX_BODY_BYTES = 8 * 1024;
const MAX_NAME_LENGTH = 120;
const MAX_SESSIONS = 32;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const MAX_FAILURE_RECORDS = 1_000;
const LOGIN_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const SCORE_ROUTE = /^\/api\/scores\/([A-Za-z0-9_-]+)$/;

function json(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(body);
}

function failure(statusCode, message) {
  const cause = new Error(message);
  cause.statusCode = statusCode;
  return cause;
}

function passwordMatches(actual, expected) {
  if (typeof actual !== 'string') return false;
  const actualHash = createHash('sha256').update(String(actual)).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function cookieValue(request, name) {
  for (const part of String(request.headers.cookie || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1 || part.slice(0, separator).trim() !== name) continue;
    return part.slice(separator + 1).trim();
  }
  return '';
}

function sessionCookie(token = '', { expired = false, secure = false, maxAge = SESSION_TTL_MS / 1000 } = {}) {
  const attributes = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  attributes.push(`Max-Age=${expired ? 0 : maxAge}`);
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

function assertSameOrigin(request) {
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    throw failure(403, '不允许跨站执行管理员操作。');
  }
  const origin = request.headers.origin;
  if (!origin) return;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw failure(403, '不允许跨站执行管理员操作。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host !== request.headers.host) {
    throw failure(403, '不允许跨站执行管理员操作。');
  }
}

function usesSecureTransport(request) {
  if (request.socket.encrypted) return true;
  return String(request.headers['x-forwarded-proto'] || '').split(',', 1)[0].trim().toLowerCase() === 'https';
}

async function readJson(request) {
  const contentType = String(request.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw failure(415, '管理员请求必须使用 application/json。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw failure(413, '管理员请求内容过大。');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw failure(400, '管理员请求内容必须是有效的 JSON。');
  }
}

function validDisplayName(value) {
  if (typeof value !== 'string') throw failure(400, '乐谱名称必须是文本。');
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    throw failure(400, `乐谱名称须为 1 至 ${MAX_NAME_LENGTH} 个可打印字符。`);
  }
  return name;
}

export function createAdminApi({
  password = '',
  store,
  exposeJob = (job) => job,
  now = Date.now,
  maxLoginFailures = MAX_LOGIN_FAILURES,
  loginFailureWindowMs = LOGIN_FAILURE_WINDOW_MS,
} = {}) {
  const configuredPassword = typeof password === 'string' ? password : '';
  const sessions = new Map();
  const loginFailures = new Map();
  const configured = configuredPassword.length > 0;

  function pruneSessions(currentTime = now()) {
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= currentTime) sessions.delete(token);
    }
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }

  function pruneLoginFailures(currentTime = now()) {
    for (const [address, record] of loginFailures) {
      if (record.resetAt <= currentTime) loginFailures.delete(address);
    }
    while (loginFailures.size > MAX_FAILURE_RECORDS) loginFailures.delete(loginFailures.keys().next().value);
  }

  function remoteAddress(request) {
    return request.socket.remoteAddress || 'unknown';
  }

  function assertLoginAllowed(request) {
    const currentTime = now();
    pruneLoginFailures(currentTime);
    const record = loginFailures.get(remoteAddress(request));
    if (!record || record.count < maxLoginFailures) return;
    const retryAfter = Math.max(1, Math.ceil((record.resetAt - currentTime) / 1000));
    const cause = failure(429, '密码错误次数过多，请稍后再试。');
    cause.headers = { 'retry-after': String(retryAfter) };
    throw cause;
  }

  function recordLoginFailure(request) {
    const currentTime = now();
    const address = remoteAddress(request);
    const existing = loginFailures.get(address);
    loginFailures.set(address, existing && existing.resetAt > currentTime
      ? { count: existing.count + 1, resetAt: existing.resetAt }
      : { count: 1, resetAt: currentTime + loginFailureWindowMs });
    pruneLoginFailures(currentTime);
  }

  function authenticated(request) {
    pruneSessions();
    const token = cookieValue(request, SESSION_COOKIE);
    return Boolean(token) && sessions.has(token);
  }

  function requireAuthentication(request) {
    if (!configured) throw failure(503, '服务端尚未配置超级管理员密码。');
    if (!authenticated(request)) throw failure(401, '请先验证超级管理员密码。');
  }

  async function handle(request, response, url) {
    const sessionRoute = url.pathname === '/api/admin/session';
    const scoreMatch = url.pathname.match(SCORE_ROUTE);
    if (!sessionRoute && !scoreMatch) return false;

    try {
      if (sessionRoute && request.method === 'GET') {
        json(response, 200, { authenticated: authenticated(request), configured });
        return true;
      }

      assertSameOrigin(request);
      if (sessionRoute && request.method === 'POST') {
        if (!configured) throw failure(503, '服务端尚未配置超级管理员密码。');
        assertLoginAllowed(request);
        const body = await readJson(request);
        if (!passwordMatches(body.password, configuredPassword)) {
          recordLoginFailure(request);
          throw failure(401, '超级管理员密码错误。');
        }
        loginFailures.delete(remoteAddress(request));
        const oldToken = cookieValue(request, SESSION_COOKIE);
        if (oldToken) sessions.delete(oldToken);
        const token = randomBytes(32).toString('base64url');
        sessions.set(token, now() + SESSION_TTL_MS);
        pruneSessions();
        json(response, 200, { authenticated: true, configured: true }, {
          'set-cookie': sessionCookie(token, { secure: usesSecureTransport(request) }),
        });
        return true;
      }

      if (sessionRoute && request.method === 'DELETE') {
        const token = cookieValue(request, SESSION_COOKIE);
        if (token) sessions.delete(token);
        json(response, 200, { authenticated: false, configured }, {
          'set-cookie': sessionCookie('', { expired: true, secure: usesSecureTransport(request) }),
        });
        return true;
      }

      if (scoreMatch && request.method === 'PATCH') {
        requireAuthentication(request);
        if (scoreMatch[1] === 'demo') throw failure(403, '示例乐谱不能修改。');
        const body = await readJson(request);
        const job = await store.renameScore(scoreMatch[1], validDisplayName(body.name));
        if (!job) throw failure(404, '未找到这份乐谱。');
        json(response, 200, exposeJob(job));
        return true;
      }

      if (scoreMatch && request.method === 'DELETE') {
        requireAuthentication(request);
        if (scoreMatch[1] === 'demo') throw failure(403, '示例乐谱不能删除。');
        if (!await store.deleteScore(scoreMatch[1])) throw failure(404, '未找到这份乐谱。');
        json(response, 200, { deleted: true, id: scoreMatch[1] });
        return true;
      }

      json(response, 405, { error: '不支持这个请求方法。' }, { allow: sessionRoute ? 'GET, POST, DELETE' : 'PATCH, DELETE' });
      return true;
    } catch (cause) {
      if (!response.headersSent) {
        json(response, cause.statusCode || 500, { error: cause.message || '服务器内部错误。' }, cause.headers);
      }
      else response.destroy(cause);
      return true;
    }
  }

  return { handle };
}
