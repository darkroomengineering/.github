# .github

Organization-level profile and default community health files for
[Darkroom Engineering](https://github.com/darkroomengineering).

This is GitHub's special organization repository. It configures the org's public
presence, provides fallback community health files, and hosts explicitly adopted
CI components. Workflows and actions are not inherited by other repositories.

## Contents

| Path | Purpose |
| --- | --- |
| `profile/README.md` | Renders as the org landing page at [github.com/darkroomengineering](https://github.com/darkroomengineering). |
| `SECURITY.md` | Default vulnerability-disclosure policy. |
| `CONTRIBUTING.md` | Default contribution guidelines. |
| `PULL_REQUEST_TEMPLATE.md` | Default PR template. |
| `.github/ISSUE_TEMPLATE/` | Default bug and feature issue templates, plus chooser config. |
| `.github/FUNDING.yml` | Sponsor button configuration. |
| `actions/bun-web-ci/action.yml` | Shared Bun installation, production build and project checks. |
| `actions/bun-toolchain/action.yml` | Warns when a repository that formats or lints with Bun drifts back to another tool. |
| `.github/workflows/dependabot-merge.yml` | Guarded merge workflow for explicitly selected Dependabot policies. |
| `.github/workflows/bun-ci.yml` | Reusable lint, typecheck, build and test workflow for Bun projects. |
| `.github/workflows/ci-gate.yml` | Org-required check on every default branch (see below). |

## Shared CI components

Callers must pin these components to a reviewed full commit SHA. Publishing a
component does not enable it anywhere. Verify a real pull request and its
observed check names before changing required checks or adopting merge automation.

The Bun web action expects a root `package.json` with an exact stable
`packageManager` pin such as `bun@1.5.0`, a text `bun.lock`, and working `build`
and `check` scripts. It installs with `--frozen-lockfile`, caches `.next/cache`,
builds, and runs `bun run check`. The project's check script must retain its
lint, typecheck and test coverage; absent or failing scripts fail the job.

| Input | Accepted values | Default |
| --- | --- | --- |
| `node-version-file` | Empty, or `.node-version` to set Node before installation. | Empty |

Use `darkroomengineering/.github/actions/bun-web-ci@<reviewed-full-commit-sha>`
as a step after checkout. The caller owns its triggers, job names, read-only
permissions, runner, timeout and cancellation policy. Keep browser tests and
advisory jobs in the caller. Projects that also run Node tools pass
`node-version-file`. This action does not skip tests or accept arbitrary commands.

### Bun toolchain check

`actions/bun-toolchain` reports where a repository that formats with `bun fmt` or
lints with `bun lint` has drifted back to another tool. The default-branch gate
runs it on every pull request, in warning mode, for repositories with a `package.json`.
Warnings do not fail the gate until [blocking](#blocking-pull-requests) is on.

It reads tracked files only: every `package.json`, workflow and composite action,
`lefthook.yml`, `.husky/*`, lint-staged configs, lint and bundler configs, and the
JavaScript and TypeScript files it searches for imports and lint comments. It installs nothing from the
repository and runs none of its code.

| Applies when | What it reports |
| --- | --- |
| A script, hook or workflow runs `bun fmt` | A command that runs `prettier`, `oxfmt`, `biome format`, `biome check` or `biome ci`. A dependency on `prettier`, `prettier-plugin-*` or `oxfmt`. |
| A script, hook or workflow runs `bun lint` | A command that runs `eslint`, `next lint`, `oxlint` or any `biome` command. A dependency on `eslint`, `eslint-config-*`, `@biomejs/biome`, `oxlint` or `oxlint-tsgolint`, or on an ESLint plugin that no lint config names. A `biome.json`, or an ESLint config that `bun lint` ignores. |
| Either | `bun lint` or `bun fmt` without `--no-script`. `bun lint` without `--threads=<number>`, or without `--no-config-lookup` when the repository has no lint config. |
| React Compiler is on, and a script, hook or workflow runs `bun lint` or `oxlint` | A comment with `eslint-disable` or `eslint-disable-next-line` followed by `react-hooks/exhaustive-deps` or `react-hooks/rules-of-hooks`. |
| Always | An `oven-sh/setup-bun` step that is not pinned to a full commit SHA, or that installs Bun without an exact version. It reads the file in `bun-version-file`. |

`oxfmt`, `oxlint` and `oxlint-tsgolint` can stay as dependencies when something uses them:

- a tracked JavaScript or TypeScript file imports the package, as an `oxfmt.config.ts`
  with `import { defineConfig } from 'oxfmt'` does, or runs `node_modules/.bin/<name>`;
- `.vscode/settings.json` or `.zed/settings.json` uses the oxc extension, which loads them.

A script that starts one of them another way, such as `bunx oxfmt` in a template
string, still gets a warning for the dependency.

A repository can move one tool and keep the other. One that formats with `bun fmt`
and lints with `oxlint` gets no warnings about linting.

`bun lint` can read an ESLint config, and then needs `eslint` and the packages that
config loads. They can stay while that is the case: `eslint` when `bun lint` reads an
ESLint config, and `eslint-config-*` and plugins when a config it reads names them. An
oxlint config in the same folder or above makes `bun lint` ignore the ESLint config, so
the check then reports the ESLint config and its packages as leftovers. A `[lint]`
section in `bunfig.toml` does not: Bun merges it with the ESLint config.

React Compiler skips a whole component or hook when it finds one of those comments, without an
error, and components can render more often than they need to. The warning names the comment
to write, which starts with `oxlint-disable`: Bun's linter and oxlint obey it, and the
compiler ignores it. ESLint does not read it, so repositories that lint with ESLint or
Biome get no warning. The compiler counts as on for the whole repository when:

- `next.config.*`, `app.json` or `app.config.*` sets `reactCompiler`, and not to `false`;
- a Babel, Vite or other bundler config names `babel-plugin-react-compiler` or `reactCompilerPreset`;
- a `package.json` depends on `babel-plugin-react-compiler`, unless a `next.config.*` beside it leaves the compiler off.

It does not see tools started from inside another script file (`bun scripts/lint.ts`),
through a wrapper package, or through a variable.

#### Blocking pull requests

`BLOCK_ON_TOOLCHAIN_PROBLEMS` at the top of `ci-gate.yml` is the switch for every
repository the gate covers. It is `'false'`. Set it to `'true'`, and a pull request in a
repository with problems fails the gate with one sentence that says to fix the listed
warnings. The project's own checks still run first and report as usual.

Only a number of problems above zero blocks. When the check cannot install Bun, crashes
or takes longer than three minutes, it gives no number and the gate passes.

To make problems fail in one repository, or in one the gate does not cover, run the
action after checkout in the repository's own CI, and make that job a required check:

```yaml
- uses: darkroomengineering/.github/actions/bun-toolchain@<reviewed-full-commit-sha>
  with:
    enforce: 'true'
```

| Input | Accepted values | Default |
| --- | --- | --- |
| `enforce` | `true` to fail on problems, or `false` to warn. | `false` |

The `problems` output holds the number of problems. It is empty when the check could not run.

Put it after the job's own `setup-bun` step. It uses that Bun when it is 1.5.0 or
newer, and otherwise adds Bun 1.5.0 to the job's `PATH`.

### Bun CI workflow

`bun-ci.yml` runs lint, typecheck, build and tests in parallel for a Bun project.
Call it as a job:

```yaml
jobs:
  bun:
    uses: darkroomengineering/.github/.github/workflows/bun-ci.yml@<ref>
    with:
      runs-on: '"ubuntu-latest"'
```

Each command is an input, and an empty command skips that step. The defaults are
`bun run lint`, `bun run typecheck`, no build, and `bun test`. Typecheck with
`bun check`, which reads the same tsconfig as `tsc --noEmit` and reports the same
errors much faster. Name the script `typecheck`, not `check`: `bun check` runs a
`check` script when the project has one, so use `bun check --no-script` there.

| Input | Purpose | Default |
| --- | --- | --- |
| `runs-on` | Runner as JSON: a label or a list of labels. | `"ubuntu-latest"` |
| `bun-version` | Bun to install. Empty reads `packageManager` from `package.json`. | Empty |
| `setup` | Command after install in every job, such as `bun next typegen`. | Empty |
| `lint`, `typecheck`, `build`, `test` | The commands. The workflow appends `bun test` flags to `test`. | See above |
| `lint-paths`, `typecheck-paths`, `build-paths`, `test-paths` | Git pathspecs, one per line. A pull request that touches none of them skips that step. `:!docs` style exclusions alone mean "anything else". | Empty, always run |
| `full-test-paths` | Extra pathspecs that make a pull request run every test, such as fixtures read from disk. | Empty |
| `id` | Names this call's timings cache, artifacts and concurrency groups. Set it when one workflow calls bun-ci more than once. | `main` |
| `single-job` | Run every step in one job, as on self-hosted runners. For small projects whose checks take seconds. | `false` |
| `shards` | Test jobs on GitHub-hosted runners, 1 to 8. Ignored with `single-job`. | `1` |
| `no-isolate` | One-job mode only (self-hosted or `single-job`): `bun test --parallel --no-isolate`. Faster, but test files can see each other's leftovers. | `false` |
| `main-delay` | Seconds a push to the default branch waits, so a newer push cancels it first. `0` turns it off. | `0` |
| `timeout-minutes` | Per job. | `30` |

How it runs:

- **GitHub-hosted runners.** Lint, typecheck, build and each test shard are separate
  jobs. Shards split the files by their recorded run time.
- **Self-hosted runners** (a `runs-on` list containing `self-hosted`). One job runs
  the steps as parallel processes and the tests with `bun test --parallel`, because
  those machines are few and busy. Never point a public repository's pull requests
  at a self-hosted runner: a fork's pull request would run its code on that machine.
- **`single-job: true`** runs the same one-job mode on a GitHub-hosted runner. Use it
  when the checks take seconds: separate jobs then mostly repeat checkout and install.
- **Pull requests** run only the tests the diff can reach (`bun test --changed`
  against the base branch). That follows imports only, so a change to a manifest,
  lockfile, tsconfig, bunfig, `.github` or `full-test-paths` runs every test.
  Pull requests cancel their previous run.
- **Every other event** runs everything. Full runs save per-file test times to the
  Actions cache, and pull requests read the times their base branch saved.

Pull requests fetch history for the base comparison and download file contents
on demand. Other events fetch a single commit with its files in one request.
On GitHub-hosted runners, Git uses four checkout workers for 1,000 or more files.
On disposable Ubuntu VMs with the workspace on the ext4 root, the workflow
also disables synchronous discard when enabled and allows more temporary writes
to stay in memory. It leaves periodic writeback active. A restricted image
can decline these settings without blocking CI.

Both Bun CI and the default-branch gate reuse the local Bun download cache
on self-hosted runners. GitHub-hosted jobs restore it from Actions. Both paths
install with the frozen lockfile. Test timing data stays shared between runners.

The called workflow sets its own concurrency group, so callers should not set one on
the job that calls it.

## Required default-branch gate

The org ruleset **Default branch gate** requires `ci-gate.yml` from this repository's
`main` on the default branch of every repository except forks and repositories named
in the ruleset's exclusions. Changes reach a default branch only through a pull request.
Organization owners can bypass a failing gate on a pull request, never with a direct push.

For a root Bun project (`package.json` plus `bun.lock`), the gate installs with
`--frozen-lockfile`, generates Next.js route types when the project uses Next.js,
and runs the `check` script, or `typecheck` when `check` is absent. It warns when
`packageManager` lacks an exact `bun@x.y.z` pin and when neither script exists.
Other repositories pass with a notice. Production builds stay with Vercel previews,
which carry each project's environment variables.

A repository with its own CI makes that CI a required status check in its own
ruleset for the default branch. The gate then passes with a notice and does not
install or run the project. A file in the repository does not count: only a required check
does, so a repository cannot leave the gate without enforced CI. The gate still
starts a job, and GitHub bills each job as at least one minute. To save that
minute too, an owner names the repository in the ruleset's exclusions.

Every repository with a `package.json` also gets the [Bun toolchain check](#bun-toolchain-check),
including those with their own CI. Its problems are warnings unless
[blocking](#blocking-pull-requests) is on. A failure of the check itself never fails the gate.

Every change to `ci-gate.yml` changes the gate for the whole organization.
The gate loads the toolchain check from this repository at a full commit SHA, so a
change to `actions/bun-toolchain` reaches the gate only when that SHA is updated.

## Dependabot merge policy

Call `darkroomengineering/.github/.github/workflows/dependabot-merge.yml@<reviewed-full-commit-sha>`
as a job from a caller that listens for two events: completion of its verified
CI workflow, and submitted pull request reviews. Pass the required
`update-policy` input, and optionally `min-release-age-days` and `ci-workflow`
(the CI workflow's name, default `CI`):

```yaml
on:
  workflow_run:
    workflows: ['CI']
    types: [completed]
  pull_request_review:
    types: [submitted]
```

The workflow never approves a PR. Where a ruleset requires a review, it merges
only when a person has approved the exact head commit, so whichever comes last,
green CI or the approval, triggers the merge. Both runs check the head from
scratch, and nothing stays armed between them: a later Dependabot push to the
PR needs its own CI and its own approval.

| Policy | Eligible updates |
| --- | --- |
| `stable-dependencies` | Individual stable patch/minor npm package bumps (`name` or `@scope/name`) from a `dependabot/npm_and_yarn/*` or `dependabot/bun/*` branch, in a Bun project (a root text `bun.lock` and no other package manager's lockfile, on both the head and the current base branch tip) whose root `package.json` has an explicit `trustedDependencies` array (`[]` allowed) both on the head and on the current base branch tip, except the packages listed in either and any bump whose `bun.lock` patch also changes one of them. Per [Bun's lifecycle docs](https://bun.com/docs/pm/lifecycle) ("Behavior of the `trustedDependencies` field"), an omitted key means Bun runs install scripts for its built-in list of popular packages, and an explicit list replaces that list; npm and yarn run every package's scripts. GitHub Actions bumps (`ci: bump ...`) remain manual. |
| `actions-only` | Individual stable patch/minor Actions bumps (`ci: bump ...`) that change only top-level `.github/workflows/*.yml` or `*.yaml` files. Application updates remain manual. |

Major, 0.x, prerelease, grouped and unrecognized titles remain manual.
Under `stable-dependencies`, a bump of a package that can run install scripts
stays manual, because merging it runs new code on every machine that installs.
That reasoning only holds for a Bun project with an explicit list, so the
workflow reads the root file list and `package.json` at both the head commit
and the current tip of the base branch
(the squash merge combines the two, so a package that `main` lists after the
branch diverged still counts). It holds the bump back when any of these is
true, at either revision: no root text `bun.lock` (a binary `bun.lockb` cannot be
compared); a `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock` or
`pnpm-lock.yaml` next to it; no `package.json`; no `trustedDependencies` key, or one
that is not an array of strings; the bumped package is in
either array; or a file it cannot fetch or parse. A bump of an unlisted package
can also move a listed one further down the lockfile, so the workflow compares
the base tip with the head and scans the `bun.lock` patch for any name in either
list. The patch must be present and complete: a missing or omitted patch, a
comparison at the 300-file cap, or added and removed line counts that differ from
the file's `additions` and `deletions` hold the bump back, and no added or
removed line may contain `"<listed name>@` (a package record) or
`"<listed name>":` (a dependency key; a dependency that switches between two
versions of a listed package already in the lockfile changes only that mapping
line, so any changed mapping line for a listed name holds the bump back, which
is the conservative side). The PR's base branch must be the repository's default
branch (read from the repository, since a default is not always `main`), both
when validation records the base and again immediately before `gh pr merge`,
where the merge step also reads the PR's base branch name and the base tip
again and holds the bump back if any of them changed (a retargeted PR keeps its
head and the recorded tip but merges somewhere else). The
merge runs in the same job, with `--match-head-commit` and without `--auto`, so
the window left between that check and the merge is seconds. A repository that
wants Actions bumps merged automatically calls the workflow with
`actions-only`.

Every fact about the update comes from the head commit, not the PR title, which
anyone with write access can edit without changing the head SHA. These are the
checks, and nothing beyond them is claimed:

- The head commit is authored by `dependabot[bot]`, committed by `web-flow`
  (GitHub made and signed it) and has a verified signature with reason `valid`.
  A signature alone would also cover a person who signs a commit that names
  Dependabot as author.
- The repository activity feed for the head branch (`GET /repos/{repo}/activity`,
  newest first, 100 entries; the ref is sent as a request field, so a branch name
  holding `&` or `#` cannot bend the query, and the returned entries' `ref` is
  checked) has as its newest `push`, `force_push` or
  `branch_creation` entry one whose `after` is the head SHA and whose actor is
  `dependabot[bot]`. An older Dependabot entry for the same SHA does not count: a
  person can force-push the branch back to an old Dependabot commit, and that
  push is then the newest entry. No entry, or a newer one by anyone, holds the
  bump back.
- The CI run for the head SHA, the one the merge step already selects, has actor
  `dependabot[bot]`. That is who triggered the run, and it is kept as a second
  check next to the activity entry.
- The commit message's first line is parsed as the title, and the message holds
  exactly one `dependency-name:` line (at any indentation), equal to the package
  in that line.

A head commit made or pushed by a person, an unverified commit, a missing or
second name or a mismatch holds the bump back. This applies to both policies.

The workflow requires a unique open, nondraft Dependabot PR from the same repository, to the repository's default branch,
the exact current head, and a successful latest run and attempt of the CI
workflow on that head. Actions-only changes require the complete paginated file list,
including previous paths for renames. Merge uses `--match-head-commit` without
an administrative bypass.

Two more guards apply to every caller:

- **Real CI only.** The workflow does not merge when the triggering run, or
  `ci-workflow`, is `ci-gate`. That gate only type-checks, which does not prove that an update
  works. The caller's workflow must build and test the project.
- **Release age.** The updated version must be public for at least
  `min-release-age-days` (default 7). Malicious releases are usually found and
  removed within days. The workflow reads the publish date from the npm registry,
  or from the GitHub release for an Action. A release without a readable date
  stays manual.

Set the same delay as a Dependabot `cooldown` in the caller's `dependabot.yml`,
so that a PR only opens for a release that is old enough:

```yaml
cooldown:
  default-days: 7
```

Without the cooldown, a PR for a young release stays open and is not merged.
The workflow runs again only when its CI runs again or someone approves.

The caller grants `actions: read`, `contents: write` and `pull-requests: write`.
The workflow uses the caller's automatic `GITHUB_TOKEN`; do not pass a token or
use `secrets: inherit`. Only `darkroomengineering` callers are eligible. The
privileged job performs API requests and does not check out or execute PR code.
Success proves the triggering workflow passed, not that every possible check is
required. Preserve repository branch rules and verify actual caller runs.

## Bun security updates

Native Bun Dependabot currently supports scheduled **version updates**, not
automated **security updates**. Keep an explicit manual security-update process;
setting `open-pull-requests-limit: 0` does not create a Bun security-only updater.
See GitHub's [supported ecosystems](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories).

For a security patch, verify current upstream advisories and releases, update the
manifest and Bun lockfile together using the pinned runtime, and prove frozen
installation, build and checks before merging. Refresh alerts after the dependency
graph processes the merged commit. A stale or empty alert list alone does not
establish that the installed dependencies are current or patched.

## Notes

- **Inheritance.** A repository that ships its own `SECURITY.md`,
  `CONTRIBUTING.md`, issue templates, etc. overrides the default here.
  Inheritance covers community health files only. It does not cover
  `FUNDING.yml`, which GitHub reads per repository (each repo needs its own
  `.github/FUNDING.yml` for the Sponsor button to appear on it).
- **Sponsors block.** The `<!-- sponsors -->` markers in `profile/README.md`
  fence an auto-generated region. Leave the markers in place and edit content
  outside them.
