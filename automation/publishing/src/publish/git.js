'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

/**
 * Git + GitHub operations for the content flow:
 *   generate → branch → validate → PR → CI → merge → deploy → verify
 *
 * Every git invocation goes through `execFile` with an argument array — never a
 * shell string — so a model-derived branch name or commit message cannot be
 * interpreted as shell syntax. The token is passed via the `http.extraheader`
 * config on a per-command basis rather than being embedded in the remote URL,
 * which keeps it out of `git remote -v`, out of `.git/config`, and out of any
 * error message that echoes the remote.
 */

class GitError extends Error {
  constructor(message, { stdout, stderr, code } = {}) {
    super(message);
    this.name = 'GitError';
    this.stdout = stdout;
    this.stderr = stderr;
    this.code = code;
  }
}

async function git(args, { cwd, token, env = process.env, execImpl = execFileAsync } = {}) {
  // actions/checkout runs with persist-credentials: true (needed so this same
  // job can push its content branch), which writes its own
  // http.https://github.com/.extraheader into .git/config. `http.extraHeader`
  // is a multi-valued config key, so simply adding ours via `-c` does not
  // replace that one — git sends BOTH Authorization headers, and GitHub's API
  // rejects the request with 400 "Duplicate header: Authorization" (seen in
  // production on publishBlog's `git fetch`, the first time a run ever
  // reached that stage). The empty `-c` entry first clears the persisted
  // value for this invocation only, before the real one is added.
  const authArgs = token
    ? [
        '-c', 'http.https://github.com/.extraheader=',
        '-c', `http.https://github.com/.extraheader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      ]
    : [];
  try {
    const { stdout, stderr } = await execImpl('git', [...authArgs, ...args], {
      cwd,
      env,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    // Node's own exec error message is just "Command failed: <cmd>" — the
    // actual reason (auth failure, DNS, "remote end hung up", ...) is git's
    // stderr, captured separately on the error object. `.split('\n')[0]`
    // used to keep only that useless first line and throw away the one
    // detail that would have explained a failure like the "git fetch
    // failed" seen in production with no diagnosable cause.
    const reason = (err.stderr || err.message || '').trim().slice(0, 500);
    throw new GitError(`git ${args[0]} failed: ${reason}`, {
      stdout: err.stdout,
      stderr: err.stderr,
      code: err.code,
    });
  }
}

/** Branch names are derived from a validated slug plus a date; assert anyway. */
function assertSafeBranchName(name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,100}$/.test(name) || name.includes('..')) {
    throw new GitError(`Unsafe branch name: "${name}"`);
  }
  return name;
}

async function configureIdentity(cwd, { name, email, token }) {
  await git(['config', 'user.name', name], { cwd, token });
  await git(['config', 'user.email', email], { cwd, token });
}

async function createBranch(cwd, branch, { baseBranch = 'main', token } = {}) {
  assertSafeBranchName(branch);
  // A bare `git fetch` failure here is almost always a transient network/API
  // hiccup rather than something retrying can't fix (unlike an auth or
  // not-found error, which fails identically every time) — one retry with a
  // short pause clears it without masking a real, persistent failure.
  let lastErr;
  for (let attempt = 0; attempt <= 1; attempt += 1) {
    try {
      await git(['fetch', 'origin', baseBranch], { cwd, token });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  if (lastErr) throw lastErr;
  await git(['checkout', '-B', branch, `origin/${baseBranch}`], { cwd, token });
  return branch;
}

async function commitPaths(cwd, paths, message, { token } = {}) {
  if (!paths.length) throw new GitError('commitPaths called with no paths');
  await git(['add', '--', ...paths], { cwd, token });
  const status = await git(['status', '--porcelain'], { cwd, token });
  if (!status.stdout) return { committed: false, sha: null };
  // `-m` via argv: a model-authored message can contain quotes/newlines safely.
  await git(['commit', '-m', message], { cwd, token });
  const sha = await git(['rev-parse', 'HEAD'], { cwd, token });
  return { committed: true, sha: sha.stdout };
}

async function pushBranch(cwd, branch, { token, retries = 4 } = {}) {
  assertSafeBranchName(branch);
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      await git(['push', '-u', 'origin', branch], { cwd, token });
      return { pushed: true, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      // Exponential backoff per the repo's documented push convention.
      if (attempt < retries) await new Promise((r) => setTimeout(r, 2 ** (attempt + 1) * 1000));
    }
  }
  throw lastErr;
}

/** Minimal GitHub REST helper — avoids adding an SDK dependency. */
async function github(pathname, { token, method = 'GET', body, fetchImpl = globalThis.fetch } = {}) {
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const res = await fetchImpl(`${apiUrl}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'up2cloud-autopublish',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON error body */
    }
  }
  if (!res.ok) {
    throw new GitError(`GitHub API ${method} ${pathname} → ${res.status}: ${text.slice(0, 300)}`, {
      code: res.status,
    });
  }
  return json;
}

async function openPullRequest({ repository, branch, baseBranch, title, body, token, fetchImpl }) {
  const [owner, repo] = repository.split('/');
  const existing = await github(
    `/repos/${owner}/${repo}/pulls?head=${owner}:${encodeURIComponent(branch)}&state=open`,
    { token, fetchImpl },
  );
  if (Array.isArray(existing) && existing.length) {
    return { number: existing[0].number, url: existing[0].html_url, created: false };
  }
  const pr = await github(`/repos/${owner}/${repo}/pulls`, {
    token,
    method: 'POST',
    fetchImpl,
    body: { title, body, head: branch, base: baseBranch, draft: false },
  });
  return { number: pr.number, url: pr.html_url, created: true };
}

const CONTENT_BRANCH_PREFIX = 'automation/blog-';

function contentBranchName(date, slug) {
  return `${CONTENT_BRANCH_PREFIX}${date}-${slug}`.slice(0, 100);
}

/** The repo is public: a fork's branch name must not be able to stall us. */
function isContentPr(pr, repository) {
  return pr.head.repo?.full_name === repository && pr.head.ref.startsWith(CONTENT_BRANCH_PREFIX);
}

/** When the newest content PR was merged, or null if none was. */
async function lastContentMergeAt({ repository, token, fetchImpl }) {
  const [owner, repo] = repository.split('/');
  const closed = await github(
    `/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`,
    { token, fetchImpl },
  );
  const merges = closed.filter((p) => p.merged_at && isContentPr(p, repository)).map((p) => p.merged_at);
  return merges.sort().at(-1) || null;
}

/**
 * Find the draft that must be dealt with before a new article is generated:
 * an open content PR, or the newest content branch if it never got a PR.
 * Older orphan branches are ignored: they are near-duplicates of the newest.
 */
async function findPendingDraft({ repository, publishedSlugs, token, fetchImpl }) {
  const [owner, repo] = repository.split('/');
  const base = `/repos/${owner}/${repo}`;

  const open = await github(`${base}/pulls?state=open&per_page=100`, { token, fetchImpl });
  const pr = open.find((p) => isContentPr(p, repository));
  if (pr) return { branch: pr.head.ref, prNumber: pr.number, prUrl: pr.html_url };

  const refs = await github(`${base}/git/matching-refs/heads/${CONTENT_BRANCH_PREFIX}`, { token, fetchImpl });
  const newest = refs
    .map((r) => ({ branch: r.ref.replace('refs/heads/', ''), sha: r.object.sha }))
    .sort((a, b) => (a.branch < b.branch ? 1 : -1))[0];
  if (!newest) return null;

  const date = newest.branch.slice(CONTENT_BRANCH_PREFIX.length).slice(0, 10);
  if (publishedSlugs.some((slug) => contentBranchName(date, slug) === newest.branch)) return null;

  const past = await github(
    `${base}/pulls?head=${owner}:${encodeURIComponent(newest.branch)}&state=all`,
    { token, fetchImpl },
  );
  if (past.length) return null;

  const { commit } = await github(`${base}/commits/${newest.sha}`, { token, fetchImpl });
  return { ...newest, prNumber: null, message: commit.message };
}

/**
 * GITHUB_TOKEN cannot read the "Allow GitHub Actions to create and approve
 * pull requests" setting, so ask for a PR that can never exist (base → base):
 * 403 means creation is blocked, 422 means only the empty diff was refused.
 */
async function assertCanCreatePullRequests({ repository, baseBranch, token, fetchImpl }) {
  const [owner, repo] = repository.split('/');
  try {
    await github(`/repos/${owner}/${repo}/pulls`, {
      token,
      method: 'POST',
      fetchImpl,
      body: { title: 'autopublish preflight', head: baseBranch, base: baseBranch },
    });
  } catch (err) {
    if (err.code !== 422) throw err;
  }
}

/**
 * Poll PR checks until they settle. Returns the aggregate conclusion rather
 * than throwing, so the caller decides whether a red build is fatal (auto mode)
 * or merely reported (draft mode).
 */
async function waitForChecks({
  repository,
  sha,
  token,
  fetchImpl,
  timeoutMs = 25 * 60 * 1000,
  pollMs = 20_000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const [owner, repo] = repository.split('/');
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const runs = await github(`/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`, {
      token,
      fetchImpl,
    });
    const checks = runs?.check_runs || [];
    // "Awaiting approval" style gates sit in `queued` forever by design, so a
    // caller running in auto mode must treat a timeout as "not green" and skip
    // the merge rather than blocking a runner indefinitely.
    const pending = checks.filter((c) => c.status !== 'completed');
    if (checks.length && !pending.length) {
      const failed = checks.filter(
        (c) => !['success', 'skipped', 'neutral'].includes(c.conclusion),
      );
      return {
        settled: true,
        green: failed.length === 0,
        checks: checks.map((c) => ({ name: c.name, conclusion: c.conclusion })),
        failed: failed.map((c) => ({ name: c.name, conclusion: c.conclusion, url: c.html_url })),
      };
    }
    await sleep(pollMs);
  }
  return { settled: false, green: false, checks: [], failed: [], timedOut: true };
}

async function mergePullRequest({ repository, number, token, fetchImpl, method = 'squash' }) {
  const [owner, repo] = repository.split('/');
  const result = await github(`/repos/${owner}/${repo}/pulls/${number}/merge`, {
    token,
    method: 'PUT',
    fetchImpl,
    body: { merge_method: method },
  });
  if (!result?.merged) {
    throw new GitError(`Pull request #${number} did not merge: ${result?.message || 'unknown reason'}`);
  }
  return { merged: true, sha: result.sha };
}

module.exports = {
  git,
  GitError,
  configureIdentity,
  createBranch,
  commitPaths,
  pushBranch,
  openPullRequest,
  contentBranchName,
  lastContentMergeAt,
  findPendingDraft,
  assertCanCreatePullRequests,
  waitForChecks,
  mergePullRequest,
  github,
  assertSafeBranchName,
};
