import type { Server } from 'node:http';
import type { Request, RequestHandler, Response } from 'express';

// The limits of time on a request, and what each is for. A video from a phone can take a long time to arrive; what is wrong is not that it takes long
// but that it stops. A limit on the whole time of an upload is a limit on its size in disguise (at 5 Mbit/s, 20 minutes are 750 MB), so the only limit
// on the whole is the longest a response may wait on Render (100 minutes), and what lets go of an upload that is dead is a limit on silence: `stallGuard`.

/** How long a connection has to send the headers of a request. Node's own limit is 60 s, which is little for a phone on a bad connection. */
export const HEADERS_TIMEOUT_MS = 120_000;
/** How long a whole request may take to arrive: as long as Render lets a response wait (100 minutes). */
export const REQUEST_TIMEOUT_MS = 100 * 60_000;

export function applyServerTimeouts(server: Pick<Server, 'headersTimeout' | 'requestTimeout'>) {
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
}

/** Whether a request has a body that is still to come: it says how long it is (and that is not nothing), or it is sent in pieces. */
function carriesBody(req: Request) {
  const length = Number(req.headers['content-length']);
  return (Number.isFinite(length) && length > 0) || /\bchunked\b/i.test(String(req.headers['transfer-encoding'] ?? ''));
}

/**
 * Lets go of a request whose body stops arriving: when nothing has come for `idleMs`, the connection is closed (and what had come of the upload is thrown
 * away by whatever was reading it). It is a limit on silence, not on duration: every byte that arrives starts the time again, so a slow upload that keeps
 * arriving is never cut off, however long it takes in all. The time is counted until the body has been read to its end: once it is all there and read (every
 * handler of this application reads its body at once), the server may take as long as it needs to answer. A handler that leaves a body unread for longer than
 * `idleMs` loses the connection to Node's own handling of an idle socket, and that is not reported as a stall, because nothing stopped arriving.
 *
 * It only looks at the socket. It does not read the request (a handler that reads the body late must still get all of it) and it writes no answer
 * (the connection of a client that has stopped sending is not one an answer would reach).
 */
export function stallGuard(idleMs: number, onStall?: (req: Request) => void): RequestHandler {
  return (req: Request, res: Response, next) => {
    if (!(idleMs > 0) || !carriesBody(req)) return next();
    const socket = req.socket;
    // Whatever closes the connection is Node's own handling of a socket that has been idle (nothing listens for a request's timeout here, so it destroys it).
    const stalled = () => { if (!req.complete) onStall?.(req); };
    const disarm = () => {
      socket.off('timeout', stalled);
      // An answer that was already given (a turned-away upload) has put the limit for a connection that waits for its next request in place: that one stays.
      if (!res.writableFinished) socket.setTimeout(0);
    };
    socket.setTimeout(idleMs); socket.once('timeout', stalled); req.once('end', disarm);
    next();
  };
}
