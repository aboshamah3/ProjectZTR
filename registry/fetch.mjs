// Reads a file by path or https:// address, for the release scripts (core has its own, stricter
// download code for installs: apps/core/src/tools/fetch.ts).
import { readFile, stat } from 'node:fs/promises';

export const isAddress = (location) => /^[a-z][a-z0-9+.-]*:\/\//i.test(location);

export async function readLocation(location, maxBytes, fetchImpl = fetch) {
  const tooLarge = () => new Error(`${location} is larger than ${maxBytes} bytes`);
  if (!isAddress(location)) {
    const info = await stat(location).catch(() => null);
    if (!info?.isFile()) throw new Error(`${location}: no such file`);
    if (info.size > maxBytes) throw tooLarge();
    return readFile(location);
  }
  if (!location.startsWith('https://')) throw new Error(`${location}: only https:// addresses`);
  let res;
  const chunks = [];
  try {
    res = await fetchImpl(location, { signal: AbortSignal.timeout(120_000) });
    if (res.ok && (!res.url || res.url.startsWith('https://'))) {
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > maxBytes) break;
        chunks.push(chunk);
      }
      if (size > maxBytes) throw tooLarge();
    }
  } catch (err) {
    if (err.message.startsWith(location)) throw err;
    throw new Error(`${location}: could not be read (${err.cause?.code ?? err.name})`);
  }
  if (res.url && !res.url.startsWith('https://')) throw new Error(`${location}: leads to an address without https`);
  if (!res.ok) throw new Error(`${location}: answered ${res.status}`);
  return Buffer.concat(chunks);
}
