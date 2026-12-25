import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(repository, "scripts/disk-maintenance.py");
const day = 86400000;

function fixture(t, overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), "disk-maintenance-acceptance-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  const config = join(home, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      schemaVersion: 1,
      roots: [workspace],
      maxAgeDays: 7,
      maxTargetBytes: 10737418240,
      quietHours: 24,
      minFreeBytes: 0,
      restoreFreeBytes: 0,
      packageCaches: false,
      cacheMaxBytes: 1073741824,
      ...overrides,
    }),
  );
  return {
    home,
    workspace,
    config,
    env: { ...process.env, HOME: home, XDG_CACHE_HOME: join(home, "cache") },
  };
}

function cargoTarget(f, checkout, ageDays = 10, name = "target") {
  const target = join(f.workspace, checkout, name);
  mkdirSync(join(target, "debug"), { recursive: true });
  writeFileSync(join(target, ".rustc_info.json"), "{}");
  writeFileSync(join(target, "debug", "output"), "disposable build artifact");
  ageTree(target, ageDays);
  return target;
}

function ageTree(path, ageDays) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      ageTree(child, ageDays);
    } else {
      utimesSync(child, new Date(Date.now() - ageDays * day), new Date(Date.now() - ageDays * day));
    }
  }
  utimesSync(path, new Date(Date.now() - ageDays * day), new Date(Date.now() - ageDays * day));
}

function invoke(f, args) {
  return spawnSync("python3", [cli, ...args], {
    cwd: repository,
    env: f.env,
    encoding: "utf8",
    timeout: 10000,
  });
}

function maintain(f, apply = false) {
  const result = invoke(f, ["maintain", "--config", f.config, ...(apply ? ["--apply"] : [])]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(Array.isArray(report.actions));
  for (const action of report.actions) {
    assert.ok(["remove", "skip", "trim"].includes(action.action));
    assert.equal(typeof action.reason, "string");
  }
  return report.actions;
}

function isRemoval(actions, path) {
  return actions.some((action) => action.path === path && action.action === "remove");
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) {
    // Polling depends on the previous observation; these waits cannot run in parallel.
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), message);
}

async function sleeper(t, f, options = {}) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      options.code ?? "process.stdout.write('ready'); setInterval(() => {}, 1000)",
      ...(options.args ?? []),
    ],
    { cwd: options.cwd ?? repository, env: f.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let ready = false;
  child.stdout.on("data", () => {
    ready = true;
  });
  t.after(() => child.kill("SIGKILL"));
  await waitFor(() => ready, "fixture process did not become ready");
  return child;
}

test("dry run previews stale Cargo outputs and apply deletes only those outputs", (t) => {
  const f = fixture(t);
  const stale = cargoTarget(f, "stale");
  const recent = cargoTarget(f, "recent", 0);
  const alternate = cargoTarget(f, "alternate", 10, ".cargo-target");
  const source = join(f.workspace, "stale", "Cargo.toml");
  writeFileSync(source, "[package]\nname='preserved'\n");
  const unrelated = join(f.workspace, "ordinary", "target");
  mkdirSync(unrelated, { recursive: true });
  writeFileSync(join(unrelated, "personal-data"), "keep");
  const cache = join(f.home, "cache", "other-app");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "data"), "keep");
  const preview = maintain(f);
  assert.ok(isRemoval(preview, stale));
  assert.ok(isRemoval(preview, alternate));
  assert.equal(isRemoval(preview, recent), false);
  assert.ok(existsSync(stale), "default command mutated outputs");
  maintain(f, true);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(alternate), false);
  assert.ok(existsSync(recent));
  assert.equal(readFileSync(source, "utf8"), "[package]\nname='preserved'\n");
  assert.equal(readFileSync(join(unrelated, "personal-data"), "utf8"), "keep");
  assert.equal(readFileSync(join(cache, "data"), "utf8"), "keep");
  assert.equal(
    maintain(f, true).some((action) => action.action === "remove"),
    false,
  );
});

test("newest nested artifact protects an otherwise stale target", (t) => {
  const f = fixture(t);
  const target = cargoTarget(f, "fresh-artifact");
  writeFileSync(join(target, "debug", "output"), "new build");
  assert.equal(isRemoval(maintain(f, true), target), false);
  assert.ok(existsSync(target));
});

test("oversized outputs require a quiet period", (t) => {
  const f = fixture(t, { maxTargetBytes: 1 });
  const quiet = cargoTarget(f, "quiet", 2);
  const active = cargoTarget(f, "recent", 0);
  const actions = maintain(f, true);
  assert.ok(isRemoval(actions, quiet));
  assert.equal(existsSync(quiet), false);
  assert.equal(isRemoval(actions, active), false);
  assert.ok(existsSync(active));
});

test("low free space can remove quiet younger outputs but preserves recent builds", (t) => {
  const f = fixture(t, {
    minFreeBytes: Number.MAX_SAFE_INTEGER,
    restoreFreeBytes: Number.MAX_SAFE_INTEGER,
  });
  const quiet = cargoTarget(f, "quiet", 2);
  const recent = cargoTarget(f, "recent", 0);
  maintain(f, true);
  assert.equal(existsSync(quiet), false);
  assert.ok(existsSync(recent));
});

const megabyte = 1048576;

function oversizedProject(f, name) {
  const target = cargoTarget(f, name, 0);
  writeFileSync(join(target, "debug", ".cargo-lock"), "");
  return target;
}

function buildUnits(target, name, ageDays, bytes = megabyte) {
  const hash = "0123456789abcdef";
  const deps = join(target, "debug", "deps");
  mkdirSync(deps, { recursive: true });
  const files = [`lib${name}-${hash}.rlib`, `${name}-${hash}.d`].map((file) => join(deps, file));
  const age = new Date(Date.now() - ageDays * day);
  writeFileSync(files[0], Buffer.alloc(bytes, 1));
  writeFileSync(files[1], "dep-info");
  for (const file of files) utimesSync(file, age, age);
  const session = join(target, "debug", "incremental", `${name}-${hash}`, "s-1");
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "work.bin"), Buffer.alloc(bytes, 1));
  ageTree(dirname(session), ageDays);
  return [...files, dirname(session)];
}

test("trimming evicts stale units despite a process in the checkout and keeps recent ones", async (t) => {
  const f = fixture(t, { trimAboveBytes: 1, trimToBytes: 1 });
  const target = oversizedProject(f, "hot");
  const stale = buildUnits(target, "stale", 3);
  const recent = buildUnits(target, "recent", 0);
  await sleeper(t, f, { cwd: dirname(target) });
  const actions = maintain(f, true);
  assert.ok(actions.some((action) => action.path === target && action.action === "trim"));
  for (const item of stale) assert.equal(existsSync(item), false, item);
  for (const item of recent) assert.ok(existsSync(item), item);
});

test("trimming evicts oldest first and stops at its size goal", (t) => {
  const f = fixture(t, { trimAboveBytes: 3 * megabyte, trimToBytes: 2.5 * megabyte });
  const target = oversizedProject(f, "bounded");
  const oldest = buildUnits(target, "oldest", 4);
  const newer = buildUnits(target, "newer", 3);
  maintain(f, true);
  for (const item of oldest) assert.equal(existsSync(item), false, item);
  for (const item of newer) assert.ok(existsSync(item), item);
});

test("a preview reports a trim without removing build units", (t) => {
  const f = fixture(t, { trimAboveBytes: 1, trimToBytes: 1 });
  const target = oversizedProject(f, "preview");
  const stale = buildUnits(target, "stale", 3);
  const actions = maintain(f, false);
  assert.ok(actions.some((action) => action.path === target && action.action === "trim"));
  for (const item of stale) assert.ok(existsSync(item), item);
});

test("a running Cargo build or binary in the target prevents trimming", async (t) => {
  const f = fixture(t, { trimAboveBytes: 1, trimToBytes: 1 });
  const locked = oversizedProject(f, "locked");
  const lockedUnits = buildUnits(locked, "stale", 3);
  const lock = join(locked, "debug", ".cargo-lock");
  const holder = spawn(
    "python3",
    ["-c", "import fcntl,sys,time; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); time.sleep(60)", lock],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => holder.kill("SIGKILL"));
  let ready = false;
  holder.stdout.on("data", () => {
    ready = true;
  });
  await waitFor(() => ready, "lock holder did not become ready");
  const running = oversizedProject(f, "running");
  const runningUnits = buildUnits(running, "stale", 3);
  await sleeper(t, f, { args: [join(running, "debug", "output")] });
  const report = invoke(f, ["maintain", "--config", f.config, "--apply"]);
  assert.equal(report.status, 0, report.stderr);
  const actions = JSON.parse(report.stdout).actions;
  assert.equal(actions.find((action) => action.path === locked).reason, "Cargo build in progress");
  assert.match(actions.find((action) => action.path === running).reason, /^active process/);
  for (const item of [...lockedUnits, ...runningUnits]) assert.ok(existsSync(item), item);
});

test("free-space pressure honors its shorter quiet window", (t) => {
  const f = fixture(t, {
    minFreeBytes: Number.MAX_SAFE_INTEGER,
    restoreFreeBytes: Number.MAX_SAFE_INTEGER,
    pressureQuietHours: 1,
  });
  const quiet = cargoTarget(f, "quiet", 2 / 24);
  const recent = cargoTarget(f, "recent", 0);
  maintain(f, true);
  assert.equal(existsSync(quiet), false);
  assert.ok(existsSync(recent));
});

test("a standalone target directly under a root is not protected by its sibling scratch work", async (t) => {
  const f = fixture(t, { minFreeBytes: Number.MAX_SAFE_INTEGER, restoreFreeBytes: Number.MAX_SAFE_INTEGER });
  const scratch = join(f.workspace, "mmorpg-528-target");
  mkdirSync(join(scratch, "debug"), { recursive: true });
  writeFileSync(join(scratch, ".rustc_info.json"), "{}");
  ageTree(scratch, 2);
  const sibling = join(f.workspace, "sibling-clone");
  mkdirSync(sibling);
  await sleeper(t, f, { cwd: sibling });
  maintain(f, true);
  assert.equal(existsSync(scratch), false);
  assert.ok(existsSync(sibling));
});

test("symlink targets and symlinked checkout ancestors never authorize deletion outside roots", (t) => {
  const f = fixture(t);
  const outside = join(f.home, "outside");
  mkdirSync(join(outside, "target", "debug"), { recursive: true });
  writeFileSync(join(outside, "target", ".rustc_info.json"), "{}");
  writeFileSync(join(outside, "target", "debug", "precious"), "preserve");
  ageTree(outside, 10);
  mkdirSync(join(f.workspace, "linked-target"));
  symlinkSync(join(outside, "target"), join(f.workspace, "linked-target", "target"));
  symlinkSync(outside, join(f.workspace, "linked-checkout"));
  maintain(f, true);
  assert.equal(readFileSync(join(outside, "target", "debug", "precious"), "utf8"), "preserve");
  assert.ok(existsSync(join(f.workspace, "linked-target", "target")));
  assert.ok(existsSync(join(f.workspace, "linked-checkout")));
});

test("symlinks inside a stale target are unlinked without touching their destinations", (t) => {
  const f = fixture(t);
  const outside = join(f.home, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "precious"), "preserve");
  const target = cargoTarget(f, "unpacked-tools");
  mkdirSync(join(target, "tmp", "usr", "bin"), { recursive: true });
  symlinkSync(join(outside, "precious"), join(target, "tmp", "usr", "bin", "file-link"));
  symlinkSync(outside, join(target, "tmp", "dir-link"));
  ageTree(target, 10);
  assert.ok(isRemoval(maintain(f, true), target));
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(join(outside, "precious"), "utf8"), "preserve");
});

test("Git tracked files inside Cargo-looking targets are preserved", (t) => {
  const f = fixture(t);
  const target = cargoTarget(f, "tracked");
  const checkout = dirname(target);
  for (const args of [
    ["init", "-q", checkout],
    ["-C", checkout, "add", "target"],
  ]) {
    const result = spawnSync("git", args, { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  maintain(f, true);
  assert.ok(existsSync(join(target, "debug", "output")));
});

for (const kind of ["cwd", "args", "open file", "mapped file"]) {
  test(`a live process ${kind} protects its containing checkout outputs`, async (t) => {
    const f = fixture(t);
    const target = cargoTarget(f, "busy");
    const checkout = dirname(target);
    const held = join(checkout, "held-source");
    writeFileSync(held, "source held by running process");
    if (kind === "cwd") {
      await sleeper(t, f, { cwd: checkout });
    } else if (kind === "args") {
      await sleeper(t, f, { args: [held] });
    } else if (kind === "open file") {
      await sleeper(t, f, {
        code: `require('node:fs').openSync(${JSON.stringify(held)}, 'r'); process.stdout.write('ready'); setInterval(() => {}, 1000)`,
      });
    } else {
      const child = spawn(
        "python3",
        [
          "-c",
          "import mmap,sys,time; f=open(sys.argv[1],'r+b'); m=mmap.mmap(f.fileno(),0); f.close(); print('ready',flush=True); time.sleep(60)",
          held,
        ],
        { cwd: repository, env: f.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      t.after(() => child.kill("SIGKILL"));
      let ready = false;
      child.stdout.on("data", () => {
        ready = true;
      });
      await waitFor(() => ready, "mapped-file fixture did not become ready");
    }
    const actions = maintain(f, true);
    assert.equal(isRemoval(actions, target), false);
    assert.ok(existsSync(target));
  });
}

for (const status of [0, 23]) {
  test(`isolated command propagates exit ${status} and removes its own build directory`, (t) => {
    const f = fixture(t);
    const evidence = join(f.home, "child-evidence.json");
    const code = `const fs=require('node:fs'); const p=process.env.CARGO_TARGET_DIR; fs.mkdirSync(p,{recursive:true}); fs.writeFileSync(p+'/output','build'); fs.writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({target:p,incremental:process.env.CARGO_INCREMENTAL})); process.exit(${status});`;
    const result = invoke(f, ["run", "--config", f.config, "--", process.execPath, "-e", code]);
    assert.equal(result.status, status, result.stderr);
    const child = JSON.parse(readFileSync(evidence, "utf8"));
    assert.equal(child.incremental, "0");
    assert.ok(child.target.startsWith(join(f.home, "cache", "coding-agent-builds") + "/"));
    assert.equal(existsSync(child.target), false);
  });
}

test("low disk space refuses isolated commands before starting their work", (t) => {
  const f = fixture(t, {
    minFreeBytes: Number.MAX_SAFE_INTEGER,
    restoreFreeBytes: Number.MAX_SAFE_INTEGER,
  });
  const evidence = join(f.home, "must-not-start");
  const result = invoke(f, [
    "run",
    "--config",
    f.config,
    "--",
    process.execPath,
    "-e",
    `require('node:fs').writeFileSync(${JSON.stringify(evidence)}, 'started')`,
  ]);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(evidence), false);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`isolated command cleans temporary outputs after ${signal}`, async (t) => {
    const f = fixture(t);
    const evidence = join(f.home, "child-ready.json");
    const code = `const fs=require('node:fs'); const p=process.env.CARGO_TARGET_DIR; fs.mkdirSync(p,{recursive:true}); fs.writeFileSync(p+'/output','build'); fs.writeFileSync(${JSON.stringify(evidence)}, JSON.stringify({target:p,pid:process.pid})); setInterval(()=>{},1000);`;
    const wrapper = spawn(
      "python3",
      [cli, "run", "--config", f.config, "--", process.execPath, "-e", code],
      { cwd: repository, env: f.env, stdio: "ignore" },
    );
    t.after(() => wrapper.kill("SIGKILL"));
    await waitFor(() => existsSync(evidence), "isolated command failed to start");
    const child = JSON.parse(readFileSync(evidence, "utf8"));
    t.after(() => {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {}
    });
    wrapper.kill(signal);
    await waitFor(
      () => wrapper.exitCode !== null || wrapper.signalCode !== null,
      "wrapper did not exit after signal",
    );
    await waitFor(() => !existsSync(child.target), "temporary build outputs remain after signal");
    assert.throws(
      () => process.kill(child.pid, 0),
      "child command remained running after wrapper signal",
    );
  });
}

test("invalid config is rejected without deleting otherwise eligible outputs", (t) => {
  const f = fixture(t, { schemaVersion: 999 });
  const target = cargoTarget(f, "stale");
  const result = invoke(f, ["maintain", "--config", f.config, "--apply"]);
  assert.notEqual(result.status, 0);
  assert.ok(existsSync(target));
});

for (const rootKind of ["home", "outside home", "symlink ancestor"]) {
  test(`unsafe ${rootKind} configured root is rejected before deletion`, (t) => {
    const f = fixture(t);
    const target = cargoTarget(f, "stale");
    let unsafe = f.home;
    if (rootKind === "outside home") {
      unsafe = dirname(f.home);
    }
    if (rootKind === "symlink ancestor") {
      symlinkSync(f.workspace, join(f.home, "alias"));
      unsafe = join(f.home, "alias", "stale");
    }
    const config = JSON.parse(readFileSync(f.config, "utf8"));
    config.roots = [unsafe];
    writeFileSync(f.config, JSON.stringify(config));
    const result = invoke(f, ["maintain", "--config", f.config, "--apply"]);
    assert.notEqual(result.status, 0);
    assert.ok(existsSync(target));
  });
}

test("absent configured descendant roots are harmless", (t) => {
  const f = fixture(t);
  const config = JSON.parse(readFileSync(f.config, "utf8"));
  config.roots.push(join(f.home, "missing"));
  writeFileSync(f.config, JSON.stringify(config));
  const target = cargoTarget(f, "stale");
  maintain(f, true);
  assert.equal(existsSync(target), false);
});

function installerFixture(t) {
  const f = fixture(t);
  const bin = join(f.home, "bin");
  mkdirSync(bin);
  f.systemctlLog = join(f.home, "systemctl.log");
  writeFileSync(
    join(bin, "systemctl"),
    "#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.SYSTEMCTL_LOG, JSON.stringify(process.argv.slice(2))+'\\n');\n",
    { mode: 0o755 },
  );
  f.env = {
    ...f.env,
    PATH: bin + ":" + process.env.PATH,
    SYSTEMCTL_LOG: f.systemctlLog,
    XDG_CONFIG_HOME: join(f.home, ".config"),
  };
  return f;
}

test("installer defaults to preview with no configuration writes or service calls", (t) => {
  const f = installerFixture(t);
  const result = invoke(f, ["install", "--workspace", f.workspace]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(f.home, ".config")), false);
  assert.equal(existsSync(join(f.home, ".local")), false);
  assert.equal(existsSync(f.systemctlLog), false);
});

test("installation persists conservative cleanup configuration and enables a frequent user timer", (t) => {
  const f = installerFixture(t);
  const result = invoke(f, ["install", "--workspace", f.workspace, "--apply"]);
  assert.equal(result.status, 0, result.stderr);
  const configPath = join(f.home, ".config/coding-agent/disk-maintenance.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.packageCaches, true);
  assert.equal(config.minFreeBytes, 53687091200);
  assert.equal(config.restoreFreeBytes, 80530636800);
  for (const path of [
    f.workspace,
    join(f.home, "worktrees"),
    join(f.home, ".cache/agent-work"),
    join(f.home, ".cache/coding-tooling"),
    join(f.home, ".cache/physics-queue"),
    join(f.home, ".local/share/coding-agent"),
    join(f.home, ".cache/coding-agent-builds"),
  ]) {
    assert.ok(
      config.roots.some((root) => root === path || root.replace(/^~(?=\/)/, f.home) === path),
      `missing managed root ${path}`,
    );
  }
  const timer = readFileSync(
    join(f.home, ".config/systemd/user/coding-agent-disk-maintenance.timer"),
    "utf8",
  );
  assert.match(timer, /OnCalendar=\*:0\/15/);
  assert.match(timer, /Persistent=true/);
  const service = readFileSync(
    join(f.home, ".config/systemd/user/coding-agent-disk-maintenance.service"),
    "utf8",
  );
  assert.match(service, /maintain.*--apply/);
  assert.ok(existsSync(join(f.home, ".local/share/coding-agent/disk-maintenance.py")));
  const calls = readFileSync(f.systemctlLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(calls.some((args) => args.join(" ") === "--user daemon-reload"));
  assert.ok(
    calls.some(
      (args) => args.join(" ") === "--user enable --now coding-agent-disk-maintenance.timer",
    ),
  );
  const again = invoke(f, ["install", "--workspace", f.workspace, "--apply"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), config);
});

test("installer refuses a foreign runner without overwriting user content", (t) => {
  const f = installerFixture(t);
  const runner = join(f.home, ".local/share/coding-agent/disk-maintenance.py");
  mkdirSync(dirname(runner), { recursive: true });
  writeFileSync(runner, "user-owned content\n");
  const result = invoke(f, ["install", "--workspace", f.workspace, "--apply"]);
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(runner, "utf8"), "user-owned content\n");
  assert.equal(existsSync(f.systemctlLog), false);
});

test("unknown nondumpable same-user process blocks cleanup even outside managed roots", async (t) => {
  const f = fixture(t);
  const target = cargoTarget(f, "stale");
  const child = spawn(
    "python3",
    [
      "-c",
      "import ctypes,time; assert ctypes.CDLL(None).prctl(4,0,0,0,0)==0; print('ready',flush=True); time.sleep(60)",
    ],
    { cwd: repository, env: f.env, stdio: ["ignore", "pipe", "pipe"] },
  );
  t.after(() => child.kill("SIGKILL"));
  let ready = false;
  child.stdout.on("data", () => {
    ready = true;
  });
  await waitFor(() => ready, "nondumpable process failed to become ready");
  const result = invoke(f, ["maintain", "--config", f.config, "--apply"]);
  assert.notEqual(
    result.status,
    0,
    "unknown opaque process must report unavailable safety evidence",
  );
  assert.ok(existsSync(target), "unknown opaque process allowed deletion");
});

test("verification ownership markers inside ordinary source folders do not authorize deleting source", (t) => {
  const f = fixture(t);
  const source = join(f.workspace, "application", "run-documentation");
  mkdirSync(source, { recursive: true });
  writeFileSync(
    join(source, ".disk-maintenance-run.json"),
    JSON.stringify({ schemaVersion: 1, owner: "coding-agent-disk-maintenance", pid: 99999999 }),
  );
  writeFileSync(join(source, "source.py"), "print('source must survive')\n");
  ageTree(source, 10);
  maintain(f, true);
  assert.equal(readFileSync(join(source, "source.py"), "utf8"), "print('source must survive')\n");
});

test("package commands explicitly maintain their validated cache despite ambient cache overrides", (t) => {
  const f = fixture(t, { packageCaches: true, cacheMaxBytes: 1 });
  const tools = join(f.home, "package-tools");
  mkdirSync(tools);
  const log = join(f.home, "package-invocations.jsonl");
  for (const tool of ["uv", "npm"]) {
    writeFileSync(
      join(tools, tool),
      `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.PACKAGE_LOG,JSON.stringify({tool:${JSON.stringify(tool)},args:process.argv.slice(2),env:process.env})+'\\n');\n`,
      { mode: 0o755 },
    );
  }
  const modules = join(f.home, "python-modules");
  mkdirSync(join(modules, "pip"), { recursive: true });
  writeFileSync(join(modules, "pip", "__init__.py"), "");
  writeFileSync(
    join(modules, "pip", "__main__.py"),
    "import json,os,sys\nwith open(os.environ['PACKAGE_LOG'],'a') as f: f.write(json.dumps(dict(tool='pip',args=sys.argv[1:],env=dict(os.environ)))+'\\n')\n",
  );
  const paths = {
    uv: join(f.home, "cache", "uv"),
    pip: join(f.home, "cache", "pip"),
    npm: join(f.home, ".npm"),
  };
  for (const [tool, path] of Object.entries(paths)) {
    const content = tool === "npm" ? join(path, "_cacache") : path;
    mkdirSync(content, { recursive: true });
    writeFileSync(join(content, "cache-entry"), "regenerable cache");
  }
  const ambient = join(f.home, "unmanaged-cache");
  f.env = {
    ...f.env,
    PATH: tools + ":" + process.env.PATH,
    PACKAGE_LOG: log,
    PYTHONPATH: modules,
    UV_CACHE_DIR: ambient,
    PIP_CACHE_DIR: ambient,
    npm_config_cache: ambient,
  };
  maintain(f, true);
  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const [tool, expected] of Object.entries(paths)) {
    const call = calls.find((entry) => entry.tool === tool);
    assert.ok(call, `missing supported ${tool} cache maintenance command`);
    const flag = tool === "npm" ? "--cache" : "--cache-dir";
    const index = call.args.indexOf(flag);
    const envKey = { uv: "UV_CACHE_DIR", pip: "PIP_CACHE_DIR", npm: "npm_config_cache" }[tool];
    const actual =
      index >= 0
        ? call.args[index + 1]
        : (call.args.find((arg) => arg.startsWith(flag + "="))?.slice(flag.length + 1) ??
          call.env[envKey]);
    assert.equal(actual, expected, `${tool} would clean an unvalidated ambient cache`);
  }
});

test("registered legacy verification targets remain eligible for retention", (t) => {
  const f = fixture(t);
  const target = cargoTarget(f, "verification", 10, "example-161-target");
  maintain(f, true);
  assert.equal(existsSync(target), false);
});

test("a source checkout nested inside a Cargo-looking output is never removed", (t) => {
  const f = fixture(t);
  const target = cargoTarget(f, "nested-source");
  const source = join(target, "examples", "source");
  mkdirSync(source, { recursive: true });
  const result = spawnSync("git", ["init", "-q", source], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(join(source, "code.py"), "print('keep source')\n");
  ageTree(target, 10);
  maintain(f, true);
  assert.equal(readFileSync(join(source, "code.py"), "utf8"), "print('keep source')\n");
});

function controlledFreeSpace(f, expression) {
  const modules = join(f.home, "controlled-filesystem");
  mkdirSync(modules);
  // Simulate filesystem pressure at the OS query boundary, leaving real deletion,
  // subprocess behavior, discovery and CLI execution intact.
  writeFileSync(
    join(modules, "sitecustomize.py"),
    `import os\nfrom pathlib import Path\n_original_statvfs=os.statvfs\ndef controlled_statvfs(path):\n    original=_original_statvfs(path)\n    fields=list(original)\n    free=${expression}\n    fields[3]=fields[4]=max(0,int(free)//original.f_frsize)\n    return os.statvfs_result(fields)\nos.statvfs=controlled_statvfs\n`,
  );
  f.env = { ...f.env, PYTHONPATH: modules };
}

test("pressure reclamation continues past minimum and stops at restoration reserve", (t) => {
  const f = fixture(t, { minFreeBytes: 8192, restoreFreeBytes: 16384 });
  const oldest = cargoTarget(f, "oldest", 4);
  const middle = cargoTarget(f, "middle", 3);
  const newest = cargoTarget(f, "newest", 2);
  const paths = JSON.stringify([oldest, middle, newest]);
  controlledFreeSpace(f, `4096+8192*sum(not Path(p).exists() for p in ${paths})`);
  maintain(f, true);
  assert.equal(existsSync(oldest), false);
  assert.equal(
    existsSync(middle),
    false,
    "cleanup stopped at minimum instead of restoration reserve",
  );
  assert.ok(existsSync(newest), "cleanup continued after restoration reserve was reached");
});

test("a running verification command is stopped and cleaned when free-space reserve is breached", (t) => {
  const f = fixture(t, { minFreeBytes: 8192, restoreFreeBytes: 16384 });
  const pressure = join(f.home, "pressure");
  const evidence = join(f.home, "started.json");
  controlledFreeSpace(f, `0 if Path(${JSON.stringify(pressure)}).exists() else 1048576`);
  const code = `const fs=require('node:fs'); const target=process.env.CARGO_TARGET_DIR; fs.writeFileSync(target+'/output','build'); fs.writeFileSync(${JSON.stringify(evidence)},JSON.stringify({target,pid:process.pid})); fs.writeFileSync(${JSON.stringify(pressure)},'reserve breached'); setInterval(()=>{},1000);`;
  const result = invoke(f, ["run", "--config", f.config, "--", process.execPath, "-e", code]);
  assert.notEqual(result.status, 0);
  const child = JSON.parse(readFileSync(evidence, "utf8"));
  assert.equal(existsSync(child.target), false, "reserve breach left generated outputs");
  assert.throws(() => process.kill(child.pid, 0), "command remained alive after reserve breach");
});

test("process snapshots retain mapped paths once and protect mapped outputs", () => {
  const result = spawnSync("python3", ["-c", String.raw`
import runpy, sys
module = runpy.run_path(sys.argv[1])
rows = ["001-002 rw-p 0 00:00 0\n", "002-003 rw-p 0 00:00 0 [heap]\n"]
for path in ["/tmp/a b/lib.so (deleted)", "/tmp/cache2/file", "/tmp/a b/lib.so (deleted)"]:
    rows.append("003-004 r-xp 0 08:01 123 " + path + "\n")
maps = module["mapped_paths"](iter(rows))
assert maps.count("/tmp/a b/lib.so") == 1 and "heap" not in maps
snapshot = [dict(pid=42, refs=[], argv=[], maps=maps, opaque=False)]
for scope in ["/tmp/a b", "/tmp/cache2", "/tmp/cache", "/tmp/missing"]:
    expected = 42 if scope + "/" in "".join(rows) else None
    assert module["in_use"](scope, snapshot) == expected
`, cli], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("discovery avoids unrelated Cargo probes and inventory reads each entry once", (t) => {
  const { workspace } = fixture(t);
  const result = spawnSync("python3", ["-c", String.raw`
import runpy, sys
from pathlib import Path
from unittest.mock import patch
module = runpy.run_path(sys.argv[1])
root = Path(sys.argv[2])
source = root / "src"
source.mkdir()
target = root / "example-target"
target.mkdir()
marker = target / ".rustc_info.json"
marker.touch()
file = target / "object"
file.write_bytes(b"object")
(target / "alias").hardlink_to(file)
(target / "external").symlink_to(source)
with patch.object(Path, "is_file", autospec=True, side_effect=Path.is_file) as probe:
    assert list(module["discover"]([str(root)])) == [target]
    assert [call.args[0] for call in probe.call_args_list] == [marker]
with patch.object(Path, "is_symlink", autospec=True, side_effect=Path.is_symlink) as probe:
    newest, size, locks = module["inventory"](target)
    probe.assert_not_called()
assert size == (file.stat().st_blocks + marker.stat().st_blocks) * 512
assert not locks
`, cli, workspace], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
