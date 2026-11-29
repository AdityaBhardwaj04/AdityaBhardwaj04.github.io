"""Tests for sentinel.publisher (PR-based publishing).

Git behaviour is exercised against real, throw-away local repositories (a bare
"remote" plus fresh clones that stand in for ephemeral CI runners). GitHub is
replaced by an in-memory fake, so no network calls or real GitHub changes occur.

Run from the repo root:
    python -m pytest sentinel/tests/ -v
"""

from __future__ import annotations

import io
import json
import re
import subprocess
import sys
import urllib.error
from pathlib import Path

import pytest

_REPO_ROOT = Path(__file__).parent.parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from sentinel import publisher as pub
from sentinel.publisher import (
    Git,
    GitHubAPI,
    GitHubAPIError,
    PublishError,
    Publisher,
    validate_target,
)

BRANCH = pub.PUBLISH_BRANCH
SECRET = "ghp_TESTSECRET0123456789"


# ── Fixtures / helpers ────────────────────────────────────────────────────────


@pytest.fixture(autouse=True)
def _isolated_git(tmp_path_factory, monkeypatch):
    """Keep the developer's global git config (signing, hooks, autocrlf) out."""
    empty = tmp_path_factory.mktemp("gitcfg") / "config"
    empty.write_text("")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(empty))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    for var in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"):
        monkeypatch.delenv(var, raising=False)


def git(cwd: Path, *args: str) -> str:
    out = subprocess.run(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
         "-c", "core.autocrlf=false", "-c", "init.defaultBranch=main", *args],
        cwd=cwd, capture_output=True, text=True, check=True,
    )
    return out.stdout.strip()


def write(root: Path, rel: str, content: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8", newline="\n")


class FakeAPI:
    """In-memory GitHub. Like the real ruleset, merge_pr enforces the required
    check and the pinned head SHA server-side, and never approves anything."""

    def __init__(self, env: "Env"):
        self.env = env
        self.repository = "o/r"
        self.prs: list[dict] = []
        self.created = 0
        self.updated = 0
        self.fail_create: Exception | None = None
        self.fail_update: Exception | None = None
        # Required-check simulation: per-SHA frozen result, else default.
        # default_check is a state string or callable(sha, query_count) -> state.
        self.default_check = "success"
        self.check_state: dict[str, str] = {}
        self.check_queries: dict[str, int] = {}
        self.on_check = None
        # Merge simulation.
        self.strict = False            # "require branches to be up to date"
        self.refuse_merge: GitHubAPIError | None = None
        self.merge_calls: list[tuple] = []

    # PR records keep plain head/base strings; get_pr returns the GitHub shape.
    def find_open_pr(self, head, base):
        open_ = [p for p in self.prs if p["state"] == "open" and p["head"] == head and p["base"] == base]
        return open_[0] if open_ else None

    def get_pr(self, number):
        pr = next(p for p in self.prs if p["number"] == number)
        return {
            "number": number,
            "state": "open" if pr["state"] == "open" else "closed",
            "merged": pr["state"] == "merged",
            "merge_commit_sha": pr.get("merge_commit_sha"),
            "html_url": pr["html_url"],
            "head": {"ref": pr["head"], "sha": self.env.remote_sha(pr["head"]) or pr.get("last_head", ""),
                     "repo": {"full_name": self.repository}},
            "base": {"ref": pr["base"]},
        }

    def create_pr(self, head, base, title, body):
        if self.fail_create:
            raise self.fail_create
        assert base == "main" and head == BRANCH
        number = 100 + len(self.prs)
        pr = {"number": number, "state": "open", "head": head, "base": base, "title": title,
              "body": body, "html_url": f"https://github.test/pull/{number}"}
        self.prs.append(pr)
        self.created += 1
        return pr

    def update_pr(self, number, title, body):
        if self.fail_update:
            raise self.fail_update
        pr = next(p for p in self.prs if p["number"] == number)
        pr.update(title=title, body=body)
        self.updated += 1
        return pr

    def _state(self, sha: str) -> str:
        if sha in self.check_state:
            return self.check_state[sha]
        d = self.default_check
        state = d(sha, self.check_queries.get(sha, 0)) if callable(d) else d
        if state in ("success", "failure"):
            self.check_state[sha] = state  # completed results are final
        return state

    def list_check_runs(self, sha, name):
        self.check_queries[sha] = self.check_queries.get(sha, 0) + 1
        if self.on_check:
            self.on_check(sha, self.check_queries[sha])
        state = self._state(sha)
        if state == "missing":
            return []
        return [{"id": 1, "name": name, "app": {"slug": "github-actions"},
                 "status": "completed" if state in ("success", "failure") else "in_progress",
                 "conclusion": state if state in ("success", "failure") else None}]

    def merge_pr(self, number, sha, method):
        self.merge_calls.append((number, sha, method))
        pr = next(p for p in self.prs if p["number"] == number)
        if pr["state"] != "open":
            raise GitHubAPIError(405, "Pull Request is not mergeable")
        head = self.env.remote_sha(BRANCH)
        if sha != head:
            raise GitHubAPIError(409, "Head branch was modified. Review and try the merge again.")
        if self.refuse_merge:
            raise self.refuse_merge
        # Ruleset: the required status check must have succeeded on the head commit.
        if self.check_state.get(head) != "success":
            raise GitHubAPIError(405, 'Required status check "validate" is expected.')
        if self.strict and not self.env.is_ancestor("main", head):
            raise GitHubAPIError(405, "Head branch is out of date with the base branch")
        if not self.env.squash_onto_main(head, f"Sentinel PR #{number}"):
            raise GitHubAPIError(405, "Pull Request is not mergeable")
        pr["state"] = "merged"
        pr["merge_commit_sha"] = self.env.remote_sha("main")
        return {"sha": pr["merge_commit_sha"], "merged": True}

    def open_prs(self):
        return [p for p in self.prs if p["state"] == "open"]


class Run:
    def __init__(self):
        self.publish = None
        self.merge = None
        self.state_saved = False
        self.ok = False
        self.error: str | None = None


class Env:
    """A bare remote with a seeded main, plus helpers to emulate runs."""

    def __init__(self, tmp: Path):
        self.tmp = tmp
        self.remote = tmp / "remote.git"
        git(tmp, "init", "--bare", "-q", str(self.remote))
        seed = tmp / "seed"
        git(tmp, "clone", "-q", str(self.remote), str(seed))
        write(seed, "public/data/activity.json", '{"data": ["old"]}\n')
        write(seed, "public/data/telemetry.json", '{"data": {"n": 1}}\n')
        write(seed, "src/App.tsx", "export default 1;\n")
        write(seed, ".github/workflows/deploy.yml", "name: Deploy\n")
        git(seed, "add", "-A")
        git(seed, "commit", "-q", "-m", "init")
        git(seed, "push", "-q", "origin", "HEAD:refs/heads/main")
        self.seed = seed
        self.api = FakeAPI(self)
        self._n = 0
        self.now = 0.0
        self.sleeps = 0
        self.on_sleep = None

    def runner(self) -> Path:
        """Fresh checkout of main, like actions/checkout on a new runner."""
        self._n += 1
        work = self.tmp / f"run{self._n}"
        git(self.tmp, "clone", "-q", "--branch", "main", str(self.remote), str(work))
        return work

    def _sleep(self, seconds: float) -> None:
        self.sleeps += 1
        self.now += seconds
        if self.on_sleep:
            self.on_sleep(self.sleeps)

    def publisher(self, work: Path, token: str | None = None) -> Publisher:
        return Publisher(Git(work, token=token), self.api, run_url=f"https://github.test/runs/{self._n}",
                         sleep=self._sleep, clock=lambda: self.now)

    def full_run(self, files: dict[str, str] | None, merge: bool = True, token: str | None = None,
                 before_merge=None) -> Run:
        """Emulate one workflow run with the workflow's step conditions:

        prepare → updater writes files → publish → save state (only if all of
        that succeeded) → merge (if a PR exists). A failing step fails the job.
        """
        r = Run()
        work = self.runner()
        p = self.publisher(work, token)
        try:
            prep = p.prepare()
            for rel, content in (files or {}).items():
                write(work, rel, content)
            r.publish = p.publish(prep.branch_sha)
            r.state_saved = True
            if merge and r.publish.pr_number:
                if before_merge:
                    before_merge()
                r.merge = p.merge(int(r.publish.pr_number))
            r.ok = True
        except PublishError as exc:
            r.error = str(exc)
        return r

    def run(self, files: dict[str, str] | None, token: str | None = None):
        """Publishing only (no merge step). Returns (publish_result, state_saved)."""
        r = self.full_run(files, merge=False, token=token)
        return (r.publish if r.ok else None), r.state_saved

    def remote_sha(self, ref: str) -> str | None:
        out = git(self.tmp, "ls-remote", str(self.remote), f"refs/heads/{ref}")
        return out.split("\t")[0] if out else None

    def show(self, ref: str, path: str) -> str:
        return git(self.tmp, "--git-dir", str(self.remote), "show", f"{ref}:{path}")

    def changed_files(self, a: str, b: str) -> list[str]:
        return git(self.tmp, "--git-dir", str(self.remote), "diff", "--name-only", a, b).splitlines()

    def is_ancestor(self, a: str, b: str) -> bool:
        return subprocess.run(["git", "--git-dir", str(self.remote), "merge-base", "--is-ancestor", a, b],
                              capture_output=True).returncode == 0

    def _merger(self) -> Path:
        g = self.tmp / "merger"
        if not g.exists():
            git(self.tmp, "clone", "-q", str(self.remote), str(g))
        git(g, "fetch", "-q", "origin")
        git(g, "checkout", "-q", "-f", "-B", "main", "origin/main")
        git(g, "reset", "-q", "--hard", "origin/main")
        return g

    def squash_onto_main(self, rev: str, message: str) -> bool:
        """Squash-merge ``rev`` onto main on the remote. False on conflict."""
        g = self._merger()
        git(g, "fetch", "-q", "origin", rev)
        proc = subprocess.run(["git", "-c", "core.autocrlf=false", "-c", "user.name=GitHub",
                               "-c", "user.email=noreply@github.test", "merge", "-q", "--squash", rev],
                              cwd=g, capture_output=True, text=True)
        if proc.returncode != 0:
            git(g, "reset", "-q", "--hard", "origin/main")
            return False
        git(g, "commit", "-q", "--allow-empty", "-m", message)
        git(g, "push", "-q", "origin", "HEAD:refs/heads/main")
        return True

    def merge_pr(self, squash: bool = True, delete_branch: bool = False) -> None:
        """Simulate a human merging the open PR on GitHub."""
        pr = self.api.find_open_pr(BRANCH, "main")
        assert pr, "no open PR to merge"
        g = self._merger()
        git(g, "fetch", "-q", "origin", f"{BRANCH}:refs/remotes/origin/{BRANCH}")
        if squash:
            git(g, "merge", "-q", "--squash", f"origin/{BRANCH}")
            git(g, "commit", "-q", "-m", "Squash Sentinel PR")
        else:
            git(g, "merge", "-q", "--no-ff", "-m", "Merge Sentinel PR", f"origin/{BRANCH}")
        git(g, "push", "-q", "origin", "HEAD:refs/heads/main")
        if delete_branch:
            pr["last_head"] = self.remote_sha(BRANCH)
            git(g, "push", "-q", "origin", "--delete", BRANCH)
        pr["state"] = "merged"

    def advance_main(self, rel: str = "src/App.tsx", content: str = "export default 2;\n") -> None:
        g = self.tmp / "dev"
        if not g.exists():
            git(self.tmp, "clone", "-q", str(self.remote), str(g))
        git(g, "fetch", "-q", "origin")
        git(g, "checkout", "-q", "-f", "-B", "main", "origin/main")
        write(g, rel, content)
        git(g, "add", "-A")
        git(g, "commit", "-q", "-m", f"change {rel}")
        git(g, "push", "-q", "origin", "HEAD:refs/heads/main")


@pytest.fixture
def env(tmp_path) -> Env:
    return Env(tmp_path)


NEW = {"public/data/activity.json": '{"data": ["new"]}\n'}
NEWER = {"public/data/activity.json": '{"data": ["newer", "new"]}\n'}


# ── Behaviour ─────────────────────────────────────────────────────────────────


def test_no_changes_creates_no_branch_commit_or_pr(env):
    main_before = env.remote_sha("main")
    result, saved = env.run(None)
    assert result.result == "no_changes" and saved
    assert env.remote_sha(BRANCH) is None
    assert env.remote_sha("main") == main_before
    assert env.api.prs == []


def test_first_run_creates_branch_and_pr(env):
    main_before = env.remote_sha("main")
    result, saved = env.run(NEW)
    assert saved and result.result == "pr_created"
    assert env.remote_sha("main") == main_before, "main must never be written"
    assert env.show(BRANCH, "public/data/activity.json") == '{"data": ["new"]}'
    # The branch is main + exactly one commit touching only public/data/.
    assert git(env.tmp, "--git-dir", str(env.remote), "rev-parse", f"{BRANCH}~1") == main_before
    assert env.changed_files("main", BRANCH) == ["public/data/activity.json"]
    pr = env.api.open_prs()[0]
    assert pr["base"] == "main" and pr["head"] == BRANCH
    assert "BLACKBOX Sentinel" in pr["title"] and "generated automatically" in pr["body"]
    assert "public/data/activity.json" in pr["body"]


def test_existing_pr_is_updated_not_duplicated(env):
    env.run(NEW)
    first_sha = env.remote_sha(BRANCH)
    result, saved = env.run(NEWER)
    assert saved and result.result == "pr_updated"
    assert env.remote_sha(BRANCH) != first_sha
    assert env.show(BRANCH, "public/data/activity.json") == '{"data": ["newer", "new"]}'
    assert len(env.api.prs) == 1 and env.api.created == 1 and env.api.updated == 1


def test_open_pr_data_is_carried_into_next_run(env):
    """prepare() must start the updater from the unmerged PR data, not main's."""
    env.run(NEW)
    work = env.runner()
    prep = env.publisher(work).prepare()
    assert prep.overlaid and prep.pr_number
    assert (work / "public/data/activity.json").read_text() == '{"data": ["new"]}\n'


def test_repeated_runs_without_changes_are_idempotent(env):
    env.run(NEW)
    sha = env.remote_sha(BRANCH)
    for _ in range(3):
        result, saved = env.run(None)  # updater finds nothing new
        assert saved and result.result == "up_to_date"
    assert env.remote_sha(BRANCH) == sha, "no new commits/pushes"
    assert len(env.api.prs) == 1 and env.api.created == 1


def test_branch_rebased_when_main_moves(env):
    env.run(NEW)
    env.advance_main()
    result, saved = env.run(None)
    assert saved and result.result == "pr_updated"
    main_sha = env.remote_sha("main")
    assert git(env.tmp, "--git-dir", str(env.remote), "rev-parse", f"{BRANCH}~1") == main_sha
    assert env.changed_files("main", BRANCH) == ["public/data/activity.json"]
    assert env.show(BRANCH, "src/App.tsx") == "export default 2;"


def test_branch_exists_without_pr_gets_pr(env):
    """Previous run pushed the branch but failed before creating the PR."""
    env.api.fail_create = GitHubAPIError(403, "Resource not accessible by personal access token")
    result, saved = env.run(NEW)
    assert result is None and not saved, "state must not be saved"
    assert env.remote_sha(BRANCH) is not None and env.api.prs == []

    env.api.fail_create = None
    result, saved = env.run(NEW)  # state was not saved, so the change is regenerated
    assert saved and result.result == "pr_created"
    assert len(env.api.open_prs()) == 1


def test_identical_branch_without_pr_creates_pr_without_push(env):
    env.api.fail_create = GitHubAPIError(502, "Bad gateway")
    env.run(NEW)
    sha = env.remote_sha(BRANCH)
    env.api.fail_create = None
    result, saved = env.run(NEW)  # regenerated identical bytes
    assert saved and result.result == "pr_created"
    assert env.remote_sha(BRANCH) == sha


def test_pr_creation_race_reuses_existing_pr(env):
    """422 'already exists' (opened concurrently) is resolved by reusing that PR."""
    env.run(NEW)
    pr = env.api.open_prs()[0]
    pr["state"] = "closed"  # pretend it is invisible at lookup time...
    original_find = env.api.find_open_pr
    calls = {"n": 0}

    def flaky_find(head, base):
        calls["n"] += 1
        # prepare, publish, _ensure_pr lookups see nothing; the lookup after
        # the 422 finds it.
        if calls["n"] == 4:
            pr["state"] = "open"
        return original_find(head, base)

    env.api.find_open_pr = flaky_find
    env.api.fail_create = GitHubAPIError(422, "A pull request already exists")
    result, saved = env.run(NEWER)
    assert saved and result.result == "pr_created" and result.pr_number == str(pr["number"])
    assert len(env.api.prs) == 1


@pytest.mark.parametrize("squash", [True, False])
def test_previously_merged_pr_then_new_data_opens_new_pr(env, squash):
    env.run(NEW)
    env.merge_pr(squash=squash)
    assert env.show("main", "public/data/activity.json") == '{"data": ["new"]}'

    result, saved = env.run(None)  # nothing new after merge
    assert saved and result.result == "no_changes"
    assert env.api.created == 1

    result, saved = env.run(NEWER)
    assert saved and result.result == "pr_created"
    assert len(env.api.open_prs()) == 1 and env.api.created == 2
    assert env.changed_files("main", BRANCH) == ["public/data/activity.json"]


def test_branch_deleted_after_merge_is_recreated(env):
    env.run(NEW)
    env.merge_pr(delete_branch=True)
    assert env.remote_sha(BRANCH) is None
    result, saved = env.run(NEWER)
    assert saved and result.result == "pr_created"
    assert env.remote_sha(BRANCH) is not None


def test_pr_description_update_failure_does_not_block_publish(env):
    env.run(NEW)
    env.api.fail_update = GitHubAPIError(500, "boom")
    result, saved = env.run(NEWER)
    assert saved and result.result == "pr_updated"
    assert env.show(BRANCH, "public/data/activity.json") == '{"data": ["newer", "new"]}'


def test_push_failure_fails_run_and_keeps_state_unsaved(env, monkeypatch):
    original = Git.run

    def failing(self, *args, **kw):
        if args and args[0] == "push":
            raise PublishError("git push failed: remote rejected")
        return original(self, *args, **kw)

    monkeypatch.setattr(Git, "run", failing)
    result, saved = env.run(NEW)
    assert result is None and not saved
    assert env.remote_sha(BRANCH) is None and env.api.prs == []


def test_concurrent_branch_update_is_detected(env):
    """Branch moved between prepare and publish → lease check fails, no overwrite."""
    env.run(NEW)
    work = env.runner()
    p = env.publisher(work)
    prep = p.prepare()
    # Another writer updates the branch meanwhile.
    other = env.runner()
    p2 = env.publisher(other)
    prep2 = p2.prepare()
    write(other, "public/data/activity.json", '{"data": ["other"]}\n')
    p2.publish(prep2.branch_sha)
    moved_to = env.remote_sha(BRANCH)

    write(work, "public/data/activity.json", '{"data": ["mine"]}\n')
    with pytest.raises(PublishError, match="changed during this run"):
        p.publish(prep.branch_sha)
    assert env.remote_sha(BRANCH) == moved_to


def test_force_with_lease_rejects_stale_expectation(env):
    env.run(NEW)
    work = env.runner()
    g = Git(work)
    with pytest.raises(PublishError):
        g.push_with_lease(git(work, "rev-parse", "HEAD"), BRANCH, "0" * 40, "main")


def test_manual_commits_on_branch_are_never_overwritten(env):
    env.run(NEW)
    human = env.runner()
    git(human, "fetch", "-q", "origin", f"{BRANCH}:{BRANCH}")
    git(human, "checkout", "-q", BRANCH)
    write(human, "src/App.tsx", "export default 'manual';\n")
    git(human, "commit", "-q", "-am", "manual edit")
    git(human, "push", "-q", "origin", BRANCH)
    sha = env.remote_sha(BRANCH)

    work = env.runner()
    with pytest.raises(PublishError, match="outside public/data"):
        env.publisher(work).prepare()
    result, saved = env.run(NEWER)
    assert result is None and not saved
    assert env.remote_sha(BRANCH) == sha


def test_branch_with_github_update_merge_is_still_safe(env):
    """'Update branch' on GitHub merges main into the PR branch; that is allowed."""
    env.run(NEW)
    env.advance_main()
    g = env.runner()
    git(g, "fetch", "-q", "origin", f"{BRANCH}:{BRANCH}")
    git(g, "checkout", "-q", BRANCH)
    git(g, "merge", "-q", "--no-edit", "origin/main")
    git(g, "push", "-q", "origin", BRANCH)
    result, saved = env.run(NEWER)
    assert saved and result.result == "pr_updated"
    assert env.changed_files("main", BRANCH) == ["public/data/activity.json"]


def test_deleted_data_file_is_published(env):
    env.run(NEW)
    work = env.runner()
    p = env.publisher(work)
    prep = p.prepare()
    (work / "public/data/telemetry.json").unlink()
    p.publish(prep.branch_sha)
    assert env.changed_files("main", BRANCH) == ["public/data/activity.json", "public/data/telemetry.json"]


def test_non_data_working_tree_changes_are_never_published(env):
    work = env.runner()
    p = env.publisher(work)
    prep = p.prepare()
    write(work, "public/data/activity.json", '{"data": ["new"]}\n')
    write(work, "src/App.tsx", "stray local edit\n")
    write(work, "sentinel/data/previous_state.json", "{}\n")
    p.publish(prep.branch_sha)
    assert env.changed_files("main", BRANCH) == ["public/data/activity.json"]


# ── Automatic merge ───────────────────────────────────────────────────────────


def test_auto_merge_after_successful_check(env):
    main_before = env.remote_sha("main")
    r = env.full_run(NEW)
    assert r.ok and r.state_saved, r.error
    assert r.publish.result == "pr_created" and r.merge.result == "merged"
    assert env.show("main", "public/data/activity.json") == '{"data": ["new"]}'
    assert env.changed_files(main_before, "main") == ["public/data/activity.json"]
    assert env.api.open_prs() == []
    # Merged exactly the validated head commit, with the configured method.
    (number, sha, method), = env.api.merge_calls
    assert env.api.check_state[sha] == "success" and method == "squash"


def test_waits_for_pending_check_then_merges(env):
    env.api.default_check = lambda sha, n: "pending" if n < 4 else "success"
    r = env.full_run(NEW)
    assert r.ok and r.merge.result == "merged"
    assert env.sleeps >= 3
    assert len(env.api.merge_calls) == 1, "merge attempted only after success"


def test_failed_check_is_never_merged_and_data_is_kept(env):
    env.api.default_check = "failure"
    main_before = env.remote_sha("main")
    r = env.full_run(NEW)
    assert not r.ok and "NOT merged" in r.error
    assert r.state_saved, "data is safely in the PR, so state is saved before merging"
    assert env.api.merge_calls == [], "merge must not even be attempted"
    assert env.remote_sha("main") == main_before
    assert len(env.api.open_prs()) == 1
    assert env.show(BRANCH, "public/data/activity.json") == '{"data": ["new"]}'


def test_failed_check_is_retried_next_run_with_fresh_commit(env):
    env.api.default_check = "failure"
    env.full_run(NEW)
    failed_head = env.remote_sha(BRANCH)
    env.api.default_check = "success"  # e.g. the failure was a flaky build

    r = env.full_run(None)  # nothing new from providers
    assert r.ok and r.publish.result == "pr_updated" and r.merge.result == "merged"
    assert env.api.check_state[failed_head] == "failure"
    assert all(sha != failed_head for _, sha, _ in env.api.merge_calls)
    assert env.show("main", "public/data/activity.json") == '{"data": ["new"]}'
    assert env.api.created == 1, "same PR reused, no duplicates"


def test_persistent_check_failure_never_merges(env):
    env.api.default_check = "failure"
    main_before = env.remote_sha("main")
    for _ in range(3):
        r = env.full_run(None if env.api.prs else NEW)
        assert not r.ok
    assert env.api.merge_calls == [] and env.remote_sha("main") == main_before
    assert env.api.created == 1


def test_check_that_never_starts_blocks_merge(env):
    env.api.default_check = "missing"
    r = env.full_run(NEW)
    assert not r.ok and "never started" in r.error
    assert env.api.merge_calls == [] and len(env.api.open_prs()) == 1


def test_only_github_actions_check_counts(env):
    """A same-named check from another app must not unlock the merge."""
    original = env.api.list_check_runs

    def spoofed(sha, name):
        runs = original(sha, name)
        return [{"id": 99, "name": name, "app": {"slug": "some-other-app"},
                 "status": "completed", "conclusion": "success"}] + [
            {**x, "app": {"slug": "github-actions"}} for x in runs]

    env.api.list_check_runs = spoofed
    env.api.default_check = "missing"
    r = env.full_run(NEW)
    assert not r.ok and env.api.merge_calls == []


def test_check_timeout_then_next_run_merges(env):
    env.api.default_check = "pending"
    r = env.full_run(NEW)
    assert not r.ok and "Timed out" in r.error and r.state_saved
    head = env.remote_sha(BRANCH)
    env.api.default_check = "success"
    r = env.full_run(None)
    assert r.ok and r.publish.result == "up_to_date" and r.merge.result == "merged"
    assert env.api.merge_calls[-1][1] == head, "no new push needed; same commit merged"


def test_merge_retry_after_transient_api_error(env):
    env.api.refuse_merge = GitHubAPIError(502, "Bad gateway")
    r = env.full_run(NEW)
    assert not r.ok and len(env.api.open_prs()) == 1
    env.api.refuse_merge = None
    r = env.full_run(None)
    assert r.ok and r.merge.result == "merged"
    assert env.api.created == 1


def test_main_moved_without_strict_rule_merges_directly(env):
    r = env.full_run(NEW, before_merge=env.advance_main)
    assert r.ok and r.merge.result == "merged"
    assert env.show("main", "src/App.tsx") == "export default 2;"
    assert env.show("main", "public/data/activity.json") == '{"data": ["new"]}'


def test_out_of_date_branch_is_rebuilt_revalidated_and_merged(env):
    env.api.strict = True
    r = env.full_run(NEW, before_merge=env.advance_main)
    assert r.ok and r.merge.result == "merged", r.error
    assert len(env.api.merge_calls) == 2, "refused once (out of date), then merged"
    first, second = env.api.merge_calls[0][1], env.api.merge_calls[1][1]
    assert first != second and env.api.check_state[second] == "success"
    assert env.show("main", "src/App.tsx") == "export default 2;"
    assert env.show("main", "public/data/activity.json") == '{"data": ["new"]}'


def test_rebuilt_commit_that_fails_check_is_not_merged(env):
    env.api.strict = True
    first_head = {}

    def policy(sha, n):
        first_head.setdefault("sha", sha)
        return "success" if sha == first_head["sha"] else "failure"

    env.api.default_check = policy
    main_before_merge = {}

    def move():
        env.advance_main()
        main_before_merge["sha"] = env.remote_sha("main")

    r = env.full_run(NEW, before_merge=move)
    assert not r.ok and "NOT merged" in r.error
    assert env.remote_sha("main") == main_before_merge["sha"]


def test_data_conflict_on_main_is_not_auto_resolved(env):
    human = '{"data": ["edited by hand"]}\n'
    r = env.full_run(NEW, before_merge=lambda: env.advance_main("public/data/activity.json", human))
    assert not r.ok and "merge conflict" in r.error
    assert env.api.merge_calls == []
    assert env.show("main", "public/data/activity.json") == human.strip()
    assert len(env.api.open_prs()) == 1

    # Next run also refuses (before generating anything), so nothing is
    # overwritten and state is not advanced until a person resolves it.
    r = env.full_run(NEWER)
    assert not r.ok and not r.state_saved and "merge conflict" in r.error
    assert env.show("main", "public/data/activity.json") == human.strip()


def test_pr_already_merged_by_someone_else(env):
    r = env.full_run(NEW, before_merge=env.merge_pr)
    assert r.ok and r.merge.result == "already_merged"
    assert env.api.merge_calls == []


def test_pr_closed_by_person_is_respected(env):
    def close():
        env.api.open_prs()[0]["state"] = "closed"

    main_before = env.remote_sha("main")
    r = env.full_run(NEW, before_merge=close)
    assert r.ok and r.merge.result == "closed"
    assert env.api.merge_calls == [] and env.remote_sha("main") == main_before


def test_merge_refused_for_other_reason_fails_without_rebuild(env):
    env.api.refuse_merge = GitHubAPIError(405, "At least 1 approving review is required")
    r = env.full_run(NEW)
    assert not r.ok and "approving review" in r.error
    assert len(env.api.merge_calls) == 1


def test_unvalidated_commit_pushed_during_wait_is_not_merged(env):
    """Someone pushes to the branch after validation: the pinned SHA blocks it."""
    pushed = {}

    def sneak_push(sha, n):
        if pushed:
            return
        pushed["done"] = True
        g = env.runner()
        git(g, "fetch", "-q", "origin", f"{BRANCH}:{BRANCH}")
        git(g, "checkout", "-q", BRANCH)
        write(g, "public/data/activity.json", '{"data": ["sneaky"]}\n')
        git(g, "commit", "-q", "-am", "sneaky")
        git(g, "push", "-q", "-f", "origin", BRANCH)

    env.api.on_check = sneak_push
    main_before = env.remote_sha("main")
    r = env.full_run(NEW)
    assert not r.ok
    assert env.remote_sha("main") == main_before
    assert "sneaky" not in env.show("main", "public/data/activity.json")


def test_repeated_automated_runs_no_duplicates(env):
    r1 = env.full_run(NEW)
    r2 = env.full_run(None)
    r3 = env.full_run(NEWER)
    r4 = env.full_run(None)
    assert [r.ok for r in (r1, r2, r3, r4)] == [True] * 4
    assert r1.merge.result == "merged" and r3.merge.result == "merged"
    assert r2.publish.result == r4.publish.result == "no_changes"
    assert r2.merge is None and r4.merge is None
    assert env.api.created == 2 and env.api.open_prs() == []
    assert len(env.api.merge_calls) == 2
    assert env.show("main", "public/data/activity.json") == '{"data": ["newer", "new"]}'


def test_branch_deleted_on_merge_setting_is_handled(env):
    env.full_run(NEW, merge=False)
    env.merge_pr(delete_branch=True)
    r = env.full_run(NEWER)
    assert r.ok and r.publish.result == "pr_created" and r.merge.result == "merged"


def test_merge_budget_bounds_total_time_across_rebuilds(env):
    """Each attempt waits 15 min, then main moves again: the 30-min budget stops it."""
    env.api.strict = True
    first_seen: dict[str, float] = {}

    def slow_check(sha, n):
        first_seen.setdefault(sha, env.now)
        return "success" if env.now - first_seen[sha] >= 15 * 60 else "pending"

    env.api.default_check = slow_check
    original_merge = env.api.merge_pr

    def main_keeps_moving(number, sha, method):
        env.advance_main(content=f"export default {len(env.api.merge_calls) + 10};\n")
        return original_merge(number, sha, method)

    env.api.merge_pr = main_keeps_moving
    r = env.full_run(NEW)
    assert not r.ok and "budget" in r.error
    assert r.state_saved and len(env.api.open_prs()) == 1
    assert env.now <= pub.MERGE_BUDGET, "never waits past the budget"
    assert len(env.api.merge_calls) <= pub.MAX_REBUILDS
    assert "new" not in env.show("main", "public/data/activity.json")


def test_check_wait_never_sleeps_past_budget(env):
    work = env.runner()
    p = Publisher(Git(work), env.api, merge_budget=100, poll_interval=30, check_timeout=10_000,
                  check_start_timeout=10_000, sleep=env._sleep, clock=lambda: env.now)
    prep = p.prepare()
    write(work, "public/data/activity.json", '{"data": ["new"]}\n')
    res = p.publish(prep.branch_sha)
    env.api.default_check = "pending"
    with pytest.raises(PublishError, match="budget"):
        p.merge(int(res.pr_number))
    assert env.now == 100
    assert env.api.merge_calls == []


def test_default_time_limits_are_consistent():
    assert pub.CHECK_START_TIMEOUT < pub.CHECK_TIMEOUT <= pub.MERGE_BUDGET
    assert pub.HEAD_SYNC_TIMEOUT < pub.MERGE_BUDGET
    p = Publisher.__init__.__defaults__
    assert pub.MERGE_BUDGET in p and pub.CHECK_TIMEOUT in p


def test_invalid_merge_method_rejected(env):
    with pytest.raises(PublishError):
        Publisher(Git(env.seed), env.api, merge_method="force")


# ── Safety: main can never be written ─────────────────────────────────────────


@pytest.mark.parametrize("branch", ["main", "master", "HEAD", "refs/heads/main", "feature/x", "", "gh-pages"])
def test_validate_target_rejects_non_sentinel_branches(branch):
    with pytest.raises(PublishError):
        validate_target(branch, "main")


def test_push_to_main_refused_before_git_runs(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(pub.subprocess, "run", lambda *a, **k: calls.append(a))
    with pytest.raises(PublishError):
        Git(tmp_path).push_with_lease("abc", "main", None, "main")
    assert calls == []


def test_publisher_refuses_main_as_target(env):
    with pytest.raises(PublishError):
        Publisher(Git(env.seed), env.api, branch="main")


def test_full_run_never_pushes_main(env, monkeypatch):
    pushes = []
    original = Git.run

    def spy(self, *args, **kw):
        if args and args[0] == "push":
            pushes.append(args)
        return original(self, *args, **kw)

    monkeypatch.setattr(Git, "run", spy)
    env.run(NEW)
    env.run(NEWER)
    env.advance_main()
    env.run(None)
    assert pushes
    for args in pushes:
        refspecs = [a for a in args if ":" in a and not a.startswith("--")]
        assert refspecs and all(r.endswith(f":refs/heads/{BRANCH}") for r in refspecs)
        assert not any("refs/heads/main" in a and not a.startswith("--force-with-lease") for a in args)


# ── Credentials ───────────────────────────────────────────────────────────────


def test_token_is_never_persisted_or_logged(env, capsys):
    result, saved = env.run(NEW, token=SECRET)
    assert saved
    work = env.tmp / "run1"
    assert SECRET not in (work / ".git" / "config").read_text()
    assert git(work, "remote", "get-url", "origin") == str(env.remote)
    out = capsys.readouterr()
    assert SECRET not in out.out + out.err


def test_git_env_carries_auth_header_only_in_process_env(tmp_path, monkeypatch):
    monkeypatch.setenv("PAT_TOKEN", SECRET)
    monkeypatch.setenv("SENTINEL_PUBLISH_TOKEN", SECRET)
    e = Git(tmp_path, token=SECRET)._env()
    assert "PAT_TOKEN" not in e and "SENTINEL_PUBLISH_TOKEN" not in e
    assert e["GIT_CONFIG_KEY_0"] == "http.https://github.com/.extraheader"
    assert SECRET not in e["GIT_CONFIG_VALUE_0"]  # base64, and only in this env
    assert "GIT_CONFIG_COUNT" not in Git(tmp_path)._env()


# ── GitHub API client ─────────────────────────────────────────────────────────


def test_api_client_cannot_approve_review_or_change_settings():
    names = {n.lower() for n in dir(GitHubAPI) if not n.startswith("__")}
    for word in ("approve", "review", "ruleset", "protection", "bypass", "setting", "dispatch", "rerun"):
        assert not any(word in n for n in names), word


def test_api_merge_pins_sha(monkeypatch):
    seen = {}

    def fake_urlopen(req, timeout):
        seen.update(method=req.get_method(), url=req.full_url, body=json.loads(req.data))
        return _Resp(b'{"sha": "m1", "merged": true}')

    monkeypatch.setattr(pub.urllib.request, "urlopen", fake_urlopen)
    GitHubAPI("o/r", SECRET).merge_pr(5, "a" * 40, "squash")
    assert seen["method"] == "PUT" and seen["url"].endswith("/repos/o/r/pulls/5/merge")
    assert seen["body"] == {"sha": "a" * 40, "merge_method": "squash"}


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_api_find_open_pr_ignores_forks_and_sends_auth(monkeypatch):
    seen = {}

    def fake_urlopen(req, timeout):
        seen["url"] = req.full_url
        seen["auth"] = req.get_header("Authorization")
        return _Resp(json.dumps([
            {"number": 7, "head": {"repo": {"full_name": "evil/repo"}}},
            {"number": 9, "head": {"repo": {"full_name": "o/r"}}},
        ]).encode())

    monkeypatch.setattr(pub.urllib.request, "urlopen", fake_urlopen)
    pr = GitHubAPI("o/r", SECRET).find_open_pr(BRANCH, "main")
    assert pr["number"] == 9
    assert "head=o%3Asentinel%2Fportfolio-sync" in seen["url"] and "state=open" in seen["url"]
    assert seen["auth"] == f"Bearer {SECRET}"


def test_api_find_open_pr_tolerates_null_head_or_repo(monkeypatch):
    def fake_urlopen(req, timeout):
        return _Resp(json.dumps([
            {"number": 1},                                    # no head at all
            {"number": 2, "head": None},                      # null head
            {"number": 3, "head": {"repo": None}},            # deleted fork
            {"number": 4, "head": {"repo": {"full_name": None}}},
            {"number": 8, "head": {"repo": {"full_name": "o/r"}}},
        ]).encode())

    monkeypatch.setattr(pub.urllib.request, "urlopen", fake_urlopen)
    assert GitHubAPI("o/r", SECRET).find_open_pr(BRANCH, "main")["number"] == 8


def test_api_find_open_pr_returns_none_when_only_null_repos(monkeypatch):
    monkeypatch.setattr(pub.urllib.request, "urlopen",
                        lambda req, timeout: _Resp(b'[{"number": 3, "head": {"repo": null}}]'))
    assert GitHubAPI("o/r", SECRET).find_open_pr(BRANCH, "main") is None


def test_merge_rejects_pr_with_null_head_repo_cleanly(env):
    env.run(NEW)
    number = env.api.open_prs()[0]["number"]
    original = env.api.get_pr

    def null_repo(n):
        pr = original(n)
        pr["head"]["repo"] = None
        return pr

    env.api.get_pr = null_repo
    with pytest.raises(PublishError, match="not a sentinel/portfolio-sync"):
        env.publisher(env.runner()).merge(number)
    assert env.api.merge_calls == []


def test_api_errors_do_not_leak_token(monkeypatch):
    def fake_urlopen(req, timeout):
        raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {},
                                     io.BytesIO(b'{"message": "Resource not accessible"}'))

    monkeypatch.setattr(pub.urllib.request, "urlopen", fake_urlopen)
    with pytest.raises(GitHubAPIError) as exc:
        GitHubAPI("o/r", SECRET).create_pr(BRANCH, "main", "t", "b")
    assert exc.value.status == 403 and SECRET not in str(exc.value)


def test_cli_exit_code_nonzero_on_failure(monkeypatch, capsys):
    monkeypatch.delenv("SENTINEL_PUBLISH_TOKEN", raising=False)
    assert pub.main(["publish"]) == 1
    assert "::error" in capsys.readouterr().out


# ── Workflow contract ─────────────────────────────────────────────────────────

_WORKFLOW = (_REPO_ROOT / ".github" / "workflows" / "sentinel.yml").read_text(encoding="utf-8")


def _steps(text: str) -> dict[str, str]:
    parts = re.split(r"\n      - name: ", text)
    return {p.splitlines()[0].strip(): p for p in parts[1:]}


def test_workflow_never_pushes_main_or_dispatches_deploy():
    assert "git push" not in _WORKFLOW
    assert "HEAD:main" not in _WORKFLOW
    assert "repository_dispatch" not in _WORKFLOW and "/dispatches" not in _WORKFLOW
    assert "x-access-token:" not in _WORKFLOW  # no token in remote URLs
    assert "git remote set-url" not in _WORKFLOW


def test_workflow_token_is_read_only_and_credentials_not_persisted():
    top = _WORKFLOW.split("jobs:")[0]
    assert re.search(r"permissions:\s*\n\s+contents: read", top)
    assert "contents: write" not in _WORKFLOW
    assert "pull-requests: write" not in _WORKFLOW
    assert "persist-credentials: false" in _WORKFLOW


def test_workflow_schedule_and_manual_trigger_kept():
    assert 'cron: "0 */6 * * *"' in _WORKFLOW and "workflow_dispatch:" in _WORKFLOW
    assert "group: sentinel" in _WORKFLOW and "cancel-in-progress: false" in _WORKFLOW


def test_workflow_saves_state_only_after_publish():
    steps = _steps(_WORKFLOW)
    order = list(steps)
    assert order.index("Prepare Publishing Branch") < order.index("Run BLACKBOX Sentinel") \
        < order.index("Publish Pull Request") < order.index("Save Sentinel State")
    assert "if: success()" in steps["Save Sentinel State"]
    assert "continue-on-error" not in steps["Publish Pull Request"]
    assert "publisher.py publish" in steps["Publish Pull Request"]
    assert "steps.prepare.outputs.branch_sha" in steps["Publish Pull Request"]


def test_workflow_merges_only_after_state_saved_and_publish_succeeded():
    steps = _steps(_WORKFLOW)
    order = list(steps)
    merge = steps["Merge Validated Pull Request"]
    assert order.index("Save Sentinel State") < order.index("Merge Validated Pull Request")
    assert "success()" in merge and "steps.publish.outputs.pr_number != ''" in merge
    assert "publisher.py merge" in merge and "continue-on-error" not in merge
    assert "timeout-minutes" in merge


def _timeout_minutes(block: str) -> int:
    m = re.search(r"^\s*timeout-minutes:\s*(\d+)", block, re.M)
    assert m, "timeout-minutes missing"
    return int(m.group(1))


def test_workflow_timeouts_cover_merge_budget():
    steps = _steps(_WORKFLOW)
    step_min = _timeout_minutes(steps["Merge Validated Pull Request"])
    job_header = _WORKFLOW.split("    steps:")[0].split("jobs:")[1]
    job_min = _timeout_minutes(job_header)
    # The publisher stops itself (cleanly, PR left open) before the step limit,
    # with >= 5 min slack for git/API calls and the final merge request.
    assert step_min * 60 >= pub.MERGE_BUDGET + 5 * 60
    # Setup, tests and the updater get >= 10 min on top of the merge step.
    assert job_min >= step_min + 10
    # Still bounded: no open-ended waiting.
    assert job_min <= 90


def test_workflow_concurrency_comment_is_accurate():
    header = _WORKFLOW.split("concurrency:")[0].rsplit("\n\n", 1)[-1]
    assert "queue rather than cancel" not in header
    assert "pending" in header and "replaces" in header


def test_workflow_pat_only_in_publisher_steps_and_isolated():
    steps = _steps(_WORKFLOW)
    with_pat = [name for name, body in steps.items() if "secrets.PAT_TOKEN" in body]
    assert sorted(with_pat) == ["Merge Validated Pull Request", "Prepare Publishing Branch", "Publish Pull Request"]
    for name in with_pat:
        assert "python -I -S sentinel/publisher.py" in steps[name]


def test_workflow_actions_are_pinned_to_commit_shas():
    uses = re.findall(r"uses:\s*(\S+)", _WORKFLOW)
    assert uses
    assert all(re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40}", u) for u in uses), uses


def test_deploy_runs_on_merged_sentinel_data():
    deploy = (_REPO_ROOT / ".github" / "workflows" / "deploy.yml").read_text(encoding="utf-8")
    assert "paths-ignore" not in deploy, "merged Sentinel PRs only touch public/data/ and must deploy"
    assert re.search(r"push:\s*\n(\s+#.*\n)*\s+branches:\s*\n\s+- main", deploy)
