import type { Principal } from '@ztr/sdk';
import type { AppDeps } from '../app.js';

/** Hono environment shared by every route: dependencies and, once authenticated, the principal. */
export interface AppEnv {
  Variables: {
    deps: AppDeps;
    principal?: Principal;
  };
}
