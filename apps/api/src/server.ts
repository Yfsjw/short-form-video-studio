import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { applyServerTimeouts } from './http-limits.js';

const config = loadConfig();
const { app, toolchain } = await createApp(config);
const server = app.listen(config.PORT, config.HOST, () => {
  console.info(`API listening at http://${config.HOST}:${config.PORT}`);
  // Once the server is open (and a visitor never waits for it), look at whether the video tools really work on this machine.
  if (config.TOOLCHAIN_CHECK_ENABLED) void toolchain.run();
});
// Node's defaults (60s headers / 5min full-request) are tuned for typical APIs, not
// someone uploading a large video over a slow mobile connection -- confirmed live:
// real uploads in the 11-99MB range were failing with "Request aborted" well before
// the video data (let alone whisper's own processing) had a chance to matter. The
// limits that replace them, and why the total is 100 minutes and not a shorter time
// (a limit on the total time is a limit on size in disguise), are in http-limits.ts.
applyServerTimeouts(server);
