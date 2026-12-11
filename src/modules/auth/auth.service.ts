import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { isUniqueViolation } from '../../infrastructure/db/pgErrors.js';
import { withTransaction } from '../../infrastructure/db/tx.js';
import { AppError } from '../../shared/errors/AppError.js';
import { ErrorCode } from '../../shared/errors/errorCodes.js';
import type { Logger } from '../../shared/logger.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';
import type { PasswordHasher } from './password.js';
import { RefreshTokenRepository } from './refreshToken.repository.js';
import type { AccessToken, TokenService } from './tokens.js';
import { UserRepository, type User } from './user.repository.js';

export interface IssuedSession {
  user: User;
  access: AccessToken;
  refreshToken: { raw: string; expiresAt: Date };
}

const invalidRefresh = () =>
  new AppError(ErrorCode.INVALID_REFRESH_TOKEN, 401, 'Invalid or expired refresh token');

export class AuthService {
  private readonly users: UserRepository;
  private readonly refreshTokens: RefreshTokenRepository;

  constructor(
    private readonly pool: Pool,
    private readonly hasher: PasswordHasher,
    private readonly tokens: TokenService,
    private readonly logger: Logger,
  ) {
    this.users = new UserRepository(pool);
    this.refreshTokens = new RefreshTokenRepository(pool);
  }

  async register(input: RegisterInput): Promise<IssuedSession> {
    const passwordHash = await this.hasher.hash(input.password);
    let user: User;
    try {
      user = await this.users.create({
        email: input.email,
        passwordHash,
        displayName: input.displayName ?? null,
      });
    } catch (err) {
      if (isUniqueViolation(err, 'users_email_key')) {
        throw AppError.conflict(ErrorCode.EMAIL_TAKEN, 'An account with this email already exists');
      }
      throw err;
    }
    this.logger.info({ userId: user.id }, 'user registered');
    return this.issueSession(user, randomUUID());
  }

  async login(input: LoginInput): Promise<IssuedSession> {
    const found = await this.users.findByEmailWithHash(input.email);
    if (!found) {
      await this.hasher.verifyDummy(input.password);
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, 401, 'Invalid email or password');
    }
    if (!(await this.hasher.verify(found.passwordHash, input.password))) {
      this.logger.warn({ userId: found.id }, 'login failed: bad password');
      throw new AppError(ErrorCode.INVALID_CREDENTIALS, 401, 'Invalid email or password');
    }
    const { passwordHash: _omit, ...user } = found;
    return this.issueSession(user, randomUUID());
  }

  /**
   * Rotates a refresh token. Presenting an already-rotated (revoked) token is treated as theft:
   * the whole token family is revoked, logging out every session derived from it.
   */
  async refresh(rawToken: string | undefined): Promise<IssuedSession> {
    if (!rawToken) throw invalidRefresh();
    const hash = this.tokens.hashRefreshToken(rawToken);

    const outcome = await withTransaction(this.pool, async (tx) => {
      const repo = new RefreshTokenRepository(tx);
      const record = await repo.findByHashForUpdate(hash);
      if (!record) return { kind: 'invalid' as const };
      if (record.revokedAt) {
        const revoked = await repo.revokeFamily(record.familyId);
        return { kind: 'reuse' as const, userId: record.userId, revoked };
      }
      if (record.expiresAt.getTime() <= Date.now()) return { kind: 'invalid' as const };

      const next = this.tokens.newRefreshToken();
      const nextId = await repo.insert({
        userId: record.userId,
        familyId: record.familyId,
        tokenHash: next.hash,
        expiresAt: next.expiresAt,
      });
      await repo.markReplaced(record.id, nextId);
      return { kind: 'rotated' as const, userId: record.userId, next };
    });

    if (outcome.kind === 'invalid') throw invalidRefresh();
    if (outcome.kind === 'reuse') {
      this.logger.warn(
        { userId: outcome.userId, revokedTokens: outcome.revoked },
        'refresh token reuse detected; family revoked',
      );
      throw invalidRefresh();
    }

    const user = await this.users.findById(outcome.userId);
    if (!user) throw invalidRefresh();
    const access = await this.tokens.signAccessToken(user.id);
    return { user, access, refreshToken: { raw: outcome.next.raw, expiresAt: outcome.next.expiresAt } };
  }

  /** Revokes the session (token family) the presented refresh token belongs to. Idempotent. */
  async logout(rawToken: string | undefined): Promise<void> {
    if (!rawToken) return;
    const record = await this.refreshTokens.findByHash(this.tokens.hashRefreshToken(rawToken));
    if (record) await this.refreshTokens.revokeFamily(record.familyId);
  }

  async getUser(userId: string): Promise<User> {
    const user = await this.users.findById(userId);
    if (!user) throw AppError.unauthenticated();
    return user;
  }

  private async issueSession(user: User, familyId: string): Promise<IssuedSession> {
    const refresh = this.tokens.newRefreshToken();
    await this.refreshTokens.insert({
      userId: user.id,
      familyId,
      tokenHash: refresh.hash,
      expiresAt: refresh.expiresAt,
    });
    const access = await this.tokens.signAccessToken(user.id);
    return { user, access, refreshToken: { raw: refresh.raw, expiresAt: refresh.expiresAt } };
  }
}
