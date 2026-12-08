'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isAllowedStaticAssetPath,
  SW_SCRIPT_URL,
} from '@/lib/pwa/cachePolicy';

export type SwRegistrationLifecycleState =
  | 'unsupported'
  | 'idle'
  | 'registering'
  | 'installing'
  | 'installed'
  | 'activating'
  | 'active'
  | 'error';

export interface SwStatusMessagePayload {
  version: string;
  shellCached: boolean;
  staticAssetCount: number;
  cacheNames: string[];
}

export interface PwaStatusSnapshot {
  supported: boolean;
  registrationState: SwRegistrationLifecycleState;
  offlineShellReady: boolean;
  swVersion: string | null;
  cachedStaticAssetCount: number;
  updateAvailable: boolean;
  updateDeferred: boolean;
  updateDeferredReason: string | null;
  lastError: string | null;
}

export interface ApplyUpdateResult {
  applied: boolean;
  deferred: boolean;
  reason?: string;
}

export function createInitialPwaStatus(): PwaStatusSnapshot {
  // Deterministic across SSR and initial client hydration (updated post-mount in useEffect).
  return {
    supported: false,
    registrationState: 'idle',
    offlineShellReady: false,
    swVersion: null,
    cachedStaticAssetCount: 0,
    updateAvailable: false,
    updateDeferred: false,
    updateDeferredReason: null,
    lastError: null,
  };
}

export function postMessageWithReply<T>(
  worker: ServiceWorker,
  message: Record<string, unknown>,
  timeoutMs: number = 4_000
): Promise<T | null> {
  if (typeof MessageChannel === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);

    channel.port1.onmessage = (event) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve((event.data as T) ?? null);
      }
    };

    try {
      worker.postMessage(message, [channel.port2]);
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    }
  });
}

export async function queryServiceWorkerStatus(
  worker: ServiceWorker | null | undefined
): Promise<SwStatusMessagePayload | null> {
  if (!worker) return null;
  const reply = await postMessageWithReply<SwStatusMessagePayload>(worker, {
    type: 'GET_STATUS',
  });
  if (!reply || typeof reply.version !== 'string') {
    return null;
  }
  return reply;
}

export function collectLoadedApprovedStaticAssets(): string[] {
  if (
    typeof window === 'undefined' ||
    typeof performance === 'undefined' ||
    typeof performance.getEntriesByType !== 'function'
  ) {
    return [];
  }

  const origin = window.location.origin;
  const approved = new Set<string>();

  try {
    const entries = performance.getEntriesByType('resource');
    for (const entry of entries) {
      if (!entry.name) continue;
      try {
        const parsed = new URL(entry.name, origin);
        if (
          parsed.origin === origin &&
          isAllowedStaticAssetPath(parsed.pathname)
        ) {
          approved.add(parsed.pathname);
        }
      } catch {
        // ignore invalid URLs
      }
    }
  } catch {
    // ignore performance API errors
  }

  return Array.from(approved);
}

export async function syncLoadedStaticAssetsToServiceWorker(
  worker: ServiceWorker | null | undefined
): Promise<SwStatusMessagePayload | null> {
  if (!worker) return null;
  const urls = collectLoadedApprovedStaticAssets();
  if (urls.length === 0) {
    return queryServiceWorkerStatus(worker);
  }
  const reply = await postMessageWithReply<SwStatusMessagePayload>(worker, {
    type: 'CACHE_STATIC_ASSETS',
    urls,
  });
  return reply;
}

export async function registerPosServiceWorker(): Promise<{
  ok: boolean;
  registration?: ServiceWorkerRegistration;
  error?: string;
}> {
  if (
    typeof window === 'undefined' ||
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator)
  ) {
    return {
      ok: false,
      error: 'Service Worker is not supported in this browser.',
    };
  }

  try {
    const registration = await navigator.serviceWorker.register(SW_SCRIPT_URL, {
      scope: '/',
      updateViaCache: 'none',
    });
    return { ok: true, registration };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Failed to register Service Worker.',
    };
  }
}

export async function applyWaitingServiceWorkerUpdate(
  registration: ServiceWorkerRegistration | null | undefined,
  options: { isCheckoutActive: boolean }
): Promise<ApplyUpdateResult> {
  if (options.isCheckoutActive) {
    return {
      applied: false,
      deferred: true,
      reason:
        'Update deferred while a payment checkout is active. Finish or close checkout before updating.',
    };
  }

  const waiting = registration?.waiting;
  if (!waiting) {
    return {
      applied: false,
      deferred: false,
      reason: 'No waiting application update is ready.',
    };
  }

  await postMessageWithReply(waiting, { type: 'SKIP_WAITING' }, 2_000);
  return { applied: true, deferred: false };
}

export function usePwaLifecycle(options?: {
  isCheckoutActive?: boolean;
  forceEnable?: boolean;
  onReloadForUpdate?: () => void;
}) {
  const isCheckoutActive = Boolean(options?.isCheckoutActive);
  const forceEnable = Boolean(options?.forceEnable);
  const onReloadForUpdateRef = useRef(options?.onReloadForUpdate);

  useEffect(() => {
    onReloadForUpdateRef.current = options?.onReloadForUpdate;
  }, [options?.onReloadForUpdate]);

  const [status, setStatus] = useState<PwaStatusSnapshot>(() =>
    createInitialPwaStatus()
  );
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  const userApprovedReloadRef = useRef(false);

  const inspectActiveWorker = useCallback(
    async (reg: ServiceWorkerRegistration, syncResources: boolean) => {
      const worker =
        reg.active ||
        (typeof navigator !== 'undefined'
          ? navigator.serviceWorker?.controller
          : null);
      if (!worker) return;

      const swInfo = syncResources
        ? await syncLoadedStaticAssetsToServiceWorker(worker)
        : await queryServiceWorkerStatus(worker);

      if (!swInfo) return;

      setStatus((prev) => ({
        ...prev,
        supported: true,
        registrationState: 'active',
        offlineShellReady: Boolean(swInfo.shellCached),
        swVersion: swInfo.version,
        cachedStaticAssetCount: swInfo.staticAssetCount,
        updateAvailable: Boolean(reg.waiting),
        lastError: null,
      }));
    },
    []
  );

  useEffect(() => {
    const isTestEnv =
      typeof process !== 'undefined' && Boolean(process.env?.VITEST);
    if (isTestEnv && !forceEnable) {
      return;
    }

    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator)
    ) {
      const unsupportedTimer = setTimeout(() => {
        setStatus((prev) =>
          prev.registrationState === 'unsupported'
            ? prev
            : {
                ...prev,
                supported: false,
                registrationState: 'unsupported',
              }
        );
      }, 0);
      return () => clearTimeout(unsupportedTimer);
    }

    let cancelled = false;
    let activeReg: ServiceWorkerRegistration | null = null;

    const handleControllerChange = () => {
      if (userApprovedReloadRef.current) {
        userApprovedReloadRef.current = false;
        if (onReloadForUpdateRef.current) {
          onReloadForUpdateRef.current();
        } else {
          window.location.reload();
        }
      } else if (registrationRef.current) {
        void inspectActiveWorker(registrationRef.current, false);
      }
    };

    const bindInstallingWorker = (
      reg: ServiceWorkerRegistration,
      worker: ServiceWorker
    ) => {
      const onStateChange = () => {
        if (cancelled) return;
        if (worker.state === 'installing') {
          setStatus((prev) => ({ ...prev, registrationState: 'installing' }));
        } else if (worker.state === 'installed') {
          const hasExistingController = Boolean(
            navigator.serviceWorker.controller
          );
          if (hasExistingController) {
            setStatus((prev) => ({
              ...prev,
              updateAvailable: true,
            }));
          } else {
            setStatus((prev) => ({ ...prev, registrationState: 'installed' }));
          }
        } else if (worker.state === 'activating') {
          setStatus((prev) => ({ ...prev, registrationState: 'activating' }));
        } else if (worker.state === 'activated') {
          setStatus((prev) => ({
            ...prev,
            registrationState: 'active',
            updateAvailable: Boolean(reg.waiting),
          }));
          void inspectActiveWorker(reg, navigator.onLine !== false);
        }
      };

      worker.addEventListener('statechange', onStateChange);
      onStateChange();
    };

    const handleUpdateFound = () => {
      if (!activeReg || !activeReg.installing) return;
      bindInstallingWorker(activeReg, activeReg.installing);
    };

    navigator.serviceWorker.addEventListener(
      'controllerchange',
      handleControllerChange
    );

    const init = async () => {
      const result = await registerPosServiceWorker();
      if (cancelled) return;

      if (!result.ok || !result.registration) {
        setStatus((prev) => ({
          ...prev,
          registrationState: 'error',
          lastError: result.error || 'Service Worker registration failed.',
        }));
        return;
      }

      const reg = result.registration;
      activeReg = reg;
      registrationRef.current = reg;
      reg.addEventListener('updatefound', handleUpdateFound);

      if (reg.waiting && navigator.serviceWorker.controller) {
        setStatus((prev) => ({ ...prev, updateAvailable: true }));
      }

      if (reg.installing) {
        bindInstallingWorker(reg, reg.installing);
      } else if (reg.active) {
        setStatus((prev) => ({
          ...prev,
          supported: true,
          registrationState: 'active',
          updateAvailable: Boolean(reg.waiting && navigator.serviceWorker.controller),
        }));
        void inspectActiveWorker(reg, navigator.onLine !== false);
      }
    };

    void init();

    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener(
        'controllerchange',
        handleControllerChange
      );
      if (activeReg) {
        activeReg.removeEventListener('updatefound', handleUpdateFound);
      }
    };
  }, [forceEnable, inspectActiveWorker]);

  const applyPendingUpdate = useCallback(async (): Promise<ApplyUpdateResult> => {
    const res = await applyWaitingServiceWorkerUpdate(registrationRef.current, {
      isCheckoutActive,
    });
    if (res.deferred) {
      setStatus((prev) => ({
        ...prev,
        updateDeferred: true,
        updateDeferredReason: res.reason || 'Update deferred during active checkout.',
      }));
      return res;
    }
    if (res.applied) {
      userApprovedReloadRef.current = true;
      setStatus((prev) => ({
        ...prev,
        updateDeferred: false,
        updateDeferredReason: null,
      }));
    }
    return res;
  }, [isCheckoutActive]);

  const checkForUpdate = useCallback(async () => {
    const reg = registrationRef.current;
    if (!reg || typeof navigator === 'undefined' || !navigator.onLine) {
      return;
    }
    try {
      await reg.update();
    } catch {
      // ignore offline update check failures
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    if (!registrationRef.current) return;
    await inspectActiveWorker(registrationRef.current, false);
  }, [inspectActiveWorker]);

  const effectiveStatus = useMemo<PwaStatusSnapshot>(
    () =>
      isCheckoutActive
        ? status
        : status.updateDeferred
          ? { ...status, updateDeferred: false, updateDeferredReason: null }
          : status,
    [isCheckoutActive, status]
  );

  return {
    pwaStatus: effectiveStatus,
    applyPendingUpdate,
    checkForUpdate,
    refreshStatus,
  };
}
