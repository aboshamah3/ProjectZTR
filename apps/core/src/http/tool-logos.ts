import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { Hono } from 'hono';
import { ZtrError } from '@ztr/sdk';
import { INSTALL_DIR_NAME } from '../tools/install.js';
import { requirePrincipal } from './actions-routes.js';
import type { AppEnv } from './context.js';

const TOOL_ID = /^[a-z][a-z0-9-]{1,40}$/;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const FILE = /^[a-z0-9][a-z0-9._-]{0,63}\.(svg|png)$/;
const MAX_BYTES = 64 * 1024;

/**
 * `GET /api/v1/tools/:id/:version/logos/:file`: a logo file of an installed tool (manifest `logo`,
 * `tools.list` links it). Signed-in callers only. Every part is matched against a strict pattern
 * and the resolved path must stay inside the tool's install directory, so nothing else on disk is
 * reachable. An SVG is sent with `Content-Security-Policy: sandbox` and `nosniff`: opened on its
 * own it runs no script; the web app shows it only through `<img>`.
 */
export function mountToolLogos(app: Hono<AppEnv>): void {
  app.use('/api/v1/tools/*', requirePrincipal);
  app.get('/api/v1/tools/:id/:version/logos/:file', async (c) => {
    const { id, version, file } = c.req.param();
    if (!TOOL_ID.test(id) || !VERSION.test(version) || !FILE.test(file)) throw new ZtrError('not_found', 'logo not found');
    const root = resolve(c.get('deps').env.ZTR_DATA_DIR, INSTALL_DIR_NAME, id, version);
    const path = resolve(root, 'logos', file);
    if (!path.startsWith(join(root, 'logos') + sep)) throw new ZtrError('not_found', 'logo not found');
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch {
      throw new ZtrError('not_found', 'logo not found');
    }
    if (bytes.length > MAX_BYTES) throw new ZtrError('not_found', 'logo not found');
    return c.body(new Uint8Array(bytes), 200, {
      'Content-Type': file.endsWith('.png') ? 'image/png' : 'image/svg+xml',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      // The URL names the installed version, so its bytes never change.
      'Cache-Control': 'private, max-age=86400, immutable',
    });
  });
}
