import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { reaCheckoutRoot } from "../dist/reaLauncher.js";
import {
  compareVersions,
  isMajorUpgrade,
  isOmrCheckout,
  nodeSatisfiesRea,
  parseVersion,
  reaReleaseUrl,
} from "../dist/setup.js";
import { VERSION } from "../dist/version.js";

test("parseVersion extracts the first semver triple", () => {
  assert.deepEqual(parseVersion("rea 6.9.0\n"), [6, 9, 0]);
  assert.equal(parseVersion("no version"), null);
});

test("compareVersions orders numerically, not lexically", () => {
  assert.ok(compareVersions([6, 10, 0], [6, 9, 9]) > 0);
  assert.equal(compareVersions([1, 2, 3], [1, 2, 3]), 0);
});

test("nodeSatisfiesRea matches rea-agents engines ^22.23.4 || ^24.22.1 || >=26.12.1", () => {
  for (const ok of [[22, 23, 4], [22, 99, 0], [24, 22, 1], [24, 30, 0], [26, 12, 1], [27, 0, 0]]) assert.equal(nodeSatisfiesRea(ok), true, ok.join("."));
  for (const bad of [[22, 23, 3], [22, 0, 0], [23, 5, 0], [24, 22, 0], [25, 9, 0], [26, 12, 0], [20, 0, 0]]) assert.equal(nodeSatisfiesRea(bad), false, bad.join("."));
});

test("isMajorUpgrade, reaReleaseUrl, reaCheckoutRoot, and isOmrCheckout behave as documented", async () => {
  assert.equal(isMajorUpgrade("6.10.1", "7.0.0"), true);
  assert.equal(isMajorUpgrade("7.0.0", "7.1.0"), false);
  assert.equal(reaReleaseUrl("7.0.0"), "https://github.com/morluto/rea/releases/tag/rea-agents-7.0.0");
  assert.equal(reaCheckoutRoot("/work/rea/scripts/rea.mjs", "linux"), "/work/rea");
  assert.equal(reaCheckoutRoot("C:\\work\\rea\\scripts\\rea.mjs", "win32"), "C:\\work\\rea");
  assert.equal(reaCheckoutRoot("/usr/local/bin/rea", "linux"), "/usr/local/bin");

  const root = await mkdtemp(join(tmpdir(), "omr-checkout-detect-"));
  try {
    const repoCheckout = join(root, "omr");
    const installedPkg = join(root, "lib", "node_modules", "oh-my-rea");
    const nodeModulesWithGit = join(root, "node_modules", "oh-my-rea");
    await mkdir(join(repoCheckout, ".git"), { recursive: true });
    await mkdir(installedPkg, { recursive: true });
    await mkdir(join(nodeModulesWithGit, ".git"), { recursive: true });
    assert.equal(isOmrCheckout(repoCheckout), true);
    assert.equal(isOmrCheckout(installedPkg), false);
    assert.equal(isOmrCheckout(nodeModulesWithGit), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runUpdate skips npm for checkout omr/rea, warns about shadowed PATH rea, and invokes npm for PATH installs", {
  skip: process.platform === "win32" && "POSIX shell shim fixture",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "omr-run-update-"));
  const npmCallsFile = join(root, "npm-calls.log");
  const registry = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const latestOmr = "99.0.0";
    res.end(JSON.stringify({ version: req.url?.includes("oh-my-rea") ? latestOmr : "7.0.0" }));
  });
  await new Promise((ready) => registry.listen(0, "127.0.0.1", ready));
  try {
    const bin = join(root, "bin");
    const config = join(root, "config");
    const omrFixture = join(root, "isolated", "omr-fixture");
    const omrFixtureDist = join(omrFixture, "dist");
    const reaRepo = join(root, "rea");
    const reaScripts = join(reaRepo, "scripts");
    const omrRepo = join(root, "omr-repo");
    const installedOmr = join(root, "lib", "node_modules", "oh-my-rea");
    await mkdir(bin, { recursive: true });
    await mkdir(join(config, "rea"), { recursive: true });
    await mkdir(omrFixtureDist, { recursive: true });
    await mkdir(reaScripts, { recursive: true });
    await mkdir(join(omrRepo, ".git"), { recursive: true });
    await mkdir(installedOmr, { recursive: true });
    await writeFile(join(omrFixture, "package.json"), '{"type":"module"}');
    for (const name of ["airgap.js", "ansi.js", "env.js", "setup.js", "reaLauncher.js", "platform.js", "platformFs.js", "version.js"]) {
      await copyFile(new URL(`../dist/${name}`, import.meta.url), join(omrFixtureDist, name));
    }
    await cp(new URL("../dist/i18n/", import.meta.url), join(omrFixtureDist, "i18n"), { recursive: true });
    const { runUpdate: runIsolatedUpdate } = await import(pathToFileURL(join(omrFixtureDist, "setup.js")).href);

    await symlink(process.execPath, join(bin, "node"));
    const fakeNpm = join(bin, "npm");
    await writeFile(fakeNpm, `#!/bin/sh\necho "$*" >> ${JSON.stringify(npmCallsFile)}\nexit 0\n`);
    await chmod(fakeNpm, 0o755);

    const pathRea = join(bin, "rea");
    await writeFile(pathRea, `#!/usr/bin/env node\nconsole.log("rea 7.0.0");\n`);
    await chmod(pathRea, 0o755);

    // 1. Checkout omr + OMR_REA_COMMAND pointing at a 6.8.0 checkout while PATH has 7.0.0.
    const checkoutEntry = join(reaScripts, "rea.mjs");
    await writeFile(join(reaRepo, "package.json"), JSON.stringify({ name: "rea-agents", version: "6.8.0" }));
    await writeFile(checkoutEntry, `console.log("rea 6.8.0");\n`);
    const baseEnv = {
      PATH: bin,
      HOME: root,
      XDG_CONFIG_HOME: config,
      npm_config_registry: `http://127.0.0.1:${registry.address().port}/`,
    };

    const captureStdout = async (fn) => {
      let out = "";
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => {
        out += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        return true;
      };
      try {
        const code = await fn();
        return { code, out };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const checkoutRun = await captureStdout(() =>
      runIsolatedUpdate({ ...baseEnv, OMR_REA_COMMAND: checkoutEntry }, undefined, { omrRoot: omrRepo }),
    );
    assert.equal(checkoutRun.code, 0);
    assert.doesNotMatch(checkoutRun.out, /already up to date/);
    assert.match(checkoutRun.out, new RegExp(`omr ${VERSION} → 99\\.0\\.0: running from local checkout`));
    assert.match(checkoutRun.out, /cd .*omr-repo && git pull && npm install && npm run build/);
    assert.match(checkoutRun.out, /rea 6\.8\.0 → 7\.0\.0:.*PATH rea 7\.0\.0 is installed/);
    await assert.rejects(readFile(npmCallsFile, "utf8"), { code: "ENOENT" }, "npm must not run for checkouts/env");

    // 2. Installed omr + PATH rea (6.9.0 -> 7.0.0) prefers PATH over a sibling checkout and runs npm for both.
    const omrWithSibling = join(root, "with-sibling", "omr-fixture");
    const omrWithSiblingDist = join(omrWithSibling, "dist");
    const siblingReaScripts = join(root, "with-sibling", "rea", "scripts");
    await mkdir(omrWithSiblingDist, { recursive: true });
    await mkdir(siblingReaScripts, { recursive: true });
    await writeFile(join(omrWithSibling, "package.json"), '{"type":"module"}');
    for (const name of ["airgap.js", "ansi.js", "env.js", "setup.js", "reaLauncher.js", "platform.js", "platformFs.js", "version.js"]) {
      await copyFile(new URL(`../dist/${name}`, import.meta.url), join(omrWithSiblingDist, name));
    }
    await cp(new URL("../dist/i18n/", import.meta.url), join(omrWithSiblingDist, "i18n"), { recursive: true });
    await writeFile(join(root, "with-sibling", "rea", "package.json"), JSON.stringify({ name: "rea-agents", version: "6.8.0" }));
    await writeFile(join(siblingReaScripts, "rea.mjs"), 'console.log("rea 6.8.0");\n');
    const { runUpdate: runSiblingAwareUpdate } = await import(pathToFileURL(join(omrWithSiblingDist, "setup.js")).href);

    await writeFile(pathRea, `#!/usr/bin/env node\nconsole.log("rea 6.9.0");\n`);
    const pathRun = await captureStdout(() =>
      runSiblingAwareUpdate(baseEnv, undefined, { omrRoot: installedOmr }),
    );
    assert.equal(pathRun.code, 0);
    const calls = (await readFile(npmCallsFile, "utf8")).trim().split("\n");
    assert.deepEqual(calls, ["install --global oh-my-rea@latest", "install --global rea-agents@latest"]);
  } finally {
    registry.close();
    await rm(root, { recursive: true, force: true });
  }
});
