import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const heavy = fileURLToPath(new URL("../bin/heavy", import.meta.url));
const cargo = fileURLToPath(new URL("../bin/cargo", import.meta.url));

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), "heavy-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function start(home, args, env = {}) {
  const child = spawn(heavy, args, { env: { ...process.env, HEAVY_DIR: home, ...env } });
  child.errors = "";
  child.stderr.on("data", (data) => (child.errors += data));
  child.done = new Promise((done) => child.on("close", (code) => done(code)));
  return child;
}

async function until(condition) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "condition not reached in time");
    await new Promise((next) => setTimeout(next, 20));
  }
}

// Marks that it started, then runs until the file `go` exists.
const hold = (home, name) => ["sh", "-c", `touch ${home}/${name}; until [ -e ${home}/go ]; do sleep 0.05; done`];

test("a third command waits until one of two slots is free", async (t) => {
  const home = directory(t);
  const first = [start(home, hold(home, "a")), start(home, hold(home, "b"))];
  await until(() => existsSync(join(home, "a")) && existsSync(join(home, "b")));
  const third = start(home, ["touch", join(home, "c")]);
  await until(() => third.errors.includes("waiting for a free slot"));
  assert.equal(existsSync(join(home, "c")), false);
  writeFileSync(join(home, "go"), "");
  assert.deepEqual(await Promise.all([...first, third].map((child) => child.done)), [0, 0, 0]);
  assert.equal(existsSync(join(home, "c")), true);
});

test("a nested command needs no second slot, even with a cleared environment", (t) => {
  const home = directory(t);
  const result = spawnSync(heavy, ["env", "-i", `PATH=${process.env.PATH}`, `HEAVY_DIR=${home}`, heavy, "echo", "inner"], {
    env: { ...process.env, HEAVY_DIR: home, HEAVY_SLOTS: "1" }, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.stdout, "inner\n");
  assert.equal(result.status, 0);
});

test("only one GPU command runs at a time", async (t) => {
  const home = directory(t);
  const first = start(home, ["--gpu", ...hold(home, "a")]);
  await until(() => existsSync(join(home, "a")));
  const second = start(home, ["--gpu", "touch", join(home, "b")]);
  await until(() => second.errors.includes("waiting for a free slot"));
  assert.equal(existsSync(join(home, "b")), false);
  writeFileSync(join(home, "go"), "");
  assert.deepEqual(await Promise.all([first.done, second.done]), [0, 0]);
});

test("exit status, input and termination reach the command", async (t) => {
  const home = directory(t);
  const env = { ...process.env, HEAVY_DIR: home };
  assert.equal(spawnSync(heavy, ["sh", "-c", "exit 7"], { env }).status, 7);
  assert.equal(spawnSync(heavy, ["no-such-command"], { env }).status, 127);
  assert.equal(spawnSync(heavy, ["cat"], { env, input: "text", encoding: "utf8" }).stdout, "text");
  const child = start(home, ["sh", "-c", `trap 'touch ${home}/ended; exit 3' TERM; touch ${home}/up; while :; do sleep 0.05; done`]);
  await until(() => existsSync(join(home, "up")));
  child.kill("SIGTERM");
  assert.equal(await child.done, 3);
  assert.equal(existsSync(join(home, "ended")), true);
});

test("a slot is free again after its holder was killed", async (t) => {
  const home = directory(t);
  const child = start(home, hold(home, "a"), { HEAVY_SLOTS: "1" });
  await until(() => existsSync(join(home, "a")));
  child.kill("SIGKILL");
  const next = start(home, ["true"], { HEAVY_SLOTS: "1" });
  assert.equal(await next.done, 0);
  // The command itself outlives its killed wrapper: end it before the directory goes.
  writeFileSync(join(home, "go"), "");
  await child.done;
});

test("cargo takes a slot only for commands that compile", (t) => {
  const home = directory(t);
  const bin = join(home, "real");
  mkdirSync(bin);
  writeFileSync(join(bin, "cargo"), '#!/bin/sh\necho "$@"\n');
  chmodSync(join(bin, "cargo"), 0o755);
  const slots = join(home, "slots");
  const run = (...args) => spawnSync(cargo, args, {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HEAVY_DIR: slots }, encoding: "utf8",
  });
  for (const args of [["metadata"], ["run", "--release"], ["fmt", "--all"], ["--version"], ["--config", "build", "tree"]]) {
    assert.equal(run(...args).stdout, `${args.join(" ")}\n`);
    assert.equal(existsSync(slots), false, args.join(" "));
  }
  assert.equal(run("+nightly", "--color", "always", "test", "-p", "a b").stdout, "+nightly --color always test -p a b\n");
  assert.equal(existsSync(join(slots, "slot-1")), true);
});

test("a second GPU request leaves the other slot available for CPU work", async (t) => {
  const home = directory(t);
  const first = start(home, ["--gpu", ...hold(home, "a")]);
  await until(() => existsSync(join(home, "a")));
  const second = start(home, ["--gpu", "touch", join(home, "b")]);
  await until(() => second.errors.includes("waiting for a free slot"));
  const cpu = start(home, ["touch", join(home, "cpu")]);
  try {
    await until(() => existsSync(join(home, "cpu")) || cpu.errors.includes("waiting for a free slot"));
    assert.equal(existsSync(join(home, "cpu")), true);
    assert.equal(existsSync(join(home, "b")), false);
  } finally {
    writeFileSync(join(home, "go"), "");
    assert.deepEqual(await Promise.all([first.done, second.done, cpu.done]), [0, 0, 0]);
  }
});

test("a CPU holder can request the GPU while a GPU job waits for its slot", async (t) => {
  const home = directory(t);
  const env = { HEAVY_SLOTS: "1" };
  const first = start(home, ["sh", "-c", `${hold(home, "a")[2]}; exec "$1" --gpu true`, "sh", heavy], env);
  await until(() => existsSync(join(home, "a")));
  const second = start(home, ["--gpu", "true"], env);
  await until(() => second.errors.includes("waiting for a free slot"));
  writeFileSync(join(home, "go"), "");
  assert.deepEqual(await Promise.all([first.done, second.done]), [0, 0]);
});

test("cargo compiles through sccache where it is installed", (t) => {
  const home = directory(t);
  const bin = join(home, "real");
  const tools = join(home, "tools");
  mkdirSync(bin);
  mkdirSync(tools);
  writeFileSync(join(bin, "cargo"), '#!/bin/sh\necho "${RUSTC_WRAPPER-none} ${SCCACHE_CACHE_SIZE-none}"\n');
  chmodSync(join(bin, "cargo"), 0o755);
  writeFileSync(join(tools, "sccache"), "#!/bin/sh\n");
  chmodSync(join(tools, "sccache"), 0o755);
  const run = (path, extra = {}) => spawnSync(cargo, ["metadata"], {
    env: { PATH: `${path}:/usr/bin:/bin`, HEAVY_DIR: join(home, "slots"), ...extra }, encoding: "utf8",
  }).stdout;
  assert.equal(run(bin), "none none\n");
  assert.equal(run(`${bin}:${tools}`), `${join(tools, "sccache")} 30G\n`);
  assert.equal(run(`${bin}:${tools}`, { SCCACHE_CACHE_SIZE: "5G" }), `${join(tools, "sccache")} 5G\n`);
  assert.equal(run(`${bin}:${tools}`, { CARGO_COMPILE_CACHE: "off" }), "none none\n");
  assert.equal(run(`${bin}:${tools}`, { RUSTC_WRAPPER: "" }), " none\n");
  assert.equal(run(`${bin}:${tools}`, { CARGO_BUILD_RUSTC_WRAPPER: "other" }), "none none\n");
});
