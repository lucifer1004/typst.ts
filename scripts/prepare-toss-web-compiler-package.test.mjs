import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { prepareWebCompilerPackage } from "./prepare-toss-web-compiler-package.mjs";

const execFileAsync = promisify(execFile);

const FILES = [
  "pkg/wasm-pack-shim.mjs",
  "pkg/typst_ts_web_compiler_bg.wasm",
  "pkg/typst_ts_web_compiler_bg.wasm.d.ts",
  "pkg/typst_ts_web_compiler.mjs",
  "pkg/typst_ts_web_compiler.d.ts"
];

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "toss-web-compiler-package-"));
  const sourceRoot = path.join(root, "source");
  const compilerRoot = path.join(sourceRoot, "packages", "compiler");
  await fs.mkdir(path.join(compilerRoot, "pkg"), { recursive: true });
  await fs.writeFile(path.join(sourceRoot, "LICENSE"), "Apache License\n");
  await fs.writeFile(path.join(compilerRoot, "README.md"), "# Upstream compiler\n");
  for (const [index, relative] of FILES.entries()) {
    await fs.writeFile(path.join(compilerRoot, relative), Buffer.from(`artifact-${index}`));
  }
  await fs.writeFile(
    path.join(compilerRoot, "package.json"),
    `${JSON.stringify({
      name: "@myriaddreamin/typst-ts-web-compiler",
      version: "0.8.0-rc3",
      description: "Compiler.",
      author: "Myriad-Dreamin",
      license: "Apache-2.0",
      type: "module",
      module: "./pkg/wasm-pack-shim.mjs",
      types: "./pkg/typst_ts_web_compiler.d.ts",
      exports: { ".": "./pkg/wasm-pack-shim.mjs" },
      files: FILES,
      scripts: { prepublish: "false" },
      devDependencies: { turbo: "1.0.0" }
    }, null, 2)}\n`
  );
  await execFileAsync("git", ["init", "--initial-branch=main", sourceRoot]);
  await execFileAsync("git", ["-C", sourceRoot, "config", "user.name", "Package Test"]);
  await execFileAsync("git", ["-C", sourceRoot, "config", "user.email", "package-test@example.invalid"]);
  await execFileAsync("git", ["-C", sourceRoot, "add", "."]);
  await execFileAsync("git", ["-C", sourceRoot, "commit", "-m", "fixture"]);
  const { stdout } = await execFileAsync("git", ["-C", sourceRoot, "rev-parse", "HEAD"]);
  const revision = stdout.trim();
  const configPath = path.join(root, "release.json");
  await fs.writeFile(
    configPath,
    `${JSON.stringify({
      schema: 1,
      package_name: "@pku-typst/typst-ts-web-compiler",
      package_version: "0.8.0-rc3-toss.1",
      dist_tag: "toss",
      source_repository: "https://github.com/pku-typst/typst.ts",
      source_revision: revision,
      source_directory: "packages/compiler",
      upstream_package_name: "@myriaddreamin/typst-ts-web-compiler",
      upstream_package_version: "0.8.0-rc3"
    }, null, 2)}\n`
  );
  return { root, sourceRoot, compilerRoot, configPath, revision };
}

test("stages a restricted fork package with immutable provenance", async (context) => {
  const data = await fixture();
  context.after(() => fs.rm(data.root, { recursive: true, force: true }));
  const outputRoot = path.join(data.root, "package");

  const result = await prepareWebCompilerPackage({
    configPath: data.configPath,
    sourceRoot: data.sourceRoot,
    outputRoot
  });

  const packageJson = JSON.parse(await fs.readFile(path.join(outputRoot, "package.json"), "utf8"));
  assert.equal(packageJson.name, "@pku-typst/typst-ts-web-compiler");
  assert.equal(packageJson.version, "0.8.0-rc3-toss.1");
  assert.equal(packageJson.repository.url, "git+https://github.com/pku-typst/typst.ts.git");
  assert.equal(packageJson.toss.sourceRevision, data.revision);
  assert.equal(packageJson.scripts, undefined);
  assert.equal(packageJson.devDependencies, undefined);
  assert.deepEqual(packageJson.files, [...FILES, "TOSS-PROVENANCE.json"]);
  assert.equal((await fs.stat(path.join(outputRoot, "package.json"))).mode & 0o777, 0o644);
  assert.equal(
    (await fs.stat(path.join(outputRoot, "pkg/typst_ts_web_compiler_bg.wasm"))).mode & 0o777,
    0o644
  );
  assert.equal(result.provenance.source_revision, data.revision);
  assert.match(
    result.provenance.artifacts["pkg/typst_ts_web_compiler_bg.wasm"].sha256,
    /^[a-f0-9]{64}$/
  );
  assert.match(
    await fs.readFile(path.join(outputRoot, "README.md"), "utf8"),
    /Pin its exact version in production/
  );
});

test("rejects a checkout that does not match the configured revision", async (context) => {
  const data = await fixture();
  context.after(() => fs.rm(data.root, { recursive: true, force: true }));
  const config = JSON.parse(await fs.readFile(data.configPath, "utf8"));
  config.source_revision = "0".repeat(40);
  await fs.writeFile(data.configPath, `${JSON.stringify(config)}\n`);

  await assert.rejects(
    prepareWebCompilerPackage({
      configPath: data.configPath,
      sourceRoot: data.sourceRoot,
      outputRoot: path.join(data.root, "package")
    }),
    /source revision mismatch/
  );
});

test("requires review when the upstream publish surface changes", async (context) => {
  const data = await fixture();
  context.after(() => fs.rm(data.root, { recursive: true, force: true }));
  const packageJsonPath = path.join(data.compilerRoot, "package.json");
  const packageJson = JSON.parse(await fs.readFile(packageJsonPath, "utf8"));
  packageJson.files.push("pkg/unreviewed.js");
  await fs.writeFile(packageJsonPath, `${JSON.stringify(packageJson)}\n`);
  await execFileAsync("git", ["-C", data.sourceRoot, "add", "."]);
  await execFileAsync("git", ["-C", data.sourceRoot, "commit", "-m", "change surface"]);
  const { stdout } = await execFileAsync("git", ["-C", data.sourceRoot, "rev-parse", "HEAD"]);
  const config = JSON.parse(await fs.readFile(data.configPath, "utf8"));
  config.source_revision = stdout.trim();
  await fs.writeFile(data.configPath, `${JSON.stringify(config)}\n`);

  await assert.rejects(
    prepareWebCompilerPackage({
      configPath: data.configPath,
      sourceRoot: data.sourceRoot,
      outputRoot: path.join(data.root, "package")
    }),
    /publish surface changed/
  );
});

test("refuses to delete an output directory inside the source checkout", async (context) => {
  const data = await fixture();
  context.after(() => fs.rm(data.root, { recursive: true, force: true }));

  await assert.rejects(
    prepareWebCompilerPackage({
      configPath: data.configPath,
      sourceRoot: data.sourceRoot,
      outputRoot: path.join(data.sourceRoot, "staged-package")
    }),
    /must not contain one another/
  );
});
