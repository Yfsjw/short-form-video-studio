import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { Pool } from 'pg';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { R2Storage } from './storage.js';
import { eventually, sleep } from './test-support.js';
import type { TranscriptionEngine } from './transcription.js';

// Big videos. What these tests show is that nothing on the way of a video (the upload to the server, the copy kept in the store, the copy brought back)
// holds the video in memory, so that how big a video can be is decided by the disk and the store and not by the memory of the machine (the free instance
// has 512 MiB). They use the real application, the real R2 client of the production code, real sockets, and an S3 server of their own on this machine that
// speaks the way the real client does (it checks the checksum the client sends after the data). The size is LARGE_FILE_MB (192 by default, so that it
// runs everywhere); to see it at the size of the limit, on a machine with 8 GiB of disk and some minutes:
//   LARGE_FILE_MB=2000 LARGE_REAL_VIDEO_MB=1900 npx tsx --test src/large-files.test.ts
// LARGE_REAL_VIDEO_MB also makes a real video (not padding) of about that size and takes it through everything.
process.env.LOG_LEVEL = 'silent';

const run = promisify(execFile);
const MiB = 1_048_576;
const LONG = 90 * 60_000;
const SIZE_MIB = Math.max(8, Number(process.env.LARGE_FILE_MB ?? 192));
const REAL_VIDEO_MIB = Number(process.env.LARGE_REAL_VIDEO_MB ?? 0);
const TEST_DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://postgres:localtest@localhost:5432/studio_local_test';
const hasFfmpeg = await run('ffmpeg', ['-version']).then(() => true, () => false);
if (!hasFfmpeg && process.env.CI) throw new Error('ffmpeg must be installed in CI so that the end-to-end tests really run.');
const needsFfmpeg = { skip: hasFfmpeg ? false : 'ffmpeg is not installed on this machine' };

const workspace = await mkdtemp(join(tmpdir(), 'studio-large-'));
const admin = new Pool({ connectionString: TEST_DATABASE_URL });
after(async () => { await admin.end(); await rm(workspace, { recursive: true, force: true }); });

/** A genuine 8-second H.264/AAC video with sound (320x240); the big videos below are this one followed by padding, so that they are still real, playable videos. */
const sampleVideo = join(workspace, 'sample.mp4');
if (hasFfmpeg) await run('ffmpeg', ['-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=8:size=320x240:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', sampleVideo]);

const talk: TranscriptionEngine = { transcribe: async () => [
  { segmentIndex: 0, startSeconds: 0, endSeconds: 3, text: 'Here is the first important point.' },
  { segmentIndex: 1, startSeconds: 3, endSeconds: 6, text: 'But the second point is even better!' },
  { segmentIndex: 2, startSeconds: 6, endSeconds: 8, text: 'That is why you must remember it.' },
] };

// ---- How much memory the process uses ------------------------------------------------------------------------------------------------------

/** Follows the memory of this process (the part of it that is in RAM) until `stop()`, which tells by how many MiB it grew at the most. */
function watchMemory() {
  const start = process.memoryUsage.rss(); let peak = start;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 20);
  return { stop: () => { clearInterval(timer); peak = Math.max(peak, process.memoryUsage.rss()); return Math.max(0, peak - start) / MiB; } };
}
/** How much the process may grow while a video of this size goes through it: far less than the video (a program that held it would grow by its size), whatever its size. */
const memoryAllowance = (sizeMiB: number) => Math.min(256, Math.max(96, sizeMiB / 2));

// ---- A store that speaks S3 the way the real client does ---------------------------------------------------------------------------------------

/**
 * Reads the body the way the S3 client sends one it streams (`aws-chunked`: pieces each preceded by their size in hexadecimal, then a last piece of no
 * size and, after it, the checksum of everything), and passes on the data. It is strict: anything the framing does not allow is an error.
 */
class AwsChunkedDecoder extends Transform {
  readonly trailers = new Map<string, string>();
  private state: 'size' | 'data' | 'dataEnd' | 'trailer' | 'done' = 'size';
  private line = ''; private remaining = 0; private endMarks = 0;
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    try { this.feed(chunk); done(); } catch (error) { done(error as Error); }
  }
  override _flush(done: TransformCallback) {
    done(this.state === 'done' ? null : new Error(`the body ended inside its framing (${this.state})`));
  }
  private feed(buffer: Buffer) {
    let offset = 0;
    while (offset < buffer.length) {
      if (this.state === 'data') {
        const take = Math.min(this.remaining, buffer.length - offset);
        this.push(buffer.subarray(offset, offset + take));
        this.remaining -= take; offset += take;
        if (this.remaining === 0) { this.state = 'dataEnd'; this.endMarks = 0; }
      } else if (this.state === 'dataEnd') {
        if (buffer[offset] !== (this.endMarks === 0 ? 13 : 10)) throw new Error('a piece is not followed by a line end');
        offset += 1; this.endMarks += 1;
        if (this.endMarks === 2) this.state = 'size';
      } else if (this.state === 'done') {
        throw new Error('bytes after the last piece');
      } else { // a line of the framing: a piece size, or a line after the last piece
        const newline = buffer.indexOf(10, offset);
        if (newline === -1) {
          this.line += buffer.toString('latin1', offset); offset = buffer.length;
          if (this.line.length > 4096) throw new Error('a line of the framing that does not end');
          continue;
        }
        const text = (this.line + buffer.toString('latin1', offset, newline)).replace(/\r$/, ''); this.line = ''; offset = newline + 1;
        if (this.state === 'size') {
          if (!/^[0-9a-fA-F]+(;.*)?$/.test(text)) throw new Error(`not a piece size: "${text.slice(0, 40)}"`);
          this.remaining = Number.parseInt(text, 16); this.state = this.remaining === 0 ? 'trailer' : 'data';
        } else if (text === '') {
          this.state = 'done';
        } else {
          const colon = text.indexOf(':');
          if (colon < 1) throw new Error(`not a trailer line: "${text.slice(0, 40)}"`);
          this.trailers.set(text.slice(0, colon).trim().toLowerCase(), text.slice(colon + 1).trim());
        }
      }
    }
  }
}

/** Counts what passes: its size, its CRC32 and its SHA-256. */
class Tally extends Transform {
  bytes = 0; crc = 0; private readonly hash = createHash('sha256');
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
    this.bytes += chunk.length; this.crc = crc32(chunk, this.crc); this.hash.update(chunk); done(null, chunk);
  }
  sha256() { return this.hash.copy().digest('hex'); }
}

interface Stored { file: string; bytes: number; contentType: string; etag: string }
interface Put { key: string; bytes: number; chunked: boolean; crc: 'verified' | 'not sent'; sha256: string }

/** An S3 server on this machine (PUT, HEAD, GET, DELETE) that keeps what it is given in files, and writes down how it was given. */
async function startStore(dir: string) {
  await mkdir(dir, { recursive: true });
  const objects = new Map<string, Stored>(); const puts: Put[] = []; const refused: string[] = []; let counter = 0;
  const base64Of = (crc: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(crc >>> 0); return bytes.toString('base64'); };
  const keyOf = (request: IncomingMessage) => decodeURIComponent((request.url ?? '/').split('?')[0]).split('/').slice(2).join('/');
  const answer = (response: ServerResponse, status: number, headers: Record<string, string> = {}, body?: string) => {
    response.writeHead(status, { 'content-length': String(Buffer.byteLength(body ?? '')), ...headers }); response.end(body);
  };
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const key = keyOf(request);
    if (request.method === 'PUT') {
      const part = join(dir, `${counter++}.part`); const chunked = /aws-chunked/i.test(String(request.headers['content-encoding'] ?? ''));
      const decoder = chunked ? new AwsChunkedDecoder() : undefined; const tally = new Tally();
      await (decoder ? pipeline(request, decoder, tally, createWriteStream(part)) : pipeline(request, tally, createWriteStream(part)));
      const trailer = decoder ? decoder.trailers.get('x-amz-checksum-crc32') : (String(request.headers['x-amz-checksum-crc32'] ?? '') || undefined);
      const declared = request.headers['x-amz-decoded-content-length'];
      const wrong = declared !== undefined && Number(declared) !== tally.bytes ? `${key}: ${declared} bytes were announced and ${tally.bytes} came`
        : trailer !== undefined && trailer !== base64Of(tally.crc) ? `${key}: the checksum that came after the data is not the checksum of the data` : undefined;
      if (wrong) { refused.push(wrong); await rm(part, { force: true }); return answer(response, 400, { 'content-type': 'application/xml' }, '<Error><Code>BadDigest</Code></Error>'); }
      const file = join(dir, `${counter++}.bin`); await rename(part, file);
      const before = objects.get(key); if (before) await rm(before.file, { force: true });
      objects.set(key, { file, bytes: tally.bytes, contentType: String(request.headers['content-type'] ?? ''), etag: `"${(tally.crc >>> 0).toString(16)}"` });
      puts.push({ key, bytes: tally.bytes, chunked, crc: trailer === undefined ? 'not sent' : 'verified', sha256: tally.sha256() });
      return answer(response, 200, { etag: objects.get(key)!.etag });
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      const stored = objects.get(key);
      if (!stored) return answer(response, 404, { 'content-type': 'application/xml' }, request.method === 'HEAD' ? undefined : '<Error><Code>NoSuchKey</Code><Message>no such key</Message></Error>');
      response.writeHead(200, { 'content-length': String(stored.bytes), 'content-type': stored.contentType || 'application/octet-stream', etag: stored.etag, 'last-modified': new Date().toUTCString() });
      if (request.method === 'HEAD') { response.end(); return; }
      await pipeline(createReadStream(stored.file), response);
      return;
    }
    if (request.method === 'DELETE') {
      const stored = objects.get(key); objects.delete(key); if (stored) await rm(stored.file, { force: true });
      return answer(response, 204);
    }
    return answer(response, 405);
  };
  const server = createServer((request, response) => { handle(request, response).catch((error: unknown) => { refused.push(String(error)); if (response.headersSent) response.destroy(); else answer(response, 500); }); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, objects, puts, refused,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); },
  };
}
type Store = Awaited<ReturnType<typeof startStore>>;

const r2Client = (store: Store) => new R2Storage('0123456789abcdef0123456789abcdef', 'bucket', 'AKIAFAKEKEYFORTESTS', 'fake-secret-for-tests', { endpoint: store.endpoint, retryDelaysMs: [0, 0] });

// ---- Files and bodies that are never held in memory ---------------------------------------------------------------------------------------------

/** A file of `bytes` whose every mebibyte differs from the one before (a piece that came in the wrong place would show), written without holding it in memory. Gives its SHA-256. */
async function writePatternFile(path: string, bytes: number) {
  const block = randomBytes(MiB); const hash = createHash('sha256');
  async function* pieces() {
    for (let offset = 0, index = 0; offset < bytes; offset += MiB, index += 1) {
      block.writeUInt32BE(index >>> 0, 0);
      const piece = Buffer.from(block.subarray(0, Math.min(MiB, bytes - offset))); hash.update(piece); yield piece;
    }
  }
  await pipeline(Readable.from(pieces()), createWriteStream(path));
  return hash.digest('hex');
}
async function sha256Of(path: string) {
  const hash = createHash('sha256');
  for await (const piece of createReadStream(path, { highWaterMark: MiB })) hash.update(piece as Buffer);
  return hash.digest('hex');
}

/** What an upload of a video is made of: `content` yields the video (never all at once), and the SHA-256 of what was sent is kept as it goes. */
function multipartOf(content: () => AsyncIterable<Buffer>, fileBytes: number) {
  const boundary = `----large${randomUUID()}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="big.mp4"\r\nContent-Type: video/mp4\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const hash = createHash('sha256');
  return {
    boundary, fileBytes, length: head.length + fileBytes + tail.length,
    body: async function* () { yield head; for await (const piece of content()) { hash.update(piece); yield piece; } yield tail; },
    sha256: () => hash.copy().digest('hex'),
  };
}
/** The sample video followed by an MP4 "free" box of `paddingBytes` (it holds nothing and is skipped by every player): a real video, as big as wanted. */
const sampleThenPadding = (sample: Buffer, paddingBytes: number) => async function* () {
  const box = Buffer.alloc(8); box.writeUInt32BE(paddingBytes + 8, 0); box.write('free', 4, 'latin1');
  yield sample; yield box;
  const zeros = Buffer.alloc(MiB);
  for (let left = paddingBytes; left > 0; left -= MiB) yield zeros.subarray(0, Math.min(MiB, left));
};

/** Sends an upload the way a browser does (a body of known length, in pieces), and tells what the server answered. */
function post(base: string, route: string, upload: ReturnType<typeof multipartOf>) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const url = new URL(base); let answered = false;
    const request = httpRequest({ host: url.hostname, port: Number(url.port), path: route, method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${upload.boundary}`, 'content-length': String(upload.length) } }, (response) => {
      const parts: Buffer[] = []; response.on('data', (part: Buffer) => parts.push(part));
      response.on('end', () => { answered = true; resolve({ status: response.statusCode ?? 0, text: Buffer.concat(parts).toString('utf8') }); });
    });
    request.on('error', (error) => { if (!answered) reject(error); });
    pipeline(Readable.from(upload.body()), request).catch((error: unknown) => { if (!answered) reject(error); });
  });
}

// ---- The application with this store ------------------------------------------------------------------------------------------------------------

type Studio = Awaited<ReturnType<typeof createApp>>;
interface App { base: string; dirs: { UPLOAD_DIR: string; TEMP_DIR: string; OUTPUT_DIR: string }; studio: Studio; store: Store }

async function withApp(env: Record<string, string>, work: (app: App) => Promise<void>) {
  const root = await mkdtemp(join(workspace, 'app-')); const store = await startStore(join(root, 'store'));
  const schema = `test_large_${randomUUID().replaceAll('-', '_')}`;
  const dirs = { UPLOAD_DIR: join(root, 'uploads'), TEMP_DIR: join(root, 'tmp'), OUTPUT_DIR: join(root, 'outputs') };
  const config = loadConfig({
    DATABASE_URL: TEST_DATABASE_URL, ...dirs,
    CLIP_VERTICAL_WIDTH: '360', CLIP_VERTICAL_HEIGHT: '640', CLIP_PRESET: 'ultrafast', CLIP_MAX_CANDIDATES: '1',
    HIGHLIGHT_MIN_DURATION_SECONDS: '2', HIGHLIGHT_MAX_DURATION_SECONDS: '6', HIGHLIGHT_MAX_CANDIDATES: '2',
    JOB_STALE_AFTER_SECONDS: '2', JOB_HEARTBEAT_SECONDS: '1',
    ...env,
  });
  const studio = await createApp(config, { storage: r2Client(store), transcriber: talk, databaseSchema: schema });
  const server = createServer(studio.app).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    await work({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, dirs, studio, store });
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    await studio.close(); await store.close();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await rm(root, { recursive: true, force: true });
  }
}

interface JobView { job: { id: string; status: string; stage: string; errorMessage: string | null }; clips: Array<{ id: string; status: string; outputPath: string }> }
async function waitForJob(base: string, id: string, timeoutMs: number): Promise<JobView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = await (await fetch(`${base}/api/jobs/${id}`)).json() as JobView;
    if (view.job.status === 'completed' || view.job.status === 'failed') return view;
    if (Date.now() > deadline) throw new Error(`job ${id} did not finish (last seen: ${view.job.status} / ${view.job.stage})`);
    await sleep(100);
  }
}
/** Waits for the job an accepted upload started to be completed, and for the server to be done with it (its clean-up included). */
async function finishJob(app: App, answer: { status: number; text: string }, timeoutMs = 120_000) {
  assert.equal(answer.status, 202, answer.text.slice(0, 300));
  const { job } = JSON.parse(answer.text) as { job: { id: string } };
  const finished = await waitForJob(app.base, job.id, timeoutMs);
  assert.equal(finished.job.status, 'completed', finished.job.errorMessage ?? '');
  await eventually('the server to be done with the job', () => app.studio.pipeline.activeJobCount, (count) => count === 0, 60_000);
  return { id: job.id, finished };
}

// ---- The tests --------------------------------------------------------------------------------------------------------------------------------------

test('a large file goes up to the store and comes back unchanged, through the real client and the real wire format, and the process does not grow by anything like its size', { timeout: LONG }, async (context) => {
  const dir = await mkdtemp(join(workspace, 'storage-')); const store = await startStore(join(dir, 'store'));
  try {
    const storage = r2Client(store); const key = 'sources/large/source.mp4';
    // A small file first: the code of the client is loaded and the first connection made before anything is measured.
    const small = join(dir, 'small.bin'); await writePatternFile(small, MiB);
    await storage.upload(small, 'warm/up.bin', 'video/mp4'); await storage.download('warm/up.bin', join(dir, 'small-back.bin'));

    const size = SIZE_MIB * MiB; const big = join(dir, 'big.bin'); const sent = await writePatternFile(big, size);
    let watch = watchMemory(); let startedAt = Date.now();
    await storage.upload(big, key, 'video/mp4');
    const upGrowth = watch.stop(); const upSeconds = (Date.now() - startedAt) / 1000;

    const puts = store.puts.filter((put) => put.key === key);
    assert.equal(puts.length, 1, 'it must have gone up at the first attempt (a retry would hide a refusal)');
    assert.equal(puts[0].bytes, size);
    assert.equal(puts[0].chunked, true, 'the client streams a body like this one in the framing the store above decodes');
    assert.equal(puts[0].crc, 'verified', 'and sends a checksum after the data, which the store checked');
    assert.equal(puts[0].sha256, sent, 'what the store received is what was sent, byte for byte');
    assert.deepEqual(store.refused, []);

    watch = watchMemory(); startedAt = Date.now();
    const back = join(dir, 'back.bin'); await storage.download(key, back);
    const downGrowth = watch.stop(); const downSeconds = (Date.now() - startedAt) / 1000;
    assert.equal((await stat(back)).size, size);
    assert.equal(await sha256Of(back), sent, 'what came back is what went up, byte for byte');
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.part-')), [], 'no half-written download is left');

    await storage.delete(key);
    assert.equal(store.objects.has(key), false);
    context.diagnostic(`${SIZE_MIB} MiB: up in ${upSeconds.toFixed(1)} s, the process grew by at most ${upGrowth.toFixed(0)} MiB; back in ${downSeconds.toFixed(1)} s, it grew by at most ${downGrowth.toFixed(0)} MiB (allowed: ${memoryAllowance(SIZE_MIB)} MiB)`);
    assert.ok(upGrowth < memoryAllowance(SIZE_MIB), `going up made the process grow by ${upGrowth.toFixed(0)} MiB, a video of ${SIZE_MIB} MiB must not`);
    assert.ok(downGrowth < memoryAllowance(SIZE_MIB), `coming back made the process grow by ${downGrowth.toFixed(0)} MiB, a video of ${SIZE_MIB} MiB must not`);
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('a big video goes through the whole application (the upload, the copy kept in the store, the clips) and the process does not grow by anything like its size', { ...needsFfmpeg, timeout: LONG }, async (context) => {
  const sizeMiB = Math.min(SIZE_MIB, 2000); // the limit of an upload is 2 GiB unless it is changed
  await withApp({}, async (app) => {
    const sample = await readFile(sampleVideo);
    // A small video first, for the same reason as above: the program is warm when the big one comes.
    await finishJob(app, await post(app.base, '/api/jobs', multipartOf(sampleThenPadding(sample, 0), sample.length + 8)));

    const padding = sizeMiB * MiB; const video = multipartOf(sampleThenPadding(sample, padding), sample.length + 8 + padding);
    const whole = watchMemory(); const sending = watchMemory(); const startedAt = Date.now();
    const answer = await post(app.base, '/api/jobs', video);
    const sendingGrowth = sending.stop(); const sendSeconds = (Date.now() - startedAt) / 1000;
    const { id } = await finishJob(app, answer, 20 * 60_000);
    const wholeGrowth = whole.stop(); const totalSeconds = (Date.now() - startedAt) / 1000;

    const kept = app.store.puts.find((put) => put.key === `sources/${id}/source.mp4`);
    assert.ok(kept, 'the video must have been kept in the store');
    assert.equal(kept.bytes, video.fileBytes, 'all of it');
    assert.equal(kept.sha256, video.sha256(), 'and what the store holds is what was sent, byte for byte');
    assert.equal(kept.crc, 'verified');
    assert.deepEqual(app.store.refused, []);
    assert.deepEqual(await readdir(app.dirs.UPLOAD_DIR), [], 'nothing of the upload is left on the disk of the server');
    context.diagnostic(`${sizeMiB} MiB of padding: sent and answered in ${sendSeconds.toFixed(1)} s, clips made after ${totalSeconds.toFixed(1)} s in all; the process grew by at most ${sendingGrowth.toFixed(0)} MiB while it came in and ${wholeGrowth.toFixed(0)} MiB until the clips were made (allowed: ${memoryAllowance(sizeMiB)} MiB)`);
    assert.ok(sendingGrowth < memoryAllowance(sizeMiB), `the upload made the process grow by ${sendingGrowth.toFixed(0)} MiB, a video of ${sizeMiB} MiB must not`);
    assert.ok(wholeGrowth < memoryAllowance(sizeMiB), `the whole job made the process grow by ${wholeGrowth.toFixed(0)} MiB, a video of ${sizeMiB} MiB must not`);
  });
});

test('the limit on an upload is a limit on size: a video of exactly the limit is taken, one byte more is refused and nothing of it is kept', { ...needsFfmpeg, timeout: LONG }, async () => {
  const limit = 40 * MiB;
  await withApp({ MAX_UPLOAD_BYTES: String(limit) }, async (app) => {
    const sample = await readFile(sampleVideo); const padding = limit - sample.length - 8;
    await finishJob(app, await post(app.base, '/api/jobs', multipartOf(sampleThenPadding(sample, padding), limit)));

    const refused = await post(app.base, '/api/jobs', multipartOf(sampleThenPadding(sample, padding + 1), limit + 1));
    assert.equal(refused.status, 400, refused.text.slice(0, 300));
    assert.equal((JSON.parse(refused.text) as { error: { code: string } }).error.code, 'INVALID_UPLOAD');
    await eventually('what had come of it to be thrown away', () => readdir(app.dirs.UPLOAD_DIR), (files) => files.length === 0, 15_000);
    assert.equal((await app.studio.db.listUnfinishedJobs()).length, 0, 'and no job was made of it');
  });
});

test('a real video of about LARGE_REAL_VIDEO_MB is made, sent, listened to and cut into clips', {
  skip: REAL_VIDEO_MIB > 0 ? (hasFfmpeg ? false : 'ffmpeg is not installed on this machine') : 'set LARGE_REAL_VIDEO_MB (for example 1900) to run this: it makes a real video of that size and takes minutes and three copies of it on the disk',
  timeout: LONG,
}, async (context) => {
  const target = REAL_VIDEO_MIB * MiB; const path = join(workspace, 'real.mkv');
  // Frames of 1280x720 compressed one by one (every frame stands alone, so the file has the size of a long recording at a high bit rate) with a sound track.
  let startedAt = Date.now();
  await run('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-c:v', 'mjpeg', '-q:v', '3', '-pix_fmt', 'yuvj420p', '-c:a', 'aac', '-t', '14400', '-fs', String(target), path], { maxBuffer: 64 * MiB });
  const bytes = (await stat(path)).size; const madeSeconds = (Date.now() - startedAt) / 1000;
  assert.ok(bytes > target * 0.9 && bytes <= target * 1.02, `the video made is ${bytes} bytes, wanted about ${target}`);
  const seconds = Number((await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path])).stdout.trim());
  await withApp({}, async (app) => {
    const video = multipartOf(() => createReadStream(path, { highWaterMark: MiB }), bytes);
    const whole = watchMemory(); const sending = watchMemory(); startedAt = Date.now();
    const answer = await post(app.base, '/api/jobs', video);
    const sendingGrowth = sending.stop(); const sendSeconds = (Date.now() - startedAt) / 1000;
    const { id, finished } = await finishJob(app, answer, 60 * 60_000);
    const wholeGrowth = whole.stop(); const totalSeconds = (Date.now() - startedAt) / 1000;
    const kept = app.store.puts.find((put) => put.key === `sources/${id}/source.mkv`) ?? app.store.puts.find((put) => put.key.startsWith(`sources/${id}/`));
    assert.ok(kept, 'the video must have been kept in the store');
    assert.equal(kept.bytes, bytes); assert.equal(kept.sha256, video.sha256()); assert.deepEqual(app.store.refused, []);
    assert.ok(finished.clips.length >= 1, 'and clips must have been made from it');
    assert.deepEqual(await readdir(app.dirs.UPLOAD_DIR), []);
    context.diagnostic(`a real video of ${(bytes / MiB).toFixed(0)} MiB and ${(seconds / 60).toFixed(1)} minutes (made in ${madeSeconds.toFixed(0)} s): sent and answered in ${sendSeconds.toFixed(1)} s, ${finished.clips.length} clip(s) made after ${totalSeconds.toFixed(1)} s in all; the process grew by at most ${sendingGrowth.toFixed(0)} MiB while it came in and ${wholeGrowth.toFixed(0)} MiB until the clips were made (allowed: ${memoryAllowance(bytes / MiB)} MiB)`);
    assert.ok(sendingGrowth < memoryAllowance(bytes / MiB), `the upload made the process grow by ${sendingGrowth.toFixed(0)} MiB`);
    assert.ok(wholeGrowth < memoryAllowance(bytes / MiB), `the whole job made the process grow by ${wholeGrowth.toFixed(0)} MiB`);
  });
});
