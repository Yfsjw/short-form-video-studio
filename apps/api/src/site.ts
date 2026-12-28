import { escapeHtml, shell } from './pages.js';

/** What the pages about the service need to know. Everything they say must be true of the server that shows them. */
export interface SiteInfo {
  maxUploadMb: number;
  /** CLIP_RETENTION_DAYS; nothing when clips are kept until a person deletes them. */
  retentionDays?: number;
  /** TRANSCRIPT_CACHE_DAYS: how long the transcript of a sound is kept after it was last used (0: not kept for reuse). */
  transcriptDays: number;
  /** Whether the sound is sent to another company's service to be turned into text. */
  hostedSpeech: boolean;
  /** Whether this server asks for an access code. */
  codeRequired: boolean;
  /** Set when a video needs a customer code with minutes. */
  paid?: { contact?: string };
}

const days = (count: number) => `${count} day${count === 1 ? '' : 's'}`;
const card = (title: string, text: string) => `<div class="card"><div class="stage">${escapeHtml(title)}</div><div>${escapeHtml(text)}</div></div>`;
const footer = '<p class="id"><a href="/">Home</a> · <a href="/upload">Upload</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a></p>';

export function renderHomePage(info: SiteInfo): string {
  return shell('Short Form Video Studio: turn long videos into short captioned clips', `
<h1>Turn a long video into short clips with captions</h1>
<p class="lead">Upload a talk, a podcast, an interview or a lesson. You get short clips ready for Shorts, Reels and TikTok. It works from a phone, with nothing to install.</p>
<p><a class="btn" href="/upload">Upload a video</a></p>
${info.codeRequired ? '<p class="muted">You need an access code to use it.</p>' : ''}
${info.paid ? card('Codes and minutes', `A video costs its length in minutes, taken from your code; they come back if no clip could be made.${info.paid.contact ? ` To get a code: ${info.paid.contact}` : ''}`) + '<p><a href="/balance">See how many minutes you have left</a></p>' : ''}
${card('1. Upload', `One video of up to ${info.maxUploadMb} MB (MP4, MOV, MKV, WebM, AVI or M4V), with speech in English.`)}
${card('2. Wait', 'The speech is turned into text, the strongest moments are picked from what is said, and each clip is cut and captioned. This server is small, so it can take several times as long as the video.')}
${card('3. Download', 'Watch each clip on the page and download the ones you want. Choose the number of clips, their length, the shape and the look of the captions before you upload.')}
<div class="card">The clips are picked and made by a program. Watch each one before you publish it.</div>
${footer}`);
}

export function renderPrivacyPage(info: SiteInfo): string {
  return shell('Privacy', `
<h1>Privacy</h1>
<p class="lead">What this service keeps of what you give it, and for how long.</p>
${card('Your video', 'It is stored while your clips are being made, and deleted when the job is over, whether it succeeded or failed.')}
${card('Clips, transcript and job record', `${info.retentionDays ? `Clips are deleted ${days(info.retentionDays)} after they are made.` : 'They are kept until they are deleted.'} The page of a finished video has a link to delete it with its clips.`)}
${info.transcriptDays > 0 ? card('Transcripts kept for reuse', `So that the same sound is not listened to twice, its transcript may be kept for ${days(info.transcriptDays)} after it was last used.`) : ''}
${card('Who can see your clips', 'There are no user accounts. Anyone who has the address of your video’s page can see, download and delete its clips, so share that address only with people you trust.')}
${card('Who else handles the data', `The service runs on Render, files are stored with Cloudflare R2, and records with Neon.${info.hostedSpeech ? ' The sound of your video is sent to an outside speech-recognition service to be turned into text.' : ''}`)}
${info.paid ? card('Codes', 'For a customer code the service keeps a fingerprint of it (not the code), its last four characters, a note about who it is for, and its minutes.') : ''}
${card('Logs and cookies', 'The server logs requests, including your network address, to find faults and stop abuse. There is no advertising or analytics tracking.' + (info.codeRequired ? ' One cookie remembers that you gave the access code.' : ''))}
${footer}`);
}

export function renderTermsPage(info: SiteInfo): string {
  return shell('Terms of use', `
<h1>Terms of use</h1>
<p class="lead">By uploading a video you agree to these terms.</p>
${card('Your content', 'Upload only videos you own or have permission to use, including the music, pictures and people in them. You are responsible for what you upload and for what you publish.')}
${card('Not allowed', 'Anything unlawful, sexual content involving minors, content that harasses or endangers people, and attempts to break or overload the service.')}
${card('No guarantee', 'The service is provided as it is. It can be slow, unavailable or wrong, and clips or captions can contain mistakes. Keep your own copy of your video and download the clips you want.')}
${card('Removal', 'Videos and clips that break these terms can be deleted and access can be refused.')}
${info.retentionDays ? card('How long clips stay', `Clips are deleted ${days(info.retentionDays)} after they are made.`) : ''}
${footer}`);
}
