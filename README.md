# GitHub Grimoire Action

[![GitHub repo](https://img.shields.io/badge/GitHub-guibranco%2Fgithub--grimoire--action-purple.svg?style=plastic&logo=github)](https://github.com/guibranco/github-grimoire-action "shields.io")
[![GitHub last commit](https://img.shields.io/github/last-commit/guibranco/github-grimoire-action?color=purple&logo=github&style=plastic&label=Last%20commit)](https://github.com/guibranco/github-grimoire-action "shields.io")
[![GitHub license](https://img.shields.io/github/license/guibranco/github-grimoire-action?color=purple&logo=github&style=plastic&label=License)](https://github.com/guibranco/github-grimoire-action "shields.io")

![CI](https://github.com/guibranco/github-grimoire-action/actions/workflows/ci.yml/badge.svg)

🔮 :octocat: A GitHub Action that loads secrets and configuration from a self-hosted [Grimoire](https://github.com/guibranco/grimoire-api) vault into your workflow, as masked environment variables, step outputs or a dotenv file.

Keep one Grimoire API key in GitHub instead of copying every secret into every repository, or keep **none at all** with [GitHub OIDC](#github-oidc-no-stored-secret).

---

## Usage

```yml
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production   # GitHub environment: picks the secrets and variables below

    steps:
      - name: Load secrets from Grimoire
        uses: guibranco/github-grimoire-action@v1.0.0
        with:
          url: ${{ secrets.GRIMOIRE_URL }}
          api-key: ${{ secrets.GRIMOIRE_API_KEY }}
          environment: ${{ vars.GRIMOIRE_ENVIRONMENT }}
          secrets: |
            database-password
            smtp-password=MAIL_PASSWORD

      - name: Deploy
        run: ./deploy.sh   # DATABASE_PASSWORD, MAIL_PASSWORD and every configuration entry are in the environment
```

Set these in **Settings → Environments** for each GitHub environment (`staging`, `production`, …), so the same workflow reads the right Grimoire environment wherever it runs:

| Name | Kind | Example |
| --- | --- | --- |
| `GRIMOIRE_URL` | Secret | `https://api.grimoire.example.com` |
| `GRIMOIRE_API_KEY` | Secret | `grm_...` |
| `GRIMOIRE_ENVIRONMENT` | Variable | `production` |

The URL can also be a repository or organization secret when every environment uses the same Grimoire server.

Values are the **effective** ones for the application that owns the API key: its own value, or a global value when the application inherits globals.

Every secret value is masked in the logs (each line of a multi-line value). The API key is masked too.

### GitHub OIDC (no stored secret)

Instead of an API key, the action can exchange the OIDC token GitHub gives every job for a short-lived Grimoire access token. Give the Grimoire application slug in `application`, leave `api-key` out, and let the job request an OIDC token:

```yml
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    permissions:
      contents: read
      id-token: write   # lets the action request a GitHub OIDC token

    steps:
      - name: Load secrets from Grimoire
        uses: guibranco/github-grimoire-action@v1.1.0   # OIDC needs v1.1.0 or later
        with:
          url: ${{ vars.GRIMOIRE_URL }}
          application: my-app
          environment: ${{ vars.GRIMOIRE_ENVIRONMENT }}
          secrets: database-password
```

On the Grimoire side, add a [trust policy](https://github.com/guibranco/grimoire-api/blob/main/docs/api-reference/management-api.md#trust-policies-github-oidc) to the application: the repository allowed, optionally a ref pattern (`refs/heads/main`, `refs/tags/v*`) and a GitHub environment, plus which Grimoire environments and scopes the issued token gets and how long it lives. Nothing is stored in GitHub, so the URL can even be a plain variable.

- `oidc-audience` (default `grimoire`) must match the instance's `Oidc:GitHub:Audience`. Set the same unique value on both sides (the instance URL, say) so a token minted for one Grimoire can't be replayed against another.
- Any refusal (no matching policy, wrong audience, unknown application) is the same `401`; Grimoire's audit log records it as `access-token.oidc-exchange`.
- Fork and Dependabot pull requests get no OIDC token from GitHub; such runs fail with a message asking for `id-token: write`.
- The issued token is masked and expires on its own. Set `output-token: true` to also get it as the `access-token` output, for later steps that call Grimoire themselves.

---

## Inputs

| Input | Description | Required | Default |
| --- | --- | --- | --- |
| `url` | Grimoire API base URL | **Yes** | |
| `api-key` | Application API key. Store it as a GitHub secret. Either this or `application` | One of the two | |
| `application` | Application slug, to authenticate with [GitHub OIDC](#github-oidc-no-stored-secret) instead of an API key | One of the two | |
| `oidc-audience` | Audience of the GitHub OIDC token; must match `Oidc:GitHub:Audience` on the instance | No | `grimoire` |
| `output-token` | With OIDC, also set the `access-token` output (masked) | No | `false` |
| `environment` | Grimoire environment slug, e.g. `production` | **Yes** | |
| `secrets` | Secrets to load, newline or comma separated. `name` or `name=ENV_NAME` | No | `""` |
| `configurations` | `all`, `none`, or a list of keys. `Prefix:*` matches a section. `key=ENV_NAME` to rename | No | `all` |
| `prefix` | Prefix for every generated variable name (not for names given with `=ENV_NAME`) | No | `""` |
| `structured` | How `array` and `json` configuration values are exported: `raw`, `flatten` or `both`. See [Value types](#value-types) | No | `raw` |
| `export-env` | Export the values as environment variables for the next steps | No | `true` |
| `set-outputs` | Also set one step output per value, named like the variable | No | `true` |
| `env-file` | Write the values to this dotenv file (mode `600`). See [Dotenv file](#dotenv-file) | No | `""` |
| `mask-configurations` | Mask configuration values too (secrets are always masked) | No | `false` |
| `fail-on-missing` | Fail when a requested secret or configuration key has no value | No | `true` |
| `timeout` | Timeout of each request, in seconds | No | `30` |
| `retries` | Retries after a network error or a 5xx response | No | `2` |

## Outputs

| Output | Description |
| --- | --- |
| `loaded` | Number of values loaded |
| `variables` | JSON array of the variable names loaded (no values) |
| `missing` | JSON array of the requested names that had no value |
| `types` | JSON object of variable name → value type (`string`, `multiline`, `array`, `json`). Secrets and flattened values are `string` |
| `auth-method` | `api-key` or `oidc` |
| `token-expires-at` | With OIDC, when the issued access token expires (ISO 8601) |
| `access-token` | With OIDC and `output-token: true`, the issued access token |
| `<VARIABLE>` | One output per value when `set-outputs` is `true`, e.g. `steps.grimoire.outputs.DATABASE_PASSWORD` |

---

## Variable names

Unless you choose a name with `=ENV_NAME`, names are built like the [Pancake](https://github.com/guibranco/pancake) PHP client and .NET configuration do:

| Grimoire | Variable |
| --- | --- |
| secret `database-password` | `DATABASE_PASSWORD` |
| configuration `Feature:DarkMode` | `FEATURE__DARKMODE` |
| configuration `ConnectionStrings:Main` | `CONNECTIONSTRINGS__MAIN` |

`:` becomes `__`, so a .NET app run in the job reads them back as `Feature:DarkMode` from `IConfiguration`.

The action refuses names that would overwrite `PATH`, `HOME`, `CI`, `NODE_OPTIONS` or `GITHUB_*` / `RUNNER_*` / `ACTIONS_*` variables. When a secret and a configuration entry map to the same name, the secret wins (with a warning).

## Value types

Each Grimoire configuration entry has a value type: `string`, `multiline`, `array` (a JSON array of strings) or `json` (a JSON object or array). Servers older than value types send none, which the action reads as `string`.

`string` and `multiline` values are exported as they are; multi-line values work in the environment, the outputs and the dotenv file. For `array` and `json` values, the `structured` input (needs v1.2.0 or later) chooses the form. With `AllowedIps` = `["10.0.0.1","10.0.0.2"]` and `Smtp` = `{"Host":"mail.example","Port":587}`:

| `structured` | Variables |
| --- | --- |
| `raw` (default) | `ALLOWEDIPS=["10.0.0.1","10.0.0.2"]`, `SMTP={"Host":"mail.example","Port":587}` |
| `flatten` | `ALLOWEDIPS__0=10.0.0.1`, `ALLOWEDIPS__1=10.0.0.2`, `SMTP__HOST=mail.example`, `SMTP__PORT=587` |
| `both` | all of the above |

Flattened names are the ones .NET reads from environment variables (`AllowedIps:0`, `Smtp:Host`), built the same way as the `Grimoire.Consumer` client does:

- arrays are indexed from 0 and object members nest, each level joined with `__`;
- numbers and booleans keep their JSON text (`1.50` stays `1.50`), `null` becomes an empty value;
- an empty array or object gives no variable;
- `prefix` and `=ENV_NAME` apply to the flattened names too: `Network:AllowedIps=IPS` gives `IPS__0`, `IPS__1`.

The `configurations` selection works on Grimoire keys, before flattening: `Smtp:*` matches keys such as `Smtp:Legacy`, never the members inside the `Smtp` JSON value. With `mask-configurations: true`, both the raw JSON and every flattened value are masked.

A value that isn't valid JSON, or doesn't match its type (an object in an `array` entry), is exported as a plain string with a warning, and its type in the `types` output is `string`.

With `raw`, parse the value in later steps with `fromJSON`:

```yml
- id: grimoire
  uses: guibranco/github-grimoire-action@v1.2.0
  with:
    url: ${{ secrets.GRIMOIRE_URL }}
    api-key: ${{ secrets.GRIMOIRE_API_KEY }}
    environment: ${{ vars.GRIMOIRE_ENVIRONMENT }}
    configurations: Network:AllowedIps=ALLOWED_IPS

- name: Allow each IP
  run: |
    for ip in $(jq -r '.[]' <<< "$ALLOWED_IPS"); do
      ./allow.sh "$ip"
    done

- name: Use the first IP
  run: echo "Primary IP is ${{ fromJSON(steps.grimoire.outputs.ALLOWED_IPS)[0] }}"
```

The `types` output tells a later step which variables hold JSON: `fromJSON(steps.grimoire.outputs.types).ALLOWED_IPS` is `array`.

## Examples

### Only some configuration, with a prefix

```yml
- uses: guibranco/github-grimoire-action@v1.0.0
  with:
    url: ${{ secrets.GRIMOIRE_URL }}
    api-key: ${{ secrets.GRIMOIRE_API_KEY }}
    environment: ${{ vars.GRIMOIRE_ENVIRONMENT }}
    configurations: |
      Database:*
      Feature:NewDashboard=NEW_DASHBOARD
    prefix: APP_
```

### Use a value as an output

```yml
- id: grimoire
  uses: guibranco/github-grimoire-action@v1.0.0
  with:
    url: ${{ secrets.GRIMOIRE_URL }}
    api-key: ${{ secrets.GRIMOIRE_API_KEY }}
    environment: ${{ vars.GRIMOIRE_ENVIRONMENT }}
    secrets: ftp-password
    configurations: none
    export-env: false

- uses: SamKirkland/FTP-Deploy-Action@v4
  with:
    server: ftp.example.com
    username: deploy
    password: ${{ steps.grimoire.outputs.FTP_PASSWORD }}
```

### Dotenv file

For PHP apps and Docker images that read a `.env` file:

```yml
- uses: guibranco/github-grimoire-action@v1.0.0
  with:
    url: ${{ secrets.GRIMOIRE_URL }}
    api-key: ${{ secrets.GRIMOIRE_API_KEY }}
    environment: ${{ vars.GRIMOIRE_ENVIRONMENT }}
    secrets: database-password
    env-file: deploy/.env
    export-env: false
```

The file holds secret values in plain text (double-quoted, escaped). It is created with mode `600`. Ship it to the server and delete it, and **never upload it as an artifact**.

## Missing values

A secret that does not exist, or has no active version in the environment (disabled, expired, not yet valid), fails the step by default, before anything is exported. Set `fail-on-missing: false` to only warn; the names are listed in the `missing` output.

## Roadmap

- Load every secret without listing names, once Grimoire has a bulk export endpoint ([grimoire-api#74](https://github.com/guibranco/grimoire-api/issues/74)).

## Development

```bash
node --test tests/*.test.js               # unit tests, no dependencies
node tests/mock-grimoire.js 8089          # mock Grimoire API used by the CI workflow
```
