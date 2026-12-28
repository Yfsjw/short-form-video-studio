import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declaredSize, describeDisk, readDiskSpace, roomFor, roomLineWords, roomWords, spaceFromStats, type DiskSpace } from './disk.js';

const MiB = 1_048_576;
const disk = (freeMiB: number, totalMiB: number): DiskSpace => ({ freeBytes: freeMiB * MiB, totalBytes: totalMiB * MiB });
const scratch = await mkdtemp(join(tmpdir(), 'studio-disk-'));
after(() => rm(scratch, { recursive: true, force: true }));

test('a video fits when it is no bigger than what is free after the reserve, to the byte', () => {
  const space = disk(1000, 4000); const reserve = 256 * MiB; const available = 744 * MiB;
  assert.deepEqual(roomFor(1, space, reserve), { fits: true });
  assert.deepEqual(roomFor(available, space, reserve), { fits: true }, 'exactly what is available fits');
  const over = roomFor(available + 1, space, reserve);
  assert.deepEqual(over, { fits: false, ever: true, availableBytes: available, capacityBytes: 3744 * MiB });
  assert.deepEqual(roomFor(1, space, 0), { fits: true }, 'no reserve, nothing kept back');
});

test('a video that does not fit now but would on an empty disk is a matter of waiting, one that would never fit is not, to the byte', () => {
  const space = disk(100, 1000); const reserve = 200 * MiB;   // free is below the reserve: nothing fits right now
  const waiting = roomFor(10 * MiB, space, reserve);
  assert.deepEqual(waiting, { fits: false, ever: true, availableBytes: 0, capacityBytes: 800 * MiB });
  assert.deepEqual(roomFor(800 * MiB, space, reserve), { fits: false, ever: true, availableBytes: 0, capacityBytes: 800 * MiB }, 'a video as big as an empty disk can hold is still worth waiting for');
  assert.deepEqual(roomFor(800 * MiB + 1, space, reserve), { fits: false, ever: false, availableBytes: 0, capacityBytes: 800 * MiB }, 'one byte more never fits');
  const tiny = roomFor(1, disk(5, 50), 100 * MiB);   // a disk smaller than what is to be kept free: no room, ever
  assert.deepEqual(tiny, { fits: false, ever: false, availableBytes: 0, capacityBytes: 0 });
});

test('what a request says its size is is believed only when it is a plain positive whole number', () => {
  assert.equal(declaredSize('123456'), 123456);
  assert.equal(declaredSize(' 4096 '), 4096);
  assert.equal(declaredSize('999999999999999'), 999_999_999_999_999, 'fifteen digits are the most');
  for (const bad of [undefined, '', ' ', '0', '00', '-5', '+5', '1e3', '12abc', 'abc', '1.5', '1,000', '1234567890123456', '0x10']) assert.equal(declaredSize(bad), undefined, `"${String(bad)}" is not a size`);
  assert.equal(declaredSize(['100', '200']), 100, 'the first of repeated headers');
  assert.equal(declaredSize([]), undefined);
});

test('the words for a video that does not fit say what was asked and what there is, and whether waiting helps', () => {
  const waiting = roomFor(150 * MiB, disk(300, 4000), 256 * MiB);
  assert.equal(waiting.fits, false);
  if (!waiting.fits) {
    const words = roomWords(waiting, 150 * MiB);
    assert.match(words, /This video is about 150 MB/); assert.match(words, /room for about 44 MB right now/); assert.match(words, /in use by other videos/); assert.match(words, /try again in a few minutes/);
    assert.doesNotMatch(words, /smaller video/);
  }
  const never = roomFor(5000 * MiB, disk(300, 4000), 256 * MiB);
  assert.equal(never.fits, false);
  if (!never.fits) {
    const words = roomWords(never, 5000 * MiB);
    assert.match(words, /This video is about 5000 MB/); assert.match(words, /more than this server can take/); assert.match(words, /the most it has room for is about 3744 MB/); assert.match(words, /smaller video/);
    assert.doesNotMatch(words, /try again/);
  }
  const small = roomFor(1000, disk(0, 10), 0);   // sizes are rounded down, but never to "0 MB"
  if (!small.fits) assert.match(roomWords(small, 1000), /about 1 MB/);
  else assert.fail('a thousand bytes cannot fit on a disk with nothing free');
});

test('the line on the upload page says how big a video can be right now, or that there is no room', () => {
  assert.match(roomLineWords(100 * MiB), /room for a video of up to about 100 MB right now/);
  assert.match(roomLineWords(100 * MiB), /shared with the videos it is working on/);
  assert.match(roomLineWords(MiB), /up to about 1 MB/, 'one MiB is still room');
  assert.match(roomLineWords(MiB - 1), /There is no room for a video right now/);
  assert.match(roomLineWords(0), /There is no room for a video right now/);
  assert.match(roomLineWords(1536 * 1024), /about 1 MB/, 'a MB and a half is told as one');
});

test('the line for the log tells what is free, the whole size and what is kept back, in MiB', () => {
  assert.equal(describeDisk(disk(300, 1024), 256 * MiB), 'The disk the uploads go to has 300 MiB free of 1024 MiB; a video is taken only if it fits with 256 MiB to spare, which is kept for the sound and the clips made from it');
  assert.match(describeDisk({ freeBytes: 1.6 * MiB, totalBytes: 10 * MiB }, 0), /has 2 MiB free of 10 MiB; a video is taken only if it fits with 0 MiB to spare/);
});

test('what the operating system says about a disk becomes bytes, and anything that cannot be believed becomes nothing', () => {
  assert.deepEqual(spaceFromStats({ bavail: 250_000, bsize: 4096, blocks: 1_000_000 }), { freeBytes: 250_000 * 4096, totalBytes: 1_000_000 * 4096 });
  assert.deepEqual(spaceFromStats({ bavail: 7n, bsize: 4096n, blocks: 100n }), { freeBytes: 7 * 4096, totalBytes: 100 * 4096 }, 'the system can answer in big integers');
  assert.deepEqual(spaceFromStats({ bavail: 0, bsize: 4096, blocks: 10 }), { freeBytes: 0, totalBytes: 40_960 }, 'a full disk is a disk with nothing free, not an unknown');
  assert.equal(spaceFromStats({ bavail: 0, bsize: 4096, blocks: 0 }), undefined, 'a disk of no size (some virtual file systems) says nothing');
  assert.equal(spaceFromStats({ bavail: Number.NaN, bsize: 4096, blocks: 10 }), undefined);
  assert.equal(spaceFromStats({ bavail: 5, bsize: Number.POSITIVE_INFINITY, blocks: 10 }), undefined);
  assert.equal(spaceFromStats({ bavail: -1, bsize: 4096, blocks: 10 }), undefined, 'a negative number of free blocks is not believed');
});

test('the real disk is read: for a directory, for one that does not exist yet (through the nearest that does), and nothing for what cannot be read', async () => {
  const here = await readDiskSpace(scratch);
  assert.ok(here, 'a disk that exists can be read');
  assert.ok(here.totalBytes > 0 && here.freeBytes >= 0 && here.freeBytes <= here.totalBytes, `free ${here.freeBytes} of ${here.totalBytes}`);
  const notYet = await readDiskSpace(join(scratch, 'uploads', 'a', 'b'));
  assert.ok(notYet, 'a directory that is not there yet is asked about through the one it will be made in');
  assert.equal(notYet.totalBytes, here.totalBytes);
  const file = join(scratch, 'a-file'); await writeFile(file, 'x');
  assert.equal(await readDiskSpace(join(file, 'inside')), undefined, 'a path through a file cannot be a directory: nothing is told');
  assert.equal(await readDiskSpace('bad\0path'), undefined, 'a path that cannot be a path: nothing is told, and nothing is thrown');
});
