import crypto from 'node:crypto';
import { config } from '../../config.js';

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string): ParsedSignatureHeader | null {
  const parts = header.split(',').map((p) => p.trim());
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') {
      const parsed = Number(val);
      if (Number.isInteger(parsed) && parsed > 0) {
        timestamp = parsed;
      }
    } else if (key === 'v1' && val.length > 0) {
      signatures.push(val.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    return null;
  }

  return { timestamp, signatures };
}

export function computeWebhookSignature(
  rawBody: string,
  timestamp: number,
  secret = config.PAYMENT_WEBHOOK_SECRET,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
}

export interface VerifySignatureResult {
  valid: boolean;
  reason?: string;
  timestamp?: number;
}

export function verifyWebhookSignature(
  rawBody: string,
  headerValue: string | undefined,
  options?: {
    secret?: string;
    toleranceSeconds?: number;
    nowSeconds?: number;
  },
): VerifySignatureResult {
  if (!headerValue || typeof headerValue !== 'string') {
    return { valid: false, reason: 'MISSING_SIGNATURE_HEADER' };
  }

  const parsed = parseSignatureHeader(headerValue);
  if (!parsed) {
    return { valid: false, reason: 'MALFORMED_SIGNATURE_HEADER' };
  }

  const tolerance = options?.toleranceSeconds ?? config.PAYMENT_WEBHOOK_TOLERANCE_SECONDS;
  const nowSec = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - parsed.timestamp) > tolerance) {
    return {
      valid: false,
      reason: 'SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE',
      timestamp: parsed.timestamp,
    };
  }

  const expectedHex = computeWebhookSignature(
    rawBody,
    parsed.timestamp,
    options?.secret ?? config.PAYMENT_WEBHOOK_SECRET,
  );
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sigHex of parsed.signatures) {
    if (!/^[0-9a-f]+$/.test(sigHex)) continue;
    const candidateBuf = Buffer.from(sigHex, 'hex');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { valid: true, timestamp: parsed.timestamp };
    }
  }

  return { valid: false, reason: 'SIGNATURE_MISMATCH', timestamp: parsed.timestamp };
}
