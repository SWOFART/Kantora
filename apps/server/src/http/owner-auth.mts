import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SourceAuthContext } from '../ingestion/trusted-sources.mts';

const cookieName = '__Host-kantora_admin';
const sessionLifetime = 8 * 60 * 60;
const cookie = (id: string, age: number) =>
  `${cookieName}=${id}; Path=/; Max-Age=${String(age)}; Secure; HttpOnly; SameSite=Strict`;

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function sessionId(request: Request): string | undefined {
  return request.headers.get('cookie')?.split(';')
    .map(entry => entry.trim())
    .find(entry => entry.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}

export function createOwnerSessions(password: string | undefined, now = Date.now) {
  const expected = password ? hash(password) : undefined;
  const sessions = new Map<string, number>();
  let failedAttempts = 0;
  let resetFailuresAt = 0;

  return {
    resolve: (request: Request): SourceAuthContext => {
      if (request.method !== 'GET' && request.headers.get('x-kantora-admin') !== '1') {
        return { role: 'public' };
      }
      const id = sessionId(request);
      if (id !== undefined) {
        const expiry = sessions.get(id);
        if (expiry !== undefined && expiry > now()) return { role: 'owner', actorId: 'staging-owner' };
        sessions.delete(id);
      }
      return { role: 'public' };
    },
    signIn(request: Request, candidate: unknown): Response {
      if (request.headers.get('x-kantora-admin') !== '1') {
        return Response.json({ message: 'Admin request required.' }, { status: 403 });
      }
      if (expected === undefined) {
        return Response.json({ message: 'Admin access is not configured.' }, { status: 403 });
      }
      const timestamp = now();
      if (timestamp >= resetFailuresAt) {
        failedAttempts = 0;
        resetFailuresAt = timestamp + 60_000;
      }
      if (failedAttempts >= 10) {
        return Response.json({ message: 'Too many attempts. Try again in a minute.' }, { status: 429 });
      }
      if (typeof candidate !== 'string' || !timingSafeEqual(hash(candidate), expected)) {
        failedAttempts++;
        return Response.json({ message: 'Incorrect admin password.' }, { status: 403 });
      }
      failedAttempts = 0;
      for (const [id, expiry] of sessions) {
        if (expiry <= timestamp) sessions.delete(id);
      }
      const previous = sessionId(request);
      if (previous !== undefined) sessions.delete(previous);
      const id = randomBytes(32).toString('base64url');
      sessions.set(id, timestamp + sessionLifetime * 1000);
      return Response.json({ role: 'owner' }, { headers: { 'set-cookie': cookie(id, sessionLifetime) } });
    },
    signOut(request: Request): Response {
      if (request.headers.get('x-kantora-admin') !== '1') {
        return Response.json({ message: 'Admin request required.' }, { status: 403 });
      }
      const id = sessionId(request);
      if (id !== undefined) sessions.delete(id);
      return new Response(null, { status: 204, headers: { 'set-cookie': cookie('', 0) } });
    },
  };
}

export type OwnerSessions = ReturnType<typeof createOwnerSessions>;
