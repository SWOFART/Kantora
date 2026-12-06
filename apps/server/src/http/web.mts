import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { ServerResponse } from 'node:http';

const buildDirectory = new URL('../../../web/dist/', import.meta.url);
const publicFiles = new Map([
  ['/', 'index.html'],
  ['/operator', 'admin.html'],
  ['/admin', 'admin.html'],
  ['/admin.html', 'admin.html'],
  ['/design-review.html', 'design-review.html'],
  ['/mark.svg', 'mark.svg'],
  ['/favicon.ico', 'favicon.ico'],
  ['/kantora-logo.png', 'kantora-logo.png'],
  ['/brands/hedera.png', 'brands/hedera.png'],
  ['/brands/ethereum.png', 'brands/ethereum.png'],
  ['/brands/usdc.png', 'brands/usdc.png'],
  ['/brands/uniswap.svg', 'brands/uniswap.svg'],
  ['/brands/ens.svg', 'brands/ens.svg'],
  ['/kantora-watch-coast.webp', 'kantora-watch-coast.webp'],
]);
const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/vnd.microsoft.icon'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

export async function writeWebAsset(
  response: ServerResponse,
  method: 'GET' | 'HEAD',
  path: string,
): Promise<boolean> {
  const builtAsset = /^\/assets\/[a-zA-Z0-9_-]+\.(?:js|css)$/.test(path);
  const filename = builtAsset ? path.slice(1) : publicFiles.get(path);
  if (!filename) return false;

  let body: Buffer;
  try {
    body = await readFile(new URL(filename, buildDirectory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }

  response.writeHead(200, {
    'content-type': mimeTypes.get(extname(filename)) ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': builtAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  response.end(method === 'HEAD' ? undefined : body);
  return true;
}
