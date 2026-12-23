/**
 * Run an E2E spec against a separate, isolated local Supabase instance.
 *
 * The shared local stack can have another Staff account's ACTIVE billing
 * session on its primary terminal. This runner starts a second local Supabase
 * project on shifted ports in a temporary workdir (all migrations applied, no
 * copied data), points the app build and the E2E fixtures at it, runs the
 * requested Playwright specs, then stops and removes that instance.
 *
 * The shared local stack and its database are never touched.
 *
 * Usage:
 *   node tests/e2e/fixtures/run-degraded-isolated.mjs
 *   node tests/e2e/fixtures/run-degraded-isolated.mjs <extra playwright args>
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PROJECT_ID = 'everytime_BS_e2e_isolated';
const API_PORT = 55421;
const DB_PORT = 55422;
const SHADOW_PORT = 55420;
const STUDIO_PORT = 55423;
const SMTP_PORT = 55424;
const ANALYTICS_PORT = 55427;
const INSPECTOR_PORT = 55483;

const SUPABASE_URL = `http://127.0.0.1:${API_PORT}`;
const DB_URL = `postgresql://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`;
const ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
const PUBLISHABLE_KEY = 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH';
const SERVICE_ROLE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const DEFAULT_SPECS = [
  'tests/e2e/staff-logout.spec.ts',
  'tests/e2e/degraded-offline-checkout.spec.ts',
];

const isWindows = process.platform === 'win32';
const NPX = isWindows ? 'npx.cmd' : 'npx';

function runSupabase(args, options = {}) {
  return spawnSync(NPX, ['supabase', ...args], {
    cwd: PROJECT_ROOT,
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    shell: isWindows,
  });
}

function prepareWorkdir() {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'everytime-e2e-isolated-'));
  const supabaseDir = path.join(workdir, 'supabase');
  fs.mkdirSync(supabaseDir, { recursive: true });

  let config = fs.readFileSync(path.join(PROJECT_ROOT, 'supabase/config.jsonc'), 'utf8');
  const replacements = [
    ['"project_id": "everytime_BS"', `"project_id": "${PROJECT_ID}"`],
    ['"port": 54321', `"port": ${API_PORT}`],
    ['"port": 54322', `"port": ${DB_PORT}`],
    ['"port": 54320', `"port": ${SHADOW_PORT}`],
    ['"shadow_port": 54320', `"shadow_port": ${SHADOW_PORT}`],
    ['"port": 54323', `"port": ${STUDIO_PORT}`],
    ['"port": 54324', `"port": ${SMTP_PORT}`],
    ['"port": 54327', `"port": ${ANALYTICS_PORT}`],
    ['"inspector_port": 8083', `"inspector_port": ${INSPECTOR_PORT}`],
    ['"sql_paths": ["./seed.sql"]', '"sql_paths": []'],
  ];
  for (const [from, to] of replacements) {
    config = config.replace(from, to);
  }
  fs.writeFileSync(path.join(supabaseDir, 'config.jsonc'), config);
  fs.cpSync(path.join(PROJECT_ROOT, 'supabase/migrations'), path.join(supabaseDir, 'migrations'), {
    recursive: true,
  });
  return workdir;
}

let workdir = null;
let started = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForIsolatedApi() {
  const deadline = Date.now() + 90_000;
  let lastResult = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/`, {
        headers: { apikey: SERVICE_ROLE_KEY },
        signal: AbortSignal.timeout(5_000),
      });
      lastResult = `HTTP ${res.status}`;
      if (res.status < 500) {
        await sleep(500);
        const confirm = await fetch(`${SUPABASE_URL}/rest/v1/`, {
          headers: { apikey: SERVICE_ROLE_KEY },
          signal: AbortSignal.timeout(5_000),
        });
        if (confirm.status < 500) {
          console.log(`[e2e-isolated] Isolated API ready (${res.status}/${confirm.status}).`);
          return;
        }
        lastResult = `confirm HTTP ${confirm.status}`;
      }
    } catch (err) {
      lastResult = err instanceof Error ? err.message : String(err);
    }
    await sleep(1_000);
  }
  throw new Error(`Isolated Supabase API did not become ready: ${lastResult}`);
}

function cleanup() {
  if (workdir && started) {
    const stop = runSupabase(['stop', '--workdir', workdir, '--no-backup']);
    if (stop.status !== 0) {
      console.error(`[e2e-isolated] supabase stop exited with ${stop.status}.`);
    } else {
      started = false;
    }
  }
  if (workdir) {
    try {
      fs.rmSync(workdir, { recursive: true, force: true });
    } catch {
      // Temporary directory cleanup is best effort.
    }
  }
}

process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

try {
  workdir = prepareWorkdir();
  console.log(`[e2e-isolated] Starting isolated Supabase (${PROJECT_ID}) on ${SUPABASE_URL} ...`);
  started = true;
  const start = runSupabase(
    [
      'start',
      '--workdir',
      workdir,
      '--exclude',
      'vector,studio,mailpit,edge-runtime,postgres-meta,imgproxy,logflare',
      '--output-format',
      'json',
    ],
    { capture: true }
  );
  if (start.status !== 0) {
    if (start.stdout) console.error(start.stdout);
    if (start.stderr) console.error(start.stderr);
    throw new Error(`Isolated Supabase start failed with exit code ${start.status}.`);
  }
  await waitForIsolatedApi();

  const extraArgs = process.argv.slice(2);
  const specs = extraArgs.length > 0 ? extraArgs : DEFAULT_SPECS;
  const playwrightArgs = ['playwright', 'test', ...specs];

  console.log(`[e2e-isolated] npx ${playwrightArgs.join(' ')}`);
  const playwright = spawnSync(NPX, playwrightArgs, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: isWindows,
    env: {
      ...process.env,
      E2E_SUPABASE_URL: SUPABASE_URL,
      E2E_DB_URL: DB_URL,
      E2E_SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
      NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON_KEY,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: PUBLISHABLE_KEY,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
      E2E_TABLET_BASE_URL: process.env.E2E_TABLET_BASE_URL || 'https://127.0.0.1:3443',
    },
  });

  cleanup();
  process.exit(playwright.status ?? 1);
} catch (err) {
  console.error(`[e2e-isolated] ${err instanceof Error ? err.message : String(err)}`);
  cleanup();
  process.exit(1);
}
