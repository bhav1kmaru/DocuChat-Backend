import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, refreshCookieFrom, registerUser, type TestApp } from '../../helpers/app.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const PASSWORD = 'correct horse battery staple';

describe('POST /auth/register', () => {
  it('creates a user, returns an access token and sets a hardened refresh cookie', async () => {
    const res = await request(t.app)
      .post('/api/v1/auth/register')
      .send({ email: '  Alice@Example.COM ', password: PASSWORD, displayName: 'Alice' })
      .expect(201);

    expect(res.body.user).toMatchObject({ email: 'alice@example.com', displayName: 'Alice' });
    expect(res.body.accessToken).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(res.body.expiresIn).toBe(900);
    expect(JSON.stringify(res.body)).not.toMatch(/hash|password/i);
    expect(res.headers['cache-control']).toBe('no-store');

    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('refresh_token='),
    )!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);

    const { rows } = await t.container.pool.query<{ password_hash: string }>(
      `SELECT password_hash FROM users`,
    );
    expect(rows[0]!.password_hash).toMatch(/^\$argon2id\$/);
  });

  it('rejects duplicate emails case-insensitively', async () => {
    await registerUser(t.app, 'bob@example.com');
    const res = await request(t.app)
      .post('/api/v1/auth/register')
      .send({ email: 'BOB@example.com', password: PASSWORD })
      .expect(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it.each([
    [{ email: 'not-an-email', password: PASSWORD }, 'email'],
    [{ email: 'a@b.co', password: 'short' }, 'password'],
    [{ email: 'a@b.co', password: 'x'.repeat(129) }, 'password'],
    [{ password: PASSWORD }, 'email'],
  ])('validates input %#', async (body, field) => {
    const res = await request(t.app).post('/api/v1/auth/register').send(body).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const details = res.body.error.details as Array<{ path: string }>;
    expect(details.map((d) => d.path)).toContain(field);
  });
});

describe('POST /auth/login', () => {
  it('logs in with valid credentials', async () => {
    const { email, userId } = await registerUser(t.app);
    const res = await request(t.app)
      .post('/api/v1/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    expect(res.body.user.id).toBe(userId);
    expect(refreshCookieFrom(res)).toBeDefined();
  });

  it('returns the same generic error for a wrong password and an unknown email', async () => {
    const { email } = await registerUser(t.app);
    const wrong = await request(t.app).post('/api/v1/auth/login').send({ email, password: 'nope-nope-nope' });
    const unknown = await request(t.app)
      .post('/api/v1/auth/login')
      .send({ email: 'ghost@x.dev', password: PASSWORD });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
  });
});

describe('GET /auth/me', () => {
  it('returns the current user for a valid token', async () => {
    const u = await registerUser(t.app);
    const res = await request(t.app).get('/api/v1/auth/me').set(u.auth).expect(200);
    expect(res.body.user).toMatchObject({ id: u.userId, email: u.email });
  });

  it.each([
    ['no header', {}],
    ['garbage', { Authorization: 'Bearer not.a.jwt' }],
    ['wrong scheme', { Authorization: 'Basic dXNlcjpwYXNz' }],
  ])('rejects %s with 401', async (_n, headers) => {
    const res = await request(t.app).get('/api/v1/auth/me').set(headers).expect(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects a token whose signature was tampered with', async () => {
    const u = await registerUser(t.app);
    const tampered = u.accessToken.slice(0, -2) + (u.accessToken.endsWith('AA') ? 'BB' : 'AA');
    await request(t.app).get('/api/v1/auth/me').set('Authorization', `Bearer ${tampered}`).expect(401);
  });
});

describe('refresh token rotation', () => {
  it('rotates the refresh token and issues a new access token', async () => {
    const u = await registerUser(t.app);
    const res = await request(t.app).post('/api/v1/auth/refresh').set('Cookie', u.refreshCookie).expect(200);
    const next = refreshCookieFrom(res);
    expect(next).toBeDefined();
    expect(next).not.toBe(u.refreshCookie);
    await request(t.app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${res.body.accessToken}`)
      .expect(200);
  });

  it('detects reuse of a rotated token and revokes the whole family', async () => {
    const u = await registerUser(t.app);
    const rotated = refreshCookieFrom(
      await request(t.app).post('/api/v1/auth/refresh').set('Cookie', u.refreshCookie).expect(200),
    )!;

    // Attacker replays the old token → rejected, and the legitimate new token is revoked too.
    const replay = await request(t.app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', u.refreshCookie)
      .expect(401);
    expect(replay.body.error.code).toBe('INVALID_REFRESH_TOKEN');
    await request(t.app).post('/api/v1/auth/refresh').set('Cookie', rotated).expect(401);
  });

  it('does not affect other sessions of the same user', async () => {
    const u = await registerUser(t.app);
    const second = refreshCookieFrom(
      await request(t.app)
        .post('/api/v1/auth/login')
        .send({ email: u.email, password: PASSWORD })
        .expect(200),
    )!;
    await request(t.app).post('/api/v1/auth/logout').set('Cookie', u.refreshCookie).expect(204);
    await request(t.app).post('/api/v1/auth/refresh').set('Cookie', second).expect(200);
  });

  it('rejects a missing, unknown or expired refresh token', async () => {
    await request(t.app).post('/api/v1/auth/refresh').expect(401);
    await request(t.app).post('/api/v1/auth/refresh').set('Cookie', 'refresh_token=unknown').expect(401);
    const u = await registerUser(t.app);
    await t.container.pool.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 second'`);
    await request(t.app).post('/api/v1/auth/refresh').set('Cookie', u.refreshCookie).expect(401);
  });

  it('logout revokes the session and clears the cookie', async () => {
    const u = await registerUser(t.app);
    const res = await request(t.app).post('/api/v1/auth/logout').set('Cookie', u.refreshCookie).expect(204);
    expect(String(res.headers['set-cookie'])).toMatch(/refresh_token=;/);
    await request(t.app).post('/api/v1/auth/refresh').set('Cookie', u.refreshCookie).expect(401);
  });

  it('logout without a cookie is a no-op 204', async () => {
    await request(t.app).post('/api/v1/auth/logout').expect(204);
  });
});

describe('auth rate limiting', () => {
  let limited: TestApp;
  beforeAll(async () => {
    limited = await createTestApp({ RATE_LIMIT_AUTH_PER_MIN: '3' });
  });
  afterAll(() => limited.close());

  it('returns 429 with Retry-After after too many login attempts', async () => {
    await limited.reset();
    const attempt = () =>
      request(limited.app)
        .post('/api/v1/auth/login')
        .send({ email: 'victim@x.dev', password: 'wrong-password' });
    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);
    const res = await attempt();
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBeDefined();
  });
});
