import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve(process.cwd(), "scripts/setup-worktree.mjs");
const DUMMY_SECRET = "dummy-secret-value-do-not-log";
const temps: string[] = [];

function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function git(cwd: string, args: string[]) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result;
}

function writeStubBin(binDir: string, logFile: string, gitFailCommand?: string) {
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of ["npm", "npx"]) {
    const stub = path.join(binDir, name);
    fs.writeFileSync(
      stub,
      `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "${logFile}"\nexit 0\n`,
    );
    fs.chmodSync(stub, 0o755);
  }

  if (gitFailCommand) {
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const gitStub = path.join(binDir, "git");
    fs.writeFileSync(
      gitStub,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "${gitFailCommand}" ]; then
    echo "git ${gitFailCommand} failed" >&2
    exit 128
  fi
done
exec "${realGit}" "$@"
`,
    );
    fs.chmodSync(gitStub, 0o755);
  }
}

function initProjectRoot(options?: { gitignore?: string }) {
  const root = makeTempDir("t3-project-");
  git(root, ["init"]);
  git(root, ["config", "user.email", "setup-worktree-test@example.com"]);
  git(root, ["config", "user.name", "Setup Worktree Test"]);
  fs.writeFileSync(path.join(root, ".gitignore"), options?.gitignore ?? ".env*\n!.env.example\n");
  fs.writeFileSync(path.join(root, ".env.example"), "EXAMPLE=1\n");
  fs.writeFileSync(path.join(root, "README.md"), "project\n");
  git(root, ["add", ".gitignore", "README.md"]);
  git(root, ["add", "-f", ".env.example"]);
  git(root, ["commit", "-m", "init"]);
  return root;
}

function addWorktree(projectRoot: string) {
  const worktree = makeTempDir("t3-worktree-");
  fs.rmSync(worktree, { recursive: true, force: true });
  git(projectRoot, ["worktree", "add", "--detach", worktree]);
  return worktree;
}

function runSetup(options: {
  cwd: string;
  env?: Record<string, string | undefined>;
  preload?: string;
  gitFailCommand?: string;
}) {
  const binDir = makeTempDir("t3-bin-");
  const logFile = path.join(binDir, "commands.log");
  writeStubBin(binDir, logFile, options.gitFailCommand);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    ...options.env,
  };
  delete env.T3CODE_PROJECT_ROOT;
  if (options.env?.T3CODE_PROJECT_ROOT) {
    env.T3CODE_PROJECT_ROOT = options.env.T3CODE_PROJECT_ROOT;
  }

  const args = options.preload ? ["--import", options.preload, SCRIPT] : [SCRIPT];
  const result = spawnSync(process.execPath, args, {
    cwd: options.cwd,
    env,
    encoding: "utf8",
  });

  const commands = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
  return { ...result, commands, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("t3.json", () => {
  it("defaults new threads to worktree mode and runs blocking Setup on create", () => {
    const config = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "t3.json"), "utf8")) as {
      $schema: string;
      defaultThreadEnvMode: string;
      scripts: Array<Record<string, unknown>>;
    };

    expect(config.$schema).toBe("https://t3.codes/schema/t3.json");
    expect(config.defaultThreadEnvMode).toBe("worktree");
    expect(config.scripts).toEqual([
      {
        name: "Setup",
        command: "node scripts/setup-worktree.mjs",
        icon: "configure",
        runOnWorktreeCreate: true,
        async: false,
      },
    ]);
  });
});

describe("setup-worktree env linking", { timeout: 20_000 }, () => {
  it("symlinks gitignored untracked .env files and skips example, tracked, and non-ignored files", () => {
    const projectRoot = initProjectRoot({
      gitignore: ".env.local\n.env.development\n.env.example\n",
    });
    fs.writeFileSync(path.join(projectRoot, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);
    fs.writeFileSync(path.join(projectRoot, ".env.development"), "MODE=dev\n");
    fs.writeFileSync(path.join(projectRoot, ".env.unignored"), "VISIBLE=1\n");
    fs.writeFileSync(path.join(projectRoot, ".env.tracked"), "TRACKED=1\n");
    fs.mkdirSync(path.join(projectRoot, ".env.folder"));
    fs.writeFileSync(path.join(projectRoot, ".env.folder", "nested"), "nope\n");
    git(projectRoot, ["add", "-f", ".env.tracked"]);
    git(projectRoot, ["commit", "-m", "track env"]);

    const worktree = addWorktree(projectRoot);
    const result = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
    });

    expect(result.status).toBe(0);
    expect(fs.lstatSync(path.join(worktree, ".env.local")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(worktree, ".env.local"), "utf8")).toBe(`SECRET=${DUMMY_SECRET}\n`);
    expect(fs.lstatSync(path.join(worktree, ".env.development")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(worktree, ".env.example"))).toBe(true);
    expect(fs.lstatSync(path.join(worktree, ".env.example")).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(worktree, ".env.unignored"))).toBe(false);
    expect(fs.existsSync(path.join(worktree, ".env.folder"))).toBe(false);
    expect(fs.readFileSync(path.join(worktree, ".env.tracked"), "utf8")).toBe("TRACKED=1\n");
    expect(fs.lstatSync(path.join(worktree, ".env.tracked")).isSymbolicLink()).toBe(false);
    expect(result.output).not.toContain(DUMMY_SECRET);
    expect(result.commands).toContain("npm ci --prefer-offline --no-audit --no-fund");
    expect(result.commands).toContain("npx --no-install next typegen");
  });

  it("copies the env file when creating a symlink fails", () => {
    const projectRoot = initProjectRoot();
    fs.writeFileSync(path.join(projectRoot, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);
    const worktree = addWorktree(projectRoot);

    const preload = path.join(makeTempDir("t3-preload-"), "fail-symlink.mjs");
    fs.writeFileSync(
      preload,
      `import fs from "node:fs";
fs.symlinkSync = () => {
  const error = new Error("EPERM: symlink not permitted");
  error.code = "EPERM";
  throw error;
};
`,
    );

    const result = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
      preload,
    });

    expect(result.status).toBe(0);
    const dest = path.join(worktree, ".env.local");
    expect(fs.lstatSync(dest).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(dest, "utf8")).toBe(`SECRET=${DUMMY_SECRET}\n`);
    expect(result.output).not.toContain(DUMMY_SECRET);
  });

  it("leaves an existing worktree .env file untouched", () => {
    const projectRoot = initProjectRoot();
    fs.writeFileSync(path.join(projectRoot, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);
    const worktree = addWorktree(projectRoot);
    fs.writeFileSync(path.join(worktree, ".env.local"), "WORKTREE_OWN=1\n");

    const result = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(path.join(worktree, ".env.local"), "utf8")).toBe("WORKTREE_OWN=1\n");
    expect(fs.lstatSync(path.join(worktree, ".env.local")).isSymbolicLink()).toBe(false);
    expect(result.output).not.toContain(DUMMY_SECRET);
  });

  it("skips env linking when T3CODE_PROJECT_ROOT is unset, missing, or the current directory", () => {
    const projectRoot = initProjectRoot();
    fs.writeFileSync(path.join(projectRoot, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);
    const worktree = addWorktree(projectRoot);

    const unset = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: undefined },
    });
    expect(unset.status).toBe(0);
    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
    expect(unset.output).not.toContain(DUMMY_SECRET);

    const missing = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: path.join(projectRoot, "does-not-exist") },
    });
    expect(missing.status).toBe(0);
    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);

    fs.writeFileSync(path.join(projectRoot, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);
    const sameDir = runSetup({
      cwd: projectRoot,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
    });
    expect(sameDir.status).toBe(0);
    expect(fs.lstatSync(path.join(projectRoot, ".env.local")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(projectRoot, ".env.local"), "utf8")).toBe(`SECRET=${DUMMY_SECRET}\n`);
    expect(sameDir.output).not.toContain(DUMMY_SECRET);
    expect(sameDir.commands).toContain("npm ci --prefer-offline --no-audit --no-fund");
  });

  it("skips linking when git cannot verify ignore or tracking status on the source", () => {
    const projectRoot = initProjectRoot();
    fs.writeFileSync(path.join(projectRoot, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);
    const worktree = addWorktree(projectRoot);

    const ignoreUnknown = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
      gitFailCommand: "check-ignore",
    });
    expect(ignoreUnknown.status).toBe(0);
    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
    expect(ignoreUnknown.output).not.toContain(DUMMY_SECRET);

    const trackingUnknown = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
      gitFailCommand: "ls-files",
    });
    expect(trackingUnknown.status).toBe(0);
    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
    expect(trackingUnknown.output).not.toContain(DUMMY_SECRET);

    const nonGitSource = makeTempDir("t3-nongit-");
    fs.writeFileSync(path.join(nonGitSource, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);
    const nonGit = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: nonGitSource },
    });
    expect(nonGit.status).toBe(0);
    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
    expect(nonGit.output).not.toContain(DUMMY_SECRET);
  });

  it("skips linking when the destination worktree does not gitignore the env file", () => {
    const projectRoot = initProjectRoot();
    fs.writeFileSync(path.join(projectRoot, ".env.local"), `SECRET=${DUMMY_SECRET}\n`);

    git(projectRoot, ["checkout", "-b", "no-env-ignore"]);
    fs.writeFileSync(path.join(projectRoot, ".gitignore"), "node_modules\n");
    git(projectRoot, ["add", ".gitignore"]);
    git(projectRoot, ["commit", "-m", "stop ignoring env files"]);
    git(projectRoot, ["checkout", "-"]);

    const worktree = makeTempDir("t3-worktree-");
    fs.rmSync(worktree, { recursive: true, force: true });
    git(projectRoot, ["worktree", "add", worktree, "no-env-ignore"]);

    const result = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
    });

    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
    expect(result.output).not.toContain(DUMMY_SECRET);

    const destIgnoreUnknown = runSetup({
      cwd: worktree,
      env: { T3CODE_PROJECT_ROOT: projectRoot },
      gitFailCommand: "check-ignore",
    });
    expect(destIgnoreUnknown.status).toBe(0);
    expect(fs.existsSync(path.join(worktree, ".env.local"))).toBe(false);
    expect(destIgnoreUnknown.output).not.toContain(DUMMY_SECRET);
  });
});
