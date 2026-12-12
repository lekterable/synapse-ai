import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { minimatch } from 'minimatch'
import { z } from 'zod'
import type { DoctorFinding } from './doctor'

// The repo conventions `synapse doctor --repo` holds: pnpm, one lockfile, a
// `master` default branch, JSON config with `$schema` instead of YAML, and
// migrations that never change once they reach the default branch.

const PACKAGE_MANAGER = 'pnpm'
const DEFAULT_BRANCH = 'master'

const OTHER_LOCKFILES = [
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]

// YAML files their tools require: GitHub (anything under `.github/`, and
// action metadata), pnpm, Yarn, Docker Compose and Codex skill metadata.
const REQUIRED_YAML = [
  '**/.github/**',
  '**/.yarnrc.yml',
  '**/action.{yml,yaml}',
  '**/pnpm-lock.yaml',
  '**/pnpm-workspace.yaml',
  '**/{docker-compose,compose}*.{yml,yaml}',
  '**/openai.yaml',
]

// Root JSON files whose format a tool owns and that take no `$schema`.
const TOOL_JSON = [
  'package.json',
  'package-lock.json',
  'tsconfig*.json',
  'jsconfig*.json',
  '.synapse.json',
  '.mcp.json',
]

// A migration is any file under a `migrations/` folder, except the indexes a
// migration tool rewrites on every new one: Drizzle's journal, Payload's
// index and Prisma's lock.
const MIGRATION = '**/migrations/**'
const MIGRATION_INDEXES = [
  '**/migrations/meta/_journal.json',
  '**/migrations/index.{ts,js}',
  '**/migration_lock.toml',
]

const PackageJsonSchema = z.object({ packageManager: z.string().optional() })
const GithubEventSchema = z.object({
  repository: z.object({ default_branch: z.string() }),
})

type Git = (args: string[]) => string | undefined

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'))
  } catch {
    return undefined
  }
}

const createGit =
  (cwd: string): Git =>
  (args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf-8' })
    return result.status === 0 ? result.stdout.trim() : undefined
  }

// Paths come NUL-separated (`-z`), since git quotes non-ASCII and other
// special characters in its line output.
const paths = (output: string | undefined): string[] =>
  (output ?? '').split('\0').filter((path) => path !== '')

const matches = (file: string, patterns: string[]): boolean =>
  patterns.some((pattern) => minimatch(file, pattern, { dot: true }))

const error = (
  code: string,
  message: string,
  fix: string,
  file?: string,
): DoctorFinding => ({ level: 'error', code, file, message, fix })

const orIgnore = (reason: string): string =>
  `or list it in doctor.ignore in .synapse.json if its tool ${reason}`

const checkPackageManager = (root: string): DoctorFinding[] => {
  const path = join(root, 'package.json')
  if (!existsSync(path)) {
    return []
  }

  const parsed = PackageJsonSchema.safeParse(readJson(path))
  const packageManager = parsed.success ? parsed.data.packageManager : undefined

  return new RegExp(`^${PACKAGE_MANAGER}@\\d`).test(packageManager ?? '')
    ? []
    : [
        error(
          'package-manager',
          `package.json sets packageManager to ${packageManager ?? 'nothing'}, not ${PACKAGE_MANAGER}@<version>`,
          `Run npm pkg set packageManager=${PACKAGE_MANAGER}@$(npm view ${PACKAGE_MANAGER} version)`,
          'package.json',
        ),
      ]
}

const checkLockfiles = (files: string[]): DoctorFinding[] =>
  files
    .filter((file) => OTHER_LOCKFILES.includes(basename(file)))
    .map((file) =>
      error(
        'lockfile',
        `${basename(file)} is another package manager's lockfile`,
        `Delete it and run ${PACKAGE_MANAGER} install; with no pnpm-lock.yaml yet, run ${PACKAGE_MANAGER} import first to keep its versions`,
        file,
      ),
    )

const checkYaml = (files: string[]): DoctorFinding[] =>
  files
    .filter((file) => /\.ya?ml$/.test(file) && !matches(file, REQUIRED_YAML))
    .map((file) =>
      error(
        'yaml',
        'YAML config or data file',
        `Write it as JSON with a $schema, ${orIgnore('requires YAML')}`,
        file,
      ),
    )

const checkJsonSchema = (root: string, files: string[]): DoctorFinding[] =>
  files
    .filter(
      (file) =>
        !file.includes('/') &&
        /\.jsonc?$/.test(file) &&
        !matches(file, TOOL_JSON) &&
        !/"\$schema"\s*:/.test(readFileSync(join(root, file), 'utf-8')),
    )
    .map((file) =>
      error(
        'json-schema',
        'JSON config file without a $schema',
        `Add a "$schema" key that points at its JSON Schema, ${orIgnore('owns the format')}`,
        file,
      ),
    )

const readDefaultBranch = (git: Git): string | undefined => {
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (eventPath && existsSync(eventPath)) {
    const event = GithubEventSchema.safeParse(readJson(eventPath))
    if (event.success) {
      return event.data.repository.default_branch
    }
  }

  return git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])?.replace(
    /^origin\//,
    '',
  )
}

const checkDefaultBranch = (branch: string | undefined): DoctorFinding[] =>
  branch === undefined || branch === DEFAULT_BRANCH
    ? []
    : [
        error(
          'default-branch',
          `The default branch is ${branch}, not ${DEFAULT_BRANCH}`,
          `Rename it with gh api -X POST repos/{owner}/{repo}/branches/${branch}/rename -f new_name=${DEFAULT_BRANCH}, then run git fetch origin && git remote set-head origin -a`,
        ),
      ]

// Migrations are compared with where this branch left the base: the branch a
// pull request merges into in GitHub Actions, else the default branch, both
// read from origin. A file there that this branch changed or deleted had
// already shipped.
const checkMigrations = (
  git: Git,
  defaultBranch: string | undefined,
): DoctorFinding[] => {
  const pullBase = process.env.GITHUB_BASE_REF || undefined
  const branch = pullBase ?? defaultBranch
  const mergeBase =
    branch === undefined
      ? undefined
      : git(['merge-base', `origin/${branch}`, 'HEAD'])

  if (branch === undefined || mergeBase === undefined) {
    return pullBase === undefined
      ? []
      : [
          error(
            'migration-base',
            `Can't find where this branch left origin/${pullBase}, so migrations were not compared`,
            'Check out the full history (actions/checkout with fetch-depth: 0), or fetch the base branch',
          ),
        ]
  }

  const isMigration = (file: string): boolean =>
    matches(file, [MIGRATION]) && !matches(file, MIGRATION_INDEXES)
  // With -z, --name-status prints each status and its path as two fields.
  const fields = paths(
    git([
      'diff',
      '-z',
      '--no-renames',
      '--name-status',
      '--diff-filter=MD',
      mergeBase,
      '--',
    ]),
  )
  const changes = Array.from(
    { length: Math.floor(fields.length / 2) },
    (_, index) => ({
      status: fields[index * 2] ?? '',
      file: fields[index * 2 + 1] ?? '',
    }),
  )

  return changes
    .filter(({ file }) => isMigration(file))
    .map(({ status, file }) =>
      error(
        'migration-changed',
        `Migration already on ${branch} was ${status === 'D' ? 'deleted' : 'changed'}`,
        'Restore it and add a new migration instead: databases that already ran it never run the new text',
        file,
      ),
    )
}

export const runRepoChecks = (
  projectRoot: string,
  ignore: string[],
): DoctorFinding[] => {
  const root = createGit(projectRoot)(['rev-parse', '--show-toplevel'])
  if (root === undefined) {
    return [
      {
        level: 'info',
        code: 'not-a-git-repo',
        message: 'Not a git repository, so the repo checks did not run',
      },
    ]
  }

  const git = createGit(root)
  const files = paths(
    git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']),
  ).filter((file) => existsSync(join(root, file)))
  const defaultBranch = readDefaultBranch(git)

  return [
    ...checkPackageManager(root),
    ...checkLockfiles(files),
    ...checkDefaultBranch(defaultBranch),
    ...checkYaml(files),
    ...checkJsonSchema(root, files),
    ...checkMigrations(git, defaultBranch),
  ].filter(
    (finding) => finding.file === undefined || !matches(finding.file, ignore),
  )
}
