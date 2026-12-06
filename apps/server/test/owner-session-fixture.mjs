import assert from 'node:assert/strict';

export async function signInAdmin(base, password) {
  const response = await globalThis.fetch(base + '/api/owner/session', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-kantora-admin': '1'},
    body: JSON.stringify({password}),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /Secure; HttpOnly; SameSite=Strict$/);
  return { cookie: cookie.split(';')[0], 'x-kantora-admin': '1' };
}
