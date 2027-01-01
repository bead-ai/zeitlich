# Release Process

Releases run in GitHub Actions with [release-please](https://github.com/googleapis/release-please). The only manual step is merging the release PR.

1. Merge changes to `main` with [conventional commit](#conventional-commits) titles.
2. The [Release workflow](.github/workflows/release.yml) runs all checks, then opens a release PR, or updates the open one. The PR holds the next version and its changelog.
3. When you want to release, squash-merge that PR.
4. The workflow runs the checks again, tags the commit, creates the GitHub Release and publishes to npm.

Checks do not start on the release PR itself, because GitHub does not run workflows for PRs opened with the workflow's own token. The same code is checked on `main` before the PR is updated and again before anything is published.

## Version Numbers

Until 1.0.0, release-please picks the version like this:

| Change                                    | Example           |
| ----------------------------------------- | ----------------- |
| Breaking (`feat!:` or `BREAKING CHANGE:`) | `0.3.1` → `0.4.0` |
| Anything else that is released            | `0.3.1` → `0.3.2` |

To force a version, put a `Release-As: X.Y.Z` line at the end of a commit message on `main`. This is also how to release 1.0.0.

## Conventional Commits

Use these prefixes for automatic changelog generation:

| Prefix      | Description             | Shows in Changelog |
| ----------- | ----------------------- | ------------------ |
| `feat:`     | New feature             | ✅ Features        |
| `fix:`      | Bug fix                 | ✅ Bug Fixes       |
| `perf:`     | Performance improvement | ✅ Performance     |
| `refactor:` | Code refactoring        | ✅ Refactoring     |
| `docs:`     | Documentation           | ✅ Documentation   |
| `chore:`    | Maintenance             | ❌ Hidden          |
| `test:`     | Tests                   | ❌ Hidden          |
| `ci:`       | CI changes              | ❌ Hidden          |

## One-time Setup

A repository admin and an owner of the npm package do this once:

1. **GitHub → Settings → Actions → General:** turn on "Allow GitHub Actions to create and approve pull requests".
2. **GitHub → Settings → Environments:** create `npm`, and under "Deployment branches and tags" allow only `main`. Without this, anyone who can push a branch could publish.
3. **npmjs.com → zeitlich → Settings → Trusted publishing:** add a GitHub Actions publisher with these exact values, and allow `npm publish`:

   | Field             | Value         |
   | ----------------- | ------------- |
   | Organization      | `bead-ai`     |
   | Repository        | `zeitlich`    |
   | Workflow filename | `release.yml` |
   | Environment       | `npm`         |

   npm drops a new publisher that has not published within 2 days, so add it just before merging a release PR.

4. After the first successful publish, under "Publishing access", choose "Require two-factor authentication and disallow tokens", and revoke old publish tokens.

## Troubleshooting

### The publish job failed

The tag and GitHub Release exist, but the version is not on npm. Fix the cause, then publish the tag: GitHub → Actions → Release → "Run workflow", on `main`, with the tag (`vX.Y.Z`) filled in.

"Re-run failed jobs" on the failed run works too. "Re-run all jobs" does not: the release already exists, so the run skips publishing and still ends green.

Common causes:

- `E403 OIDC permission denied`: the trusted publisher does not allow `npm publish`. It cannot be edited, so delete it and add it again.
- `E404` or a login error: the trusted publisher expired or does not match the values above.

### No release PR appeared

Nothing releasable was merged: `chore:`, `test:` and `ci:` commits, and commits without a prefix, do not start a release. If the workflow run itself failed, fix that and run it again.

### `⚠ There are untagged, merged release PRs outstanding - aborting`

The previous release PR was merged but release-please never flipped its label to `autorelease: tagged` — usually because the release was finished by hand. release-please refuses to cut a new release PR until state is consistent.

Recover by completing the missed work manually for the last released version `X.Y.Z`:

```bash
# 1. Find the merge commit of the merged-but-untagged release PR
MERGE_SHA=$(gh pr view <PR#> --json mergeCommit --jq '.mergeCommit.oid')

# 2. Create + push the tag
git tag vX.Y.Z $MERGE_SHA
git push origin vX.Y.Z

# 3. Create the GitHub Release (notes are best-copied from CHANGELOG.md)
gh release create vX.Y.Z --verify-tag --title "vX.Y.Z" --notes "…CHANGELOG section…"

# 4. Flip the label — this is what actually unsticks release-please
gh pr edit <PR#> \
  --remove-label "autorelease: pending" \
  --add-label "autorelease: tagged"

# 5. Run the Release workflow again
gh workflow run release.yml
```

All four steps are required — release-please keys off the **label**, not the tag.
