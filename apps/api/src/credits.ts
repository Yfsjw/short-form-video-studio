import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { FailedAttemptLimiter } from './access.js';
import type { CustomerCode, StudioDatabase } from './database.js';
import { escapeHtml, shell } from './pages.js';

/**
 * Paid codes, sold by hand: the owner makes a code with a number of minutes at /admin, gives it to the customer who paid, and every video takes its
 * length from it. No accounts and no payment provider. On only when ADMIN_CODE is set; without it none of these pages exist.
 */

// No 0/O, 1/I/L: a code is often typed from a message on a phone.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const MAX_MINUTES = 100_000;

export function newCode(): string {
  const characters = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${characters.slice(0, 4)}-${characters.slice(4, 8)}-${characters.slice(8)}`;
}
/** A code as typed: spaces, dashes and small letters make no difference. */
export const normaliseCode = (typed: unknown) => (typeof typed === 'string' ? typed.toUpperCase().replace(/[^A-Z0-9]/g, '') : '');
export const hashCode = (code: string) => createHash('sha256').update(normaliseCode(code)).digest('hex');
/** What a video costs: its length in minutes, a started minute counting as a whole one. */
export const minutesOf = (durationSeconds: number) => Math.max(1, Math.ceil(durationSeconds / 60));

export interface Unpaid { status: 400 | 402 | 403 | 429; code: string; message: string }

const minutesWords = (count: number) => `${count} minute${count === 1 ? '' : 's'}`;
const same = (typed: unknown, secret: string) => timingSafeEqual(createHash('sha256').update(String(typed ?? '')).digest(), createHash('sha256').update(secret).digest());

interface Options {
  db: StudioDatabase;
  adminCode: string | undefined;
  logger: { info: (fields: object, message: string) => void; warn: (fields: object, message: string) => void };
  /** How long a wrong code is made to wait before it is answered. */
  failureDelayMs: number;
}

export function installCustomerCodes(app: Express, options: Options) {
  const { db, adminCode, logger } = options;
  const limiter = new FailedAttemptLimiter({ maxFailures: 10, windowMs: 15 * 60_000 });
  const adminLimiter = new FailedAttemptLimiter({ maxFailures: 10, windowMs: 15 * 60_000 });
  const client = (req: Request) => req.ip ?? 'unknown';
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, options.failureDelayMs));

  /** The code a person typed, looked up; or why it is not accepted. */
  const lookUp = async (req: Request): Promise<{ found: CustomerCode } | { unpaid: Unpaid }> => {
    if (limiter.waitSeconds(client(req)) > 0) return { unpaid: { status: 429, code: 'TOO_MANY_WRONG_CODES', message: 'Too many wrong codes. Please try again in a few minutes.' } };
    const typed = normaliseCode(req.body?.customerCode);
    if (!typed) return { unpaid: { status: 403, code: 'CODE_REQUIRED', message: 'Type your code to upload a video.' } };
    const found = await db.findCustomerCode(hashCode(typed));
    if (!found || found.disabled) {
      limiter.recordFailure(client(req));
      await pause();
      return { unpaid: { status: 403, code: 'CODE_NOT_ACCEPTED', message: 'This code is not accepted. Check it and try again.' } };
    }
    return { found };
  };

  const enabled = adminCode !== undefined;
  /** Takes what a video costs before its job is made. Nothing when it is paid for (or codes are off). */
  const charge = async (req: Request, jobId: string, durationSeconds: number | null): Promise<Unpaid | undefined> => {
    if (!enabled) return undefined;
    const looked = await lookUp(req);
    if ('unpaid' in looked) return looked.unpaid;
    if (durationSeconds === null || !(durationSeconds > 0)) return { status: 400, code: 'LENGTH_UNKNOWN', message: 'The length of this video cannot be told, so its price cannot be told either. Nothing was taken from your code. Please try another file.' };
    const minutes = minutesOf(durationSeconds);
    if (!await db.chargeCustomerCode(looked.found.id, jobId, minutes)) return { status: 402, code: 'NOT_ENOUGH_MINUTES', message: `This video costs ${minutesWords(minutes)} and your code has ${minutesWords(looked.found.minutesLeft)} left. Nothing was taken.` };
    logger.info({ jobId, codeId: looked.found.id, minutes }, 'Minutes were taken from a code for a video');
    return undefined;
  };
  const cancel = async (jobId: string) => { if (enabled) await db.cancelCharge(jobId); };
  if (!enabled) return { enabled, charge, cancel };

  const form = express.urlencoded({ extended: false, limit: '2kb' });
  const send = (res: Response, title: string, body: string, status = 200) => res.status(status).set('Cache-Control', 'no-store').type('html').send(shell(title, body));

  app.get('/balance', (_req, res) => send(res, 'Your minutes', balancePage()));
  app.post('/balance', form, async (req, res) => {
    const looked = await lookUp(req);
    if ('unpaid' in looked) return send(res, 'Your minutes', balancePage(looked.unpaid.message), looked.unpaid.status);
    send(res, 'Your minutes', balancePage(`Your code has ${minutesWords(looked.found.minutesLeft)} left.`));
  });

  app.get('/admin', (_req, res) => send(res, 'Codes', adminPage()));
  app.post('/admin', form, async (req, res) => {
    if (adminLimiter.waitSeconds(client(req)) > 0) return send(res, 'Codes', adminPage('Too many wrong tries. Wait a few minutes.'), 429);
    if (!same(req.body?.adminCode, adminCode)) {
      adminLimiter.recordFailure(client(req));
      logger.warn({ client: client(req) }, 'A wrong admin code was given');
      await pause();
      return send(res, 'Codes', adminPage('That is not the admin code.'), 403);
    }
    const action = req.body?.action;
    if (action === 'create') {
      const minutes = Number(req.body?.minutes); const note = String(req.body?.note ?? '').trim().slice(0, 100);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) return send(res, 'Codes', adminPage(`Give a whole number of minutes from 1 to ${MAX_MINUTES}.`), 400);
      const code = newCode();
      const made = await db.createCustomerCode(hashCode(code), code.slice(-4), note, minutes);
      logger.info({ codeId: made.id, minutes }, 'A customer code was made');
      return send(res, 'Codes', adminPage('', `<div class="card"><div class="stage">New code, ${escapeHtml(minutesWords(minutes))}</div><div style="font-size:1.4rem;font-weight:700">${code}</div><div class="muted">Copy it now: it cannot be shown again.</div></div>`));
    }
    if (action === 'change') {
      const id = Number(req.body?.id); const add = Number(req.body?.addMinutes || 0);
      if (!Number.isInteger(id) || id < 1 || id > 2_000_000_000 || !Number.isInteger(add) || Math.abs(add) > MAX_MINUTES) return send(res, 'Codes', adminPage('Give the number of the code and a whole number of minutes.'), 400);
      const changed = await db.changeCustomerCode(id, add, req.body?.disabled === 'on');
      return send(res, 'Codes', adminPage(changed ? `Code ${changed.id} has ${minutesWords(changed.minutesLeft)} left${changed.disabled ? ' and is switched off' : ''}.` : 'There is no code with that number.'), changed ? 200 : 404);
    }
    const rows = (await db.listCustomerCodes()).map((code) => `<tr><td>${code.id}. …${escapeHtml(code.ending)} ${escapeHtml(code.note)}${code.disabled ? ' (off)' : ''}</td><td>${code.minutesLeft} / ${code.minutesTotal} min</td></tr>`).join('');
    send(res, 'Codes', adminPage('', `<div class="card">${rows ? `<table>${rows}</table>` : 'No codes yet.'}</div>`));
  });
  return { enabled, charge, cancel };
}

function balancePage(message = ''): string {
  return `<h1>Your minutes</h1>${message ? `<div class="card">${escapeHtml(message)}</div>` : ''}
<form class="card" method="post" action="/balance"><label class="field"><span class="label">Your code</span><input name="customerCode" type="password" autocomplete="off" required></label><button type="submit">Show</button></form>
<p><a href="/upload">Upload a video</a></p>`;
}

function adminPage(message = '', result = ''): string {
  const secret = '<label class="field"><span class="label">Admin code</span><input name="adminCode" type="password" required></label>';
  const field = (label: string, input: string) => `<label class="field"><span class="label">${label}</span>${input}</label>`;
  return `<h1>Customer codes</h1>${message ? `<div class="card">${escapeHtml(message)}</div>` : ''}${result}
<form class="card" method="post" action="/admin"><div class="stage">New code</div><input type="hidden" name="action" value="create">${secret}${field('Minutes', `<input name="minutes" type="number" min="1" max="${MAX_MINUTES}" required>`)}${field('Note (who it is for)', '<input name="note" type="text" maxlength="100">')}<button type="submit">Make the code</button></form>
<form class="card" method="post" action="/admin"><div class="stage">All codes</div><input type="hidden" name="action" value="list">${secret}<button type="submit">Show the codes</button></form>
<form class="card" method="post" action="/admin"><div class="stage">Change a code</div><input type="hidden" name="action" value="change">${secret}${field('Number of the code', '<input name="id" type="number" min="1" required>')}${field('Minutes to add (a minus takes away)', '<input name="addMinutes" type="number">')}${field('Switched off', '<input name="disabled" type="checkbox">')}<button type="submit">Save</button></form>`;
}
