import fs from 'node:fs';
import path from 'node:path';

/** The only repository output root allowed for E2E screenshots. */
export const SCREENSHOT_OUTPUT_ROOT = path.resolve('test-results', 'screenshots');

/**
 * Resolve the screenshot output directory. It must stay inside the designated
 * repository `test-results/screenshots` directory, so an environment override
 * cannot point the capture at arbitrary user files.
 */
export function resolveScreenshotDir(
  requested: string | undefined,
  root: string = SCREENSHOT_OUTPUT_ROOT
): string {
  const resolvedRoot = path.resolve(root);
  if (requested === undefined || requested.trim() === '') return resolvedRoot;

  const resolved = path.resolve(requested);
  const relative = path.relative(resolvedRoot, resolved);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    return resolved;
  }

  throw new Error(
    `E2E_SCREENSHOT_DIR must stay inside ${resolvedRoot}; refused ${resolved}.`
  );
}

/** Return the screenshot paths that already exist and would be overwritten. */
export function findExistingScreenshotTargets(
  dir: string,
  names: readonly string[]
): string[] {
  return names
    .map((name) => path.join(dir, `${name}.png`))
    .filter((target) => fs.existsSync(target));
}

/** Refuse to overwrite an existing user screenshot. */
export function assertScreenshotTargetsAvailable(
  dir: string,
  names: readonly string[]
): void {
  const existing = findExistingScreenshotTargets(dir, names);
  if (existing.length > 0) {
    throw new Error(
      `Refusing to overwrite existing screenshot(s): ${existing.join(', ')}. ` +
        'Set E2E_SCREENSHOT_DIR to a new path inside test-results/screenshots.'
    );
  }
}
