import { resolve } from 'node:path';
import { z } from 'zod';

/** A true/false switch read from the environment. Anything that is not a clear yes or no is rejected so a typo in a safety flag fails loudly at startup instead of silently turning the protection off. Unset or empty means `defaultValue`. */
const envFlag = (defaultValue: boolean) => z.string().default(String(defaultValue)).transform((value) => value.trim().toLowerCase() || String(defaultValue)).pipe(z.enum(['true', 'false', '1', '0', 'yes', 'no', 'on', 'off'])).transform((value) => ['true', '1', 'yes', 'on'].includes(value));

/** A switch with a third answer: `auto` (which is also what an empty value means), true or false. Anything else is rejected, like in `envFlag`. */
const envFlagOrAuto = z.string().default('auto').transform((value) => value.trim().toLowerCase() || 'auto').pipe(z.enum(['auto', 'true', 'false', '1', '0', 'yes', 'no', 'on', 'off'])).transform((value): 'auto' | boolean => (value === 'auto' ? 'auto' : ['true', '1', 'yes', 'on'].includes(value)));

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3001),
  HOST: z.string().default('0.0.0.0'),
  // Local default matches the throwaway Postgres instance used for local dev/tests.
  // Render sets the real Neon connection string via this same env var.
  DATABASE_URL: z.string().default('postgresql://postgres:localtest@localhost:5432/studio_local_test'),
  UPLOAD_DIR: z.string().default('./uploads'),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(2_147_483_648),
  // An upload that stops arriving (a phone out of range, a connection that died) is let go of after this many milliseconds of silence, and what had come of it is thrown away.
  // It is a limit on silence, not on duration: an upload that is slow but keeps arriving is never cut off, however long it takes (see http-limits.ts).
  UPLOAD_IDLE_TIMEOUT_MS: z.coerce.number().int().min(100).default(120_000),
  // Room on the disk that is kept free for what is made from a video (its sound, its clips) and for the work on the other videos: a video is taken only if it fits with this much to spare.
  DISK_RESERVE_BYTES: z.coerce.number().int().min(0).default(268_435_456),
  FFMPEG_PATH: z.string().default('ffmpeg'),
  FFPROBE_PATH: z.string().default('ffprobe'),
  TEMP_DIR: z.string().default('./tmp'),
  OUTPUT_DIR: z.string().default('./outputs'),
  // All four optional: when unset, generated clips stay local-disk-only (fine for local
  // dev/tests). Render always sets these so real uploads/clips survive restarts.
  R2_ACCOUNT_ID: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  // When on, the server refuses to start unless all four R2 settings are present, instead of
  // quietly falling back to the local disk (which Render wipes on every restart).
  REQUIRE_DURABLE_STORAGE: envFlag(false),
  // How many jobs may be in their CPU/memory-heavy stages (transcription, rendering) at once.
  // The 512 MB free instance can only afford one.
  JOB_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
  // How many videos may wait for their turn (or be getting ready for it) behind the ones being worked on. A video that arrives when that many already wait is
  // turned away at once, with a time to try again, instead of piling up on a small disk. 0 = no limit.
  JOB_QUEUE_LIMIT: z.coerce.number().int().min(0).default(5),
  // A job is started at most this many times in total (the first run included); after that it is
  // failed for good, so a video that crashes the server cannot cause an endless crash loop.
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  // A running job refreshes its database row every JOB_HEARTBEAT_SECONDS; a queued/processing job
  // untouched for JOB_STALE_AFTER_SECONDS belongs to a process that died and is resumed or failed.
  JOB_STALE_AFTER_SECONDS: z.coerce.number().int().min(2).default(60),
  JOB_HEARTBEAT_SECONDS: z.coerce.number().int().min(1).default(15),
  // Render sets this by itself to the service's public address. While a job runs or an upload arrives, the
  // server requests its own /api/health at that address so a free instance is not spun down (killing the job)
  // for lack of visitors. Unset everywhere else (local development, tests), which switches this off.
  // A missing or malformed value is treated as "not set": a nicety like this must never stop the server from starting.
  RENDER_EXTERNAL_URL: z.string().url().optional().catch(undefined),
  KEEP_AWAKE_WHILE_PROCESSING: envFlag(true),
  // Whether clips may follow a face (the "Follow a face" choice on the upload page). It looks at a few small pictures per second of each
  // clip, which costs some CPU time; switch it off here if a small server cannot afford that. Off: the choice is not offered and clips are cut from the middle.
  FACE_FRAMING_ENABLED: envFlag(true),
  // Whether the server checks, once after it starts and when it has nothing else to do, that FFmpeg, the caption font and whisper.cpp
  // really work on this machine (see toolchain.ts). It makes a few tiny clips, which takes a couple of seconds on a normal machine.
  TOOLCHAIN_CHECK_ENABLED: envFlag(true),
  // true = the start-up check also lets whisper.cpp listen to a short recording of speech and renders a few seconds at the size of real clips, to learn what this machine really does.
  TOOLCHAIN_REAL_SAMPLES: envFlag(true),
  /** One shared code that everybody must give to use the service. Unset (or blank) means the service is open. Never shown or logged. */
  // Setting ADMIN_CODE turns on paid codes: a video is taken only with a customer code that has minutes left; codes are made at /admin.
  ADMIN_CODE: z.string().optional().transform((value) => value?.trim() || undefined).refine((value) => value === undefined || value.length >= 12, { message: 'must be at least 12 characters long' }),
  // Shown to people who need a code: how to get one (an e-mail address, a page, a handle).
  CODE_CONTACT: z.string().optional().transform((value) => value?.trim() || undefined).refine((value) => value === undefined || value.length <= 200, { message: 'must be at most 200 characters long' }),
  ACCESS_CODE: z.string().optional().transform((value) => value?.trim() || undefined).refine((value) => value === undefined || value.length >= 8, { message: 'must be at least 8 characters long' }),
  CLIP_MAX_CANDIDATES: z.coerce.number().int().positive().default(3),
  CLIP_VIDEO_CODEC: z.string().default('libx264'),
  CLIP_AUDIO_CODEC: z.string().default('aac'),
  CLIP_CRF: z.coerce.number().int().min(0).max(51).default(23),
  CLIP_PRESET: z.string().default('veryfast'),
  // How many threads FFmpeg may use when it makes a clip or looks for faces. 0 = automatic, as for WHISPER_THREADS.
  CLIP_THREADS: z.coerce.number().int().min(0).max(64).default(0),
  // Whether the colours of an HDR video (what an iPhone records by default) are converted to those of an ordinary picture, so that the clips look as they did
  // on the phone. Needs the zscale and tonemap filters of FFmpeg (the server tries them once at start-up and says so in the log) and about 90 MiB of memory more
  // for every clip. `auto`, the default, converts where the machine has the memory for it (see decideToneMapping in hdr.ts); true converts wherever FFmpeg can; false
  // never. Without the conversion clips are still made as ordinary 8-bit pictures that play everywhere, but HDR colours look flat.
  CLIP_TONE_MAP_HDR: envFlagOrAuto,
  CLIP_VERTICAL_WIDTH: z.coerce.number().int().positive().default(1080),
  CLIP_VERTICAL_HEIGHT: z.coerce.number().int().positive().default(1920),
  TRANSCRIPTION_ENGINE: z.enum(['whisper_cpp', 'openai_compatible']).default('whisper_cpp'),
  // Render builds .render at the repository root, while the API starts from apps/api.
  WHISPER_CPP_PATH: z.string().default('../../.render/whisper-cli'),
  WHISPER_MODEL_PATH: z.string().default('../../.render/ggml-base.en.bin'),
  TRANSCRIPTION_LANGUAGE: z.string().min(2).max(12).default('en'),
  TRANSCRIPTION_TIMEOUT_MS: z.coerce.number().int().positive().default(3_600_000),
  // How many threads whisper.cpp may use. 0 = automatic: as many as the share of a processor the container may use allows (see machine.ts; on a
  // machine that is not a container, whisper.cpp chooses). More threads than the share only wait for each other, and cost memory.
  WHISPER_THREADS: z.coerce.number().int().min(0).max(64).default(0),
  // How many days the transcript of a sound is kept after it was last used, so the same video uploaded again (to try other choices) or a job
  // started over after a restart does not have its speech recognised twice. 0 keeps nothing.
  TRANSCRIPT_CACHE_DAYS: z.coerce.number().int().min(0).max(365).default(30),
  // How many days the clips of a job are kept after the job finished; then the job is deleted with its clips, its transcript and everything stored for it.
  // 0 (the default) keeps them until a person deletes them. Setting it deletes at once every job that is already older than that.
  CLIP_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(0),
  // Only used when TRANSCRIPTION_ENGINE=openai_compatible (a hosted service that speaks the OpenAI audio/transcriptions protocol).
  TRANSCRIPTION_API_URL: z.string().url().optional(),
  TRANSCRIPTION_API_KEY: z.string().optional(),
  TRANSCRIPTION_API_MODEL: z.string().min(1).default('whisper-1'),
  TRANSCRIPTION_API_TIMEOUT_MS: z.coerce.number().int().min(5_000).default(300_000),
  TRANSCRIPTION_CHUNK_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  TRANSCRIPTION_API_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(3),
  HIGHLIGHT_MIN_DURATION_SECONDS: z.coerce.number().positive().default(20),
  HIGHLIGHT_MAX_DURATION_SECONDS: z.coerce.number().positive().default(60),
  HIGHLIGHT_MAX_CANDIDATES: z.coerce.number().int().positive().default(5),
  HIGHLIGHT_OVERLAP_THRESHOLD: z.coerce.number().min(0).max(1).default(0.3),
  HIGHLIGHT_WEIGHT_DENSITY: z.coerce.number().min(0).default(0.25),
  HIGHLIGHT_WEIGHT_EMPHASIS: z.coerce.number().min(0).default(0.2),
  HIGHLIGHT_WEIGHT_QUESTION: z.coerce.number().min(0).default(0.1),
  HIGHLIGHT_WEIGHT_NUMBER: z.coerce.number().min(0).default(0.1),
  HIGHLIGHT_WEIGHT_CONTRAST: z.coerce.number().min(0).default(0.15),
  HIGHLIGHT_WEIGHT_HOOK: z.coerce.number().min(0).default(0.1),
  HIGHLIGHT_WEIGHT_COMPLETENESS: z.coerce.number().min(0).default(0.1),
  HIGHLIGHT_WEIGHT_STANDALONE: z.coerce.number().min(0).default(0.1),
  HIGHLIGHT_WEIGHT_CONTINUITY: z.coerce.number().min(0).default(0.1),
  HIGHLIGHT_WEIGHT_LENGTH: z.coerce.number().min(0).default(0.1),
  CORS_ORIGIN: z.string().url().default('http://localhost:5173'),
  COBALT_API_URL: z.string().url().optional(),
  COBALT_API_KEY: z.string().optional(),
  YOUTUBE_DOWNLOAD_TIMEOUT_MS: z.coerce.number().int().positive().default(1_200_000)
});

export type AppConfig = ReturnType<typeof loadConfig>;
export function loadConfig(env = process.env) {
  const value = schema.parse(env);
  if (value.HIGHLIGHT_MIN_DURATION_SECONDS > value.HIGHLIGHT_MAX_DURATION_SECONDS) throw new Error('HIGHLIGHT_MIN_DURATION_SECONDS must not exceed HIGHLIGHT_MAX_DURATION_SECONDS.');
  if (value.CLIP_VERTICAL_WIDTH / value.CLIP_VERTICAL_HEIGHT !== 9 / 16) throw new Error('CLIP_VERTICAL_WIDTH and CLIP_VERTICAL_HEIGHT must preserve a 9:16 aspect ratio.');
  if (value.TRANSCRIPTION_ENGINE === 'openai_compatible' && (!value.TRANSCRIPTION_API_URL?.trim() || !value.TRANSCRIPTION_API_KEY?.trim())) throw new Error('TRANSCRIPTION_ENGINE=openai_compatible needs TRANSCRIPTION_API_URL and TRANSCRIPTION_API_KEY.');
  if (value.JOB_HEARTBEAT_SECONDS * 2 > value.JOB_STALE_AFTER_SECONDS) throw new Error('JOB_HEARTBEAT_SECONDS must be at most half of JOB_STALE_AFTER_SECONDS, otherwise a healthy job could be mistaken for an abandoned one.');
  return { ...value, UPLOAD_DIR: resolve(value.UPLOAD_DIR), TEMP_DIR: resolve(value.TEMP_DIR), OUTPUT_DIR: resolve(value.OUTPUT_DIR), WHISPER_MODEL_PATH: resolve(value.WHISPER_MODEL_PATH), WHISPER_CPP_PATH: resolve(value.WHISPER_CPP_PATH) };
}
