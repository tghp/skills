---
name: maintenance-wp-update
description: Use this skill to apply the WordPress updates that maintenance-notify raised tasks for (Critical/High core and plugin CVEs) in each site's local checkout — composer update on a wp-upgrades branch and commit; never merges or pushes. Triggers on "apply the WordPress updates", "run the upgrades", "update institute-for-progress", or step 3 of maintenance-wp-orchestrator.
allowed-tools: bash
---

Runs the composer updates for the findings `maintenance-notify` notified, in the local checkout of each site. It never merges or pushes: you review, merge into staging and push by hand, so the update can't collide with work in progress.

The script lives in `scripts/` (bun shebang, no dependencies). It reuses `maintenance-notify/scripts/lib.js`, so that skill must be installed alongside it.

## What gets updated

Only findings at or above `minSeverity` in `~/.tghp/maintenance-notify/config.json` (default **High**), grouped exactly as notify groups them: one target version per plugin update, plus core. Input is the latest scan's `~/.tghp/maintenance-wp/findings.json` and `core-findings.json`, so run a scan first.

Per site:

1. **Checkout:** `localPath` from the repo's entry in `~/.tghp/maintenance-wp/config.json`, else the `~/Sites/*` folder whose `origin` is `github.com/<owner>/<name>`. Skipped if not found, if it has uncommitted changes, or on a detached HEAD. `git fetch origin` runs first.
2. **Already done?** An update is skipped if `composer.lock` already reaches its target on `origin/<default branch>` (live), on `origin/staging` (merged, not released; set `"preReleaseBranches": [...]` on the repo entry to use other branches) or on any local or remote `wp-upgrades/*` branch of any month (committed, not merged). The plan says where it found it: `✓ … on origin/master`, `✓ … on origin/staging (not released yet)` or `⏳ … on wp-upgrades/nov-01 (not merged into origin/staging yet)`. ⏳ items also go in the `## Updates` summary, so an unmerged upgrade branch isn't forgotten.
3. **Branch:** `wp-upgrades/<mon>-01` for the current month (e.g. `nov-01`). If it already exists it's reused (a new commit goes on top), otherwise it's created from `origin/<default branch>`.
4. **Composer** (in `composerDir`): exact-pinned packages get `composer require <pkg>:<target> --no-update`, then one `composer update <pkgs> -W`. Afterwards `composer.lock` must reach every target, or the site fails and `composer.json`/`composer.lock` are restored.
5. **Commit** `composer.json` and `composer.lock` only: `chore(deps): upgrade WordPress core to 7.1.5 and Nested Pages to 3.3.3`.
6. Returns to the branch it started on.

Left for you, as **manual** items: inline `"type": "package"` repositories (version and URL are hard-coded in composer.json), plugins vendored in the repo (composer `path` packages), bundled components (Meta Box core inside AIO) and CVEs with no patch yet.

## Running

Always plan first and show it, then apply only after the user confirms (all sites, or the ones they pick).

```
./scripts/update.js --plan [--repo <repo>[,<repo>…]] [--json]
./scripts/update.js --apply [--repo <repo>[,<repo>…]] [--report <path>]
```

- `--repo` takes `owner/name`, `name` or the local folder name. Without it, every repo with notified updates is included.
- `--plan` (the default) changes nothing apart from `git fetch`.
- `--report` adds or replaces a `## Updates` section in the day's report.

Exit codes: `0` ok, `2` a site failed, `1` usage error (e.g. no notified updates for that `--repo`).

After applying, show the `## Updates` summary. Lead with failures. List manual items. Remind the user that nothing was merged or pushed: they review `wp-upgrades/<mon>-01`, then merge it into staging and push themselves. The checkout is back on its original branch, but `wp/` and the vendor dir still hold the updated files until `composer install` is run there.
