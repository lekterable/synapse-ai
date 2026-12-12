# Synapse

Sync config files, rules, and templates from a source location to multiple projects. Keep your AI instructions, editor configs, and templates in one place, then update once and sync everywhere.

## Install

Requires Node.js 26 or later.

```bash
npm install -g synapse-ai
```

## Quick Start

```bash
# Project A: initialize Synapse and add a few shared files
cd ~/project-a
synapse init

synapse add AGENTS.md
synapse add .editorconfig
synapse add .cursorrules
synapse doctor --yes

# Project B: initialize Synapse and sync those files in
cd ~/project-b
synapse init
synapse sync --yes

# Check status
synapse status

# Clean up stale project registrations later
synapse prune --dry-run
synapse prune --yes
```

This is the default model:

- `synapse init` creates a Synapse project in the current directory
- `synapse add <path>` stores that file or directory in the shared source layer
- `synapse remove <path>` removes that file or directory from the selected source layer
- `synapse doctor` runs AI-focused project checks and can scaffold editable checks on first run
- `synapse prune` removes stale registered projects whose path or `.synapse.json` is missing
- `synapse sync` pulls shared files into another initialized project and removes unmodified tracked files deleted from source

If you want to stop managing a file or directory from source storage later:

```bash
synapse remove .editorconfig
synapse remove .cursor --root apps/web
```

## Common Files To Sync

- `AGENTS.md`
- `.cursorrules`
- `.cursor/rules/*.md`
- `.editorconfig`
- `.prettierrc`
- `.gitignore`
- project templates and prompt files

## Scoped Example

Use scopes when some files should be different for different kinds of projects.

```bash
# Web React project
cd ~/web-app
synapse init --scope web,react
synapse add .cursorrules

# Shared files still go to the shared layer explicitly
synapse add AGENTS.md --shared

# Another web React project gets:
# - shared files like AGENTS.md
# - web-only, react-only, and web+react overrides
cd ~/another-web-app
synapse init --scope react+web
synapse sync --yes
```

## Monorepo Example

```bash
# From the repo root, initialize two separate synapse projects
synapse init --root apps/web --scope web
synapse init --root apps/web-consumer --scope web,react
synapse init --root apps/mobile --scope mobile

# Add a shared file, a web override, and a web+react override
synapse add AGENTS.md --root apps/web --shared
synapse add .cursor/rules/frontend.mdc --root apps/web --scope web
synapse add .cursor/rules/react.mdc --root apps/web --scope web,react

# Sync another initialized web project from anywhere
synapse sync --root apps/web-consumer --yes
```

In that setup:

- `AGENTS.md` is shared across every initialized project
- `apps/web/.cursor/rules/frontend.mdc` applies to every project whose scope includes `web`
- `apps/web/.cursor/rules/react.mdc` applies to projects whose scope includes both `web` and `react`
- `apps/mobile/.cursorrules` can be different by using scope `mobile`

## Commands

| Command                              | Description                                                                |
| ------------------------------------ | -------------------------------------------------------------------------- |
| `synapse init`                       | Initialize the current directory as a synapse project                      |
| `synapse init --root <path>`         | Initialize another directory as a synapse project                          |
| `synapse init --scope <name[,name]>` | Set one or more scopes for project-specific source overrides               |
| `synapse link <path>`                | Register an existing synapse project globally                              |
| `synapse unlink`                     | Remove the current synapse project                                         |
| `synapse list`                       | List registered synapse projects                                           |
| `synapse prune`                      | Remove stale registered projects from global config                        |
| `synapse prune --dry-run`            | Preview stale project cleanup without changing config                      |
| `synapse prune --yes`                | Apply stale project cleanup without confirmation prompt                    |
| `synapse doctor`                     | Run built-in AI instruction checks for the current project                 |
| `synapse doctor --yes`               | Scaffold default editable checks in `.synapse/checks` on first run         |
| `synapse doctor --repo`              | Also check repo conventions: pnpm, one lockfile, `master`, JSON over YAML, `$schema`, unchanged migrations |
| `synapse doctor --json`              | Print findings as JSON for scripts (never prompts or scaffolds)            |
| `synapse add <path>`                 | Add a file or directory to source storage, defaulting to the project scope |
| `synapse add <path> --shared`        | Add a file or directory to the shared source root                          |
| `synapse add <path> --scope <x>`     | Add a file or directory to a specific scope or scope combination           |
| `synapse remove <path>`              | Remove a file or directory from source storage                             |
| `synapse remove <path> --shared`     | Remove a file or directory from the shared source root                     |
| `synapse remove <path> --scope <x>`  | Remove a file or directory from a specific scope or scope combination      |
| `synapse sync`                       | Preview and sync tracked files (and remove unmodified files deleted from source) |
| `synapse sync <file>`                | Preview and sync one file                                                  |
| `synapse sync --dry-run`             | Show sync plan without applying changes                                    |
| `synapse sync --yes`                 | Apply sync without confirmation prompt                                     |
| `synapse sync --strategy <mode>`     | Set conflict strategy (`ask`, `theirs`, `ours`, `skip`)                    |
| `synapse status`                     | Show sync status of tracked files (exits 0; fails on error)                |
| `synapse status --check`             | Check sync status and exit 1 if any active file is not `in-sync` or errors |
| `synapse status --all`               | Show sync status across all registered projects (cannot combine with `--root`) |
| `synapse status --json`              | Print sync status as JSON for scripts (combines with `--check` and `--all`) |
| `synapse diff <file>`                | Show diff between source and project version                               |
| `synapse blocks [check]`             | Compare shared blocks inside files with their source; exits 1 on drift (`--json` for scripts) |
| `synapse blocks sync`                | Rewrite drifted blocks from source (`--dry-run` to preview)                |
| `synapse blocks pull <file>`         | Make a file's blocks the new source                                        |
| `synapse blocks report`              | Show which repo carries which block (`--json` for scripts); read only      |

## Shared Blocks

Some text has to be identical across repos but lives inside a file each repo owns, like a shared "Code conventions" section in every `CLAUDE.md`. Wrap it in markers:

```md
<!-- synapse:code-conventions -->

## Code conventions

...

<!-- /synapse:code-conventions -->
```

The canonical text lives in `<sourcePath>/blocks/code-conventions.md`. That directory is an internal store: `synapse sync` does not copy `blocks/` into projects. `synapse blocks` looks in `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md` and `GEMINI.md` of every repo, and only touches files that carry the markers, so a repo opts in by adding them. Blocks need no `synapse init`.

```bash
# Edited the block in one repo? Make it the source
synapse blocks pull CLAUDE.md

# Which repos drifted (exit code 1 when any did, for scheduled checks)
synapse blocks check --repos ~/.config/projects.yaml
synapse blocks check --json

# Bring them in line
synapse blocks sync --repos ~/.config/projects.yaml

# Which repo carries which block: yes, no, drifted, or no-source
synapse blocks report --json
```

`synapse blocks check --json` prints the check summary and every marked block state (`in-sync`, `drifted`, or `no-source`). It exits 1 when `drifted > 0` (`ok: false`), and exits 0 (`ok: true`) when every sourced block is `in-sync` even if `noSource > 0`:

```json
{
  "ok": false,
  "summary": { "inSync": 1, "drifted": 1, "noSource": 0 },
  "states": [{ "repo": "/path/app", "file": "/path/app/CLAUDE.md", "name": "conventions", "state": "drifted" }]
}
```

`synapse blocks report` lists every block in the source, shared or scoped, and says for each repo whether it carries it:

- `yes`: in sync in every file that carries it
- `no`: no file carries it
- `drifted`: out of date in at least one file
- `no-source`: carried, but the repo's scope has no source for it

A repo whose folder is gone shows as missing, with no states. The report never writes and always exits 0; `blocks check` is the one that exits 1 on drift. `--json` prints the same data:

```json
{ "blocks": ["conventions"], "repos": [{ "repo": "/path/app", "missing": false, "blocks": { "conventions": "yes" } }] }
```

`--repos` takes a YAML list with a `root` folder and `repos` keyed by folder name under it. Without it, blocks covers the registered synapse projects.

### Scoped blocks

A scope can add to a block. Put its part in `<sourcePath>/scopes/<scope>/blocks/<name>.md`, and a repo whose `.synapse.json` scope contains that scope (set with `synapse init --scope`) gets the shared part followed by each matching scoped part, broadest scope first, separated by a blank line. Unlike scoped files, scoped blocks stack instead of overriding, so one block can collect what every scope of a repo adds:

```text
~/.synapse/source/
  blocks/guides.md                  every repo
  scopes/react/blocks/guides.md     appended in repos scoped to react
  scopes/turborepo/blocks/guides.md appended in repos scoped to turborepo
```

A repo without `.synapse.json`, without a scope, or with a scope Synapse can't read gets the shared part only. Like scoped files, a composed scope folder must use the canonical name that `synapse add --scope` writes (`react+web`, sorted), or it is not read. `synapse blocks pull` saves only the shared part of a block that has scoped parts: it takes the block minus the scoped parts the file's repo adds (the repo is the nearest folder with `.synapse.json`). A block that is only its scoped parts is skipped, so a pull never empties the shared part; to clear it, edit the source. If the block no longer ends with those scoped parts (they were edited, or the source changed since the last `blocks sync`), it refuses that file, because the text can't be split back into them; edit scoped parts in the source instead.

## Status Symbols

| Symbol | Meaning                                              |
| ------ | ---------------------------------------------------- |
| ✓      | In sync                                              |
| ⚠      | Out of sync (local changes)                          |
| ✗      | Missing in project                                   |
| ➕     | New in project (untracked)                           |
| −      | Removed in source (shown as `− removed in source`)   |

`synapse status` exits 0 unless `--check` is passed (which exits 1 when any file is not `in-sync` or a registered project fails to check) or a command error occurs (`--all` and `--root` cannot be combined). Under `--all`, missing registered directories or projects without `.synapse.json` report `missing: true, ok: true, files: []` and do not fail `--check`, while a project with an invalid config or nested ownership error reports `ok: false` and `error` without stopping other projects.

With `--json`, `synapse status` emits ANSI-free JSON:

```json
{
  "project": "/path/app",
  "scope": "web",
  "ok": false,
  "files": [{ "file": "AGENTS.md", "status": "removed-in-source", "lastSync": "2026-01-01T00:00:00.000Z" }]
}
```

With `--all --json`, `projects` lists each registered project (`{ "project", "scope"?, "missing", "ok", "error"?, "files" }`) alongside a top-level `ok` boolean.

## How It Works

1. A synapse project is any directory containing `.synapse.json`
2. Commands operate on the nearest `.synapse.json` above your current directory, or on `--root <path>`
3. By default, `synapse add <path>` stores files in the shared source layer
4. Shared files live directly under `~/.synapse/source/`
5. Scoped files live under `~/.synapse/source/scopes/<scope>/`
6. Multiple scopes are canonicalized, so `web,react` and `react+web` both store as `react+web`
7. A project with `web,react` receives shared files plus files scoped to `web`, `react`, and `react+web`
8. More specific scope combinations override broader scopes when they contain the same relative file
9. Paths are preserved relative to the selected project root (for example `.cursor/rules.md`)
10. This means the same relative path can have different scoped versions, such as:

- shared: `source/AGENTS.md`
- scoped: `source/scopes/web/.cursorrules`
- scoped: `source/scopes/react+web/.cursorrules`
- scoped: `source/scopes/mobile/.cursorrules`

11. `synapse sync` shows a sync plan and asks for confirmation before applying changes
12. Before overwriting or removing files, backups are created in `~/.synapse/backups/`
13. SHA256 hashes detect conflicts between source and local versions
14. A tracked file removed from source (and not ignored) shows as `removed-in-source`. During `synapse sync`, absent orphans are pruned as `removed-in-source`, and unmodified on-disk orphans matching their stored hash are backed up, removed, and pruned from `.synapse.json`; on-disk orphans modified locally (or without a stored hash) are flagged as `conflict`, preserved by `--strategy ours`/`skip` and non-interactive runs without `--yes`, and backed up before removal under `--strategy theirs` or `--yes`
15. A symlink in the source syncs as the same symlink, so one skill can live in `.agents/skills/<name>/` with `.claude/skills/<name>` linking to it. The link must be relative and point at something that exists in the same layer (shared or one scope); a link to another link syncs only when that link does too. Other links are skipped with a warning, and a synced link never replaces a real directory in a project. Files keep their old behaviour: a project link to a file is compared by the file's content. `synapse add` stores what a link points to, not the link, so create links in the source by hand

## Shared vs Scoped

- Shared is the default for unscoped projects
- Use shared files for conventions that should apply everywhere
- Use scopes for app-specific or team-specific overrides
- In a scoped project, `synapse add <path>` writes to that scope by default
- In a scoped project, `synapse add <path> --shared` writes to the shared layer instead
- A scoped project reads from shared plus every scoped source whose scopes are contained by the project scope
- A `web,react` project receives `web`, `react`, and `react+web` scoped files
- Only `init`, `add` and `remove` take `--scope`, and only `add` and `remove` take `--shared`. `sync`, `status`, `diff` and the other commands use the scope saved in `.synapse.json` and reject both flags, so change a project's scope with `synapse init --scope`
- The `scopes/` and `blocks/` directories inside the source store are reserved for Synapse internals: neither is copied into projects, and `add`, `remove` and `diff` refuse paths under them
- Parent projects cannot add, diff, status, or sync files that belong to a nested Synapse project; run those commands from the nested root instead

## Doctor Checks

- `synapse doctor` runs built-in checks for AI instruction files like `AGENTS.md`, `CLAUDE.md`, and `.cursor/rules/*`
- On first run, `synapse doctor --yes` scaffolds editable check files in `.synapse/checks/`
- If `.synapse/checks/` exists, Synapse runs those custom checks instead of the built-in defaults
- `synapse doctor` exits 1 when any finding is an error, so it can gate CI; `--json` prints `{ "ok", "findings" }` instead of the list, where each finding is `{ "level": "error" | "warning" | "info", "code", "file"?, "message", "fix"? }`

### Repo checks

`synapse doctor --repo` adds checks for the conventions below, on the whole git repository that holds the project. Each broken rule is an error, and file paths are relative to the repository root:

| Code | Fails when |
| --- | --- |
| `package-manager` | `package.json` at the root has no `packageManager`, or it isn't `pnpm@<version>` |
| `lockfile` | A `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`, `bun.lock` or `bun.lockb` is in the repo |
| `default-branch` | The default branch isn't `master`. Read from the GitHub Actions event, else from `origin/HEAD`; skipped when neither is known |
| `yaml` | A `.yml` or `.yaml` file is in the repo, except files their tools require in YAML: anything under `.github/`, `action.yml`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.yarnrc.yml`, Docker Compose files and `openai.yaml` |
| `json-schema` | A `.json` or `.jsonc` file at the root has no `"$schema"` key, except `package.json`, `package-lock.json`, `tsconfig*.json`, `jsconfig*.json`, `.synapse.json` and `.mcp.json` |
| `migration-changed` | A file under a `migrations/` folder that was already on the base branch is changed or deleted. Drizzle's `meta/_journal.json`, Payload's `migrations/index.ts` and Prisma's `migration_lock.toml` are skipped, since their tools rewrite them for every new migration |
| `migration-base` | In a GitHub Actions pull request, the branch's starting point on `origin/<base>` can't be found, so migrations weren't compared |

Migrations are compared with where the branch left the base: `GITHUB_BASE_REF` in a pull request, else the default branch, both read from `origin`. CI needs the history for that, such as `actions/checkout` with `fetch-depth: 0`. Uncommitted changes count too, so a local run catches an edit before it is committed.

To skip a file on purpose, list a glob for it in `.synapse.json`:

```json
{ "doctor": { "initialized": true, "ignore": ["packages/templates/**/*.yml"] } }
```

## Use Cases

- Keep `AGENTS.md` consistent across many repos
- Share editor configs like `.editorconfig` and `.prettierrc`
- Sync `.cursorrules` or `.cursor/rules/*.md` across related projects
- Distribute team conventions, starter files, and prompt templates

## License

MIT
