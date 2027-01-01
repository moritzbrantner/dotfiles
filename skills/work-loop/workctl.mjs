#!/usr/bin/env node

import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import { constants, homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const DEFAULT_OWNER = "moritzbrantner";
// Repos that moved to the moenarch-games org; everything else stays under DEFAULT_OWNER.
const ORG = "moenarch-games";
const REPO_OWNERS = {
  mmorpg: ORG,
  arpg: ORG,
  zoo: ORG,
  "my-farm": ORG,
  "battle-royale": ORG,
  "raid-defense": ORG,
};
const SCAN_OWNERS = [DEFAULT_OWNER, ORG];

export function ownerFor(repo) {
  return REPO_OWNERS[repo] ?? DEFAULT_OWNER;
}
const CODEX_BOT_ID = 199175422;
const CODEX_BOT_LOGIN = "chatgpt-codex-connector[bot]";
const RENOVATE_BOT_LOGIN = "renovate[bot]";
const PASS = new Set(["success", "skipped", "neutral"]);
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function parseTarget(value) {
  const url = value.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:pull|issues)\/(\d+)\/?$/);
  if (url) {
    return { owner: url[1], repo: url[2], number: Number(url[3]) };
  }
  const short = value.match(/^(?:(?<owner>[^/#]+)\/)?(?<repo>[^/#]+)#(?<number>\d+)$/);
  if (!short) {
    throw new Error(`invalid target: ${value}`);
  }
  return {
    owner: short.groups.owner ?? ownerFor(short.groups.repo),
    repo: short.groups.repo,
    number: Number(short.groups.number),
  };
}

function gh(args) {
  const result = spawnSync(process.env.WORKCTL_GH ?? "gh", args, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `gh exited ${result.status}`).trim());
  }
  return result.stdout.trim();
}

function ghJson(args) {
  const output = gh(args);
  return output ? JSON.parse(output) : null;
}

function api(endpoint, args = []) {
  return ghJson(["api", endpoint, ...args]);
}

function optionalApi(endpoint, run = ghRaw, missing = /HTTP 404/i) {
  const result = run(["api", endpoint]);
  if (result.status === 0) {
    return result.stdout.trim() ? JSON.parse(result.stdout) : null;
  }
  if (missing.test(result.stderr ?? "")) {
    return null;
  }
  throw new Error((result.stderr || result.stdout || `gh exited ${result.status}`).trim());
}

/** Splits `--paginate` output, one JSON value per page printed back to back, into values. */
export function concatenatedJson(text) {
  const values = [];
  let depth = 0;
  let start = -1;
  let string = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (string) {
      if (char === "\\") index += 1;
      else if (char === '"') string = false;
    } else if (char === '"') string = true;
    else if (char === "[" || char === "{") {
      if (depth++ === 0) start = index;
    } else if ((char === "]" || char === "}") && --depth === 0) {
      values.push(JSON.parse(text.slice(start, index + 1)));
    }
  }
  return values;
}

function pages(endpoint, run = ghRaw) {
  const result = run(["api", endpoint, "--paginate", "--slurp"]);
  if (result.status !== 0 && /unknown flag: --slurp/.test(result.stderr)) {
    // gh before 2.48 has no --slurp; parse its page-by-page output instead.
    return concatenatedJson(checked(run(["api", endpoint, "--paginate"]), "gh api"));
  }
  const parsed = JSON.parse(checked(result, "gh api"));
  if (!Array.isArray(parsed)) throw new Error(`Expected paginated array for ${endpoint}`);
  return parsed;
}

function pageArrays(endpoint) {
  return pages(endpoint).flatMap((page) => (Array.isArray(page) ? page : []));
}

const SCAN_SEARCH_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { id } }
  }
}`;
// Detail queries are slow server-side (several seconds per batch), so small
// batches run concurrently instead of one long sequential cursor walk.
const SCAN_BATCH_SIZE = 10;
const SCAN_CONCURRENCY = 8;
const SCAN_DETAIL_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      number state isDraft headRefOid baseRefName mergeable mergeStateStatus
      author { ...actor }
      repository { name owner { login } defaultBranchRef { name } }
      commits(last: 1) {
        nodes { commit { statusCheckRollup { contexts(first: 100) {
          pageInfo { hasNextPage }
          nodes {
            __typename
            ... on CheckRun { name status conclusion }
            ... on StatusContext { context state }
          }
        } } } }
      }
      comments(first: 100) {
        pageInfo { hasNextPage }
        nodes { body createdAt updatedAt author { ...actor } }
      }
      reviewThreads(first: 50) {
        pageInfo { hasNextPage }
        nodes { comments(first: 20) {
          pageInfo { hasNextPage }
          nodes {
            databaseId body authorAssociation
            replyTo { databaseId }
            author { ...actor }
          }
        } }
      }
    }
  }
}
fragment actor on Actor { __typename login ... on Bot { databaseId } ... on User { databaseId } }`;

export function scanQuery(owners = SCAN_OWNERS, repo = null) {
  const scope = repo
    ? `repo:${repo.includes("/") ? repo : `${ownerFor(repo)}/${repo}`}`
    : [owners]
        .flat()
        .map((owner) => `user:${owner}`)
        .join(" ");
  return `is:pr is:open ${scope} sort:updated-desc`;
}

function ghJsonAsync(args) {
  return new Promise((resolve, reject) => {
    execFile(
      process.env.WORKCTL_GH ?? "gh",
      args,
      { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error((stderr || stdout || error.message).trim()));
        } else {
          resolve(stdout.trim() ? JSON.parse(stdout) : null);
        }
      },
    );
  });
}

function searchPullRequestIds(query) {
  const ids = [];
  let after = null;
  do {
    const args = ["api", "graphql", "-f", `query=${SCAN_SEARCH_QUERY}`, "-f", `q=${query}`];
    if (after) {
      args.push("-f", `after=${after}`);
    }
    const search = ghJson(args)?.data?.search;
    if (!search) {
      throw new Error("GitHub GraphQL search returned no data");
    }
    ids.push(...(search.nodes ?? []).map((node) => node?.id).filter(Boolean));
    after = search.pageInfo?.hasNextPage ? search.pageInfo.endCursor : null;
  } while (after);
  return ids;
}

async function graphqlPullRequests(query) {
  const ids = searchPullRequestIds(query);
  const batches = [];
  for (let index = 0; index < ids.length; index += SCAN_BATCH_SIZE) {
    batches.push(ids.slice(index, index + SCAN_BATCH_SIZE));
  }
  const results = new Array(batches.length);
  let next = 0;
  async function worker() {
    while (next < batches.length) {
      const index = next++;
      const args = ["api", "graphql", "-f", `query=${SCAN_DETAIL_QUERY}`];
      for (const id of batches[index]) {
        args.push("-f", `ids[]=${id}`);
      }
      const nodes = (await ghJsonAsync(args))?.data?.nodes;
      if (!Array.isArray(nodes)) {
        throw new Error("GitHub GraphQL nodes returned no data");
      }
      results[index] = nodes.filter((node) => node?.number != null);
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, batches.length) }, worker));
  return results.flat();
}

function restUser(actor) {
  if (!actor) {
    return null;
  }
  const bot = actor.__typename === "Bot";
  return {
    login: bot ? `${actor.login}[bot]` : actor.login,
    id: actor.databaseId ?? null,
    type: bot ? "Bot" : "User",
  };
}

const MERGEABLE = { MERGEABLE: true, CONFLICTING: false };

// Builds the same status object as inspect() from one GraphQL search node, or
// returns null when a nested connection was truncated and REST must be used.
export function statusFromGraphql(node) {
  const owner = node.repository.owner.login;
  const repo = node.repository.name;
  const number = node.number;
  const head = node.headRefOid;
  const pr = {
    state: (node.state ?? "").toLowerCase(),
    draft: Boolean(node.isDraft),
    user: restUser(node.author),
    head: { sha: head },
    base: { ref: node.baseRefName },
    mergeable: MERGEABLE[node.mergeable] ?? null,
    mergeable_state: node.mergeStateStatus ? node.mergeStateStatus.toLowerCase() : undefined,
  };
  const status = { owner, repo, number, target: `${owner}/${repo}#${number}`, pr, head };
  const defaultBranch = node.repository.defaultBranchRef?.name;
  const baseReason = nonDefaultBaseReason(pr, defaultBranch);
  if (baseReason) {
    return {
      ...status,
      checks: { state: "skipped", failed: [], pending: [] },
      review: { state: "skipped" },
      blockingFindings: 0,
      state: "waiting",
      reasons: [baseReason],
    };
  }
  const contexts = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
  const threads = node.reviewThreads;
  if (
    contexts?.pageInfo?.hasNextPage ||
    node.comments?.pageInfo?.hasNextPage ||
    threads?.pageInfo?.hasNextPage ||
    (threads?.nodes ?? []).some((thread) => thread?.comments?.pageInfo?.hasNextPage)
  ) {
    return null;
  }
  const runs = [];
  const statuses = [];
  for (const context of contexts?.nodes ?? []) {
    if (context.__typename === "CheckRun") {
      runs.push({ name: context.name, status: context.status, conclusion: context.conclusion });
    } else if (context.__typename === "StatusContext") {
      statuses.push({ context: context.context, state: context.state });
    }
  }
  const renovate = isRenovate(pr);
  const issueComments = renovate
    ? []
    : (node.comments?.nodes ?? []).map((comment) => ({
        user: restUser(comment.author),
        body: comment.body,
        created_at: comment.createdAt,
        updated_at: comment.updatedAt,
      }));
  const reviewComments = (threads?.nodes ?? []).flatMap((thread) =>
    (thread?.comments?.nodes ?? []).map((comment) => ({
      id: comment.databaseId,
      in_reply_to_id: comment.replyTo?.databaseId ?? null,
      user: restUser(comment.author),
      author_association: comment.authorAssociation,
      body: comment.body,
    })),
  );
  const checks = checkState(runs, statuses);
  const review = renovate ? { state: "skipped" } : codexReview(issueComments, head);
  const blockingFindings = unansweredBlockingCodexFindings(reviewComments);
  return {
    ...status,
    checks,
    review,
    blockingFindings,
    ...classify({ repo, pr, checks, review, blockingFindings, defaultBranch }),
  };
}

function nonDefaultBaseReason(pr, defaultBranch) {
  const base = pr.base?.ref;
  if (!base || !defaultBranch || base === defaultBranch) {
    return null;
  }
  return `base ${base} is not default branch ${defaultBranch}`;
}

function isCodex(user) {
  return user?.id === CODEX_BOT_ID && user?.login === CODEX_BOT_LOGIN;
}

function isRenovate(pr) {
  return pr.user?.type === "Bot" && pr.user?.login === RENOVATE_BOT_LOGIN;
}

function time(value) {
  return Date.parse(value?.updated_at ?? value?.created_at ?? 0) || 0;
}

export function codexReview(issueComments, head) {
  const summary = issueComments
    .filter((comment) => isCodex(comment.user))
    .filter((comment) =>
      /codex-pull-request-review-summary|Codex Review Summary/i.test(comment.body ?? ""),
    )
    .sort((a, b) => time(b) - time(a))[0];
  if (!summary) {
    return { state: "absent" };
  }

  const marker = (summary.body ?? "").match(/<!--\s*codex-review-state:v1\s+(\{.*?\})\s*-->/s);
  let codeReview = null;
  try {
    codeReview = marker ? JSON.parse(marker[1])?.code_review : null;
  } catch {
    codeReview = null;
  }
  if (codeReview?.status) {
    if (!/^complete/i.test(codeReview.status)) {
      return { state: "running" };
    }
    const commit = (codeReview.commit_sha ?? "").toLowerCase();
    if (!commit) {
      return { state: "unknown" };
    }
    return head.toLowerCase().startsWith(commit)
      ? { state: "complete", commit }
      : { state: "stale", commit };
  }

  const row = (summary.body ?? "")
    .split("\n")
    .filter((line) => /^\|/.test(line) && /Code Review/i.test(line))
    .at(-1);
  if (!row || !/Completed/i.test(row)) {
    return { state: "running" };
  }

  const commit = row.match(/`([0-9a-f]{7,40})`/i)?.[1]?.toLowerCase();
  if (!commit) {
    return { state: "unknown" };
  }
  if (!head.toLowerCase().startsWith(commit)) {
    return { state: "stale", commit };
  }
  return { state: "complete", commit };
}

function isHighPriorityCodexFinding(comment) {
  const heading = (comment.body ?? "").split("\n", 1)[0];
  return /\bP[01]\s+Badge\b|\[P[01]\]/i.test(heading);
}

export function unansweredBlockingCodexFindings(comments) {
  const replies = new Map();
  for (const comment of comments) {
    if (comment.in_reply_to_id == null) {
      continue;
    }
    replies.set(comment.in_reply_to_id, [...(replies.get(comment.in_reply_to_id) ?? []), comment]);
  }
  return comments.filter(
    (comment) =>
      comment.in_reply_to_id == null &&
      isCodex(comment.user) &&
      isHighPriorityCodexFinding(comment) &&
      !(replies.get(comment.id) ?? []).some(
        (reply) => !isCodex(reply.user) && TRUSTED_ASSOCIATIONS.has(reply.author_association),
      ),
  ).length;
}

export function checkState(checkRuns, statuses) {
  const failed = [];
  const pending = [];
  for (const check of checkRuns) {
    const name = check.name ?? "unnamed check";
    if ((check.status ?? "").toLowerCase() !== "completed") {
      pending.push(name);
    } else if (!PASS.has((check.conclusion ?? "").toLowerCase())) {
      failed.push(name);
    }
  }
  for (const status of statuses) {
    const name = status.context ?? "unnamed status";
    const state = (status.state ?? "").toLowerCase();
    if (["failure", "error"].includes(state)) {
      failed.push(name);
    } else if (state !== "success") {
      pending.push(name);
    }
  }
  return failed.length
    ? { state: "failed", failed, pending }
    : pending.length
      ? { state: "pending", failed, pending }
      : { state: "green", failed, pending };
}

function latestStatuses(statusPages) {
  const latest = new Map();
  for (const page of statusPages) {
    for (const status of page?.statuses ?? []) {
      const old = latest.get(status.context);
      if (!old || time(status) > time(old)) {
        latest.set(status.context, status);
      }
    }
  }
  return [...latest.values()];
}

// Repos whose PRs need a completed Codex review of the current head before merging.
export const CODEX_GATED_REPOS = new Set(["truth-core"]);

// Repos where land requires every check on the head, not only the required ones, to be green
// before it merges, enqueues or arms auto-merge.
export const ALL_CHECKS_GREEN_REPOS = new Set(["truth-core"]);

// Renovate PRs merge on green without a Codex review (owner policy, truth-core#378).
function codexGateReason(repo, review, pr = null) {
  if (!CODEX_GATED_REPOS.has(repo) || review?.state === "complete") return null;
  if (review?.state === "skipped" && pr && isRenovate(pr)) return null;
  return `Codex review ${review?.state ?? "absent"} for current head`;
}

export function classify({ repo, pr, checks, review, blockingFindings, defaultBranch }) {
  const baseReason = nonDefaultBaseReason(pr, defaultBranch);
  if (baseReason) {
    return { state: "waiting", reasons: [baseReason] };
  }

  const reasons = [];
  let state = "ready";
  if (pr.state !== "open" || pr.draft) {
    state = "waiting";
    reasons.push(pr.draft ? "PR is draft" : `PR is ${pr.state}`);
  }
  if (pr.mergeable === false || pr.mergeable_state === "dirty") {
    state = "broken";
    reasons.push("merge conflict");
  } else if (pr.mergeable !== true || pr.mergeable_state !== "clean") {
    if (state !== "broken") {
      state = "waiting";
    }
    reasons.push(`mergeability ${pr.mergeable_state ?? "unknown"}`);
  }
  if (checks.state === "failed") {
    state = "broken";
    reasons.push(`failed checks: ${checks.failed.join(", ")}`);
  } else if (checks.state === "pending" && state !== "broken") {
    state = "waiting";
    reasons.push(`pending checks: ${checks.pending.join(", ")}`);
  }
  const codexReason = codexGateReason(repo, review, pr);
  if (codexReason) {
    if (state !== "broken") {
      state = "waiting";
    }
    reasons.push(codexReason);
  }
  if (blockingFindings) {
    state = "broken";
    reasons.push(
      `${blockingFindings} unanswered high-priority Codex finding${blockingFindings === 1 ? "" : "s"}`,
    );
  }
  return { state, reasons };
}

function inspect(target, repository = null) {
  const { owner, repo, number } = parseTarget(target);
  const prefix = `repos/${owner}/${repo}`;
  const repoInfo = repository ?? api(prefix);
  const pr = api(`${prefix}/pulls/${number}`);
  const head = pr.head.sha;
  const baseReason = nonDefaultBaseReason(pr, repoInfo.default_branch);
  if (baseReason) {
    return {
      owner,
      repo,
      number,
      target: `${owner}/${repo}#${number}`,
      pr,
      head,
      checks: { state: "skipped", failed: [], pending: [] },
      review: { state: "skipped" },
      blockingFindings: 0,
      state: "waiting",
      reasons: [baseReason],
    };
  }
  const renovate = isRenovate(pr);
  const runs = pages(`${prefix}/commits/${head}/check-runs?filter=latest&per_page=100`).flatMap(
    (page) => page?.check_runs ?? [],
  );
  const statuses = latestStatuses(pages(`${prefix}/commits/${head}/status?per_page=100`));
  const issueComments = renovate
    ? []
    : pageArrays(`${prefix}/issues/${number}/comments?per_page=100`);
  const reviewComments = pageArrays(`${prefix}/pulls/${number}/comments?per_page=100`);
  const checks = checkState(runs, statuses);
  const review = renovate ? { state: "skipped" } : codexReview(issueComments, head);
  const blockingFindings = unansweredBlockingCodexFindings(reviewComments);
  return {
    owner,
    repo,
    number,
    target: `${owner}/${repo}#${number}`,
    pr,
    head,
    checks,
    review,
    blockingFindings,
    ...classify({
      repo,
      pr,
      checks,
      review,
      blockingFindings,
      defaultBranch: repoInfo.default_branch,
    }),
  };
}

function compact(status) {
  return {
    pr: status.target,
    state: status.state,
    head: status.head,
    checks: status.checks.state,
    review: status.review.state,
    ...(status.blockingFindings ? { blockingFindings: status.blockingFindings } : {}),
    merge:
      status.pr.mergeable === false
        ? "conflict"
        : status.pr.mergeable == null
          ? "unknown"
          : "mergeable",
    ...(status.reasons.length ? { reasons: status.reasons } : {}),
  };
}

export async function scan(owners = SCAN_OWNERS, repo = null) {
  const groups = { ready: [], broken: [], waiting: [] };
  for (const node of await graphqlPullRequests(scanQuery(owners, repo))) {
    const status =
      statusFromGraphql(node) ??
      inspect(`${node.repository.owner.login}/${node.repository.name}#${node.number}`);
    groups[status.state].push(compact(status));
  }
  return {
    summary: {
      total: groups.ready.length + groups.broken.length + groups.waiting.length,
      ready: groups.ready.length,
      broken: groups.broken.length,
      waiting: groups.waiting.length,
    },
    ...groups,
  };
}

export function selectMergeMethod(repository, rules = [], protection = null) {
  let allowed = new Set();
  if (repository.allow_merge_commit) {
    allowed.add("merge");
  }
  if (repository.allow_squash_merge) {
    allowed.add("squash");
  }
  if (repository.allow_rebase_merge) {
    allowed.add("rebase");
  }

  if (protection?.required_linear_history?.enabled) {
    allowed.delete("merge");
  }

  for (const rule of rules) {
    if (rule.type === "required_linear_history") {
      allowed.delete("merge");
    }
    if (rule.type === "pull_request" && Array.isArray(rule.parameters?.allowed_merge_methods)) {
      const branchAllowed = new Set(rule.parameters.allowed_merge_methods);
      allowed = new Set([...allowed].filter((method) => branchAllowed.has(method)));
    }
  }

  for (const method of ["merge", "squash", "rebase"]) {
    if (allowed.has(method)) {
      return `--${method}`;
    }
  }
  throw new Error("repository and target-branch rules allow no supported PR merge method");
}

export function mergePolicy(repository, rules = [], protection = null) {
  const queue = rules.some((rule) => rule.type === "merge_queue");
  return {
    method: selectMergeMethod(repository, rules, protection),
    deleteBranch: !queue,
    queue,
    autoMerge: Boolean(repository.allow_auto_merge),
  };
}

function remoteMergePolicy(owner, repo, base) {
  const repository = api(`repos/${owner}/${repo}`);
  const encodedBase = encodeURIComponent(base);
  const rules = pageArrays(`repos/${owner}/${repo}/rules/branches/${encodedBase}?per_page=100`);
  const protection = optionalApi(`repos/${owner}/${repo}/branches/${encodedBase}/protection`);
  return mergePolicy(repository, rules, protection);
}

const PR_STATE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      id state merged isInMergeQueue headRefName headRefOid
      autoMergeRequest { enabledAt }
    }
  }
}`;

const QUEUE_REMOVAL_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes { ... on RemovedFromMergeQueueEvent { reason beforeCommit { oid } } }
      }
    }
  }
}`;

const ENQUEUE_MUTATION = `mutation($id: ID!, $head: GitObjectID) {
  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
    mergeQueueEntry { state }
  }
}`;

function checked(result, what) {
  if (result.status !== 0) throw new Error(result.stderr || `${what} exited ${result.status}`);
  return result.stdout;
}

/** Live merge-relevant PR state from GraphQL. */
function prState({ owner, repo, number }, run = ghRaw) {
  const args = ["api", "graphql", "-f", `query=${PR_STATE_QUERY}`];
  args.push("-F", `owner=${owner}`, "-F", `repo=${repo}`, "-F", `number=${number}`);
  const pr = JSON.parse(checked(run(args), "gh api graphql"))?.data?.repository?.pullRequest;
  if (!pr) throw new Error(`pull request not found: ${owner}/${repo}#${number}`);
  return pr;
}

function mergeArgs(status, extra) {
  return [
    "pr",
    "merge",
    String(status.number),
    "-R",
    `${status.owner}/${status.repo}`,
    ...extra,
    "--match-head-commit",
    status.head,
  ];
}

/**
 * Enqueues a PR and confirms `isInMergeQueue` (or merged). `gh pr merge` can return success
 * while leaving the PR outside the queue, so an unconfirmed enqueue is retried once through the
 * `enqueuePullRequest` mutation. Returns `{ queued, merged, attempts }`.
 */
export async function enqueue(status, { run = ghRaw, pause = sleep, probes = 3 } = {}) {
  const confirm = async () => {
    for (let probe = 0; probe < probes; probe += 1) {
      if (probe) await pause(3000);
      const pr = prState(status, run);
      if (pr.merged || pr.isInMergeQueue) return pr;
    }
    return null;
  };
  // A merge queue sets the method itself; gh then enqueues the PR instead of merging it.
  checked(run(mergeArgs(status, [])), "gh pr merge");
  let pr = await confirm();
  let attempts = 1;
  if (!pr) {
    attempts = 2;
    const { id } = prState(status, run);
    const args = ["api", "graphql", "-f", `query=${ENQUEUE_MUTATION}`];
    args.push("-f", `id=${id}`, "-f", `head=${status.head}`);
    const retry = run(args);
    if (retry.status === 0) pr = await confirm();
  }
  return { queued: Boolean(pr), merged: Boolean(pr?.merged), attempts };
}

function mergeDeps() {
  return { run: ghRaw, pause: sleep, inspect, policy: remoteMergePolicy };
}

export async function merge(target, deps = mergeDeps()) {
  const { run, inspect: look, policy: policyFor } = deps;
  const status = look(target);
  if (status.state !== "ready") {
    return { exitCode: 2, ...compact(status), merged: false };
  }

  const policy = policyFor(status.owner, status.repo, status.pr.base.ref);
  if (policy.queue) {
    const queued = await enqueue(status, deps);
    return {
      exitCode: queued.queued ? 0 : 1,
      pr: status.target,
      state: queued.merged ? "merged" : queued.queued ? "queued" : "waiting",
      head: status.head,
      merged: queued.merged,
      ...(!queued.queued ? { reason: "merge queue did not accept the PR after a retry" } : {}),
    };
  }
  checked(
    run(mergeArgs(status, [policy.method, ...(policy.deleteBranch ? ["--delete-branch"] : [])])),
    "gh pr merge",
  );
  const merged = prState(status, run).merged;
  return {
    exitCode: 0,
    pr: status.target,
    state: merged ? "merged" : "waiting",
    head: status.head,
    merged,
    ...(!merged ? { reason: "merge accepted but not completed" } : {}),
  };
}

const LAND_USAGE =
  "workctl land <repo#number> [--clone <path>] [--cleanup-only] [--timeout <seconds>] [--wait-merged <seconds>] [--wait-review [seconds]]";

// Worker clones live under this directory; land never deletes anything outside it.
export const AGENT_WORK_ROOT = join(homedir(), ".cache", "agent-work");
const WAIT_REVIEW_DEFAULT_MS = 7200_000;
// A Codex review that shows no progress this long is re-requested once.
const REVIEW_STUCK_MS = 3600_000;
// A queued PR must stay out of the queue this long before land reports it ejected, so GitHub's
// state can settle right after enqueueing and during the merge itself.
const QUEUE_EJECTION_GRACE_MS = 60_000;
const MAX_BRANCH_UPDATES = 3;
const BRANCH_UPDATE_PROBES = 24;
const BRANCH_UPDATE_POLL_MS = 5000;
// GitHub computes mergeability in the background, often only seconds after the checks finish.
const MERGEABILITY_PROBES = 24;
const MERGEABILITY_POLL_MS = 5000;

export function parseLand(args) {
  const spec = {
    clone: null,
    cleanupOnly: false,
    timeoutMs: 3600_000,
    waitMergedMs: 0,
    waitReviewMs: 0,
  };
  let target = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === "--clone" && value) spec.clone = args[(index += 1)];
    else if (arg === "--cleanup-only") spec.cleanupOnly = true;
    else if (arg === "--wait-review") {
      spec.waitReviewMs = WAIT_REVIEW_DEFAULT_MS;
      if (value !== undefined && /^\d+(?:\.\d+)?$/.test(value)) {
        const seconds = Number(args[(index += 1)]);
        if (seconds <= 0) throw new Error(`usage: ${LAND_USAGE}`);
        spec.waitReviewMs = seconds * 1000;
      }
    } else if ((arg === "--timeout" || arg === "--wait-merged") && value !== undefined) {
      const seconds = Number(args[(index += 1)]);
      if (!Number.isFinite(seconds) || seconds < 0 || (arg === "--timeout" && seconds === 0))
        throw new Error(`usage: ${LAND_USAGE}`);
      spec[arg === "--timeout" ? "timeoutMs" : "waitMergedMs"] = seconds * 1000;
    } else if (arg.startsWith("--") || target) throw new Error(`usage: ${LAND_USAGE}`);
    else target = arg;
  }
  if (!target || (spec.cleanupOnly && !spec.clone)) throw new Error(`usage: ${LAND_USAGE}`);
  return { ...parseTarget(target), target, ...spec };
}

function gitIn(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  return { status: result.status, stdout: (result.stdout ?? "").trim() };
}

/**
 * Why a clone must be kept, or null when it is safe to delete: it must be a git checkout root
 * on the PR's head branch with a clean tree and no commits missing from its upstream (or from
 * every remote when the upstream is gone).
 */
export function cloneKeepReason(path, branch, git = gitIn) {
  const root = git(path, ["rev-parse", "--show-toplevel"]);
  if (root.status !== 0) return "not a git checkout";
  let same;
  try {
    same = realpathSync(root.stdout) === realpathSync(path);
  } catch {
    same = root.stdout === path;
  }
  if (!same) return "not the checkout root";
  const current = git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (current.status !== 0 || current.stdout !== branch)
    return `checked out ${current.stdout || "detached HEAD"}, not PR branch ${branch}`;
  const dirty = git(path, ["status", "--porcelain"]);
  if (dirty.status !== 0 || dirty.stdout) return "uncommitted changes";
  let ahead = git(path, ["rev-list", "--count", "@{u}..HEAD"]);
  if (ahead.status !== 0) ahead = git(path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  if (ahead.status !== 0 || ahead.stdout !== "0") return "unpushed commits";
  return null;
}

function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether `path` lies strictly inside `root` (symlinks resolved when the path exists). */
export function insideRoot(path, root, real = realPath) {
  const rel = relative(real(root), real(path));
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function landDeps() {
  return {
    ...mergeDeps(),
    waitChecks: (spec) => wait({ ...spec, kind: "pr" }),
    git: gitIn,
    exists: existsSync,
    remove: (path) => rmSync(path, { recursive: true, force: true }),
    cwd: () => process.cwd(),
    chdir: (path) => process.chdir(path),
    now: Date.now,
    cloneRoot: AGENT_WORK_ROOT,
    realPath,
  };
}

function cloneOutsideRoot(spec, deps) {
  return Boolean(spec.clone) && !insideRoot(spec.clone, deps.cloneRoot, deps.realPath);
}

/** Cleans the clone: `target/` once CI owns the PR, the whole clone once the PR merged. */
function cleanClone(spec, pr, deps) {
  if (!spec.clone) return {};
  const clone = { path: spec.clone };
  if (cloneOutsideRoot(spec, deps)) {
    return { clone: { ...clone, kept: `outside ${deps.cloneRoot}` } };
  }
  if (!deps.exists(spec.clone)) return { clone: { ...clone, removed: "absent" } };
  if (pr.merged) {
    const reason = cloneKeepReason(spec.clone, pr.headRefName, deps.git);
    if (!reason) {
      // Never pull the working directory out from under this process (or its later spawns).
      const cwd = deps.cwd();
      const same = deps.realPath(cwd) === deps.realPath(spec.clone);
      if (same || insideRoot(cwd, spec.clone, deps.realPath)) {
        deps.chdir(dirname(resolve(spec.clone)));
        clone.leftCwd = cwd;
      }
      deps.remove(spec.clone);
      return { clone: { ...clone, removed: "clone" } };
    }
    clone.kept = reason;
  }
  const target = join(spec.clone, "target");
  if (deps.exists(target)) {
    deps.remove(target);
    clone.removed = "target";
  }
  return { clone };
}

/**
 * Polls until the PR merges, closes or `--wait-merged` runs out. With `watchQueue`, a PR that
 * stays open and outside the merge queue for the whole grace period is returned as `ejected`.
 */
async function awaitMerged(spec, deps, { watchQueue = false } = {}) {
  const started = deps.now();
  let outOfQueueSince = null;
  let pr = prState(spec, deps.run);
  while (!pr.merged && pr.state === "OPEN" && deps.now() - started < spec.waitMergedMs) {
    if (watchQueue) {
      outOfQueueSince = pr.isInMergeQueue ? null : (outOfQueueSince ?? deps.now());
      if (outOfQueueSince !== null && deps.now() - outOfQueueSince >= QUEUE_EJECTION_GRACE_MS) {
        return { ...pr, ejected: true };
      }
    }
    await deps.pause(Math.min(30_000, Math.max(spec.waitMergedMs - (deps.now() - started), 0)));
    pr = prState(spec, deps.run);
  }
  return pr;
}

/** Why GitHub removed the PR from the queue and its merge-group run. Best effort: never throws. */
function ejectionDetails({ owner, repo, number }, run) {
  const details = { reason: "removed from the merge queue" };
  try {
    const args = ["api", "graphql", "-f", `query=${QUEUE_REMOVAL_QUERY}`];
    args.push("-F", `owner=${owner}`, "-F", `repo=${repo}`, "-F", `number=${number}`);
    const removal = JSON.parse(checked(run(args), "gh api graphql"))?.data?.repository?.pullRequest
      ?.timelineItems?.nodes?.[0];
    if (removal?.reason) details.reason = `removed from the merge queue: ${removal.reason}`;
    const commit = removal?.beforeCommit?.oid;
    if (!commit) return details;
    const list = ["run", "list", "-R", `${owner}/${repo}`, "--commit", commit];
    list.push("--event", "merge_group", "--limit", "20", "--json", "databaseId,url,conclusion");
    const runs = JSON.parse(checked(run(list), "gh run list"));
    const failing =
      runs.find((entry) => entry.conclusion && !PASS.has(entry.conclusion)) ??
      runs.find((entry) => !entry.conclusion);
    return failing ? { ...details, runId: failing.databaseId, runUrl: failing.url } : details;
  } catch {
    return details;
  }
}

/**
 * Waits with backoff (1 min growing to 5 min) until the Codex review of the current head is
 * complete. Only called for Codex-gated repos. An absent or stale review of the current head is
 * requested at once with an `@codex review` comment (once per head); a review whose state shows
 * no progress for an hour is re-requested once. Returns `{ status, reviewWait }`, plus `result`
 * when land must stop: `broken` (exit 1) for unanswered blocking findings, `timeout` (exit 2).
 */
async function awaitReview(spec, status, deps) {
  const started = deps.now();
  let lastProgress = started;
  let seen = `${status.head} ${status.review.state}`;
  let requested = false;
  let stuckRequested = false;
  const requestedHeads = new Set();
  const request = () => {
    const repo = `${status.owner}/${status.repo}`;
    const args = ["pr", "comment", String(status.number), "-R", repo, "--body", "@codex review"];
    checked(deps.run(args), "gh pr comment");
    requested = true;
  };
  let delay = 60_000;
  const summary = () => ({ waitedSeconds: Math.round((deps.now() - started) / 1000), requested });
  const stop = (exitCode, state) => {
    const reviewWait = summary();
    return { exitCode, ...compact(status), state, merged: false, reviewWait };
  };
  for (;;) {
    if (status.review.state === "complete") {
      if (status.blockingFindings) return { status, result: stop(1, "broken") };
      return { status, reviewWait: summary() };
    }
    const elapsed = deps.now() - started;
    if (elapsed >= spec.waitReviewMs) return { status, result: stop(2, "timeout") };
    if (
      (status.review.state === "absent" || status.review.state === "stale") &&
      !requestedHeads.has(status.head)
    ) {
      // This head needs a review: ask now instead of waiting for the stuck timer.
      request();
      requestedHeads.add(status.head);
    } else if (!stuckRequested && deps.now() - lastProgress >= REVIEW_STUCK_MS) {
      request();
      stuckRequested = true;
    }
    await deps.pause(Math.min(delay, spec.waitReviewMs - elapsed));
    delay = Math.min(Math.round(delay * 1.5), 300_000);
    status = deps.inspect(spec.target);
    const current = `${status.head} ${status.review.state}`;
    if (current !== seen) {
      seen = current;
      lastProgress = deps.now();
    }
  }
}

/**
 * The worker's last step after opening a PR: wait for required checks (and, with
 * `--wait-review` on a Codex-gated repo, the review of the current head), then enqueue (merge
 * queue), enable auto-merge, or merge when `workctl pr` says ready; then clean the clone. A
 * direct merge asks again for up to two minutes while GitHub has not computed mergeability.
 * Returns one result object with `exitCode` (0 landed or left waiting, 1 red, rejected, ejected
 * from the queue while waiting or blocking findings, 2 check or review timeout). Never deletes
 * outside `~/.cache/agent-work`.
 */
export async function land(spec, deps = landDeps()) {
  const result = await landPr(spec, deps);
  if (!cloneOutsideRoot(spec, deps)) return result;
  return { ...result, warning: `clone ${spec.clone} is not under ${deps.cloneRoot}; not deleted` };
}

// The REST update-branch operation merges the base into the head, never rebases
// or force-pushes, and rejects a concurrent change to the expected head.
async function updateBehindBranch(spec, status, deps) {
  const current = prState(spec, deps.run);
  const stop = (exitCode, state, reason) => ({ exitCode, state, reason });
  if (isRenovate(status.pr) || current.headRefName?.startsWith("renovate/")) {
    return stop(0, "waiting", "Renovate must update its own branch");
  }
  if (current.state !== "OPEN" || current.merged || current.isInMergeQueue) {
    return stop(0, "waiting", "PR is no longer an open, unqueued branch");
  }
  if (!current.headRefName || current.headRefOid !== status.head || !status.head) {
    return stop(0, "waiting", "PR head changed before branch update");
  }
  const endpoint = `repos/${spec.owner}/${spec.repo}/pulls/${spec.number}/update-branch`;
  const update = deps.run(["api", endpoint, "--method", "PUT", "-f", `expected_head_sha=${status.head}`]);
  if (update.status !== 0) {
    return stop(1, "waiting", update.stderr || `Branch update failed (exit ${update.status})`);
  }
  // A 202 response is acceptance, not completion. Do not reuse the old head's green checks.
  for (let probe = 0; probe <= BRANCH_UPDATE_PROBES; probe += 1) {
    if (probe) await deps.pause(BRANCH_UPDATE_POLL_MS);
    const pr = prState(spec, deps.run);
    if (pr.state !== "OPEN" || pr.merged || pr.isInMergeQueue) {
      return stop(0, "waiting", "PR closed or entered the queue during branch update");
    }
    if (pr.headRefOid && pr.headRefOid !== status.head) return { head: pr.headRefOid };
  }
  return stop(2, "timeout", "Updated PR head did not appear within two minutes");
}

/** True when nothing but a mergeability GitHub has not computed yet keeps the PR from ready. */
function onlyMergeabilityUnknown(status) {
  return status.reasons.length === 1 && status.reasons[0] === "mergeability unknown";
}

async function landPr(spec, deps) {
  const { target, owner, repo, number } = spec;
  const done = async (exitCode, result, landed, waitOptions) => {
    let pr = landed ? prState(spec, deps.run) : null;
    if (pr && !pr.merged && spec.waitMergedMs) pr = await awaitMerged(spec, deps, waitOptions);
    if (pr?.ejected) {
      // Not merged, so the clone (including target/) stays for the repair or retry.
      const details = ejectionDetails(spec, deps.run);
      return { exitCode: 1, ...result, state: "ejected", merged: false, ...details };
    }
    const merged = Boolean(pr?.merged);
    let cleanup = {};
    if (landed) {
      // Cleanup is best effort: a failure is reported but never changes the landing exit code.
      try {
        cleanup = cleanClone(spec, pr, deps);
      } catch (error) {
        cleanup = { clone: { path: spec.clone, error: error.message } };
      }
    }
    return {
      exitCode,
      ...result,
      state: merged ? "merged" : result.state,
      merged,
      ...cleanup,
    };
  };

  const current = prState(spec, deps.run);
  if (spec.cleanupOnly || current.merged || current.state !== "OPEN") {
    const queued = current.isInMergeQueue || Boolean(current.autoMergeRequest);
    const state = current.merged
      ? "merged"
      : current.state !== "OPEN"
        ? current.state.toLowerCase()
        : queued
          ? "queued"
          : "open";
    return done(0, { pr: `${owner}/${repo}#${number}`, state }, current.merged || queued);
  }

  const waitChecks = async (allChecks) => {
    const checks = await deps.waitChecks({
      owner,
      repo,
      number,
      target,
      timeoutMs: spec.timeoutMs,
      ...(allChecks ? { allChecks: true } : {}),
    });
    if (checks.exitCode === 0) return null;
    const { exitCode, kind: _kind, target: _target, ...rest } = checks;
    return { exitCode, pr: `${owner}/${repo}#${number}`, ...rest, merged: false };
  };
  const required = await waitChecks(false);
  if (required) return required;

  let status = deps.inspect(target);
  let reviewWait = null;
  let policy;
  let branchUpdates = 0;
  let updatedHead = null;
  let mergeabilityProbes = 0;
  const notReady = () => ({
    ...compact(status),
    merged: false,
    ...(reviewWait ? { reviewWait } : {}),
  });
  const allGreen = () => ALL_CHECKS_GREEN_REPOS.has(status.repo);
  for (;;) {
    if (status.pr.mergeable_state === "behind") {
      policy = deps.policy(status.owner, status.repo, status.pr.base.ref);
      // A merge queue owns its integration base; do not mutate a PR that will use one.
      if (!policy.queue) {
        if (
          status.pr.state !== "open" ||
          status.pr.draft ||
          status.pr.mergeable !== true ||
          status.state === "broken" ||
          status.checks.state === "skipped"
        ) {
          return done(0, notReady(), false);
        }
        if (branchUpdates >= MAX_BRANCH_UPDATES) {
          return done(2, { ...notReady(), state: "timeout", reason: "Branch still behind after three updates" }, false);
        }
        const updated = await updateBehindBranch(spec, status, deps);
        if (!updated.head) {
          const { exitCode, ...result } = updated;
          return done(exitCode, { ...notReady(), ...result }, false);
        }
        branchUpdates += 1;
        updatedHead = updated.head;
        reviewWait = null;
        const checks = await waitChecks(false);
        if (checks) return checks;
        status = deps.inspect(target);
        if (status.head !== updatedHead) {
          return done(0, { ...notReady(), state: "waiting", reason: "Updated head changed or is not visible to inspection" }, false);
        }
        continue;
      }
    }

    if (spec.waitReviewMs && codexGateReason(status.repo, status.review, status.pr)) {
      const waited = await awaitReview(spec, status, deps);
      if (waited.result) return waited.result;
      ({ status, reviewWait } = waited);
    }
    policy = deps.policy(status.owner, status.repo, status.pr.base.ref);
    if ((allGreen() || (!policy.queue && !policy.autoMerge)) && status.checks.state === "pending") {
      // Direct merges wait for pending checks; all-green repos also wait before auto-merge/queue.
      const all = await waitChecks(true);
      if (all) return { ...all, ...(all.exitCode === 1 ? { state: "broken" } : {}), ...(reviewWait ? { reviewWait } : {}) };
      status = deps.inspect(target);
    }
    if (updatedHead && status.head !== updatedHead) {
      return done(0, { ...notReady(), state: "waiting", reason: "PR head changed after branch update" }, false);
    }
    if (allGreen() && status.checks.state === "failed") {
      return done(1, { ...notReady(), state: "broken" }, false);
    }
    // The base can advance while a review or non-required checks are running.
    if (status.pr.mergeable_state === "behind" && !policy.queue) continue;
    // A direct merge needs GitHub's answer; the queue and auto-merge wait for it themselves.
    if (!policy.queue && !policy.autoMerge && onlyMergeabilityUnknown(status)) {
      while (mergeabilityProbes < MERGEABILITY_PROBES && onlyMergeabilityUnknown(status)) {
        mergeabilityProbes += 1;
        await deps.pause(MERGEABILITY_POLL_MS);
        status = deps.inspect(target);
      }
      // The answer can show a branch that is behind, a new head or checks that started again.
      if (!onlyMergeabilityUnknown(status)) continue;
    }
    break;
  }
  const waitedFor = reviewWait ? { reviewWait } : {};
  const base = { pr: status.target, head: status.head, ...waitedFor };

  if (policy.queue || policy.autoMerge) {
    // CI already ran; the queue or auto-merge handles mergeability, but never land a draft, a
    // conflicting PR, one with unanswered blocking Codex findings, or a Codex-gated repo's PR
    // without a completed review of its current head.
    if (
      status.pr.state !== "open" ||
      status.pr.draft ||
      status.pr.mergeable === false ||
      status.blockingFindings ||
      codexGateReason(status.repo, status.review, status.pr)
    ) {
      return done(0, notReady(), false);
    }
  }
  if (policy.queue) {
    const queued = await enqueue(status, deps);
    if (!queued.queued) {
      return done(
        1,
        { ...base, state: "not-queued", method: "queue", reason: "merge queue rejected PR twice" },
        false,
      );
    }
    return done(0, { ...base, state: "queued", method: "queue" }, true, { watchQueue: true });
  }
  if (policy.autoMerge) {
    checked(
      deps.run(
        mergeArgs(status, [
          "--auto",
          policy.method,
          ...(policy.deleteBranch ? ["--delete-branch"] : []),
        ]),
      ),
      "gh pr merge",
    );
    const pr = prState(status, deps.run);
    if (!pr.merged && !pr.autoMergeRequest) {
      return done(
        1,
        { ...base, state: "not-queued", method: "auto", reason: "auto-merge was not enabled" },
        false,
      );
    }
    return done(
      0,
      { ...base, state: "auto-merge", method: "auto", mergeMethod: policy.method.slice(2) },
      true,
    );
  }
  if (status.state !== "ready") return done(0, notReady(), false);
  const merged = await merge(target, { ...deps, inspect: () => status, policy: () => policy });
  const { exitCode, merged: _merged, ...result } = merged;
  return done(exitCode, { ...result, method: "merge", ...waitedFor }, exitCode === 0);
}

const ISSUE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      title state stateReason
      labels(first: 50) { nodes { name } }
      blockedBy(first: 50) { nodes { number state repository { nameWithOwner } } }
      closedByPullRequestsReferences(first: 20, includeClosedPrs: true) { nodes { number state } }
      body
      comments(last: 100) { totalCount nodes { author { login } createdAt isMinimized body } }
    }
  }
}`;

// Shrinks issue Markdown for agents: drops HTML comments and, unless full, collapses <details>.
export function condenseMarkdown(text, full = false) {
  let result = (text ?? "").replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  if (!full) {
    result = result.replace(/<details[^>]*>([\s\S]*?)<\/details>/gi, (block, inner) => {
      const summary = inner.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)?.[1].trim() || "details";
      return `[${summary}: ${block.split("\n").length} lines hidden, --full shows them]`;
    });
  }
  return result.replace(/\n{3,}/g, "\n\n").trim();
}

// Bodies above this size print as a heading outline unless --full or --section asks for text.
const OUTLINE_THRESHOLD = 8000;

export function markdownSections(text) {
  const lines = text.split("\n");
  const sections = [];
  let fence = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const heading = !fence && line.match(/^(#{1,6})\s+(.*)$/);
    if (heading)
      sections.push({ level: heading[1].length, title: heading[2].trim(), start: index });
  });
  return sections.map((section, index) => {
    const next = sections.slice(index + 1).find((later) => later.level <= section.level);
    const end = next ? next.start : lines.length;
    return {
      ...section,
      text: lines.slice(section.start, end).join("\n").trim(),
      lines: end - section.start,
    };
  });
}

function renderBody(body, { full, sections }) {
  if (sections.length) {
    const wanted = sections.map((section) => section.toLowerCase());
    const matches = markdownSections(body).filter((section) =>
      wanted.some((needle) => section.title.toLowerCase().includes(needle)),
    );
    return matches.length
      ? matches.map((section) => section.text).join("\n\n")
      : `(no heading matches ${sections.join(", ")}; drop --section to see the outline)`;
  }
  if (full || body.length <= OUTLINE_THRESHOLD) return body || "(no body)";
  const outline = markdownSections(body).map(
    (section) => `${"  ".repeat(section.level - 1)}${section.title} (${section.lines} lines)`,
  );
  const preface = body.split(/\n#{1,6}\s/, 1)[0].trim();
  return [
    `[body is ${body.length} chars; outline below. --section <heading text> prints a section, --full prints all]`,
    ...(preface ? ["", preface.length > 1500 ? `${preface.slice(0, 1500)}…` : preface] : []),
    "",
    ...outline,
  ].join("\n");
}

export function renderIssue(target, issue, { full = false, since = null, sections = [] } = {}) {
  const state = issue.stateReason
    ? `${issue.state} (${issue.stateReason.toLowerCase()})`
    : issue.state;
  const facts = [
    issue.labels.nodes.length &&
      `labels: ${issue.labels.nodes.map((label) => label.name).join(", ")}`,
    issue.blockedBy.nodes.length &&
      `blocked by: ${issue.blockedBy.nodes
        .map((dep) => `${dep.repository.nameWithOwner}#${dep.number} ${dep.state}`)
        .join(", ")}`,
    issue.closedByPullRequestsReferences.nodes.length &&
      `closing PRs: ${issue.closedByPullRequestsReferences.nodes
        .map((pr) => `#${pr.number} ${pr.state}`)
        .join(", ")}`,
  ].filter(Boolean);
  const all = issue.comments.nodes;
  const visible = all.filter((comment) => !comment.isMinimized);
  const shown = since ? visible.filter((comment) => comment.createdAt > since) : visible;
  const notes = [
    issue.comments.totalCount > all.length &&
      `${issue.comments.totalCount - all.length} older not fetched`,
    all.length > visible.length && `${all.length - visible.length} minimized hidden`,
    since && `${visible.length - shown.length} before ${since} hidden`,
  ].filter(Boolean);
  const lines = [`${target} ${state}: ${issue.title}`];
  if (facts.length) lines.push(facts.join(" | "));
  if (!since || sections.length)
    lines.push("", renderBody(condenseMarkdown(issue.body, full), { full, sections }));
  lines.push("", `--- ${shown.length} comments${notes.length ? ` (${notes.join(", ")})` : ""}`);
  for (const comment of shown) {
    lines.push(
      "",
      `@${comment.author?.login ?? "ghost"} ${comment.createdAt.slice(0, 16).replace("T", " ")}:`,
      condenseMarkdown(comment.body, full),
    );
  }
  return `${lines.join("\n")}\n`;
}

function issue(target, options) {
  const { owner, repo, number } = parseTarget(target);
  const data = ghJson([
    "api",
    "graphql",
    "-f",
    `query=${ISSUE_QUERY}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `repo=${repo}`,
    "-F",
    `number=${number}`,
  ]);
  const found = data?.data?.repository?.issue;
  if (!found) throw new Error(`issue not found: ${owner}/${repo}#${number}`);
  process.stdout.write(renderIssue(`${owner}/${repo}#${number}`, found, options));
}

const WAIT_USAGE =
  "workctl wait pr <repo#number> | wait run <repo> <run-id> | wait pid <pid> | wait file <path> [--contains <text>] (all take [--timeout <seconds>], default 3600)";

function ghRaw(args) {
  const result = spawnSync(process.env.WORKCTL_GH ?? "gh", args, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Names from classic branch protection and all effective branch rulesets. */
function requiredCheckNames(owner, repo, number, run) {
  const prefix = `repos/${owner}/${repo}`;
  const pr = JSON.parse(checked(run(["api", `${prefix}/pulls/${number}`]), "gh api"));
  if (!pr?.base?.ref) throw new Error("Cannot determine PR base branch");
  const base = encodeURIComponent(pr.base.ref);
  const protection = optionalApi(
    `${prefix}/branches/${base}/protection`,
    run,
    /Branch not protected.*HTTP 404/i,
  );
  const rulePages = pages(`${prefix}/rules/branches/${base}?per_page=100`, run);
  if (!rulePages.every(Array.isArray)) throw new Error("Invalid branch rules response");
  const names = new Set();
  const add = (name) => {
    if (typeof name !== "string" || !name) throw new Error("Invalid required check context");
    names.add(name);
  };
  const classic = protection?.required_status_checks;
  for (const context of classic?.contexts ?? []) add(context);
  for (const check of classic?.checks ?? []) add(check.context);
  for (const rule of rulePages.flat()) {
    if (rule.type !== "required_status_checks") continue;
    if (!Array.isArray(rule.parameters?.required_status_checks)) {
      throw new Error("Invalid required status checks ruleset");
    }
    for (const check of rule.parameters.required_status_checks) add(check.context);
  }
  return names;
}

function reportedPrChecks(owner, repo, number, run, required) {
  const args = ["pr", "checks", String(number), "-R", `${owner}/${repo}`];
  if (required) args.push("--required");
  let result = run([...args, "--json", "name,bucket"]);
  let checks = null;
  if (/unknown flag: --json/.test(result.stderr)) {
    // Older gh lacks the JSON flag; read its tab-separated non-TTY output.
    result = run(args);
    checks = result.stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .filter((fields) => fields.length >= 2 && fields[0])
      .map(([name, bucket]) => ({ name, bucket }));
    if (!checks.length) checks = null;
  } else if (result.stdout.startsWith("[")) {
    checks = JSON.parse(result.stdout);
  }
  if (!checks && result.status !== 0 && !/no (required )?checks reported/i.test(result.stderr)) {
    throw new Error(result.stderr || `gh pr checks exited ${result.status}`);
  }
  return checks ?? [];
}

// A status and a check run can share a name; a passing one must not hide a failure.
function checkBuckets(checks) {
  const severity = { pass: 0, skipping: 0, pending: 1, fail: 2, cancel: 2 };
  const buckets = new Map();
  for (const { name, bucket } of checks) {
    const next = Object.hasOwn(severity, bucket) ? bucket : "pending";
    if (!buckets.has(name) || severity[next] > severity[buckets.get(name)]) {
      buckets.set(name, next);
    }
  }
  return Object.fromEntries(buckets);
}

/**
 * Required checks, or all checks when none are required (or when all is set).
 * Only resolve the required names when a probe could otherwise report success or no checks.
 */
function prChecks(owner, repo, number, run = ghRaw, all = false) {
  const reported = reportedPrChecks(owner, repo, number, run, !all);
  const buckets = checkBuckets(reported);
  if (Object.values(buckets).some((bucket) => bucket !== "pass" && bucket !== "skipping")) {
    return buckets;
  }
  const expected = requiredCheckNames(owner, repo, number, run);
  if (!all && !reported.length && !expected.size) {
    return checkBuckets(reportedPrChecks(owner, repo, number, run, false));
  }
  // GitHub filters reported required checks. In all-check mode, a non-required
  // check with the same name must not satisfy a missing required context.
  const required = all && expected.size
    ? reportedPrChecks(owner, repo, number, run, true)
    : reported;
  const names = new Set(required.map((check) => check.name));
  const missing = [...expected]
    .filter((name) => !names.has(name))
    .map((name) => ({ name, bucket: "pending" }));
  return checkBuckets([...reported, ...required, ...missing]);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function fileMatches(path, text, read = readFileSync) {
  try {
    const content = read(path, "utf8");
    return text === null || content.includes(text);
  } catch {
    return false;
  }
}

/**
 * One wait probe: `{ done: false }` while waiting, else `{ done: true, exitCode, ...details }`.
 * `elapsedMs` lets probes give up on PRs whose checks never appear.
 */
export function waitProbe(
  spec,
  { run = ghRaw, alive = processAlive, read = readFileSync, elapsedMs = 0 } = {},
) {
  if (spec.kind === "pr") {
    const checks = prChecks(spec.owner, spec.repo, spec.number, run, Boolean(spec.allChecks));
    const buckets = Object.values(checks);
    if (!buckets.length) {
      return elapsedMs >= 120_000
        ? { done: true, exitCode: 0, state: "no-checks", checks }
        : { done: false };
    }
    if (buckets.includes("pending")) return { done: false };
    const failing = Object.keys(checks).filter((name) => ["fail", "cancel"].includes(checks[name]));
    return failing.length
      ? { done: true, exitCode: 1, state: "red", failing, checks }
      : { done: true, exitCode: 0, state: "green", checks };
  }
  if (spec.kind === "run") {
    const result = run([
      "run",
      "view",
      spec.runId,
      "-R",
      `${spec.owner}/${spec.repo}`,
      "--json",
      "status,conclusion,name,url",
    ]);
    if (result.status !== 0)
      throw new Error(result.stderr || `gh run view exited ${result.status}`);
    const view = JSON.parse(result.stdout);
    if (view.status !== "completed") return { done: false };
    const green = PASS.has(view.conclusion);
    return {
      done: true,
      exitCode: green ? 0 : 1,
      state: green ? "green" : "red",
      conclusion: view.conclusion,
      name: view.name,
      url: view.url,
    };
  }
  if (spec.kind === "pid") {
    return alive(spec.pid) ? { done: false } : { done: true, exitCode: 0, state: "exited" };
  }
  return fileMatches(spec.path, spec.contains, read)
    ? { done: true, exitCode: 0, state: "matched" }
    : { done: false };
}

export function parseWait(args) {
  const [kind, ...rest] = args;
  const positional = [];
  let timeout = 3600;
  let contains = null;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === "--timeout" && rest[index + 1]) timeout = Number(rest[(index += 1)]);
    else if (rest[index] === "--contains" && rest[index + 1] !== undefined)
      contains = rest[(index += 1)];
    else if (rest[index].startsWith("--")) throw new Error(`usage: ${WAIT_USAGE}`);
    else positional.push(rest[index]);
  }
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error(`usage: ${WAIT_USAGE}`);
  const base = { kind, timeoutMs: timeout * 1000 };
  if (kind === "pr" && positional.length === 1) {
    return { ...base, ...parseTarget(positional[0]), target: positional[0] };
  }
  if (kind === "run" && positional.length === 2 && /^\d+$/.test(positional[1])) {
    const [owner, repo] = positional[0].includes("/")
      ? positional[0].split("/")
      : [ownerFor(positional[0]), positional[0]];
    return { ...base, owner, repo, runId: positional[1], target: `${owner}/${repo}` };
  }
  if (kind === "pid" && positional.length === 1 && /^\d+$/.test(positional[0])) {
    return { ...base, pid: Number(positional[0]), target: positional[0] };
  }
  if (kind === "file" && positional.length === 1) {
    return { ...base, path: positional[0], contains, target: positional[0] };
  }
  throw new Error(`usage: ${WAIT_USAGE}`);
}

/**
 * Block until the target settles, polling with backoff (GitHub: 5s growing to 60s; local: 1s
 * growing to 5s). Prints one JSON line; exit code 0 green/done, 1 red, 2 timeout.
 */
export async function wait(spec, { now = Date.now, pause = sleep, ...probeDeps } = {}) {
  const started = now();
  const remote = spec.kind === "pr" || spec.kind === "run";
  let delay = remote ? 5000 : 1000;
  const maxDelay = remote ? 60_000 : 5000;
  for (;;) {
    const elapsedMs = now() - started;
    const probe = waitProbe(spec, { ...probeDeps, elapsedMs });
    if (probe.done) {
      const { done: _done, ...result } = probe;
      return {
        kind: spec.kind,
        target: spec.target,
        ...result,
        waitedSeconds: Math.round(elapsedMs / 1000),
      };
    }
    if (elapsedMs >= spec.timeoutMs) {
      return {
        kind: spec.kind,
        target: spec.target,
        exitCode: 2,
        state: "timeout",
        waitedSeconds: Math.round(elapsedMs / 1000),
      };
    }
    await pause(Math.min(delay, Math.max(spec.timeoutMs - elapsedMs, 0)));
    delay = Math.min(Math.round(delay * 1.5), maxDelay);
  }
}

const USAGE = `usage: workctl scan [repo|owner/repo] | workctl <pr|merge> <repo#number|owner/repo#number> | ${LAND_USAGE} | workctl issue <repo#number> [--full] [--section <heading text>]... [--since <ISO time>] | ${WAIT_USAGE}`;

function emit(promise) {
  return promise.then(
    ({ exitCode, ...result }) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = exitCode;
    },
    (error) => {
      process.stderr.write(`${JSON.stringify({ error: error.message })}\n`);
      process.exitCode = 1;
    },
  );
}

export function main(argv = process.argv.slice(2)) {
  const [command, target, ...extra] = argv;
  if (command === "scan") {
    if (extra.length || (target !== undefined && !/^(?:\w[\w.-]*\/)?[\w.][\w.-]*$/.test(target))) {
      throw new Error(USAGE);
    }
    // Async; errors are reported here so synchronous callers keep JSON errors.
    return scan(SCAN_OWNERS, target ?? null).then(
      (result) => process.stdout.write(`${JSON.stringify(result)}\n`),
      (error) => {
        process.stderr.write(`${JSON.stringify({ error: error.message })}\n`);
        process.exitCode = 1;
      },
    );
  }
  if (command === "wait") {
    return emit(wait(parseWait(argv.slice(1))));
  }
  if (command === "land") {
    return emit(land(parseLand(argv.slice(1))));
  }
  if (command === "issue") {
    const options = { full: false, since: null, sections: [] };
    for (let index = 0; index < extra.length; index += 1) {
      if (extra[index] === "--full") options.full = true;
      else if (extra[index] === "--since" && extra[index + 1]) options.since = extra[(index += 1)];
      else if (extra[index] === "--section" && extra[index + 1])
        options.sections.push(extra[(index += 1)]);
      else throw new Error(USAGE);
    }
    if (!target) throw new Error(USAGE);
    return issue(target, options);
  }
  if (extra.length || !target || !["pr", "merge"].includes(command)) {
    throw new Error(USAGE);
  }
  if (command === "pr") {
    process.stdout.write(`${JSON.stringify(compact(inspect(target)))}\n`);
  } else {
    return emit(merge(target));
  }
}

if (typeof import.meta.main !== "boolean") {
  throw new Error("workctl requires Node.js 22.18+ or 24.2+ with import.meta.main support");
}

/**
 * A signal (the shell or runtime that started a background `land` or `wait` went away) would
 * end the process without a word. Say so on stderr and exit 128 plus the signal number.
 */
function reportSignals(argv = process.argv.slice(2)) {
  for (const signal of ["SIGHUP", "SIGTERM"]) {
    process.once(signal, () => {
      const error = `workctl ${argv.join(" ")} stopped by ${signal} before it finished`;
      try {
        writeSync(2, `${JSON.stringify({ error })}\n`);
      } catch {
        // stderr is gone as well; the exit code still tells.
      }
      process.exit(128 + constants.signals[signal]);
    });
  }
}

if (import.meta.main) {
  reportSignals();
  try {
    main();
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: error.message })}\n`);
    process.exitCode = 1;
  }
}
