"""BLACKBOX Sentinel — PR-based publisher with validated auto-merge.

``main`` is protected by a ruleset (changes only through pull requests, with a
required ``PR Check / validate`` status check), so Sentinel never pushes to it.
Instead it keeps a single publishing branch, ``sentinel/portfolio-sync``, that is
always *a recent main + Sentinel's generated public/data/*, keeps one pull
request open from it into ``main``, and merges that PR itself once — and only
once — the required check has passed on the exact commit being merged.

Three sub-commands, run as separate workflow steps:

``prepare`` (before ``updater.py``)
    Inspect the publishing branch and look for an open Sentinel PR. If one is
    open, copy its ``public/data/`` into the working tree so the updater builds
    on top of the not-yet-merged data (otherwise its activity events would be
    dropped). Records the branch SHA it saw, for use as a push lease.

``publish`` (after ``updater.py``)
    Build a commit whose parent is the current ``origin/main`` and whose only
    difference from it is ``public/data/``, push it to the publishing branch
    with ``--force-with-lease`` against the SHA seen by ``prepare``, then create
    the PR or reuse the open one.

``merge`` (after Sentinel state is saved)
    Wait for the required check on the PR's head commit. Merge only if it
    concluded ``success``, passing that head SHA to the merge API so GitHub
    refuses if anything else has been pushed. If GitHub refuses because
    ``main`` moved (branch out of date or conflicting), rebuild the branch on
    the new ``main`` and validate again. A failed or missing check is never
    merged; the PR and its data stay open for the next run.

Security properties:
  * The target branch is a constant and is validated; pushing to ``main`` (or
    any non-``sentinel/`` branch) raises before git is invoked.
  * Merging happens only through the pull-request merge API, so the ruleset's
    required check is still enforced server-side as well.
  * The PAT is passed to git through ``GIT_CONFIG_*`` environment variables for
    each command only: never in a remote URL, never written to ``.git/config``,
    never logged.
  * The GitHub client can list/create/edit/merge Sentinel PRs and read check
    runs. It has no approve, review, ruleset, or settings capability.
  * Standard library only, so CI can run it with ``python -I -S`` and keep
    third-party packages out of the process that holds the PAT.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

PUBLISH_BRANCH = "sentinel/portfolio-sync"
BASE_BRANCH = "main"
DATA_PATH = "public/data"
REMOTE = "origin"

# Required status check: job "validate" of the "PR Check" workflow, reported by
# the GitHub Actions app (check runs from other apps with the same name are ignored).
REQUIRED_CHECK = "validate"
CHECK_APP_SLUG = "github-actions"
MERGE_METHODS = ("squash", "merge", "rebase")

# Time limits for the merge step (seconds). MERGE_BUDGET bounds the WHOLE step,
# across every check wait and rebuild, so the workflow's step timeout (which
# tests require to exceed it) can never cut the step off mid-merge. A run that
# uses up the budget fails cleanly with the PR left open; the next run continues.
CHECK_TIMEOUT = 20 * 60        # longest wait for one commit's check
CHECK_START_TIMEOUT = 5 * 60   # check run must at least appear by then
HEAD_SYNC_TIMEOUT = 2 * 60     # PR head SHA must reflect a push by then
MERGE_BUDGET = 30 * 60         # total for the merge step, all attempts included
MAX_REBUILDS = 3

# Branches Sentinel must never write to, whatever it is configured with.
PROTECTED_BRANCHES = frozenset({"main", "master", "gh-pages", "HEAD"})

COMMIT_MESSAGE = "🤖 BLACKBOX Sentinel Sync"
PR_TITLE = "🤖 BLACKBOX Sentinel: portfolio data sync"

BOT_NAME = "github-actions[bot]"
BOT_EMAIL = "41898282+github-actions[bot]@users.noreply.github.com"

# Credential-like variables that git subprocesses never need to see.
_SECRET_ENV = ("PAT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "SENTINEL_PUBLISH_TOKEN")


class PublishError(RuntimeError):
    """A publishing failure. The step must fail."""


def log(message: str) -> None:
    print(f"[sentinel-publisher] {message}", flush=True)


def validate_target(branch: str, base: str) -> None:
    """Refuse any configuration that could write to a protected branch."""
    if (
        not branch
        or branch in PROTECTED_BRANCHES
        or branch == base
        or not branch.startswith("sentinel/")
        or branch.startswith("refs/")
    ):
        raise PublishError(f"Refusing to publish to branch {branch!r}: not a sentinel/ branch.")


# ── Git ───────────────────────────────────────────────────────────────────────


class Git:
    """Thin git wrapper. Authenticates per command; persists nothing."""

    def __init__(self, repo_dir: Path, token: str | None = None, remote: str = REMOTE):
        self.repo_dir = Path(repo_dir)
        self.remote = remote
        self._token = token

    def _env(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if k not in _SECRET_ENV}
        env["GIT_TERMINAL_PROMPT"] = "0"
        for key in [k for k in env if k in ("GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS")
                    or k.startswith(("GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"))]:
            del env[key]
        if self._token:
            # Same header actions/checkout uses, but supplied through the
            # environment of this one process instead of .git/config.
            basic = base64.b64encode(f"x-access-token:{self._token}".encode()).decode()
            env["GIT_CONFIG_COUNT"] = "1"
            env["GIT_CONFIG_KEY_0"] = "http.https://github.com/.extraheader"
            env["GIT_CONFIG_VALUE_0"] = f"AUTHORIZATION: basic {basic}"
        if extra:
            env.update(extra)
        return env

    def run(self, *args: str, extra_env: dict[str, str] | None = None, check: bool = True) -> str:
        proc = subprocess.run(
            ["git", *args],
            cwd=self.repo_dir,
            env=self._env(extra_env),
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        if check and proc.returncode != 0:
            raise PublishError(f"git {args[0]} failed: {proc.stderr.strip() or proc.stdout.strip()}")
        return proc.stdout.strip()

    def ok(self, *args: str) -> bool:
        return subprocess.run(
            ["git", *args], cwd=self.repo_dir, env=self._env(), capture_output=True
        ).returncode == 0

    def remote_branch_sha(self, branch: str) -> str | None:
        out = self.run("ls-remote", "--heads", self.remote, f"refs/heads/{branch}")
        for line in out.splitlines():
            sha, _, ref = line.partition("\t")
            if ref == f"refs/heads/{branch}":
                return sha
        return None

    def fetch_branch(self, branch: str) -> str:
        tracking = f"refs/remotes/{self.remote}/{branch}"
        self.run("fetch", "--no-tags", "--quiet", self.remote, f"+refs/heads/{branch}:{tracking}")
        return self.run("rev-parse", "--verify", f"{tracking}^{{commit}}")

    def tree_of(self, rev: str) -> str:
        return self.run("rev-parse", "--verify", f"{rev}^{{tree}}")

    def push_with_lease(self, commit: str, branch: str, expected_sha: str | None, base: str) -> None:
        validate_target(branch, base)
        ref = f"refs/heads/{branch}"
        # Empty expectation means "the branch must not exist yet".
        lease = f"--force-with-lease={ref}:{expected_sha or ''}"
        self.run("push", "--quiet", lease, self.remote, f"{commit}:{ref}")


# ── GitHub REST API ───────────────────────────────────────────────────────────


class GitHubAPIError(PublishError):
    def __init__(self, status: int, message: str):
        super().__init__(f"GitHub API returned HTTP {status}: {message}")
        self.status = status


def _head_repo(pr: dict) -> str | None:
    """``pr.head.repo.full_name``; any level may be null (e.g. deleted fork)."""
    head = pr.get("head") or {}
    repo = head.get("repo") or {}
    return repo.get("full_name")


class GitHubAPI:
    """Minimal client: Sentinel's PRs and check runs. No approve/review/admin."""

    def __init__(self, repository: str, token: str | None, api_url: str = "https://api.github.com"):
        if "/" not in repository:
            raise PublishError(f"Invalid repository {repository!r}")
        self.repository = repository
        self.owner = repository.split("/", 1)[0]
        self.api_url = api_url.rstrip("/")
        self._token = token

    def _request(self, method: str, path: str, params: dict | None = None, body: dict | None = None):
        url = f"{self.api_url}/repos/{self.repository}{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Accept", "application/vnd.github+json")
        req.add_header("X-GitHub-Api-Version", "2022-11-28")
        req.add_header("User-Agent", "blackbox-sentinel-publisher")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        if self._token:
            req.add_header("Authorization", f"Bearer {self._token}")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as exc:
            try:
                payload = json.loads(exc.read() or b"{}")
                detail = payload.get("message", "")
                errors = payload.get("errors")
                if errors:
                    detail += " " + json.dumps(errors)
            except Exception:
                detail = exc.reason or ""
            raise GitHubAPIError(exc.code, str(detail).strip()) from None
        except urllib.error.URLError as exc:
            raise PublishError(f"GitHub API request failed: {exc.reason}") from None

    def find_open_pr(self, head: str, base: str) -> dict | None:
        pulls = self._request(
            "GET", "/pulls",
            params={"state": "open", "head": f"{self.owner}:{head}", "base": base, "per_page": 10},
        ) or []
        # Only PRs whose head lives in this repository (never a fork's branch).
        own = [p for p in pulls if _head_repo(p) == self.repository]
        if not own:
            return None
        own.sort(key=lambda p: p["number"])
        if len(own) > 1:
            log(f"Warning: {len(own)} open Sentinel PRs found; reusing #{own[0]['number']}.")
        return own[0]

    def get_pr(self, number: int) -> dict:
        return self._request("GET", f"/pulls/{number}")

    def create_pr(self, head: str, base: str, title: str, body: str) -> dict:
        return self._request(
            "POST", "/pulls",
            body={"head": head, "base": base, "title": title, "body": body,
                  "maintainer_can_modify": False, "draft": False},
        )

    def update_pr(self, number: int, title: str, body: str) -> dict:
        return self._request("PATCH", f"/pulls/{number}", body={"title": title, "body": body})

    def list_check_runs(self, sha: str, name: str) -> list[dict]:
        data = self._request(
            "GET", f"/commits/{sha}/check-runs",
            params={"check_name": name, "filter": "latest", "per_page": 30},
        ) or {}
        return data.get("check_runs", [])

    def merge_pr(self, number: int, sha: str, method: str) -> dict:
        # ``sha`` pins the merge to the validated commit: GitHub returns 409 if
        # the head has changed since.
        return self._request("PUT", f"/pulls/{number}/merge", body={"sha": sha, "merge_method": method})


# ── Publisher ─────────────────────────────────────────────────────────────────


@dataclass
class PrepareResult:
    branch_sha: str      # "" when the branch does not exist
    pr_number: str       # "" when no open Sentinel PR
    overlaid: bool       # public/data/ was taken from the open PR's branch


@dataclass
class PublishResult:
    result: str          # no_changes | up_to_date | pr_updated | pr_created
    commit_sha: str = ""
    pr_number: str = ""
    pr_url: str = ""


@dataclass
class MergeResult:
    result: str          # merged | already_merged | already_on_main | closed
    merge_sha: str = ""
    pr_number: str = ""


class Publisher:
    def __init__(
        self,
        git: Git,
        api: GitHubAPI,
        branch: str = PUBLISH_BRANCH,
        base: str = BASE_BRANCH,
        data_path: str = DATA_PATH,
        run_url: str = "",
        check_name: str = REQUIRED_CHECK,
        merge_method: str = "squash",
        poll_interval: float = 20,
        check_timeout: float = CHECK_TIMEOUT,
        check_start_timeout: float = CHECK_START_TIMEOUT,
        head_sync_timeout: float = HEAD_SYNC_TIMEOUT,
        merge_budget: float = MERGE_BUDGET,
        max_rebuilds: int = MAX_REBUILDS,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
    ):
        validate_target(branch, base)
        if merge_method not in MERGE_METHODS:
            raise PublishError(f"Unsupported merge method {merge_method!r}; use one of {MERGE_METHODS}.")
        self.git = git
        self.api = api
        self.branch = branch
        self.base = base
        self.data_path = data_path.strip("/")
        self.run_url = run_url
        self.check_name = check_name
        self.merge_method = merge_method
        self.poll_interval = poll_interval
        self.check_timeout = check_timeout
        self.check_start_timeout = check_start_timeout
        self.head_sync_timeout = head_sync_timeout
        self.merge_budget = merge_budget
        self.max_rebuilds = max_rebuilds
        self._deadline: float | None = None
        self.sleep = sleep
        self.clock = clock

    # ── shared ────────────────────────────────────────────────────────────

    def _fetch_base(self) -> str:
        sha = self.git.fetch_branch(self.base)
        log(f"{self.base} is at {sha[:12]}")
        return sha

    def _fetch_publish_branch(self, expected: str) -> None:
        fetched = self.git.fetch_branch(self.branch)
        if fetched != expected:
            raise PublishError(
                f"{self.branch} moved while it was being read ({expected[:12]} → {fetched[:12]}); "
                "another writer is active. Will retry next run."
            )

    def ensure_branch_safe(self, base_sha: str, branch_sha: str) -> None:
        """The publishing branch may only ever differ from main under data_path.

        Anything else means a person committed to it; overwriting would destroy
        their work and merging would ship it unreviewed, so stop.
        """
        if not self.git.ok("merge-base", base_sha, branch_sha):
            raise PublishError(f"{self.branch} shares no history with {self.base}; refusing to touch it.")
        merge_base = self.git.run("merge-base", base_sha, branch_sha)
        changed = self.git.run("diff", "--name-only", merge_base, branch_sha).splitlines()
        foreign = [p for p in changed if p and not p.startswith(self.data_path + "/")]
        if foreign:
            listed = ", ".join(foreign[:10]) + (" …" if len(foreign) > 10 else "")
            raise PublishError(
                f"{self.branch} contains changes outside {self.data_path}/ ({listed}). "
                f"Refusing to overwrite or merge them. Move them to another branch or delete {self.branch}."
            )

    def ensure_no_data_conflict(self, base_sha: str, branch_sha: str) -> None:
        """An open PR's data must not silently replace data changed on main since.

        Sentinel owns public/data/, so this only trips if someone else changed it
        on main while a Sentinel PR was open. Overwriting or auto-merging would
        discard their change, so stop and leave everything as it is.
        """
        merge_base = self.git.run("merge-base", base_sha, branch_sha)
        changed = [p for p in self.git.run(
            "diff", "--name-only", merge_base, base_sha, "--", self.data_path).splitlines() if p]
        if changed:
            raise PublishError(
                f"{self.base} changed {self.data_path}/ after the open Sentinel PR was built "
                f"({', '.join(changed[:10])}). This is a merge conflict Sentinel will not resolve "
                "automatically: merge or close the Sentinel PR manually. Nothing was overwritten."
            )

    def check_status(self, sha: str) -> str:
        """success | failure | pending | missing for the required check on ``sha``."""
        runs = [r for r in self.api.list_check_runs(sha, self.check_name)
                if r.get("name") == self.check_name
                and (r.get("app") or {}).get("slug") == CHECK_APP_SLUG]
        if not runs:
            return "missing"
        latest = max(runs, key=lambda r: r.get("id", 0))
        if latest.get("status") != "completed":
            return "pending"
        return "success" if latest.get("conclusion") == "success" else "failure"

    # ── prepare ───────────────────────────────────────────────────────────

    def prepare(self) -> PrepareResult:
        branch_sha = self.git.remote_branch_sha(self.branch) or ""
        base_sha = self._fetch_base()
        if branch_sha:
            self._fetch_publish_branch(branch_sha)
            self.ensure_branch_safe(base_sha, branch_sha)
            log(f"{self.branch} exists at {branch_sha[:12]}")
        else:
            log(f"{self.branch} does not exist yet")

        pr = self.api.find_open_pr(self.branch, self.base)
        overlaid = False
        if pr and branch_sha:
            self.ensure_no_data_conflict(base_sha, branch_sha)
            # Build on the unmerged data so earlier events are carried forward.
            self.git.run("restore", f"--source={branch_sha}", "--worktree", "--", self.data_path)
            overlaid = True
            log(f"Open PR #{pr['number']} found; using its {self.data_path}/ as the starting point")
        else:
            log(f"No open Sentinel PR; starting from {self.data_path}/ on the checked-out commit")
        return PrepareResult(branch_sha, str(pr["number"]) if pr else "", overlaid)

    # ── publish ───────────────────────────────────────────────────────────

    def _tree_with_data(self, base_sha: str, data_source: str | None) -> str:
        """Tree = base commit's tree with data_path replaced.

        ``data_source`` None → take data_path from the working tree;
        otherwise a tree-ish (e.g. ``<commit>:public/data``) to take it from.
        """
        index = Path(self.git.run("rev-parse", "--absolute-git-dir")) / "sentinel-publish.index"
        env = {"GIT_INDEX_FILE": str(index)}
        try:
            self.git.run("read-tree", base_sha, extra_env=env)
            self.git.run("rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", self.data_path, extra_env=env)
            if data_source is None:
                if (self.git.repo_dir / self.data_path).exists():
                    self.git.run("add", "-A", "--", self.data_path, extra_env=env)
            elif self.git.ok("rev-parse", "--verify", "--quiet", data_source):
                self.git.run("read-tree", f"--prefix={self.data_path}/", data_source, extra_env=env)
            return self.git.run("write-tree", extra_env=env)
        finally:
            index.unlink(missing_ok=True)

    def _commit(self, tree: str, parent: str) -> str:
        ident = {
            "GIT_AUTHOR_NAME": BOT_NAME, "GIT_AUTHOR_EMAIL": BOT_EMAIL,
            "GIT_COMMITTER_NAME": BOT_NAME, "GIT_COMMITTER_EMAIL": BOT_EMAIL,
        }
        message = f"{COMMIT_MESSAGE}\n\nGenerated by BLACKBOX Sentinel.{' Run: ' + self.run_url if self.run_url else ''}\n"
        return self.git.run("commit-tree", tree, "-p", parent, "-m", message, extra_env=ident)

    def _pr_body(self, base_sha: str, commit_sha: str) -> str:
        changes = self.git.run("diff", "--name-status", base_sha, commit_sha, "--", self.data_path)
        files = "\n".join(f"- `{line.split(chr(9), 1)[-1]}` ({line.split(chr(9), 1)[0]})"
                          for line in changes.splitlines() if line) or "- (none)"
        run_line = f"\n**Latest run:** {self.run_url}\n" if self.run_url else ""
        return (
            "## 🤖 BLACKBOX Sentinel — portfolio data sync\n\n"
            "This pull request was generated automatically by **BLACKBOX Sentinel**, "
            "the scheduled workflow (`.github/workflows/sentinel.yml`) that collects "
            "GitHub and Hack The Box activity and regenerates the portfolio's static JSON.\n\n"
            f"### Changed files (vs `{self.base}`)\n{files}\n"
            f"{run_line}\n"
            "### How this PR works\n"
            f"- Sentinel only ever changes `{self.data_path}/`. The branch is rebuilt on the latest "
            f"`{self.base}` when needed, so it is force-updated by design.\n"
            f"- Sentinel **merges this PR automatically** ({self.merge_method}) once the required "
            f"**PR Check / {self.check_name}** check has passed on its exact head commit. "
            "If the check fails, the PR stays open and is never merged; the next run retries.\n"
            "- Merging to `main` triggers the Deploy workflow.\n"
            "- To pause automatic publishing, close this PR or disable the Sentinel workflow.\n"
            f"- Do not push manual commits to `{self.branch}`: Sentinel refuses to overwrite or merge "
            f"changes outside `{self.data_path}/`.\n"
        )

    def _ensure_pr(self, base_sha: str, commit_sha: str, pushed: bool) -> PublishResult:
        body = self._pr_body(base_sha, commit_sha)
        pr = self.api.find_open_pr(self.branch, self.base)
        if pr:
            if pushed:
                # The push already updated the PR; refreshing the description is
                # cosmetic, so a failure here must not fail the run.
                try:
                    self.api.update_pr(pr["number"], PR_TITLE, body)
                except PublishError as exc:
                    log(f"Warning: pushed, but could not refresh PR #{pr['number']} description: {exc}")
            result = "pr_updated" if pushed else "up_to_date"
            log(f"Reusing open PR #{pr['number']}: {pr.get('html_url', '')}")
            return PublishResult(result, commit_sha, str(pr["number"]), pr.get("html_url", ""))

        try:
            pr = self.api.create_pr(self.branch, self.base, PR_TITLE, body)
        except GitHubAPIError as exc:
            # 422 when a PR was opened concurrently: reuse it rather than fail.
            existing = self.api.find_open_pr(self.branch, self.base) if exc.status == 422 else None
            if not existing:
                raise PublishError(
                    f"Branch {self.branch} is pushed but the pull request could not be created ({exc}). "
                    "State is not saved; the next run will retry."
                ) from None
            pr = existing
        log(f"Opened PR #{pr['number']}: {pr.get('html_url', '')}")
        return PublishResult("pr_created", commit_sha, str(pr["number"]), pr.get("html_url", ""))

    def publish(self, expected_branch_sha: str) -> PublishResult:
        current = self.git.remote_branch_sha(self.branch) or ""
        if current != (expected_branch_sha or ""):
            raise PublishError(
                f"{self.branch} changed during this run (expected {expected_branch_sha[:12] or 'absent'}, "
                f"found {current[:12] or 'absent'}). Will retry next run."
            )
        base_sha = self._fetch_base()
        open_pr = self.api.find_open_pr(self.branch, self.base)
        if current:
            self._fetch_publish_branch(current)
            self.ensure_branch_safe(base_sha, current)
            if open_pr:
                self.ensure_no_data_conflict(base_sha, current)

        tree = self._tree_with_data(base_sha, None)
        if tree == self.git.tree_of(base_sha):
            log(f"Generated {self.data_path}/ is identical to {self.base}; nothing to publish.")
            return PublishResult("no_changes")

        if current and self.git.tree_of(current) == tree:
            if open_pr and self.check_status(current) == "failure":
                # Same data, but its validation failed last time (possibly a
                # flaky build). A fresh commit makes PR Check run again; a
                # genuine failure simply fails again and is never merged.
                log(f"{self.check_name} failed on {current[:12]}; pushing a fresh commit to re-validate.")
            else:
                log(f"{self.branch} already contains exactly this data on the latest {self.base}; no push needed.")
                return self._ensure_pr(base_sha, current, pushed=False)

        commit = self._commit(tree, base_sha)
        self.git.push_with_lease(commit, self.branch, current or None, self.base)
        log(f"Pushed {commit[:12]} to {self.branch}")
        return self._ensure_pr(base_sha, commit, pushed=True)

    # ── merge ─────────────────────────────────────────────────────────────

    def _verified_open_pr(self, number: int) -> dict:
        pr = self.api.get_pr(number)
        head, base = pr.get("head") or {}, pr.get("base") or {}
        if (head.get("ref") != self.branch or base.get("ref") != self.base
                or _head_repo(pr) != getattr(self.api, "repository", None)):
            raise PublishError(f"PR #{number} is not a {self.branch} → {self.base} PR in this repository.")
        return pr

    def _remaining(self) -> float | None:
        """Seconds left in the merge budget, or None outside merge()."""
        return None if self._deadline is None else self._deadline - self.clock()

    def _sleep_within_budget(self, seconds: float, waiting_for: str) -> None:
        remaining = self._remaining()
        if remaining is not None:
            if remaining <= 0:
                raise PublishError(
                    f"Merge time budget ({self.merge_budget / 60:.0f} min) used up while waiting for "
                    f"{waiting_for}. Not merged; the PR stays open with its data and the next run continues."
                )
            seconds = min(seconds, remaining)
        self.sleep(seconds)

    def _wait_for_pr_head(self, number: int) -> dict:
        """GitHub updates a PR's head SHA a little after a push; wait until it matches."""
        start = self.clock()
        while True:
            pr = self._verified_open_pr(number)
            if pr.get("merged") or pr.get("state") != "open":
                return pr
            remote = self.git.remote_branch_sha(self.branch)
            if pr["head"]["sha"] == remote:
                return pr
            if self.clock() - start > self.head_sync_timeout:
                raise PublishError(
                    f"PR #{number} head ({pr['head']['sha'][:12]}) does not match {self.branch} "
                    f"({(remote or 'absent')[:12]}). Not merging; next run retries."
                )
            self._sleep_within_budget(min(self.poll_interval, 5), f"PR #{number} to show the pushed commit")

    def wait_for_check(self, sha: str) -> str:
        start = self.clock()
        last = None
        while True:
            status = self.check_status(sha)
            if status != last:
                log(f"{self.check_name} on {sha[:12]}: {status}")
                last = status
            if status in ("success", "failure"):
                return status
            elapsed = self.clock() - start
            if status == "missing" and elapsed > self.check_start_timeout:
                raise PublishError(
                    f"Required check '{self.check_name}' never started for {sha[:12]}. "
                    "Is PR Check enabled and is the PR pushed with the PAT? Not merging; next run retries."
                )
            if elapsed > self.check_timeout:
                raise PublishError(
                    f"Timed out waiting for '{self.check_name}' on {sha[:12]}. "
                    "PR left open; the next run will merge it once the check passes."
                )
            self._sleep_within_budget(self.poll_interval, f"'{self.check_name}' on {sha[:12]}")

    def _rebuild_on_base(self, head: str, base_sha: str) -> bool:
        """Re-create the branch commit on the current main with the same data.

        Returns False when main already contains exactly this data.
        """
        self.ensure_no_data_conflict(base_sha, head)
        tree = self._tree_with_data(base_sha, f"{head}:{self.data_path}")
        if tree == self.git.tree_of(base_sha):
            return False
        commit = self._commit(tree, base_sha)
        self.git.push_with_lease(commit, self.branch, head, self.base)
        log(f"Rebuilt {self.branch} on {self.base} {base_sha[:12]} as {commit[:12]}")
        return True

    def merge(self, pr_number: int) -> MergeResult:
        self._deadline = self.clock() + self.merge_budget
        try:
            return self._merge(pr_number)
        finally:
            self._deadline = None

    def _merge(self, pr_number: int) -> MergeResult:
        rebuilds = 0
        while True:
            pr = self._wait_for_pr_head(pr_number)
            if pr.get("merged"):
                log(f"PR #{pr_number} is already merged.")
                return MergeResult("already_merged", pr.get("merge_commit_sha") or "", str(pr_number))
            if pr.get("state") != "open":
                # A person closed it: respect that and do not reopen or merge.
                log(f"PR #{pr_number} was closed without merging; not merging.")
                return MergeResult("closed", "", str(pr_number))

            head = pr["head"]["sha"]
            base_sha = self._fetch_base()
            self._fetch_publish_branch(head)
            self.ensure_branch_safe(base_sha, head)
            self.ensure_no_data_conflict(base_sha, head)

            if self.wait_for_check(head) != "success":
                raise PublishError(
                    f"Required check '{self.check_name}' failed on {head[:12]}. PR #{pr_number} was NOT merged; "
                    "its data stays in the PR and the next run re-validates it."
                )

            try:
                res = self.api.merge_pr(pr_number, head, self.merge_method) or {}
                log(f"Merged PR #{pr_number} ({self.merge_method}) → {str(res.get('sha', ''))[:12]}")
                return MergeResult("merged", res.get("sha", ""), str(pr_number))
            except GitHubAPIError as exc:
                if exc.status not in (405, 409, 422):
                    raise PublishError(f"Merging PR #{pr_number} failed: {exc}") from None
                refusal = exc

            # GitHub refused. Work out why before doing anything else.
            pr = self.api.get_pr(pr_number)
            if pr.get("merged"):
                return MergeResult("already_merged", pr.get("merge_commit_sha") or "", str(pr_number))
            new_base = self._fetch_base()
            if self.git.ok("merge-base", "--is-ancestor", new_base, head):
                # The branch already contains main, so this is not an out-of-date
                # or conflict problem (e.g. reviews required, method not allowed).
                raise PublishError(f"GitHub refused to merge PR #{pr_number}: {refusal}")
            if rebuilds >= self.max_rebuilds:
                raise PublishError(f"{self.base} kept moving; gave up after {rebuilds} rebuilds. Next run retries.")
            if (self._remaining() or 0) <= 0:
                raise PublishError(
                    f"Merge time budget ({self.merge_budget / 60:.0f} min) used up; not rebuilding. "
                    "The PR stays open with its data and the next run continues."
                )
            rebuilds += 1
            log(f"{self.base} moved during validation ({refusal}); rebuilding and re-validating.")
            current = self.git.remote_branch_sha(self.branch)
            if current != head:
                raise PublishError(f"{self.branch} changed during merge; not merging. Next run retries.")
            if not self._rebuild_on_base(head, new_base):
                log(f"{self.base} already contains this data; nothing left to merge.")
                return MergeResult("already_on_main", new_base, str(pr_number))


# ── CLI ───────────────────────────────────────────────────────────────────────


def _write_outputs(values: dict[str, str]) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    for key, value in values.items():
        log(f"output {key}={value}")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            for key, value in values.items():
                fh.write(f"{key}={value}\n")


def _build_from_env() -> Publisher:
    token = os.environ.get("SENTINEL_PUBLISH_TOKEN") or None
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    if not token:
        raise PublishError("SENTINEL_PUBLISH_TOKEN is not set.")
    run_url = ""
    if os.environ.get("GITHUB_RUN_ID"):
        server = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
        run_url = (f"{server}/{repository}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
                   f"/attempts/{os.environ.get('GITHUB_RUN_ATTEMPT', '1')}")
    repo_dir = Path(os.environ.get("GITHUB_WORKSPACE") or Path(__file__).resolve().parent.parent)
    return Publisher(
        Git(repo_dir, token),
        GitHubAPI(repository, token),
        run_url=run_url,
        merge_method=os.environ.get("SENTINEL_MERGE_METHOD") or "squash",
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Publish Sentinel data through a validated pull request.")
    parser.add_argument("command", choices=["prepare", "publish", "merge"])
    args = parser.parse_args(argv)
    try:
        publisher = _build_from_env()
        if args.command == "prepare":
            res = publisher.prepare()
            _write_outputs({"branch_sha": res.branch_sha, "pr_number": res.pr_number,
                            "overlaid": str(res.overlaid).lower()})
        elif args.command == "publish":
            pub = publisher.publish(os.environ.get("SENTINEL_EXPECTED_BRANCH_SHA", ""))
            _write_outputs({"result": pub.result, "commit_sha": pub.commit_sha,
                            "pr_number": pub.pr_number, "pr_url": pub.pr_url})
        else:
            number = os.environ.get("SENTINEL_PR_NUMBER", "")
            if not number.isdigit():
                raise PublishError("SENTINEL_PR_NUMBER is not set.")
            res = publisher.merge(int(number))
            _write_outputs({"result": res.result, "merge_sha": res.merge_sha})
    except PublishError as exc:
        print(f"::error title=Sentinel publishing failed::{exc}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
