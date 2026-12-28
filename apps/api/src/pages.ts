import { longestWords } from './admission.js';
import { roomLineWords } from './disk.js';
import type { GeneratedClip, VideoJob } from './domain.js';
import { roughly } from './estimate.js';
import type { Forecast } from './forecast.js';
import { MAX_CLIP_COUNT, clipLengthRanges, outputSizeFor } from './options.js';
import { formatDuration, stageLabel, totalMilliseconds } from './progress.js';

/**
 * The pages people see. They are plain HTML with no JavaScript at all: a script that fails on someone's phone leaves a blank
 * page (it already happened once), while a form and a refresh tag keep working. Everything that comes from outside (file names,
 * stored error messages) goes through escapeHtml.
 */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const STYLE = `
  :root{--text:#14181f;--muted:#5b6472;--bg:#f4f6f9;--card:#fff;--line:#dfe3e9;--accent:#1a73e8;--accent-text:#fff;--good:#0f7a55;--bad:#b3261e;--bad-bg:#fdecea;--track:#e3e8ef}
  @media (prefers-color-scheme:dark){:root{--text:#eef1f5;--muted:#a3adbb;--bg:#10141a;--card:#181d25;--line:#2a313c;--accent:#5b9bff;--accent-text:#08101c;--good:#4cc79a;--bad:#ff8a80;--bad-bg:#3a1a18;--track:#2a313c}}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  main{max-width:560px;margin:0 auto;padding:24px 16px 48px}
  h1{font-size:1.6rem;line-height:1.2;margin:0 0 8px}
  .lead{color:var(--muted);margin:0 0 20px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px;margin:0 0 16px}
  .error{background:var(--bad-bg);border-color:var(--bad);color:var(--bad)}
  label.field{display:block;margin:0 0 14px}
  .label{display:block;font-weight:600;margin:0 0 4px}
  .hint,.muted{color:var(--muted);font-size:.9rem}
  input[type=file],input[type=password],input[type=text],input[type=number],select{width:100%;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--text);font:inherit}
  details{margin:4px 0 16px}
  summary{cursor:pointer;font-weight:600;padding:6px 0}
  details[open] summary{margin-bottom:10px}
  button,.btn{display:block;width:100%;text-align:center;padding:14px 16px;border:0;border-radius:12px;background:var(--accent);color:var(--accent-text);font:inherit;font-weight:700;text-decoration:none;cursor:pointer}
  .btn.secondary{background:transparent;color:var(--accent);border:1px solid var(--accent)}
  .danger{background:transparent;color:var(--bad);border:1px solid var(--bad)}
  .notice{white-space:pre-wrap;word-break:break-word;color:var(--muted);font-size:.9rem;margin:0}
  progress{width:100%;height:14px;border-radius:7px;overflow:hidden;appearance:none;-webkit-appearance:none;border:0;background:var(--track);display:block}
  progress::-webkit-progress-bar{background:var(--track)}
  progress::-webkit-progress-value{background:var(--accent);border-radius:7px}
  progress::-moz-progress-bar{background:var(--accent);border-radius:7px}
  .stage{font-weight:700;margin:0 0 10px}
  .row{display:flex;justify-content:space-between;gap:12px;align-items:baseline;margin:8px 0 0}
  video{display:block;width:100%;max-height:70vh;border-radius:10px;background:#000;margin:0 0 10px}
  .clip h2{font-size:1.05rem;margin:0 0 4px;word-break:break-word}
  .clip .meta{color:var(--muted);font-size:.9rem;margin:0 0 10px}
  .clip details{margin:12px 0 0}
  .clip ul{margin:6px 0 0;padding-left:20px;color:var(--muted);font-size:.9rem}
  .clip .btn{margin-top:10px}
  table{width:100%;border-collapse:collapse;font-size:.9rem}
  td{padding:4px 0;border-top:1px solid var(--line)} td:last-child{text-align:right;color:var(--muted)}
  .id{font-size:.75rem;color:var(--muted);margin-top:24px;word-break:break-all}
  a{color:var(--accent)}
`;

export function shell(title: string, body: string, options: { refreshSeconds?: number } = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${options.refreshSeconds ? `<meta http-equiv="refresh" content="${options.refreshSeconds}">` : ''}
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;
}

export interface UploadPageInfo {
  maxUploadMb: number;
  /** Clips made when the person does not choose a number (CLIP_MAX_CANDIDATES). */
  defaultClipCount: number;
  /** Clip length used when the person does not choose one, in seconds. */
  defaultClipSeconds: { min: number; max: number };
  /** The configured clip size; the "fast" choice is derived from it. */
  clipSize: { width: number; height: number };
  /** Set when a video needs a customer code with minutes (ADMIN_CODE). */
  paid?: { contact?: string };
  /** Whether this server can follow a face (FACE_FRAMING_ENABLED); the choice is only offered when it can. */
  faceFraming: boolean;
  /** CLIP_RETENTION_DAYS: how many days clips are kept (nothing is said when they are kept until a person deletes them). */
  retentionDays?: number;
  /** How busy the server is right now and what it turns away (nothing is said about it when this is left out). */
  now?: ServerNow;
}

/** What the upload page says about the server right now. Every time in it is an estimate. */
export interface ServerNow {
  /** Videos being worked on, and videos waiting for their turn (or getting ready for it). */
  running: number;
  waiting: number;
  /** How long, roughly, until a video uploaded now would start (0: at once). Nothing when it cannot be told. */
  startsInSeconds?: number;
  /** What that time rests on, in words. */
  basis?: string;
  /** Set when the server is full and turns new videos away, with the words it says it in (the same as in the answer to an upload that is turned away). */
  full?: { message: string };
  /** The longest video that works right now, and the limit that is behind it, in words ("1 hour"). Nothing when no video is turned away for its length. */
  longestVideo?: { seconds: number; limit: string };
  /** The most a video can be right now, given what is free on the disk of the server. Nothing when that cannot be told. */
  room?: { videoBytes: number };
}

const videos = (count: number) => `${count} video${count === 1 ? '' : 's'}`;
const MARGIN_NOTE = 'It can be off by a good margin.';

function serverNowCard(now: ServerNow, maxUploadMb: number): string {
  const lines: string[] = [];
  const timed = now.startsInSeconds !== undefined && now.startsInSeconds > 0;
  if (now.full) lines.push(now.full.message);
  else if (now.running === 0 && now.waiting === 0) lines.push('The server is free: a video uploaded now starts at once.');
  else {
    const turn = (count: number) => `${count === 1 ? 'is' : 'are'} waiting for ${count === 1 ? 'its' : 'their'} turn`;
    const doing = now.running && now.waiting ? `The server is working on ${videos(now.running)}, and ${now.waiting} more ${turn(now.waiting)}.`
      : now.running ? `The server is working on ${videos(now.running)}.` : `${videos(now.waiting)} ${turn(now.waiting)}.`;
    lines.push(`${doing}${now.startsInSeconds === undefined ? '' : now.startsInSeconds === 0 ? ' A video uploaded now starts at once.' : ` A video uploaded now should start in ${roughly(now.startsInSeconds)}.`}`);
  }
  if (now.longestVideo) lines.push(`${longestWords(now.longestVideo.seconds)} A longer video is turned away at once: listening to it would take more than the ${now.longestVideo.limit} this server allows.`);
  // What the disk has is told only when it is less than the limit the page names: otherwise it changes nothing for the person.
  if (now.room && now.room.videoBytes < maxUploadMb * 1_048_576) lines.push(roomLineWords(now.room.videoBytes));
  const note = (timed || now.longestVideo) && now.basis ? `<div class="muted" style="margin-top:8px">An estimate based on ${escapeHtml(now.basis)}. ${MARGIN_NOTE}</div>` : '';
  return `<div class="card${now.full ? ' error' : ''}"><div class="stage">Right now</div>${lines.map((line, index) => `<div${index ? ' style="margin-top:8px"' : ''}>${escapeHtml(line)}</div>`).join('')}${note}</div>`;
}

/** What a person is told about the time of a video that is waiting or being worked on: where it stands in line and how long it should take. All of it an estimate. */
function forecastLines(forecast: Forecast): string {
  const lines: string[] = [];
  if (forecast.ahead) {
    const { running, waiting } = forecast.ahead;
    const parts = [running ? `${videos(running)} being worked on` : '', waiting ? `${videos(waiting)} waiting` : ''].filter(Boolean);
    lines.push(parts.length ? `In front of yours: ${parts.join(' and ')}.` : 'Nothing is in front of yours.');
  }
  const { startsInSeconds: starts, finishesInSeconds: finishes } = forecast;
  if (starts !== undefined) lines.push(`${starts > 0 ? `It should start in ${roughly(starts)}` : 'It should start in a moment'}${finishes !== undefined ? ` and be done in ${roughly(finishes)}` : ''}.`);
  else if (finishes !== undefined) lines.push(`Time left: ${roughly(finishes)}.`);
  const figure = starts !== undefined || finishes !== undefined;
  return lines.map((line) => `<div style="margin-top:8px">${escapeHtml(line)}</div>`).join('') + (figure && forecast.basis ? `<div class="muted" style="margin-top:8px">An estimate based on ${escapeHtml(forecast.basis)}. ${MARGIN_NOTE}</div>` : '');
}

export function renderUploadPage(info: UploadPageInfo): string {
  const fast = outputSizeFor(info.clipSize, 'standard');
  // The picture size depends on the shape chosen below (1080x1920 vertical, 1920x1080 landscape), so the choice is named by what they all share: the short side.
  const sizeText = (size: { width: number; height: number }) => `${Math.min(size.width, size.height)}p`;
  const counts = Array.from({ length: MAX_CLIP_COUNT }, (_, index) => index + 1);
  return shell('Upload a video', `
<h1>Upload a video</h1>
<p class="lead">Choose a video (MP4, MOV, MKV, WebM, AVI or M4V) of up to ${info.maxUploadMb} MB.</p>
<p class="lead">It is turned into short clips with captions (vertical, unless you choose another shape under Options). The next page shows your clips as soon as they are ready.</p>
${info.now ? serverNowCard(info.now, info.maxUploadMb) : ''}
<form class="card" action="/upload" method="post" enctype="multipart/form-data">
  ${info.paid ? `<label class="field"><span class="label">Your code</span><input name="customerCode" type="password" autocomplete="off" required><span class="hint">A video costs its length in minutes. <a href="/balance">See how many you have left</a>.${info.paid.contact ? ` To get a code: ${escapeHtml(info.paid.contact)}` : ''}</span></label>` : ''}
  <label class="field"><span class="label">Video</span><input name="video" type="file" accept="video/*" required></label>
  <details>
    <summary>Options</summary>
    <label class="field"><span class="label">Number of clips</span>
      <select name="clipCount"><option value="">Automatic (up to ${info.defaultClipCount})</option>${counts.map((count) => `<option value="${count}">${count}</option>`).join('')}</select></label>
    <label class="field"><span class="label">Clip length</span>
      <select name="clipLength">
        <option value="">Automatic (${info.defaultClipSeconds.min}–${info.defaultClipSeconds.max} s)</option>
        <option value="short">Short (${clipLengthRanges.short.min}–${clipLengthRanges.short.max} s)</option>
        <option value="medium">Medium (${clipLengthRanges.medium.min}–${clipLengthRanges.medium.max} s)</option>
        <option value="long">Long (${clipLengthRanges.long.min}–${clipLengthRanges.long.max} s)</option>
      </select></label>
    <label class="field"><span class="label">Shape</span>
      <select name="aspect">
        <option value="vertical">Vertical 9:16 (Shorts, Reels, TikTok)</option>
        <option value="portrait">Portrait 4:5 (Instagram and Facebook posts)</option>
        <option value="square">Square 1:1</option>
        <option value="landscape">Landscape 16:9 (YouTube)</option>
      </select></label>
    <label class="field"><span class="label">Quality</span>
      <select name="quality"><option value="hd">Best (${sizeText(info.clipSize)})</option>${fast.width === info.clipSize.width ? '' : `<option value="standard">Faster (${sizeText(fast)})</option>`}</select></label>
    <label class="field"><span class="label">Captions</span>
      <select name="captionStyle">
        <option value="classic">Plain phrases</option>
        <option value="highlight">Phrases, the spoken word lit</option>
        <option value="pop">Big words that pop in</option>
        <option value="none">No captions</option>
      </select></label>
    <label class="field"><span class="label">Colour of the spoken word</span>
      <select name="captionAccent">
        <option value="gold">Gold</option>
        <option value="green">Green</option>
        <option value="cyan">Cyan</option>
        <option value="pink">Pink</option>
        <option value="red">Red</option>
      </select></label>
    <label class="field"><span class="label">Where the captions go</span>
      <select name="captionPosition">
        <option value="lower">Lower part (clear of the buttons)</option>
        <option value="middle">Middle</option>
        <option value="top">Top</option>
      </select></label>
    <label class="field"><span class="label">Caption size</span>
      <select name="captionSize">
        <option value="small">Small</option>
        <option value="medium" selected>Medium</option>
        <option value="large">Large</option>
      </select></label>
    <div class="hint">The colour is for the word being spoken, so it shows with the two styles that light a word. Where the captions go and their size apply to every style. The lower part keeps them clear of the buttons and titles that Shorts, Reels and TikTok draw over the bottom of the picture.</div>
    <label class="field"><span class="label">Framing</span>
      <select name="framing">
        <option value="center">Middle of the picture</option>${info.faceFraming ? `
        <option value="face">Follow a face (beta)</option>` : ''}
        <option value="fit">Whole picture, blurred background</option>
      </select></label>
    <div class="hint">A vertical clip is much narrower than most videos, so "Middle of the picture" keeps only about a third of the width (more for the squarer shapes, all of it for a landscape clip). "Whole picture" keeps everything in view (good for slides, screens and sport) and fills the empty space with a blurred copy of the picture.${info.faceFraming ? ' "Follow a face" moves the picture to keep a face in view: the most visible one, not necessarily whoever is talking. It takes a little longer.' : ''}</div>
  </details>
  <button type="submit">Upload video</button>
</form>
<p class="notice">Large videos take a while to upload over a mobile connection. Keep this page open and the screen on until the next page appears. Videos are processed one at a time, and videos over about 100 MB have not been tested on this server yet.</p>${info.retentionDays ? `
<p class="notice">${escapeHtml(keptFor(info.retentionDays))} Download the clips you want to keep.</p>` : ''}`);
}

/** How long clips are kept, in a sentence (for a number of days above 0). */
export function keptFor(days: number): string {
  return `Clips are deleted ${days === 1 ? 'a day' : `${days} days`} after they are made.`;
}

/** The day (UTC, as YYYY-MM-DD) a job that last changed at `updatedAt` is deleted when clips are kept for `days` days; nothing when the time is not a time. */
export function deletedOn(updatedAt: string, days: number): string | undefined {
  const finished = Date.parse(updatedAt);
  return Number.isFinite(finished) ? new Date(finished + days * 86_400_000).toISOString().slice(0, 10) : undefined;
}

export function renderMessagePage(title: string, message: string, link: { href: string; text: string } = { href: '/upload', text: 'Try again' }): string {
  return shell(title, `<h1>${escapeHtml(title)}</h1><div class="card error">${escapeHtml(message)}</div><p><a href="${escapeHtml(link.href)}">${escapeHtml(link.text)}</a></p>`);
}

/** Why a moment was picked, in the words of the rules that picked it. Nothing for a clip made before the reasons were stored. */
function whyThisMoment(clip: GeneratedClip): string {
  if (clip.score === null && !clip.reasons.length) return '';
  const reasons = clip.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join('');
  return `<details><summary>Why this moment${clip.score === null ? '' : ` · score ${Math.round(clip.score)} / 100`}</summary>
    <div class="hint">Chosen by plain rules over the transcript (words, pauses, length), not by an AI model.</div>${reasons ? `<ul>${reasons}</ul>` : ''}</details>`;
}

const STAGE_ORDER = ['preparing_source', 'saving_source', 'restoring_source', 'probing_video', 'extracting_audio', 'transcribing', 'reusing_transcript', 'detecting_highlights', 'extracting_clips'];

/**
 * `stopping` says that the person has stopped this video and the work on it is being cleaned up (the job still reads as being worked on until that is done).
 * A video that was stopped ends as "failed" in the stage "stopped"; the page says that the person stopped it, and shows nothing in the colour of an error.
 */
export function renderJobPage(job: VideoJob, clips: GeneratedClip[], now: number = Date.now(), options: { retentionDays?: number; stopping?: boolean; forecast?: Forecast } = {}): string {
  const stillWorking = job.status !== 'completed' && job.status !== 'failed';
  const stopping = stillWorking && options.stopping === true;
  const stopped = job.status === 'failed' && job.stage === 'stopped';
  const finished = job.status === 'completed';
  const readyClips = clips.filter((clip) => clip.status === 'completed');
  const unmadeClips = clips.filter((clip) => clip.status === 'failed').length;
  const elapsedMs = Math.max(0, now - Date.parse(job.createdAt));
  const clipUrl = (clip: GeneratedClip) => escapeHtml(`/api/jobs/${job.id}/clips/${clip.id}`);
  const length = (clip: GeneratedClip) => (clip.durationSeconds ? `${Math.round(clip.durationSeconds)} s` : '');
  const timings = STAGE_ORDER.filter((stage) => job.stageTimings[stage] !== undefined).map((stage) => `<tr><td>${escapeHtml(stageLabel(stage))}</td><td>${formatDuration(job.stageTimings[stage])}</td></tr>`).join('');

  const heading = finished ? 'Your clips' : stopped ? 'You stopped this video' : job.status === 'failed' ? 'This video could not be processed' : stopping ? 'Stopping your video' : 'Processing your video';
  const statusWord = stopped ? 'stopped' : stopping ? 'stopping' : job.status;
  const status = `
<div class="card ${job.status === 'failed' && !stopped ? 'error' : ''}">
  <div class="stage">Status: <strong>${statusWord}</strong>${finished || stopped || stopping || job.stage === job.status ? '' : ` (${escapeHtml(job.stage)})`}</div>
  ${stillWorking && !stopping ? `<div class="stage">${escapeHtml(stageLabel(job.stage))}</div><progress value="${job.progress}" max="100">${job.progress}%</progress><div class="row"><span>${job.progress}%</span><span class="muted">Running for ${formatDuration(elapsedMs)}</span></div>${options.forecast ? forecastLines(options.forecast) : ''}` : ''}
  ${job.status === 'failed' && job.errorMessage ? `<div style="margin-top:8px">${escapeHtml(job.errorMessage)}</div>` : ''}
  ${stillWorking && !stopping ? '<div class="muted" style="margin-top:8px">Still working -- this page refreshes itself every 5 seconds.</div>' : ''}
  ${stopping ? '<div style="margin-top:8px">Stopping this video. What was made so far is being thrown away.</div><div class="muted" style="margin-top:8px">This page refreshes itself every 5 seconds.</div>' : ''}
  ${stillWorking && !stopping && job.attempts > 1 ? `<div class="muted" style="margin-top:8px">Resumed automatically after the server restarted (attempt ${job.attempts}).</div>` : ''}
  ${finished ? `<div class="muted">Done in ${formatDuration(Object.keys(job.stageTimings).length ? totalMilliseconds(job.stageTimings) : Math.max(0, Date.parse(job.updatedAt) - Date.parse(job.createdAt)))}.${unmadeClips ? ` ${unmadeClips} clip${unmadeClips === 1 ? '' : 's'} could not be made.` : ''}</div>` : ''}
</div>`;

  // While the job runs the page reloads itself, which would cut off a video that is playing, so players only appear once it is over.
  const clipSection = finished
    ? readyClips.map((clip, index) => `
<section class="card clip">
  <h2>${clip.title ? escapeHtml(clip.title) : `Clip ${index + 1}`}</h2>
  <div class="meta">Clip ${index + 1}${length(clip) ? ` · ${length(clip)}` : ''}</div>${clip.framing ? `
  <div class="meta">${escapeHtml(clip.framing)}</div>` : ''}
  <video controls playsinline preload="metadata" src="${clipUrl(clip)}#t=0.1"></video>
  <a class="btn" href="${clipUrl(clip)}?download=1">Download clip (${length(clip)})</a>
  ${whyThisMoment(clip)}
</section>`).join('')
    : readyClips.map((clip) => `<a class="btn" style="margin:0 0 12px" href="${clipUrl(clip)}?download=1">Download clip (${length(clip)})</a>`).join('');

  const over = finished || job.status === 'failed';
  const until = options.retentionDays ? deletedOn(job.updatedAt, options.retentionDays) : undefined;
  const keeping = finished && readyClips.length && options.retentionDays
    ? `<p class="muted">${escapeHtml(keptFor(options.retentionDays))}${until ? ` These are kept until ${until}.` : ''} Download the clips you want to keep.</p>` : '';
  return shell('Job status', `
<h1>${heading}</h1>
<p class="lead" style="word-break:break-word">${escapeHtml(job.originalFilename)}</p>
${status}
${clipSection}
${timings && finished ? `<details class="card"><summary>Where the time went</summary><table>${timings}</table></details>` : ''}
${keeping}
<p><a href="/upload">Upload another video</a></p>${over ? `
<p><a class="btn danger" href="/jobs/${escapeHtml(job.id)}/delete">${finished ? 'Delete this video and its clips' : 'Delete this job'}</a></p>` : ''}${stillWorking && !stopping ? `
<p><a class="btn danger" href="/jobs/${escapeHtml(job.id)}/stop">Stop this video</a></p>` : ''}
<p class="id">Job ${escapeHtml(job.id)}</p>`, { refreshSeconds: stillWorking ? 5 : undefined });
}

/** Asks once more before a video is stopped: the work on it ends and what was made so far is thrown away, which cannot be brought back. */
export function renderStopConfirmPage(job: VideoJob): string {
  const id = escapeHtml(job.id);
  return shell('Stop this video?', `
<h1>Stop this video?</h1>
<p class="lead" style="word-break:break-word">${escapeHtml(job.originalFilename)}</p>
<div class="card">The work on it ends now, and what was made so far is thrown away. It cannot be picked up again: to get clips from this video, upload it again.</div>
<form method="post" action="/jobs/${id}/stop"><button type="submit" class="danger">Yes, stop it</button></form>
<p><a href="/jobs/${id}">No, let it go on</a></p>`);
}

/** Asks once more before a job is deleted: what is deleted for good cannot be brought back. */
export function renderDeleteConfirmPage(job: VideoJob): string {
  const id = escapeHtml(job.id);
  return shell('Delete this video?', `
<h1>Delete this video?</h1>
<p class="lead" style="word-break:break-word">${escapeHtml(job.originalFilename)}</p>
<div class="card">The clips made from it, its transcript and the record of this job are deleted for good. This cannot be undone. Clips you already downloaded stay where you saved them.</div>
<form method="post" action="/jobs/${id}/delete"><button type="submit" class="danger">Yes, delete it for good</button></form>
<p><a href="/jobs/${id}">No, keep it</a></p>`);
}

/** What is shown after a job was deleted. */
export function renderDeletedPage(): string {
  return shell('Deleted', `
<h1>Deleted</h1>
<div class="card">The clips, the transcript and the record of the job were deleted.</div>
<p><a href="/upload">Upload another video</a></p>`);
}

/** The page where the access code is typed (see access.ts). `next` is where the person goes afterwards; it has been checked by safeNextPath. */
export function renderLoginPage(info: { next: string; problem?: 'wrong' | { waitSeconds: number } }): string {
  const problem = info.problem === undefined ? '' : info.problem === 'wrong'
    ? '<div class="card error">That code is not right.</div>'
    : `<div class="card error">Too many wrong codes. Try again in ${Math.max(1, Math.ceil(info.problem.waitSeconds / 60))} minute${info.problem.waitSeconds > 60 ? 's' : ''}.</div>`;
  return shell('Access code', `
<h1>Access code</h1>
<p class="lead">This service is private. Type the access code you were given.</p>${problem}
<form class="card" action="/login" method="post">
  <label class="field"><span class="label">Access code</span><input name="code" type="password" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" required autofocus></label>
  <input type="hidden" name="next" value="${escapeHtml(info.next)}">
  <button type="submit">Open</button>
</form>`);
}
