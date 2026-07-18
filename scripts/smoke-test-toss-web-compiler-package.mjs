#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

function fail(message) {
  throw new Error(message);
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
  const packageRoot = values.get("--package");
  const fontPath = values.get("--font");
  if (!packageRoot || !fontPath || values.size !== 2) {
    fail("Usage: smoke-test-toss-web-compiler-package.mjs --package DIR --font FILE");
  }
  return {
    packageRoot: path.resolve(packageRoot),
    fontPath: path.resolve(fontPath)
  };
}

async function main() {
  const { packageRoot, fontPath } = parseArguments(process.argv.slice(2));
  const wrapperUrl = pathToFileURL(path.join(packageRoot, "pkg", "wasm-pack-shim.mjs"));
  const {
    default: init,
    TypstCompilerBuilder,
    TypstFontResolverBuilder
  } = await import(wrapperUrl.href);

  await init();
  const fontBuilder = new TypstFontResolverBuilder();
  fontBuilder.add_raw_font(new Uint8Array(await fs.readFile(fontPath)));
  const fonts = await fontBuilder.build();

  const compilerBuilder = new TypstCompilerBuilder();
  compilerBuilder.set_dummy_access_model();
  const compiler = await compilerBuilder.build();
  compiler.set_fonts(fonts);

  const sourcePath = "/main.typ";
  const marker = "TOSS-MAPPING-SMOKE";
  const source = [
    "#set page(width: 420pt, height: 220pt, margin: 0pt)",
    `#place(top + left, dx: 40pt, dy: 60pt)[#text(size: 40pt)[${marker}]]`
  ].join("\n");
  compiler.add_source(sourcePath, source);

  let world;
  let server;
  try {
    const pdf = compiler.compile(sourcePath, null, "pdf", 2);
    if (
      !(pdf?.result instanceof Uint8Array) ||
      pdf.result.byteLength < 1_000 ||
      (pdf.diagnostics?.length ?? 0) !== 0
    ) {
      fail(`PDF smoke compile failed: ${JSON.stringify(pdf?.diagnostics ?? [])}`);
    }

    server = compiler.create_incr_server();
    world = compiler.snapshot(null, sourcePath, null);
    const vector = world.incr_compile(server, 2);
    const byteOffset = source.indexOf(marker) + 2;
    const positions = server.source_to_document(sourcePath, byteOffset);
    if (
      !(vector?.result instanceof Uint8Array) ||
      vector.result.byteLength < 1_000 ||
      (vector.diagnostics?.length ?? 0) !== 0 ||
      server.mapping_revision !== 1 ||
      !Array.isArray(positions) ||
      positions.length === 0
    ) {
      fail("incremental source mapping smoke compile failed");
    }

    const position = positions[0];
    const location = server.document_to_source(
      position.pageOffset,
      position.x + 0.1,
      position.y - 0.1
    );
    if (location?.path !== sourcePath) fail("document mapping did not round-trip to the source");

    process.stdout.write(`${JSON.stringify({
      pdf_bytes: pdf.result.byteLength,
      vector_bytes: vector.result.byteLength,
      mapping_revision: server.mapping_revision,
      mapping_positions: positions.length
    })}\n`);
  } finally {
    world?.free();
    server?.free();
    compiler.free();
    fonts.free();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
