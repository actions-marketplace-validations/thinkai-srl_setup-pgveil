# `thinkai-srl/setup-pgveil`

Official zero-dependency GitHub Action for installing the static **pgveil CLI** (`v1.8.0` default) on Linux, Windows, and macOS runners (`x64` / `arm64`), verifying `SHA256SUMS` (and optional OpenPGP `SHA256SUMS.asc`), and optionally enforcing fail-closed **StrictPIIGuard** Pull Request schema drift gates (**Exit Code 10**) with **SARIF 2.1.0** output.

## Security & Supply-Chain Design

- **Zero npm dependencies (`0` packages in `node_modules`)**: runs a single pure Node 20 script (`src/setup.mjs`) using only Node.js built-in modules (`node:crypto`, `node:fs`, `node:child_process`, `fetch`).
- **Anti-command-injection**: all workflow inputs are read from `INPUT_*` environment variables and passed directly to `execFileSync`/`spawnSync` argument arrays — zero shell interpolation.
- **Constant-time cryptographic verification**: downloads `SHA256SUMS` (and optionally verifies `SHA256SUMS.asc` against `https://pgveil.com/.well-known/pgp-key.txt` + optional fingerprint pin), computes SHA-256 before extraction using `crypto.timingSafeEqual`, and deletes the archive immediately on mismatch.
- **Runner tool cache**: caches verified binaries in `RUNNER_TOOL_CACHE` for fast self-hosted VPC runners.
- **Automatic log masking**: automatically issues `::add-mask::` for `PGVEIL_API_KEY` and `PGVEIL_HMAC_SECRET` if present in the job environment.

---

## Usage Examples

### 1. Offline Pull Request PII Schema Drift Gate (Zero DB Credentials + GitHub Security SARIF)

Runs on standard `ubuntu-latest` cloud runners with **zero production DB access** and **zero secrets**. Fails the Pull Request with **Exit Code 10** whenever a SQL migration (`CREATE TABLE` or `ALTER TABLE ADD COLUMN`) introduces an unmapped PII column without an explicit rule in `masking.yaml`.

```yaml
# .github/workflows/pgveil-pr-schema-gate.yml
name: PII Schema Drift Gate (pgveil)

on:
  pull_request:
    paths:
      - "migrations/**"
      - "prisma/**"
      - "masking.yaml"

permissions:
  contents: read
  security-events: write # Optional: only if uploading SARIF to GitHub Code Scanning

jobs:
  pii-drift-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Install pgveil & enforce StrictPIIGuard (Exit Code 10)
        id: pgveil_gate
        uses: thinkai-srl/setup-pgveil@v1
        with:
          version: "v1.8.0"
          run-diff-schema: "true"
          ddl-path: "./migrations/schema.sql"
          policy-path: "./masking.yaml"
          sarif-out: "./pgveil-drift.sarif"

      - name: Upload PII drift findings to GitHub Security tab
        if: always() && steps.pgveil_gate.outputs.sarif-path != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: ./pgveil-drift.sarif
```

> Tip: `ddl-path` accepts either a single `.sql` file (`./migrations/schema.sql`) or a directory of incremental SQL migration files (`./migrations/`).

---

### 2. Nightly Attested Staging Refresh on Self-Hosted VPC Runner (Linux or Windows)

Executes entirely inside your private VPC so zero raw customer rows ever leave your network, verifies OpenPGP signatures on `SHA256SUMS.asc`, and validates the Ed25519 DORA / SOC 2 audit receipt offline with `pgveil verify-audit`.

```yaml
# .github/workflows/nightly-staging-sync.yml
name: Nightly Attested Staging Refresh

on:
  schedule:
    - cron: "15 2 * * *"
  workflow_dispatch:

permissions:
  contents: read

jobs:
  refresh-staging:
    runs-on: [self-hosted, vpc-private]
    steps:
      - uses: actions/checkout@v4

      - name: Setup verified pgveil v1.8.0
        uses: thinkai-srl/setup-pgveil@v1
        with:
          version: "v1.8.0"
          verify-pgp: "true"

      - name: Sync & mask subset in-VPC + verify Ed25519 receipt offline
        env:
          PGVEIL_API_KEY: ${{ secrets.PGVEIL_API_KEY }}
          PGVEIL_HMAC_SECRET: ${{ secrets.PGVEIL_HMAC_SECRET }}
          PROD_RO_DSN: ${{ secrets.PROD_RO_DSN }}
          STAGING_DSN: ${{ secrets.STAGING_DSN }}
        run: |
          pgveil sync \
            --source "$PROD_RO_DSN" \
            --target "$STAGING_DSN" \
            --policy ./masking.yaml \
            --receipt-out ./pgveil-receipt.json
          pgveil verify-audit --receipt ./pgveil-receipt.json --policy ./masking.yaml

      - name: Archive signed DORA / SOC 2 audit receipt
        uses: actions/upload-artifact@v4
        with:
          name: pgveil-ed25519-receipt-${{ github.run_id }}
          path: ./pgveil-receipt.json
          retention-days: 90
```

---

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `version` | `v1.8.0` | pgveil CLI release tag (`v1.8.0`, `1.8.0`, or `latest`). Pin an exact tag for reproducible CI builds. |
| `releases-repo` | `thinkai-srl/pgveil-releases` | GitHub `owner/repo` hosting signed release archives and `SHA256SUMS`. |
| `github-token` | `""` | Optional token used only when resolving `latest` via GitHub API. |
| `verify-pgp` | `"false"` | Set `"true"` to verify `SHA256SUMS.asc` via `gpg`. |
| `pgp-public-key-url` | `https://pgveil.com/.well-known/pgp-key.txt` | Official THINK AI S.R.L. OpenPGP public signing key URL. |
| `pgp-expected-fingerprint` | `""` | Optional expected 40-char hex OpenPGP fingerprint enforced when `verify-pgp: "true"`. |
| `run-diff-schema` | `"false"` | Set `"true"` to execute `pgveil diff-schema` immediately after installation. |
| `policy-path` | `./masking.yaml` | Path to declarative `masking.yaml` policy file. |
| `ddl-path` | `""` | Path to SQL DDL file or migration directory (required when `run-diff-schema: "true"`). |
| `sarif-out` | `""` | Optional output path for SARIF 2.1.0 report (`./pgveil-drift.sarif`). |
| `working-directory` | `"."` | Working directory for `pgveil diff-schema`. |

## Outputs

| Output | Description |
| --- | --- |
| `version` | Resolved pgveil CLI tag installed (e.g. `v1.8.0`). |
| `binary-path` | Absolute path to the verified `pgveil` / `pgveil.exe` executable. |
| `sha256` | Verified SHA-256 digest of the downloaded release archive. |
| `diff-exit-code` | Exit code from `pgveil diff-schema` (`0` = clean, `10` = StrictPIIGuard unmapped PII drift; empty if skipped). |
| `sarif-path` | Resolved path to the generated SARIF 2.1.0 report when `sarif-out` is set. |

## Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success (all PII columns covered by `masking.yaml`, or sync + audit verified) |
| `1` | Runtime / connectivity / KMS error |
| `2` | CLI flag, policy syntax, or Same-DSN Guard configuration error |
| `10` | **StrictPIIGuard fail-closed halt** (unmapped PII column or sensitivity drift) |
| `11` | Control Plane quota / DB slot limit or attestation error |
| `12` | Offline Ed25519 audit receipt / DORA bundle verification failure |

## Publishing to GitHub Marketplace

This repository contains zero npm dependencies (`action.yml`, `src/setup.mjs`, `README.md`, `LICENSE`) and requires no `ncc` bundle or committed `node_modules`.

```bash
git tag -a v1.0.0 -m "Release setup-pgveil v1.0.0 (pgveil CLI v1.8.0 default)"
git tag -fa v1 -m "Update v1 major tag to v1.0.0"
git push origin v1.0.0
git push --force-with-lease origin v1
```

Then create a GitHub Release on `v1.0.0` and check **"Publish this Action to the GitHub Marketplace"** under **Security** + **Code Quality**.

## License

This GitHub Action wrapper (`thinkai-srl/setup-pgveil`) is licensed under the **MIT License** — © 2026 THINK AI S.R.L. ([pgveil.com](https://pgveil.com)). Installed `pgveil` CLI binaries are governed by the [pgveil Commercial & Free Evaluation License](https://pgveil.com/en/terms).
