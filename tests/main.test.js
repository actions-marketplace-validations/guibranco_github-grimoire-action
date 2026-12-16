'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('../src/main');
const {
  API_KEY,
  ID_TOKEN_REQUEST_TOKEN,
  ID_TOKEN_REQUEST_URL,
  OIDC_ACCESS_TOKEN,
  OIDC_EXPIRES_AT,
  createFetch,
} = require('./mock-grimoire');

function setup(inputs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grimoire-action-'));
  const files = {
    GITHUB_ENV: path.join(dir, 'env'),
    GITHUB_OUTPUT: path.join(dir, 'output'),
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
  };
  for (const file of Object.values(files)) fs.writeFileSync(file, '');

  const env = { ...files, GITHUB_WORKSPACE: dir };
  const defaults = { url: 'https://grimoire.example', 'api-key': API_KEY, environment: 'production' };
  for (const [name, value] of Object.entries({ ...defaults, ...inputs })) {
    if (value !== undefined) env[`INPUT_${name.toUpperCase()}`] = value;
  }

  let log = '';
  const out = { write: (text) => { log += text; } };
  const read = (name) => fs.readFileSync(files[name], 'utf8');

  /** Parse NAME<<DELIM ... DELIM blocks into an object. */
  const parse = (name) => {
    const result = {};
    const regex = /^(.+?)<<(ghadelimiter_[^\n]+)\n([\s\S]*?)\n\2\n/gm;
    for (const m of read(name).matchAll(regex)) result[m[1]] = m[3];
    return result;
  };

  return { env, out, dir, read, parse, log: () => log };
}

test('loads secrets and all configuration into env and outputs', async () => {
  const ctx = setup({ secrets: 'database-password\nsmtp-password=MAIL_PASS\nmulti-line' });

  const code = await run(ctx.env, ctx.out, { fetch: createFetch() });

  assert.equal(code, 0, ctx.log());
  const exported = ctx.parse('GITHUB_ENV');
  assert.deepEqual(exported, {
    DATABASE__HOST: 'osasco',
    DATABASE__PORT: '3306',
    FEATURE__DARKMODE: 'true',
    DATABASE_PASSWORD: 'pa$$w0rd"with\\specials',
    MAIL_PASS: 'smtp-secret',
    MULTI_LINE: 'line one\nline two',
  });

  const outputs = ctx.parse('GITHUB_OUTPUT');
  assert.equal(outputs.MAIL_PASS, 'smtp-secret');
  assert.equal(outputs.loaded, '6');
  assert.deepEqual(JSON.parse(outputs.missing), []);
  assert.ok(JSON.parse(outputs.variables).includes('DATABASE_PASSWORD'));
  assert.equal(JSON.parse(outputs.types).DATABASE_PASSWORD, 'string');
  assert.equal(JSON.parse(outputs.types).DATABASE__HOST, 'string');

  // Secrets (each line) and the API key are masked; configuration is not by default.
  assert.match(ctx.log(), /::add-mask::grm_test_key/);
  assert.match(ctx.log(), /::add-mask::smtp-secret/);
  assert.match(ctx.log(), /::add-mask::line one\n::add-mask::line two/);
  assert.doesNotMatch(ctx.log(), /::add-mask::osasco/);
  // Values never appear in the log outside the mask commands.
  assert.doesNotMatch(ctx.log().replace(/::add-mask::.*\n/g, ''), /smtp-secret|pa\$\$w0rd/);

  assert.match(ctx.read('GITHUB_STEP_SUMMARY'), /6 value\(s\) loaded from `production`/);
  assert.doesNotMatch(ctx.read('GITHUB_STEP_SUMMARY'), /smtp-secret/);
});

test('selected configuration, prefix, masked configuration and no outputs', async () => {
  const ctx = setup({
    configurations: 'Database:*',
    prefix: 'APP_',
    'mask-configurations': 'true',
    'set-outputs': 'false',
  });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  assert.deepEqual(Object.keys(ctx.parse('GITHUB_ENV')), ['APP_DATABASE__HOST', 'APP_DATABASE__PORT']);
  assert.deepEqual(Object.keys(ctx.parse('GITHUB_OUTPUT')), ['auth-method', 'loaded', 'variables', 'missing', 'types']);
  assert.match(ctx.log(), /::add-mask::osasco/);
});

test('fails on a missing secret by default, without exporting anything', async () => {
  const ctx = setup({ secrets: 'smtp-password\nnot-there', configurations: 'none' });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 1);
  assert.match(ctx.log(), /::error::No value in Grimoire environment "production" for: not-there/);
  assert.equal(ctx.read('GITHUB_ENV'), '');
});

test('fail-on-missing false only warns', async () => {
  const ctx = setup({ secrets: 'not-there', configurations: 'Nope:Key', 'fail-on-missing': 'false' });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  assert.match(ctx.log(), /::warning::No value .* for: Nope:Key, not-there/);
  assert.deepEqual(JSON.parse(ctx.parse('GITHUB_OUTPUT').missing), ['Nope:Key', 'not-there']);
});

test('writes a dotenv file with restricted permissions', async () => {
  const ctx = setup({ secrets: 'database-password', configurations: 'none', 'env-file': 'deploy/.env', 'export-env': 'false' });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  const file = path.join(ctx.dir, 'deploy/.env');
  assert.equal(fs.readFileSync(file, 'utf8'), 'DATABASE_PASSWORD="pa\\$\\$w0rd\\"with\\\\specials"\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(ctx.read('GITHUB_ENV'), '');
});

test('a secret overrides a configuration entry with the same variable name', async () => {
  const ctx = setup({ secrets: 'smtp-password=FEATURE__DARKMODE' });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  assert.equal(ctx.parse('GITHUB_ENV').FEATURE__DARKMODE, 'smtp-secret');
  assert.match(ctx.log(), /::warning::Secret "smtp-password" and configuration key "Feature:DarkMode"/);
});

test('two secrets mapping to the same name fail', async () => {
  const ctx = setup({ secrets: 'smtp-password=X\ndatabase-password=X', configurations: 'none' });
  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 1);
  assert.match(ctx.log(), /both map to X/);
});

test('validates required inputs and reports a bad API key', async () => {
  const missing = setup({ url: '' });
  assert.equal(await run(missing.env, missing.out, { fetch: createFetch() }), 1);
  assert.match(missing.log(), /Input "url" is required/);

  const badKey = setup({ 'api-key': 'nope', secrets: 'x' });
  assert.equal(await run(badKey.env, badKey.out, { fetch: createFetch() }), 1);
  assert.match(badKey.log(), /rejected the API key .*HTTP 401/);

  const badBool = setup({ 'export-env': 'maybe' });
  assert.equal(await run(badBool.env, badBool.out, { fetch: createFetch() }), 1);
  assert.match(badBool.log(), /must be true or false/);
});

test('warns about plain HTTP except for localhost', async () => {
  const remote = setup({ url: 'http://grimoire.example', configurations: 'none' });
  await run(remote.env, remote.out, { fetch: createFetch() });
  assert.match(remote.log(), /::warning::The Grimoire URL uses plain HTTP/);

  const local = setup({ url: 'http://127.0.0.1:8089', configurations: 'none' });
  await run(local.env, local.out, { fetch: createFetch() });
  assert.doesNotMatch(local.log(), /plain HTTP/);
});

/** Inputs and runner variables for a job with "permissions: id-token: write". */
function oidcSetup(inputs = {}) {
  const ctx = setup({ 'api-key': undefined, application: 'my-app', ...inputs });
  ctx.env.ACTIONS_ID_TOKEN_REQUEST_URL = ID_TOKEN_REQUEST_URL;
  ctx.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = ID_TOKEN_REQUEST_TOKEN;
  return ctx;
}

test('authenticates with GitHub OIDC when application is given instead of api-key', async () => {
  const ctx = oidcSetup({ secrets: 'smtp-password' });
  const fetch = createFetch();

  assert.equal(await run(ctx.env, ctx.out, { fetch }), 0, ctx.log());
  assert.equal(ctx.parse('GITHUB_ENV').SMTP_PASSWORD, 'smtp-secret');

  const outputs = ctx.parse('GITHUB_OUTPUT');
  assert.equal(outputs['auth-method'], 'oidc');
  assert.equal(outputs['token-expires-at'], OIDC_EXPIRES_AT);
  assert.equal(outputs['access-token'], undefined);

  // Both the GitHub JWT and the issued Grimoire token are masked before use.
  const jwt = JSON.parse(await (await createFetch()(`${ID_TOKEN_REQUEST_URL}&audience=grimoire`, {
    headers: { Authorization: `bearer ${ID_TOKEN_REQUEST_TOKEN}` },
  })).text()).value;
  assert.ok(ctx.log().includes(`::add-mask::${jwt}`));
  assert.match(ctx.log(), new RegExp(`::add-mask::${OIDC_ACCESS_TOKEN}`));
  assert.match(ctx.log(), /trust policy "ci-main"/);
  assert.ok(fetch.calls.slice(2).every((call) => call.headers['x-api-key'] === OIDC_ACCESS_TOKEN));
});

test('OIDC: output-token, custom audience and environment outside the policy', async () => {
  const withToken = oidcSetup({ 'output-token': 'true', configurations: 'none' });
  assert.equal(await run(withToken.env, withToken.out, { fetch: createFetch() }), 0, withToken.log());
  assert.equal(withToken.parse('GITHUB_OUTPUT')['access-token'], OIDC_ACCESS_TOKEN);

  const wrongAudience = oidcSetup({ 'oidc-audience': 'https://other.example' });
  assert.equal(await run(wrongAudience.env, wrongAudience.out, { fetch: createFetch() }), 1);
  assert.match(wrongAudience.log(), /refused the GitHub OIDC token for application "my-app"/);

  const staging = oidcSetup({ environment: 'staging' });
  assert.equal(await run(staging.env, staging.out, { fetch: createFetch() }), 1);
  assert.match(staging.log(), /::warning::Trust policy "ci-main" only grants environments production, not "staging"/);
  assert.match(staging.log(), /rejected the OIDC-issued access token/);
});

test('OIDC: input validation and missing id-token permission', async () => {
  const neither = setup({ 'api-key': '' });
  assert.equal(await run(neither.env, neither.out, { fetch: createFetch() }), 1);
  assert.match(neither.log(), /"api-key" is required, or "application"/);

  const both = setup({ application: 'my-app' });
  assert.equal(await run(both.env, both.out, { fetch: createFetch() }), 1);
  assert.match(both.log(), /either "api-key" or "application"/);

  const noPermission = setup({ 'api-key': undefined, application: 'my-app' });
  assert.equal(await run(noPermission.env, noPermission.out, { fetch: createFetch() }), 1);
  assert.match(noPermission.log(), /id-token: write/);

  const apiKey = setup({ configurations: 'none' });
  assert.equal(await run(apiKey.env, apiKey.out, { fetch: createFetch() }), 0);
  assert.equal(apiKey.parse('GITHUB_OUTPUT')['auth-method'], 'api-key');
});

test('structured raw (default): array and JSON values are exported as JSON text', async () => {
  const ctx = setup({ environment: 'structured' });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  const exported = ctx.parse('GITHUB_ENV');
  assert.deepEqual(JSON.parse(exported.ALLOWEDIPS), ['10.0.0.1', '10.0.0.2']);
  assert.deepEqual(JSON.parse(exported.NETWORK__ALLOWEDIPS), ['192.168.0.1']);
  assert.equal(JSON.parse(exported.SMTP).Host, 'mail.example');
  assert.equal(exported.SMTP__LEGACY, 'plain');
  assert.equal(exported.BANNER, 'line one\nline two');
  assert.equal(exported.EMPTYLIST, '[]');
  assert.equal(exported.ALLOWEDIPS__0, undefined);

  // Invalid values fall back to the raw string, with a warning.
  assert.equal(exported.BROKEN, '[not json');
  assert.match(ctx.log(), /::warning::Configuration key "Broken" has type array but its value is not valid JSON/);
  assert.equal(exported.NOTANARRAY, '{"a":1}');
  assert.match(ctx.log(), /::warning::Configuration key "NotAnArray" has type array but its value is not a JSON array/);

  const outputs = ctx.parse('GITHUB_OUTPUT');
  assert.deepEqual(JSON.parse(outputs.ALLOWEDIPS), ['10.0.0.1', '10.0.0.2']);
  assert.deepEqual(JSON.parse(outputs.types), {
    ALLOWEDIPS: 'array',
    NETWORK__ALLOWEDIPS: 'array',
    SMTP: 'json',
    SMTP__LEGACY: 'string',
    BANNER: 'multiline',
    EMPTYLIST: 'array',
    BROKEN: 'string',
    NOTANARRAY: 'string',
    TITLE: 'string',
    FUTURE: 'string',
  });
  assert.match(ctx.read('GITHUB_STEP_SUMMARY'), /\| `ALLOWEDIPS` \| configuration \| `AllowedIps` \| array \|/);
});

test('structured flatten: .NET names, with prefix and =ENV_NAME renames', async () => {
  const ctx = setup({
    environment: 'structured',
    structured: 'flatten',
    prefix: 'APP_',
    configurations: 'AllowedIps\nNetwork:AllowedIps=IPS\nSmtp\nEmptyList\nBroken',
    'env-file': 'app.env',
  });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  assert.deepEqual(ctx.parse('GITHUB_ENV'), {
    APP_ALLOWEDIPS__0: '10.0.0.1',
    APP_ALLOWEDIPS__1: '10.0.0.2',
    IPS__0: '192.168.0.1',
    APP_SMTP__HOST: 'mail.example',
    APP_SMTP__PORT: '587',
    APP_SMTP__TLS: 'true',
    APP_SMTP__RATIO: '1.50',
    APP_SMTP__BACKUP: '',
    APP_SMTP__TAGS__0: 'a',
    APP_SMTP__TAGS__1: 'b',
    APP_BROKEN: '[not json',
  });

  const outputs = ctx.parse('GITHUB_OUTPUT');
  assert.equal(outputs.IPS__0, '192.168.0.1');
  assert.equal(outputs.loaded, '11');
  assert.equal(JSON.parse(outputs.types).APP_SMTP__PORT, 'string');
  assert.deepEqual(JSON.parse(outputs.missing), []);
  assert.match(fs.readFileSync(path.join(ctx.dir, 'app.env'), 'utf8'), /^APP_SMTP__HOST="mail.example"$/m);
  assert.match(ctx.log(), /APP_SMTP__TAGS__1 ← configuration "Smtp:Tags:1"/);
});

test('structured both: raw JSON and flattened values', async () => {
  const ctx = setup({ environment: 'structured', structured: 'both', configurations: 'AllowedIps' });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  assert.deepEqual(ctx.parse('GITHUB_ENV'), {
    ALLOWEDIPS: '["10.0.0.1","10.0.0.2"]',
    ALLOWEDIPS__0: '10.0.0.1',
    ALLOWEDIPS__1: '10.0.0.2',
  });
  assert.deepEqual(JSON.parse(ctx.parse('GITHUB_OUTPUT').types), {
    ALLOWEDIPS: 'array',
    ALLOWEDIPS__0: 'string',
    ALLOWEDIPS__1: 'string',
  });
});

test('structured: selection works on Grimoire keys, not on keys inside a JSON value', async () => {
  const ctx = setup({ environment: 'structured', structured: 'flatten', configurations: 'Smtp:*' });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  // Only the Grimoire key Smtp:Legacy matches; the members of the Smtp JSON value don't.
  assert.deepEqual(ctx.parse('GITHUB_ENV'), { SMTP__LEGACY: 'plain' });
});

test('structured: mask-configurations masks the raw JSON and each flattened value', async () => {
  const ctx = setup({
    environment: 'structured',
    structured: 'flatten',
    configurations: 'AllowedIps\nSmtp',
    'mask-configurations': 'true',
  });

  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 0, ctx.log());
  const log = ctx.log();
  assert.ok(log.includes('::add-mask::["10.0.0.1","10.0.0.2"]\n'));
  assert.ok(log.includes('::add-mask::10.0.0.1\n'));
  assert.ok(log.includes('::add-mask::10.0.0.2\n'));
  assert.ok(log.includes('::add-mask::  "Host": "mail.example",\n'));
  assert.ok(log.includes('::add-mask::mail.example\n'));
  assert.ok(log.includes('::add-mask::587\n'));
  assert.doesNotMatch(log, /::add-mask::[{}[\]]\n/);

  const unmasked = setup({ environment: 'structured', structured: 'flatten', configurations: 'AllowedIps' });
  await run(unmasked.env, unmasked.out, { fetch: createFetch() });
  assert.doesNotMatch(unmasked.log(), /::add-mask::10\.0\.0\.1/);
});

test('structured: rejects an unknown mode', async () => {
  const ctx = setup({ environment: 'structured', structured: 'yes' });
  assert.equal(await run(ctx.env, ctx.out, { fetch: createFetch() }), 1);
  assert.match(ctx.log(), /Input "structured" must be raw, flatten or both, got "yes"/);
});
