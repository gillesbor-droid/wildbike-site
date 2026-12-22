import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const host = process.env.REMOTE_HOST;
const user = process.env.REMOTE_USER;
assert.match(host || '', /^[a-zA-Z0-9.-]+$/, 'REMOTE_HOST is required');
assert.match(user || '', /^[a-zA-Z0-9_-]+$/, 'REMOTE_USER is required');

const token = randomBytes(32).toString('hex');
const filename = `deploy-cache-purge-${randomBytes(16).toString('hex')}.php`;
const remotePath = `/home/${user}/public_html/${filename}`;
const expires = Math.floor(Date.now() / 1000) + 300;
const ssh = (command, input) => execFileSync('ssh', [`${user}@${host}`, command], {
  input,
  encoding: 'utf8',
  timeout: 45000,
  stdio: ['pipe', 'pipe', 'pipe'],
});

// The WordPress CLI purge does not invalidate untagged static HTML in WebADC.
// Send the documented purge response through the public host, then remove the
// short-lived endpoint. POST, a random bearer token and expiry restrict access.
const php = `<?php
header('Cache-Control: no-store');
header('X-LiteSpeed-Cache-Control: no-cache');
header('X-Robots-Tag: noindex');
if ($_SERVER['REQUEST_METHOD'] !== 'POST'
    || time() > ${expires}
    || !hash_equals('Bearer ${token}', $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '')) {
    http_response_code(404);
    exit;
}
header('X-LiteSpeed-Purge: *');
header('Content-Type: text/plain');
echo 'purged';
`;

try {
  ssh(`umask 077; cat > '${remotePath}' && chmod 644 '${remotePath}'`, php);
  ssh(`php -l '${remotePath}'`);
  // WebADC sometimes resets the connection before processing the purge.
  // Retry only that request; the workflow still checks every public URL.
  const maxAttempts = 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(`https://wildbike.fr/${filename}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });
      assert.equal(response.status, 200, `WebADC purge: HTTP ${response.status}`);
      assert.equal((await response.text()).trim(), 'purged', 'Unexpected WebADC purge response');
      console.log('OK WebADC static and WordPress cache purge requested');
      break;
    } catch (error) {
      if (!['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
      console.warn(`WebADC disconnected (${attempt}/${maxAttempts})`);
      if (attempt < maxAttempts) {
        await delay(1000);
        continue;
      }
      // Try the same public HTTPS endpoint from the hosting account.
      // Keep the temporary authorization header out of process arguments.
      const result = ssh(
        `curl -q -fsS --max-time 25 -X POST -H @- 'https://wildbike.fr/${filename}' || true`,
        `Authorization: Bearer ${token}\n`,
      );
      console.log(result.trim() === 'purged'
        ? 'WebADC purge acknowledged from hosting account'
        : 'No purge acknowledgement; verify public pages');
    }
  }
} finally {
  ssh(`rm -f -- '${remotePath}'`);
}
