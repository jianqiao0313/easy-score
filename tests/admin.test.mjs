import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAdminApi } from '../server/admin.mjs';
import { createApp } from '../server/app.mjs';

async function fixture(t, {
  password = 'correct horse battery staple', now, maxLoginFailures, loginFailureWindowMs,
} = {}) {
  const jobs = new Map([
    ['score-1', { id: 'score-1', fileName: 'original.musicxml', status: 'done' }],
  ]);
  const calls = [];
  const store = {
    async renameScore(id, displayName) {
      calls.push(['rename', id, displayName]);
      const job = jobs.get(id);
      if (!job) return null;
      job.displayName = displayName;
      return job;
    },
    async deleteScore(id) {
      calls.push(['delete', id]);
      return jobs.delete(id);
    },
  };
  const api = createAdminApi({
    password,
    store,
    exposeJob: (job) => ({ ...job, exposed: true }),
    ...(now ? { now } : {}),
    ...(maxLoginFailures ? { maxLoginFailures } : {}),
    ...(loginFailureWindowMs ? { loginFailureWindowMs } : {}),
  });
  const server = createServer(async (request, response) => {
    const handled = await api.handle(request, response, new URL(request.url, 'http://127.0.0.1'));
    if (!handled) response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
  });
  return { base: `http://127.0.0.1:${server.address().port}`, calls, jobs };
}

async function login(base, password = 'correct horse battery staple') {
  const response = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ password }),
  });
  return { response, cookie: response.headers.get('set-cookie')?.split(';', 1)[0] || '' };
}

test('administrator session reports whether the server password is configured', async (t) => {
  const { base } = await fixture(t, { password: '' });
  const status = await fetch(`${base}/api/admin/session`);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { authenticated: false, configured: false });

  const attempt = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ password: '' }),
  });
  assert.equal(attempt.status, 503);
  assert.equal(attempt.headers.get('set-cookie'), null);
});

test('login creates an opaque HttpOnly same-site session and rejects bad credentials and origins', async (t) => {
  const { base } = await fixture(t);
  const crossOrigin = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://attacker.example' },
    body: JSON.stringify({ password: 'correct horse battery staple' }),
  });
  assert.equal(crossOrigin.status, 403);
  const browserCrossSite = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ password: 'correct horse battery staple' }),
  });
  assert.equal(browserCrossSite.status, 403);

  for (const body of [{ password: 'wrong' }, {}]) {
    const rejected = await fetch(`${base}/api/admin/session`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body),
    });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.headers.get('set-cookie'), null);
  }

  const { response, cookie } = await login(base);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: true, configured: true });
  const setCookie = response.headers.get('set-cookie');
  assert.match(setCookie, /^easy_score_admin=[A-Za-z0-9_-]+;/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.doesNotMatch(setCookie, /correct horse/i);

  const secureLogin = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, 'x-forwarded-proto': 'https' },
    body: JSON.stringify({ password: 'correct horse battery staple' }),
  });
  assert.match(secureLogin.headers.get('set-cookie'), /; Secure$/);

  const status = await fetch(`${base}/api/admin/session`, { headers: { cookie } });
  assert.deepEqual(await status.json(), { authenticated: true, configured: true });
});

test('rename and delete require authentication, same-origin requests, and valid score names', async (t) => {
  const { base, calls, jobs } = await fixture(t);
  const unauthorized = await fetch(`${base}/api/scores/score-1`, {
    method: 'DELETE', headers: { origin: base },
  });
  assert.equal(unauthorized.status, 401);

  const { cookie } = await login(base);
  const crossOrigin = await fetch(`${base}/api/scores/score-1`, {
    method: 'DELETE', headers: { cookie, origin: 'https://attacker.example' },
  });
  assert.equal(crossOrigin.status, 403);

  for (const name of ['', 'a'.repeat(121), 'bad\nname', 12]) {
    const response = await fetch(`${base}/api/scores/score-1`, {
      method: 'PATCH',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    assert.equal(response.status, 400);
  }

  const renamed = await fetch(`${base}/api/scores/score-1`, {
    method: 'PATCH',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: '  月光奏鸣曲  ' }),
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), {
    id: 'score-1', fileName: 'original.musicxml', displayName: '月光奏鸣曲', status: 'done', exposed: true,
  });
  assert.equal(jobs.get('score-1').fileName, 'original.musicxml');

  const immutableDemo = await fetch(`${base}/api/scores/demo`, {
    method: 'DELETE', headers: { cookie, origin: base },
  });
  assert.equal(immutableDemo.status, 403);

  const deleted = await fetch(`${base}/api/scores/score-1`, {
    method: 'DELETE', headers: { cookie, origin: base },
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deleted: true, id: 'score-1' });
  assert.deepEqual(calls, [
    ['rename', 'score-1', '月光奏鸣曲'],
    ['delete', 'score-1'],
  ]);

  const missing = await fetch(`${base}/api/scores/score-1`, {
    method: 'DELETE', headers: { cookie, origin: base },
  });
  assert.equal(missing.status, 404);
});

test('logout invalidates the server-side administrator session', async (t) => {
  const { base } = await fixture(t);
  const { cookie } = await login(base);
  const logout = await fetch(`${base}/api/admin/session`, {
    method: 'DELETE', headers: { cookie, origin: base },
  });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);

  const status = await fetch(`${base}/api/admin/session`, { headers: { cookie } });
  assert.deepEqual(await status.json(), { authenticated: false, configured: true });
});

test('administrator sessions expire and re-login replaces the current token', async (t) => {
  let currentTime = 1_000;
  const { base } = await fixture(t, { now: () => currentTime });
  const first = await login(base);
  const secondResponse = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', origin: base, cookie: first.cookie,
    },
    body: JSON.stringify({ password: 'correct horse battery staple' }),
  });
  const secondCookie = secondResponse.headers.get('set-cookie').split(';', 1)[0];
  assert.notEqual(secondCookie, first.cookie);
  assert.deepEqual(
    await fetch(`${base}/api/admin/session`, { headers: { cookie: first.cookie } }).then((response) => response.json()),
    { authenticated: false, configured: true },
  );
  assert.deepEqual(
    await fetch(`${base}/api/admin/session`, { headers: { cookie: secondCookie } }).then((response) => response.json()),
    { authenticated: true, configured: true },
  );

  currentTime += 12 * 60 * 60 * 1000 + 1;
  assert.deepEqual(
    await fetch(`${base}/api/admin/session`, { headers: { cookie: secondCookie } }).then((response) => response.json()),
    { authenticated: false, configured: true },
  );
});

test('administrator session storage evicts the oldest token at its fixed bound', async (t) => {
  const { base } = await fixture(t);
  const cookies = [];
  for (let index = 0; index < 33; index += 1) cookies.push((await login(base)).cookie);
  assert.deepEqual(
    await fetch(`${base}/api/admin/session`, { headers: { cookie: cookies[0] } }).then((response) => response.json()),
    { authenticated: false, configured: true },
  );
  assert.deepEqual(
    await fetch(`${base}/api/admin/session`, { headers: { cookie: cookies.at(-1) } }).then((response) => response.json()),
    { authenticated: true, configured: true },
  );
});

test('repeated password failures are throttled by socket address until the bounded window expires', async (t) => {
  let currentTime = 1_000;
  const { base } = await fixture(t, {
    now: () => currentTime,
    maxLoginFailures: 2,
    loginFailureWindowMs: 50,
  });
  assert.equal((await login(base, 'wrong one')).response.status, 401);
  assert.equal((await login(base, 'wrong two')).response.status, 401);
  const throttled = (await login(base)).response;
  assert.equal(throttled.status, 429);
  assert.equal(throttled.headers.get('retry-after'), '1');

  currentTime += 51;
  const recovered = await login(base);
  assert.equal(recovered.response.status, 200);
  assert.equal((await login(base, 'wrong after success')).response.status, 401);
});

test('createApp exposes administrator sessions without leaking the configured password', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'easy-score-admin-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const jobsRoot = path.join(temporary, 'jobs');
  const demoRoot = path.join(temporary, 'demo');
  const engine = {
    async health() { return { available: true }; },
    async convert() { throw new Error('not used'); },
  };
  const app = await createApp({
    jobsRoot,
    demoRoot,
    adminPassword: 'integration secret',
    engine,
  });
  const server = createServer((request, response) => void app.handler(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const status = await fetch(`${base}/api/admin/session`);
  assert.deepEqual(await status.json(), { authenticated: false, configured: true });
  assert.doesNotMatch(JSON.stringify(await fetch(`${base}/api/health`).then((response) => response.json())), /integration secret/);

  const scoreXml = '<?xml version="1.0"?><score-partwise><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1"><measure number="1"><note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration></note></measure></part></score-partwise>';
  const uploaded = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/xml', 'x-file-name': 'original.musicxml' },
    body: scoreXml,
  }).then((response) => response.json());
  const visitorRename = await fetch(`${base}/api/scores/${uploaded.id}`, {
    method: 'PATCH',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: '访客不能修改' }),
  });
  assert.equal(visitorRename.status, 401);
  const signedIn = await fetch(`${base}/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ password: 'integration secret' }),
  });
  const cookie = signedIn.headers.get('set-cookie').split(';', 1)[0];
  const renamed = await fetch(`${base}/api/scores/${uploaded.id}`, {
    method: 'PATCH',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: '练习曲' }),
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).displayName, '练习曲');
  const restarted = await createApp({ jobsRoot, demoRoot, adminPassword: 'integration secret', engine });
  const restartedServer = createServer((request, response) => void restarted.handler(request, response));
  restartedServer.listen(0, '127.0.0.1');
  await once(restartedServer, 'listening');
  t.after(async () => {
    restartedServer.close();
    await once(restartedServer, 'close');
  });
  const restartedBase = `http://127.0.0.1:${restartedServer.address().port}`;
  const scores = await fetch(`${restartedBase}/api/scores`).then((response) => response.json());
  assert.equal(scores.scores[0].displayName, '练习曲');
  assert.equal(scores.scores[0].fileName, 'original.musicxml');
  assert.deepEqual(
    await fetch(`${restartedBase}/api/admin/session`, { headers: { cookie } }).then((response) => response.json()),
    { authenticated: false, configured: true },
  );

  const restartedLogin = await fetch(`${restartedBase}/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: restartedBase },
    body: JSON.stringify({ password: 'integration secret' }),
  });
  const restartedCookie = restartedLogin.headers.get('set-cookie').split(';', 1)[0];
  const deleted = await fetch(`${restartedBase}/api/scores/${uploaded.id}`, {
    method: 'DELETE', headers: { cookie: restartedCookie, origin: restartedBase },
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await fetch(`${restartedBase}/api/scores`).then((response) => response.json()), { scores: [] });
  assert.equal((await fetch(`${restartedBase}/api/jobs/${uploaded.id}`)).status, 404);
});
