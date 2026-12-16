'use strict';

// A tiny stand-in for the Grimoire Consumer API, used by the unit tests (as a fetch
// implementation) and by the CI workflow (as an HTTP server: `node tests/mock-grimoire.js 8089`).

const API_KEY = 'grm_test_key';

// GitHub OIDC: the mock accepts any JWT whose aud is OIDC_AUDIENCE for application OIDC_APPLICATION,
// and issues OIDC_ACCESS_TOKEN, which may only read the production environment.
const OIDC_AUDIENCE = 'grimoire';
const OIDC_APPLICATION = 'my-app';
const OIDC_ACCESS_TOKEN = 'grm_tok_oidc_test';
const OIDC_EXPIRES_AT = '2030-01-01T00:15:00+00:00';

// Stand-in for the runner's ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN, used by the unit tests.
const ID_TOKEN_REQUEST_URL = 'https://pipelines.actions.example/idtoken?api-version=2.0';
const ID_TOKEN_REQUEST_TOKEN = 'runner-request-token';

/** An unsigned JWT with the given claims (the mock doesn't check signatures). */
function fakeJwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.signature`;
}

function jwtClaims(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

const DATA = {
  production: {
    secrets: {
      'database-password': 'pa$$w0rd"with\\specials',
      'smtp-password': 'smtp-secret',
      'multi-line': 'line one\nline two',
    },
    configurations: {
      'Database:Host': 'osasco',
      'Database:Port': '3306',
      'Feature:DarkMode': 'true',
    },
  },
  staging: {
    secrets: {},
    configurations: { 'Feature:DarkMode': 'false' },
  },
  // Configuration value types (string, multiline, array, json). A plain string means no valueType,
  // as older Grimoire servers send.
  structured: {
    secrets: {},
    configurations: {
      AllowedIps: { value: '["10.0.0.1","10.0.0.2"]', valueType: 'array' },
      'Network:AllowedIps': { value: '["192.168.0.1"]', valueType: 'array' },
      Smtp: {
        value: '{\n  "Host": "mail.example",\n  "Port": 587,\n  "Tls": true,\n  "Ratio": 1.50,\n  "Backup": null,\n  "Tags": ["a", "b"],\n  "Empty": {}\n}',
        valueType: 'json',
      },
      'Smtp:Legacy': 'plain',
      Banner: { value: 'line one\nline two', valueType: 'multiline' },
      EmptyList: { value: '[]', valueType: 'array' },
      Broken: { value: '[not json', valueType: 'array' },
      NotAnArray: { value: '{"a":1}', valueType: 'array' },
      Title: { value: 'Grimoire', valueType: 'string' },
      Future: { value: 'x', valueType: 'yaml' },
    },
  },
};

/** @returns {{ status: number, body: unknown }} */
function handle(method, rawUrl, headers, rawBody) {
  const url = new URL(rawUrl, 'http://localhost');

  if (url.pathname === '/consumer/oidc/github') {
    if (method !== 'POST') return { status: 405, body: {} };
    let body;
    try {
      body = JSON.parse(rawBody || '');
    } catch {
      return { status: 400, body: { title: 'Bad request' } };
    }
    const claims = jwtClaims(body?.token);
    const aud = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    if (!claims || !aud.includes(OIDC_AUDIENCE) || body.application !== OIDC_APPLICATION || headers['x-api-key']) {
      return { status: 401, body: { title: 'Unauthorized' } };
    }
    return {
      status: 200,
      body: {
        token: OIDC_ACCESS_TOKEN,
        expiresAt: OIDC_EXPIRES_AT,
        environments: ['production'],
        scopes: ['secrets:read', 'configurations:read'],
        policy: 'ci-main',
      },
    };
  }

  if (method !== 'GET') return { status: 405, body: {} };
  if (url.pathname === '/health') return { status: 200, body: { status: 'Healthy' } };

  const key = headers['x-api-key'] ?? headers['X-Api-Key'];
  if (key !== API_KEY && key !== OIDC_ACCESS_TOKEN) return { status: 401, body: { title: 'Unauthorized' } };
  if (key === OIDC_ACCESS_TOKEN && url.searchParams.get('environment') !== 'production') {
    return { status: 403, body: { title: 'Forbidden' } };
  }

  const environment = DATA[url.searchParams.get('environment')];
  if (!environment) return { status: 404, body: { title: 'Environment not found.' } };

  if (url.pathname === '/consumer/configurations') {
    return {
      status: 200,
      body: {
        items: Object.entries(environment.configurations).map(([k, entry]) => ({
          key: k,
          ...(typeof entry === 'string' ? { value: entry } : entry),
          label: url.searchParams.get('environment'),
        })),
      },
    };
  }

  const match = url.pathname.match(/^\/consumer\/secrets\/(.+)$/);
  if (match) {
    const name = decodeURIComponent(match[1]);
    if (!(name in environment.secrets)) return { status: 404, body: { title: 'Secret not found.' } };
    return {
      status: 200,
      body: {
        name,
        value: environment.secrets[name],
        properties: { enabled: true, version: 1, createdOn: '2026-01-01T00:00:00Z' },
      },
    };
  }

  return { status: 404, body: {} };
}

/**
 * A fetch-compatible function backed by `handle`, recording the requests. It also answers the runner's
 * ID token endpoint (ID_TOKEN_REQUEST_URL) with a JWT for the requested audience.
 */
function createFetch() {
  const calls = [];
  async function fetch(url, init = {}) {
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url, method: init.method ?? 'GET', headers, body: init.body });
    let result;
    if (url.startsWith(ID_TOKEN_REQUEST_URL.split('?')[0])) {
      result =
        headers.authorization === `bearer ${ID_TOKEN_REQUEST_TOKEN}`
          ? {
              status: 200,
              body: {
                value: fakeJwt({
                  aud: new URL(url).searchParams.get('audience'),
                  repository: 'guibranco/github-grimoire-action',
                  ref: 'refs/heads/main',
                }),
              },
            }
          : { status: 401, body: {} };
    } else {
      result = handle(init.method ?? 'GET', url, headers, init.body);
    }
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: { 'content-type': 'application/json' },
    });
  }
  fetch.calls = calls;
  return fetch;
}

module.exports = {
  API_KEY,
  DATA,
  ID_TOKEN_REQUEST_TOKEN,
  ID_TOKEN_REQUEST_URL,
  OIDC_ACCESS_TOKEN,
  OIDC_APPLICATION,
  OIDC_EXPIRES_AT,
  createFetch,
  fakeJwt,
  handle,
};

if (require.main === module) {
  const http = require('node:http');
  const port = Number(process.argv[2] || 8089);
  http
    .createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const lowerHeaders = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]));
        const { status, body } = handle(req.method, req.url, lowerHeaders, Buffer.concat(chunks).toString('utf8'));
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    })
    .listen(port, '127.0.0.1', () => console.log(`Mock Grimoire listening on http://127.0.0.1:${port}`));
}
