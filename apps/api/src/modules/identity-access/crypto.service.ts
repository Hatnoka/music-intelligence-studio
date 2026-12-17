import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { AuthChannel } from '@prisma/client';
import * as argon2 from 'argon2';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import * as OTPAuth from 'otpauth';
import type { AuthConfig } from '../../common/config/auth.config.js';
import { AUTH_CONFIG_TOKEN } from './tokens.js';

export interface AccessTokenPayload {
  sub: string;
  sid: string;
  ch: AuthChannel;
  mfa: boolean;
}

const COMMON_WEAK_PASSWORDS = new Set([
  'password123!',
  'qwerty12345!',
  'admin123456!',
  'welcome1234!',
  'letmein1234!',
  'music123456!',
]);

@Injectable()
export class CryptoService {
  private readonly jwtKey: Uint8Array;
  private readonly mfaKey: Buffer;
  // Pre-computed dummy Argon2id hash for constant-time failed login mitigation
  private dummyHashPromise: Promise<string> | null = null;

  constructor(@Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthConfig) {
    this.jwtKey = new TextEncoder().encode(config.jwtAccessSecret);
    this.mfaKey = Buffer.from(config.mfaEncryptionKeyHex, 'hex');
  }

  normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  validatePasswordPolicy(password: string): void {
    const violations: string[] = [];
    if (password.length < 12) violations.push('at least 12 characters');
    if (password.length > 128) violations.push('at most 128 characters');
    if (!/[a-z]/.test(password)) violations.push('one lowercase letter');
    if (!/[A-Z]/.test(password)) violations.push('one uppercase letter');
    if (!/[0-9]/.test(password)) violations.push('one digit');
    if (!/[^A-Za-z0-9]/.test(password)) violations.push('one special character');
    if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase())) {
      violations.push('must not be a commonly compromised password');
    }

    if (violations.length > 0) {
      throw new BadRequestException({
        errorCode: 'WEAK_PASSWORD',
        message: `Password does not meet security policy: ${violations.join(', ')}.`,
      });
    }
  }

  async hashPassword(password: string): Promise<string> {
    return argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 65536, // 64 MiB (OWASP ASVS 5.0 aligned)
      timeCost: 3,
      parallelism: 1,
    });
  }

  async verifyPassword(hash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }

  async verifyDummyPassword(password: string): Promise<void> {
    if (!this.dummyHashPromise) {
      this.dummyHashPromise = this.hashPassword('Dummy-Constant-Time-Password-99!');
    }
    const dummy = await this.dummyHashPromise;
    await this.verifyPassword(dummy, password);
  }

  generateOpaqueToken(bytes = 32): string {
    return randomBytes(bytes).toString('base64url');
  }

  sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  hashIp(ip: string | undefined | null): string | null {
    if (!ip) return null;
    return createHash('sha256')
      .update(`${this.config.ipHashSalt}:${ip}`, 'utf8')
      .digest('hex');
  }

  constantTimeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  }

  encryptSecret(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.mfaKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}.${authTag.toString('hex')}.${encrypted.toString('hex')}`;
  }

  decryptSecret(ciphertext: string): string {
    const parts = ciphertext.split('.');
    if (parts.length !== 3) {
      throw new Error('Invalid encrypted secret format.');
    }
    const iv = Buffer.from(parts[0]!, 'hex');
    const authTag = Buffer.from(parts[1]!, 'hex');
    const encrypted = Buffer.from(parts[2]!, 'hex');
    const decipher = createDecipheriv('aes-256-gcm', this.mfaKey, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  }

  async signAccessToken(payload: AccessTokenPayload): Promise<string> {
    const ttl =
      payload.ch === 'ADMIN'
        ? this.config.adminAccessTokenTtlSec
        : this.config.webAccessTokenTtlSec;

    return new SignJWT({ sid: payload.sid, ch: payload.ch, mfa: payload.mfa })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(payload.sub)
      .setIssuedAt()
      .setExpirationTime(`${ttl}s`)
      .setIssuer('mis-api')
      .setAudience(payload.ch === 'ADMIN' ? 'mis-admin' : 'mis-web')
      .sign(this.jwtKey);
  }

  async verifyAccessToken(token: string, expectedChannel?: AuthChannel): Promise<AccessTokenPayload> {
    const { payload } = await jwtVerify(token, this.jwtKey, {
      issuer: 'mis-api',
      audience: expectedChannel
        ? expectedChannel === 'ADMIN'
          ? 'mis-admin'
          : 'mis-web'
        : ['mis-web', 'mis-admin'],
    });

    if (
      typeof payload.sub !== 'string' ||
      typeof payload.sid !== 'string' ||
      (payload.ch !== 'WEB' && payload.ch !== 'ADMIN') ||
      typeof payload.mfa !== 'boolean'
    ) {
      throw new Error('Malformed access token claims.');
    }

    return {
      sub: payload.sub,
      sid: payload.sid,
      ch: payload.ch,
      mfa: payload.mfa,
    };
  }

  generateTotpSecret(): string {
    const secret = new OTPAuth.Secret({ size: 20 });
    return secret.base32;
  }

  buildTotpUri(email: string, base32Secret: string): string {
    const totp = new OTPAuth.TOTP({
      issuer: this.config.totpIssuer,
      label: email,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(base32Secret),
    });
    return totp.toString();
  }

  /**
   * Validates a 6-digit TOTP code and returns the exact 30-second time step
   * matched (or null if invalid), allowing callers to block TOTP replay attacks.
   */
  verifyTotpCode(base32Secret: string, code: string, nowMs = Date.now()): bigint | null {
    const sanitized = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(sanitized)) return null;

    const totp = new OTPAuth.TOTP({
      issuer: this.config.totpIssuer,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      secret: OTPAuth.Secret.fromBase32(base32Secret),
    });

    const delta = totp.validate({ token: sanitized, window: 1, timestamp: nowMs });
    if (delta === null) return null;

    const currentStep = Math.floor(nowMs / 1000 / 30);
    return BigInt(currentStep + delta);
  }

  generateRecoveryCodes(count = 10): string[] {
    const codes: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const hex = randomBytes(4).toString('hex').toUpperCase();
      codes.push(`${hex.slice(0, 4)}-${hex.slice(4, 8)}`);
    }
    return codes;
  }

  normalizeRecoveryCode(code: string): string {
    return code.trim().toUpperCase();
  }
}
