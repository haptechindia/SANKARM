/**
 * Web Crypto API helpers for:
 * 1) 6-digit app PIN hashing & verification (PBKDF2-SHA256)
 * 2) Password-protected encrypted backup export & restore (PBKDF2-SHA256 + AES-256-GCM)
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i++) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary);
}

function fromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveBitsPBKDF2(secret, saltBytes, iterations = 100000, bitLength = 256) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    bitLength
  );
  return new Uint8Array(bits);
}

async function deriveAESKeyPBKDF2(password, saltBytes, iterations = 100000) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Hash a 6-digit PIN with a random 16-byte salt.
 */
export async function hashPin(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveBitsPBKDF2(String(pin), salt, 100000, 256);
  return {
    salt: toBase64(salt),
    hash: toBase64(hash)
  };
}

/**
 * Verify a 6-digit PIN against stored { salt, hash }.
 */
export async function verifyPin(pin, stored) {
  if (!stored || !stored.salt || !stored.hash) return false;
  const salt = fromBase64(stored.salt);
  const candidate = await deriveBitsPBKDF2(String(pin), salt, 100000, 256);
  const expected = fromBase64(stored.hash);
  if (candidate.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) {
    diff |= candidate[i] ^ expected[i];
  }
  return diff === 0;
}

/**
 * Encrypt an arbitrary JSON-serializable object with a user password.
 */
export async function encryptBackup(payload, password) {
  if (!password || password.length < 4) {
    throw new Error('Backup password must be at least 4 characters.');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const iterations = 100000;
  const key = await deriveAESKeyPBKDF2(password, salt, iterations);

  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext
  );

  return {
    app: 'My Card Tracker',
    formatVersion: 1,
    kdf: 'PBKDF2-SHA256',
    iterations,
    cipher: 'AES-256-GCM',
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertextBuffer)),
    exportedAt: new Date().toISOString()
  };
}

/**
 * Decrypt a backup envelope using the user's password.
 */
export async function decryptBackup(envelope, password) {
  if (!envelope || envelope.app !== 'My Card Tracker' || !envelope.ciphertext) {
    throw new Error('Invalid backup file format.');
  }
  if (!password) {
    throw new Error('Please enter the backup password.');
  }
  const salt = fromBase64(envelope.salt);
  const iv = fromBase64(envelope.iv);
  const ciphertext = fromBase64(envelope.ciphertext);
  const iterations = Number(envelope.iterations) || 100000;

  const key = await deriveAESKeyPBKDF2(password, salt, iterations);
  let decryptedBuffer;
  try {
    decryptedBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ciphertext
    );
  } catch {
    throw new Error('Incorrect password or corrupted backup file.');
  }

  const jsonText = textDecoder.decode(new Uint8Array(decryptedBuffer));
  const parsed = JSON.parse(jsonText);
  if (!parsed || !Array.isArray(parsed.cards)) {
    throw new Error('Backup payload is missing card data.');
  }
  return parsed;
}
