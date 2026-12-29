# Short-Form Video Studio

Turns a long video into short clips with captions, vertical (9:16) unless another shape is chosen. Upload a video, and the service finds the most promising
passages from the speech in it, cuts them out, reframes them to the chosen shape and burns the captions in.

The pipeline is deliberately plain and inspectable: **no proprietary AI API, no invented output.** Speech recognition is a
local `whisper.cpp` model, highlight ranking is a deterministic scoring function over the transcript, and every clip is a
real FFmpeg render of a real time range of the uploaded video. If a stage cannot do its job, the job fails with the reason.

## How a video travels through the system

```
upload ─► job row (Postgres) ─► video copied to Cloudflare R2 ─► ffprobe ─► audio extraction ─► whisper.cpp transcript (or the one kept from the same sound)
      ─► highlight ranking ─► (optional: look for a face to follow) ─► FFmpeg render (crop to the chosen shape + burned-in captions) ─► clips uploaded to R2 ─► download link
```

| Piece | What it is |
| --- | --- |
| API | Express + TypeScript (`apps/api`). One process receives uploads **and** runs the jobs. |
| Database | PostgreSQL (Neon in production): jobs, transcripts, highlight candidates, clips. |
| File storage | Cloudflare R2 (S3 API). The uploaded video is kept there while a job is unfinished; finished clips are served from there through short-lived signed links. |
| Speech | `whisper.cpp` on the CPU (`ggml-base.en`, English). |
| Video | `ffprobe` / `ffmpeg`. |
| Pages | The service serves small phone-friendly pages itself, with no JavaScript: `/` (what the service does), `/privacy`, `/terms`, `/upload` (upload form with a few options; `/test-upload` still works) and `/jobs/<id>` (a progress bar and a red "Stop this video" link while the job runs; the clips playable on the page, each with a download button, once it is done). An upload leads straight to its `/jobs/<id>` page. `apps/web` is a separate React client that is **not** part of the current deployment. |

## Durability and recovery

The free hosting tier this project runs on restarts, redeploys and sleeps, and its disk is wiped every time. Nothing about a
job is allowed to depend on the process or its disk surviving:

1. **The upload is copied to R2 first.** Right after the upload is accepted the video is copied to `sources/<job id>/` in the
   bucket and the copy is verified with a `HEAD` request (stored size must equal the sent size; the transfer is retried up to
   three times). Only then is any CPU spent on it. If the copy cannot be made the job fails immediately and says so. Every call
   to R2 is abandoned after 15 seconds without a connection or 60 seconds of complete silence (the limit is on silence, not on
   duration, so a slow but live transfer of a big video is never cut off); without that, a connection that stalls would leave a
   job waiting for ever while its heartbeat made it look alive. Calls are retried, so against an R2 that accepts connections but
   never answers, an upload or a delete gives up after roughly three minutes and a download after roughly nine (the number of
   attempts was measured; the times follow from the limits): a slow, honest failure, never an endless wait.
2. **Running jobs prove they are alive.** Every running job refreshes its database row every `JOB_HEARTBEAT_SECONDS`.
3. **Interrupted jobs are found and resumed.** When the server starts, and afterwards for as long as the process lives (every
   half of `JOB_STALE_AFTER_SECONDS` while some unfinished job still looks like it belongs to another live server, for example
   during a zero-downtime redeploy; otherwise every three times `JOB_STALE_AFTER_SECONDS`, which also catches a job that the old
   server accepted after the new one had done its start-up check and was then shut down), it looks for queued/processing jobs
   that nothing has touched for `JOB_STALE_AFTER_SECONDS`. For each one:
   - started `JOB_MAX_ATTEMPTS` times already → failed for good with an honest message (a video that crashes the server must
     not cause an endless crash loop);
   - its video never reached R2 and is not on this disk → failed with an honest message ("please upload again");
   - otherwise it is taken over with a single atomic database update (two servers can never both take it), the video is
     restored from R2 (size-checked; a transfer that breaks is retried up to three times), clips left by the interrupted
     attempt are discarded, and processing starts again from the beginning. If R2 cannot be read at that moment the job is
     **not** failed (that would delete the only copy of the customer's video for a problem that probably passes): the attempt
     is abandoned like one whose server died, the job shows the stage `waiting_to_retry`, and it is tried again a little later,
     within the same `JOB_MAX_ATTEMPTS`. Only an object that R2 says is gone fails the job.
4. **Nothing is kept longer than needed.** When a job ends, either way, its stored source video is deleted from R2 and the
   local scratch copies are removed. If the process died or R2 failed at exactly that moment, the next recovery pass deletes
   the leftover. The local copy of a video that is *not* yet safe in R2 is never deleted while its job may still be resumed.
5. **Startup tells the truth about storage.** On boot the server writes a test object to R2, reads it back and deletes it, then
   logs `Durable storage self-test passed` (or a loud error). `GET /api/health` reports the result. With
   `REQUIRE_DURABLE_STORAGE=true` the server refuses to start at all when any R2 setting is missing, instead of quietly falling
   back to the local disk.
6. **Start-up never waits long for R2.** Resuming a job needs only the database; deleting the stored videos of jobs that were
   given up on or had already finished comes afterwards and is the one step that talks to R2. Start-up waits for it for at most
   30 seconds, then logs a warning and opens the server while the clean-up carries on in the background. A slow or silent R2
   can delay a clean-up, but not the opening of the server (a host treats a server that does not open as a failed start) and not
   the resuming of other jobs.
7. **The database is expected to fail too.** The start-up schema check takes no lock on the tables when they are already up to
   date (tested against the lock every open write holds), so a new server starting during a zero-downtime deploy does not queue
   behind the old server's open transactions; and a connection that the database cuts in the middle of a transaction fails
   that one request instead of ending the process.

Job stages you can see on the status page: `preparing_source`, `saving_source`, `restoring_source`, `waiting_for_capacity`,
`waiting_to_retry`, `probing_video`, `extracting_audio`, `transcribing`, `detecting_highlights`, `extracting_clips`, `clip_extraction_complete`.

### Honest limits of this design

- **A sleeping free instance does not process anything.** Render's free web services spin down after about 15 minutes without
  inbound traffic and kill whatever is running. Two things try to prevent that while there is work: the job page refreshes
  itself every 5 seconds (but a locked phone stops it), and the server itself requests its own `/api/health` at its public
  address (`RENDER_EXTERNAL_URL`, which Render provides) every 4 minutes **only while a job is being processed or an upload is
  arriving**, and stops when the work is done (`KEEP_AWAKE_WHILE_PROCESSING=false` switches it off). That an idle free instance
  really does fall asleep is confirmed by Render's own logs of this service (after each deploy they stop about 15 minutes later,
  with no failure in between, although Render's health check runs every few seconds). Render does not document whether a request
  a service makes to itself counts as inbound traffic, so **whether the keep-awake request really prevents the spin-down has to be
  measured on the live service and has not been**. If it does not work, nothing is lost: the job is resumed from R2 the next time
  anything wakes the service. A paid instance removes the limit for certain.
- **The first moments of an upload are not covered.** The copy to R2 starts right after the upload is accepted and takes time
  proportional to the file size. If the server dies in that window the video exists only on the dying disk, so the job is
  failed with a clear "please upload again" message instead of being resumed.
- **Single instance.** Jobs run inside the API process. `JOB_CONCURRENCY` (default 1) limits how many are in the heavy
  stages at once; a 512 MB instance cannot afford more. `JOB_QUEUE_LIMIT` (default 5) limits how many may wait, so that a small disk does not fill with
  uploads (see [How long a video takes, and saying no early](#how-long-a-video-takes-and-saying-no-early)).
- **Times are estimates, and some are not told at all.** What a video should take is worked out from what this server's own finished videos took, so nothing is told for
  listening (and no video is turned away for its length) until three videos of 30 seconds or more have been finished; and it can be off by a good margin.
- **A stalled heartbeat is treated as death.** If a live process stopped refreshing its jobs for longer than
  `JOB_STALE_AFTER_SECONDS` (say, a long database outage) another process may take the job over while the first still works on
  it. There is no fencing between them.
- **A resumed job starts again from the beginning.** Clips made by an interrupted attempt are thrown away rather than reused:
  that is simpler and cannot mix the output of two attempts, at the price of repeating work after every interruption. The
  transcript is the exception: listening takes time in proportion to the whole video, however little of it ends up in clips, and
  the transcript is kept as soon as it exists, so what a restart repeats is the rendering, not the listening (see
  [Not listening twice](#not-listening-twice); this holds for engines that can be cached and while `TRANSCRIPT_CACHE_DAYS` is above 0).
- **A database that goes silent is not timed out.** node-postgres has no default timeout for connections or queries and none is
  configured here. A connection the database *closes* is handled (see point 7 above); one that is accepted and then never
  answered would stall the request or job that uses it.
- **Clips are kept until a person deletes them, unless `CLIP_RETENTION_DAYS` is set.** Source videos are removed after their job;
  generated clips stay in R2 until the job is deleted (the button on its page, or `DELETE /api/jobs/:id`) or, when
  `CLIP_RETENTION_DAYS` is above 0, until the job is that old. See [Keeping and deleting clips](#keeping-and-deleting-clips). A lifecycle
  rule on the bucket is not needed and would leave the database pointing at clips that are gone.
- **A stop is quick for what runs, not for a transfer that is under way, and a few moments are not covered.** A video can be
  stopped while it is worked on: the programs are killed and the job's work is thrown away (see [Stopping a video](#stopping-a-video)).
  A transfer to or from storage is never broken off halfway, so on a very slow link a stop can take as long as the transfer in
  progress; a stop that arrives in the last instant lets the job finish; one that arrives while the job is going back to wait for
  storage, or while the database is down, can be lost. Whether the real whisper.cpp on the free instance ends as quickly as the
  stand-in programs of the tests has not been seen.

### What the free instance has actually done

One real video, uploaded from a phone on 15 October 2026: 45 seconds, 1080×1920, 28.1 MB. It reached R2 within seconds and went
from the saved upload to the finished clip (one highlight, one clip) in 10 minutes 51 seconds, about 14 times the length of the
video. Render's metrics for that run: the CPU was at or close to its limit for ten minutes in a row (every minute averaged 0.13–0.15 of
the 0.15 limit, while Render's documentation lists the free plan as 0.1 CPU), and memory peaked at about 475 MiB of the 512 MiB
limit (93%). Memory was about 80 MB before the job and about 187 MB for the 15 minutes after it, so it did not return to its
starting level; whether a second job right after the first still fits has not been tested.

This is one sample, not a benchmark, and it was a short video: longer, larger or higher-resolution videos, and back-to-back jobs,
have not been tried. It is also the time of the whole job. The stages were not timed one by one when it was measured (that came
later), so how much of the ten minutes was listening to the speech and how much was making the clip was not measured, and the start-up
samples cannot settle it: whisper.cpp always works on windows of 30 seconds, so the 11-second recording costs about what each 30 seconds
of a video cost (a 45-second video is two windows), not what 11 seconds would cost at a steady rate. What a job really spends in each
stage is shown on its page (see "Progress and timings"); one real job on the current version will answer it. What the job does show is
that the free instance is good for demonstrations with short videos and not for customers. Render's documentation (October 2026) lists these web service sizes: Starter 0.5 CPU / 512 MB, Standard 1 CPU / 2 GB,
Pro 2 CPU / 4 GB. Starter has the same memory as the free plan, so it would not relieve the memory pressure; prices are on
render.com/pricing.

The start-up check of the video tools (see "Start-up check of the video tools") ran on the live service on 24 October 2026 and passed all
eleven of its checks in 19.2 seconds: FFmpeg and ffprobe `5.1.9-0+deb12u1` (the host is Debian 12), the `libx264` and `aac` encoders, all
six filters, the bundled caption font actually in use (not one installed on the server), whisper.cpp with a 57 MB model, and tiny real
clips showing that captions are drawn (160 bright points), that the whole-picture layout shows the whole picture, that the crop window
moves, and that the face follower follows the portrait of the test video across the picture (seen in 100% of the moments checked). That
shows the tools the clips need exist and behave on that host, on three-second test clips. It says nothing about how fast a customer's
video is made there (see above).

The same check, now with the real samples, ran on 27 October 2026 and passed all 14 of its checks in 190.5 seconds (more than two minutes
of it spent on whisper.cpp listening twice to the 11-second recording that comes with the program, with its own choice of threads and with
one). It showed on the live host, for the first time, that the real whisper.cpp's output is read correctly: 22 words, each with its
time, 100% of the words said. The machine it reported: 0.15 of one processor, 512 MiB. The speeds, and what they led to, are under
[Threads on a small machine](#threads-on-a-small-machine).

## Prerequisites

- Node.js **22+**.
- PostgreSQL reachable through `DATABASE_URL` (the default points at a local instance on `localhost:5432`).
- FFmpeg, including `ffprobe`, on `PATH` (`sudo apt-get install ffmpeg`, or `brew install ffmpeg`). CI runs the whole test suite on
  FFmpeg 5.1 (a Debian 12 container, the version Render's server has), 6.1 and 8.
- A [whisper.cpp](https://github.com/ggml-org/whisper.cpp) `whisper-cli` executable and a GGML model such as `ggml-base.en.bin`
  (`npm run setup:whisper` builds both into `.render/`, which is where the defaults look).
- Cloudflare R2 credentials are optional for local development (see below) and required in production.

## Run locally

```bash
npm install
cp .env.example .env     # then edit it
set -a; . ./.env; set +a # the server reads real environment variables; it does not load .env by itself
npm run dev
```

The API listens on `http://localhost:3001`; open `/upload` to upload a video. Without R2 settings the server starts in a
clearly labelled **local-only** mode (`/api/health` says `"backend": "local-only"` and the log carries a warning): videos and
clips stay on the local disk and are lost if that disk is.

Production build: `npm run build` (compiles whisper.cpp, then the apps), then `npm run start --workspace=@studio/api`.

## Tests

```bash
npm test      # needs PostgreSQL (DATABASE_URL) and ffmpeg
npm run check # type check
```

The suite includes end-to-end tests that boot the real application and talk to it over HTTP with a real Postgres database,
real multipart uploads and real FFmpeg/ffprobe; only R2 (kept in memory) and speech recognition (fixed text) are replaced.
They cover: upload → durable copy → clips → signed download; a server killed in the middle of a job and replaced by a fresh
one with an empty disk, which finishes the job from R2; uploads abandoned halfway; uploads above the old 20 MB cap;
refusing to start without R2 when `REQUIRE_DURABLE_STORAGE` is on; the keep-awake request being made while a job runs or an
upload arrives and not otherwise; a server that still opens, and still resumes other jobs, when R2 has stopped answering during
start-up; the real AWS SDK giving up on a server that accepts a connection and never answers (with the short limits the tests
use and with the 6 s-and-over route production uses); the database cutting a connection in the middle of a transaction.
`large-files.test.ts` sends a big video (192 MiB by default, any size with `LARGE_FILE_MB`) through the real R2 client to an S3 server of its own that
speaks the way the real client does, and through the whole application, and measures by how much the process grows (see [Big videos](#big-videos)).
CI runs the whole suite on every push and pull request.
The face-following tests run the real detector and the real FFmpeg on videos made from one test photograph
(`apps/api/test-assets`, with where it comes from).
What the tests do **not** cover: the real R2 service (checked by the startup self-test instead), real whisper.cpp output (the
start-up sample reads it on the live host and says in the log whether it came out right),
large (hundreds of MB) videos on a 512 MB instance (the memory of the process was measured only on a development machine, see [Big videos](#big-videos)), whether Render really counts the keep-awake request as traffic, and face
following on recordings of real people.

## Configuration

All configuration comes from environment variables; see [`.env.example`](.env.example). Defaults are in `apps/api/src/config.ts`.

| Variable | Purpose |
| --- | --- |
| `PORT`, `HOST` | API listener. |
| `DATABASE_URL` | PostgreSQL connection string. |
| `R2_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Cloudflare R2 (durable storage). All four must be set to enable it. |
| `REQUIRE_DURABLE_STORAGE` | `true` makes startup fail when any R2 setting is missing. Anything other than a clear yes/no is rejected. Default `false`. |
| `JOB_CONCURRENCY` | Jobs allowed in the CPU/memory-heavy stages at once (1–8, default 1). |
| `JOB_QUEUE_LIMIT` | How many videos may wait for their turn (or be getting ready for it) behind those being worked on; a video that arrives when that many already wait is turned away at once with `503` `SERVER_BUSY` and a `Retry-After`. `0` means no limit (default 5). See [How long a video takes, and saying no early](#how-long-a-video-takes-and-saying-no-early). |
| `JOB_MAX_ATTEMPTS` | Times a job may be started in total, the first run included (1–10, default 3). |
| `JOB_STALE_AFTER_SECONDS`, `JOB_HEARTBEAT_SECONDS` | A job untouched for the first value is considered abandoned (default 60); live jobs refresh every second value (default 15, must be at most half of the first). |
| `KEEP_AWAKE_WHILE_PROCESSING` | `false` stops the server from requesting its own `/api/health` while work is in progress (default `true`; only active when `RENDER_EXTERNAL_URL` is set). Anything other than a clear yes/no is rejected. |
| `RENDER_EXTERNAL_URL` | Set by Render itself to the service's public address; not something to configure by hand. A missing or malformed value just disables the keep-awake request. |
| `UPLOAD_DIR`, `TEMP_DIR`, `OUTPUT_DIR` | Local scratch directories (uploads, per-job audio/whisper output, rendered clips). |
| `MAX_UPLOAD_BYTES` | Largest accepted upload (default 2 GiB). The upload page states the limit. |
| `UPLOAD_IDLE_TIMEOUT_MS` | How long an upload may go quiet (no byte arriving) before the connection is closed and what had come is thrown away (default 120000, at least 100). A limit on silence, not on duration: a slow upload that keeps arriving is never cut off. See [Big videos](#big-videos). |
| `DISK_RESERVE_BYTES` | Room on the disk kept free for what is made from a video (its sound, its clips) and for the work on the other videos (default 268435456, 256 MiB). A video is taken only if it fits on the disk with this much to spare. See [Big videos](#big-videos). |
| `FFMPEG_PATH`, `FFPROBE_PATH` | Binary locations when not on `PATH`. |
| `WHISPER_CPP_PATH`, `WHISPER_MODEL_PATH`, `TRANSCRIPTION_LANGUAGE`, `TRANSCRIPTION_TIMEOUT_MS` | whisper.cpp command, model, language code (default `en`) and time limit. |
| `WHISPER_THREADS` | How many threads whisper.cpp is started with (`-t`; 0–64). `0`, the default, is automatic: on a machine that may use only a share of its processors (a container, such as Render's instances) as many as that share allows, rounded to a whole number, at least 1 and at most 4; on a machine with no such limit the choice is left to whisper.cpp. See [Threads on a small machine](#threads-on-a-small-machine). |
| `CLIP_THREADS` | The same for FFmpeg when it makes a clip or looks for a face to follow (`-threads` for decoding and encoding, `-filter_threads` for the filters; 0–64, default `0` = automatic: as many as the share allows, at least 1 and at most 16; with no limit known FFmpeg chooses). |
| `TRANSCRIPTION_ENGINE` | `whisper_cpp` (default, runs on this machine) or `openai_compatible` (a hosted service, see [Faster speech recognition](#faster-speech-recognition-with-a-hosted-service-optional)). |
| `TRANSCRIPTION_API_URL`, `TRANSCRIPTION_API_KEY`, `TRANSCRIPTION_API_MODEL` | Only for `openai_compatible`: the service's base address (ending in `/v1`), its key (never logged, never shown in a message) and the model (default `whisper-1`). The address and key are required when that engine is chosen. |
| `TRANSCRIPTION_CHUNK_SECONDS`, `TRANSCRIPTION_API_CONCURRENCY`, `TRANSCRIPTION_API_TIMEOUT_MS` | Only for `openai_compatible`: about how many seconds of audio go in one request (default 600), how many requests run at once (default 3) and the time limit of one request (default 300000 ms). |
| `ADMIN_CODE` (at least 12 characters), `CODE_CONTACT` | Off by default. Setting `ADMIN_CODE` turns on [paid codes](#paid-codes-optional); `CODE_CONTACT` is the text that tells people how to get one. |
| `TRANSCRIPT_CACHE_DAYS` | How many days the transcript of a sound is kept after it was last used, so that the same video is not listened to twice (0–365, default 30; `0` keeps nothing and clears what was kept the next time the server starts). See [Not listening twice](#not-listening-twice). |
| `CLIP_RETENTION_DAYS` | How many days after a job has finished the server deletes it with everything made from it: the clips and captions in storage, the transcript and the record (0–3650, default `0` = never: clips stay until a person deletes them). Above 0, every finished job that is already older than that is deleted too, about a minute after the server starts. See [Keeping and deleting clips](#keeping-and-deleting-clips). |
| `CLIP_MAX_CANDIDATES` | Highest-ranked candidates rendered per job (default 3). |
| `CLIP_VERTICAL_WIDTH`, `CLIP_VERTICAL_HEIGHT` | Output size of a vertical clip; must be 9:16 (default 1080×1920). The other shapes are worked out from it (see `aspect` under [Job options](#job-options)). |
| `CLIP_VIDEO_CODEC`, `CLIP_AUDIO_CODEC`, `CLIP_CRF`, `CLIP_PRESET` | FFmpeg encoding (defaults `libx264`, `aac`, 23, `veryfast`). |
| `CLIP_TONE_MAP_HDR` | Whether the colours of an HDR video (an iPhone's, say) are converted to those of an ordinary video when its clip is made 8-bit: `auto` (the default) converts where this machine has at least 1 GiB of memory (the limit of its container, when it has one; a machine whose memory cannot be read is not taken for a small one) and its FFmpeg can (tried once at start-up); `true` converts wherever FFmpeg can, whatever the memory; `false` never converts, and the colours stay as they were. Anything other than one of these (or the usual yes/no spellings) is rejected. See [Clips that play everywhere](#clips-that-play-everywhere). |
| `FACE_FRAMING_ENABLED` | `false` removes the "Follow a face" choice from the upload page and makes every clip be cut from the middle (default `true`; a person still has to choose it per video). Anything other than a clear yes/no is rejected. See [Following a face](#following-a-face-beta-opt-in). |
| `TOOLCHAIN_CHECK_ENABLED` | `false` switches off the start-up check of the video tools (default `true`). See [Start-up check of the video tools](#start-up-check-of-the-video-tools). Anything other than a clear yes/no is rejected. |
| `TOOLCHAIN_REAL_SAMPLES` | `false` leaves the three real samples out of that check: the machine's limits, whisper.cpp listening to a recording of speech, and one clip of the real size made from a busy picture (default `true`; they take minutes on a very small instance, and a job waits while they run). Anything other than a clear yes/no is rejected. |
| `HIGHLIGHT_MIN_DURATION_SECONDS`, `HIGHLIGHT_MAX_DURATION_SECONDS` | Candidate window bounds (20 and 60 s). |
| `HIGHLIGHT_MAX_CANDIDATES`, `HIGHLIGHT_OVERLAP_THRESHOLD` | Ranked candidates kept and overlap suppression threshold (default 0.3: two clips may share at most 30 % of the shorter one, so the clips are different moments). |
| `HIGHLIGHT_WEIGHT_*` | Non-negative scoring weights (density, emphasis, question, number, contrast, hook, completeness, standalone, continuity, length). |
| `COBALT_API_URL`, `COBALT_API_KEY`, `YOUTUBE_DOWNLOAD_TIMEOUT_MS` | Optional YouTube ingestion through a separately hosted [Cobalt](https://github.com/imputnet/cobalt) instance. |
| `CORS_ORIGIN` | Allowed web-client origin. |
| `ACCESS_CODE` | Optional shared access code (at least 8 characters; a shorter one stops the server from starting). When set, everything except `/api/health` asks for it: people type it once on `/login` and get a 30-day cookie, programs send it as `Authorization: Bearer <code>`. Unset or blank means open to anyone, as before. See [The access code](#the-access-code-optional). |

## API

- `POST /api/jobs` — multipart request with one `video` field and, optionally, the job options below. Returns `202` with the job. An option that is not allowed is refused with `400` (`INVALID_OPTIONS`) before anything is stored.
- `POST /api/youtube` — JSON `{ "url": "<YouTube URL>" }` (the job options below can be added); only available when `COBALT_API_URL` is configured.
  Both can be turned away at once, as `{ "error": { "code", "message" } }`: `422` `VIDEO_TOO_LONG` (this server could not listen to it in the time allowed; trying later does not help) and `503` `SERVER_BUSY` (as many videos already wait as `JOB_QUEUE_LIMIT` allows; `Retry-After` says when to try again). See [How long a video takes, and saying no early](#how-long-a-video-takes-and-saying-no-early).
- `GET /api/queue` — how busy the server is: `{ running, waiting, places, queueLimit, full }` and, when they can be told, `newVideoStartsInSeconds`, `longestVideoSeconds` and `basis` (what the figures rest on). Estimates.
- `GET /api/jobs/:id` — the job (`status`, `stage`, `progress`, `stageTimings`, `options`, `attempts`, `errorMessage`, …) and its clips; for a video that waits or is being worked on also an `estimate` (`ahead`, `startsInSeconds`, `finishesInSeconds`, `basis`: only what can be told). The internal storage location is never exposed.
- `GET /api/jobs/:id/transcript` — timestamped transcript segments.
- `GET /api/jobs/:id/highlights` — ranked highlight candidates with their scoring signals.
- `GET /api/jobs/:jobId/clips/:clipId` — redirects to a short-lived signed R2 link (add `?download=1` to force a download). In local-only mode the file is streamed from disk.
- `DELETE /api/jobs/:id` — deletes a job that is finished or failed with its clips, captions, transcript and record: `204` when it is done; `404` `JOB_NOT_FOUND` when there is no such job (a second request for the same job gets this too); `409` `JOB_NOT_FINISHED` while the video is still being processed; `503` `DELETE_FAILED` when storage would not delete a file (nothing was removed, ask again). See [Keeping and deleting clips](#keeping-and-deleting-clips).
- `POST /api/jobs/:id/stop` — stops a job that is being worked on: `202` `{ "stopping": true }` when it is being stopped (asking again while it is under way gives the same answer); `404` `JOB_NOT_FOUND`; `409` `JOB_ALREADY_OVER` when the job is finished or failed already; `409` `JOB_NOT_RUNNING` when this server is not working on it at this moment (it is waiting to start again after a restart, or another process has it: try again in a minute). The job then ends as `failed` in the stage `stopped`. See [Stopping a video](#stopping-a-video).
- `GET /api/health` — `{ status, service, storage: { backend: "r2" | "local-only", selfTest, checkedAt }, access: { codeRequired }, toolchain: { state, checkedAt, failed } }`. Always open, even when an access code is set. `toolchain` is the result of the [start-up check of the video tools](#start-up-check-of-the-video-tools): `state` is `pending`, `running`, `passed`, `failed`, `skipped` or `disabled`, and `failed` names the checks that failed (never versions or paths).
- `GET /login`, `POST /login` (form field `code`, optional `next`), `GET /logout` — the way in when `ACCESS_CODE` is set; without it `/login` just sends the person on. With a code set, every other route answers `401` `ACCESS_CODE_REQUIRED` (under `/api/`) or sends the browser to `/login` until the code is given.
- `GET /`, `GET /privacy`, `GET /terms`, `GET /upload`, `POST /upload` (also at `/test-upload`), `GET /jobs/:id`, `GET /jobs/:id/delete`, `POST /jobs/:id/delete`, `GET /jobs/:id/stop`, `POST /jobs/:id/stop` — the built-in phone-friendly pages (the last four ask once more and then delete or stop, with a plain form). `GET /` redirects to `/test-upload`.

### Job options

Chosen per upload (the upload page has them under "Options"; a blank choice means "automatic"), stored with the job, so a job that
is resumed after a restart is finished the way it was started.

| Option | Values | Meaning |
| --- | --- | --- |
| `clipCount` | `1`–`5` | At most this many clips (default: `CLIP_MAX_CANDIDATES`). |
| `clipLength` | `auto`, `short` (15–30 s), `medium` (30–60 s), `long` (60–90 s) | Length of each clip (`auto` uses `HIGHLIGHT_MIN/MAX_DURATION_SECONDS`). |
| `aspect` | `vertical`, `portrait`, `square`, `landscape` | The shape of the clips: `vertical` 9:16 (default; Shorts, Reels, TikTok), `portrait` 4:5 and `square` 1:1 (feed posts), `landscape` 16:9 (YouTube). With the default size they are 1080×1920, 1080×1350, 1080×1080 and 1920×1080: every shape has the same short side. The captions are laid out for the shape (lower in the shapes where nothing is drawn over the picture, a little smaller in landscape), a face is followed with a window of the shape's width, and a landscape clip cut from a landscape video keeps all of it (so there is nothing for a face to be followed in). A job stored before shapes existed is vertical. |
| `quality` | `hd`, `standard` | `hd` is the configured clip size of the shape (1080 pixels on its short side by default); `standard` is two thirds of it (720), which renders noticeably faster on a small server. |
| `framing` | `center`, `face`, `fit` | How the picture is placed in the clip. `center` (default): the middle of the picture is cut out. `face`: the window follows a face (beta, see [Following a face](#following-a-face-beta-opt-in)); costs extra processing time. `fit`: nothing is cut off: the whole picture is shown across the width of the clip, over a blurred copy of itself (good for slides, screens and sport). |
| `captionStyle` | `classic`, `highlight`, `pop`, `none` | `classic`: short phrases in white. `highlight`: the same phrases with the word being spoken lit in gold. `pop`: a few big upper-case words at a time, the spoken word lit, popping in. `none`: leave the picture clean. See [Captions](#captions). |
| `captionAccent` | `gold`, `green`, `cyan`, `pink`, `red` | The colour of the word being spoken, in the two styles that light a word (`highlight` and `pop`). Gold is the default and the colour it always had. Plain phrases (`classic`) have no lit word, so the colour changes nothing there. |
| `captionPosition` | `lower`, `middle`, `top` | Where the captions go. `lower` (default) is where they always were: in a vertical clip the bottom of the text is about 70% of the way down, clear of the buttons and titles that Shorts, Reels and TikTok draw over the bottom of the picture (the other shapes put it lower still, as nothing is drawn over them). `middle` is the middle of the picture. `top` leaves about 15% of a vertical clip free above the text (the apps draw there too) and a little less in the other shapes. |
| `captionSize` | `small`, `medium`, `large` | How large the letters are: 0.8, 1 (default, the size they always had) and 1.25 times the usual size. Larger letters fit fewer words on a line, so fewer are shown at once (the groups are kept to about two lines); smaller letters fit more. |

### Progress and timings

`progress` (0–100) follows the real work: whisper.cpp's own percentage (`-pp`) fills the long transcription stage, the clips fill
the last stage one by one. `stageTimings` records how long each stage of the latest attempt took in milliseconds (a stage appears
once it has finished), and the totals are written to the log line that ends every job. On a small server this is how to see
where the time goes before deciding what to speed up. How long a video *should* take, from these timings of the videos that were finished before it, is told on the pages and in the API (see [How long a video takes, and saying no early](#how-long-a-video-takes-and-saying-no-early)).

Accepted extensions: MP4, MOV, MKV, WebM, AVI, M4V. Extension and declared MIME type are checked before a job is created and
`ffprobe` then checks that the file really contains a readable video stream. An upload that is abandoned halfway, or whose job
cannot be created, leaves nothing behind on the disk.

### When a video cannot be processed

What a person reads when something goes wrong (the `errorMessage` of a failed job, on its page and in `GET /api/jobs/:id`, and the
answer to a request that failed) says what is wrong with the video or the request and what to do about it, and nothing about the inside
of the server: no folder, no program name, no exit code, nothing a storage, speech or database service said. What really happened is
in the log (the error itself, with what it was made from, and the stage the job was in), which is where the operator looks.

| What happened | What the person is told |
| --- | --- |
| The video has no sound track at all (found when the video is first looked at, before anything is listened to) | This video has no sound, so there is no speech to write captions from or to choose moments by. Upload a video in which someone is talking. |
| The file is not a video, is damaged or was cut short | This file could not be read as a video. It may be damaged, cut short, or in a format this server does not support. |
| Its sound cannot be read | The sound of this video could not be read. The file may be damaged, or its sound may be in a format this server does not support. |
| Speech recognition passes its time limit (`TRANSCRIPTION_TIMEOUT_MS`) | Listening to the speech took longer than the 60 minutes allowed, so it was stopped. A shorter video will be faster. |
| Speech recognition is killed from outside (on a small server almost always for using too much memory) | The speech recognition was stopped by the server, most likely because it ran out of memory. A shorter video may work. |
| No speech was recognised, or no stretch of it is long enough | No speech was recognised in this video, so there is nothing to base clips on. Try a video in which someone is talking. / No stretch of the speech was long enough to make a clip from. |
| Every clip failed | None of the 3 clips could be made from this video. Please try again, or try another video. (A single clip that fails says "This clip could not be made." and the job goes on with the others.) |
| The upload could not be saved or read back, or its saved copy is gone | The video could not be received properly by the server. Please upload it again. / The saved copy of this video is gone, so processing could not be resumed. Please upload the video again. |
| Anything else that goes wrong | General words that fit the stage the job was in (listening, choosing moments, making the clips), or, for a stage with no words of its own, "This video could not be processed because of a problem on the server. Please try again in a few minutes." |

A request that fails is answered the same way: a file of another type is `400` `INVALID_UPLOAD` with the list of types that are taken
(a file over the limit too, and an upload that cannot be read as one video: a file in a field other than `video`, two videos at once, or a
field with far more in it than any field has, each in the server's own words and not in those of the upload library); a body the server cannot read is `400` `INVALID_REQUEST` (`413` when it is too large) without the words of the
parser; a YouTube address that is not one is `400` `INVALID_YOUTUBE_URL`, and a download the service refused is `502` `DOWNLOAD_FAILED` with
the short reason code the service gave (only when it is a plain code); everything else is `500` `INTERNAL_ERROR` with "Something went wrong on the
server. Please try again in a moment." The upload form shows the same words on a page instead of JSON. Jobs that failed before this was
introduced keep the message they were given then.

What has been tried, and what has not. On the development machine (at that point the whole suite, 422 tests, passed): every message above comes out of a
test that makes the situation happen with real files and the real FFmpeg and ffprobe (a video without sound, a file that is not a video, a
file cut in half, a recording with no picture, a file whose sound comes before its picture), or with a stand-in for a program that fails the
way real ones do (killed from outside, past its time limit, not installed), and the same tests read the page of the job, the answer of the
API and the log: the first two must show no folder, program name, address or password, and the log must have them. The new code was then
broken on purpose in 101 ways (a word changed, a cause dropped, a status wrong, a check moved after the work it should come before), one at
a time, and the tests caught all 101. Not yet tried: these words on the live service with a real failing video (uploading a video with no
sound to the live address shows the first row in one step), and a failure of the real whisper.cpp on the live host.

### Deterministic highlight ranking

The detector makes no semantic, LLM or "AI understanding" claim: every signal is a plain rule over the words and their timing. It
enumerates contiguous timestamped transcript windows within the configured duration bounds and clamps each to the probed video
duration. Windows that end at sentence punctuation (or at the end of the recording) come first. When there are fewer of those than
clips asked for (speech with little punctuation, or a short video) the missing ones are filled in with windows that may start or
end in the middle of a sentence, and each of those says so in its reasons. A video shorter than the shortest clip allowed gets one
clip made of all its speech, and speech with no usable length at all gives a clear error instead of an empty result. A lower-ranked
candidate is dropped if it overlaps an accepted one by at least `HIGHLIGHT_OVERLAP_THRESHOLD` of the shorter of the two, so the
clips are different moments.

The score is a 0–100 weighted average of inspectable signals: transcript word density (normalised at 3 words/second), emphatic
words, question marks, numeric detail, contrast/turning-point words, an opening hook ("Here's why…", "What if…", "3 ways…") in the
first words, sentence-boundary completeness, whether the passage starts cleanly (not with "and so…" or "um"), continuity (pauses
longer than 0.6 s count against it) and a length that suits short video (a little past the middle of the allowed range). Every
candidate stores its signal values, weights, contributions, human-readable reasons and source transcript indexes, and a suggested
**title** that is one of the clip's own sentences (the one that reads most like a headline: a question, a hook, a number, strong
wording), cleaned of spoken filler and shortened; it never invents words. The job page shows each clip's title, score and reasons,
labelled as rule-based. A later ML/LLM ranker can implement the same `HighlightDetector` interface without changing the API or the
rendering stage.

### Clip rendering

For each highest-ranked candidate (up to `CLIP_MAX_CANDIDATES`) FFmpeg cuts the passage with a little room around its speech: 0.25 s
before the first word and 0.4 s after the last, never into the neighbouring words, so neither end is clipped and no sliver of the
word before or after is heard (it uses the timing of every word when the transcript has it, and of the segments when not). The seek
is frame-accurate and placed before the input, so the range does not depend on source keyframes, the clip's own timeline starts at
zero (which is what the captions are counted from), and a clip deep inside a long video does not require decoding everything
before it. FFmpeg then
**scales the picture to fill the shape of the clip (9:16 unless another was chosen) and crops it** (from the centre, or along the path of a face when the person chose `framing: face`),
burns in the captions for the words spoken inside the range (see below), and encodes H.264/AAC with `+faststart` (an ordinary 8-bit picture and one sound of at most two channels whatever the source, see [Clips that play everywhere](#clips-that-play-everywhere)). Without that
choice the crop is fixed to the centre of the frame. With `framing: fit` nothing is cropped: the whole picture is scaled to the
width of the clip and laid over a blurred copy of the same picture that fills the rest of the frame. The copy is made at an eighth
of the size before it is blurred and enlarged, so it costs little, and FFmpeg measures the picture it is given (after turning a phone
video that is stored sideways), so any shape of video, from ultra-wide to taller than the clip, fits. A candidate that fails keeps a failed clip record with its error and
processing continues; the job completes only if at least one clip was made.

### Clips that play everywhere

A clip is worth something only if it plays on the phone of whoever receives it. Left to itself FFmpeg copies into the clip whatever the
camera recorded, and much of it is refused or drawn wrongly by phones, browsers and platforms. These were found by making clips from
such videos and looking at what came out (the first four lines are what the code did before this change):

- **Ten bits per colour.** An iPhone records HDR video (HEVC with the HLG curve) with ten bits per colour, and some cameras record ten-bit
  H.264. The clip came out as H.264 "High 10", which many phones, browsers and editing apps will not play (a source with full colour
  resolution, 4:4:4, gave "High 4:4:4"). Every clip is now 8-bit, 4:2:0 whatever the source (`-pix_fmt yuv420p`, and a `format=yuv420p`
  step at the end of the picture filters so that nothing is drawn on a ten-bit picture).
- **The colours of HDR.** An HDR picture made 8-bit and nothing else looks grey and washed out, because the numbers still mean "HDR" while
  the clip does not say so. When ffprobe says the video is HLG (`arib-std-b67`, an iPhone's) or PQ (`smpte2084`), and this machine has
  the memory for it (at least 1 GiB, see "What it costs" below) and its FFmpeg has the filters (`zscale` and `tonemap`: tried once at
  start-up on a made-up HLG picture, and told in the log), the colours are converted to those of an ordinary video (the recipe of the FFmpeg wiki: to linear light with a nominal peak of 100 nits, to
  BT.709 primaries, the Hable curve, back to BT.709) and the clip is tagged as an ordinary BT.709 video, so that every player draws it
  the same way. Without the memory or the filters, or for a video that does not say everything about its colours (FFmpeg refuses to convert
  those: "no path between colourspaces"), the clip is still made, as an ordinary 8-bit picture with the colours it had, and the log says
  so (`HDR video: ...` at start-up, once per video for a clip that kept its colours): a clip with flat colours is better than no clip.
  Only a failure that FFmpeg itself blames on the conversion (told by what the program printed, never by the words of our own error
  message, which contain the whole command line) makes the clip be made again without it; any other failure stays a failure, as it
  would fail a second time, later.
- **Pixels that are not square** (some cameras, DVDs, old recordings) made the clip too wide or too narrow; they are made square before
  the picture is cut, and again after it.
- **More than one sound, and more than two channels.** A video with two audio tracks (a second language, a commentary) kept both in the
  clip, and a recording made for a cinema kept its six channels, which not every phone plays. A clip now has the first sound only (the
  one the speech was recognised from) with at most two channels. A video without sound is fine as it is.

For a video that is already ordinary (8-bit, 4:2:0, square pixels, one stereo sound) none of this changes a pixel or a sample.
`CLIP_TONE_MAP_HDR` (`auto` by default, `true`, `false`) decides whether the colours of HDR are converted; with `false`, or on a machine that
`auto` leaves out, the colours of HDR are left alone (the clip is still 8-bit and plays everywhere).

What it costs: converting the colours makes a clip take about 1.7 times as long as an ordinary one, and use about 90 MiB more memory.
Measured on the development machine (FFmpeg 6.1.1, a lossless full-HD HLG source, 120 frames cut to 1080x1920 and encoded with the
default settings): 9.5 s against 5.3 s with two threads, 16.7 s against 9.8 s with one; at most 234 MiB of memory against 320 MiB with
one thread, 279 against 368 with two (the picture is worked on as floating-point numbers). A real phone video also costs its decoding,
which is not in these figures. The free instance (0.15 of a processor, 512 MiB, on which a whole job without the conversion was seen to
peak at 475 MiB) is therefore not given the conversion unless it is asked for: with `CLIP_TONE_MAP_HDR=auto` the colours are converted
only where the machine has at least 1 GiB of memory (the memory limit of its container when it has one, the machine's own memory
otherwise; a machine whose memory cannot be read is not taken for a small one), and the start-up log says which way it went. On a
smaller machine `CLIP_TONE_MAP_HDR=true` converts them anyway, at the risk of running out of memory, and `false` never converts.

Evidence. On the development machine (FFmpeg 6.1.1), videos made to look like what cameras record (HLG and PQ at ten bits, written with
FFV1 and the colour tags of an iPhone; ten bits with no colour tags at all; 4:4:4; anamorphic pixels; six channels; two sounds; no sound;
a variable frame rate; a start time that is not zero) went through the real renderer, and every clip was then examined with ffprobe: 8-bit
4:2:0, an H.264 profile every phone plays, square pixels, exactly the shape asked for, one sound at most with two channels at most, and,
for the HDR ones, the BT.709 tags. The HDR test picture (a white bar on a dark ground) was measured pixel by pixel after the conversion,
because a conversion gone wrong gives an all-black or an all-white clip. A video that states only some of its colours (which FFmpeg will
not convert) was made through the fallback. An HDR upload was followed through the service in the tests (the upload request, the job, the
stored clip, the log), with a real database and a real FFmpeg and stand-ins for speech recognition and cloud storage.

The continuous integration runs all of these tests on three FFmpegs, and all of them passed on each: 5.1.9 (Debian 12, the version that
Render's start-up check logged), 6.1.1 and 8.0.1. On all three the start-up trial finds that the conversion works, a video that states
only some of its colours makes FFmpeg print "no path between colorspaces" (which is what makes the clip be made again without the
conversion), and a converted clip says that it is an ordinary BT.709 video. The first run on the three found two differences between
them, which the code and the tests now take into account: FFmpeg 5.1 loses the colour tags a made-up picture is given in the graph that
makes it, so the start-up trial said that the conversion could not be done where it can (the picture now says its colours in the graph
that converts it); and FFmpeg 8 ignores the encoder options `-color_trc` and `-color_primaries`, so a test video written with them
carried no HDR tags (the pictures now carry the tags themselves, which every version writes). A real phone video carries its tags from
the camera and needs neither.

137 deliberate breakages of the code and of the start-up check, made one at a time (a curve misspelt, the tags dropped, the second
attempt made for every failure or for none, the sound filter removed, the decision read from the error message instead of what the
program printed, the pixel checks of the start-up step switched off, the memory limit moved or an unknown memory taken for a small
one, the setting or the limit of the container ignored...), were each caught by the tests (none survived). That shows that the tests
notice those faults, not that there are no others.

Not proven: a real iPhone video through the live service (the server's own start-up log line `HDR video:` says whether it converts
there; on the free instance it is expected not to, for want of memory); how long such a clip takes on the free instance; whether the
limit of 1 GiB is the right one (it follows from the measurements above, on the development machine, and was not tried on a machine of
that size); and that the converted colours look right to a viewer, which was measured on grey patches and a test picture only, not
judged on a real recording.

### Following a face (beta, opt-in)

A 9:16 clip shows only about a third of the width of a 16:9 video, so a person who stands off-centre can be cut in half. With
`framing: face` the window is moved to keep a face in view. It is off unless the person asks for it, because it costs processing time.

1. **Pictures.** For each clip FFmpeg is asked for small grey pictures of the stretch that becomes the clip: 2 per second, 480 px wide
   (fewer per second for a very long clip, never more than 180 for one clip).
2. **Faces.** A frontal-face detector looks at each picture. It is the classic Viola–Jones method with OpenCV's
   `haarcascade_frontalface_alt2` cascade (`apps/api/assets/cascades`, with its licence notice), written in TypeScript: no native
   library, no hosted service, nothing about the video leaves the server. It is a detector built from fixed rules and trained
   numbers, **not an AI model that understands the scene**, and the page says "beta". A test checks that it finds the same faces as
   OpenCV itself does in the same picture.
3. **The path.** Plain rules turn what was seen into a path for the window (`apps/api/src/framing.ts`): sightings in successive pictures
   are linked into tracks, the most visible track is followed, the window does not move while the face stays within a small dead zone,
   it moves at a limited speed, it waits 1.5 s when the face is lost for a moment, and it jumps at a cut in the video (found by
   comparing consecutive pictures). The path is handed to FFmpeg as a formula of time for its `crop` filter, so the clip is still
   encoded once.
4. **Fallback.** If no face is seen often enough, or the video cannot be checked, or the server has the feature switched off
   (`FACE_FRAMING_ENABLED=false`), the clip is cut from the middle exactly as before, and the clip card says so ("Centred: …" or
   "Followed a face, …"). A problem with framing never costs the person the clip.

What it does **not** do: it follows the most visible face, **not the person who is speaking** (sound plays no part), so in an
interview it can stay on the listener; it finds faces that look at the camera or nearly so, not profiles, heads turned away or
very small faces (under about a fifteenth of the width of the picture); it does not follow bodies, animals or objects, does not
zoom, and cannot keep two faces that are far apart in the window at once. Looking for faces is CPU work done before the clip is
encoded: it took tens of milliseconds per picture on a development machine, and a free instance has a small fraction of that CPU,
so a clip of a minute can add minutes there (this is why it is a choice).

Verified so far: the detector against OpenCV's result for one photograph; the path rules with unit tests (static, walking, leaving
and returning, two faces, cuts); and the whole chain with the real FFmpeg on synthetic videos made from that photograph (the face
stays in the middle of the rendered clip where a centred clip loses it), plus the options, storage, pipeline and page around it.
It was also tried by hand on four real recordings (public sample videos, not part of this repository). On a recording of a man
turning, tilting and bowing his head a face was found in 77 % of the pictures (the rest are the head turned to the side, bowed or
strongly tilted, which this detector does not see) and none of 18 randomly chosen detections was wrong; on a recording of a woman
moving her head it also found one in 77 % and followed it; in a corridor where people only now and then walk by, too little was
seen and the clip was left in the middle, as designed. A minute of video took about 4 seconds to check on a development machine.
Not yet verified: recordings of people actually talking (those samples have no speech), interviews and other footage of several
people sitting still, and the speed on the production instance.

### Captions

whisper.cpp is started with `-ojf`, which reports the pieces of every segment with their own times; the program joins them into
words (a piece that starts with a space starts a new word; punctuation stays with its word) and stores the words with the
transcript (`transcript_segments.words_json`). Times that cannot be trusted (none reported, everything at the same instant, all
squeezed into a corner of the segment) are discarded, and a segment without word timing, such as a transcript stored by an earlier
release, has its words spread over the segment by length instead: the captions are then a little off but never missing. These are
the engine's own estimates (whisper.cpp's token timestamps, not a forced alignment), so on some voices a lit word runs a little
early or late; this has been checked on synthetic timings and on the format of whisper.cpp's output read from its source, **not
yet on a real recording** on the server.

What is on screen at once is decided by plain rules, not a model: a group ends at the end of a sentence, after a comma once it is
long enough, at a pause, or when it would no longer fit (about 30 characters for `classic`, 22 for `highlight`, 16 for `pop`); it
does not end on a word such as "a" or "the" that belongs with the next one; a sentence does not end on a group of one word when
the group before it can spare a word; a group stays up a moment after its last word, never into the next group. A word wider than
the picture is set smaller instead of running off its edge.

The look can be changed without changing what the captions say, with three choices on the upload page: the colour of the spoken word
(`captionAccent`: gold, green, cyan, pink or red; it is the colour of the lit word, so it shows with `highlight` and `pop` and changes
nothing for `classic`), where the captions go (`captionPosition`: the lower part, the middle or the top) and how large the letters are
(`captionSize`: 0.8, 1 or 1.25 times the usual size). The defaults are exactly what captions looked like before there was a choice: the
files of the default look were compared byte for byte with the previous release for every style and shape. Larger letters fit fewer
words on a line, so a larger size also shows fewer words at once (a group is kept to about two lines) and a smaller one shows more; a
word that is wider than the picture is still set smaller than the chosen size. The top position leaves about 15% of a vertical clip free
(the apps draw there as well). Captions are drawn over whatever is in the picture, so with a followed face the middle or the top can
cover it: the lower part is the safe choice. Checked with the real FFmpeg and its caption renderer, reading single pixels: where the text
is in every shape and every place (lower, middle, top; plain, lit and pop-in words), the colour of the lit word for each of the five
accents (and that the other words stay white, and that the lit word moves along with the speech), the height of the letters (0.8 and 1.25
times), and that at the largest size nothing runs off the picture in any shape or place; also by eye on real footage, and with twenty-two
deliberate breakages of the code, every one of which the tests caught.

Each clip gets two caption files: a plain `.srt` of the same phrases, kept in storage next to the clip, and a styled `.ass` that
FFmpeg's libass burns into the picture (and that is thrown away afterwards). The letters are drawn with **Inter ExtraBold, which
ships with the program** (`apps/api/assets/fonts`, with its SIL Open Font License): a server without fonts of its own draws no
captions at all (reproduced locally with a font configuration that lists no fonts), so the font is not left to whatever the server
happens to have. A test renders a clip with such an empty font configuration and checks the captions are there. Inter covers Latin,
Greek and Cyrillic; other scripts (Arabic, CJK, Devanagari, Thai) need their own font files added to the same directory and are not
supported yet.

### Faster speech recognition with a hosted service (optional)

On the free instance one whole job took about 14 times the length of the video (measured once, above; how much of that was
whisper.cpp is not known yet). A hosted service that speaks the OpenAI `audio/transcriptions` protocol (OpenAI, Groq and others that
copy it) does the listening on its own machines, in seconds to minutes for a long recording by the way these services are
described (not measured here: see below). It is
off by default; set `TRANSCRIPTION_ENGINE=openai_compatible` together with `TRANSCRIPTION_API_URL`, `TRANSCRIPTION_API_KEY` and
`TRANSCRIPTION_API_MODEL` (for example `whisper-1`, or `whisper-large-v3-turbo` at Groq) to use it. Put the key in the host's
environment settings, never in the repository. `TRANSCRIPTION_LANGUAGE=auto` lets the service detect the language, any other
value is passed as the language code, which is also how languages other than English become possible (whisper.cpp with the
English-only model cannot do them).

**When the service fails** (its free allowance is used up, it is down, the key is wrong) and whisper.cpp is installed on the
machine, as it is after the normal build, whisper.cpp does the listening instead: the video is slower, not lost. The log says so
with the reason, and that transcript is not kept for reuse. The 1-hour time limit of whisper.cpp applies then.

What the engine does: the audio is cut into pieces of about `TRANSCRIPTION_CHUNK_SECONDS`, each cut in the middle of the longest
pause close to where the piece should end (so no word is cut in half); each piece is compressed to mono AAC at 48 kbit/s (about
21 MB per hour, far below the 25 MB that services accept per request); up to `TRANSCRIPTION_API_CONCURRENCY` pieces are sent at a
time with `response_format=verbose_json` and word timestamps; the answers are joined on the clock of the whole recording into the
same transcript whisper.cpp produces, word timing included (the service gives words without punctuation, so each is matched with
the text of its segment to get its punctuation back, which the captions need). Segments the service marks as not speech (the
thresholds Whisper itself uses: more than 0.6 chance of no speech and a mean log-probability below -1) are dropped, because
silence and music make Whisper write phrases nobody said. A busy or unreachable service (HTTP 408, 425, 429, 5xx, a timeout, a
network error) is waited for and asked again up to four times, following `Retry-After`; a rejected key, a refused audio file or an
answer that is not `verbose_json` fails the job at once with a plain message that never contains the key or anything that echoes it.
When one piece fails the others are stopped.

What it costs and what it means: **the audio of every video is sent to that service**, which has its own terms, prices and limits
(check the provider's current ones), and a service with a key that costs money is only as safe as the access to this upload page,
which is open to anyone who can reach it unless an access code is set (see [The access code](#the-access-code-optional)).

Evidence: the engine is tested against a stand-in service that reads the real multipart request (request shape, key header,
options, ordering of answers, retries, failures, no key in any message) with real FFmpeg for the pauses and the pieces. It has not
been run against a real service yet: whether OpenAI's or Groq's actual answers read the same way, their rate limits, and the speed
and quality for real recordings are not proven.

### Not listening twice

Recognising the speech takes time in proportion to the whole video, whatever is cut from it afterwards (while the rendering is at
most a few clips of a minute each), so a video whose sound has been recognised before is not recognised again. After the audio is extracted, the program takes the
SHA-256 of the 16 kHz mono sound it is about to hand to speech recognition and looks it up, together with a key that names the engine
and everything its answer depends on besides the sound: for whisper.cpp the model's file name and size and the language; for a hosted
service its address, model, language and the piece length (never the key). The same sound with another model or language is another
entry and is listened to again, and an engine that cannot name itself (or a whisper.cpp whose model file cannot be read) is never
cached. A transcript that is found is used as it was kept, word timing included. The job page then shows "Reusing what was heard in
this video before" in place of "Listening to the speech", and the log line that ends the job says `transcriptReused: true`.

It helps when the same video is uploaded again to try another shape, caption look or framing; when a video is uploaded twice by
mistake; and when a job has to start over after a restart or failed in a later stage, because the transcript is kept as soon as it
exists. It cannot know that two *different* files say the same words: the key is the sound itself, so the same recording saved in
another format, trimmed or re-encoded is listened to again.

What is kept is the text and the word times of what was said (table `transcript_cache`), not the video and not the sound. It is kept
for `TRANSCRIPT_CACHE_DAYS` days (default 30) after it was last used and every use renews it; what has not been needed for that long is
forgotten when the server starts and after each new transcript is kept. With `0` nothing is kept, and what was kept is cleared at the next
start. Nobody can read a transcript by asking for it: it is only ever found by uploading the same sound, and the only thing that
reveals is that the job was faster. A stored transcript that is damaged, has nothing in it or does not make sense (times that run
backwards, the same segment twice) counts as not kept, and a transcript of nothing is never kept, so a failed or silent run is not repeated
for ever. Whatever goes wrong with the cache (it cannot be read or written) is logged as an error and costs time, never the job.

Evidence: the key, the reading back, the database table, the pipeline (reused or not, per engine, language and model, after a failed
job, with a damaged or empty transcript, with the cache broken, forgetting old transcripts) and the whole application over HTTP
(the same video uploaded twice reaches the speech engine once; with `TRANSCRIPT_CACHE_DAYS=0` it reaches it twice) are covered by tests that
use real FFmpeg and a real Postgres database. To check that those tests would notice a mistake, the code was also broken on purpose in 64
different ways, one at a time (a constant fingerprint, a key that ignores the language, a prune that deletes the wrong rows, a failing
cache that fails the job, and so on); all were noticed except one that changes nothing (the program refuses to keep an empty transcript in
two places, and removing only one of them leaves the other doing the job). That check was run by hand and is not part of the repository.
**Not proven yet:** a reused transcript on the live service (it needs the same real video to be uploaded twice there), and
how much time it saves on real recordings (the saving is the whole listening stage, which was 10 minutes for the one 45-second video
measured, but that is one sample).

### Keeping and deleting clips

Clips are kept until a person deletes them, unless the operator sets `CLIP_RETENTION_DAYS`.

**A person deletes a job.** The page of a job that is finished or failed has a red link, "Delete this video and its clips" ("Delete this
job" for one that failed). It leads to a page that says what is lost (the clips made from the video, its transcript and the record of
the job, for good; clips already downloaded stay where they were saved) and asks once more; a plain form button does it. There is no
JavaScript on any of these pages. Programs use `DELETE /api/jobs/:id` (answers in [API](#api)). A job that is still queued or being worked on
is never deleted, by anyone or by the clock: its page has no such link and the API answers `409` (stop it first, see [Stopping a video](#stopping-a-video)). With an access code set (see
[The access code](#the-access-code-optional)) deleting needs the code like everything else. Without one, anybody who has the address of a
job's page can delete the job, just as anybody who has it can watch the clips.

**The clock deletes a job.** With `CLIP_RETENTION_DAYS` above 0 the server deletes a job that many days after it last changed, which for a
finished or failed job is when it ended. It looks a minute after the server starts and then once an hour, oldest first, 25 jobs at a
time and at most 20 rounds (500 jobs) in one look; what is left waits for the next look. **Setting the number for the first time deletes,
within a minute of the next start, every finished job that is already older than that**, so it is a decision about the clips people have
already been given, not only about new ones. While it is set, the upload page, and the page of a finished job that has clips, say it ("Clips
are deleted 14 days after they are made. These are kept until 2026-11-20. Download the clips you want to keep."); with the default they say
nothing. The server's log says at start-up which of the two it is doing, and each look that deleted something says how many.

**What is deleted** for one job: in durable storage each clip, the caption file of each clip and the video that was uploaded (normally
gone by then; a job that ended while storage was failing may still hold it); in the database its clips, transcript, highlights and record,
and the transcript that was kept for reuse from the same sound ([Not listening twice](#not-listening-twice)) when the job noted which sound
it was (a job from before this version did not; its kept transcript is forgotten after `TRANSCRIPT_CACHE_DAYS` as before); on the server's own
disk the job's clip folder and uploaded video, if they are still there. Only what the job's own records name is deleted: a name that could
point outside the server's folders is refused as a path (the job is still deleted).

**When something cannot be deleted** the files in storage go first and the rows last. If storage will not delete a file, every other file
is still tried, the job's rows are **kept** (with them the job can be found and asked for again, and nothing is left that nothing points
at), and the person gets `503` / "Not deleted" and the clock tries again an hour later. Deleting what is not there is not an error, so
asking again finishes what a failure left half done. Two requests to delete the same job at the same moment delete it once, and a job that
goes back to work while it is being deleted is left whole (the database holds the job's row until the decision is made).

**What it does not reach:** copies that people downloaded; anything the bucket itself keeps if versioning or backups were switched on in
Cloudflare (this program neither turns them on nor looks); and the server's logs, which can name a job and the file that was uploaded.

Evidence: the deletion of one job (what is in storage, in the database and on the disk afterwards; a job that is not there; one that is still
being worked on; storage that is down; one file that cannot be deleted; hostile names), the sweeper (the age counted from an injected clock,
rounds and their limits, storage down, two looks at once, the timer, stopping while a look is under way, the default times), the database
(what is listed, in which order, the boundary instant; the transaction; the transcript kept for the sound; upgrading a database from before),
the pages and the whole application over HTTP (the API, the pages, the access code, the sweeper deleting by itself, a real upload deleted
from end to end in both durable and local-only mode) are covered by 47 new tests, with a real Postgres database, a real
FFmpeg and a storage in memory that behaves like S3 (the whole suite was 492 tests then). To check that those tests would notice a
mistake, the code was also broken on purpose in 134 different ways, one at a time (the order of the steps, a failure that is ignored, a path
that is not checked, a boundary that is off by one, a timer that is never stopped, a status code, a sentence that is not escaped, and so on):
127 were noticed by the first set of tests, the other 7 showed small gaps (how the sweeper counts, the timer of a sweeper that is off, two
starts of one timer, the reason written to the log, which folder is which, two sentences of the confirmation page), tests were added for each,
and then all 134 were noticed. That check was run by hand and is not part of the repository.
**Not proven yet:** deleting on the live service against the real R2 bucket (the storage here is a stand-in that, like S3, accepts a delete of
a key that is not there; R2 is expected to do the same, but that has not been seen), the clock on the live service (it is off by default and
has deleted nothing anywhere but in tests), a look that really has hundreds of jobs to delete, and what happens when a bucket has versioning
on.

### Stopping a video

A person can stop a video that is queued or being worked on. Its page has a red link, "Stop this video", which leads to a page that says what is
lost (the work done so far is thrown away and cannot be picked up again; to get clips from the video it has to be uploaded again) and asks once
more; a plain form button does it. Programs use `POST /api/jobs/:id/stop` (answers in [API](#api)). There is no JavaScript on any of these pages.
With an access code set (see [The access code](#the-access-code-optional)) stopping needs the code like everything else.

**What a stop does.** It ends what is running *now*: the programs (FFmpeg, whisper.cpp) are killed at once, a request to a hosted speech service
is called off and its pauses between tries end, and a job that is waiting for its turn gives up its place without disturbing the others. Then
everything the job made is thrown away: the clips and their captions (in storage, on disk and in the database) and the stored copy of the uploaded
video. The job ends as `failed` in a new stage, `stopped`, with the words "You stopped this video before it was finished. Nothing from it was kept."
Its page says "You stopped this video", calls the status "stopped" (not "failed"), is not in the colour of an error, and offers to delete the job
like that of any video that is over. The server's log tells the stop at `info` level, never as an error. Until the clean-up is over (usually
a moment) the page says "Stopping your video" and has no link to stop it again. The transcript that is kept for reuse from the same sound is not
touched, so uploading the same video again does not listen twice ([Not listening twice](#not-listening-twice)).

**What it answers.** `202` when the job is being stopped; `404` when there is no such job; `409` `JOB_ALREADY_OVER` for a job that is finished or
failed; `409` `JOB_NOT_RUNNING` for a job that this process is not working on (it is waiting to start again after a restart, or another process
has it). The last one is deliberate: a job that nobody here works on is not touched, because its state belongs to whoever works on it.

**A mistake worth keeping in mind.** The first version asked Node's `execFile` to end a program with its `signal` option. The test with a program that
*ignores* the polite request showed that `execFile` then ends it with SIGTERM whatever `killSignal` says, so a busy program went on running behind a
job that was reported as stopped. Programs are now killed by hand with SIGKILL (`stopping.ts`), and there is a test with programs that ignore SIGTERM
for each place a program is started.

**Limits.** A stop that arrives in the last instant, after the last check and before the job is marked finished, lets the job finish (its page then
shows its clips). A stop that arrives in the moment when a job that could not read its video back from storage is put back to wait can be lost, and a
stop is lost if the database is down at that exact moment (the person gets an error and can ask again). A transfer to or from storage is never broken
off halfway: the clip that is being saved is saved, then the job ends, so on a very slow link a stop can take as long as that transfer. The checks at
the edge of every step and between clips only make a stop quicker; what ends the work is the kill and the signal.

Evidence: 51 new tests, with real processes (programs that do nothing for a minute, in two kinds, one that ends when it is asked to and one that ignores
the request: each place a program is started is checked to end it, quickly, for good, with the reason of the stop and nothing of its own), a real Postgres
database, the real FFmpeg and a storage in memory that behaves like S3 (the whole suite is now 543 tests). They stop a job in each stage (reading the video,
taking the sound out, listening, a face being looked for, the first clip, a later clip after one was saved), while it waits for its turn (also in the very
moment it is handed the place), while the video is being saved or read back (a stop wins over a storage that fails at that moment), before it has begun,
while it reuses a transcript; an engine that ignores the stop; a clean-up that fails; the answers of the API; the pages; the access code; and, over HTTP with the
real FFmpeg and a stand-in speech program, that the program is really gone after a stop. To check that those tests would notice a mistake, the code was also
broken on purpose in 134 different ways, one at a time (a kill that is only a polite request, a check that is missing, a listener that is not removed, a place
in line that is not given up, the order of two branches, a status code, a sentence that is not escaped, and so on): 122 were noticed by the first set of tests; of the other 12, one was my mistake in choosing which tests to run, 7 showed real gaps (nothing stopped a recognition by a hosted service while one of its programs ran, how many clips a stop threw away was not checked, a page that is being stopped could say it had been resumed, and the tests of the pauses of the hosted service hung instead of failing), and tests were added for each of them. The other 4 are not noticed, and cannot be: a check that only makes a stop quicker (looking at pictures that were already on their way), a listener that removes itself from a signal that removes it anyway, a state that cannot exist (a job that is being worked on and has no record), and the order of a write that only changes a number the page never shows for a stopped video. So 130 of the 134 are noticed, and the 4 that are not change nothing a person could see.
That check was run by hand and is not part of the repository.
**Not proven yet:** stopping on the live service against the real R2 bucket, the real whisper.cpp on the free instance (the tests kill stand-in programs; that
whisper.cpp ends as they do is expected, not seen), and how long a stop takes while a very large video is being saved.

### How long a video takes, and saying no early

A person who uploads a video is told, before they have waited for it, roughly how long it should take and where it stands in line, and a video this
server cannot do is turned away in the first seconds, in words that say why, instead of being accepted, made to wait and failed an hour later.
Everything here is plain arithmetic over times that were measured; nothing is a model, nothing is "AI", and nothing changes how a video is processed.

**What people see.** The upload page has a card, "Right now": the server is free, or is working on N videos with M more waiting, and a video uploaded
now should start in about so much; and, when it is known, "Videos up to about 15 min work right now. A longer video is turned away at once: listening
to it would take more than the 1 hour this server allows." (the upload page also says it before anyone picks a video, because a refusal can only come
after the upload has arrived: the length of a video is known only then). The page of a video that waits says "In front of yours: 1 video being worked on
and 2 videos waiting. It should start in about 4 min and be done in about 6 min."; the page of one that is being worked on says "Time left: about 2 min.";
and every figure carries a small print, "An estimate based on how long this server took for its last 7 videos. It can be off by a good margin." Programs
get the same from `GET /api/queue` (`running`, `waiting`, `places`, `queueLimit`, `full`, and, when they can be told, `newVideoStartsInSeconds`,
`longestVideoSeconds` and `basis`) and from the `estimate` of `GET /api/jobs/:id` (`ahead`, `startsInSeconds`, `finishesInSeconds`, `basis`). No
JavaScript is involved: the pages refresh as before.

**Where the figures come from.** For one video: the time to listen to it plus the time to make its clips (plus taking the sound out, which is learned
too and otherwise taken as nothing). *Listening* is counted in the windows whisper.cpp works in: it always looks at 30 seconds at a time, so a video of
8 seconds is one window, one of 45 seconds is two, and a tail shorter than a second is not listened to. The speed of listening is the seconds spent for each
second of window. *Making clips* is the speed of making a clip times the length of the clips to be made, for each of `CLIP_MAX_CANDIDATES` clips (or the number asked
for), fewer when the video is too short for that many. How long a clip is stands somewhere between the shortest and the longest length allowed for the length that was chosen
(`HIGHLIGHT_MIN_DURATION_SECONDS`/`HIGHLIGHT_MAX_DURATION_SECONDS` for `auto`): at the middle until the finished videos show better, and then where their clips lay, which is the
median, over the last (up to) 10 videos, of how far from the shortest length the average clip of a video was, as a share of that range. Only a video that told how many clips it made
and which length was chosen counts, only one at least twice as long as the longest clip allowed (a shorter one cuts the clips short, which says nothing about what the server
chooses), and only when at least 3 show it. A
video that is being worked on is told stage by stage (what is left of the stage it is in, and the stages after it); once a stage is 2% done and has run for
30 seconds, its own pace is used instead of the average. A video that waits starts when a place for the heavy stages frees up, in line, each place going to the
next video in turn, so its time is what is left of the videos being worked on plus the whole time of each video in front of it (their lengths are those seen when
they were accepted).

**The speeds are this server's own.** A speed is the *median* of what the last (up to) 10 videos that finished in the last 30 days took, for the work it did,
and it is used only when at least 3 videos of 30 seconds or more show it. A job whose transcript was reused did not listen and says nothing about listening; a job
that followed a face says nothing about making clips (following a face takes longer). **The speed of listening is learned from finished videos and from nothing
else.** The start-up check does measure listening, on an 11-second recording, but that is one window of 30 seconds to whisper.cpp, so it says what one window
costs for a little speech and not what a long video costs; the two can be far apart (per second of the recording it looks about three times what it is per second of
a long video if every window costs the same, and about the same if the cost grows with how much is said; which holds on the free instance is not known). So until
three videos of 30 seconds or more have been finished by this server (and again after 30 days without any), **no video is turned away for its length, and no time is told for a
video that has not been listened to far enough yet or for a video that waits and has to be listened to** (what a video that is being worked on can be told then is in the next
paragraph): the pages say where a video is in line. The speed of making a clip has a stand-in until it is learned: what the
start-up check measured on its three-second test clip (FFmpeg's time grows with the length of the clip, so a few seconds do say something); the log says it once,
"The start-up check measured how fast this server makes a clip: …". `basis` says which it is: "how long this server took for its last 7 videos", plus "(and, for making
the clips, on a test it made when it started)" when the second is the stand-in.

**Before the server has learned how long listening takes** a video that is being worked on can still be told how long is left, in two cases, and each says what it rests on.
*A video that is being listened to* tells it by how far it has got: whisper.cpp says how far through the speech it is, so once the video is 5% of the way and has been listened to for
30 seconds, what is left of the listening is the time spent so far times what remains over what is done, and the time to make its clips (the speed of making a clip, which has its stand-in)
is added. That is a poorer guide than a speed learned from finished videos: the progress comes in steps of a sixtieth of the stage, a few percent can be a window or two of 30 seconds, and
loading the model counts as time spent, so early on it can be far off and it gets better as the listening goes on (this is why 5% is asked for here, and 2% when a learned speed stands beside it).
*A video whose listening is over* (its transcript is being reused, its highlights are being found, or it is making its clips) only has clips left, and needs the speed of making a clip and
nothing else. The small print says "An estimate based on how fast the listening is going right now, and a test this server made when it started, of how long a clip takes." for the first and
"An estimate based on a test this server made when it started, of how long a clip takes." for the second (or "how long this server took to make the clips of its last 3 videos" once the clips of
three finished videos show it). A video that waits behind such a one is told when it starts, but not when it ends (how long its own listening takes is not known); a video that waits behind another
that waits, or whose own listening has not got far enough, is told nothing about time; and a server in this state still turns no video away for its length.

**What is turned away.**

- *A video that is too long to be listened to.* Only where this server's own whisper.cpp does the listening, which is stopped after `TRANSCRIPTION_TIMEOUT_MS`
  (an hour by default): a video is turned away when its expected listening takes more than nine tenths of that time (a video of one window, about 30 seconds, is never turned away for its length, however slow the server looks: a server that turned every video away could never finish one, and so could never find out that it had become quicker). The answer is `422` `VIDEO_TOO_LONG`, with no
  `Retry-After` (trying later does not help), as a page for the upload form and as `{ "error": { "code", "message" } }` for programs, and says why, how long listening would
  take, the limit, the longest video that works (in whole windows, said in whole minutes that are never too many: "Videos up to about 15 min work right now.") and
  what to do ("Please upload a shorter part of it."). What was uploaded is thrown away and no job is made. A video whose length cannot be read is not turned away: it is
  taken as it always was and fails with its own words when it is worked on. A hosted speech service ([Faster speech recognition](#faster-speech-recognition-with-a-hosted-service-optional))
  is not stopped by this server at a time limit, so nothing is turned away for length there.
- *A server that is full.* `JOB_QUEUE_LIMIT` (default 5; `0` means no limit) is how many videos may wait for their turn, or be getting ready for it, behind those being
  worked on. A video that arrives when that many already wait is turned away with `503` `SERVER_BUSY` and a `Retry-After` of the time until a place frees up, between one
  minute and one hour (five minutes when that cannot be told), and nothing of it is kept. This keeps a small disk from filling with videos that would wait for hours. The
  YouTube route is checked the same way: a full server says so before it downloads anything, and a video that turns out to be too long is thrown away after it was downloaded
  (nobody can tell how long it is before).

**A mistake worth keeping in mind.** The first version of this took the speed of listening from the start-up check's recording (about 3.4 seconds for each second of it) and
turned that into "a video longer than about 16 minutes will time out". That was not supported: 11 seconds are one window to whisper.cpp, so the figure said what a window costs,
not what a long video does. It was found by reading the sentence above about windows against the code, and fixed by learning listening from finished videos only and counting it
in windows; a test now checks that a speed told by the start-up check is never taken for the speed of listening.

**What has been shown.** On a development machine, not on the live service: 635 tests pass in all (543 before this), among them the arithmetic of the estimates, the learning of speeds, the
view of the line, the forecast, the refusals, the pages, and end-to-end tests that start the server with real FFmpeg and a database: a video turned away for its length (nothing kept, no job
made), a hosted speech service that is not length-guarded, a full server (the refusal with its `Retry-After`, nothing kept, taking videos again once the line has moved), `JOB_QUEUE_LIMIT=0`,
what the start-up check measures and what it does not, speeds learned from videos the server really finished (and read again by a server that starts afterwards), a page that does not fail when a
time cannot be worked out, and the YouTube route. 124 deliberate small breakages of this code (a wrong boundary, a swapped order, a missing escape, a speed taken from the wrong place, a refusal that
keeps the upload, and so on) were tried one by one, and the tests caught 120. Eight were not caught at first and got tests of their own; the last four change nothing anyone could see (two layers that
each keep a measurement out of the speed of listening, which the tests do catch when both are removed; a guard that the next line makes again; the escaping of lines that hold only numbers and fixed
words).

**What was seen on the live service, and what was done about it.** One real video was finished there on 14 November 2026 (7 minutes, two clips; its speech was already known from an earlier run, so
nothing was listened to). It took 6 min 17 s, of which making the two clips took 367 s for about 104 s of clips: 3.53 s for each second of clip, where the start-up check had measured about 3.5 (read from
Render's logs). The clips came out at 54 s and 50 s, longer than the 40 s that the middle of the range stands for, so the part of an estimate that is spent on clips would have been about a quarter short. That, and
the two cases where a server that has not learned how long listening takes could tell nothing (a video that is making its clips, and a video that is being listened to), are what this change is about. One video is one
sample, and it says nothing about how long listening takes.

**What has been shown of this change.** On a development machine, not on the live service yet: 661 tests pass in all (635 before this): the share of the range, learning it from finished videos (the median,
holding it between 0 and 1, which videos count and which do not, how many are needed), the time left of a video that is being listened to without a learned speed (from 5% and 30 seconds; from 2% when a speed
is learned; never without the speed of making a clip), that of a video that is making its clips, what each of them rests on in words, a query against a real database for how many clips and which length a finished
video had, and two end-to-end tests with real FFmpeg and a database (a server that knows only the speed of making a clip tells how long a video that is making its clips has left, when the one behind it starts, and
what the upload page says; a server with three finished videos of its own counts the clips of a new video as long as theirs were, which changes the time told by about four seconds in that test). 55 deliberate small
breakages of this code were tried one by one and the tests caught 54; the one they did not catch (a job without a time being counted among the kinds a start time rests on) changes nothing anyone could see, because
when any job that is being worked on has no time, no start time is told at all, and those kinds are only used to say what a start time rests on.

**Limits.** All of it is an estimate, and a rough one. Nothing is told or refused for listening until three videos have been finished (so, on a new server, not before then), and
the first minutes after a start are taken by the start-up check, which holds a place. The speed of making a clip ignores the `quality` chosen, and how long the clips will be is where the clips of the earlier videos lay in the range (the middle
until three videos show it), not what the highlights of this video will turn out to be; the number of clips is taken as asked for, although a video with little to say may give fewer (its time is then told too
long). A video whose speech was heard before is told as if it were going to be listened to again, until it reaches the stage where its transcript is reused, and a video that waits is told so until it has started: so it
is told too long, not too short, and the time drops once the transcript is reused. That cannot be known earlier: the transcript is looked up by a fingerprint of the sound, which exists only once the sound has been taken out. A video that is still getting ready for its turn (being copied to storage) counts for the limit but is not in the line yet, so while one
is, no start time is told. The limit on waiting videos is checked when a video arrives and the job is made a moment later, so videos that arrive at the very same moment can pass it by a
few. The estimate of a waiting video uses the length seen when it was accepted. One real video has been seen on the live service so far, not enough to say how good the figures are there: how fast whisper.cpp really goes
on a long video there, and how long the highlights make the clips on average, will show once it has finished a few.

### Big videos

A video is limited by its size, not by the clock. Three things decide whether one is taken:

- **Going quiet, not taking long.** An upload may take as long as it needs: the one limit on the whole is 100 minutes (the longest Render documents for an HTTP response; the limit used to be 20 minutes, which cuts a video of about 750 MB on a 5 Mbit/s connection). What lets go of an upload that has died (a phone out of range) is a limit on silence: when no byte has arrived for `UPLOAD_IDLE_TIMEOUT_MS` (default 2 minutes) the connection is closed and what had come is thrown away. Every byte that arrives starts the time again, and once the whole video is there the server may take as long as it needs to answer.
- **Room on the disk.** A video is first kept on the disk the uploads go to, and its sound and clips are made there too. Before a byte of the video is read, the size it announces (`Content-Length`) is compared with what is free on that disk less `DISK_RESERVE_BYTES` (default 256 MiB). A video that does not fit now but would on an empty disk (the disk is in use by other videos) gets `503` `NOT_ENOUGH_ROOM` with `Retry-After: 300`; one that never could gets `413` `FILE_TOO_LARGE`; nothing of it is kept, and the words say how big a video can be. The upload page says how big a video can be right now when that is less than the limit it names, `GET /api/queue` has `roomBytes`, and the start-up log tells what the disk has ("The disk the uploads go to has … free of …"). A disk that cannot be asked about turns nothing away, and a body that does not announce its size cannot be judged beforehand (`MAX_UPLOAD_BYTES` still stands for it).
- **Memory.** Nothing on the way of a video holds it in memory: it is written to the disk as it arrives, and goes to R2 and comes back as streams.

**What was shown** (`apps/api/src/large-files.test.ts`, 10 December 2026, on a development machine with 2 cores and 8 GiB of memory and its own disk; the store was a server of the test's own that speaks the way the real R2 client does, including the checksum the client sends after the data, and speech recognition was fixed text, so listening is not in these times):

| What | Size | Time | By how much the process grew |
| --- | --- | --- | --- |
| The real R2 client sends a file to the store and reads it back (the same bytes, checked with SHA-256) | 2000 MiB | 9.1 s up, 5.5 s back | at most 33 MiB, and 17 MiB |
| A video (a real one followed by padding) uploaded to the application: kept in the store, clips made | 2000 MiB | answered after 6.6 s, clips made after 16.3 s | at most 2 MiB while it came in, 7 MiB until the clips were made |
| A real video (1280×720 frames, 21.7 minutes, with sound) the same way | 1901 MiB | answered after 7.6 s, clip made after 26.2 s | at most 2 MiB, and 16 MiB |

A video of exactly `MAX_UPLOAD_BYTES` is taken, and one byte more is refused with nothing left behind. CI runs the same tests at 192 MiB, which is enough to fail a program that holds a video in memory (a version that did was tried: it failed).

**Not proven.** Whether Render's front door lets an upload of hundreds of MB, or of a GB, through (its documentation names no limit on a request body; one report of a refusal at about 2000 MB, in 2025, was found; only a real big upload to the live service will tell); how big the disk of the free instance is (the start-up log line above will say); the real R2 service at this size; a phone that locks its screen halfway; and how much memory whisper.cpp needs for long audio (about 100 kB for each second of sound by the arithmetic of its source, on top of the model; not measured). Turning a big upload away before it is read also means that a browser that is still sending may show the words only after it has finished sending, or show a broken connection: the line on the upload page is the first place a person is told.

### Paid codes (optional)

For selling by hand, without accounts or a payment provider. Set `ADMIN_CODE` in the host's environment (a long secret only the owner knows).

- At `/admin` the owner makes a code with a number of minutes (shown once; only its hash is kept), lists codes, adds or takes away minutes, and switches a code off.
- A video is taken only with a code. It costs its length, a started minute counting as a whole one; `/balance` shows what is left.
- The minutes come back when a job fails without a single clip, including one the customer stopped before any clip was made.
- Fetching from a link (`/api/youtube`) is closed while codes are on.
- Pages about a video are still reachable by whoever has their address: a code pays for making clips, it does not lock them.

Not covered: a server that stops between taking the minutes and recording the job loses that charge (top the code up by hand), and a video is read in full before its code is looked at.

### The access code (optional)

Without a code, anybody who knows the address can upload videos (each one costs processing time, storage and, with a hosted speech
service, money) and read any job whose address they have. Setting `ACCESS_CODE` puts one shared code in front of the whole
service. It is not an account system: there are no names, no per-person limits, and nobody can be removed without changing the
code for everybody.

- **Setting it.** Put it in the host's environment settings, never in the repository. At least 8 characters (a shorter one stops the
  server from starting, and the message does not repeat it); several unrelated words are better than something short with symbols,
  because the code is the only protection. Changing it logs everybody out, and removing it opens the service again.
- **People.** Any page asks for the code on `/login`. The right code gives a cookie (`studio_access`, 30 days, `HttpOnly`,
  `SameSite=Lax`, `Secure` when the service is served over https) and goes on to the page the person wanted, only ever a place on
  this server. `/logout` removes the cookie.
- **Programs.** `Authorization: Bearer <code>` or `X-Access-Code: <code>`. A code in the address (`?code=…`) is never accepted:
  addresses end up in histories and logs.
- **What stays open.** `/api/health` (Render's health check and the keep-awake request need it; it only says whether a code is
  required), `/login` and `/logout`. Everything else, uploads included, is refused before anything is stored.
- **How it is checked.** The code is compared in constant time as SHA-256 digests. The cookie does not contain the code: it is a
  keyed fingerprint made with scrypt, so a leaked cookie cannot be turned back into the code by trying guesses quickly. After ten
  wrong codes from one address within 15 minutes that address must wait for the window to end, even with the right code, and each
  wrong code is answered after a short pause. Someone who is already in (cookie or header) is never affected by other people's
  wrong guesses.
- **Logs.** A wrong guess is logged as "A wrong access code was given" with the client address and never with what was typed. The
  request logs replace the cookie, the `Authorization` and `X-Access-Code` headers, `Set-Cookie` and the redirect address (which is
  the signed clip download address) with `[hidden]`.

What it does not do: a clip link already handed out by `/api/jobs/:jobId/clips/:clipId` is a signed R2 address that works for an
hour without the code, because R2 serves it, not this service. The attempt limiter lives in memory, so a restart resets it, and it
tells people apart by the address Express reports; behind a proxy that may be an address shared by many people, and then a flood of
wrong codes could keep new people from logging in for a while (it cannot let anyone in, and it never affects cookies or headers).

Evidence: the code, the cookie, the limiter and the redaction are covered by unit tests and by end-to-end tests over real HTTP (a
closed gate stores nothing, login and logout, cookie attributes, header forms, the throttle, no secret in the logs during a real
upload and clip download), and the tests were mutation-checked (fifteen deliberate breakages of the gate are all caught). Not
proven: behaviour on the live Render service with a real code, which client address Render's proxy shows, and the `Secure` cookie
behind Render's https.

### Start-up check of the video tools

The tests prove that the code is right for the FFmpeg and whisper.cpp of the development machine and of CI. They cannot know what a
host installs, and a host that updates FFmpeg, or builds it without the caption library, would otherwise be found out by the first
customer's clip. So once the server is listening, and only when it has nothing else to do, it looks at the machine it really runs
on and writes the result to the log. "Nothing else to do" means no job running and no request being handled: a check on top of a
running job could use up the memory of the 512 MB instance, so it looks again every 20 seconds and gives up after 10 minutes (state
`skipped`, said in the log).

- FFmpeg and ffprobe start and say which version they are. The video and audio encoders named in `CLIP_VIDEO_CODEC` and `CLIP_AUDIO_CODEC`
  and the filters the clips use (`ass`, `crop`, `scale`, `split`, `boxblur`, `overlay`) exist. They are looked up in FFmpeg's own
  listings and, when a name is not found there (the layout of the listings has changed between FFmpeg versions, and the check has
  to be right on whichever one the host installs), FFmpeg is asked about that one name (`ffmpeg -h filter=NAME`,
  `-h encoder=NAME`) before it is called missing. The bundled caption font is installed.
- whisper.cpp, when it is the speech engine: the program is executable and prints its usage text, and the model file is there and
  not truncated. The model is not loaded (that needs far more memory than a small server can spare), and a hosted speech service is
  not called (that would send audio and cost money).
- Tiny real clips (144x256, one second) made by the very code that makes the customers' clips, judged by single pixels, because an
  FFmpeg that ignores a filter option still produces a playable video: the captions are drawn, with the bundled font and not with one
  that happens to be installed on the server (libass reports which it used); the whole-picture layout shows the whole picture over a
  dark blurred copy; and a crop window planned to move from the left edge to the right does move. Every one of these clips must also be
  one that plays everywhere: 8-bit 4:2:0, square pixels, no more than one sound and no more than two channels.
- A ten-bit HDR picture like an iPhone's (BT.2020 colours, the HLG curve, written with FFV1, which every FFmpeg has, so that this does
  not depend on an encoder): the very code that looks at customers' videos has to find that it is HLG, and the clip made from it has to
  be an ordinary one, cut like any clip is, with the white bar down the middle of the picture still white and the dark ground beside it
  still dark (a conversion gone wrong gives an all-black or all-white clip; the whole-picture layout is judged by its own step, so a
  fault there is not reported as a fault of the colours). When the start-up trial found that this FFmpeg can convert the colours (see
  [Clips that play everywhere](#clips-that-play-everywhere)) the clip must also say that it is an ordinary BT.709 video; when it cannot,
  the step says so and passes, because a clip made without the conversion is the designed fallback and not a fault. `zscale` and
  `tonemap` are therefore not among the filters whose absence fails the check.
- When "Follow a face" is on offer: the real face follower watches a three-second video of a public-domain portrait (the one in
  `apps/api/test-assets`) crossing the picture, and has to follow it across.
- The real samples (`TOOLCHAIN_REAL_SAMPLES`). The checks above say that the tools work, not how fast, and not how the machine is
  limited; nothing shows that on the live host unless somebody uploads a video and reads the stage times. So the check also:
  - reads what the machine may use (the share of a processor and the memory of its container, from the control group files) and says
    it. This is only told, never judged: a machine whose limits cannot be read is not a machine that does not work.
  - lets whisper.cpp listen to an 11-second recording of speech that ships with the program (the end of a public-domain speech, see
    `apps/api/test-assets`), through the same code that listens to customers' videos, and judges what it wrote: at least three
    quarters of the words said, in order; a time for every word, in order and spread from the start of the recording to nearly its
    end. A run that fails any of these fails the check. It is the only thing that shows on the host that whisper.cpp's real output is
    read correctly and that the captions can follow each spoken word. It also says how many seconds the listening took for the 11 seconds of speech (that figure is not used to estimate how long a video takes: see [How long a video takes, and saying no early](#how-long-a-video-takes-and-saying-no-early)).
  - makes one clip of the real size (1080x1920 unless configured otherwise, captions with the spoken word lit, the preset and
    quality the clips use) from three seconds of a busy full-HD test picture, and says how long that took.

  The listening and the clip are made once each, with the number of threads the customers' jobs are started with (see
  [Threads on a small machine](#threads-on-a-small-machine)), and the check says how many that was, so that the times are the times a
  job gets. These are three seconds of a test pattern and eleven seconds of one voice: they show the speed of the machine, not the
  speed or the accuracy on a customer's recording.

  They take real time on a small instance (minutes, on the free one), so the check holds a place for the heavy stages while it runs,
  as a job does (`JOB_CONCURRENCY`). A video uploaded in the meantime waits, shown as "waiting for capacity", and is never worked on
  at the same time as the check, which could use up the memory of a 512 MB instance.

The log gets one line, `Toolchain check passed (…)` at info level with every step (what was found, how long it took), or
`Toolchain check FAILED: <names>` at error level. `/api/health` shows only a summary, `toolchain: { state, checkedAt, failed }`,
because versions and paths are nobody's business but the operator's. A failed check does not make the health check fail: a host
would restart the service for ever, and a server whose captions are broken can still make clips without them.
`TOOLCHAIN_CHECK_ENABLED=false` switches the check off.

Evidence: every step is tested against the real FFmpeg and against stand-in programs that break exactly one thing (no caption
filter, captions silently dropped, a wrong font folder, a crop window that never moves or starts in the wrong place, a whole picture
cut instead of fitted, a program that is not FFmpeg, a truncated model, a portrait without a face...), and twenty-four deliberate
breakages of the check itself were each caught by those tests. The real samples were tested the same way: whisper.cpp is a stand-in
that writes JSON in the layout the program reads, or something wrong in one of seven ways; the machine is described by control group
files of both versions; FFmpeg is a recorder that notes every call it is given. Deliberate breakages of the samples, of the thread
settings and of the place the check holds were made one at a time (a threshold moved, a thread count in the wrong place, a number of
threads taken from the wrong setting, a place never given back...): 77 for the first version of the samples, and 118 for the code as it is
since the threads are chosen automatically (the earlier ones that still apply, and new ones). The tests caught 113 of the 118 at once; the
other five (the log giving one program the other's number of threads, the threads of the face follower in the check, the time told for
the listening, the ratio told for the clip) led to stronger tests, after which all 118 were caught. These checks were run by hand and are
not part of the repository. What the check says on the live service is shown
in its log (see "What the free instance has actually done"). The stand-in whisper.cpp is the reason the live sample matters: only the
real program on the real host can show that its output is read correctly.

### Threads on a small machine

whisper.cpp and FFmpeg choose how many threads to use from the number of processors they can see. A container sees the processors of the
host it runs on, not the share of them it may use: Render's free instance may use 0.15 of one processor (the `machine` step of the
start-up check reads that from the container's own limits: "the processor share is limited to 0.15 of one core (1 cores visible);
memory limited to 512 MiB"), and the programs still choose as for a whole machine. Threads beyond the share do not run side by side:
they take turns on the same fraction of a processor, and each needs memory of its own.

What the live service measured on 27 October 2026, in the start-up check of the version before this setting existed (read from Render's
log of that check and from Render's processor and memory graphs: one run on the real host, not a benchmark):

| | the programs' own choice of threads | one thread |
|---|---|---|
| whisper.cpp listening to 11 s of speech | 92.6 s, memory up to about 437 MB | 39.6 s (2.3 times faster), memory about 301 MB in a reading taken during that run |
| 3 s of 720x1280 clip with captions (FFmpeg) | 14.0 s | 11.0 s (encoder with one thread) |

The idle server was at about 190 MB of the 512 MB, and the processor was at 0.14 to 0.15 of its 0.15 limit during nearly the whole of the check.

So the server starts the programs with as many threads as its share of a processor allows: the share rounded to the nearest whole
number, at least one, for whisper.cpp at most 4 and for FFmpeg at most 16, and never more than the processors that are visible. On the free
instance that is one thread each. Where no share is known (a laptop, a virtual machine) nothing is chosen and the programs decide as
before. `WHISPER_THREADS` and `CLIP_THREADS`, when they are not 0, beat all of this. The log says what was chosen, once at start-up
(`Threads: whisper.cpp with 1 thread, FFmpeg with 1 thread (this machine may use 0.15 of a processor)`), and the start-up check says how
many threads each of its two samples had, next to the time it took.

## Not implemented

Speaker tracking (the optional face following follows the most visible face, not whoever is talking), semantic or LLM highlight selection, languages other than English
out of the box (whisper.cpp needs a multilingual model instead of the English-only `ggml-base.en` that `setup:whisper` downloads and
`TRANSCRIPTION_LANGUAGE` set to the language code; the hosted engine above can take other languages but has not been tried with one; and the
caption font only covers Latin, Greek and Cyrillic), user accounts and real authentication (the only protection is the optional shared [access code](#the-access-code-optional); **without it anyone who can reach the service can upload**), per-user quotas,
malware scanning and a separate worker tier. YouTube ingestion depends on a third-party Cobalt
service whose availability and terms of use are outside this repository. Operators are responsible for having the right to
process the videos users upload.

## Deployment notes

Currently deployed as one free Render web service (512 MB RAM, `npm install && npm run build`, then
`npm run start --workspace=@studio/api`, health check `/api/health`) with Neon PostgreSQL and a Cloudflare R2 bucket. The build
compiles whisper.cpp from source, so builds take several minutes and are not cached. `package-lock.json` is committed, so every
build installs exactly the dependency versions CI tested (the AWS SDK that talks to R2, for one, is released almost daily);
upgrade on purpose with `npm update`, run the tests, and commit the lockfile. whisper.cpp is pinned the same way: `setup:whisper`
in the root `package.json` fetches one exact commit (`7e26d3b0…`, the one the service was running when the pin was added) instead
of whatever is newest, because the upstream project changes daily and a change to its command line or output would only show up
when a customer's job reaches transcription. To move to a newer whisper.cpp, change that hash, build it, and run a real
transcription before deploying. Set the four `R2_*` variables,
`DATABASE_URL`, and `REQUIRE_DURABLE_STORAGE=true` there, and `ACCESS_CODE` as soon as the address is shared with anybody. On the free instance one real test took about 14 times the length of
the video (see "What the free instance has actually done"), so only short videos are practical there and a bigger instance is
the fix. For anything beyond a single small instance use
authenticated uploads with quotas, a separate worker tier fed by a durable queue, and resource limits.
