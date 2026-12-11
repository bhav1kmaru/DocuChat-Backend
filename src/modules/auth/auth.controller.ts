import type { CookieOptions, Request, Response } from 'express';
import { parse } from '../../shared/http/validate.js';
import { LoginSchema, RegisterSchema } from './auth.schemas.js';
import type { AuthService, IssuedSession } from './auth.service.js';
import type { User } from './user.repository.js';

export const REFRESH_COOKIE = 'refresh_token';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

export const toUserDto = (u: User) => ({
  id: u.id,
  email: u.email,
  displayName: u.displayName,
  createdAt: u.createdAt.toISOString(),
});

export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookieSecure: boolean,
  ) {}

  register = async (req: Request, res: Response) => {
    const session = await this.auth.register(parse(RegisterSchema, req.body));
    this.sendSession(res, 201, session);
  };

  login = async (req: Request, res: Response) => {
    const session = await this.auth.login(parse(LoginSchema, req.body));
    this.sendSession(res, 200, session);
  };

  refresh = async (req: Request, res: Response) => {
    try {
      const session = await this.auth.refresh(this.readCookie(req));
      this.sendSession(res, 200, session);
    } catch (err) {
      res.clearCookie(REFRESH_COOKIE, this.cookieOptions());
      throw err;
    }
  };

  logout = async (req: Request, res: Response) => {
    await this.auth.logout(this.readCookie(req));
    res.clearCookie(REFRESH_COOKIE, this.cookieOptions());
    res.status(204).end();
  };

  me = async (req: Request, res: Response) => {
    const user = await this.auth.getUser(req.user!.id);
    res.json({ user: toUserDto(user) });
  };

  private readCookie(req: Request): string | undefined {
    const v: unknown = (req.cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE];
    return typeof v === 'string' && v.length > 0 && v.length <= 128 ? v : undefined;
  }

  private cookieOptions(): CookieOptions {
    return { httpOnly: true, secure: this.cookieSecure, sameSite: 'strict', path: REFRESH_COOKIE_PATH };
  }

  private sendSession(res: Response, status: number, s: IssuedSession) {
    res.cookie(REFRESH_COOKIE, s.refreshToken.raw, {
      ...this.cookieOptions(),
      expires: s.refreshToken.expiresAt,
    });
    res.setHeader('Cache-Control', 'no-store');
    res
      .status(status)
      .json({ user: toUserDto(s.user), accessToken: s.access.token, expiresIn: s.access.expiresIn });
  }
}
