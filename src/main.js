'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  GrimoireClient,
  dotenvLine,
  flattenStructured,
  flattenedName,
  getGitHubOidcToken,
  heredoc,
  maskCommands,
  maskJsonCommands,
  parseMappings,
  parseStructuredMode,
  parseStructuredValue,
  selectConfigurations,
  variableName,
} = require('./lib');

/** Read an action input the way the runner passes it (INPUT_<NAME>, hyphens kept). */
function input(env, name, fallback = '') {
  const value = env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return value === undefined ? fallback : value.trim();
}

function bool(env, name, fallback) {
  const value = input(env, name, String(fallback)).toLowerCase();
  if (['true', 'yes', '1', 'on'].includes(value)) return true;
  if (['false', 'no', '0', 'off', ''].includes(value)) return value === '' ? fallback : false;
  throw new Error(`Input "${name}" must be true or false, got "${value}".`);
}

function positiveInt(env, name, fallback) {
  const raw = input(env, name, String(fallback));
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Input "${name}" must be a whole number, got "${raw}".`);
  }
  return value;
}

/** Run a function over items with at most `limit` in flight, preserving order. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Run the action.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ write: (text: string) => void }} out where workflow commands and logs go
 * @param {{ fetch?: typeof fetch, sleep?: (ms: number) => Promise<void> }} [deps]
 * @returns {Promise<number>} exit code
 */
async function run(env, out, deps = {}) {
  const log = (text) => out.write(`${text}\n`);
  const error = (text) => out.write(`::error::${text.replace(/\r?\n/g, '%0A')}\n`);
  const warning = (text) => out.write(`::warning::${text.replace(/\r?\n/g, '%0A')}\n`);

  try {
    const url = input(env, 'url');
    const apiKey = input(env, 'api-key');
    const application = input(env, 'application');
    const audience = input(env, 'oidc-audience', 'grimoire');
    const environment = input(env, 'environment');
    if (!url) throw new Error('Input "url" is required.');
    if (!environment) throw new Error('Input "environment" is required.');
    if (apiKey && application) {
      throw new Error('Give either "api-key" or "application" (GitHub OIDC), not both.');
    }
    if (!apiKey && !application) {
      throw new Error('Input "api-key" is required, or "application" to authenticate with GitHub OIDC instead.');
    }
    if (!/^https?:\/\//i.test(url)) throw new Error(`Input "url" must start with http:// or https://, got "${url}".`);
    if (/^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url)) {
      warning('The Grimoire URL uses plain HTTP: the credentials and secrets travel unencrypted.');
    }

    // Never let the key show up in logs, even if a later error echoes a URL or header.
    if (apiKey) out.write(maskCommands(apiKey));

    const secretMappings = parseMappings(input(env, 'secrets'));
    const configurationSelection = input(env, 'configurations', 'all');
    const prefix = input(env, 'prefix');
    const structured = parseStructuredMode(input(env, 'structured', 'raw'));
    const exportEnv = bool(env, 'export-env', true);
    const setOutputs = bool(env, 'set-outputs', true);
    const maskConfigurations = bool(env, 'mask-configurations', false);
    const failOnMissing = bool(env, 'fail-on-missing', true);
    const envFile = input(env, 'env-file');
    const timeoutMs = positiveInt(env, 'timeout', 30) * 1000;
    const retries = positiveInt(env, 'retries', 2);
    const outputToken = bool(env, 'output-token', false);
    if (outputToken && apiKey) warning('output-token only applies to GitHub OIDC; ignoring it.');

    const client = new GrimoireClient({
      url,
      apiKey,
      environment,
      timeoutMs,
      retries,
      fetch: deps.fetch,
      sleep: deps.sleep,
    });

    const authOutputs = [];
    if (!apiKey) {
      const oidcToken = await getGitHubOidcToken({
        requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
        requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
        audience,
        fetch: deps.fetch,
        timeoutMs,
      });
      out.write(maskCommands(oidcToken));
      const issued = await client.exchangeGitHubOidc(application, oidcToken);
      out.write(maskCommands(issued.token));
      log(
        `Authenticated to Grimoire application "${application}" with GitHub OIDC ` +
          `(trust policy "${issued.policy ?? '?'}", token valid until ${issued.expiresAt ?? 'unknown'}).`,
      );
      if (issued.environments && !issued.environments.some((e) => e.toLowerCase() === environment.toLowerCase())) {
        warning(
          `Trust policy "${issued.policy}" only grants environments ${issued.environments.join(', ')}, not "${environment}".`,
        );
      }
      authOutputs.push(heredoc('auth-method', 'oidc'));
      authOutputs.push(heredoc('token-expires-at', issued.expiresAt ?? ''));
      if (outputToken) authOutputs.push(heredoc('access-token', issued.token));
    } else {
      authOutputs.push(heredoc('auth-method', 'api-key'));
    }

    const loadConfigurations = !['none', 'false'].includes(configurationSelection.toLowerCase());
    const configurationItems = loadConfigurations ? await client.getConfigurationItems() : {};
    const allConfigurations = Object.fromEntries(Object.entries(configurationItems).map(([k, item]) => [k, item.value]));
    // Selection works on Grimoire keys; array and JSON values are flattened only afterwards.
    const { entries: configEntries, missing } = selectConfigurations(allConfigurations, configurationSelection);

    const secretValues = await mapLimit(secretMappings, 5, (mapping) => client.getSecret(mapping.name));

    /** @type {Map<string, {source: string, name: string, value: string, type: string, secret: boolean}>} */
    const variables = new Map();
    /** Mask commands for configuration values, used when mask-configurations is true. */
    const configurationMasks = [];

    const addConfiguration = (name, variable) => {
      if (variables.has(name)) {
        warning(`Configuration keys "${variables.get(name).name}" and "${variable.name}" both map to ${name}; using "${variable.name}".`);
      }
      variables.set(name, variable);
    };

    for (const entry of configEntries) {
      const name = variableName(entry.key, entry.envName, prefix);
      const valueType = configurationItems[entry.key]?.valueType ?? 'string';
      const base = { source: 'configuration', name: entry.key, secret: false };

      if (valueType !== 'array' && valueType !== 'json') {
        addConfiguration(name, { ...base, value: entry.value, type: valueType });
        configurationMasks.push(maskCommands(entry.value));
        continue;
      }

      const parsed = parseStructuredValue(entry.value, valueType);
      if (!parsed.ok) {
        warning(`Configuration key "${entry.key}" has type ${valueType} but its value ${parsed.reason}; exporting it as a plain string.`);
        addConfiguration(name, { ...base, value: entry.value, type: 'string' });
        configurationMasks.push(maskCommands(entry.value));
        continue;
      }

      // The raw JSON is masked even when only the flattened values are exported.
      configurationMasks.push(maskJsonCommands(entry.value));
      if (structured !== 'flatten') {
        addConfiguration(name, { ...base, value: entry.value, type: valueType });
      }
      for (const leaf of flattenStructured(parsed.value)) {
        configurationMasks.push(maskCommands(leaf.value));
        if (structured !== 'raw') {
          addConfiguration(flattenedName(name, leaf.path), {
            ...base,
            name: [entry.key, ...leaf.path].join(':'),
            value: leaf.value,
            type: 'string',
          });
        }
      }
    }

    secretMappings.forEach((mapping, index) => {
      const value = secretValues[index];
      if (value === null) {
        missing.push(mapping.name);
        return;
      }
      const name = variableName(mapping.name, mapping.envName, prefix);
      const existing = variables.get(name);
      if (existing?.source === 'secret') {
        throw new Error(`Secrets "${existing.name}" and "${mapping.name}" both map to ${name}. Rename one with =ENV_NAME.`);
      }
      if (existing) {
        warning(`Secret "${mapping.name}" and configuration key "${existing.name}" both map to ${name}; the secret wins.`);
      }
      variables.set(name, { source: 'secret', name: mapping.name, value, type: 'string', secret: true });
    });

    // Mask before anything else can print a value.
    for (const variable of variables.values()) {
      if (variable.secret) {
        out.write(maskCommands(variable.value));
      }
    }
    if (maskConfigurations) {
      out.write(configurationMasks.join(''));
    }

    if (missing.length > 0) {
      const message = `No value in Grimoire environment "${environment}" for: ${missing.join(', ')}`;
      if (failOnMissing) {
        throw new Error(message);
      }
      warning(message);
    }

    if (exportEnv) {
      if (!env.GITHUB_ENV) throw new Error('GITHUB_ENV is not set: export-env only works inside GitHub Actions.');
      fs.appendFileSync(env.GITHUB_ENV, [...variables].map(([name, v]) => heredoc(name, v.value)).join(''));
    }

    const outputs = [...authOutputs];
    if (setOutputs) {
      for (const [name, v] of variables) outputs.push(heredoc(name, v.value));
    }
    outputs.push(heredoc('loaded', String(variables.size)));
    outputs.push(heredoc('variables', JSON.stringify([...variables.keys()])));
    outputs.push(heredoc('missing', JSON.stringify(missing)));
    outputs.push(heredoc('types', JSON.stringify(Object.fromEntries([...variables].map(([name, v]) => [name, v.type])))));
    if (env.GITHUB_OUTPUT) {
      fs.appendFileSync(env.GITHUB_OUTPUT, outputs.join(''));
    }

    if (envFile) {
      const target = path.resolve(env.GITHUB_WORKSPACE || process.cwd(), envFile);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, [...variables].map(([name, v]) => dotenvLine(name, v.value)).join(''), { mode: 0o600 });
      fs.chmodSync(target, 0o600);
      warning(`Wrote ${variables.size} values, including secrets, to ${envFile}. Don't upload it as an artifact.`);
    }

    const secrets = [...variables.values()].filter((v) => v.secret).length;
    log(`Loaded ${secrets} secret(s) and ${variables.size - secrets} configuration value(s) from Grimoire (${environment}).`);
    for (const [name, v] of variables) {
      log(`  ${name} ← ${v.source} "${v.name}"`);
    }

    if (env.GITHUB_STEP_SUMMARY) {
      const rows = [...variables].map(
        ([name, v]) => `| \`${name}\` | ${v.source} | \`${v.name.replace(/\|/g, '\\|')}\` | ${v.type} |`,
      );
      const summary = [
        `### 🔮 Grimoire: ${variables.size} value(s) loaded from \`${environment}\``,
        '',
        '| Variable | Source | Grimoire name | Type |',
        '| --- | --- | --- | --- |',
        ...rows,
        '',
        missing.length > 0 ? `⚠️ Missing: ${missing.map((m) => `\`${m}\``).join(', ')}\n` : '',
      ].join('\n');
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    }

    return 0;
  } catch (e) {
    error(e.message);
    return 1;
  }
}

module.exports = { run, input, bool };

if (require.main === module) {
  run(process.env, process.stdout).then((code) => {
    process.exitCode = code;
  });
}
