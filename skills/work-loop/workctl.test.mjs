import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkState,
  classify,
  cloneKeepReason,
  codexReview,
  concatenatedJson,
  land,
  merge,
  mergePolicy,
  main,
  markdownSections,
  parseLand,
  parseTarget,
  parseWait,
  renderIssue,
  scanQuery,
  selectMergeMethod,
  unansweredBlockingCodexFindings,
  wait,
} from "./workctl.mjs";

test("CLI entry point follows symlinks while imports remain inert", () => {
  const directory = mkdtempSync(join(tmpdir(), "workctl-entry-"));
  const source = fileURLToPath(new URL("./workctl.mjs", import.meta.url));
  const link = join(directory, "workctl linked.mjs");
  const chainedLink = join(directory, "workctl.mjs");
  try {
    symlinkSync(source, link, "file");
    symlinkSync("workctl linked.mjs", chainedLink, "file");
    for (const entry of [source, link, chainedLink]) {
      for (const flags of [[], ["--preserve-symlinks-main"]]) {
        const result = spawnSync(process.execPath, [...flags, entry], {
          cwd: directory,
          encoding: "utf8",
          timeout: 10_000,
        });
        assert.equal(result.status, 1, `usage exit code for ${entry}: ${result.stderr}`);
        assert.equal(result.stdout, "");
        assert.match(JSON.parse(result.stderr).error, /^usage: workctl /);
      }
    }
    const importer = join(directory, "importer.mjs");
    writeFileSync(importer, 'import "./workctl.mjs";\n');
    for (const flags of [[], ["--preserve-symlinks"]]) {
      const result = spawnSync(process.execPath, [...flags, importer], {
        cwd: directory,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    }
    symlinkSync("cycle.mjs", join(directory, "cycle.mjs"), "file");
    for (const argument of [
      source,
      link,
      chainedLink,
      "definitely-not-a-file",
      join(importer, "child"),
      "cycle.mjs",
    ]) {
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", 'import "./workctl.mjs";', argument],
        { cwd: directory, encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("targets", () => {
  assert.deepEqual(parseTarget("ui#66"), {
    owner: "moritzbrantner",
    repo: "ui",
    number: 66,
  });
  for (const repo of ["mmorpg", "arpg", "zoo", "my-farm", "battle-royale", "raid-defense"]) {
    assert.equal(parseTarget(`${repo}#454`).owner, "moenarch-games");
  }
  assert.equal(parseTarget("moritzbrantner/zoo#1").owner, "moritzbrantner");
  assert.deepEqual(parseTarget("x/y#12"), { owner: "x", repo: "y", number: 12 });
  assert.deepEqual(parseTarget("https://github.com/x/y/pull/12"), {
    owner: "x",
    repo: "y",
    number: 12,
  });
  assert.deepEqual(parseTarget("https://github.com/x/y/issues/7"), {
    owner: "x",
    repo: "y",
    number: 7,
  });
});

function issueFixture(overrides = {}) {
  return {
    title: "Ship it",
    state: "OPEN",
    stateReason: null,
    labels: { nodes: [{ name: "needs-decision" }] },
    blockedBy: { nodes: [{ number: 3, state: "OPEN", repository: { nameWithOwner: "x/dep" } }] },
    closedByPullRequestsReferences: { nodes: [{ number: 9, state: "OPEN" }] },
    body: "Intro\n<!-- hidden -->\n<details><summary>Log</summary>\n\nline\nline\n</details>\n",
    comments: {
      totalCount: 3,
      nodes: [
        {
          author: { login: "a" },
          createdAt: "2026-10-01T10:00:00Z",
          isMinimized: false,
          body: "old",
        },
        {
          author: { login: "b" },
          createdAt: "2026-10-02T10:00:00Z",
          isMinimized: true,
          body: "spam",
        },
        { author: null, createdAt: "2026-10-03T10:00:00Z", isMinimized: false, body: "new" },
      ],
    },
    ...overrides,
  };
}

test("issue view condenses markup, hides minimized comments and lists dependencies", () => {
  const text = renderIssue("x/y#1", issueFixture());
  assert.match(text, /^x\/y#1 OPEN: Ship it\n/);
  assert.match(text, /labels: needs-decision \| blocked by: x\/dep#3 OPEN \| closing PRs: #9 OPEN/);
  assert.match(text, /\[Log: 5 lines hidden, --full shows them\]/);
  assert.doesNotMatch(text, /hidden -->|spam/);
  assert.match(text, /--- 2 comments \(1 minimized hidden\)/);
  assert.match(text, /@ghost 2026-10-03 10:00:\nnew/);
  assert.match(renderIssue("x/y#1", issueFixture(), { full: true }), /<details>/);
});

test("issue view --since shows only newer comments without the body", () => {
  const text = renderIssue("x/y#1", issueFixture(), { since: "2026-10-02T00:00:00Z" });
  assert.doesNotMatch(text, /Intro|old/);
  assert.match(text, /--- 1 comments \(1 minimized hidden, 1 before 2026-10-02T00:00:00Z hidden\)/);
});

test("long issue bodies print an outline and sections on request", () => {
  const body = `Preface\n\n## Alpha\n${"aaaa\n".repeat(3000)}### Alpha detail\nx\n## Beta\nbeta text\n`;
  const outline = renderIssue("x/y#1", issueFixture({ body }));
  assert.match(outline, /outline below/);
  assert.match(
    outline,
    /Preface\n\n {2}Alpha \(3003 lines\)\n {4}Alpha detail \(2 lines\)\n {2}Beta \(2 lines\)/,
  );
  assert.doesNotMatch(outline, /beta text/);
  const section = renderIssue("x/y#1", issueFixture({ body }), { sections: ["beta"] });
  assert.match(section, /## Beta\nbeta text/);
  assert.doesNotMatch(section, /Alpha/);
  assert.deepEqual(
    markdownSections("```\n# not a heading\n```\n# Real").map((s) => s.title),
    ["Real"],
  );
});

test("CI states", () => {
  assert.equal(checkState([], []).state, "green");
  assert.equal(checkState([{ name: "ci", status: "in_progress" }], []).state, "pending");
  assert.equal(
    checkState([{ name: "ci", status: "completed", conclusion: "failure" }], []).state,
    "failed",
  );
  assert.equal(
    checkState([{ name: "ci", status: "completed", conclusion: "neutral" }], []).state,
    "green",
  );
});

test("Codex review status reads the summary table", () => {
  const user = { login: "chatgpt-codex-connector[bot]", id: 199175422 };
  const completed = {
    user,
    body:
      "<!-- codex-pull-request-review-summary -->\n" +
      "| 📝 **Code Review** | ✅ **Completed** now | `ef9ecb8` | Manual |",
  };
  assert.deepEqual(codexReview([completed], "ef9ecb8b76ff"), {
    state: "complete",
    commit: "ef9ecb8",
  });
  assert.deepEqual(codexReview([completed], "aaaaaaaa"), {
    state: "stale",
    commit: "ef9ecb8",
  });
  assert.equal(codexReview([], "aaaaaaaa").state, "absent");
  assert.equal(
    codexReview([{ ...completed, body: completed.body.replace("Completed", "Running") }], "ef9ecb8")
      .state,
    "running",
  );
  assert.equal(
    codexReview([{ ...completed, body: completed.body.replace("`ef9ecb8`", "") }], "ef9ecb8").state,
    "unknown",
  );
  assert.equal(
    codexReview([{ ...completed, user: { login: "fake-codex-user", id: 123 } }], "ef9ecb8").state,
    "absent",
  );
});

test("only untriaged high-priority Codex comments block readiness", () => {
  const codex = { login: "chatgpt-codex-connector[bot]", id: 199175422 };
  const report = (id, priority) => ({
    id,
    in_reply_to_id: null,
    user: codex,
    body: `**![${priority} Badge](url) Defect**\nEvidence`,
  });
  const p0 = report(1, "P0");
  const p1 = report(2, "P1");
  const p2 = report(3, "P2");
  const p3 = report(4, "P3");
  assert.equal(unansweredBlockingCodexFindings([p0, p1, p2, p3]), 2);
  assert.equal(unansweredBlockingCodexFindings([p2, p3]), 0);
  assert.equal(
    unansweredBlockingCodexFindings([
      { ...p2, body: "**Possible regression**\nP1 mentioned in the explanation." },
    ]),
    0,
  );
  assert.equal(
    unansweredBlockingCodexFindings([
      p1,
      { id: 5, in_reply_to_id: 2, user: { login: "owner" }, author_association: "OWNER" },
    ]),
    0,
  );
  assert.equal(
    unansweredBlockingCodexFindings([
      p1,
      { id: 6, in_reply_to_id: 2, user: { login: "stranger" }, author_association: "NONE" },
    ]),
    1,
  );
  assert.equal(unansweredBlockingCodexFindings([{ ...p1, user: { login: "spoofed" } }]), 0);
});

test("PR classification", () => {
  const ready = {
    pr: {
      state: "open",
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
    },
    checks: { state: "green", failed: [], pending: [] },
    review: { state: "complete" },
    blockingFindings: 0,
  };

  assert.equal(classify(ready).state, "ready");
  for (const review of [{ state: "absent" }, { state: "running" }, { state: "stale" }]) {
    assert.equal(classify({ ...ready, review }).state, "ready");
  }
  assert.equal(
    classify({
      ...ready,
      checks: { state: "pending", failed: [], pending: ["ci"] },
    }).state,
    "waiting",
  );
  assert.equal(classify({ ...ready, blockingFindings: 1 }).state, "broken");
  assert.equal(
    classify({
      ...ready,
      pr: { ...ready.pr, mergeable: false, mergeable_state: "dirty" },
    }).state,
    "broken",
  );
  assert.equal(
    classify({
      ...ready,
      pr: { ...ready.pr, mergeable: true, mergeable_state: "blocked" },
    }).state,
    "waiting",
  );
  assert.deepEqual(
    classify({
      ...ready,
      pr: { ...ready.pr, base: { ref: "agent/parent" } },
      defaultBranch: "main",
    }),
    {
      state: "waiting",
      reasons: ["base agent/parent is not default branch main"],
    },
  );
});

test("Codex-gated repos wait for a completed review of the current head", () => {
  const codex = { login: "chatgpt-codex-connector[bot]", id: 199175422 };
  const head = "3e9fefe46934df230a94155d3f6321a2b9c02bfd";
  const summary = (status, sha) => ({
    user: codex,
    body:
      "<!-- codex-pull-request-review-summary -->\n" +
      `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","status":"${status}"},"security_review":{"commit_sha":null,"status":null}} -->\n` +
      "| 📝 **Code Review** | 🔄 **Running** since now | `3e9fefe` | Manual request |",
  });
  const old = "a93ac4f6e6a93ac4f6e6a93ac4f6e6a93ac4f6e6";
  const reviews = {
    absent: codexReview([], head),
    running: codexReview([summary("running", head)], head),
    complete: codexReview([summary("completed", head)], head),
    stale: codexReview([summary("completed", old)], head),
  };
  assert.deepEqual(
    Object.fromEntries(Object.entries(reviews).map(([key, value]) => [key, value.state])),
    { absent: "absent", running: "running", complete: "complete", stale: "stale" },
  );

  const ready = {
    repo: "truth-core",
    pr: { state: "open", draft: false, mergeable: true, mergeable_state: "clean" },
    checks: { state: "green", failed: [], pending: [] },
    blockingFindings: 0,
  };
  assert.deepEqual(classify({ ...ready, review: reviews.complete }), {
    state: "ready",
    reasons: [],
  });
  for (const name of ["absent", "running", "stale"]) {
    assert.deepEqual(classify({ ...ready, review: reviews[name] }), {
      state: "waiting",
      reasons: [`Codex review ${name} for current head`],
    });
    assert.equal(classify({ ...ready, repo: "dotfiles", review: reviews[name] }).state, "ready");
  }
  assert.equal(
    classify({ ...ready, review: reviews.complete, blockingFindings: 1 }).state,
    "broken",
  );
});

test("land does not hand a Codex-gated PR to auto-merge or the queue before review", async () => {
  for (const policy of [{ autoMerge: true }, { queue: true }]) {
    const gh = landGh({});
    const status = landStatus({
      repo: "truth-core",
      review: { state: "running" },
      state: "waiting",
      reasons: ["Codex review running for current head"],
    });
    const result = await land(parseLand(["truth-core#5"]), landDepsFor(gh, { status, policy }));
    assert.equal(result.exitCode, 0);
    assert.equal(result.state, "waiting");
    assert.equal(result.merged, false);
    assert.equal(merges(gh).length, 0);
  }
});

test("Renovate PRs skip review and all PRs retain CI and defect gates", () => {
  const pr = {
    state: "open",
    draft: false,
    user: { login: "renovate[bot]", type: "Bot" },
    mergeable: true,
    mergeable_state: "clean",
  };
  const ready = {
    pr,
    checks: { state: "green", failed: [], pending: [] },
    review: { state: "absent" },
    blockingFindings: 0,
  };

  assert.deepEqual(classify(ready), { state: "ready", reasons: [] });
  for (const user of [
    { login: "owner", type: "User" },
    { login: "dependabot[bot]", type: "Bot" },
    { login: "renovate[bot]", type: "User" },
  ]) {
    assert.equal(classify({ ...ready, pr: { ...pr, user } }).state, "ready");
  }
  assert.equal(
    classify({ ...ready, checks: { state: "pending", failed: [], pending: ["ci"] } }).state,
    "waiting",
  );
  assert.equal(
    classify({ ...ready, checks: { state: "failed", failed: ["ci"], pending: [] } }).state,
    "broken",
  );
  assert.equal(classify({ ...ready, blockingFindings: 1 }).state, "broken");
  assert.equal(
    classify({ ...ready, pr: { ...pr, mergeable: false, mergeable_state: "dirty" } }).state,
    "broken",
  );
});

test("merge method follows repository settings", () => {
  assert.equal(
    selectMergeMethod({
      allow_merge_commit: true,
      allow_squash_merge: true,
      allow_rebase_merge: true,
    }),
    "--merge",
  );
  assert.equal(
    selectMergeMethod({
      allow_merge_commit: false,
      allow_squash_merge: true,
      allow_rebase_merge: true,
    }),
    "--squash",
  );
  assert.equal(
    selectMergeMethod({
      allow_merge_commit: false,
      allow_squash_merge: false,
      allow_rebase_merge: true,
    }),
    "--rebase",
  );
  assert.equal(
    selectMergeMethod(
      {
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      },
      [{ type: "required_linear_history" }],
    ),
    "--squash",
  );
  assert.equal(
    selectMergeMethod(
      {
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      },
      [],
      { required_linear_history: { enabled: true } },
    ),
    "--squash",
  );
  assert.equal(
    selectMergeMethod(
      {
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      },
      [
        {
          type: "pull_request",
          parameters: { allowed_merge_methods: ["rebase"] },
        },
      ],
    ),
    "--rebase",
  );
});

test("merge queue keeps the head branch", () => {
  assert.deepEqual(
    mergePolicy(
      {
        allow_merge_commit: true,
        allow_squash_merge: true,
        allow_rebase_merge: true,
      },
      [{ type: "merge_queue" }],
    ),
    { method: "--merge", deleteBranch: false, queue: true, autoMerge: false },
  );
});

test("scan can be scoped to one repository", () => {
  assert.equal(scanQuery("o"), "is:pr is:open user:o sort:updated-desc");
  assert.equal(
    scanQuery(),
    "is:pr is:open user:moritzbrantner user:moenarch-games sort:updated-desc",
  );
  assert.equal(scanQuery(undefined, "r"), "is:pr is:open repo:moritzbrantner/r sort:updated-desc");
  assert.equal(
    scanQuery(undefined, "zoo"),
    "is:pr is:open repo:moenarch-games/zoo sort:updated-desc",
  );
  assert.equal(scanQuery("o", "x/r"), "is:pr is:open repo:x/r sort:updated-desc");
  for (const argv of [
    ["scan", "--repo"],
    ["scan", "a/b/c"],
    ["scan", "r#1"],
    ["scan", ""],
    ["scan", "a", "b"],
  ]) {
    assert.throws(() => main(argv), /usage: workctl scan/);
  }
});

test("scan groups open PRs and leaves stacked PRs waiting without inspecting their gates", () => {
  const directory = mkdtempSync(join(tmpdir(), "workctl-scan-"));
  const executable = join(directory, "gh.mjs");
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const fixture = JSON.parse(process.env.WORKCTL_FIXTURE);
const endpoint = process.argv[3];
const fields = process.argv.slice(4).filter((arg, index, all) => all[index - 1] === "-f");
let value;
if (endpoint === "graphql") {
  const query = fields.find((field) => field.startsWith("query=")) ?? "";
  if (query.includes("search(")) {
    const q = fields.find((field) => field.startsWith("q="));
    if (q !== "q=is:pr is:open user:moritzbrantner user:moenarch-games sort:updated-desc") throw new Error(q);
    value = fixture.graphqlSearch;
  } else {
    const ids = fields.filter((field) => field.startsWith("ids[]=")).map((field) => field.slice(6));
    value = { data: { nodes: ids.map((id) => fixture.graphqlNodes[id]) } };
  }
} else {
  value = fixture[endpoint];
}
if (value === undefined) throw new Error("Unexpected endpoint: " + endpoint);
process.stdout.write(JSON.stringify(value));
`,
    { mode: 0o755 },
  );
  const codex = { login: "chatgpt-codex-connector[bot]", id: 199175422 };
  const codexActor = { __typename: "Bot", login: "chatgpt-codex-connector", databaseId: 199175422 };
  const repository = {
    name: "dotfiles",
    owner: { login: "moritzbrantner" },
    defaultBranchRef: { name: "main" },
  };
  const node = (number, head, overrides = {}) => ({
    number,
    state: "OPEN",
    isDraft: false,
    headRefOid: head,
    baseRefName: "main",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    author: { __typename: "User", login: "owner", databaseId: 1 },
    repository,
    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    comments: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    ...overrides,
  });
  const thread = (id, body) => ({
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: [
        { databaseId: id, body, authorAssociation: "NONE", replyTo: null, author: codexActor },
      ],
    },
  });
  const fixture = {
    graphqlSearch: {
      data: {
        search: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: ["PR21", "PR22", "PR23", "PR24", "PR25"].map((id) => ({ id })),
        },
      },
    },
    graphqlNodes: {
      // Truncated comments force the REST fallback for #21.
      PR21: node(21, "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
        comments: { pageInfo: { hasNextPage: true }, nodes: [] },
      }),
      PR22: node(22, "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", { baseRefName: "agent/parent" }),
      PR23: node(23, "3333333ccccccccccccccccccccccccccccccccc", {
        author: { __typename: "Bot", login: "renovate", databaseId: 2 },
      }),
      PR24: node(24, "4444444ddddddddddddddddddddddddddddddddd", {
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "ci",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                      },
                      { __typename: "StatusContext", context: "legacy", state: "SUCCESS" },
                    ],
                  },
                },
              },
            },
          ],
        },
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [thread(88, "**[P2] Advisory finding**")],
        },
      }),
      PR25: node(25, "5555555eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", {
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [thread(89, "**[P1] Blocking finding**")],
        },
      }),
    },
    "repos/moritzbrantner/dotfiles": { default_branch: "main" },
    "repos/moritzbrantner/dotfiles/pulls/21": {
      state: "open",
      draft: false,
      head: { sha: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      base: { ref: "main" },
      mergeable: true,
      mergeable_state: "clean",
    },
    "repos/moritzbrantner/dotfiles/commits/1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/check-runs?filter=latest&per_page=100":
      [{ check_runs: [] }],
    "repos/moritzbrantner/dotfiles/commits/1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/status?per_page=100":
      [{ statuses: [] }],
    "repos/moritzbrantner/dotfiles/issues/21/comments?per_page=100": [
      [
        {
          user: codex,
          body:
            "<!-- codex-pull-request-review-summary -->\n" +
            "| Code Review | Completed | `1111111` | Automatic |",
        },
      ],
    ],
    "repos/moritzbrantner/dotfiles/pulls/21/comments?per_page=100": [[]],
  };
  const source = fileURLToPath(new URL("./workctl.mjs", import.meta.url));
  try {
    const result = spawnSync(process.execPath, [source, "scan"], {
      encoding: "utf8",
      env: {
        ...process.env,
        WORKCTL_GH: executable,
        WORKCTL_FIXTURE: JSON.stringify(fixture),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.summary, { total: 5, ready: 3, broken: 1, waiting: 1 });
    assert.equal(output.ready[0].pr, "moritzbrantner/dotfiles#21");
    assert.equal(
      output.ready.find((item) => item.pr === "moritzbrantner/dotfiles#23")?.review,
      "skipped",
    );
    assert.equal(
      output.ready.find((item) => item.pr === "moritzbrantner/dotfiles#24")?.review,
      "absent",
    );
    assert.match(output.broken[0].reasons[0], /unanswered high-priority Codex finding/);
    assert.deepEqual(output.waiting[0].reasons, ["base agent/parent is not default branch main"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function fakeGh(responses, { base = "main", protection = null, rules = [] } = {}) {
  const calls = [];
  return {
    calls,
    run: (args) => {
      calls.push(args);
      if (args[0] === "api" && /\/pulls\/\d+$/.test(args[1])) {
        return ok({ base: { ref: base } });
      }
      if (args[0] === "api" && args[1].includes("/rules/branches/")) {
        return ok([rules]);
      }
      if (args[0] === "api" && args[1].endsWith("/protection")) {
        return protection ?? { status: 1, stdout: "", stderr: "gh: Branch not protected (HTTP 404)" };
      }
      const next = responses.shift();
      return typeof next === "function" ? next(args) : next;
    },
  };
}

const ok = (value) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const clock = () => {
  let time = 0;
  return { now: () => time, pause: async (ms) => void (time += ms) };
};

test("wait parses targets and rejects malformed input", () => {
  assert.deepEqual(parseWait(["pr", "zoo#12", "--timeout", "90"]), {
    kind: "pr",
    timeoutMs: 90_000,
    owner: "moenarch-games",
    repo: "zoo",
    number: 12,
    target: "zoo#12",
  });
  assert.equal(parseWait(["run", "acme/zoo", "123"]).owner, "acme");
  assert.equal(parseWait(["pid", "42"]).pid, 42);
  assert.equal(parseWait(["file", "/tmp/x", "--contains", "done"]).contains, "done");
  for (const bad of [
    ["pr"],
    ["pid", "x"],
    ["run", "zoo", "abc"],
    ["file", "a", "--timeout", "0"],
    ["nope", "x"],
  ]) {
    assert.throws(() => parseWait(bad), /usage: workctl wait/);
  }
});

test("wait pr blocks on pending required checks, then reports red with exit 1", async () => {
  const gh = fakeGh([
    ok([{ name: "merge-ready", bucket: "pending" }]),
    ok([{ name: "merge-ready", bucket: "pending" }]),
    ok([{ name: "merge-ready", bucket: "fail" }]),
  ]);
  const result = await wait(parseWait(["pr", "zoo#7"]), { run: gh.run, ...clock() });
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, "red");
  assert.deepEqual(result.failing, ["merge-ready"]);
  assert.deepEqual(gh.calls[0], [
    "pr",
    "checks",
    "7",
    "-R",
    "moenarch-games/zoo",
    "--required",
    "--json",
    "name,bucket",
  ]);
});

test("wait pr falls back to all checks when none are required and goes green", async () => {
  const gh = fakeGh([
    { status: 1, stdout: "", stderr: "no required checks reported on the 'x' branch" },
    ok([
      { name: "ci", bucket: "pass" },
      { name: "lint", bucket: "skipping" },
    ]),
  ]);
  const result = await wait(parseWait(["pr", "zoo#7"]), { run: gh.run, ...clock() });
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "green");
});

test("wait pr does not report green until every configured required context appears", async () => {
  const passing = [{ name: "corpus-and-lean", bucket: "pass" }];
  const gh = fakeGh([
    ok(passing),
    ok([...passing, { name: "comparator", bucket: "pending" }]),
    ok([...passing, { name: "comparator", bucket: "pass" }]),
  ], {
    base: "release/next",
    protection: ok({ required_status_checks: { contexts: ["corpus-and-lean"] } }),
    rules: [{
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "comparator" }] },
    }],
  });
  const result = await wait(parseWait(["pr", "zoo#7"]), { run: gh.run, ...clock() });
  assert.equal(result.state, "green");
  assert.ok(result.waitedSeconds > 0);
  assert.deepEqual(result.checks, { "corpus-and-lean": "pass", comparator: "pass" });
  assert.ok(gh.calls.some((args) => args[1]?.includes("release%2Fnext/protection")));
});

test("wait pr never falls back to unrelated checks when required contexts have not appeared", async () => {
  const noChecks = () => ok([]);
  const gh = fakeGh(Array.from({ length: 10 }, noChecks), {
    protection: ok({ required_status_checks: { checks: [{ context: "merge-ready", app_id: 1 }] } }),
  });
  const result = await wait(parseWait(["pr", "zoo#7", "--timeout", "3"]), {
    run: gh.run,
    ...clock(),
  });
  assert.deepEqual([result.exitCode, result.state], [2, "timeout"]);
  assert.ok(gh.calls.filter((args) => args[0] === "pr" && args[1] === "checks")
    .every((args) => args.includes("--required")));
});

test("wait pr allChecks still requires the configured check to be reported as required", async () => {
  const gh = fakeGh([
    ok([{ name: "ci", bucket: "pass" }]),
    ok([]),
    ok([{ name: "ci", bucket: "pass" }]),
    ok([{ name: "ci", bucket: "pass" }]),
  ], {
    rules: [{
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "ci", integration_id: 1 }] },
    }],
  });
  const result = await wait({ ...parseWait(["pr", "zoo#7"]), allChecks: true }, {
    run: gh.run,
    ...clock(),
  });
  assert.equal(result.state, "green");
  assert.ok(result.waitedSeconds > 0);
});

test("wait pr fails closed when branch protection cannot be read", async () => {
  const gh = fakeGh([ok([{ name: "ci", bucket: "pass" }])], {
    protection: { status: 1, stdout: "", stderr: "gh: Resource not accessible (HTTP 403)" },
  });
  await assert.rejects(wait(parseWait(["pr", "zoo#7"]), { run: gh.run, ...clock() }),
    /Resource not accessible/);
});

test("wait pr with allChecks reads every check, not only required ones", async () => {
  const gh = fakeGh([ok([{ name: "comparator", bucket: "fail" }])]);
  const spec = { ...parseWait(["pr", "zoo#7"]), allChecks: true };
  const result = await wait(spec, { run: gh.run, ...clock() });
  assert.deepEqual([result.exitCode, result.failing], [1, ["comparator"]]);
  assert.ok(!gh.calls[0].includes("--required"));
});

test("wait pr times out with exit 2", async () => {
  const pending = () => ok([{ name: "ci", bucket: "pending" }]);
  const gh = { run: pending };
  const result = await wait(parseWait(["pr", "zoo#7", "--timeout", "30"]), {
    run: gh.run,
    ...clock(),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(result.state, "timeout");
});

test("wait run follows gh run view until completed", async () => {
  const gh = fakeGh([
    ok({ status: "in_progress", conclusion: "", name: "CI", url: "u" }),
    ok({ status: "completed", conclusion: "success", name: "CI", url: "u" }),
  ]);
  const result = await wait(parseWait(["run", "zoo", "99"]), { run: gh.run, ...clock() });
  assert.equal(result.exitCode, 0);
  assert.equal(result.conclusion, "success");
  assert.deepEqual(gh.calls[0].slice(0, 5), ["run", "view", "99", "-R", "moenarch-games/zoo"]);
});

test("wait pid and file poll local state", async () => {
  let alive = 2;
  const pid = await wait(parseWait(["pid", "123"]), { alive: () => alive-- > 0, ...clock() });
  assert.deepEqual([pid.exitCode, pid.state], [0, "exited"]);

  let content = "building";
  const read = () => {
    const current = content;
    content = "build finished";
    return current;
  };
  const file = await wait(parseWait(["file", "log", "--contains", "finished"]), {
    read,
    ...clock(),
  });
  assert.deepEqual([file.exitCode, file.state], [0, "matched"]);

  const missing = await wait(parseWait(["file", "log", "--timeout", "3"]), {
    read: () => {
      throw new Error("ENOENT");
    },
    ...clock(),
  });
  assert.equal(missing.exitCode, 2);
});

test("wait pid exits for a real process without matching itself", () => {
  const child = spawnSync(process.execPath, ["-e", "1"]);
  assert.equal(child.status, 0);
  const source = fileURLToPath(new URL("./workctl.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [source, "wait", "pid", String(child.pid), "--timeout", "5"],
    {
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).state, "exited");
});

function landStatus(overrides = {}) {
  return {
    owner: "moenarch-games",
    repo: "mmorpg",
    number: 5,
    target: "moenarch-games/mmorpg#5",
    head: "abc123",
    pr: {
      state: "open",
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
      base: { ref: "main" },
    },
    checks: { state: "green", failed: [], pending: [] },
    review: { state: "absent" },
    blockingFindings: 0,
    state: "ready",
    reasons: [],
    ...overrides,
  };
}

/** Fake gh for land/merge: tracks one PR; `onMerge`/`onEnqueue` mutate it like GitHub would. */
function landGh(pr, {
  onMerge = () => {}, onEnqueue = () => {}, onUpdate = () => {}, removal, runs = [],
} = {}) {
  const state = {
    id: "PR_1",
    state: "OPEN",
    merged: false,
    isInMergeQueue: false,
    headRefName: "agent/x",
    headRefOid: "abc123",
    autoMergeRequest: null,
    ...pr,
  };
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (args[0] === "pr" && args[1] === "merge") onMerge(state, args);
    else if (query.includes("enqueuePullRequest")) onEnqueue(state, args);
    else if (args[0] === "api" && args[1].endsWith("/update-branch")) onUpdate(state, args);
    else if (args[0] === "run" && args[1] === "list") return ok(runs);
    else if (query.includes("RemovedFromMergeQueueEvent"))
      return ok({
        data: { repository: { pullRequest: { timelineItems: { nodes: [removal] } } } },
      });
    else if (query.includes("pullRequest(number"))
      return ok({ data: { repository: { pullRequest: { ...state } } } });
    return ok({});
  };
  return { state, calls, run };
}

function landFs(paths) {
  const present = new Set(paths);
  return {
    present,
    exists: (path) => present.has(path),
    remove: (path) => {
      for (const entry of [...present])
        if (entry === path || entry.startsWith(`${path}/`)) present.delete(entry);
    },
  };
}

function landDepsFor(
  gh,
  {
    status = landStatus(),
    policy = {},
    checks = { exitCode: 0, state: "green" },
    git,
    fs = landFs([]),
    ...extra
  } = {},
) {
  return {
    cloneRoot: "/",
    realPath: resolve,
    run: gh.run,
    pause: async () => {},
    now: () => 0,
    inspect: () => status,
    policy: () => ({
      method: "--squash",
      deleteBranch: false,
      queue: false,
      autoMerge: false,
      ...policy,
    }),
    waitChecks: async () => checks,
    cwd: () => "/elsewhere",
    chdir: () => assert.fail("land changed directory although cwd was outside the clone"),
    git: git ?? (() => ({ status: 1, stdout: "" })),
    exists: fs.exists,
    remove: fs.remove,
    ...extra,
  };
}

const merges = (gh) => gh.calls.filter((args) => args[0] === "pr" && args[1] === "merge");

test("land parses its options", () => {
  assert.deepEqual(parseLand(["mmorpg#5", "--clone", "/c", "--wait-merged", "60"]), {
    owner: "moenarch-games",
    repo: "mmorpg",
    number: 5,
    target: "mmorpg#5",
    clone: "/c",
    cleanupOnly: false,
    timeoutMs: 3600_000,
    waitMergedMs: 60_000,
    waitReviewMs: 0,
  });
  assert.equal(parseLand(["a#1", "--wait-review"]).waitReviewMs, 7200_000);
  assert.equal(parseLand(["a#1", "--wait-review", "600", "--clone", "/c"]).waitReviewMs, 600_000);
  assert.equal(parseLand(["a#1", "--wait-review", "--clone", "/c"]).clone, "/c");
  for (const bad of [
    [],
    ["a#1", "b#2"],
    ["a#1", "--cleanup-only"],
    ["a#1", "--timeout", "0"],
    ["a#1", "--wait-review", "0"],
    ["a#1", "--x"],
  ]) {
    assert.throws(() => parseLand(bad), /usage: workctl land/);
  }
});

/** Statuses a Codex-gated PR moves through while land --wait-review polls `inspect`. */
function reviewSequence(...reviews) {
  const statuses = reviews.map(([review, extra = {}]) =>
    landStatus({
      repo: "truth-core",
      owner: "moritzbrantner",
      target: "moritzbrantner/truth-core#5",
      review: { state: review },
      state: review === "complete" ? "ready" : "waiting",
      ...extra,
    }),
  );
  let index = 0;
  return () => statuses[Math.min(index++, statuses.length - 1)];
}

const reviewComments = (gh) => gh.calls.filter((args) => args[0] === "pr" && args[1] === "comment");

test("land --wait-review waits for the Codex review of the current head, then merges", async () => {
  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const time = clock();
  const inspect = reviewSequence(["absent"], ["running"], ["running"], ["complete"]);
  const result = await land(
    parseLand(["truth-core#5", "--wait-review"]),
    landDepsFor(gh, { inspect, ...time }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "merged");
  assert.deepEqual(result.reviewWait, { waitedSeconds: 285, requested: true });
  // The absent review was requested at once, not after the one-hour stuck timer.
  assert.equal(reviewComments(gh).length, 1);
  assert.equal(merges(gh).length, 1);
});

test("land --wait-review re-requests a stuck review once, then keeps waiting", async () => {
  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const time = clock();
  const stuck = Array.from({ length: 20 }, () => ["running"]);
  const inspect = reviewSequence(...stuck, ["complete"]);
  const result = await land(
    parseLand(["truth-core#5", "--wait-review"]),
    landDepsFor(gh, { inspect, ...time }),
  );
  assert.equal(result.state, "merged");
  assert.equal(result.reviewWait.requested, true);
  assert.deepEqual(reviewComments(gh), [
    ["pr", "comment", "5", "-R", "moritzbrantner/truth-core", "--body", "@codex review"],
  ]);
});

test("land --wait-review stops as broken on blocking findings and times out with exit 2", async () => {
  const gh = landGh({});
  const inspect = reviewSequence(["running"], ["complete", { blockingFindings: 1 }]);
  const broken = await land(
    parseLand(["truth-core#5", "--wait-review"]),
    landDepsFor(gh, { inspect, ...clock() }),
  );
  assert.equal(broken.exitCode, 1);
  assert.equal(broken.state, "broken");
  assert.equal(broken.blockingFindings, 1);
  assert.equal(broken.merged, false);
  assert.equal(merges(gh).length, 0);

  const timedOut = await land(
    parseLand(["truth-core#5", "--wait-review", "600"]),
    landDepsFor(gh, { inspect: reviewSequence(["running"]), ...clock() }),
  );
  assert.deepEqual([timedOut.exitCode, timedOut.state, timedOut.merged], [2, "timeout", false]);
  assert.equal(merges(gh).length, 0);
});

test("land never deletes a clone outside the agent-work root and warns about it", async () => {
  const gh = landGh({ merged: true, state: "MERGED" });
  const fs = landFs(["/home/u/moritzbrantner/x", "/home/u/moritzbrantner/x/target"]);
  const out = { "symbolic-ref": "agent/x", status: "", "rev-list": "0" };
  const git = (cwd, args) => ({ status: 0, stdout: args[0] === "rev-parse" ? cwd : out[args[0]] });
  for (const clone of ["/home/u/moritzbrantner/x", "/home/u/.cache/agent-work"]) {
    const result = await land(
      parseLand(["dotfiles#5", "--clone", clone, "--cleanup-only"]),
      landDepsFor(gh, { fs, git, cloneRoot: "/home/u/.cache/agent-work" }),
    );
    assert.equal(result.state, "merged");
    assert.deepEqual(result.clone, { path: clone, kept: "outside /home/u/.cache/agent-work" });
    assert.match(result.warning, /is not under \/home\/u\/\.cache\/agent-work/);
  }
  assert.equal(fs.present.size, 2);
});

test("land enqueues on a merge-queue repo and retries via GraphQL when gh leaves it un-queued", async () => {
  const gh = landGh({}, { onEnqueue: (pr) => void (pr.isInMergeQueue = true) });
  const fs = landFs(["/c", "/c/target", "/c/target/debug"]);
  const result = await land(
    parseLand(["mmorpg#5", "--clone", "/c"]),
    landDepsFor(gh, { policy: { queue: true }, fs }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "queued");
  assert.equal(result.merged, false);
  assert.deepEqual(result.clone, { path: "/c", removed: "target" });
  assert.deepEqual([...fs.present], ["/c"]);
  assert.deepEqual(merges(gh)[0], [
    "pr",
    "merge",
    "5",
    "-R",
    "moenarch-games/mmorpg",
    "--match-head-commit",
    "abc123",
  ]);
  assert.ok(gh.calls.some((args) => args.includes("id=PR_1") && args.includes("head=abc123")));
});

test("land exits 1 when the merge queue never accepts the PR, keeping target", async () => {
  const gh = landGh({});
  const fs = landFs(["/c", "/c/target"]);
  const result = await land(
    parseLand(["mmorpg#5", "--clone", "/c"]),
    landDepsFor(gh, { policy: { queue: true }, fs }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, "not-queued");
  assert.equal(result.clone, undefined);
  assert.ok(fs.present.has("/c/target"));
});

/** Deps for a queue land under `--wait-merged`; `onPoll(pr, ms)` runs once per 30 s poll. */
function queueWaitDeps(gh, fs, onPoll = () => {}) {
  let clock = 0;
  return landDepsFor(gh, {
    policy: { queue: true },
    fs,
    now: () => clock,
    pause: async (ms) => {
      clock += ms;
      onPoll(gh.state, clock);
    },
  });
}

const QUEUED_WAIT_ARGS = ["mmorpg#5", "--clone", "/c", "--wait-merged", "3000"];
const enqueueOnMerge = (pr) => void (pr.isInMergeQueue = true);

test("land reports a PR ejected from the queue while waiting and keeps the clone", async () => {
  const gh = landGh(
    {},
    {
      onMerge: enqueueOnMerge,
      removal: { reason: "failed_checks", beforeCommit: { oid: "mergegroup1" } },
      runs: [
        { databaseId: 41, url: "https://example.test/runs/41", conclusion: "success" },
        { databaseId: 42, url: "https://example.test/runs/42", conclusion: "failure" },
      ],
    },
  );
  const fs = landFs(["/c", "/c/target"]);
  const result = await land(
    parseLand(QUEUED_WAIT_ARGS),
    queueWaitDeps(gh, fs, (pr, clock) => {
      if (clock >= 300_000) pr.isInMergeQueue = false;
    }),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, "ejected");
  assert.equal(result.merged, false);
  assert.equal(result.reason, "removed from the merge queue: failed_checks");
  assert.equal(result.runId, 42);
  assert.equal(result.runUrl, "https://example.test/runs/42");
  assert.equal(result.clone, undefined);
  assert.deepEqual([...fs.present], ["/c", "/c/target"]);
  assert.equal(merges(gh).length, 1, "ejection must not re-enqueue");
  const runList = gh.calls.find((args) => args[0] === "run" && args[1] === "list");
  assert.deepEqual(runList.slice(4, 8), ["--commit", "mergegroup1", "--event", "merge_group"]);
});

test("land still reports an ejection when the merge-group run cannot be found", async () => {
  const gh = landGh({}, { onMerge: enqueueOnMerge });
  const fs = landFs(["/c"]);
  const result = await land(
    parseLand(QUEUED_WAIT_ARGS),
    queueWaitDeps(gh, fs, (pr) => void (pr.isInMergeQueue = false)),
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.state, "ejected");
  assert.equal(result.reason, "removed from the merge queue");
  assert.equal(result.runId, undefined);
});

test("land still reports merged when a queued PR merges while waiting", async () => {
  const gh = landGh({}, { onMerge: enqueueOnMerge });
  const fs = landFs(["/c", "/c/target"]);
  const result = await land(
    parseLand(QUEUED_WAIT_ARGS),
    queueWaitDeps(gh, fs, (pr, clock) => {
      if (clock >= 120_000) Object.assign(pr, { isInMergeQueue: false, merged: true });
    }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "merged");
  assert.equal(result.merged, true);
});

test("land does not misread a PR briefly out of the queue during the grace period", async () => {
  // Out of the queue on the first polls, back in by the second, then merged: never ejected.
  const gh = landGh({}, { onMerge: enqueueOnMerge });
  const fs = landFs(["/c"]);
  const result = await land(
    parseLand(QUEUED_WAIT_ARGS),
    queueWaitDeps(gh, fs, (pr, clock) => {
      if (clock < 60_000) pr.isInMergeQueue = false;
      else if (clock < 150_000) pr.isInMergeQueue = true;
      else Object.assign(pr, { isInMergeQueue: false, merged: true });
    }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "merged");
});

test("land without --wait-merged reports queued even when the PR leaves the queue", async () => {
  const gh = landGh({}, { onMerge: enqueueOnMerge });
  const result = await land(
    parseLand(["mmorpg#5", "--clone", "/c"]),
    landDepsFor(gh, { policy: { queue: true }, fs: landFs(["/c"]) }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "queued");
});

test("land does not treat auto-merge as a queue ejection while waiting", async () => {
  const gh = landGh(
    {},
    { onMerge: (pr) => void (pr.autoMergeRequest = { enabledAt: "2026-11-09T00:00:00Z" }) },
  );
  let clock = 0;
  const result = await land(
    parseLand(["dotfiles#5", "--clone", "/c", "--wait-merged", "120"]),
    landDepsFor(gh, {
      policy: { autoMerge: true },
      fs: landFs(["/c"]),
      now: () => clock,
      pause: async (ms) => void (clock += ms),
    }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "auto-merge");
});

test("land stops on red checks without merging", async () => {
  const gh = landGh({});
  const checks = {
    exitCode: 1,
    kind: "pr",
    target: "x",
    state: "red",
    failing: ["ci"],
    waitedSeconds: 3,
  };
  const result = await land(parseLand(["mmorpg#5"]), landDepsFor(gh, { checks }));
  assert.deepEqual(result, {
    exitCode: 1,
    pr: "moenarch-games/mmorpg#5",
    state: "red",
    failing: ["ci"],
    waitedSeconds: 3,
    merged: false,
  });
  assert.equal(merges(gh).length, 0);
});

function behindStatus(overrides = {}) {
  return landStatus({
    pr: { ...landStatus().pr, mergeable_state: "behind" },
    state: "waiting",
    reasons: ["mergeability behind"],
    ...overrides,
  });
}

const branchUpdates = (gh) => gh.calls.filter(
  (args) => args[0] === "api" && args[1].endsWith("/update-branch"),
);

test("land updates a behind branch by expected SHA, waits for its new head and rechecks CI", async () => {
  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const waitedHeads = [];
  const result = await land(parseLand(["mmorpg#5"]), landDepsFor(gh, {
    inspect: () => gh.state.headRefOid === "abc123"
      ? behindStatus()
      : landStatus({ head: gh.state.headRefOid }),
    pause: async () => { gh.state.headRefOid = "def456"; },
    waitChecks: async () => {
      waitedHeads.push(gh.state.headRefOid);
      return { exitCode: 0, state: "green" };
    },
  }));
  assert.equal(result.merged, true);
  assert.deepEqual(waitedHeads, ["abc123", "def456"]);
  assert.deepEqual(branchUpdates(gh), [[
    "api", "repos/moenarch-games/mmorpg/pulls/5/update-branch",
    "--method", "PUT", "-f", "expected_head_sha=abc123",
  ]]);
  assert.equal(merges(gh)[0].at(-1), "def456");
});

test("land stops if the updated head fails CI", async () => {
  const gh = landGh({}, { onUpdate: (pr) => void (pr.headRefOid = "def456") });
  const waits = recordedChecks(
    { exitCode: 0, state: "green" },
    { exitCode: 1, state: "red", failing: ["ci"] },
  );
  const result = await land(parseLand(["mmorpg#5"]), landDepsFor(gh, {
    status: behindStatus(), waitChecks: waits.waitChecks,
  }));
  assert.deepEqual([result.exitCode, result.state, result.merged], [1, "red", false]);
  assert.equal(branchUpdates(gh).length, 1);
  assert.equal(merges(gh).length, 0);
});

test("land bounds repeated branch updates and does not merge while still behind", async () => {
  let count = 0;
  const gh = landGh({}, { onUpdate: (pr) => void (pr.headRefOid = `head-${++count}`) });
  const result = await land(parseLand(["mmorpg#5"]), landDepsFor(gh, {
    inspect: () => behindStatus({ head: gh.state.headRefOid }),
  }));
  assert.deepEqual([result.exitCode, result.state, result.merged], [2, "timeout", false]);
  assert.equal(branchUpdates(gh).length, 3);
  assert.equal(merges(gh).length, 0);
});

test("land does not reuse green checks when GitHub accepts but never updates the branch", async () => {
  const gh = landGh({});
  const result = await land(parseLand(["mmorpg#5"]), landDepsFor(gh, {
    status: behindStatus(), ...clock(),
  }));
  assert.deepEqual([result.exitCode, result.state, result.merged], [2, "timeout", false]);
  assert.equal(branchUpdates(gh).length, 1);
  assert.equal(merges(gh).length, 0);
});

test("land never updates a Renovate branch or a head changed since inspection", async () => {
  for (const pr of [{ headRefName: "renovate/lock-file" }, { headRefOid: "other-head" }]) {
    const gh = landGh(pr);
    const result = await land(parseLand(["mmorpg#5"]), landDepsFor(gh, {
      status: behindStatus(), policy: { autoMerge: true },
    }));
    assert.equal(result.state, "waiting");
    assert.equal(result.merged, false);
    assert.equal(branchUpdates(gh).length, 0);
    assert.equal(merges(gh).length, 0);
  }
});

test("land enables squash auto-merge where the repo allows it", async () => {
  const gh = landGh({}, { onMerge: (pr) => void (pr.autoMergeRequest = { enabledAt: "now" }) });
  const status = landStatus({
    state: "waiting",
    pr: { ...landStatus().pr, mergeable_state: "blocked" },
  });
  const result = await land(
    parseLand(["mmorpg#5"]),
    landDepsFor(gh, { status, policy: { autoMerge: true, deleteBranch: true } }),
  );
  assert.equal(result.state, "auto-merge");
  assert.deepEqual(merges(gh)[0].slice(5), [
    "--auto",
    "--squash",
    "--delete-branch",
    "--match-head-commit",
    "abc123",
  ]);
});

test("land leaves a not-ready PR on a plain repo and merges a ready one, then removes a clean clone", async () => {
  const waiting = landGh({});
  const notReady = landStatus({
    state: "broken",
    blockingFindings: 1,
    reasons: ["1 unanswered high-priority Codex finding"],
  });
  const left = await land(parseLand(["dotfiles#5"]), landDepsFor(waiting, { status: notReady }));
  assert.equal(left.exitCode, 0);
  assert.equal(left.state, "broken");
  assert.equal(left.merged, false);
  assert.equal(merges(waiting).length, 0);

  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const fs = landFs(["/c", "/c/target"]);
  const git = (_cwd, args) => {
    const out = { "rev-parse": "/c", "symbolic-ref": "agent/x", status: "", "rev-list": "0" }[
      args[0]
    ];
    return { status: 0, stdout: out };
  };
  const result = await land(
    parseLand(["dotfiles#5", "--clone", "/c"]),
    landDepsFor(gh, { fs, git }),
  );
  assert.equal(result.state, "merged");
  assert.equal(result.merged, true);
  assert.equal(result.method, "merge");
  assert.deepEqual(result.clone, { path: "/c", removed: "clone" });
  assert.equal(fs.present.size, 0);
  assert.ok(merges(gh)[0].includes("--squash"));
});

/** A status as `inspect` builds it while GitHub has not computed mergeability yet. */
function classifiedStatus(pr = {}, overrides = {}) {
  const status = landStatus({
    repo: "dotfiles",
    owner: "moritzbrantner",
    target: "moritzbrantner/dotfiles#5",
    ...overrides,
  });
  status.pr = { ...status.pr, ...pr };
  return { ...status, ...classify({ ...status, defaultBranch: "main" }) };
}

const unknownMergeability = (overrides) =>
  classifiedStatus({ mergeable: null, mergeable_state: "unknown" }, overrides);

test("land asks again while GitHub has not computed mergeability, then merges", async () => {
  assert.deepEqual(unknownMergeability().reasons, ["mergeability unknown"]);
  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const statuses = [unknownMergeability(), unknownMergeability(), classifiedStatus()];
  const pauses = [];
  const result = await land(
    parseLand(["dotfiles#5"]),
    landDepsFor(gh, {
      inspect: () => statuses.shift(),
      pause: async (ms) => void pauses.push(ms),
    }),
  );
  assert.deepEqual([result.exitCode, result.state, result.merged], [0, "merged", true]);
  assert.deepEqual(pauses, [5000, 5000]);
  assert.equal(merges(gh).length, 1);
});

test("land gives up on an unknown mergeability after two minutes and keeps other reasons final", async () => {
  const gh = landGh({});
  const time = clock();
  const left = await land(
    parseLand(["dotfiles#5"]),
    landDepsFor(gh, { status: unknownMergeability(), ...time }),
  );
  assert.deepEqual(left, {
    exitCode: 0,
    pr: "moritzbrantner/dotfiles#5",
    state: "waiting",
    head: "abc123",
    checks: "green",
    review: "absent",
    merge: "unknown",
    reasons: ["mergeability unknown"],
    merged: false,
  });
  assert.equal(time.now(), 120_000);
  assert.equal(merges(gh).length, 0);

  // Anything else that keeps the PR from ready is reported at once, as before.
  for (const status of [
    classifiedStatus({ mergeable: true, mergeable_state: "blocked" }),
    unknownMergeability({ blockingFindings: 1 }),
    classifiedStatus({ mergeable: null, mergeable_state: "unknown", draft: true }),
  ]) {
    const final = clock();
    const result = await land(parseLand(["dotfiles#5"]), landDepsFor(gh, { status, ...final }));
    assert.deepEqual([result.exitCode, result.merged], [0, false]);
    assert.deepEqual(result.reasons, status.reasons);
    assert.equal(final.now(), 0);
  }
  assert.equal(merges(gh).length, 0);
});

test("land updates a branch that turns out to be behind once mergeability is known", async () => {
  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const statuses = [unknownMergeability(), classifiedStatus({ mergeable_state: "behind" })];
  const result = await land(parseLand(["dotfiles#5"]), landDepsFor(gh, {
    inspect: () => gh.state.headRefOid === "abc123"
      ? statuses.shift()
      : classifiedStatus({}, { head: gh.state.headRefOid }),
    pause: async () => {
      if (!statuses.length) {
        gh.state.headRefOid = "def456";
      }
    },
  }));
  assert.equal(result.merged, true);
  assert.equal(branchUpdates(gh).length, 1);
  assert.equal(merges(gh)[0].at(-1), "def456");
});

test("a signal ends a waiting land with a message on stderr and a non-zero exit", {
  skip: process.platform === "win32",
}, () => {
  const directory = mkdtempSync(join(tmpdir(), "workctl-signal-"));
  const executable = join(directory, "gh.mjs");
  // The shell or runtime that started land goes away while it waits for the checks.
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "checks") {
  process.kill(process.ppid, process.env.WORKCTL_TEST_SIGNAL);
  process.stdout.write(JSON.stringify([{ name: "ci", bucket: "pending" }]));
} else {
  const pullRequest = { state: "OPEN", merged: false };
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }));
}
`,
    { mode: 0o755 },
  );
  const source = fileURLToPath(new URL("./workctl.mjs", import.meta.url));
  try {
    for (const [signal, exitCode] of [["SIGHUP", 129], ["SIGTERM", 143]]) {
      const result = spawnSync(process.execPath, [source, "land", "dotfiles#5", "--wait-review"], {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, WORKCTL_GH: executable, WORKCTL_TEST_SIGNAL: signal },
      });
      assert.equal(result.status, exitCode, `${signal}: ${result.signal} ${result.stderr}`);
      assert.equal(result.stdout, "");
      assert.deepEqual(JSON.parse(result.stderr), {
        error: `workctl land dotfiles#5 --wait-review stopped by ${signal} before it finished`,
      });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("land --cleanup-only removes a merged clone only when it has no local work", async () => {
  const gh = landGh({ merged: true, state: "MERGED" });
  const fs = landFs(["/c", "/c/target"]);
  const git = (_cwd, args) => ({
    status: 0,
    stdout: { "rev-parse": "/c", "symbolic-ref": "agent/x", status: " M a.rs", "rev-list": "0" }[
      args[0]
    ],
  });
  const result = await land(
    parseLand(["dotfiles#5", "--clone", "/c", "--cleanup-only"]),
    landDepsFor(gh, { fs, git }),
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.clone, { path: "/c", kept: "uncommitted changes", removed: "target" });
  assert.ok(fs.present.has("/c"));
  assert.equal(gh.calls.length, 2);
});

for (const initial of ["absent", "stale"]) {
  for (const pushed of ["absent", "stale"]) {
    test(`land --wait-review requests ${initial}, then ${pushed} on a new head, once per head`, async () => {
      const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
      const time = clock();
      const requestsAtPoll = [];
      const inspect = reviewSequence(
        [initial],
        [initial],
        [initial === "absent" ? "stale" : "absent"],
        [pushed, { head: "def456" }],
        [pushed, { head: "def456" }],
        ["running", { head: "def456" }],
        ["complete", { head: "def456" }],
      );
      const result = await land(
        parseLand(["truth-core#5", "--wait-review"]),
        landDepsFor(gh, {
          inspect,
          ...time,
          pause: async (ms) => {
            requestsAtPoll.push(reviewComments(gh).length);
            await time.pause(ms);
          },
        }),
      );
      assert.equal(result.state, "merged");
      assert.equal(result.reviewWait.requested, true);
      // Each head is requested before its first pause; repeated polls do not request again.
      assert.deepEqual(requestsAtPoll, [1, 1, 1, 2, 2, 2]);
      assert.deepEqual(
        reviewComments(gh),
        Array.from({ length: 2 }, () => [
          "pr",
          "comment",
          "5",
          "-R",
          "moritzbrantner/truth-core",
          "--body",
          "@codex review",
        ]),
      );
      assert.equal(merges(gh).length, 1);
    });
  }
}

test("land --wait-review does not request an already completed review", async () => {
  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const time = clock();
  const result = await land(
    parseLand(["truth-core#5", "--wait-review"]),
    landDepsFor(gh, { inspect: reviewSequence(["complete"]), ...time }),
  );
  assert.equal(result.state, "merged");
  assert.equal(result.reviewWait, undefined);
  assert.equal(reviewComments(gh).length, 0);
  assert.equal(time.now(), 0);
  assert.equal(merges(gh).length, 1);
});

for (const state of ["absent", "stale"]) {
  test(`land --wait-review preserves the one-time stuck retry when review stays ${state}`, async () => {
    const gh = landGh({});
    const time = clock();
    const requests = [];
    const result = await land(
      parseLand(["truth-core#5", "--wait-review"]),
      landDepsFor(gh, {
        inspect: reviewSequence([state]),
        ...time,
        run: (args) => {
          if (args[0] === "pr" && args[1] === "comment") requests.push(time.now());
          return gh.run(args);
        },
      }),
    );
    assert.deepEqual(
      [result.exitCode, result.state, result.reviewWait.requested],
      [2, "timeout", true],
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0], 0);
    assert.ok(requests[1] >= 3600_000 && requests[1] < 3900_000);
    assert.equal(reviewComments(gh).length, 2);
    assert.equal(merges(gh).length, 0);
  });
}

test("Renovate PRs pass the Codex gate on a gated repo; other skipped reviews do not", async () => {
  const renovate = { login: "renovate[bot]", type: "Bot" };
  const pr = {
    state: "open",
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    user: renovate,
  };
  const ready = {
    repo: "truth-core",
    pr,
    checks: { state: "green", failed: [], pending: [] },
    review: { state: "skipped" },
    blockingFindings: 0,
  };
  assert.deepEqual(classify(ready), { state: "ready", reasons: [] });
  assert.deepEqual(classify({ ...ready, pr: { ...pr, user: { login: "o", type: "User" } } }), {
    state: "waiting",
    reasons: ["Codex review skipped for current head"],
  });

  const gh = landGh(
    {},
    { onMerge: (state) => void (state.autoMergeRequest = { enabledAt: "now" }) },
  );
  const status = landStatus({
    repo: "truth-core",
    pr: { ...landStatus().pr, user: renovate },
    review: { state: "skipped" },
  });
  const result = await land(
    parseLand(["truth-core#5"]),
    landDepsFor(gh, { status, policy: { autoMerge: true } }),
  );
  assert.equal(result.state, "auto-merge");
  assert.equal(merges(gh).length, 1);
});

/** `waitChecks` that records each wait and answers from `results` in order. */
function recordedChecks(...results) {
  const specs = [];
  return {
    specs,
    waitChecks: async (spec) => {
      specs.push(spec);
      return results[Math.min(specs.length - 1, results.length - 1)];
    },
  };
}

const pendingStatus = (overrides = {}) =>
  landStatus({
    pr: { ...landStatus().pr, mergeable_state: "blocked" },
    checks: { state: "pending", failed: [], pending: ["comparator"] },
    state: "waiting",
    reasons: ["mergeability blocked", "pending checks: comparator"],
    ...overrides,
  });

test("land waits for pending non-required checks before a direct merge; red exits 1", async () => {
  const green = { exitCode: 0, state: "green" };
  const gh = landGh({}, { onMerge: (pr) => void (pr.merged = true) });
  const waits = recordedChecks(green, green);
  const statuses = [pendingStatus(), landStatus()];
  const result = await land(
    parseLand(["dotfiles#5", "--timeout", "900"]),
    landDepsFor(gh, { inspect: () => statuses.shift(), waitChecks: waits.waitChecks }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.state, "merged");
  assert.deepEqual(
    waits.specs.map((spec) => [Boolean(spec.allChecks), spec.timeoutMs]),
    [
      [false, 900_000],
      [true, 900_000],
    ],
  );

  const redGh = landGh({});
  const red = { exitCode: 1, kind: "pr", target: "x", state: "red", failing: ["comparator"] };
  const redWaits = recordedChecks(green, red);
  const broken = await land(
    parseLand(["dotfiles#5"]),
    landDepsFor(redGh, { status: pendingStatus(), waitChecks: redWaits.waitChecks }),
  );
  assert.deepEqual([broken.exitCode, broken.state, broken.failing], [1, "broken", ["comparator"]]);
  assert.equal(merges(redGh).length, 0);
});

test("truth-core arms auto-merge with the repo's merge method only once every check is green", async () => {
  const green = { exitCode: 0, state: "green" };
  const gated = (overrides = {}) =>
    pendingStatus({
      repo: "truth-core",
      owner: "moritzbrantner",
      target: "moritzbrantner/truth-core#5",
      review: { state: "complete" },
      ...overrides,
    });
  const policy = { autoMerge: true, method: "--merge", deleteBranch: true };

  const gh = landGh({}, { onMerge: (pr) => void (pr.autoMergeRequest = { enabledAt: "now" }) });
  const waits = recordedChecks(green, green);
  const statuses = [gated(), gated({ checks: { state: "green", failed: [], pending: [] } })];
  const armed = await land(
    parseLand(["truth-core#5"]),
    landDepsFor(gh, { inspect: () => statuses.shift(), waitChecks: waits.waitChecks, policy }),
  );
  assert.deepEqual([armed.exitCode, armed.state, armed.mergeMethod], [0, "auto-merge", "merge"]);
  assert.equal(waits.specs[1].allChecks, true);
  assert.deepEqual(merges(gh)[0].slice(5), [
    "--auto",
    "--merge",
    "--delete-branch",
    "--match-head-commit",
    "abc123",
  ]);

  // A red non-required check (here already finished) blocks arming auto-merge.
  const redGh = landGh({});
  const failed = { state: "failed", failed: ["corpus-explorer (browser, root path)"], pending: [] };
  const redWaits = recordedChecks(green);
  const broken = await land(
    parseLand(["truth-core#5"]),
    landDepsFor(redGh, {
      status: gated({ checks: failed }),
      waitChecks: redWaits.waitChecks,
      policy,
    }),
  );
  assert.deepEqual([broken.exitCode, broken.state, broken.merged], [1, "broken", false]);
  assert.equal(redWaits.specs.length, 1);
  assert.equal(merges(redGh).length, 0);

  // A check that goes red while land waits also blocks it.
  const lateGh = landGh({});
  const red = { exitCode: 1, kind: "pr", target: "x", state: "red", failing: ["comparator"] };
  const late = await land(
    parseLand(["truth-core#5"]),
    landDepsFor(lateGh, {
      status: gated(),
      waitChecks: recordedChecks(green, red).waitChecks,
      policy,
    }),
  );
  assert.deepEqual([late.exitCode, late.state], [1, "broken"]);
  assert.equal(merges(lateGh).length, 0);
});

test("land leaves a clone it is running inside before deleting it; cleanup never fails a merge", async () => {
  const git = (_cwd, args) => {
    const out = { "rev-parse": "/c", "symbolic-ref": "agent/x", status: "", "rev-list": "0" };
    return { status: 0, stdout: out[args[0]] };
  };
  const gh = landGh({ merged: true, state: "MERGED" });
  const fs = landFs(["/c", "/c/sub"]);
  const moves = [];
  const result = await land(
    parseLand(["dotfiles#5", "--clone", "/c", "--cleanup-only"]),
    landDepsFor(gh, { fs, git, cwd: () => "/c/sub", chdir: (path) => moves.push(path) }),
  );
  assert.equal(result.exitCode, 0);
  assert.deepEqual(moves, ["/"]);
  assert.deepEqual(result.clone, { path: "/c", leftCwd: "/c/sub", removed: "clone" });
  assert.equal(fs.present.size, 0);

  const failing = await land(
    parseLand(["dotfiles#5", "--clone", "/c", "--cleanup-only"]),
    landDepsFor(landGh({ merged: true, state: "MERGED" }), {
      fs: {
        exists: () => true,
        remove: () => {
          throw new Error("EBUSY");
        },
      },
      git,
    }),
  );
  assert.deepEqual([failing.exitCode, failing.state], [0, "merged"]);
  assert.deepEqual(failing.clone, { path: "/c", error: "EBUSY" });
});

test("merge on a merge-queue repo confirms the PR entered the queue", async () => {
  const gh = landGh({});
  const deps = { ...landDepsFor(gh, { policy: { queue: true } }) };
  const rejected = await merge("mmorpg#5", deps);
  assert.deepEqual([rejected.exitCode, rejected.state, rejected.merged], [1, "waiting", false]);

  const accepted = landGh({}, { onMerge: (pr) => void (pr.isInMergeQueue = true) });
  const result = await merge("mmorpg#5", landDepsFor(accepted, { policy: { queue: true } }));
  assert.deepEqual(result, {
    exitCode: 0,
    pr: "moenarch-games/mmorpg#5",
    state: "queued",
    head: "abc123",
    merged: false,
  });
});

test("clone cleanup refuses dirty, unpushed or foreign checkouts", () => {
  const directory = mkdtempSync(join(tmpdir(), "workctl-clone-"));
  const git = (cwd, ...args) => {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    const remote = join(directory, "remote.git");
    const clone = join(directory, "clone");
    spawnSync("git", ["init", "-q", "--bare", remote]);
    spawnSync("git", ["clone", "-q", remote, clone]);
    git(
      clone,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "a",
    );
    git(clone, "checkout", "-q", "-b", "agent/x");
    git(clone, "push", "-q", "-u", "origin", "agent/x");
    assert.equal(cloneKeepReason(clone, "agent/x"), null);
    assert.match(cloneKeepReason(clone, "agent/y"), /not PR branch agent\/y/);
    assert.equal(cloneKeepReason(directory, "agent/x"), "not a git checkout");
    writeFileSync(join(clone, "f"), "x");
    assert.equal(cloneKeepReason(clone, "agent/x"), "uncommitted changes");
    git(clone, "add", "f");
    git(clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "b");
    assert.equal(cloneKeepReason(clone, "agent/x"), "unpushed commits");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("wait pr reads tab-separated checks from a gh without pr checks --json", async () => {
  const noJson = { status: 1, stdout: "", stderr: "unknown flag: --json\n\nUsage: gh pr checks" };
  const gh = fakeGh([
    noJson,
    { status: 8, stdout: "merge-ready\tpending\t0\thttps://x", stderr: "" },
    noJson,
    {
      status: 0,
      stdout: "merge-ready\tpass\t1m\thttps://x\nlint\tskipping\t0\thttps://y",
      stderr: "",
    },
  ]);
  const result = await wait(parseWait(["pr", "dotfiles#65"]), { run: gh.run, ...clock() });
  assert.deepEqual([result.exitCode, result.state], [0, "green"]);
  assert.deepEqual(gh.calls[1], [
    "pr",
    "checks",
    "65",
    "-R",
    "moritzbrantner/dotfiles",
    "--required",
  ]);
});

test("paginated output without --slurp splits into one value per page", () => {
  assert.deepEqual(concatenatedJson('[{"a":"]}["}]\n[{"b":"\\"["}]{"c":1}'), [
    [{ a: "]}[" }],
    [{ b: '"[' }],
    { c: 1 },
  ]);
  assert.deepEqual(concatenatedJson(""), []);
});
