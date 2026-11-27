import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp, JobStore } from '../server/app.mjs';

const SCORE = '<?xml version="1.0"?><score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1"><measure number="1"><note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration></note></measure></part></score-partwise>';
const OTHER_SCORE = SCORE.replace('<step>C</step>', '<step>D</step>');

function engine(convert) {
  return {
    async health() { return { available: true }; },
    async convert(options) { return convert?.(options) || { xml: SCORE }; },
  };
}

async function fixture(t, { prepare, convert, remove, move } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'easy-score-dedup-'));
  const jobsRoot = path.join(temporary, 'jobs');
  const demoRoot = path.join(temporary, 'demo');
  await mkdir(jobsRoot, { recursive: true });
  await prepare?.(jobsRoot);
  const app = await createApp({ jobsRoot, demoRoot, engine: engine(convert), remove, move });
  const server = createServer((request, response) => void app.handler(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    await rm(temporary, { recursive: true, force: true });
  });
  return { ...app, base: `http://127.0.0.1:${server.address().port}`, jobsRoot, demoRoot };
}

function upload(base, body, name = 'score.musicxml') {
  return fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: {
      'content-type': 'application/vnd.recordare.musicxml+xml',
      'x-file-name': encodeURIComponent(name),
    },
    body,
  }).then(async (response) => {
    assert.equal(response.status, 202);
    return response.json();
  });
}

async function storedScore(root, id, createdAt, displayName, { xml = SCORE, status = 'done' } = {}) {
  const directory = path.join(root, id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'source.musicxml'), SCORE);
  if (xml !== null) await writeFile(path.join(directory, 'score.musicxml'), xml);
  await writeFile(path.join(directory, 'job.json'), JSON.stringify({
    id,
    status,
    progress: 100,
    message: '导入完成',
    fileName: `${id}.musicxml`,
    displayName,
    sourceType: 'musicxml',
    sourceMime: 'application/vnd.recordare.musicxml+xml',
    sourceFile: 'source.musicxml',
    warnings: [],
    createdAt,
    updatedAt: createdAt,
  }));
}

test('concurrent identical uploads reuse one stable job while different contents remain distinct', async (t) => {
  const { base, jobsRoot } = await fixture(t);
  const [first, second] = await Promise.all([
    upload(base, SCORE, 'first.musicxml'),
    upload(base, SCORE, 'second.musicxml'),
  ]);
  assert.equal(second.id, first.id);
  assert.equal(second.fileName, first.fileName);
  assert.ok(['first.musicxml', 'second.musicxml'].includes(first.fileName));

  const different = await upload(base, OTHER_SCORE, 'other.musicxml');
  assert.notEqual(different.id, first.id);
  const directories = (await readdir(jobsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== '.uploads');
  assert.equal(directories.length, 2);
  assert.equal((await fetch(`${base}/api/scores`).then((response) => response.json())).scores.length, 2);
});

test('legacy duplicates use the newest completed import while every old URL still opens', async (t) => {
  const oldest = '11111111-1111-4111-8111-111111111111';
  const newest = '22222222-2222-4222-8222-222222222222';
  const { base } = await fixture(t, {
    async prepare(root) {
      await storedScore(root, oldest, '2026-01-01T00:00:00.000Z');
      await storedScore(root, newest, '2026-02-01T00:00:00.000Z');
    },
  });

  const listing = await fetch(`${base}/api/scores`).then((response) => response.json());
  assert.deepEqual(listing.scores.map(({ id }) => id), [newest]);
  assert.equal((await upload(base, SCORE, 'again.musicxml')).id, newest);
  for (const id of [oldest, newest]) {
    const response = await fetch(`${base}/api/jobs/${id}`);
    assert.equal(response.status, 200);
    const job = await response.json();
    assert.equal(job.id, id);
    assert.equal(job.sourceUrl, `/api/jobs/${id}/source`);
    if (id === oldest) assert.equal(job.canonicalId, newest);
    const source = await fetch(`${base}${job.sourceUrl}`);
    assert.equal(source.status, 200);
    await source.arrayBuffer();
  }
});

test('rename and delete operate on the whole legacy duplicate group', async (t) => {
  const oldest = '11111111-1111-4111-8111-111111111111';
  const newest = '22222222-2222-4222-8222-222222222222';
  const { base, store, jobsRoot } = await fixture(t, {
    async prepare(root) {
      await storedScore(root, oldest, '2026-01-01T00:00:00.000Z');
      await storedScore(root, newest, '2026-02-01T00:00:00.000Z');
    },
  });

  const renamed = await store.renameScore(oldest, '练习曲');
  assert.equal(renamed.id, newest);
  assert.equal(renamed.displayName, '练习曲');
  assert.equal(JSON.parse(await readFile(path.join(jobsRoot, newest, 'job.json'))).displayName, '练习曲');
  assert.equal(JSON.parse(await readFile(path.join(jobsRoot, oldest, 'job.json'))).displayName, undefined);
  const alias = await fetch(`${base}/api/jobs/${oldest}`).then((response) => response.json());
  assert.equal(alias.canonicalId, newest);
  assert.equal(alias.displayName, '练习曲');

  const restarted = await createApp({
    jobsRoot, demoRoot: path.join(path.dirname(jobsRoot), 'restarted-demo'), engine: engine(),
  });
  const restartedCanonical = await restarted.store.canonicalScore(oldest);
  assert.equal(restartedCanonical.id, newest);
  assert.equal(restartedCanonical.displayName, '练习曲');

  assert.equal(await store.deleteScore(oldest), true);
  assert.deepEqual((await fetch(`${base}/api/scores`).then((response) => response.json())).scores, []);
  assert.equal((await fetch(`${base}/api/jobs/${oldest}`)).status, 404);
  assert.equal((await fetch(`${base}/api/jobs/${newest}`)).status, 404);
  const replacement = await upload(base, SCORE, 'replacement.musicxml');
  assert.notEqual(replacement.id, oldest);
  assert.notEqual(replacement.id, newest);
});

test('a failed recognition does not prevent retrying the same source', async (t) => {
  let conversions = 0;
  const pdf = Buffer.from('%PDF-1.7\nretry fixture\n%%EOF');
  const { base } = await fixture(t, {
    async convert() {
      conversions += 1;
      if (conversions === 1) throw new Error('fixture failure');
      return { xml: SCORE };
    },
  });
  const post = () => fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/pdf' }, body: pdf,
  }).then((response) => response.json());
  const first = await post();
  while ((await fetch(`${base}/api/jobs/${first.id}`).then((response) => response.json())).status !== 'error') {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const retry = await post();
  assert.notEqual(retry.id, first.id);
  while ((await fetch(`${base}/api/jobs/${retry.id}`).then((response) => response.json())).status !== 'done') {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(conversions, 2);
});

test('incomplete done jobs are never reused and pending jobs cannot be changed', async (t) => {
  const incomplete = '33333333-3333-4333-8333-333333333333';
  let release;
  const conversion = new Promise((resolve) => { release = resolve; });
  const { base, store } = await fixture(t, {
    async prepare(root) {
      await storedScore(root, incomplete, '2026-01-01T00:00:00.000Z', undefined, { xml: null });
    },
    async convert() {
      await conversion;
      return { xml: SCORE };
    },
  });

  const replacement = await upload(base, SCORE, 'complete.musicxml');
  assert.notEqual(replacement.id, incomplete);

  const pdf = Buffer.from('%PDF-1.7\npending fixture\n%%EOF');
  const pending = await fetch(`${base}/api/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/pdf' }, body: pdf,
  }).then((response) => response.json());
  assert.equal(await store.renameScore(pending.id, '不应生效'), null);
  assert.equal(await store.deleteScore(pending.id), false);
  release();
  while ((await fetch(`${base}/api/jobs/${pending.id}`).then((response) => response.json())).status !== 'done') {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
});

test('history reads do not persist hashes from stale metadata snapshots', async (t) => {
  const id = '44444444-4444-4444-8444-444444444444';
  const { base, jobsRoot } = await fixture(t);
  await storedScore(jobsRoot, id, '2026-01-01T00:00:00.000Z');
  const before = await readFile(path.join(jobsRoot, id, 'job.json'), 'utf8');

  const listing = await fetch(`${base}/api/scores`).then((response) => response.json());
  assert.deepEqual(listing.scores.map((score) => score.id), [id]);
  assert.equal(await readFile(path.join(jobsRoot, id, 'job.json'), 'utf8'), before);
});

test('create, rename, and delete use one serialized mutation queue', async () => {
  const events = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const store = Object.create(JobStore.prototype);
  store.operations = Promise.resolve();
  store.createUnique = async () => { events.push('create:start'); await gate; events.push('create:end'); return {}; };
  store.renameScoreUnique = async () => { events.push('rename'); return {}; };
  store.deleteScoreUnique = async () => { events.push('delete'); return true; };

  const creating = store.create({});
  const renaming = store.renameScore('score', 'name');
  const deleting = store.deleteScore('score');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['create:start']);
  release();
  await Promise.all([creating, renaming, deleting]);
  assert.deepEqual(events, ['create:start', 'create:end', 'rename', 'delete']);
});

test('duplicate selection prefers the newest completed job and keeps pending selection stable', async () => {
  const jobs = new Map([
    ['pending-old', { id: 'pending-old', status: 'queued', createdAt: '2026-01-01T00:00:00.000Z' }],
    ['pending-new', { id: 'pending-new', status: 'processing', createdAt: '2026-04-01T00:00:00.000Z' }],
    ['done-old', { id: 'done-old', status: 'done', createdAt: '2026-02-01T00:00:00.000Z' }],
    ['done-new', { id: 'done-new', status: 'done', createdAt: '2026-03-01T00:00:00.000Z' }],
  ]);
  const store = Object.create(JobStore.prototype);
  store.hashJobs = new Map([['hash', new Set(jobs.keys())]]);
  store.load = async (id) => jobs.get(id);
  store.isReusableJob = async () => true;
  store.unindexJob = () => {};

  assert.equal((await store.duplicateFor('hash')).id, 'done-new');
  jobs.delete('done-old');
  jobs.delete('done-new');
  assert.equal((await store.duplicateFor('hash')).id, 'pending-old');
});

test('a failed group staging operation rolls back already staged deletions', async (t) => {
  const oldest = '55555555-5555-4555-8555-555555555555';
  const newest = '66666666-6666-4666-8666-666666666666';
  const { store, jobsRoot } = await fixture(t, {
    async prepare(root) {
      await storedScore(root, oldest, '2026-01-01T00:00:00.000Z');
      await storedScore(root, newest, '2026-02-01T00:00:00.000Z');
    },
  });
  const directory = store.directory.bind(store);
  store.saves.set(oldest, {
    catch() {
      store.directory = (id) => id === oldest ? path.join(jobsRoot, 'missing-score') : directory(id);
      return Promise.resolve();
    },
  });

  await assert.rejects(store.deleteScore(oldest), /ENOENT/);
  store.directory = directory;
  assert.ok((await readdir(jobsRoot)).includes(oldest));
  assert.ok((await readdir(jobsRoot)).includes(newest));
});

test('physical cleanup failure is reported and a restart removes the retained tombstone', async (t) => {
  const id = '77777777-7777-4777-8777-777777777777';
  let failCleanup = true;
  const remove = async (target, options) => {
    if (failCleanup && path.basename(target).startsWith('.delete-committed-')) {
      failCleanup = false;
      throw Object.assign(new Error('fixture cleanup failure'), { code: 'EIO' });
    }
    return rm(target, options);
  };
  const { store, jobsRoot, demoRoot } = await fixture(t, {
    remove,
    async prepare(root) {
      await storedScore(root, id, '2026-01-01T00:00:00.000Z');
    },
  });

  await assert.rejects(store.deleteScore(id), /could not be removed completely/i);
  assert.equal((await readdir(jobsRoot)).filter((name) => name.startsWith('.delete-committed-')).length, 1);

  await createApp({ jobsRoot, demoRoot, engine: engine() });
  assert.equal((await readdir(jobsRoot)).filter((name) => name.startsWith('.delete-committed-')).length, 0);
});

test('restart restores an uncommitted staging directory after rollback itself fails', async (t) => {
  const oldest = '99999999-9999-4999-8999-999999999999';
  const newest = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const move = async (source, target) => {
    const sourceName = path.basename(source);
    const targetParent = path.basename(path.dirname(target));
    if (sourceName === oldest && targetParent.startsWith('.delete-staging-')) {
      throw Object.assign(new Error('fixture stage failure'), { code: 'EIO' });
    }
    if (sourceName === newest && path.basename(path.dirname(source)).startsWith('.delete-staging-')) {
      throw Object.assign(new Error('fixture rollback failure'), { code: 'EIO' });
    }
    return rename(source, target);
  };
  const { store, jobsRoot, demoRoot } = await fixture(t, {
    move,
    async prepare(root) {
      await storedScore(root, oldest, '2026-01-01T00:00:00.000Z');
      await storedScore(root, newest, '2026-02-01T00:00:00.000Z');
    },
  });

  await assert.rejects(store.deleteScore(newest), /could not be rolled back/i);
  const staging = (await readdir(jobsRoot)).find((name) => name.startsWith('.delete-staging-'));
  assert.ok(staging);
  assert.deepEqual(await readdir(path.join(jobsRoot, staging)), [newest]);
  assert.ok((await readdir(jobsRoot)).includes(oldest));
  assert.ok(!(await readdir(jobsRoot)).includes(newest));

  await createApp({ jobsRoot, demoRoot, engine: engine() });
  const recovered = await readdir(jobsRoot);
  assert.ok(recovered.includes(oldest));
  assert.ok(recovered.includes(newest));
  assert.ok(!recovered.some((name) => name.startsWith('.delete-staging-')));
});

test('rename persistence failure does not leak an unsaved display name into cache', async (t) => {
  const id = '88888888-8888-4888-8888-888888888888';
  const { store, jobsRoot } = await fixture(t, {
    async prepare(root) {
      await storedScore(root, id, '2026-01-01T00:00:00.000Z');
    },
  });
  store.persist = async () => { throw new Error('fixture disk full'); };

  await assert.rejects(store.renameScore(id, '未保存名称'), /fixture disk full/);
  assert.equal((await store.load(id)).displayName, undefined);
  assert.equal(JSON.parse(await readFile(path.join(jobsRoot, id, 'job.json'))).displayName, undefined);
});
