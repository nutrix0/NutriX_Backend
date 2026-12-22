import type { AuthContext } from '../modules/auth/auth.middleware.js';

declare global {
  namespace Express {
    interface Request {
      /** Set by `requireAuth`. */
      auth?: AuthContext;
    }
  }
}

export {};
