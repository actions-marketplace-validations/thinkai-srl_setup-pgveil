// src/setup.mjs
// Zero-dependency Node 20 GitHub Action for pgveil CLI setup & offline PR StrictPIIGuard gate.
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// ---------------------------------------------------------------------------
// GitHub Actions Workflow Command Helpers (Zero npm dependencies)
// ---------------------------------------------------------------------------
function getInput(name, fallback = "") {
  const exactKey = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const underscoreKey = exactKey.replace(/-/g, "_");
  const val = process.env[exactKey] ?? process.env[underscoreKey];
  return typeof val === "string" && val.trim() !== "" ? val.trim() : fallback;
}

function logInfo(msg) {
  process.stdout.write(`${msg}\n`);
}

function logNotice(msg) {
  process.stdout.write(`::notice::${escapeWorkflowData(msg)}\n`);
}

function logWarning(msg) {
  process.stdout.write(`::warning::${escapeWorkflowData(msg)}\n`);
}

function logError(msg) {
  process.stdout.write(`::error::${escapeWorkflowData(msg)}\n`);
}

function maskSecret(secretVal) {
  if (secretVal && secretVal.trim().length >= 6) {
    process.stdout.write(`::add-mask::${escapeWorkflowData(secretVal.trim())}\n`);
  }
}

function escapeWorkflowData(val) {
  return String(val)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

async function setOutput(key, value) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const delimiter = `ghadelim_${crypto.randomUUID()}`;
  const entry = `${key}<<${delimiter}\n${String(value ?? "")}\n${delimiter}\n`;
  await appendFile(outPath, entry, "utf8");
}

async function addPath(dirPath) {
  const pathFile = process.env.GITHUB_PATH;
  if (pathFile) {
    await appendFile(pathFile, `${dirPath}\n`, "utf8");
  }
  process.env.PATH = `${dirPath}${path.delimiter}${process.env.PATH || ""}`;
}

async function appendStepSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  await appendFile(summaryFile, `${markdown}\n`, "utf8");
}

// ---------------------------------------------------------------------------
// OS / Arch Resolution & Safe Input Validation
// ---------------------------------------------------------------------------
function resolvePlatformTarget() {
  const platformMap = {
    linux: "linux",
    darwin: "darwin",
    win32: "windows",
  };
  const archMap = {
    x64: "amd64",
    arm64: "arm64",
  };

  const goos = platformMap[process.platform];
  const goarch = archMap[process.arch];

  if (!goos || !goarch) {
    throw new Error(
      `Unsupported runner platform/architecture: ${process.platform}/${process.arch} (supported: linux, darwin, windows on x64/arm64).`
    );
  }

  return {
    goos,
    goarch,
    isWindows: goos === "windows",
    exeName: goos === "windows" ? "pgveil.exe" : "pgveil",
    archiveExt: goos === "windows" ? "zip" : "tar.gz",
  };
}

function validateRepoSlug(slug) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) {
    throw new Error(`Invalid releases-repo format: '${slug}'. Expected 'owner/repo'.`);
  }
  return slug;
}

function resolveBaseReleaseUrl(repoSlug, tag) {
  const override = (process.env.PGVEIL_RELEASES_BASE_URL || "").trim().replace(/\/+$/, "");
  if (override) {
    const allowedOverride =
      override.startsWith("https://") ||
      override.startsWith("http://127.0.0.1") ||
      override.startsWith("http://localhost");
    if (!allowedOverride) {
      throw new Error(
        `Invalid PGVEIL_RELEASES_BASE_URL '${override}': must use https:// (or http://127.0.0.1 / http://localhost for local testing).`
      );
    }
    return override;
  }
  return `https://github.com/${repoSlug}/releases/download/${tag}`;
}

async function resolveReleaseTag(rawVersion, repoSlug, githubToken) {
  if (rawVersion.toLowerCase() !== "latest") {
    const clean = rawVersion.startsWith("v") ? rawVersion : `v${rawVersion}`;
    if (!/^v\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(clean)) {
      throw new Error(
        `Invalid version tag '${rawVersion}'. Expected semantic version such as 'v1.8.4'.`
      );
    }
    return clean;
  }

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "thinkai-srl-setup-pgveil-action/1.0",
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  const apiUrl = `https://api.github.com/repos/${repoSlug}/releases/latest`;
  const res = await fetch(apiUrl, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Failed resolving latest pgveil release from ${apiUrl} (HTTP ${res.status}).`);
  }
  const data = await res.json();
  if (!data?.tag_name || !/^v\d+\.\d+\.\d+/.test(data.tag_name)) {
    throw new Error(`Unexpected tag_name in latest release payload: '${data?.tag_name}'.`);
  }
  return data.tag_name;
}

function buildCandidateAssetNames(tag, goos, goarch, ext) {
  const verNoV = tag.replace(/^v/, "");
  // Canonical thinkai-srl/pgveil-releases archive name first, followed by GoReleaser conventions.
  return [
    `pgveil_${goos}_${goarch}.${ext}`,
    `pgveil_${verNoV}_${goos}_${goarch}.${ext}`,
    `pgveil_${tag}_${goos}_${goarch}.${ext}`,
    `pgveil-${tag}-${goos}-${goarch}.${ext}`,
  ];
}

// ---------------------------------------------------------------------------
// Download, SHA256SUMS & Optional OpenPGP Verification
// ---------------------------------------------------------------------------
async function downloadToFile(url, destPath, githubToken = "") {
  const headers = {
    "User-Agent": "thinkai-srl-setup-pgveil-action/1.0",
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} when fetching ${url}`);
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(destPath));
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        const waitMs = attempt * 1200;
        logWarning(`Download attempt ${attempt}/3 failed for ${url}. Retrying in ${waitMs}ms...`);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  throw lastErr;
}

function parseSha256Sums(content) {
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Standard GNU coreutils / GoReleaser format: "<64-hex>  <filename>" or "<64-hex> *<filename>"
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) {
      const hashHex = match[1].toLowerCase();
      const fileBase = path.posix.basename(match[2].trim().replace(/\\/g, "/"));
      map.set(fileBase, hashHex);
    }
  }
  return map;
}

async function computeFileSha256Hex(filePath) {
  const buf = await readFile(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
}

function constantTimeHexEqual(aHex, bHex) {
  const aBuf = Buffer.from(aHex, "hex");
  const bBuf = Buffer.from(bHex, "hex");
  if (aBuf.length !== 32 || bBuf.length !== 32) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

async function verifyOpenPgpSignature({
  tmpDir,
  sumsPath,
  baseReleaseUrl,
  publicKeyUrl,
  expectedFingerprint,
  githubToken,
}) {
  const sigPath = path.join(tmpDir, "SHA256SUMS.asc");
  const keyPath = path.join(tmpDir, "pgveil-signing-key.asc");
  const gpgHome = path.join(tmpDir, "gnupg");
  await mkdir(gpgHome, { recursive: true, mode: 0o700 });

  await downloadToFile(`${baseReleaseUrl}/SHA256SUMS.asc`, sigPath, githubToken);
  await downloadToFile(publicKeyUrl, keyPath);

  execFileSync("gpg", ["--homedir", gpgHome, "--batch", "--import", keyPath], {
    stdio: "pipe",
  });

  if (expectedFingerprint) {
    const cleanExpected = expectedFingerprint.replace(/\s+/g, "").toUpperCase();
    const colonList = execFileSync(
      "gpg",
      ["--homedir", gpgHome, "--batch", "--with-colons", "--fingerprint"],
      { encoding: "utf8" }
    );
    const importedFprs = colonList
      .split(/\r?\n/)
      .filter((l) => l.startsWith("fpr:"))
      .map((l) => l.split(":")[9]?.toUpperCase())
      .filter(Boolean);

    if (!importedFprs.includes(cleanExpected)) {
      throw new Error(
        `OpenPGP fingerprint mismatch! Expected ${cleanExpected}, got [${importedFprs.join(", ")}].`
      );
    }
  }

  execFileSync("gpg", ["--homedir", gpgHome, "--batch", "--verify", sigPath, sumsPath], {
    stdio: "inherit",
  });
  logInfo("[setup-pgveil] OpenPGP signature on SHA256SUMS.asc verified.");
}

// ---------------------------------------------------------------------------
// Extraction & Binary Discovery
// ---------------------------------------------------------------------------
async function findFileRecursive(dir, targetName) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === targetName.toLowerCase()) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = await findFileRecursive(full, targetName);
      if (nested) return nested;
    }
  }
  return null;
}

async function extractArchive(archivePath, extractDir, isWindows) {
  await mkdir(extractDir, { recursive: true });
  if (isWindows && archivePath.endsWith(".zip")) {
    // tar.exe (bsdtar) is built into Windows Server 2019/2022/2025 GitHub runners and avoids PowerShell injection
    const tarAttempt = spawnSync("tar.exe", ["-xf", archivePath, "-C", extractDir], {
      stdio: "pipe",
    });
    if (tarAttempt.status !== 0) {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Expand-Archive -LiteralPath $env:PGVEIL_ARCHIVE -DestinationPath $env:PGVEIL_DEST -Force",
        ],
        {
          env: { ...process.env, PGVEIL_ARCHIVE: archivePath, PGVEIL_DEST: extractDir },
          stdio: "inherit",
        }
      );
    }
  } else {
    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], { stdio: "inherit" });
  }
}

// ---------------------------------------------------------------------------
// Main Setup & Optional PR Schema Drift Gate
// ---------------------------------------------------------------------------
async function run() {
  // Mask sensitive pgveil runtime env vars if user configured them at job/workflow level
  maskSecret(process.env.PGVEIL_API_KEY);
  maskSecret(process.env.PGVEIL_HMAC_SECRET);

  const rawVersion = getInput("version", "v1.8.4");
  const repoSlug = validateRepoSlug(getInput("releases-repo", "thinkai-srl/pgveil-releases"));
  const githubToken = getInput("github-token", process.env.GITHUB_TOKEN || "");
  const verifyPgp = getInput("verify-pgp", "false").toLowerCase() === "true";
  const pgpKeyUrl = getInput("pgp-public-key-url", "https://pgveil.com/.well-known/pgp-key.txt");
  const pgpExpectedFpr = getInput("pgp-expected-fingerprint", "");

  const runDiffSchema = getInput("run-diff-schema", "false").toLowerCase() === "true";
  const policyPath = getInput("policy-path", "./masking.yaml");
  const ddlPath = getInput("ddl-path", "");
  const sarifOut = getInput("sarif-out", "");
  const workingDir = path.resolve(process.cwd(), getInput("working-directory", "."));

  const target = resolvePlatformTarget();
  const tag = await resolveReleaseTag(rawVersion, repoSlug, githubToken);
  const baseReleaseUrl = resolveBaseReleaseUrl(repoSlug, tag);

  const cacheRoot =
    process.env.RUNNER_TOOL_CACHE || path.join(os.homedir(), ".pgveil-tool-cache");
  const installDir = path.join(
    cacheRoot,
    "pgveil",
    tag.replace(/^v/, ""),
    `${target.goos}-${target.goarch}`
  );
  const installedBinPath = path.join(installDir, target.exeName);
  const cachedHashMarker = path.join(installDir, ".sha256");

  let verifiedSha256 = "";
  let useCached = false;

  try {
    const st = await stat(installedBinPath);
    if (st.isFile() && st.size > 0) {
      verifiedSha256 = (await readFile(cachedHashMarker, "utf8").catch(() => "")).trim();
      useCached = /^[a-f0-9]{64}$/i.test(verifiedSha256);
    }
  } catch {
    useCached = false;
  }

  if (useCached) {
    logInfo(`[setup-pgveil] Using cached verified pgveil ${tag} from ${installedBinPath}`);
  } else {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "setup-pgveil-"));
    try {
      const sumsPath = path.join(tmpDir, "SHA256SUMS");
      logInfo(`[setup-pgveil] Downloading ${baseReleaseUrl}/SHA256SUMS ...`);
      await downloadToFile(`${baseReleaseUrl}/SHA256SUMS`, sumsPath, githubToken);

      if (verifyPgp) {
        await verifyOpenPgpSignature({
          tmpDir,
          sumsPath,
          baseReleaseUrl,
          publicKeyUrl: pgpKeyUrl,
          expectedFingerprint: pgpExpectedFpr,
          githubToken,
        });
      }

      const sumsMap = parseSha256Sums(await readFile(sumsPath, "utf8"));
      if (sumsMap.size === 0) {
        throw new Error("SHA256SUMS file contained zero valid checksum entries.");
      }

      const candidates = buildCandidateAssetNames(
        tag,
        target.goos,
        target.goarch,
        target.archiveExt
      );
      const matchedAsset = candidates.find((name) => sumsMap.has(name));

      if (!matchedAsset) {
        throw new Error(
          `Could not match platform asset for ${target.goos}/${target.goarch} in SHA256SUMS. Checked: [${candidates.join(
            ", "
          )}]. Available in SHA256SUMS: [${Array.from(sumsMap.keys()).join(", ")}]`
        );
      }

      const expectedHash = sumsMap.get(matchedAsset);
      const archivePath = path.join(tmpDir, matchedAsset);

      logInfo(`[setup-pgveil] Downloading ${baseReleaseUrl}/${matchedAsset} ...`);
      await downloadToFile(`${baseReleaseUrl}/${matchedAsset}`, archivePath, githubToken);

      const actualHash = await computeFileSha256Hex(archivePath);
      if (!constantTimeHexEqual(actualHash, expectedHash)) {
        await rm(archivePath, { force: true });
        throw new Error(
          `CRITICAL: SHA-256 checksum mismatch for ${matchedAsset}! Expected ${expectedHash}, computed ${actualHash}. Archive deleted.`
        );
      }

      verifiedSha256 = actualHash;
      logInfo(`[setup-pgveil] SHA-256 verified (${verifiedSha256}). Extracting binary...`);

      const extractDir = path.join(tmpDir, "extracted");
      await extractArchive(archivePath, extractDir, target.isWindows);

      const foundBin = await findFileRecursive(extractDir, target.exeName);
      if (!foundBin) {
        throw new Error(`Executable '${target.exeName}' not found inside ${matchedAsset}.`);
      }

      await mkdir(installDir, { recursive: true });
      await copyFile(foundBin, installedBinPath);
      if (!target.isWindows) {
        await chmod(installedBinPath, 0o755);
      }
      await writeFile(cachedHashMarker, `${verifiedSha256}\n`, "utf8");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  await addPath(installDir);
  await setOutput("version", tag);
  await setOutput("binary-path", installedBinPath);
  await setOutput("sha256", verifiedSha256);

  // Quick smoke check (--version)
  const verCheck = spawnSync(installedBinPath, ["--version"], { encoding: "utf8" });
  logInfo(`[setup-pgveil] Ready: ${(verCheck.stdout || verCheck.stderr || tag).trim()}`);

  // -------------------------------------------------------------------------
  // Optional Offline Pull Request Schema Drift Gate (`pgveil diff-schema`)
  // -------------------------------------------------------------------------
  if (!runDiffSchema) {
    return;
  }

  if (!ddlPath) {
    throw new Error(
      "Input 'ddl-path' is required when 'run-diff-schema: true' (e.g. './migrations/schema.sql')."
    );
  }

  const resolvedPolicy = path.resolve(workingDir, policyPath);
  const resolvedDdl = path.resolve(workingDir, ddlPath);
  const cliArgs = ["diff-schema", "--ddl", resolvedDdl, "--policy", resolvedPolicy];

  let resolvedSarif = "";
  if (sarifOut) {
    resolvedSarif = path.resolve(workingDir, sarifOut);
    await mkdir(path.dirname(resolvedSarif), { recursive: true });
    cliArgs.push("--sarif-out", resolvedSarif);
    await setOutput("sarif-path", resolvedSarif);
  }

  logInfo(`[setup-pgveil] Running offline StrictPIIGuard PR gate: pgveil ${cliArgs.join(" ")}`);
  const diffRes = spawnSync(installedBinPath, cliArgs, {
    cwd: workingDir,
    encoding: "utf8",
  });

  if (diffRes.stdout) process.stdout.write(diffRes.stdout);
  if (diffRes.stderr) process.stderr.write(diffRes.stderr);

  const exitCode = diffRes.status ?? 1;
  await setOutput("diff-exit-code", String(exitCode));

  if (exitCode === 0) {
    logNotice(
      `pgveil StrictPIIGuard passed (Exit Code 0): all PII columns in ${ddlPath} are covered by ${policyPath}.`
    );
    await appendStepSummary(
      `### pgveil StrictPIIGuard — PASS (Exit Code 0)\n` +
        `- **CLI Version:** \`${tag}\` (\`SHA-256: ${verifiedSha256.slice(0, 16)}…\`)\n` +
        `- **DDL Inspected:** \`${ddlPath}\` (offline, zero DB connection)\n` +
        `- **Policy Verified:** \`${policyPath}\`\n`
    );
    return;
  }

  if (exitCode === 10) {
    logError(
      `StrictPIIGuard Schema Drift Detected (Exit Code 10): unmapped PII column(s) found in '${ddlPath}'. Update '${policyPath}' before merging.`
    );
    await appendStepSummary(
      `### pgveil StrictPIIGuard — BLOCKED (Exit Code 10: Unmapped PII Drift)\n` +
        `A migration or schema change introduced sensitive column(s) in \`${ddlPath}\` without an explicit rule in \`${policyPath}\`.\n\n` +
        `\`\`\`text\n${(diffRes.stdout || diffRes.stderr || "").trim().slice(0, 4000)}\n\`\`\`\n`
    );
    process.exit(10);
  }

  logError(`pgveil diff-schema exited with code ${exitCode}.`);
  process.exit(exitCode);
}

run().catch((err) => {
  logError(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
