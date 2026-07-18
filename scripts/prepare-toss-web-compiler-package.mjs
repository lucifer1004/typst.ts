#!/usr/bin/env node

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PUBLISHED_FILES = [
  "pkg/wasm-pack-shim.mjs",
  "pkg/typst_ts_web_compiler_bg.wasm",
  "pkg/typst_ts_web_compiler_bg.wasm.d.ts",
  "pkg/typst_ts_web_compiler.mjs",
  "pkg/typst_ts_web_compiler.d.ts"
];

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PACKAGE_NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const DIST_TAG = /^[a-z0-9][a-z0-9._-]*$/;

function fail(message) {
  throw new Error(message);
}

function requireString(value, label) {
  if (typeof value !== "string" || !value) fail(`${label} must be a non-empty string`);
  return value;
}

function normalizeRepository(value) {
  const repository = requireString(value, "source_repository").replace(/\/$/, "");
  let url;
  try {
    url = new URL(repository);
  } catch {
    fail("source_repository must be a valid URL");
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.pathname.split("/").filter(Boolean).length !== 2) {
    fail("source_repository must identify a GitHub repository over HTTPS");
  }
  return repository;
}

export function parseReleaseConfig(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("release config must be an object");
  }
  if (value.schema !== 1) fail("release config schema must be 1");

  const packageName = requireString(value.package_name, "package_name");
  const packageVersion = requireString(value.package_version, "package_version");
  const distTag = requireString(value.dist_tag, "dist_tag");
  const sourceRevision = requireString(value.source_revision, "source_revision").toLowerCase();
  const sourceDirectory = requireString(value.source_directory, "source_directory");
  const upstreamPackageName = requireString(value.upstream_package_name, "upstream_package_name");
  const upstreamPackageVersion = requireString(value.upstream_package_version, "upstream_package_version");

  if (!PACKAGE_NAME.test(packageName)) fail("package_name must be a lowercase scoped npm name");
  if (!SEMVER.test(packageVersion)) fail("package_version must be valid SemVer");
  if (!DIST_TAG.test(distTag)) fail("dist_tag is invalid");
  if (!/^[a-f0-9]{40}$/.test(sourceRevision)) fail("source_revision must be a full Git commit SHA");
  if (!PACKAGE_NAME.test(upstreamPackageName)) {
    fail("upstream_package_name must be a lowercase scoped npm name");
  }
  if (!SEMVER.test(upstreamPackageVersion)) fail("upstream_package_version must be valid SemVer");
  if (
    path.isAbsolute(sourceDirectory) ||
    sourceDirectory.split(/[\\/]/).some((part) => !part || part === "." || part === "..")
  ) {
    fail("source_directory must be a normalized relative path");
  }

  return {
    schema: 1,
    packageName,
    packageVersion,
    distTag,
    sourceRepository: normalizeRepository(value.source_repository),
    sourceRevision,
    sourceDirectory,
    upstreamPackageName,
    upstreamPackageVersion
  };
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

async function sha256File(filePath) {
  const bytes = await fs.readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

async function regularFileSize(filePath, label) {
  const stat = await fs.lstat(filePath).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink()) fail(`${label} must be a regular file`);
  return stat.size;
}

async function copyRegularFile(source, destination, label) {
  await regularFileSize(source, label);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
  await fs.chmod(destination, 0o644);
}

async function writePackageFile(destination, contents) {
  await fs.writeFile(destination, contents);
  await fs.chmod(destination, 0o644);
}

async function listFiles(root, prefix = "") {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(path.join(root, entry.name), relative)));
    } else if (entry.isFile()) {
      files.push(relative);
    } else {
      fail(`staged package contains a non-file entry: ${relative}`);
    }
  }
  return files;
}

function packageReadme(config, upstreamReadme) {
  return `# ${config.packageName}\n\n` +
    `TOSS-maintained build of \`${config.upstreamPackageName}\`, published from ` +
    `[pku-typst/typst.ts](${config.sourceRepository}/tree/${config.sourceRevision}) at ` +
    `revision \`${config.sourceRevision}\`.\n\n` +
    `This package preserves the upstream JavaScript API. Pin its exact version in production.\n\n` +
    `---\n\n${upstreamReadme.trim()}\n`;
}

export async function prepareWebCompilerPackage({ configPath, sourceRoot, outputRoot }) {
  const config = parseReleaseConfig(await readJson(configPath));
  const resolvedSourceRoot = path.resolve(sourceRoot);
  const resolvedOutputRoot = path.resolve(outputRoot);
  const sourcePackageRoot = path.join(resolvedSourceRoot, config.sourceDirectory);

  if (
    resolvedOutputRoot === resolvedSourceRoot ||
    resolvedOutputRoot.startsWith(`${resolvedSourceRoot}${path.sep}`) ||
    resolvedSourceRoot.startsWith(`${resolvedOutputRoot}${path.sep}`)
  ) {
    fail("output directory and source checkout must not contain one another");
  }

  const { stdout } = await execFileAsync("git", ["-C", resolvedSourceRoot, "rev-parse", "HEAD"]);
  const actualRevision = stdout.trim().toLowerCase();
  if (actualRevision !== config.sourceRevision) {
    fail(`source revision mismatch: expected ${config.sourceRevision}, received ${actualRevision}`);
  }

  const sourcePackage = await readJson(path.join(sourcePackageRoot, "package.json"));
  if (sourcePackage.name !== config.upstreamPackageName) {
    fail(`upstream package mismatch: expected ${config.upstreamPackageName}`);
  }
  if (sourcePackage.version !== config.upstreamPackageVersion) {
    fail(`upstream version mismatch: expected ${config.upstreamPackageVersion}`);
  }
  if (JSON.stringify(sourcePackage.files) !== JSON.stringify(PUBLISHED_FILES)) {
    fail("upstream compiler publish surface changed; review the explicit allowlist");
  }

  await fs.rm(resolvedOutputRoot, { recursive: true, force: true });
  await fs.mkdir(resolvedOutputRoot, { recursive: true });

  const artifacts = {};
  for (const relative of PUBLISHED_FILES) {
    const source = path.join(sourcePackageRoot, relative);
    const destination = path.join(resolvedOutputRoot, relative);
    const sizeBytes = await regularFileSize(source, relative);
    await copyRegularFile(source, destination, relative);
    artifacts[relative] = {
      size_bytes: sizeBytes,
      sha256: await sha256File(source)
    };
  }

  const provenance = {
    schema: 1,
    package_name: config.packageName,
    package_version: config.packageVersion,
    source_repository: config.sourceRepository,
    source_revision: config.sourceRevision,
    upstream_package_name: config.upstreamPackageName,
    upstream_package_version: config.upstreamPackageVersion,
    artifacts
  };

  const publishedPackage = {
    ...sourcePackage,
    name: config.packageName,
    version: config.packageVersion,
    description: `${sourcePackage.description} TOSS-maintained fork build.`,
    repository: {
      type: "git",
      url: `git+${config.sourceRepository}.git`,
      directory: config.sourceDirectory
    },
    homepage: `${config.sourceRepository}/tree/${config.sourceRevision}/${config.sourceDirectory}`,
    bugs: {
      url: `${config.sourceRepository}/issues`
    },
    files: [...PUBLISHED_FILES, "TOSS-PROVENANCE.json"],
    publishConfig: {
      access: "public"
    },
    toss: {
      sourceRevision: config.sourceRevision,
      upstreamPackage: config.upstreamPackageName,
      upstreamVersion: config.upstreamPackageVersion
    }
  };
  delete publishedPackage.scripts;
  delete publishedPackage.devDependencies;

  const upstreamReadme = await fs.readFile(path.join(sourcePackageRoot, "README.md"), "utf8");
  await Promise.all([
    writePackageFile(
      path.join(resolvedOutputRoot, "package.json"),
      `${JSON.stringify(publishedPackage, null, 2)}\n`
    ),
    writePackageFile(
      path.join(resolvedOutputRoot, "TOSS-PROVENANCE.json"),
      `${JSON.stringify(provenance, null, 2)}\n`
    ),
    writePackageFile(path.join(resolvedOutputRoot, "README.md"), packageReadme(config, upstreamReadme)),
    copyRegularFile(
      path.join(resolvedSourceRoot, "LICENSE"),
      path.join(resolvedOutputRoot, "LICENSE"),
      "LICENSE"
    )
  ]);

  const expectedFiles = [
    "LICENSE",
    "README.md",
    "TOSS-PROVENANCE.json",
    "package.json",
    ...PUBLISHED_FILES
  ].sort();
  const actualFiles = (await listFiles(resolvedOutputRoot)).sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    fail(`staged package surface mismatch: ${actualFiles.join(", ")}`);
  }

  return { config, provenance, packageRoot: resolvedOutputRoot };
}

function parseArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || !value || values.has(key)) {
      fail("arguments must be unique --name value pairs");
    }
    values.set(key, value);
  }
  const configPath = values.get("--config");
  const sourceRoot = values.get("--source");
  const outputRoot = values.get("--output");
  if (!configPath || !sourceRoot || !outputRoot || values.size !== 3) {
    fail("Usage: prepare-toss-web-compiler-package.mjs --config FILE --source DIR --output DIR");
  }
  return { configPath, sourceRoot, outputRoot };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = await prepareWebCompilerPackage(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify({
      package: `${result.config.packageName}@${result.config.packageVersion}`,
      source_revision: result.config.sourceRevision,
      wasm: result.provenance.artifacts["pkg/typst_ts_web_compiler_bg.wasm"]
    })}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
