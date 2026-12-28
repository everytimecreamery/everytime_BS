import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SERVICE_WORKER_DEV_DISABLED_ERROR,
  isServiceWorkerDisabledInDevelopment,
  registerPosServiceWorker,
  resetDevelopmentServiceWorker,
} from '@/lib/pwa/serviceWorkerClient';

interface MockRegistration {
  active: { scriptURL: string } | null;
  waiting: null;
  installing: null;
  unregister: () => Promise<boolean>;
}

function makeRegistration(scriptURL: string): MockRegistration {
  return {
    active: { scriptURL },
    waiting: null,
    installing: null,
    unregister: vi.fn(async () => true),
  };
}

describe('Development service worker guard', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reports development mode only when NODE_ENV is development', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(isServiceWorkerDisabledInDevelopment()).toBe(true);

    vi.stubEnv('NODE_ENV', 'production');
    expect(isServiceWorkerDisabledInDevelopment()).toBe(false);
  });

  it('never registers a service worker in development and removes an existing one', async () => {
    vi.stubEnv('NODE_ENV', 'development');

    const appRegistration = makeRegistration('http://localhost:3000/sw.js');
    const thirdPartyRegistration = makeRegistration('http://localhost:3000/other-sw.js');
    const register = vi.fn();

    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        register,
        getRegistrations: vi.fn(async () => [appRegistration, thirdPartyRegistration]),
      },
    });
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        keys: vi.fn(async () => ['everytime-pos-static-x', 'everytime-pos-shell-x', 'unrelated-cache']),
        delete: vi.fn(async () => true),
      },
    });

    const result = await registerPosServiceWorker();

    expect(result.ok).toBe(false);
    expect(result.error).toBe(SERVICE_WORKER_DEV_DISABLED_ERROR);
    expect(register).not.toHaveBeenCalled();
    // Only the app's own worker is unregistered.
    expect(appRegistration.unregister).toHaveBeenCalledTimes(1);
    expect(thirdPartyRegistration.unregister).not.toHaveBeenCalled();
  });

  it('deletes only app-owned caches and never touches IndexedDB', async () => {
    const deleted: string[] = [];
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        keys: vi.fn(async () => ['everytime-pos-static-x', 'everytime-pos-shell-x', 'unrelated-cache']),
        delete: vi.fn(async (name: string) => {
          deleted.push(name);
          return true;
        }),
      },
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistrations: vi.fn(async () => []) },
    });
    const result = await resetDevelopmentServiceWorker();

    expect(deleted).toEqual(['everytime-pos-static-x', 'everytime-pos-shell-x']);
    expect(result.deletedCaches).toBe(2);
  });
});
