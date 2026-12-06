#!/usr/bin/env node
/* global fetch, URL, URLSearchParams, setTimeout */
// Owner-side X relay.
//
// Use this when the Kantora server runs without its own X_BEARER_TOKEN: the
// relay reads the timelines of every registered live `x_profile` source from
// the X API v2 with the operator's token and forwards each original post to the
// owner-only `POST /sources/import` route as an `x_post` with `relayedLookup`.
// The server re-validates the payload, deduplicates by post ID and stores it
// with `provenance: "manual_import"`.
//
// Usage:
//   KANTORA_BASE_URL=https://kantora.kapustazh.dev \
//   KANTORA_ADMIN_PASSWORD=... X_BEARER_TOKEN=... \
//   node scripts/x-relay.mjs [--once] [--url <tweet-url> ...]
//
// Optional: X_RELAY_INTERVAL_SECONDS (default 600), X_RELAY_MAX_RESULTS (default 5),
// X_RELAY_STATE_FILE (default .x-relay-state.json, gitignored via .x-relay-*).

import { readFile, writeFile } from 'node:fs/promises';
import { argv, env, exit, stderr, stdout } from 'node:process';

const baseUrl = (env.KANTORA_BASE_URL ?? 'https://kantora.kapustazh.dev').replace(/\/+$/, '');
const apiBase = `${baseUrl}/api`;
const password = env.KANTORA_ADMIN_PASSWORD;
const bearer = env.X_BEARER_TOKEN;
const xBase = (env.X_API_BASE_URL ?? 'https://api.x.com').replace(/\/+$/, '');
const intervalMs = Number(env.X_RELAY_INTERVAL_SECONDS ?? 600) * 1000;
const maxResults = Math.min(100, Math.max(5, Number(env.X_RELAY_MAX_RESULTS ?? 5)));
const stateFile = env.X_RELAY_STATE_FILE ?? '.x-relay-state.json';

const rawArgs = argv.slice(2);
const once = rawArgs.includes('--once');
const targetUrls = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  const arg = rawArgs[i];
  if (arg === '--url' && rawArgs[i + 1]) {
    targetUrls.push(rawArgs[i + 1]);
    i += 1;
  } else if (arg?.startsWith('--url=')) {
    targetUrls.push(arg.slice('--url='.length));
  }
}

if (!password || !bearer) {
  stderr.write('KANTORA_ADMIN_PASSWORD and X_BEARER_TOKEN are required.\n');
  exit(1);
}

const log = (message) => stdout.write(`[x-relay ${new Date().toISOString()}] ${message}\n`);

async function loadState() {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'));
  } catch {
    return { sinceIds: {} };
  }
}

async function signIn() {
  const response = await fetch(`${apiBase}/owner/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-kantora-admin': '1' },
    body: JSON.stringify({ password }),
  });
  if (!response.ok) throw new Error(`owner sign-in failed: HTTP ${String(response.status)}`);
  const setCookie = response.headers.get('set-cookie');
  if (!setCookie) throw new Error('owner sign-in returned no session cookie');
  return setCookie.split(';')[0];
}

async function xGet(path) {
  const response = await fetch(`${xBase}${path}`, { headers: { authorization: `Bearer ${bearer}` } });
  if (response.status === 404) {
    return { notFound: true };
  }
  if (!response.ok) {
    throw new Error(`X API ${path.split('?')[0]} -> HTTP ${String(response.status)}`);
  }
  return response.json();
}

function extractPostId(rawUrl) {
  const parsed = new URL(rawUrl);
  const match = /\/status\/([1-9]\d{0,24})(?:\/|$)/.exec(parsed.pathname);
  if (!match?.[1]) {
    throw new TypeError(`Could not extract post ID from URL: ${rawUrl}`);
  }
  return match[1];
}

async function importRelayedPost(cookie, url, post, author) {
  const response = await fetch(`${apiBase}/sources/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-kantora-admin': '1', cookie },
    body: JSON.stringify({
      kind: 'x_post',
      url,
      relayedLookup: {
        post,
        ...(author ? { author } : {}),
      },
    }),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}

async function relayUrls(urls) {
  const cookie = await signIn();
  let inserted = 0;
  let duplicates = 0;
  let skipped = 0;
  for (const rawUrl of urls) {
    let postId;
    try {
      postId = extractPostId(rawUrl);
    } catch (error) {
      skipped += 1;
      log(`skip ${rawUrl}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const query = new URLSearchParams({
      'tweet.fields': 'created_at,author_id,referenced_tweets,entities',
      expansions: 'author_id',
      'user.fields': 'username,name',
    });
    let payload;
    try {
      payload = await xGet(`/2/tweets/${postId}?${query.toString()}`);
    } catch (error) {
      skipped += 1;
      log(`url ${postId}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (payload.notFound || !payload.data) {
      skipped += 1;
      log(`url ${postId}: not found or unavailable on X`);
      continue;
    }
    const post = payload.data;
    const users = Array.isArray(payload.includes?.users) ? payload.includes.users : [];
    const author = users.find((u) => u.id === post.author_id);
    const result = await importRelayedPost(cookie, rawUrl, post, author);
    if (result.status === 201) {
      inserted += 1;
      log(`imported ${rawUrl} -> ${result.body?.event?.id ?? postId}`);
    } else if (result.status === 200) {
      duplicates += 1;
      log(`duplicate ${rawUrl} -> ${result.body?.event?.id ?? postId}`);
    } else {
      skipped += 1;
      log(`url ${postId}: HTTP ${String(result.status)} ${result.body?.code ?? ''} ${result.body?.message ?? ''}`);
    }
  }
  log(`urls=${String(urls.length)} inserted=${String(inserted)} duplicates=${String(duplicates)} skipped=${String(skipped)}`);
}

async function relayCycle(state) {
  const cookie = await signIn();
  const sourcesResponse = await fetch(`${apiBase}/sources?dataSource=live`, {
    headers: { 'x-kantora-admin': '1', cookie },
  });
  if (!sourcesResponse.ok) throw new Error(`GET /sources -> HTTP ${String(sourcesResponse.status)}`);
  const { sources } = await sourcesResponse.json();
  const profiles = sources.filter(
    (s) => s.kind === 'x_profile' && s.enabled !== false && s.status !== 'removed' && s.xUserId,
  );
  let inserted = 0;
  let duplicates = 0;
  for (const profile of profiles) {
    const query = new URLSearchParams({
      'tweet.fields': 'created_at,author_id,referenced_tweets,entities',
      exclude: 'retweets,replies',
      max_results: String(maxResults),
    });
    const sinceId = state.sinceIds[profile.xUserId];
    if (sinceId) query.set('since_id', sinceId);
    let timeline;
    try {
      timeline = await xGet(`/2/users/${profile.xUserId}/tweets?${query.toString()}`);
    } catch (error) {
      log(`@${profile.handle}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (timeline.notFound) {
      log(`@${profile.handle}: X user ID ${profile.xUserId} not found`);
      continue;
    }
    const posts = Array.isArray(timeline.data) ? timeline.data : [];
    let profileInserted = 0;
    let profileDupes = 0;
    // Oldest first so the server observes them in chronological order.
    for (const post of [...posts].reverse()) {
      const result = await importRelayedPost(
        cookie,
        `https://x.com/${profile.handle}/status/${post.id}`,
        post,
        {
          id: profile.xUserId,
          username: profile.handle,
          ...(profile.displayName ? { name: profile.displayName } : {}),
        },
      );
      if (result.status === 201) {
        inserted += 1;
        profileInserted += 1;
      } else if (result.status === 200) {
        duplicates += 1;
        profileDupes += 1;
      } else {
        log(`@${profile.handle}/${post.id}: HTTP ${String(result.status)} ${result.body?.code ?? ''} ${result.body?.message ?? ''}`);
      }
    }
    const newest = timeline.meta?.newest_id ?? posts[0]?.id;
    if (newest) state.sinceIds[profile.xUserId] = newest;
    if (posts.length > 0) {
      log(`@${profile.handle}: fetched=${String(posts.length)} inserted=${String(profileInserted)} duplicates=${String(profileDupes)}`);
    }
  }
  await writeFile(stateFile, JSON.stringify(state, null, 2));
  log(`profiles=${String(profiles.length)} inserted=${String(inserted)} duplicates=${String(duplicates)}`);
}

if (targetUrls.length > 0) {
  try {
    await relayUrls(targetUrls);
  } catch (error) {
    log(`url relay failed: ${error instanceof Error ? error.message : String(error)}`);
    exit(1);
  }
} else {
  const state = await loadState();
  for (;;) {
    try {
      await relayCycle(state);
    } catch (error) {
      log(`cycle failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (once) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
