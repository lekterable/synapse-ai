import { spawnSync } from 'node:child_process'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runCli, tempDir, writeText } from './helpers'

type Finding = { level: string; code: string; file?: string; fix?: string }

// No GitHub Actions variables leak in from CI, so each test sets its own.
const cleanEnv = (extra: Record<string, string>) => ({
  GITHUB_BASE_REF: '',
  GITHUB_EVENT_PATH: '',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  ...extra,
})

// A repo with an origin whose default branch is `branch`, holding `files`
// as its first commit, initialized as a Synapse project.
const createRepo = async (
  files: Record<string, string>,
  branch = 'master',
  doctorConfig: Record<string, unknown> = { initialized: true },
) => {
  const root = await realpath(await tempDir('synapse-repo-'))
  const home = join(root, 'home')
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  await mkdir(home)
  await mkdir(repo)

  const git = (...args: string[]) => {
    const result = spawnSync('git', args, {
      cwd: repo,
      encoding: 'utf-8',
      env: { ...process.env, HOME: home, ...cleanEnv({}) },
    })
    expect(result.status, result.stderr).toBe(0)
  }
  const write = (contents: Record<string, string>) =>
    Promise.all(
      Object.entries(contents).map(([file, content]) =>
        writeText(join(repo, file), content),
      ),
    )
  const cli = (args: string[], env: Record<string, string> = {}) =>
    runCli(repo, home, args, { env: cleanEnv(env) })
  const doctor = (env: Record<string, string> = {}) => {
    const result = cli(['doctor', '--repo', '--json'], env)
    const report = JSON.parse(result.stdout) as {
      ok: boolean
      findings: Finding[]
    }
    const errors = report.findings.filter(
      (finding) => finding.level === 'error',
    )
    expect(errors.filter((finding) => !finding.fix)).toEqual([])
    return {
      status: result.status,
      ok: report.ok,
      findings: errors.map((finding) => [finding.code, finding.file ?? '']),
    }
  }

  spawnSync('git', [
    'init',
    '--quiet',
    '--bare',
    `--initial-branch=${branch}`,
    origin,
  ])
  git('init', '--quiet', `--initial-branch=${branch}`)
  await write({
    '.synapse.json': JSON.stringify({
      version: 1,
      syncedFiles: {},
      fileHashes: {},
      doctor: doctorConfig,
    }),
    ...files,
  })
  git('add', '.')
  git('commit', '--quiet', '-m', 'feat: init')
  git('remote', 'add', 'origin', origin)
  git('push', '--quiet', 'origin', branch)
  git('remote', 'set-head', 'origin', branch)

  return { root, git, write, doctor, cli }
}

const PACKAGE = JSON.stringify({ packageManager: 'pnpm@12.0.0' })

describe('doctor --repo', () => {
  it('should pass a repo that follows every convention', async () => {
    const { doctor } = await createRepo({
      'package.json': PACKAGE,
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': '',
      '.github/workflows/ci.yml': '',
      'biome.json': '{ "$schema": "./schema.json" }',
      'tsconfig.json': '{}',
      'data/sites.json': '[]',
      'db/migrations/0001_init.sql': 'create table a (id int);',
    })

    expect(doctor()).toEqual({ status: 0, ok: true, findings: [] })
  })

  it('should flag each broken hygiene rule and exit 1', async () => {
    const { doctor } = await createRepo({
      'package.json': JSON.stringify({ packageManager: 'pnpm@' }),
      'app/package-lock.json': '{}',
      'yarn.lock': '',
      'config.yml': '',
      'docs/data.yaml': '',
      'settings.json': '{}',
    })

    expect(doctor()).toEqual({
      status: 1,
      ok: false,
      findings: [
        ['package-manager', 'package.json'],
        ['lockfile', 'app/package-lock.json'],
        ['lockfile', 'yarn.lock'],
        ['yaml', 'config.yml'],
        ['yaml', 'docs/data.yaml'],
        ['json-schema', 'settings.json'],
      ],
    })
  })

  it('should skip files listed in doctor.ignore, also after the first run', async () => {
    const { doctor, cli } = await createRepo(
      { 'templates/workflow.yml': '' },
      'master',
      { initialized: false, ignore: ['templates/**'] },
    )

    expect(cli(['doctor', '--yes']).status).toBe(0)
    expect(doctor().findings).toEqual([])
  })

  it('should check every file in a repo whose file list is over 1 MiB', async () => {
    const { root, doctor } = await createRepo({
      'package.json': PACKAGE,
      'yarn.lock': '',
    })
    // Index entries alone make `git ls-files` print over 1 MiB.
    const emptyBlob = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
    const entries = Array.from(
      { length: 5000 },
      (_, index) => `100644 ${emptyBlob}\tdeep/${'x'.repeat(240)}-${index}\n`,
    ).join('')
    const staged = spawnSync('git', ['update-index', '--index-info'], {
      cwd: join(root, 'repo'),
      input: entries,
      encoding: 'utf-8',
    })
    expect(staged.status, staged.stderr).toBe(0)

    expect(doctor().findings).toEqual([['lockfile', 'yarn.lock']])
  })

  it.each([
    ['origin/HEAD', 'main', undefined],
    ['the GitHub Actions event', 'master', 'main'],
  ])(
    'should flag a default branch other than master from %s',
    async (_, branch, eventBranch) => {
      const { doctor, root } = await createRepo({}, branch)
      const eventPath = join(root, 'event.json')
      await writeFile(
        eventPath,
        JSON.stringify({ repository: { default_branch: eventBranch } }),
      )

      expect(
        doctor(eventBranch ? { GITHUB_EVENT_PATH: eventPath } : {}).findings,
      ).toEqual([['default-branch', '']])
    },
  )

  it('should flag shipped migrations a branch changes or deletes', async () => {
    const { doctor, write, git } = await createRepo({
      'db/migrations/0001_init.sql': 'create table a (id int);',
      'db/migrations/0002_more.sql': 'create table b (id int);',
      'db/migrations/meta/_journal.json': '{"entries":[1,2]}',
    })
    git('checkout', '--quiet', '-b', 'feature')
    await write({
      'db/migrations/0001_init.sql': 'create table a (id bigint);',
      'db/migrations/0003_new.sql': 'create table c (id int);',
      'db/migrations/meta/_journal.json': '{"entries":[1,2,3]}',
    })
    git('rm', '--quiet', 'db/migrations/0002_more.sql')
    git('add', '.')
    git('commit', '--quiet', '-m', 'feat: change migrations')

    expect(doctor({ GITHUB_BASE_REF: 'master' })).toEqual({
      status: 1,
      ok: false,
      findings: [
        ['migration-changed', 'db/migrations/0001_init.sql'],
        ['migration-changed', 'db/migrations/0002_more.sql'],
      ],
    })
  })

  it('should check paths that git quotes', async () => {
    const { doctor, write, git } = await createRepo({
      'migrations/0001_zażółć.sql': 'create table a (id int);',
      'dane/ustawienia-ä.yml': '',
    })
    git('checkout', '--quiet', '-b', 'feature')
    await write({ 'migrations/0001_zażółć.sql': 'create table a (id bigint);' })

    expect(doctor({ GITHUB_BASE_REF: 'master' }).findings).toEqual([
      ['yaml', 'dane/ustawienia-ä.yml'],
      ['migration-changed', 'migrations/0001_zażółć.sql'],
    ])
  })

  it('should not flag a migration added and edited on the same branch', async () => {
    const { doctor, write, git } = await createRepo({})
    git('checkout', '--quiet', '-b', 'feature')
    await write({ 'migrations/0001.sql': 'create table a (id int);' })
    git('add', '.')
    git('commit', '--quiet', '-m', 'feat: add migration')
    await write({ 'migrations/0001.sql': 'create table a (id bigint);' })

    expect(doctor().findings).toEqual([])
  })

  it('should fail in a pull request when the base branch is missing', async () => {
    const { doctor } = await createRepo({})

    expect(doctor({ GITHUB_BASE_REF: 'release' }).findings).toEqual([
      ['migration-base', ''],
    ])
  })
})
