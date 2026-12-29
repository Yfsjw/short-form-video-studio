import assert from 'node:assert/strict';
import test from 'node:test';
import { FallbackTranscriber, wasMadeByStandIn } from './fallback-transcription.js';
import type { TranscriptInput, TranscriptionEngine } from './transcription.js';

const said = (text: string): TranscriptInput => [{ segmentIndex: 0, startSeconds: 0, endSeconds: 1, text }];
const engine = (result: () => TranscriptInput, key = 'k'): TranscriptionEngine & { calls: number } => ({ calls: 0, cacheKey: key, async transcribe() { this.calls += 1; return result(); } });
const quiet = { warn: () => undefined };
const failing = () => engine(() => { throw new Error('HTTP 429'); }, 'hosted');

test('when the hosted service answers, the engine on this machine is left alone', async () => {
  const local = engine(() => said('local'));
  const both = new FallbackTranscriber(engine(() => said('hosted'), 'hosted'), local, () => true, quiet);
  const segments = await both.transcribe('a.wav', '.');
  assert.equal(segments[0].text, 'hosted'); assert.equal(local.calls, 0); assert.equal(wasMadeByStandIn(segments), false); assert.equal(both.cacheKey, 'hosted');
});

test('when the hosted service fails, this machine does the work, and what it made is marked so that it is not kept under the other engine', async () => {
  const warnings: string[] = [];
  const both = new FallbackTranscriber(failing(), engine(() => said('local')), () => true, { warn: (_fields, message) => warnings.push(message) });
  const segments = await both.transcribe('a.wav', '.');
  assert.equal(segments[0].text, 'local'); assert.equal(wasMadeByStandIn(segments), true); assert.equal(warnings.length, 1);
});

test('with nothing on this machine, or when the job was stopped, the failure stands and nothing else is started', async () => {
  const local = engine(() => said('local'));
  await assert.rejects(new FallbackTranscriber(failing(), local, () => false, quiet).transcribe('a.wav', '.'), /429/);
  const stopped = new AbortController(); stopped.abort(new Error('stopped by a person'));
  await assert.rejects(new FallbackTranscriber(failing(), local, () => true, quiet).transcribe('a.wav', '.', undefined, stopped.signal), /429/);
  assert.equal(local.calls, 0);
});
