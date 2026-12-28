// Where updates of ZTR itself read and write, and the account whose releases count.
import { join } from 'node:path';
import { coreVersion } from '../auth/bootstrap.js';
import { releaseSettings } from '../env.js';
import type { FetchOptions } from '../tools/fetch.js';

/** The two folders shared with the updater on the host (deploy/docker-compose.yml mounts them; docs in deploy/updater.sh). */
export const UPDATE_DIRS = {
  /** Core writes `request.json` here: a version number, never a command, a path or an address. */
  request: '/update/request',
  /** Read-only for core: `status.json`, there only while the updater is installed. */
  status: '/update/status',
} as const;

export interface UpdateRuntime {
  /** Core's own files about updates (`<ZTR_DATA_DIR>/updates`). */
  dataDir: string;
  /** The GitHub account that publishes ProjectZTR; null while none is set: then nothing is ever asked. */
  account: string | null;
  dirs: { request: string; status: string };
  /** The version that runs. */
  version(): Promise<string>;
  /** Only tests set it (a local https server behind the address check). */
  fetch?: Pick<FetchOptions, 'agent' | 'lookup' | 'timeoutMs'>;
}

type TestParts = Partial<Pick<UpdateRuntime, 'dirs' | 'fetch' | 'version'>>;
let testParts: TestParts = {};

/**
 * For e2e only: replaces parts of the runtime of this process. In code on purpose, there is no setting
 * for any of them: whoever could change the folders or the connection could announce a version.
 */
export function setUpdateTestParts(parts: TestParts): void {
  if (process.env.NODE_ENV === 'production') throw new Error('not in production');
  testParts = parts;
}

/** Read at the time of the call, like `publicAddress` in env.ts. */
export function updateRuntimeFromEnv(src: NodeJS.ProcessEnv = process.env): UpdateRuntime {
  const { dataDir, account } = releaseSettings(src);
  return { dataDir: join(dataDir, 'updates'), account, dirs: UPDATE_DIRS, version: coreVersion, ...testParts };
}
