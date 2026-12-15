// Small encrypted, tamper-proof envelopes (AES-256-GCM), so sign-in steps can carry their data
// in URLs instead of the server keeping state. The key comes from the Connected Application's
// client secret, separately for each purpose.
import crypto from 'node:crypto';
import { config } from './config.js';

export const sha = (s) => crypto.createHash('sha256').update(s).digest();
export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const randomToken = (bytes = 32) => b64u(crypto.randomBytes(bytes));
export const s256 = (verifier) => b64u(sha(verifier));

const key = (purpose) => sha(`${purpose}:${config.clientSecret}`);

export function seal(purpose, obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(purpose), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return b64u(Buffer.concat([iv, c.getAuthTag(), data]));
}

/** The sealed object, or null if it was not made by this server for this purpose. */
export function unseal(purpose, s) {
  try {
    const buf = Buffer.from(String(s), 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', key(purpose), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString());
  } catch { return null; }
}
