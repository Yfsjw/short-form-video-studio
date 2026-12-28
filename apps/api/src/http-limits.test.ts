import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import express from 'express';
import { HEADERS_TIMEOUT_MS, REQUEST_TIMEOUT_MS, applyServerTimeouts, stallGuard } from './http-limits.js';
import { eventually, sleep } from './test-support.js';

// Real sockets, a real HTTP server, and a client that writes by hand, so that when each byte arrives is under the test's control.
const IDLE_MS = 500;

interface Served { port: number; stalls: string[]; bodies: number[]; close: () => Promise<void> }

/** A server with the guard in front of a handler that counts the body it is given (`afterBodyMs`: how long it then takes to answer; `lateReaderMs`: how long it waits before it starts reading). */
async function serve(options: { idleMs?: number; afterBodyMs?: number; lateReaderMs?: number; answerAtOnce?: boolean; keepAliveMs?: number } = {}): Promise<Served> {
  const stalls: string[] = []; const bodies: number[] = [];
  const app = express();
  app.use(stallGuard(options.idleMs ?? IDLE_MS, (req) => { stalls.push(`${req.method} ${req.url}`); }));
  app.all('/count', async (req, res) => {
    if (options.answerAtOnce) { res.status(413).end(); return; } // answered before the body has been read, like a refusal
    try {
      if (options.lateReaderMs) await sleep(options.lateReaderMs);
      let bytes = 0;
      for await (const chunk of req) bytes += (chunk as Buffer).length;
      bodies.push(bytes);
      if (options.afterBodyMs) await sleep(options.afterBodyMs);
      res.json({ bytes });
    } catch { bodies.push(-1); }
  });
  // Like most routes of the application, this one never looks at a body: it answers (after `afterBodyMs`), and what there is of a body goes with the request.
  app.all('/slow', async (_req, res) => { if (options.afterBodyMs) await sleep(options.afterBodyMs); res.json({ slow: true }); });
  const server = createServer(app).listen(0, '127.0.0.1');
  if (options.keepAliveMs) server.keepAliveTimeout = options.keepAliveMs;
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const sockets = new Set<net.Socket>(); server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  return { port: (server.address() as AddressInfo).port, stalls, bodies, close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }) };
}

/** A raw connection to the server: what it has been answered is kept, and whether it has been closed. */
async function client(port: number) {
  const socket = net.connect(port, '127.0.0.1'); let text = ''; let closed = false;
  socket.on('data', (chunk) => { text += chunk.toString('latin1'); }); socket.on('close', () => { closed = true; }); socket.on('error', () => undefined);
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  return {
    socket, closed: () => closed, text: () => text,
    status: () => Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0),
    answer: () => text.slice(text.indexOf('\r\n\r\n') + 4),
    send: (data: string | Buffer) => { socket.write(data); },
  };
}
const request = (length: number | 'chunked', method = 'POST', path = '/count') => `${method} ${path} HTTP/1.1\r\nHost: test\r\n${length === 'chunked' ? 'Transfer-Encoding: chunked\r\n' : length > 0 ? `Content-Length: ${length}\r\n` : ''}Content-Type: application/octet-stream\r\n\r\n`;

test('the limits on a request: two minutes for the headers, and for the whole of it as long as Render lets a response wait', () => {
  assert.equal(HEADERS_TIMEOUT_MS, 120_000);
  assert.equal(REQUEST_TIMEOUT_MS, 100 * 60_000);
  assert.ok(HEADERS_TIMEOUT_MS <= REQUEST_TIMEOUT_MS, 'Node refuses a time for the headers that is longer than the time for the whole');
  const server = createServer(); applyServerTimeouts(server);
  assert.equal(server.headersTimeout, HEADERS_TIMEOUT_MS); assert.equal(server.requestTimeout, REQUEST_TIMEOUT_MS);
  server.close();
});

test('a body that stops arriving is let go of: the connection is closed after the idle time, no answer is written, and the server is told once', async () => {
  const served = await serve();
  try {
    const stalled = await client(served.port);
    stalled.send(request(1000)); stalled.send(Buffer.alloc(100, 1));
    const startedAt = Date.now();
    await eventually('the connection to be closed', () => stalled.closed(), (closed) => closed, 5_000);
    const waited = Date.now() - startedAt;
    assert.ok(waited >= IDLE_MS * 0.8, `it must wait for the idle time (waited ${waited} ms)`);
    assert.equal(stalled.status(), 0, 'nothing is written to a connection that has gone quiet');
    assert.deepEqual(served.stalls, ['POST /count']);
    await eventually('the handler to be told its body is not coming', () => served.bodies, (bodies) => bodies.length === 1, 5_000);
    assert.deepEqual(served.bodies, [-1]);
  } finally { await served.close(); }
});

test('a body that keeps arriving is never cut off, however long it takes in all', async () => {
  const served = await serve();
  try {
    const steady = await client(served.port); const pieces = 15;
    steady.send(request(pieces * 10));
    const startedAt = Date.now();
    for (let index = 0; index < pieces; index += 1) { steady.send(Buffer.alloc(10, index)); await sleep(100); }
    assert.ok(Date.now() - startedAt >= 3 * IDLE_MS, 'it must take far longer than the idle time in all');
    await eventually('the answer', () => steady.status(), (status) => status !== 0, 5_000);
    assert.equal(steady.status(), 200); assert.deepEqual(JSON.parse(steady.answer()), { bytes: pieces * 10 });
    assert.deepEqual(served.stalls, []);
    steady.socket.destroy();
  } finally { await served.close(); }
});

test('once the whole body is there the server may take as long as it needs to answer: the time is only counted while the body is arriving', async () => {
  const served = await serve({ afterBodyMs: IDLE_MS * 3 });
  try {
    const patient = await client(served.port);
    patient.send(request(50)); patient.send(Buffer.alloc(50, 2));
    await eventually('the answer', () => patient.status(), (status) => status !== 0, 8_000);
    assert.equal(patient.status(), 200); assert.deepEqual(JSON.parse(patient.answer()), { bytes: 50 });
    assert.equal(patient.closed(), false, 'and the connection stays open for the next request');
    assert.deepEqual(served.stalls, []);
    patient.socket.destroy();
  } finally { await served.close(); }
});

test('the guard does not take a byte of the body: a handler that starts reading late still gets all of it', async () => {
  const served = await serve({ lateReaderMs: 250 });
  try {
    const late = await client(served.port); const body = Buffer.alloc(50_000, 7);
    late.send(request(body.length)); late.send(body);
    await eventually('the answer', () => late.status(), (status) => status !== 0, 5_000);
    assert.equal(late.status(), 200); assert.deepEqual(JSON.parse(late.answer()), { bytes: 50_000 });
    assert.deepEqual(served.bodies, [50_000]);
    late.socket.destroy();
  } finally { await served.close(); }
});

test('a request without a body is not watched: the server may take as long as it likes to answer it, also when it never looks at the request', async () => {
  const served = await serve({ afterBodyMs: IDLE_MS * 3 });
  try {
    // A GET, a POST that says nothing of a length, and a POST that says its body is 0 bytes: none of them has anything still to come.
    const get = await client(served.port); const post = await client(served.port); const empty = await client(served.port);
    get.send(request(0, 'GET', '/slow')); post.send(request(0, 'POST', '/slow'));
    empty.send('POST /slow HTTP/1.1\r\nHost: test\r\nContent-Length: 0\r\nContent-Type: application/octet-stream\r\n\r\n');
    for (const one of [get, post, empty]) {
      await eventually('the answer', () => one.status(), (status) => status !== 0, 8_000);
      assert.equal(one.status(), 200); assert.equal(one.closed(), false);
    }
    assert.deepEqual(served.stalls, []);
    for (const one of [get, post, empty]) one.socket.destroy();
  } finally { await served.close(); }
});

test('a body that has all come is never said to have stopped, even when the handler is slow to start reading it', async () => {
  // (What Node itself does with a connection that is idle while a request lies unread is another matter, and is not what is looked at here: this is about what the log says.
  // Every handler of the application reads its body at once, so that does not arise there.)
  const served = await serve({ lateReaderMs: IDLE_MS * 3 });
  try {
    const whole = await client(served.port);
    whole.send(request(50)); whole.send(Buffer.alloc(50, 4));
    await eventually('the handler to be done with the body', () => served.bodies, (bodies) => bodies.length === 1, 8_000);
    assert.deepEqual(served.stalls, []);
    whole.socket.destroy();
  } finally { await served.close(); }
});

test('a body sent in pieces without a length is watched in the same way: it is let go of when it stops, and left alone while it keeps arriving', async () => {
  const served = await serve();
  try {
    const stalled = await client(served.port);
    stalled.send(request('chunked')); stalled.send('5\r\nhello\r\n');
    await eventually('the connection to be closed', () => stalled.closed(), (closed) => closed, 5_000);
    assert.deepEqual(served.stalls, ['POST /count']);

    const steady = await client(served.port);
    steady.send(request('chunked'));
    for (let index = 0; index < 12; index += 1) { steady.send('5\r\nhello\r\n'); await sleep(100); }
    steady.send('0\r\n\r\n');
    await eventually('the answer', () => steady.status(), (status) => status !== 0, 5_000);
    assert.equal(steady.status(), 200); assert.deepEqual(JSON.parse(steady.answer()), { bytes: 60 });
    assert.equal(served.stalls.length, 1, 'only the one that stopped');
    steady.socket.destroy();
  } finally { await served.close(); }
});

test('with an idle time of zero nothing is watched', async () => {
  const served = await serve({ idleMs: 0 });
  try {
    const quiet = await client(served.port);
    quiet.send(request(1000)); quiet.send(Buffer.alloc(100, 1));
    await sleep(IDLE_MS * 2);
    assert.equal(quiet.closed(), false); assert.deepEqual(served.stalls, []);
    quiet.socket.destroy();
  } finally { await served.close(); }
});

test('an answer given before the whole body has come does not leave the connection without a limit when the rest of the body arrives', async () => {
  const served = await serve({ answerAtOnce: true, keepAliveMs: 300 });
  try {
    const refused = await client(served.port);
    refused.send(request(200));
    await eventually('the answer', () => refused.status(), (status) => status !== 0, 5_000);
    assert.equal(refused.status(), 413);
    refused.send(Buffer.alloc(200, 3)); // the client was still sending: the server reads it and throws it away
    // Once that is over the connection waits for a next request for as long as the server allows (here 0.3 s, and Node adds a second), and is then closed.
    await eventually('the idle connection to be closed', () => refused.closed(), (closed) => closed, 6_000);
    assert.deepEqual(served.stalls, [], 'and that is not a stall');
  } finally { await served.close(); }
});
