import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createAudiverisEngine } from './engine.mjs';
import { resolveUploadFormat, validateUpload } from './imports.mjs';
import { createUploadReceiver } from './upload.mjs';
import { createAdminApi } from './admin.mjs';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const SAFE_JOB_ID = /^[A-Za-z0-9_-]+$/;
const SHA256 = /^[a-f0-9]{64}$/;
const DELETE_STAGING_PREFIX = '.delete-staging-';
const DELETE_COMMITTED_PREFIX = '.delete-committed-';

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

function error(response, status, message, headers) {
  json(response, status, { error: message }, headers);
}

async function atomicJson(file, value) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2));
    await rename(temporary, file);
  } catch (cause) {
    await unlink(temporary).catch(() => {});
    throw cause;
  }
}

function safeFileName(header) {
  if (!header) return '';
  let decoded;
  try {
    decoded = decodeURIComponent(header);
  } catch {
    const failure = new Error('X-File-Name must be valid percent-encoded text.');
    failure.statusCode = 400;
    throw failure;
  }
  const fileName = path.basename(decoded.replaceAll('\\', '/')).trim();
  return fileName;
}

function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function sourceType(job) {
  return job.sourceType || 'pdf';
}

function sourceMime(job) {
  return job.sourceMime || 'application/pdf';
}

function sourceFile(job) {
  return job.sourceFile || 'source.pdf';
}

async function hashSource(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function canonicalOrder(left, right) {
  const leftDone = left.status === 'done';
  const rightDone = right.status === 'done';
  if (leftDone !== rightDone) return leftDone ? -1 : 1;
  const fallback = leftDone ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
  const timestamp = (job) => validTimestamp(job.createdAt)
    ? Date.parse(job.createdAt)
    : validTimestamp(job.updatedAt) ? Date.parse(job.updatedAt) : fallback;
  const leftCreated = timestamp(left);
  const rightCreated = timestamp(right);
  if (leftDone) return rightCreated - leftCreated || right.id.localeCompare(left.id);
  return leftCreated - rightCreated || left.id.localeCompare(right.id);
}

function publicJob(job, { includeTimestamps = false, canonicalId, displayName } = {}) {
  const result = {
    id: job.id,
    status: job.status,
    progress: job.progress,
    message: job.message,
    fileName: job.fileName,
    sourceType: sourceType(job),
    sourceMime: sourceMime(job),
  };
  if (canonicalId && canonicalId !== job.id) result.canonicalId = canonicalId;
  if (displayName || job.displayName) result.displayName = displayName || job.displayName;
  if (job.status === 'done') {
    result.xmlUrl = `/api/jobs/${job.id}/score.musicxml`;
    result.sourceUrl = `/api/jobs/${job.id}/source`;
    if (sourceType(job) === 'pdf') result.pdfUrl = `/api/jobs/${job.id}/source.pdf`;
  }
  if (job.warnings?.length) result.warnings = job.warnings;
  if (includeTimestamps && validTimestamp(job.createdAt)) result.createdAt = job.createdAt;
  if (includeTimestamps && validTimestamp(job.updatedAt)) result.updatedAt = job.updatedAt;
  return result;
}

function isCompleteJobMetadata(job, directoryId) {
  return job
    && !Array.isArray(job)
    && job.id === directoryId
    && SAFE_JOB_ID.test(directoryId)
    && job.status === 'done'
    && Number.isFinite(job.progress)
    && typeof job.message === 'string'
    && typeof job.fileName === 'string'
    && job.fileName.trim().length > 0
    && (job.warnings === undefined
      || (Array.isArray(job.warnings) && job.warnings.every((warning) => typeof warning === 'string')));
}

export class JobStore {
  constructor({ root, demoRoot, engine = createAudiverisEngine(), persist = atomicJson, remove = rm, move = rename }) {
    this.root = root;
    this.demoRoot = demoRoot;
    this.engine = engine;
    this.persist = persist;
    this.remove = remove;
    this.move = move;
    this.jobs = new Map();
    this.saves = new Map();
    this.queue = [];
    this.processing = false;
    this.hashJobs = new Map();
    this.operations = Promise.resolve();
    this.tombstoneCleanupNeeded = false;
  }

  async initialize() {
    await mkdir(this.root, { recursive: true });
    await mkdir(this.demoRoot, { recursive: true });
    await this.cleanupTombstones();
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const job = await this.load(entry.name);
        if (job && job.id === entry.name && SAFE_JOB_ID.test(entry.name) && job.status !== 'error') {
          const hash = await this.sourceHashFor(job, { persist: true });
          if (hash && await this.isReusableJob(job)) this.indexHash(hash, job.id);
        }
        if (!job || job.id !== entry.name || !SAFE_JOB_ID.test(entry.name)
          || !['queued', 'processing'].includes(job.status)) continue;
        job.status = 'queued';
        job.progress = 5;
        job.message = '服务重启后重新排队';
        await this.save(job).catch(() => {});
        this.queue.push(job.id);
      } catch {
        // One unreadable job must not prevent other persisted jobs from loading.
      }
    }
    if (this.queue.length) this.startDrain();
  }

  directory(id) {
    return id === 'demo' ? this.demoRoot : path.join(this.root, id);
  }

  async load(id) {
    if (this.jobs.has(id)) return this.jobs.get(id);
    try {
      const stored = JSON.parse(await readFile(path.join(this.directory(id), 'job.json'), 'utf8'));
      this.jobs.set(id, stored);
      return stored;
    } catch (cause) {
      if (cause.code === 'ENOENT' || cause instanceof SyntaxError) return null;
      throw cause;
    }
  }

  async save(job) {
    this.jobs.set(job.id, job);
    const snapshot = structuredClone(job);
    const previous = this.saves.get(job.id) || Promise.resolve();
    const pending = previous.catch(() => {}).then(() =>
      this.persist(path.join(this.directory(job.id), 'job.json'), snapshot));
    this.saves.set(job.id, pending);
    await pending;
  }

  indexHash(hash, id) {
    let ids = this.hashJobs.get(hash);
    if (!ids) {
      ids = new Set();
      this.hashJobs.set(hash, ids);
    }
    ids.add(id);
  }

  unindexJob(job, hash = job?.sourceHash) {
    if (!SHA256.test(hash || '')) return;
    const ids = this.hashJobs.get(hash);
    ids?.delete(job.id);
    if (!ids?.size) this.hashJobs.delete(hash);
  }

  async sourceHashFor(job, { persist = false } = {}) {
    if (SHA256.test(job.sourceHash || '')) return job.sourceHash;
    try {
      const hash = await hashSource(path.join(this.directory(job.id), sourceFile(job)));
      if (persist) {
        job.sourceHash = hash;
        await this.save(job);
      }
      return hash;
    } catch {
      return null;
    }
  }

  async isReusableJob(job) {
    if (!job || job.id === 'demo' || !SAFE_JOB_ID.test(job.id)
      || !['queued', 'processing', 'done'].includes(job.status)) return false;
    try {
      const source = await stat(path.join(this.directory(job.id), sourceFile(job)));
      if (!source.isFile() || source.size === 0) return false;
      if (job.status !== 'done') return true;
      const xml = await stat(path.join(this.directory(job.id), 'score.musicxml'));
      return isCompleteJobMetadata(job, job.id) && xml.isFile() && xml.size > 0;
    } catch {
      return false;
    }
  }

  async duplicateFor(hash) {
    const candidates = await Promise.all([...this.hashJobs.get(hash) || []].map((id) => this.load(id)));
    const reusable = [];
    for (const job of candidates.filter(Boolean)) {
      if (await this.isReusableJob(job)) reusable.push(job);
      else this.unindexJob(job, hash);
    }
    return reusable.sort(canonicalOrder)[0] || null;
  }

  async scoreGroup(id) {
    const job = await this.load(id);
    if (!job || job.id !== id || !SAFE_JOB_ID.test(id) || job.status !== 'done'
      || !await this.isReusableJob(job)) return [];
    const hash = await this.sourceHashFor(job);
    if (!hash) return [job];
    this.indexHash(hash, id);
    const group = await Promise.all([...this.hashJobs.get(hash)].map((jobId) => this.load(jobId)));
    const completed = [];
    for (const member of group.filter(Boolean)) {
      if (member.status === 'done' && await this.isReusableJob(member)) completed.push(member);
    }
    return completed;
  }

  async cleanupTombstones() {
    const entries = await readdir(this.root, { withFileTypes: true });
    try {
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const legacy = entry.name.match(/^\.deleting-[0-9a-f-]{36}-(.+)$/);
        if (legacy) {
          if (!SAFE_JOB_ID.test(legacy[1]) || legacy[1] === 'demo') throw new Error('Invalid legacy delete staging directory.');
          await this.move(path.join(this.root, entry.name), this.directory(legacy[1]));
          continue;
        }
        if (!entry.name.startsWith(DELETE_STAGING_PREFIX)) continue;
        const staging = path.join(this.root, entry.name);
        const children = await readdir(staging, { withFileTypes: true });
        for (const child of children) {
          if (!child.isDirectory() || !SAFE_JOB_ID.test(child.name) || child.name === 'demo') {
            throw new Error('Invalid score delete staging contents.');
          }
          await this.move(path.join(staging, child.name), this.directory(child.name));
        }
        await this.remove(staging, { recursive: true, force: true });
      }
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith(DELETE_COMMITTED_PREFIX)) {
          await this.remove(path.join(this.root, entry.name), { recursive: true, force: true });
        }
      }
      this.tombstoneCleanupNeeded = false;
    } catch (cause) {
      this.tombstoneCleanupNeeded = true;
      throw cause;
    }
  }

  async canonicalScore(id) {
    const group = await this.scoreGroup(id);
    return group.sort(canonicalOrder)[0] || null;
  }

  runExclusive(operation) {
    const pending = this.operations.catch(() => {}).then(async () => {
      if (this.tombstoneCleanupNeeded) await this.cleanupTombstones();
      return operation();
    });
    this.operations = pending.catch(() => {});
    return pending;
  }

  renameScore(id, displayName) {
    return this.runExclusive(() => this.renameScoreUnique(id, displayName));
  }

  async renameScoreUnique(id, displayName) {
    const group = await this.scoreGroup(id);
    if (!group.length) return null;
    const canonical = group.sort(canonicalOrder)[0];
    const renamed = { ...canonical, displayName, updatedAt: new Date().toISOString() };
    try {
      await this.save(renamed);
      return renamed;
    } catch (cause) {
      this.jobs.set(canonical.id, canonical);
      throw cause;
    }
  }

  deleteScore(id) {
    return this.runExclusive(() => this.deleteScoreUnique(id));
  }

  async deleteScoreUnique(id) {
    const group = await this.scoreGroup(id);
    if (!group.length) return false;
    group.sort(canonicalOrder);
    const hash = await this.sourceHashFor(group[0]);
    const transaction = randomUUID();
    const staging = path.join(this.root, `${DELETE_STAGING_PREFIX}${transaction}`);
    const committed = path.join(this.root, `${DELETE_COMMITTED_PREFIX}${transaction}`);
    await mkdir(staging);
    const staged = [];
    const rollback = async (cause) => {
      const failures = [];
      for (const job of staged.reverse()) {
        try {
          await this.move(path.join(staging, job.id), this.directory(job.id));
        } catch (rollbackCause) {
          failures.push(rollbackCause);
        }
      }
      if (!failures.length) {
        await this.remove(staging, { recursive: true, force: true }).catch((cleanupCause) => failures.push(cleanupCause));
      }
      if (failures.length) {
        this.tombstoneCleanupNeeded = true;
        throw new AggregateError([cause, ...failures], 'Score deletion staging could not be rolled back.');
      }
      throw cause;
    };
    try {
      for (const job of group) {
        await this.saves.get(job.id)?.catch(() => {});
        await this.move(this.directory(job.id), path.join(staging, job.id));
        staged.push(job);
      }
    } catch (cause) {
      return rollback(cause);
    }
    try {
      await this.move(staging, committed);
    } catch (cause) {
      return rollback(cause);
    }
    for (const job of staged) {
      await this.saves.get(job.id)?.catch(() => {});
      this.unindexJob(job, hash);
      this.jobs.delete(job.id);
      this.saves.delete(job.id);
    }
    try {
      await this.remove(committed, { recursive: true, force: true });
    } catch (cause) {
      this.tombstoneCleanupNeeded = true;
      throw new AggregateError([cause], 'Score files could not be removed completely.');
    }
    return true;
  }

  create(input) {
    return this.runExclusive(() => this.createUnique(input));
  }

  async createUnique({ fileName, format, sourcePath, scoreXml = null }) {
    const hash = await hashSource(sourcePath);
    const duplicate = await this.duplicateFor(hash);
    if (duplicate) {
      await unlink(sourcePath).catch(() => {});
      return duplicate;
    }
    const id = randomUUID();
    const directory = this.directory(id);
    try {
      await mkdir(directory, { recursive: true });
      await rename(sourcePath, path.join(directory, format.sourceFile));
      if (scoreXml !== null) await writeFile(path.join(directory, 'score.musicxml'), scoreXml);
      const job = {
        id,
        status: scoreXml === null ? 'queued' : 'done',
        progress: scoreXml === null ? 5 : 100,
        message: scoreXml === null ? '等待识别引擎' : '导入完成',
        fileName,
        sourceType: format.sourceType,
        sourceMime: format.sourceMime,
        sourceFile: format.sourceFile,
        sourceHash: hash,
        warnings: [],
        createdAt: new Date().toISOString(),
      };
      if (scoreXml !== null) job.updatedAt = job.createdAt;
      await this.save(job);
      this.indexHash(hash, id);
      if (scoreXml === null) {
        this.queue.push(id);
        this.startDrain();
      }
      return job;
    } catch (cause) {
      this.unindexJob({ id, sourceHash: hash });
      this.jobs.delete(id);
      this.saves.delete(id);
      await this.remove(directory, { recursive: true, force: true }).catch(() => {});
      throw cause;
    }
  }

  startDrain() {
    void this.drain().catch(() => {});
  }

  async listScores() {
    const entries = await readdir(this.root, { withFileTypes: true });
    const candidates = await Promise.all(entries.map(async (entry) => {
      if (!entry.isDirectory() || entry.name === 'demo' || !SAFE_JOB_ID.test(entry.name)) return null;
      const directory = path.join(this.root, entry.name);
      try {
        const metadataPath = path.join(directory, 'job.json');
        const job = await readFile(metadataPath, 'utf8').then(JSON.parse);
        const [metadata, source, xml] = await Promise.all([
          stat(metadataPath),
          stat(path.join(directory, sourceFile(job))),
          stat(path.join(directory, 'score.musicxml')),
        ]);
        if (!isCompleteJobMetadata(job, entry.name)
          || !source.isFile() || source.size === 0
          || !xml.isFile() || xml.size === 0) return null;
        const newestTimestamp = validTimestamp(job.createdAt)
          ? Date.parse(job.createdAt)
          : validTimestamp(job.updatedAt) ? Date.parse(job.updatedAt) : metadata.mtimeMs;
        const hash = await this.sourceHashFor(job);
        if (!hash) return null;
        this.indexHash(hash, job.id);
        return { job, hash, newestTimestamp };
      } catch {
        return null;
      }
    }));

    const groups = new Map();
    for (const candidate of candidates.filter(Boolean)) {
      const group = groups.get(candidate.hash);
      if (group) group.push(candidate);
      else groups.set(candidate.hash, [candidate]);
    }

    return [...groups.values()]
      .map((group) => ({
        job: group.map(({ job }) => job).sort(canonicalOrder)[0],
        newestTimestamp: Math.max(...group.map(({ newestTimestamp }) => newestTimestamp)),
      }))
      .sort((left, right) => right.newestTimestamp - left.newestTimestamp
        || left.job.id.localeCompare(right.job.id))
      .map(({ job }) => publicJob(job, { includeTimestamps: true }));
  }

  async drain() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length) {
        const id = this.queue.shift();
        let job;
        try {
          job = await this.load(id);
          if (!job) continue;
          const directory = this.directory(id);
          job.status = 'processing';
          job.progress = 10;
          job.message = 'Audiveris 正在分析乐谱';
          await this.save(job);
          try {
            const result = await this.engine.convert({
              inputPath: path.join(directory, sourceFile(job)),
              outputDir: directory,
              sourceType: sourceType(job),
              onProgress: (progress, message) => {
                job.progress = Math.max(job.progress, Math.min(95, progress));
                job.message = message || 'Audiveris 正在分析乐谱';
                void this.save(job).catch(() => {});
              },
            });
            await writeFile(path.join(directory, 'score.musicxml'), result.xml);
            if (result.warnings?.length) (job.warnings ||= []).push(...result.warnings);
            job.status = 'done';
            job.progress = 100;
            job.message = '识别完成';
          } catch (cause) {
            job.status = 'error';
            job.progress = Math.max(job.progress, 10);
            job.message = cause?.publicMessage || (cause instanceof Error ? cause.message : String(cause));
          }
          job.updatedAt = new Date().toISOString();
          await this.save(job);
          if (job.status === 'error') this.unindexJob(job);
        } catch (cause) {
          if (!job) continue;
          job.status = 'error';
          job.progress = Math.max(job.progress || 0, 10);
          job.message = cause?.publicMessage || (cause instanceof Error ? cause.message : String(cause));
          job.updatedAt = new Date().toISOString();
          await this.save(job).catch(() => {});
          this.unindexJob(job);
        }
      }
    } finally {
      this.processing = false;
      if (this.queue.length) this.startDrain();
    }
  }
}

async function sendFile(response, file, contentType, downloadName) {
  // Keep the file open while streaming, even if its score is deleted during playback.
  let handle;
  try {
    handle = await open(file, 'r');
    const metadata = await handle.stat();
    response.writeHead(200, {
      'content-type': contentType,
      'content-length': metadata.size,
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      'x-content-type-options': 'nosniff',
      ...(contentType.includes('xml') ? { 'content-security-policy': "sandbox; default-src 'none'" } : {}),
    });
    await pipeline(handle.createReadStream(), response);
  } catch (cause) {
    if (!response.headersSent && cause.code === 'ENOENT') return error(response, 404, 'File not found.');
    throw cause;
  } finally {
    await handle?.close();
  }
}

export async function createApp({
  jobsRoot = path.resolve(process.env.DATA_DIR || '.local', 'jobs'),
  demoRoot = path.resolve(process.env.DATA_DIR || '.local', 'demo'),
  engine = createAudiverisEngine(),
  remove,
  move,
  adminPassword = process.env.ADMIN_PASSWORD || '',
  fallback,
} = {}) {
  const store = new JobStore({ root: jobsRoot, demoRoot, engine, remove, move });
  await store.initialize();
  const receiveUpload = createUploadReceiver({
    root: path.join(jobsRoot, '.uploads'),
    maximum: MAX_UPLOAD_BYTES,
  });
  const admin = createAdminApi({ password: adminPassword, store, exposeJob: publicJob });

  const handler = async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (await admin.handle(request, response, url)) return;
      if (request.method === 'GET' && url.pathname === '/api/health') {
        const demo = await store.load('demo');
        return json(response, 200, { ok: true, engine: await engine.health(), demoAvailable: demo?.status === 'done' });
      }
      if (request.method === 'POST' && url.pathname === '/api/jobs') {
        const hasFileName = Boolean(request.headers['x-file-name']);
        const requestedFileName = safeFileName(request.headers['x-file-name']);
        const format = resolveUploadFormat(request.headers['content-type'], requestedFileName, hasFileName);
        const fileName = requestedFileName || `score${path.extname(format.sourceFile)}`;
        const job = await receiveUpload(request, async (sourcePath) => {
          let validationBuffer = await readFile(sourcePath);
          const { scoreXml } = validateUpload(format, validationBuffer);
          validationBuffer = null;
          return store.create({ fileName, format, sourcePath, scoreXml });
        });
        return json(response, 202, publicJob(job));
      }
      if (request.method === 'GET' && url.pathname === '/api/scores') {
        return json(response, 200, { scores: await store.listScores() });
      }
      if (request.method === 'GET' && url.pathname === '/api/demo') {
        const job = await store.load('demo');
        if (!job) return error(response, 404, 'The real PDF demo has not been prepared yet.');
        return json(response, 200, publicJob(job));
      }

      const match = url.pathname.match(/^\/api\/jobs\/([A-Za-z0-9_-]+)(?:\/(score\.musicxml|source|source\.pdf))?$/);
      if (request.method === 'GET' && match) {
        const id = match[1];
        const job = await store.load(id);
        if (!job) return error(response, 404, 'Job not found.');
        if (!match[2]) {
          const canonical = await store.canonicalScore(id);
          return json(response, 200, publicJob(job, {
            canonicalId: canonical?.id,
            displayName: canonical?.displayName,
          }));
        }
        if (job.status !== 'done') return error(response, 409, 'Job output is not ready.');
        if (match[2] === 'score.musicxml') {
          return await sendFile(response, path.join(store.directory(id), 'score.musicxml'), 'application/vnd.recordare.musicxml+xml; charset=utf-8', `${path.parse(job.fileName).name}.musicxml`);
        }
        if (match[2] === 'source.pdf' && sourceType(job) !== 'pdf') return error(response, 404, 'File not found.');
        return await sendFile(response, path.join(store.directory(id), sourceFile(job)), sourceMime(job), job.fileName);
      }

      if (url.pathname.startsWith('/api/')) return error(response, 404, 'API route not found.');
      if (fallback) return fallback(request, response);
      return error(response, 404, 'Not found.');
    } catch (cause) {
      if (!response.headersSent) error(response, cause.statusCode || 500, cause.message || 'Internal server error.', cause.headers);
      else response.destroy(cause);
    }
  };

  return { handler, store };
}
