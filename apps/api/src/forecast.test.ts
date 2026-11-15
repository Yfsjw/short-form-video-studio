import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultJobOptions, type VideoJob } from './domain.js';
import type { Running } from './estimate.js';
import { forecastFor, loadOf, placeFreesIn, type ForecastSources } from './forecast.js';
import type { QueueView } from './pipeline.js';
import type { KnownSpeeds } from './speeds.js';

const near = (actual: number | undefined, expected: number, message?: string) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-6, message ?? `${actual} is not ${expected}`);

/** What a ten-minute video asks of the live server (see the README): 12 s to take the sound out, 2040 s to listen, 408 s for three clips of 40 s. */
const learned: KnownSpeeds = { speeds: { extractAudio: 0.02, listen: 3.4, render: 3.4 }, sources: { extractAudio: { kind: 'learned', samples: 7 }, listen: { kind: 'learned', samples: 7 }, render: { kind: 'learned', samples: 7 } } };
const LISTEN = 2040; const RENDER = 408; const WHOLE = 12 + LISTEN + RENDER;
const BASIS = 'how long this server took for its last 7 videos';

const job = (id: string, extra: Partial<VideoJob> = {}): VideoJob => ({ id, originalFilename: 'v.mp4', storedFilename: 'v.mp4', mimeType: 'video/mp4', sizeBytes: 1, status: 'queued', stage: 'waiting_for_capacity', errorMessage: null, durationSeconds: 600, width: 1920, height: 1080, createdAt: '2026-11-11T00:00:00.000Z', updatedAt: '2026-11-11T00:00:00.000Z', sourceStorageKey: null, attempts: 1, options: defaultJobOptions, stageTimings: {}, progress: 4, ...extra });
/** Half way through listening to a ten-minute video, after 1000 s: 1000 s of listening and the three clips are left. */
const halfWayListening: Running = { stage: 'transcribing', stageSeconds: 1000, percent: 40 };
const LEFT_HALF_WAY = 1000 + RENDER;

function sourcesFor(view: Partial<QueueView>, jobs: VideoJob[], states: Record<string, Running>, extra: { speeds?: KnownSpeeds } = {}) {
  const calls = { jobs: [] as string[][], speeds: 0 };
  const sources: ForecastSources = {
    queue: () => ({ places: 1, running: [], waiting: [], other: 0, ...view }),
    runState: (id) => states[id],
    jobs: async (ids) => { calls.jobs.push(ids); return jobs.filter((candidate) => ids.includes(candidate.id)); },
    speeds: async () => { calls.speeds += 1; return extra.speeds ?? learned; },
    defaults: { clipCount: 3, clipSeconds: { min: 20, max: 60 } },
  };
  return { sources, calls };
}

test('a video that is over says nothing about time, and neither does one that this process is not working on', async () => {
  // The two that are over are still in the line for the instant before it forgets them.
  const { sources } = sourcesFor({ running: ['other', 'done', 'broken'] }, [], {});
  assert.equal(await forecastFor(job('done', { status: 'completed', stage: 'clip_extraction_complete' }), sources), undefined);
  assert.equal(await forecastFor(job('broken', { status: 'failed', stage: 'failed' }), sources), undefined);
  assert.equal(await forecastFor(job('elsewhere'), sources), undefined, 'a job that is getting its video ready, or that another server has, is neither working nor waiting here');
});

test('a video that is being worked on says how long is left, from the pace it has shown, and what that rests on', async () => {
  const { sources, calls } = sourcesFor({ running: ['r1'] }, [], { r1: halfWayListening });
  const forecast = await forecastFor(job('r1', { status: 'processing', stage: 'transcribing', progress: 40 }), sources);
  assert.deepEqual(Object.keys(forecast ?? {}).sort(), ['basis', 'finishesInSeconds']);
  near(forecast?.finishesInSeconds, LEFT_HALF_WAY);
  assert.equal(forecast?.basis, BASIS);
  assert.deepEqual(calls.jobs, [], 'nothing else has to be read for a video that is being worked on');
});

test('nothing is said about time when the length of the video, the state of the work or the speed of the server is not known, and then nothing is said about what it rests on either', async () => {
  const running = (id: string, extra: Partial<VideoJob> = {}) => job(id, { status: 'processing', stage: 'transcribing', ...extra });
  const known = sourcesFor({ running: ['a'] }, [], { a: halfWayListening });
  assert.deepEqual(await forecastFor(running('a', { durationSeconds: null }), known.sources), {}, 'length not known');
  const noState = sourcesFor({ running: ['a'] }, [], {});
  assert.deepEqual(await forecastFor(running('a'), noState.sources), {}, 'no state (the video was just picked up, or just finished)');
  const noSpeed = sourcesFor({ running: ['a'] }, [], { a: halfWayListening }, { speeds: { speeds: {}, sources: {} } });
  assert.deepEqual(await forecastFor(running('a'), noSpeed.sources), {}, 'no speed known');
});

test('a video that waits says how many are in front of it, and when it starts and ends: when the one that works is done, and then the ones in front, one after the other', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' }), job('w1'), job('w2'), job('w3')];
  const { sources, calls } = sourcesFor({ running: ['r1'], waiting: ['w1', 'w2', 'w3'] }, jobs, { r1: halfWayListening });
  const first = await forecastFor(jobs[1]!, sources);
  assert.deepEqual(first?.ahead, { running: 1, waiting: 0 });
  near(first?.startsInSeconds, LEFT_HALF_WAY); near(first?.finishesInSeconds, LEFT_HALF_WAY + WHOLE);
  assert.equal(first?.basis, BASIS);
  const second = await forecastFor(jobs[2]!, sources);
  assert.deepEqual(second?.ahead, { running: 1, waiting: 1 });
  near(second?.startsInSeconds, LEFT_HALF_WAY + WHOLE); near(second?.finishesInSeconds, LEFT_HALF_WAY + 2 * WHOLE);
  const third = await forecastFor(jobs[3]!, sources);
  assert.deepEqual(third?.ahead, { running: 1, waiting: 2 });
  near(third?.startsInSeconds, LEFT_HALF_WAY + 2 * WHOLE);
  assert.deepEqual(calls.jobs.map((ids) => [...ids].sort()), [['r1'], ['r1', 'w1'], ['r1', 'w1', 'w2']].map((ids) => [...ids].sort()), 'only the video that works and those in front of this one are read, never those behind it');
});

test('with two places the video that waits starts when the first of them is free', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' }), job('r2', { status: 'processing', stage: 'extracting_clips' }), job('w1')];
  const { sources } = sourcesFor({ places: 2, running: ['r1', 'r2'], waiting: ['w1'] }, jobs, { r1: halfWayListening, r2: { stage: 'extracting_clips', stageSeconds: 0, percent: 72 } });
  const forecast = await forecastFor(jobs[2]!, sources);
  near(forecast?.startsInSeconds, RENDER, 'the one that is only making its clips is done first');
  near(forecast?.finishesInSeconds, RENDER + WHOLE);
});

test('a video behind one whose length is not known is told how many are in front of it, and no time', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' }), job('w1', { durationSeconds: null }), job('w2')];
  const { sources } = sourcesFor({ running: ['r1'], waiting: ['w1', 'w2'] }, jobs, { r1: halfWayListening });
  assert.deepEqual(await forecastFor(jobs[2]!, sources), { ahead: { running: 1, waiting: 1 } });
  const unknownRunning = sourcesFor({ running: ['r1'], waiting: ['w2'] }, [job('r1', { durationSeconds: null }), job('w2')], { r1: halfWayListening });
  assert.deepEqual(await forecastFor(job('w2'), unknownRunning.sources), { ahead: { running: 1, waiting: 0 } }, 'nor behind one that works on a video whose length is not known');
});

test('a video whose own length is not known is told when it starts, but not when it ends', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' }), job('w1', { durationSeconds: null })];
  const { sources } = sourcesFor({ running: ['r1'], waiting: ['w1'] }, jobs, { r1: halfWayListening });
  const forecast = await forecastFor(jobs[1]!, sources);
  near(forecast?.startsInSeconds, LEFT_HALF_WAY);
  assert.equal(forecast?.finishesInSeconds, undefined);
  assert.equal(forecast?.basis, BASIS);
});

test('a video that waits with nothing working in front of it starts at once', async () => {
  const jobs = [job('w1')];
  const { sources } = sourcesFor({ running: [], waiting: ['w1'] }, jobs, {});
  const forecast = await forecastFor(jobs[0]!, sources);
  assert.equal(forecast?.startsInSeconds, 0); near(forecast?.finishesInSeconds, WHOLE);
});

test('a server that does no work and has nobody waiting is free at once, and nothing needs to be read to say so', async () => {
  const { sources, calls } = sourcesFor({}, [], {});
  assert.deepEqual(await loadOf(sources), { running: 0, waiting: 0, places: 1, newVideoStartsInSeconds: 0 });
  assert.deepEqual(calls, { jobs: [], speeds: 0 });
  const two = sourcesFor({ places: 2, running: ['r1'] }, [], {});
  assert.deepEqual(await loadOf(two.sources), { running: 1, waiting: 0, places: 2, newVideoStartsInSeconds: 0 }, 'a place is free');
});

test('a free place is not a free server while videos wait for it: the video that waits takes it, and a video uploaded now starts when the next place frees up', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' }), job('w1')];
  const { sources } = sourcesFor({ places: 2, running: ['r1'], waiting: ['w1'] }, jobs, { r1: halfWayListening });
  const load = await loadOf(sources);
  assert.equal(load.waiting, 1);
  near(load.newVideoStartsInSeconds, LEFT_HALF_WAY, 'not 0: the free place goes to the video that waits, and the other is busy until it is done');
});

test('how busy the server is says how many work and wait, and when a video uploaded now would start: after the one that works and all that wait', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' }), job('w1'), job('w2')];
  const busy = sourcesFor({ running: ['r1'] }, jobs, { r1: halfWayListening });
  const one = await loadOf(busy.sources);
  assert.deepEqual({ ...one, newVideoStartsInSeconds: undefined }, { running: 1, waiting: 0, places: 1, newVideoStartsInSeconds: undefined, basis: BASIS });
  near(one.newVideoStartsInSeconds, LEFT_HALF_WAY);
  const full = sourcesFor({ running: ['r1'], waiting: ['w1', 'w2'] }, jobs, { r1: halfWayListening });
  const three = await loadOf(full.sources);
  assert.equal(three.waiting, 2);
  near(three.newVideoStartsInSeconds, LEFT_HALF_WAY + 2 * WHOLE);
});

test('videos that are still getting ready are counted as waiting, but no time is told, because where they will stand in the line and how long they are is not known', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' })];
  const { sources, calls } = sourcesFor({ running: ['r1'], other: 2 }, jobs, { r1: halfWayListening });
  assert.deepEqual(await loadOf(sources), { running: 1, waiting: 2, places: 1 });
  assert.deepEqual(calls, { jobs: [], speeds: 0 });
});

test('no time is told when the speed of the server is not known', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' })];
  const { sources } = sourcesFor({ running: ['r1'] }, jobs, { r1: halfWayListening }, { speeds: { speeds: {}, sources: {} } });
  assert.deepEqual(await loadOf(sources), { running: 1, waiting: 0, places: 1 });
});

test('the line moves when the first place frees up: at once when one is free, otherwise when the video that has least left is done', async () => {
  const jobs = [job('r1', { status: 'processing', stage: 'transcribing' }), job('r2', { status: 'processing', stage: 'extracting_clips' })];
  assert.equal(await placeFreesIn(sourcesFor({}, [], {}).sources), 0, 'nobody works');
  assert.equal(await placeFreesIn(sourcesFor({ places: 2, running: ['r1'] }, jobs, { r1: halfWayListening }).sources), 0, 'a place is free');
  near(await placeFreesIn(sourcesFor({ running: ['r1'], waiting: ['w1'] }, jobs, { r1: halfWayListening }).sources), LEFT_HALF_WAY);
  const two = sourcesFor({ places: 2, running: ['r1', 'r2'], waiting: ['w1'] }, jobs, { r1: halfWayListening, r2: { stage: 'extracting_clips', stageSeconds: 0, percent: 72 } });
  near(await placeFreesIn(two.sources), RENDER, 'the one that is only making its clips is done first');
});

test('it is not said when the line moves if a video that works has a length that is not known, or the speed of the server is not', async () => {
  const unknownLength = sourcesFor({ running: ['r1'] }, [job('r1', { status: 'processing', stage: 'transcribing', durationSeconds: null })], { r1: halfWayListening });
  assert.equal(await placeFreesIn(unknownLength.sources), undefined);
  const unknownSpeed = sourcesFor({ running: ['r1'] }, [job('r1', { status: 'processing', stage: 'transcribing' })], { r1: halfWayListening }, { speeds: { speeds: {}, sources: {} } });
  assert.equal(await placeFreesIn(unknownSpeed.sources), undefined);
});

// ---- Before the server has learned how long listening takes ----

/** A server that has only measured, when it started, how long making a clip takes (3.4 s for each second of clip, as the live one did): it has not learned a speed of listening. */
const startUpOnly: KnownSpeeds = { speeds: { extractAudio: 0.02, render: 3.4 }, sources: { extractAudio: { kind: 'measured' }, render: { kind: 'measured' } } };
const CLIPS_BASIS = 'a test this server made when it started, of how long a clip takes';
const PACE_BASIS = `how fast the listening is going right now, and ${CLIPS_BASIS}`;
const makingClips: Running = { stage: 'extracting_clips', stageSeconds: 0, percent: 72 };
const running = (id: string, stage = 'transcribing') => job(id, { status: 'processing', stage });

test('without a speed of listening, a video that is being listened to tells how long is left from its own pace, once that says something, and says that this is what it rests on', async () => {
  const { sources } = sourcesFor({ running: ['r1'] }, [], { r1: halfWayListening }, { speeds: startUpOnly });
  const forecast = await forecastFor(running('r1'), sources);
  assert.deepEqual(Object.keys(forecast ?? {}).sort(), ['basis', 'finishesInSeconds']);
  near(forecast?.finishesInSeconds, LEFT_HALF_WAY); assert.equal(forecast?.basis, PACE_BASIS);
  // It has not got far enough (3.3% of the way), or has not run for long enough (20 s): nothing is told, and nothing is said about what it rests on.
  for (const state of [{ stage: 'transcribing', stageSeconds: 100, percent: 12 }, { stage: 'transcribing', stageSeconds: 20, percent: 40 }, { stage: 'transcribing', stageSeconds: 0, percent: 10 }]) {
    assert.deepEqual(await forecastFor(running('r1'), sourcesFor({ running: ['r1'] }, [], { r1: state }, { speeds: startUpOnly }).sources), {}, JSON.stringify(state));
  }
});

test('without a speed of listening, a video whose listening is over tells how long its clips take, and that is all it rests on', async () => {
  for (const [stage, state] of [['reusing_transcript', { stage: 'reusing_transcript', stageSeconds: 1, percent: 10 }], ['detecting_highlights', { stage: 'detecting_highlights', stageSeconds: 1, percent: 70 }], ['extracting_clips', makingClips]] as const) {
    const forecast = await forecastFor(running('r1', stage), sourcesFor({ running: ['r1'] }, [], { r1: state }, { speeds: startUpOnly }).sources);
    near(forecast?.finishesInSeconds, RENDER, stage); assert.equal(forecast?.basis, CLIPS_BASIS, stage);
  }
  const oneOfThree: Running = { stage: 'extracting_clips', stageSeconds: 100, percent: 81 };
  near((await forecastFor(running('r1', 'extracting_clips'), sourcesFor({ running: ['r1'] }, [], { r1: oneOfThree }, { speeds: startUpOnly }).sources))?.finishesInSeconds, 200, 'one of three clips done after 100 s: two more like it');
  // Before the listening there is nothing to go by.
  for (const stage of ['probing_video', 'extracting_audio']) assert.deepEqual(await forecastFor(running('r1', stage), sourcesFor({ running: ['r1'] }, [], { r1: { stage, stageSeconds: 3, percent: 6 } }, { speeds: startUpOnly }).sources), {}, stage);
});

test('when the speed of listening is learned, what a time rests on is what it always was, whatever stage the video is in', async () => {
  for (const state of [halfWayListening, makingClips, { stage: 'reusing_transcript', stageSeconds: 1, percent: 10 }]) {
    const forecast = await forecastFor(running('r1', state.stage), sourcesFor({ running: ['r1'] }, [], { r1: state }).sources);
    assert.equal(forecast?.basis, BASIS, state.stage);
  }
});

test('a video that waits behind one that is being listened to is told when it starts, from the pace of that listening, but not when it ends: how long its own listening takes is not known', async () => {
  const jobs = [running('r1'), job('w1')];
  const { sources } = sourcesFor({ running: ['r1'], waiting: ['w1'] }, jobs, { r1: halfWayListening }, { speeds: startUpOnly });
  const forecast = await forecastFor(jobs[1]!, sources);
  assert.deepEqual(forecast?.ahead, { running: 1, waiting: 0 });
  near(forecast?.startsInSeconds, LEFT_HALF_WAY); assert.equal(forecast?.finishesInSeconds, undefined); assert.equal(forecast?.basis, PACE_BASIS);
  const afterClips = sourcesFor({ running: ['r1'], waiting: ['w1'] }, [running('r1', 'extracting_clips'), job('w1')], { r1: makingClips }, { speeds: startUpOnly });
  const second = await forecastFor(job('w1'), afterClips.sources);
  near(second?.startsInSeconds, RENDER); assert.equal(second?.basis, CLIPS_BASIS);
  // With two places the one that is free first decides, and what is said rests on the rougher of the two times that are known.
  const two = sourcesFor({ places: 2, running: ['r1', 'r2'], waiting: ['w1'] }, [running('r1'), running('r2', 'extracting_clips'), job('w1')], { r1: halfWayListening, r2: makingClips }, { speeds: startUpOnly });
  const third = await forecastFor(job('w1'), two.sources);
  near(third?.startsInSeconds, RENDER, 'the one that is making its clips is done first'); assert.equal(third?.basis, PACE_BASIS);
});

test('a video that waits behind another that waits is told nothing about time without a speed of listening, because how long the one in front takes is not known', async () => {
  const jobs = [running('r1'), job('w1'), job('w2')];
  const { sources } = sourcesFor({ running: ['r1'], waiting: ['w1', 'w2'] }, jobs, { r1: halfWayListening }, { speeds: startUpOnly });
  assert.deepEqual(await forecastFor(jobs[2]!, sources), { ahead: { running: 1, waiting: 1 } });
  assert.deepEqual(await forecastFor(job('w1'), sourcesFor({ running: ['r1'], waiting: ['w1'] }, [running('r1'), job('w1')], {}, { speeds: startUpOnly }).sources), { ahead: { running: 1, waiting: 0 } }, 'nor behind a video that works but has told nothing yet');
});

test('how busy the server is tells when a video uploaded now would start from the pace of the listening, and what that rests on; with videos waiting it tells nothing, as before', async () => {
  const jobs = [running('r1'), job('w1')];
  const one = await loadOf(sourcesFor({ running: ['r1'] }, jobs, { r1: halfWayListening }, { speeds: startUpOnly }).sources);
  assert.deepEqual({ ...one, newVideoStartsInSeconds: undefined }, { running: 1, waiting: 0, places: 1, newVideoStartsInSeconds: undefined, basis: PACE_BASIS });
  near(one.newVideoStartsInSeconds, LEFT_HALF_WAY);
  const clips = await loadOf(sourcesFor({ running: ['r1'] }, jobs, { r1: makingClips }, { speeds: startUpOnly }).sources);
  near(clips.newVideoStartsInSeconds, RENDER); assert.equal(clips.basis, CLIPS_BASIS);
  assert.deepEqual(await loadOf(sourcesFor({ running: ['r1'], waiting: ['w1'] }, jobs, { r1: halfWayListening }, { speeds: startUpOnly }).sources), { running: 1, waiting: 1, places: 1 });
  assert.deepEqual(await loadOf(sourcesFor({ running: ['r1'] }, jobs, { r1: { stage: 'transcribing', stageSeconds: 5, percent: 10 } }, { speeds: startUpOnly }).sources), { running: 1, waiting: 0, places: 1 }, 'a video that has told nothing yet');
});

test('the line moves when the video that has least left is done, which can be told from its pace without a speed of listening', async () => {
  const jobs = [running('r1'), job('w1')];
  near(await placeFreesIn(sourcesFor({ running: ['r1'], waiting: ['w1'] }, jobs, { r1: halfWayListening }, { speeds: startUpOnly }).sources), LEFT_HALF_WAY);
  assert.equal(await placeFreesIn(sourcesFor({ running: ['r1'], waiting: ['w1'] }, jobs, { r1: { stage: 'transcribing', stageSeconds: 5, percent: 10 } }, { speeds: startUpOnly }).sources), undefined);
});

test('the clips of a video are as long as the finished videos showed they come out, for the length that was chosen, and the times follow', async () => {
  const sure: KnownSpeeds = { ...learned, clipShare: { value: 0.8, samples: 5 } };   // the clips of the last five videos lay four fifths of the way from the shortest to the longest length
  // Three clips of 52 s (four fifths of the way from 20 to 60) instead of 40 s.
  const render = 3.4 * 3 * 52;
  const reusing: Running = { stage: 'reusing_transcript', stageSeconds: 1, percent: 10 };
  near((await forecastFor(running('r1', 'reusing_transcript'), sourcesFor({ running: ['r1'] }, [], { r1: reusing }, { speeds: sure }).sources))?.finishesInSeconds, render);
  const waiting = await forecastFor(job('w1'), sourcesFor({ waiting: ['w1'] }, [job('w1')], {}, { speeds: sure }).sources);
  near(waiting?.finishesInSeconds, 12 + LISTEN + render, 'a video that waits has its clips counted the same way');
  // The share is of the range that was chosen: 15 to 30 s for "short", which is 27 s.
  const short = job('w2', { options: { ...defaultJobOptions, clipLength: 'short' } });
  near((await forecastFor(short, sourcesFor({ waiting: ['w2'] }, [short], {}, { speeds: sure }).sources))?.finishesInSeconds, 12 + LISTEN + 3.4 * 3 * 27);
  // And the same video with nothing seen is told as it always was.
  near((await forecastFor(job('w1'), sourcesFor({ waiting: ['w1'] }, [job('w1')], {}).sources))?.finishesInSeconds, WHOLE);
  // The load of the server counts the clips of the video in line with the same length.
  const line = [running('r1', 'reusing_transcript')];
  near((await loadOf(sourcesFor({ running: ['r1'] , waiting: ['w1'] }, [...line, job('w1')], { r1: reusing }, { speeds: sure }).sources)).newVideoStartsInSeconds, render + 12 + LISTEN + render);
});
