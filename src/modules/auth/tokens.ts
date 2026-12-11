import { randomUUID } from 'node:crypto';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { AppError } from '../../shared/errors/AppError.js';
import { randomToken, sha256Hex } from '../../shared/utils/crypto.js';

export interface TokenConfig {
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
}

export interface AccessToken {
  token: string;
  expiresIn: number;
}

const ALG = 'HS256';
const SubSchema = z.uuid();

/**
 * Access tokens: short-lived HS256 JWTs carrying only `sub` (user id). Verification pins the
 * algorithm, issuer and audience, so `alg: none` / algorithm-confusion tokens are rejected.
 * Refresh tokens: opaque 256-bit random strings; only their SHA-256 is persisted.
 */
export class TokenService {
  private readonly key: Uint8Array;

  constructor(private readonly cfg: TokenConfig) {
    this.key = new TextEncoder().encode(cfg.jwtSecret);
  }

  async signAccessToken(userId: string): Promise<AccessToken> {
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: ALG, typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(this.cfg.jwtIssuer)
      .setAudience(this.cfg.jwtAudience)
      .setIssuedAt()
      .setJti(randomUUID())
      .setExpirationTime(`${this.cfg.accessTokenTtlSeconds}s`)
      .sign(this.key);
    return { token, expiresIn: this.cfg.accessTokenTtlSeconds };
  }

  /** Returns the user id, or throws 401. Never reveals why verification failed. */
  async verifyAccessToken(token: string): Promise<string> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: [ALG],
        issuer: this.cfg.jwtIssuer,
        audience: this.cfg.jwtAudience,
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      return SubSchema.parse(payload.sub);
    } catch (err) {
      if (err instanceof joseErrors.JOSEError || err instanceof z.ZodError) {
        throw AppError.unauthenticated('Invalid or expired access token');
      }
      throw err;
    }
  }

  newRefreshToken(): { raw: string; hash: string; expiresAt: Date } {
    const raw = randomToken(32);
    return {
      raw,
      hash: sha256Hex(raw),
      expiresAt: new Date(Date.now() + this.cfg.refreshTokenTtlDays * 24 * 60 * 60 * 1000),
    };
  }

  hashRefreshToken(raw: string): string {
    return sha256Hex(raw);
  }
}
