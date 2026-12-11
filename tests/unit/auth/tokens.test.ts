import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { TokenService } from '../../../src/modules/auth/tokens.js';

const cfg = {
  jwtSecret: 's'.repeat(48),
  jwtIssuer: 'docuchat-api',
  jwtAudience: 'docuchat-web',
  accessTokenTtlSeconds: 900,
  refreshTokenTtlDays: 7,
};
const svc = new TokenService(cfg);
const key = new TextEncoder().encode(cfg.jwtSecret);

const forge = (mutate: (j: SignJWT) => SignJWT = (j) => j, k: Uint8Array = key) =>
  mutate(
    new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(randomUUID())
      .setIssuer(cfg.jwtIssuer)
      .setAudience(cfg.jwtAudience)
      .setIssuedAt()
      .setExpirationTime('5m'),
  ).sign(k);

describe('TokenService', () => {
  it('round-trips a user id', async () => {
    const id = randomUUID();
    const { token, expiresIn } = await svc.signAccessToken(id);
    expect(expiresIn).toBe(900);
    await expect(svc.verifyAccessToken(token)).resolves.toBe(id);
  });

  it('accepts a correctly forged-by-us token (sanity check for the forge helper)', async () => {
    await expect(svc.verifyAccessToken(await forge())).resolves.toBeTypeOf('string');
  });

  it.each([
    ['wrong secret', () => forge(undefined, new TextEncoder().encode('x'.repeat(48)))],
    ['wrong issuer', () => forge((j) => j.setIssuer('evil'))],
    ['wrong audience', () => forge((j) => j.setAudience('other-app'))],
    ['expired', () => forge((j) => j.setExpirationTime(Math.floor(Date.now() / 1000) - 10))],
    ['non-uuid subject', () => forge((j) => j.setSubject('admin'))],
  ])('rejects a token with %s', async (_name, make) => {
    await expect(svc.verifyAccessToken(await make())).rejects.toMatchObject({ status: 401 });
  });

  it('rejects alg=none tokens', async () => {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const token = `${enc({ alg: 'none', typ: 'JWT' })}.${enc({
      sub: randomUUID(),
      iss: cfg.jwtIssuer,
      aud: cfg.jwtAudience,
      iat: now,
      exp: now + 300,
    })}.`;
    await expect(svc.verifyAccessToken(token)).rejects.toMatchObject({ status: 401 });
  });

  it('rejects a tampered payload', async () => {
    const { token } = await svc.signAccessToken(randomUUID());
    const [h, , s] = token.split('.');
    const payload = Buffer.from(
      JSON.stringify({ sub: randomUUID(), iss: cfg.jwtIssuer, aud: cfg.jwtAudience }),
    ).toString('base64url');
    await expect(svc.verifyAccessToken(`${h}.${payload}.${s}`)).rejects.toMatchObject({ status: 401 });
  });

  it('creates high-entropy refresh tokens and stores only their hash', () => {
    const a = svc.newRefreshToken();
    const b = svc.newRefreshToken();
    expect(a.raw).not.toBe(b.raw);
    expect(a.raw.length).toBeGreaterThanOrEqual(43);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(svc.hashRefreshToken(a.raw)).toBe(a.hash);
    expect(a.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);
  });
});
