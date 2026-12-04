import { createHash, timingSafeEqual } from 'node:crypto';
import type { SourceAuthContext } from '../ingestion/trusted-sources.mts';

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export function createOwnerAuthResolver(token: string | undefined): (request: Request) => SourceAuthContext {
  const expected = token ? hash(token) : undefined;
  return (request) => {
    const bearer = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (expected !== undefined && bearer !== undefined && timingSafeEqual(hash(bearer), expected)) {
      return { role: 'owner', actorId: 'staging-owner' };
    }
    return { role: 'public' };
  };
}
