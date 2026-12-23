/**
 * One E2E server process for playwright.config.ts.
 *
 * Starts `next start` on 127.0.0.1:3000 (the production build Playwright needs,
 * bound to loopback only) and the local HTTPS proxy for the tablet/WebKit
 * project in the same process, so Playwright has a single webServer entry and
 * one readiness URL.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import process from 'node:process';
import { startHttpsProxy } from './https-proxy.mjs';

const require = createRequire(import.meta.url);
const nextBin = require.resolve('next/dist/bin/next');
const APP_PORT = process.env.E2E_APP_PORT || '3000';

// Resolve the installed Next CLI directly and run it with the current Node
// binary: no shell, no argument concatenation, and a kill stops Next itself.
const nextProcess = spawn(
  process.execPath,
  [nextBin, 'start', '-p', APP_PORT, '-H', '127.0.0.1'],
  { stdio: 'inherit' }
);

let proxyServer = null;
let shuttingDown = false;

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (proxyServer) {
    proxyServer.close();
  }
  nextProcess.kill();
  setTimeout(() => process.exit(code), 100);
}

nextProcess.on('exit', (code) => {
  if (!shuttingDown) shutdown(code ?? 0);
});

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

try {
  proxyServer = await startHttpsProxy({
    upstream: `http://127.0.0.1:${APP_PORT}`,
  });
} catch {
  shutdown(1);
}
