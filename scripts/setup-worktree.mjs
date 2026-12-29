#!/usr/bin/env node
// Prepare a T3 Code worktree: link gitignored env files from the main checkout,
// install npm dependencies, and generate Next.js types. Safe to run in the main
// checkout too. Never prints env file contents.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PREFIX = "[setup-worktree]";
const cwd = process.cwd();

function log(message) {
  console.log(`${PREFIX} ${message}`);
}

function fail(message, code = 1) {
  console.error(`${PREFIX} ${message}`);
  process.exit(code);
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) {
    fail(`${command} ${args.join(" ")} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function realDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function pathExists(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function git(root, args) {
  return spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isTracked(root, name) {
  const result = git(root, ["ls-files", "--error-unmatch", "--", name]);
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    // Fail closed: if git cannot confirm the file is untracked, skip linking.
    return true;
  }
  return result.status === 0;
}

function isExampleEnvFile(name) {
  return name === ".env.example" || name.endsWith(".example") || name.includes(".example.");
}

function isGitignored(root, name) {
  const result = git(root, ["check-ignore", "-q", "--", name]);
  // Fail closed: only treat the file as ignored when git confirms it.
  return !result.error && result.status === 0;
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function listEnvFiles(root) {
  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch (err) {
    fail(`Could not read T3CODE_PROJECT_ROOT: ${err instanceof Error ? err.message : String(err)}`);
  }

  return entries
    .filter((name) => name.startsWith(".env"))
    .filter((name) => isRegularFile(path.join(root, name)))
    .filter((name) => !isExampleEnvFile(name))
    .filter((name) => !isTracked(root, name))
    .filter((name) => isGitignored(root, name))
    .sort();
}

function linkEnvFile(sourceRoot, name) {
  const dest = path.join(cwd, name);
  if (pathExists(dest)) {
    log(`${name} already exists in the worktree; leaving it in place.`);
    return;
  }

  if (!isGitignored(cwd, name)) {
    log(`${name} is not gitignored in the worktree; skipping.`);
    return;
  }

  const source = path.join(sourceRoot, name);
  try {
    fs.symlinkSync(source, dest);
    log(`Linked ${name} from T3CODE_PROJECT_ROOT.`);
  } catch (err) {
    const symlinkMessage = err instanceof Error ? err.message : String(err);
    try {
      fs.copyFileSync(source, dest);
      log(`Copied ${name} from T3CODE_PROJECT_ROOT (symlink failed: ${symlinkMessage}).`);
    } catch (copyErr) {
      fail(`Could not link or copy ${name}: ${copyErr instanceof Error ? copyErr.message : String(copyErr)}`);
    }
  }
}

function linkEnvFilesFromProjectRoot() {
  const rawRoot = process.env.T3CODE_PROJECT_ROOT;
  if (!rawRoot) {
    log("T3CODE_PROJECT_ROOT is unset; skipping env file linking.");
    return;
  }

  const sourceRoot = realDir(rawRoot);
  const worktreeRoot = realDir(cwd);
  if (sourceRoot === worktreeRoot) {
    log("T3CODE_PROJECT_ROOT matches the current directory; skipping env file linking.");
    return;
  }

  if (!fs.existsSync(sourceRoot) || !fs.statSync(sourceRoot).isDirectory()) {
    log("T3CODE_PROJECT_ROOT is not a directory; skipping env file linking.");
    return;
  }

  const envFiles = listEnvFiles(sourceRoot);
  if (envFiles.length === 0) {
    log("No gitignored .env files found in T3CODE_PROJECT_ROOT.");
    return;
  }

  for (const name of envFiles) {
    linkEnvFile(sourceRoot, name);
  }
}

linkEnvFilesFromProjectRoot();

log("Installing dependencies with npm ci.");
run("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"]);

log("Generating Next.js types.");
run("npx", ["--no-install", "next", "typegen"]);

log("Worktree setup complete.");
