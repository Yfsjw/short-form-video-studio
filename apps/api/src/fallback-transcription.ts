import type { TranscriptInput, TranscriptionEngine } from './transcription.js';

// Transcripts made by the stand-in. They are not kept for reuse: the key they would be kept under names the other engine.
const standIns = new WeakSet<TranscriptInput>();
export const wasMadeByStandIn = (segments: TranscriptInput) => standIns.has(segments);

type Log = { warn: (fields: object, message: string) => void };

/**
 * The hosted service first; when it fails for whatever reason (its free allowance is used up, it is down, the key is wrong), the engine on this
 * machine does the work, so a customer's video is slower instead of lost. A stop of the job is not a failure and is never taken over.
 */
export class FallbackTranscriber implements TranscriptionEngine {
  constructor(
    private readonly primary: TranscriptionEngine, private readonly standIn: TranscriptionEngine,
    /** Whether the engine on this machine is installed. */
    private readonly standInThere: () => boolean, private readonly logger: Log = console as unknown as Log,
  ) {}

  get cacheKey(): string | undefined { return this.primary.cacheKey; }

  async transcribe(audioPath: string, workDir: string, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<TranscriptInput> {
    try { return await this.primary.transcribe(audioPath, workDir, onProgress, signal); }
    catch (error) {
      if (signal?.aborted || !this.standInThere()) throw error;
      this.logger.warn({ err: error }, 'The hosted speech recognition failed; the speech is recognised on this machine instead, which takes longer');
      const segments = await this.standIn.transcribe(audioPath, workDir, onProgress, signal);
      standIns.add(segments);
      return segments;
    }
  }
}
