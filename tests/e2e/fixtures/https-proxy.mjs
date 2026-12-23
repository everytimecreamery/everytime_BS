/**
 * Local HTTPS proxy for the E2E `tablet` project (WebKit / iPad gen 7).
 *
 * The production Staff session cookie is `Secure` (`lib/auth/staff-session.ts`).
 * WebKit stores such a cookie over plain `http://localhost` but never sends it
 * back, so a WebKit Staff login appears to succeed and is then redirected to
 * the login page. This proxy terminates TLS for the browser and forwards to the
 * ordinary `next start` server, so the cookie policy stays exactly as shipped.
 *
 * It must not rewrite Host/Origin: Next.js Server Actions reject a mismatch.
 * Request headers are limited to a controlled allowlist; hop-by-hop and
 * client-supplied forwarded headers are dropped. The proxy sets its own
 * `x-forwarded-proto`, `x-forwarded-host` and `x-forwarded-for` values.
 *
 * Started in-process by `start-e2e-servers.mjs` (see playwright.config.ts).
 *
 * Environment:
 *   E2E_HTTPS_PORT      listen port (default 3443)
 *   E2E_HTTPS_UPSTREAM  upstream origin (default http://127.0.0.1:3000)
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const CERT_DIR = path.join(os.tmpdir(), 'everytime-e2e-certs');
const KEY_PATH = path.join(CERT_DIR, 'localhost-key.pem');
const CERT_PATH = path.join(CERT_DIR, 'localhost-cert.pem');

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

// Browser request headers the application and Next.js need. Everything else,
// including client-supplied x-forwarded-* headers, is dropped.
const REQUEST_HEADER_ALLOWLIST = new Set([
  'host',
  'origin',
  'referer',
  'user-agent',
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'pragma',
  'content-type',
  'content-length',
  'cookie',
  'range',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
  'upgrade-insecure-requests',
  'x-requested-with',
  'next-action',
  'next-router-prefetch',
  'next-router-segment-prefetch',
  'next-router-state-tree',
  'next-url',
  'rsc',
  'purpose',
  'service-worker',
  'service-worker-navigation-preload',
]);

const REQUEST_HEADER_PREFIXES = ['sec-fetch-', 'sec-ch-ua'];

/** Build the upstream request headers from the controlled allowlist. */
export function buildUpstreamRequestHeaders(incomingHeaders, options = {}) {
  const out = {};
  for (const [rawName, value] of Object.entries(incomingHeaders || {})) {
    if (value === undefined) continue;
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name)) continue;
    const allowed =
      REQUEST_HEADER_ALLOWLIST.has(name) ||
      REQUEST_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix));
    if (!allowed) continue;
    out[name] = value;
  }

  const incomingHost = incomingHeaders?.host;
  const host = typeof incomingHost === 'string' && incomingHost.trim() !== '' ? incomingHost : null;
  if (host) {
    out.host = host;
    out['x-forwarded-host'] = host;
  }

  // Never trust a client-supplied forwarded protocol.
  out['x-forwarded-proto'] = 'https';
  if (options.remoteAddress) {
    out['x-forwarded-for'] = options.remoteAddress;
  }

  return out;
}

/** Strip hop-by-hop response headers while preserving Set-Cookie arrays. */
export function buildClientResponseHeaders(upstreamHeaders) {
  const out = {};
  for (const [rawName, value] of Object.entries(upstreamHeaders || {})) {
    if (value === undefined) continue;
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(name)) continue;
    out[name] = value;
  }
  return out;
}

function ensureCertificate() {
  if (fs.existsSync(KEY_PATH) && fs.existsSync(CERT_PATH)) {
    return { key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(CERT_PATH) };
  }

  fs.mkdirSync(CERT_DIR, { recursive: true });

  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        KEY_PATH,
        '-out',
        CERT_PATH,
        '-days',
        '2',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
      ],
      { stdio: 'ignore' }
    );
  } catch (err) {
    console.error(
      '[https-proxy] Could not generate a self-signed certificate with `openssl`. ' +
        'Install OpenSSL (Git for Windows ships it) to run the tablet/WebKit project.',
      err instanceof Error ? err.message : err
    );
    throw err;
  }

  return { key: fs.readFileSync(KEY_PATH), cert: fs.readFileSync(CERT_PATH) };
}

export function startHttpsProxy(options = {}) {
  const port = Number(options.port ?? process.env.E2E_HTTPS_PORT ?? 3443);
  const upstream = new URL(
    options.upstream ?? process.env.E2E_HTTPS_UPSTREAM ?? 'http://127.0.0.1:3000'
  );
  const { key, cert } = ensureCertificate();

  const server = https.createServer({ key, cert }, (req, res) => {
    const headers = buildUpstreamRequestHeaders(req.headers, {
      remoteAddress: req.socket.remoteAddress,
    });

    const upstreamReq = http.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port || 80,
        method: req.method || 'GET',
        path: req.url || '/',
        headers,
      },
      (upstreamRes) => {
        res.writeHead(
          upstreamRes.statusCode || 502,
          upstreamRes.statusMessage,
          buildClientResponseHeaders(upstreamRes.headers)
        );
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      }
      res.end('E2E HTTPS proxy upstream error');
    });

    req.pipe(upstreamReq);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      console.log(`[https-proxy] listening on https://127.0.0.1:${port} -> ${upstream.origin}`);
      resolve(server);
    });
  });
}
