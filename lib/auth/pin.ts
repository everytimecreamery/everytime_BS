import crypto from 'node:crypto';

export const MIN_PIN_LENGTH = 4;
export const MAX_PIN_LENGTH = 8;
export const PIN_REGEX = /^\d{4,8}$/;
export const EMPLOYEE_CODE_REGEX = /^[A-Za-z0-9_-]{1,20}$/;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SALT_BYTES = 16;

// Precomputed dummy scrypt hash (same parameters) used to keep verification time
// consistent when an employee code does not exist, is inactive, or has no PIN set.
const DUMMY_SALT = '00112233445566778899aabbccddeeff';
const DUMMY_DERIVED = crypto
  .scryptSync('000000', DUMMY_SALT, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })
  .toString('hex');
const DUMMY_PIN_HASH = `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${DUMMY_SALT}$${DUMMY_DERIVED}`;

/**
 * Validates that a PIN is strictly 4 to 8 numeric digits with no whitespace.
 */
export function validatePinFormat(
  rawPin: string
): { valid: true; pin: string } | { valid: false; error: string } {
  if (typeof rawPin !== 'string') {
    return { valid: false, error: 'PIN must be 4 to 8 numeric digits.' };
  }
  if (/\s/.test(rawPin)) {
    return {
      valid: false,
      error: 'PIN must contain only 4 to 8 digits with no spaces.',
    };
  }
  if (!PIN_REGEX.test(rawPin)) {
    return {
      valid: false,
      error: `PIN must be ${MIN_PIN_LENGTH} to ${MAX_PIN_LENGTH} numeric digits.`,
    };
  }
  return { valid: true, pin: rawPin };
}

/**
 * Normalizes and validates an employee/cashier code (trimmed, uppercase, 1-20 safe chars).
 */
export function normalizeEmployeeCode(
  rawCode: string
): { valid: true; code: string } | { valid: false; error: string } {
  const trimmed = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!trimmed) {
    return { valid: false, error: 'Employee code is required.' };
  }
  if (!EMPLOYEE_CODE_REGEX.test(trimmed)) {
    return {
      valid: false,
      error:
        'Employee code must be 1–20 characters using letters, numbers, hyphens, or underscores.',
    };
  }
  return { valid: true, code: trimmed.toUpperCase() };
}

/**
 * Hashes a validated PIN using per-PIN 16-byte CSPRNG salt and Node.js scrypt.
 * Format: scrypt$N$r$p$saltHex$derivedKeyHex
 */
export function hashPin(pin: string): string {
  const checked = validatePinFormat(pin);
  if (!checked.valid) {
    throw new Error(checked.error);
  }

  const salt = crypto.randomBytes(SALT_BYTES).toString('hex');
  const derivedKey = crypto.scryptSync(checked.pin, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });

  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt}$${derivedKey.toString('hex')}`;
}

interface ParsedScryptHash {
  n: number;
  r: number;
  p: number;
  salt: string;
  keyHex: string;
}

function parseScryptHash(storedHash: string | null | undefined): ParsedScryptHash | null {
  if (typeof storedHash !== 'string') return null;
  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;

  const n = Number.parseInt(parts[1], 10);
  const r = Number.parseInt(parts[2], 10);
  const p = Number.parseInt(parts[3], 10);
  const salt = parts[4];
  const keyHex = parts[5];

  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    n < 1024 ||
    n > 1048576 ||
    r < 1 ||
    p < 1 ||
    !/^[0-9a-f]{16,}$/i.test(salt) ||
    !/^[0-9a-f]{32,}$/i.test(keyHex) ||
    keyHex.length % 2 !== 0
  ) {
    return null;
  }

  return { n, r, p, salt, keyHex };
}

/**
 * Verifies a plaintext PIN against a stored scrypt hash using constant-time comparison.
 * Always executes scrypt computation (against dummy hash if storedHash is null/invalid).
 */
export function verifyPin(
  pin: string,
  storedHash: string | null | undefined
): boolean {
  return verifyPinConstantTime(pin, storedHash, Boolean(storedHash));
}

/**
 * Constant-time PIN verification that always performs scrypt derivation even when
 * allowMatch is false (unknown code / inactive account / locked account) to mitigate
 * timing-based account enumeration.
 */
export function verifyPinConstantTime(
  pin: string,
  storedHash: string | null | undefined,
  allowMatch: boolean
): boolean {
  if (typeof pin !== 'string' || !PIN_REGEX.test(pin)) {
    return false;
  }

  const parsed = parseScryptHash(storedHash);
  const effective = parsed ?? parseScryptHash(DUMMY_PIN_HASH)!;
  const expectedBuffer = Buffer.from(effective.keyHex, 'hex');

  const derivedBuffer = crypto.scryptSync(
    pin,
    effective.salt,
    expectedBuffer.length,
    {
      N: effective.n,
      r: effective.r,
      p: effective.p,
      maxmem: SCRYPT_MAXMEM,
    }
  );

  const hashesMatch =
    derivedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(derivedBuffer, expectedBuffer);

  return Boolean(allowMatch && parsed && hashesMatch);
}
