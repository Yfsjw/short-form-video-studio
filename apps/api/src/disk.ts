import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * How much room the disk the uploads go to has. A video is first kept on this disk (as it arrives, and until its job is over), the sound and the
 * clips are made on it, and nothing is known about its size here except what it says itself, so a server that does not look can be filled by one
 * big file and fail minutes later with an error nobody can read. Looking costs one call to the operating system.
 */
export interface DiskSpace { freeBytes: number; totalBytes: number; }

/**
 * The room on the disk that `directory` is on: what a program that is not the administrator may still use, and the whole size. A directory that
 * does not exist yet is asked about through the nearest one that does. Nothing when it cannot be told (the answer then is "do not refuse").
 */
export async function readDiskSpace(directory: string): Promise<DiskSpace | undefined> {
  let current = directory;
  for (;;) {
    try {
      return spaceFromStats(await statfs(current));
    } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) return undefined;
      current = parent;
    }
  }
}

/** What the operating system says about a disk (blocks of `bsize` bytes: `bavail` of them free to a program that is not the administrator, `blocks` in all), as bytes. */
export function spaceFromStats(stats: { bavail: number | bigint; bsize: number | bigint; blocks: number | bigint }): DiskSpace | undefined {
  const freeBytes = Number(stats.bavail) * Number(stats.bsize); const totalBytes = Number(stats.blocks) * Number(stats.bsize);
  return Number.isFinite(freeBytes) && Number.isFinite(totalBytes) && totalBytes > 0 && freeBytes >= 0 ? { freeBytes, totalBytes } : undefined;
}

/** Whether a video of a given size fits: when it does not, whether it ever could (the disk is big enough but is in use), and how much would. */
export type Room = { fits: true } | { fits: false; ever: boolean; availableBytes: number; capacityBytes: number };

/**
 * Whether a video of `sizeBytes` fits on the disk with `reserveBytes` kept free for what is made from it (the sound, the clips) and for the other videos'
 * work. `availableBytes` is what a video may be right now; `capacityBytes` what it may be on an empty disk. A video that does not fit now but would on an empty
 * disk is a matter of waiting; one that would not fit even then never will.
 */
export function roomFor(sizeBytes: number, space: DiskSpace, reserveBytes: number): Room {
  const availableBytes = Math.max(0, space.freeBytes - reserveBytes);
  if (sizeBytes <= availableBytes) return { fits: true };
  const capacityBytes = Math.max(0, space.totalBytes - reserveBytes);
  return { fits: false, ever: sizeBytes <= capacityBytes, availableBytes, capacityBytes };
}

/** The size a request says its body has (the `Content-Length` header), when it says a whole number of bytes. */
export function declaredSize(header: string | string[] | undefined): number | undefined {
  const text = Array.isArray(header) ? header[0] : header;
  if (typeof text !== 'string' || !/^\d{1,15}$/.test(text.trim())) return undefined;
  const bytes = Number(text.trim());
  return bytes > 0 ? bytes : undefined;
}

const megabytes = (bytes: number) => Math.max(1, Math.floor(bytes / 1_048_576));

/** In the words of a person: why a video of this size is not taken. */
export function roomWords(room: Extract<Room, { fits: false }>, sizeBytes: number): string {
  return room.ever
    ? `This video is about ${megabytes(sizeBytes)} MB, and this server has room for about ${megabytes(room.availableBytes)} MB right now, because the disk is in use by other videos. Please try again in a few minutes.`
    : `This video is about ${megabytes(sizeBytes)} MB, which is more than this server can take: the most it has room for is about ${megabytes(room.capacityBytes)} MB. Please upload a smaller video.`;
}

/** What the upload page says when the room is less than the limit it names: the most a video can be right now. */
export function roomLineWords(availableBytes: number): string {
  return availableBytes < 1_048_576 ? 'There is no room for a video right now: the disk of this server is in use by the videos it is working on.'
    : `There is room for a video of up to about ${megabytes(availableBytes)} MB right now: the disk of this server is shared with the videos it is working on.`;
}

/** For the log: what the disk has. */
export function describeDisk(space: DiskSpace, reserveBytes: number): string {
  const mebibytes = (bytes: number) => `${Math.round(bytes / 1_048_576)} MiB`;
  return `The disk the uploads go to has ${mebibytes(space.freeBytes)} free of ${mebibytes(space.totalBytes)}; a video is taken only if it fits with ${mebibytes(reserveBytes)} to spare, which is kept for the sound and the clips made from it`;
}
