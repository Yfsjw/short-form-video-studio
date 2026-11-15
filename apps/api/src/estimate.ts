import { clipLengthRanges } from './options.js';
import type { JobOptions } from './domain.js';
import { stageFraction } from './progress.js';

/**
 * How long a video takes, worked out from what this server has been seen to do (see speeds.ts for where the numbers come from). These are plain sums and
 * proportions over measured speeds: nothing here is a model that was trained, and what a person is shown is always called an estimate.
 */

/**
 * What the work costs on this server, in seconds of work for each second of video (or of clip). A speed that is not known is left out, and an
 * estimate that needs it is not made: a wrong number is worse than none.
 */
export interface Speeds {
  /** Taking the sound out of the video (and noting which sound it is). Per second of video. Small next to the others; left out it counts as nothing. */
  extractAudio?: number;
  /**
   * The speech engine listening. For each second of the windows it listens in (see `listenedSeconds`): a video of 45 s is listened to for 60. Learned from the videos this
   * server has finished; the start-up check cannot tell it (see `MeasuredSpeeds`).
   */
  listen?: number;
  /** Making a clip: cutting it, drawing the captions, saving it. Per second of clip. */
  render?: number;
}

/**
 * What a start-up check can measure. The speed of listening is not part of it: the check listens to a recording of 11 seconds, which whisper.cpp works on as one window of
 * 30 seconds, so it says what one window costs for a little speech and not how long a real video takes (see speeds.ts).
 */
export type MeasuredSpeeds = Omit<Speeds, 'listen'>;

/**
 * What the speech engine works on at a time. whisper.cpp listens to a video in windows of 30 seconds, and a window costs about the same whatever part of it is speech (it
 * always looks at a whole one): a video of 45 s is two windows, as one of 60 s is. A tail of less than a second is not listened to. The cost of listening is therefore
 * counted in windows and not in seconds of video. (A hosted service is not built like that, but a speed that is learned and used in the same way is right for it all the same.)
 */
export const LISTEN_WINDOW_SECONDS = 30;

/** The seconds a video of `videoSeconds` is listened to for: a whole number of windows, at least one. */
export function listenedSeconds(videoSeconds: number): number {
  const windows = Number.isFinite(videoSeconds) ? Math.max(1, Math.ceil((videoSeconds - 1) / LISTEN_WINDOW_SECONDS)) : 1;
  return windows * LISTEN_WINDOW_SECONDS;
}

/** What a video asks of the server. */
export interface Work {
  /** How long the video is, in seconds. */
  videoSeconds: number;
  /** How many clips are made at most. */
  clipCount: number;
  /** How long a clip usually is, in seconds. */
  clipSeconds: number;
}

/** The server's own defaults for what a person does not choose (CLIP_MAX_CANDIDATES and the length range of the clips). */
export interface WorkDefaults { clipCount: number; clipSeconds: { min: number; max: number }; }

/**
 * Where a clip is expected to lie between the shortest and the longest length allowed (0 is the shortest, 1 the longest) when nothing has been seen of how long
 * clips really come out on this server: the middle. What the finished videos show replaces it (see `learnClipShare` in speeds.ts).
 */
export const DEFAULT_CLIP_SHARE = 0.5;

/** The shortest and longest a clip may be for the length the person chose (`auto` is the server's own range). Nothing for a choice that is not known. */
export function clipRangeFor(clipLength: string, defaults: WorkDefaults): { min: number; max: number } | undefined {
  if (clipLength === 'auto') return defaults.clipSeconds;
  return Object.hasOwn(clipLengthRanges, clipLength) ? clipLengthRanges[clipLength as keyof typeof clipLengthRanges] : undefined;
}

/**
 * The work a video of `videoSeconds` asks for, given what the person chose. How long a clip is stands at `clipShare` of the way from the shortest to the longest length
 * allowed: the middle unless something else has been seen (a share that is not a number from 0 to 1 is the middle as well).
 */
export function workFor(options: JobOptions, videoSeconds: number, defaults: WorkDefaults, clipShare: number = DEFAULT_CLIP_SHARE): Work {
  const range = clipRangeFor(options.clipLength, defaults) ?? defaults.clipSeconds;
  const share = Number.isFinite(clipShare) && clipShare >= 0 && clipShare <= 1 ? clipShare : DEFAULT_CLIP_SHARE;
  return { videoSeconds, clipCount: options.clipCount ?? defaults.clipCount, clipSeconds: range.min + share * (range.max - range.min) };
}

export interface Estimate { extractSeconds: number; listenSeconds: number; renderSeconds: number; totalSeconds: number; }

const positive = (value: number | undefined): value is number => value !== undefined && Number.isFinite(value) && value > 0;

/**
 * How long making the clips of `work` takes, once the work has got there. Nothing when the speed of making a clip is not known, or when the work makes no sense. A
 * video too short to hold the clips asked for makes fewer (at least one), and a clip is never longer than the video.
 */
function renderOf(work: Work, speeds: Speeds): number | undefined {
  if (!positive(speeds.render)) return undefined;
  if (!positive(work.videoSeconds) || !positive(work.clipSeconds) || !(work.clipCount >= 1)) return undefined;
  const clips = Math.max(1, Math.min(Math.floor(work.clipCount), Math.floor(work.videoSeconds / work.clipSeconds)));
  return speeds.render * clips * Math.min(work.clipSeconds, work.videoSeconds);
}

/**
 * How long the whole of `work` takes, once it has started. Nothing when the speed of listening or of making a clip is not known, or when the work makes no
 * sense (see `renderOf` for the clips).
 */
export function estimateWork(work: Work, speeds: Speeds): Estimate | undefined {
  if (!positive(speeds.listen)) return undefined;
  const renderSeconds = renderOf(work, speeds);
  if (renderSeconds === undefined) return undefined;
  const extractSeconds = positive(speeds.extractAudio) ? speeds.extractAudio * work.videoSeconds : 0;
  const listenSeconds = speeds.listen * listenedSeconds(work.videoSeconds);
  return { extractSeconds, listenSeconds, renderSeconds, totalSeconds: extractSeconds + listenSeconds + renderSeconds };
}

/** Where a video that is being worked on is: its stage, how long it has been in it, and how far along the whole job reads (0 to 100). */
export interface Running { stage: string; stageSeconds: number; percent: number; }

/** What a stage has to have behind it before its own pace says more than the estimate does. */
const PACE_MIN_FRACTION = 0.02;
const PACE_MIN_SECONDS = 30;
/**
 * What listening has to have behind it before its own pace is trusted on its own, when no speed of listening has been learned and there is nothing else to go by. The
 * progress is told in steps of a sixtieth of the stage, so the fraction is only as exact as that, and a few percent can be a window or two of 30 seconds: early on
 * the pace can be far off, and later it is much better.
 */
const PACE_ALONE_MIN_FRACTION = 0.05;

/** What is left of a stage that began `elapsed` seconds ago and is `fraction` of the way through, judging by the pace it has shown, once it has shown enough of it (nothing before). */
function paceLeft(elapsed: number, fraction: number, minFraction: number): number | undefined {
  return fraction >= minFraction && elapsed >= PACE_MIN_SECONDS ? (elapsed * (1 - fraction)) / fraction : undefined;
}

/** A stage that began `elapsed` seconds ago and is `fraction` of the way through, expected to take `whole` seconds: what is left of it. */
function leftInStage(elapsed: number, fraction: number, whole: number): number {
  // Once the stage has shown its own pace that is the better guide, because it is this video on this server right now.
  // Before that, the estimate, never counting the stage as done early and never leaving less than a tenth of it to do.
  return paceLeft(elapsed, fraction, PACE_MIN_FRACTION) ?? Math.max(whole - elapsed, whole / 10) * (1 - fraction);
}

/** The stages before any heavy work: a video in them has all of it ahead. */
const notStarted = new Set(['queued', 'preparing_source', 'saving_source', 'restoring_source', 'waiting_for_capacity', 'waiting_to_retry', 'probing_video']);

/**
 * What a time that is told rests on besides the speed of making a clip: `learned` is the speeds this server has learned from the videos it finished (the usual case);
 * `own pace` is how far this video itself has got with being listened to, which is all there is while the server has not learned a speed of listening yet; `clips only`
 * is a video whose listening is over, so that only the clips are left and the speed of listening does not matter.
 */
export type Resting = 'learned' | 'own pace' | 'clips only';

/** What the time left of a video in `stage` rests on (see `Resting`) when the speeds of the server are `speeds`. */
export function restingOf(stage: string, speeds: Speeds): Resting {
  if (positive(speeds.listen)) return 'learned';
  return stage === 'transcribing' ? 'own pace' : 'clips only';
}

/**
 * How much longer a video that is being worked on needs, or nothing when it cannot be said (a stage that is not a stretch of work, a speed that is not
 * known). Each long stage reports how far along it is, so once it has shown its pace that is used instead of the estimate. The speed of listening is only
 * needed until then: a video that is being listened to tells how long that takes by how far it has got (once it has got far enough), and a video whose
 * listening is over has only its clips left, which need the speed of making a clip and nothing else. Nothing at all without that speed.
 */
export function timeLeft(running: Running, work: Work, speeds: Speeds): number | undefined {
  const render = renderOf(work, speeds);
  if (render === undefined) return undefined;
  const whole = estimateWork(work, speeds);
  const elapsed = Number.isFinite(running.stageSeconds) ? Math.max(0, running.stageSeconds) : 0;
  const { stage } = running;
  if (notStarted.has(stage)) return whole?.totalSeconds;
  const fraction = stageFraction(stage, running.percent) ?? 0;
  switch (stage) {
    case 'extracting_audio': return whole && Math.max(0, whole.extractSeconds - elapsed) + whole.listenSeconds + whole.renderSeconds;
    case 'transcribing': {
      if (whole) return leftInStage(elapsed, fraction, whole.listenSeconds) + render;
      const listening = paceLeft(elapsed, fraction, PACE_ALONE_MIN_FRACTION);
      return listening === undefined ? undefined : listening + render;
    }
    case 'reusing_transcript':
    case 'detecting_highlights': return render;
    case 'extracting_clips': return leftInStage(elapsed, fraction, render);
    default: return undefined;
  }
}

/**
 * When a video that waits will start. `busy` is how much longer each place that is in use has to run, `ahead` how long each video in front of this one
 * takes once it starts (they start in this order, each in the first place that is free), and `places` how many videos are worked on at once. Nothing
 * when any of it is not known.
 */
export function startsIn(busy: ReadonlyArray<number | undefined>, ahead: ReadonlyArray<number | undefined>, places: number): number | undefined {
  const free: number[] = [];
  for (const left of busy) {
    if (left === undefined || !Number.isFinite(left)) return undefined;
    free.push(Math.max(0, left));
  }
  while (free.length < places) free.push(0);
  for (const seconds of ahead) {
    if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
    free.sort((a, b) => a - b);
    free[0] = (free[0] ?? 0) + Math.max(0, seconds);
  }
  return Math.min(...free);
}

/** A time as a person would say it for something that is only an estimate: "less than a minute", "about 7 min", "about 35 min", "about 1 h 20 min", "about 4 h 30 min". */
export function roughly(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'a while';
  if (seconds < 60) return 'less than a minute';
  const minutes = seconds / 60;
  if (minutes < 10) return `about ${Math.max(1, Math.round(minutes))} min`;
  if (minutes < 60) { const nearest = Math.round(minutes / 5) * 5; return nearest >= 60 ? 'about 1 h' : `about ${nearest} min`; }
  const step = minutes < 180 ? 10 : 30;
  const total = Math.round(minutes / step) * step;
  const hours = Math.floor(total / 60); const rest = total % 60;
  return rest === 0 ? `about ${hours} h` : `about ${hours} h ${rest} min`;
}

/** Listening is stopped when it takes longer than the limit, so a video is only accepted when it is expected to need at most this share of that limit. */
export const LISTENING_SHARE_OF_LIMIT = 0.9;

/**
 * The longest video that can be listened to before the engine is stopped at `limitSeconds`, with a tenth of the limit kept in hand: a whole number of windows, so a
 * multiple of 30 s, and never less than one window, however slow the speed looks. A server that turned every video away would never finish one, so it could never find
 * out that it had become quicker again (the speeds are learned from finished videos), and a speed that says that not even one window fits is more likely a bad day than
 * the truth. Nothing when that cannot be told.
 */
export function longestListenable(speeds: Speeds, limitSeconds: number): number | undefined {
  if (!positive(speeds.listen) || !positive(limitSeconds)) return undefined;
  return Math.max(1, Math.floor((limitSeconds * LISTENING_SHARE_OF_LIMIT) / (speeds.listen * LISTEN_WINDOW_SECONDS) + 1e-9)) * LISTEN_WINDOW_SECONDS;
}

export type ListeningVerdict = { fits: true } | { fits: false; listenSeconds: number; longestSeconds: number };

/**
 * Whether a video of `videoSeconds` can be listened to before the engine is stopped at `limitSeconds`. A tenth of the limit is kept in hand, because a speed
 * is an estimate and a video that is stopped at the limit has cost all of that time for nothing. `longestSeconds` is the longest video that fits. Nothing when
 * the speed of listening is not known (then nothing is said against the video).
 */
export function listeningVerdict(videoSeconds: number, speeds: Speeds, limitSeconds: number): ListeningVerdict | undefined {
  const longestSeconds = longestListenable(speeds, limitSeconds);
  if (longestSeconds === undefined || !positive(videoSeconds)) return undefined;
  const covered = listenedSeconds(videoSeconds);
  return covered <= longestSeconds ? { fits: true } : { fits: false, listenSeconds: speeds.listen! * covered, longestSeconds };
}
