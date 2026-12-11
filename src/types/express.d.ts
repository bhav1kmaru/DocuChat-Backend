export {};

declare global {
  namespace Express {
    interface Request {
      /** Set only by the `requireAuth` middleware, from a verified access token. Never from client input. */
      user?: { id: string };
    }
  }
}
