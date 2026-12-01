<!-- Partial: no-remote — how the plan-execution unit runs in a repository with no `origin` remote (a new or local-only project). Included by implement-plan (conductor), integrate-phase and amend-plan: every skill that pushes or fetches. The push / fetch snippets in the other partials stay written for the usual case and point here. -->

<!-- block-begin: NO_REMOTE -->
## No remote

Before the first push or fetch of a run, check for a remote: `git -C <WORKROOT> remote get-url origin`. When it succeeds, skip this section. When it fails, the repository has no remote, and every branch this run creates stays local:

- **Skip every `git push` and `git fetch origin`.** Lanes and worktrees share one repository, so a branch one lane commits is already visible to the integration worktree and to later phases without a push. Where a report, a tracking line or a checklist says "pushed", write "kept local (no remote)".
- **Read `origin/<branch>` as `<branch>`.** There are no remote-tracking refs: `git merge-base origin/x y` becomes `git merge-base x y`, `git rev-parse origin/{base}` becomes `git rev-parse {base}`, and a `reset --hard origin/{branch}` is skipped because the local branch is the only copy. The default base is the local `{{DEFAULT_BRANCH}}`, for `BASE_BRANCH` and for `VINTA_WORKTREE_BASE_REF` alike.
- **PRs stay drafts.** Write each prs-context file exactly as the PR step says and leave it at `status: pending`. Don't run `open-pr.sh`: it needs a remote to push to and a code host to open the PR on. A human publishes the files with `open-pr-from-context` once a remote exists. Under `pr_creation: agents-create` this is the one change to the PR step; say in the user update that PRs were not opened because the repository has no remote.
<!-- block-end: NO_REMOTE -->
