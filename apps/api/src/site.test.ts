import assert from 'node:assert/strict';
import test from 'node:test';
import { renderHomePage, renderPrivacyPage, renderTermsPage, type SiteInfo } from './site.js';

const info: SiteInfo = { maxUploadMb: 500, transcriptDays: 30, hostedSpeech: false, codeRequired: false };

test('the home page leads to the upload page and names the real limit, with no script', () => {
  const page = renderHomePage(info);
  assert.match(page, /href="\/upload">Upload a video<\/a>/);
  assert.match(page, /up to 500 MB/);
  assert.doesNotMatch(page, /<script/i);
  assert.doesNotMatch(page, /access code/);
  assert.match(renderHomePage({ ...info, codeRequired: true }), /You need an access code/);
});

test('the privacy page says only what this server does', () => {
  const plain = renderPrivacyPage(info);
  assert.match(plain, /kept until they are deleted/);
  assert.match(plain, /kept for 30 days after it was last used/);
  assert.doesNotMatch(plain, /outside speech-recognition|cookie remembers/);
  const other = renderPrivacyPage({ ...info, retentionDays: 1, transcriptDays: 0, hostedSpeech: true, codeRequired: true });
  assert.match(other, /Clips are deleted 1 day after/);
  assert.doesNotMatch(other, /Transcripts kept for reuse/);
  assert.match(other, /outside speech-recognition service/);
  assert.match(other, /One cookie remembers/);
});

test('the terms put the right to the content on the person who uploads it', () => {
  assert.match(renderTermsPage(info), /Upload only videos you own or have permission to use/);
  assert.match(renderTermsPage({ ...info, retentionDays: 7 }), /deleted 7 days after/);
});
