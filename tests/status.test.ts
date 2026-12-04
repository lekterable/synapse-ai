import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import type {
  ConfigManager,
  GlobalConfig,
  ProjectMetadata,
} from '../src/config'
import {
  applySyncPlan,
  buildSyncPlan,
  detectConflicts,
} from '../src/sync-engine'

const cliPath = join(process.cwd(), 'dist', 'cli.js')

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex')

const createSandbox = async () => {
  const root = await mkdtemp(join(tmpdir(), 'synapse-status-test-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const sourceRoot = join(home, '.synapse', 'source')
  const backupRoot = join(home, '.synapse', 'backups')
  await Promise.all([
    mkdir(sourceRoot, { recursive: true }),
    mkdir(join(home, '.config', 'synapse'), { recursive: true }),
  ])
  return { root, home, sourceRoot, backupRoot }
}

const createTestConfigManager = (
  projectRoot: string,
  sourceRoot: string,
  backupRoot: string,
  ignoredPatterns: string[] = [],
): ConfigManager => {
  const metadataPath = join(projectRoot, '.synapse.json')
  let globalConfig: GlobalConfig = {
    sourcePath: sourceRoot,
    backupEnabled: true,
    backupPath: backupRoot,
    ignoredPatterns,
    projects: [projectRoot],
  }

  const getProjectMetadata = (): ProjectMetadata => {
    if (!existsSync(metadataPath)) {
      return {
        version: 1,
        scope: undefined,
        syncedFiles: {},
        fileHashes: {},
        doctor: { initialized: false },
      }
    }

    return JSON.parse(readFileSync(metadataPath, 'utf-8')) as ProjectMetadata
  }

  return {
    getGlobalConfig: () => globalConfig,
    setGlobalConfig: (updates) => {
      globalConfig = { ...globalConfig, ...updates }
    },
    getProjectMetadata,
    setProjectMetadata: (updates) => {
      const next: ProjectMetadata = { ...getProjectMetadata(), ...updates }
      writeFileSync(
        metadataPath,
        `${JSON.stringify(next, undefined, 2)}\n`,
        'utf-8',
      )
    },
    hasProjectMetadata: () => existsSync(metadataPath),
    deleteProjectMetadata: () => {
      rmSync(metadataPath, { force: true })
    },
    getSourcePath: () => sourceRoot,
    getBackupPath: () => backupRoot,
  }
}

const writeText = async (filePath: string, content: string): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf-8')
}

const writeGlobalConfig = async (
  home: string,
  projects: string[],
): Promise<void> => {
  await writeText(
    join(home, '.config', 'synapse', 'config.json'),
    `${JSON.stringify(
      {
        sourcePath: join(home, '.synapse', 'source'),
        backupEnabled: true,
        backupPath: join(home, '.synapse', 'backups'),
        ignoredPatterns: [],
        projects,
      },
      undefined,
      2,
    )}\n`,
  )
}

const writeProjectMetadata = async (
  projectRoot: string,
  metadata: Partial<ProjectMetadata>,
): Promise<void> => {
  await writeText(
    join(projectRoot, '.synapse.json'),
    `${JSON.stringify(
      {
        version: 1,
        syncedFiles: {},
        fileHashes: {},
        ...metadata,
      },
      undefined,
      2,
    )}\n`,
  )
}

const runCli = (
  cwd: string,
  home: string,
  args: string[],
  extraEnv: Record<string, string> = {},
) =>
  spawnSync('node', [cliPath, ...args], {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      COLUMNS: '200',
      LINES: '40',
      ...extraEnv,
    },
  })

describe('removed-in-source orphans', () => {
  it('should detect removed-in-source, back up and remove unmodified files, and prune metadata', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), 'orphan-content\n')
    await writeText(join(sandbox.sourceRoot, 'keep.md'), 'keep-content\n')
    await mkdir(projectRoot, { recursive: true })

    const configManager = createTestConfigManager(
      projectRoot,
      sandbox.sourceRoot,
      sandbox.backupRoot,
    )
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: {},
      fileHashes: {},
    })

    const initialPlan = await buildSyncPlan(projectRoot, configManager)
    expect(await applySyncPlan(initialPlan, configManager)).toBe(2)

    await rm(join(sandbox.sourceRoot, 'AGENTS.md'))

    const statuses = await detectConflicts(projectRoot, configManager)
    expect(statuses).toEqual([
      expect.objectContaining({
        file: 'AGENTS.md',
        status: 'removed-in-source',
        lastSync: expect.any(String),
      }),
      expect.objectContaining({
        file: 'keep.md',
        status: 'in-sync',
      }),
    ])

    const cleanupPlan = await buildSyncPlan(projectRoot, configManager)
    expect(cleanupPlan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: 'AGENTS.md',
          reason: 'removed-in-source',
          needsSync: true,
          projectExists: true,
        }),
        expect.objectContaining({
          file: 'keep.md',
          reason: 'in-sync',
          needsSync: false,
        }),
      ]),
    )

    expect(await applySyncPlan(cleanupPlan, configManager)).toBe(1)

    await expect(
      readFile(join(projectRoot, 'AGENTS.md'), 'utf-8'),
    ).rejects.toThrow()
    expect(await readFile(join(projectRoot, 'keep.md'), 'utf-8')).toBe(
      'keep-content\n',
    )

    const backups = await readdir(sandbox.backupRoot)
    expect(backups).toHaveLength(1)
    expect(backups[0]).toMatch(/-AGENTS\.md$/)
    expect(await readFile(join(sandbox.backupRoot, backups[0]!), 'utf-8')).toBe(
      'orphan-content\n',
    )

    const metadata = configManager.getProjectMetadata()
    expect(metadata.syncedFiles).not.toHaveProperty('AGENTS.md')
    expect(metadata.fileHashes).not.toHaveProperty('AGENTS.md')
    expect(metadata.syncedFiles).toHaveProperty('keep.md')
    expect(metadata.fileHashes).toHaveProperty('keep.md')
    expect(await detectConflicts(projectRoot, configManager)).toEqual([
      expect.objectContaining({ file: 'keep.md', status: 'in-sync' }),
    ])
  })

  it('should treat locally modified files removed in source as conflicts and preserve local edits', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await mkdir(projectRoot, { recursive: true })
    await writeText(join(projectRoot, 'AGENTS.md'), 'local-edits\n')
    await writeGlobalConfig(sandbox.home, [projectRoot])
    await writeProjectMetadata(projectRoot, {
      syncedFiles: { 'AGENTS.md': '2026-01-01T00:00:00.000Z' },
      fileHashes: { 'AGENTS.md': sha256('original-content\n') },
    })

    const configManager = createTestConfigManager(
      projectRoot,
      sandbox.sourceRoot,
      sandbox.backupRoot,
    )

    const statuses = await detectConflicts(projectRoot, configManager)
    expect(statuses).toEqual([
      {
        file: 'AGENTS.md',
        status: 'removed-in-source',
        lastSync: '2026-01-01T00:00:00.000Z',
      },
    ])

    const plan = await buildSyncPlan(projectRoot, configManager)
    expect(plan).toEqual([
      expect.objectContaining({
        file: 'AGENTS.md',
        reason: 'conflict',
        needsSync: true,
        projectExists: true,
        removedInSource: true,
      }),
    ])

    const nonInteractive = runCli(projectRoot, sandbox.home, ['sync'])
    expect(nonInteractive.status).toBe(1)
    expect(nonInteractive.stderr).toContain(
      'Interactive conflict resolution is unavailable',
    )
    expect(await readFile(join(projectRoot, 'AGENTS.md'), 'utf-8')).toBe(
      'local-edits\n',
    )

    const ours = runCli(projectRoot, sandbox.home, [
      'sync',
      '--strategy',
      'ours',
      '--yes',
    ])
    expect(ours.status).toBe(0)
    expect(stripVTControlCharacters(ours.stdout)).toContain(
      'Skipped 1 conflict file(s).',
    )
    expect(await readFile(join(projectRoot, 'AGENTS.md'), 'utf-8')).toBe(
      'local-edits\n',
    )

    const theirs = runCli(projectRoot, sandbox.home, [
      'sync',
      '--strategy',
      'theirs',
      '--yes',
    ])
    expect(theirs.status).toBe(0)
    await expect(
      readFile(join(projectRoot, 'AGENTS.md'), 'utf-8'),
    ).rejects.toThrow()
    const backups = await readdir(sandbox.backupRoot)
    expect(backups).toHaveLength(1)
    expect(await readFile(join(sandbox.backupRoot, backups[0]!), 'utf-8')).toBe(
      'local-edits\n',
    )

    const metadata = JSON.parse(
      await readFile(join(projectRoot, '.synapse.json'), 'utf-8'),
    ) as ProjectMetadata
    expect(metadata.syncedFiles).not.toHaveProperty('AGENTS.md')
    expect(metadata.fileHashes).not.toHaveProperty('AGENTS.md')
  })

  it('should prune metadata without error when a removed-in-source file is already absent on disk', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await mkdir(projectRoot, { recursive: true })
    const configManager = createTestConfigManager(
      projectRoot,
      sandbox.sourceRoot,
      sandbox.backupRoot,
    )
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: { 'gone.md': '2026-01-01T00:00:00.000Z' },
      fileHashes: { 'gone.md': sha256('old\n') },
    })

    expect(await detectConflicts(projectRoot, configManager)).toEqual([
      {
        file: 'gone.md',
        status: 'removed-in-source',
        lastSync: '2026-01-01T00:00:00.000Z',
      },
    ])

    const plan = await buildSyncPlan(projectRoot, configManager)
    expect(plan).toEqual([
      expect.objectContaining({
        file: 'gone.md',
        reason: 'removed-in-source',
        needsSync: true,
        projectExists: false,
      }),
    ])

    expect(await applySyncPlan(plan, configManager)).toBe(1)
    expect(existsSync(sandbox.backupRoot)).toBe(false)
    const metadata = configManager.getProjectMetadata()
    expect(metadata.syncedFiles).not.toHaveProperty('gone.md')
    expect(metadata.fileHashes).not.toHaveProperty('gone.md')
  })

  it('should skip ignored files for removed-in-source detection and plan', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await writeText(join(projectRoot, 'debug.log'), 'logs\n')
    const configManager = createTestConfigManager(
      projectRoot,
      sandbox.sourceRoot,
      sandbox.backupRoot,
    )
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: { 'debug.log': '2026-01-01T00:00:00.000Z' },
      fileHashes: { 'debug.log': sha256('logs\n') },
    })

    expect(await detectConflicts(projectRoot, configManager)).toEqual([])
    expect(await buildSyncPlan(projectRoot, configManager)).toEqual([
      expect.objectContaining({
        file: 'debug.log',
        reason: 'ignored',
        needsSync: false,
      }),
    ])
  })

  it('should remove an unmodified symlink orphan and treat a retargeted symlink as a conflict', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await mkdir(projectRoot, { recursive: true })
    await symlink('target-a.md', join(projectRoot, 'clean-link.md'))
    await symlink('target-edited.md', join(projectRoot, 'dirty-link.md'))
    const configManager = createTestConfigManager(
      projectRoot,
      sandbox.sourceRoot,
      sandbox.backupRoot,
    )
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: {
        'clean-link.md': '2026-01-01T00:00:00.000Z',
        'dirty-link.md': '2026-01-01T00:00:00.000Z',
      },
      fileHashes: {
        'clean-link.md': sha256('symlink:target-a.md'),
        'dirty-link.md': sha256('symlink:target-b.md'),
      },
    })

    const plan = await buildSyncPlan(projectRoot, configManager)
    expect(plan).toEqual([
      expect.objectContaining({
        file: 'clean-link.md',
        reason: 'removed-in-source',
        needsSync: true,
        projectExists: true,
      }),
      expect.objectContaining({
        file: 'dirty-link.md',
        reason: 'conflict',
        needsSync: true,
        projectExists: true,
        removedInSource: true,
      }),
    ])

    const nonConflictPlan = plan.filter((item) => item.reason !== 'conflict')
    expect(await applySyncPlan(nonConflictPlan, configManager)).toBe(1)
    await expect(lstat(join(projectRoot, 'clean-link.md'))).rejects.toThrow()
    expect(
      (await lstat(join(projectRoot, 'dirty-link.md'))).isSymbolicLink(),
    ).toBe(true)
  })
})

describe('status --check --all --json', () => {
  it('should exit 0 with status --check when all files are in sync', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    const content = 'shared-rules\n'
    await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), content)
    await writeText(join(projectRoot, 'AGENTS.md'), content)
    await writeGlobalConfig(sandbox.home, [projectRoot])
    await writeProjectMetadata(projectRoot, {
      syncedFiles: { 'AGENTS.md': '2026-01-01T00:00:00.000Z' },
      fileHashes: { 'AGENTS.md': sha256(content) },
    })

    const result = runCli(projectRoot, sandbox.home, ['status', '--check'])
    expect(result.status).toBe(0)
    expect(stripVTControlCharacters(result.stdout)).toContain('AGENTS.md')
  })

  it.each([
    ['out-of-sync', 'changed-local\n', 'original\n', true, '⚠'],
    ['missing', undefined, 'original\n', true, '✗'],
    ['new', 'untracked\n', 'untracked\n', false, '➕'],
    ['removed-in-source', 'orphan\n', undefined, true, '− removed in source'],
  ])(
    'should exit 1 with status --check when a file is %s',
    async (_, projectContent, sourceContent, hasMetadata, expectedText) => {
      const sandbox = await createSandbox()
      const projectRoot = join(sandbox.root, 'project')
      await mkdir(projectRoot, { recursive: true })
      if (sourceContent !== undefined) {
        await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), sourceContent)
      }
      if (projectContent !== undefined) {
        await writeText(join(projectRoot, 'AGENTS.md'), projectContent)
      }
      await writeGlobalConfig(sandbox.home, [projectRoot])
      await writeProjectMetadata(
        projectRoot,
        hasMetadata
          ? {
              syncedFiles: { 'AGENTS.md': '2026-01-01T00:00:00.000Z' },
              fileHashes: {
                'AGENTS.md': sha256(
                  sourceContent ?? projectContent ?? 'orphan\n',
                ),
              },
            }
          : {},
      )

      const result = runCli(projectRoot, sandbox.home, ['status', '--check'])
      expect(result.status).toBe(1)
      expect(stripVTControlCharacters(result.stdout)).toContain(expectedText)
    },
  )

  it('should print clean JSON without ANSI for status --json and respect --check', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await writeText(join(sandbox.sourceRoot, 'keep.md'), 'same\n')
    await writeText(join(projectRoot, 'keep.md'), 'same\n')
    await writeText(join(projectRoot, 'orphan.md'), 'old\n')
    await writeGlobalConfig(sandbox.home, [projectRoot])
    await writeProjectMetadata(projectRoot, {
      scope: 'web',
      syncedFiles: {
        'keep.md': '2026-01-01T00:00:00.000Z',
        'orphan.md': '2026-01-01T00:00:00.000Z',
      },
      fileHashes: {
        'keep.md': sha256('same\n'),
        'orphan.md': sha256('old\n'),
      },
    })

    const plain = runCli(projectRoot, sandbox.home, ['status', '--json'], {
      FORCE_COLOR: '1',
    })
    expect(plain.status).toBe(0)
    expect(plain.stdout).toBe(stripVTControlCharacters(plain.stdout))
    expect(JSON.parse(plain.stdout)).toEqual({
      project: projectRoot,
      scope: 'web',
      ok: false,
      files: [
        {
          file: 'keep.md',
          status: 'in-sync',
          lastSync: '2026-01-01T00:00:00.000Z',
        },
        {
          file: 'orphan.md',
          status: 'removed-in-source',
          lastSync: '2026-01-01T00:00:00.000Z',
        },
      ],
    })

    const checked = runCli(projectRoot, sandbox.home, [
      'status',
      '--check',
      '--json',
    ])
    expect(checked.status).toBe(1)
    expect(JSON.parse(checked.stdout)).toMatchObject({ ok: false })
  })

  it('should check all registered projects with status --all, --check, and --json', async () => {
    const sandbox = await createSandbox()
    const app = join(sandbox.root, 'app')
    const lib = join(sandbox.root, 'lib')
    const gone = join(sandbox.root, 'gone')
    const scratch = join(sandbox.root, 'scratch')
    await mkdir(scratch, { recursive: true })
    await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), 'shared\n')
    await writeText(join(app, 'AGENTS.md'), 'shared\n')
    await writeText(join(lib, 'AGENTS.md'), 'edited\n')
    await writeProjectMetadata(app, {
      syncedFiles: { 'AGENTS.md': '2026-01-01T00:00:00.000Z' },
      fileHashes: { 'AGENTS.md': sha256('shared\n') },
    })
    await writeProjectMetadata(lib, {
      scope: 'web',
      syncedFiles: { 'AGENTS.md': '2026-01-01T00:00:00.000Z' },
      fileHashes: { 'AGENTS.md': sha256('shared\n') },
    })
    await writeGlobalConfig(sandbox.home, [app, lib, gone])

    const allPlain = runCli(scratch, sandbox.home, ['status', '--all'])
    expect(allPlain.status).toBe(0)
    const stdout = stripVTControlCharacters(allPlain.stdout)
    expect(stdout).toContain(app)
    expect(stdout).toContain(lib)
    expect(stdout).toContain(`${gone}  (missing)`)
    expect(stdout).toContain('1 in sync, 1 out of sync across 3 project(s)')

    const allCheck = runCli(scratch, sandbox.home, [
      'status',
      '--all',
      '--check',
    ])
    expect(allCheck.status).toBe(1)

    const allJson = runCli(
      scratch,
      sandbox.home,
      ['status', '--all', '--check', '--json'],
      { FORCE_COLOR: '1' },
    )
    expect(allJson.status).toBe(1)
    expect(allJson.stdout).toBe(stripVTControlCharacters(allJson.stdout))
    expect(JSON.parse(allJson.stdout)).toEqual({
      ok: false,
      projects: [
        {
          project: app,
          missing: false,
          ok: true,
          files: [
            {
              file: 'AGENTS.md',
              status: 'in-sync',
              lastSync: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
        {
          project: lib,
          scope: 'web',
          missing: false,
          ok: false,
          files: [
            {
              file: 'AGENTS.md',
              status: 'out-of-sync',
              lastSync: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
        {
          project: gone,
          missing: true,
          ok: true,
          files: [],
        },
      ],
    })

    await writeText(join(lib, 'AGENTS.md'), 'shared\n')
    const allFixed = runCli(scratch, sandbox.home, [
      'status',
      '--all',
      '--check',
      '--json',
    ])
    expect(allFixed.status).toBe(0)
    expect(JSON.parse(allFixed.stdout)).toMatchObject({ ok: true })
  })

  it('should reject combining --all and --root on status', async () => {
    const sandbox = await createSandbox()
    const result = runCli(sandbox.root, sandbox.home, [
      'status',
      '--all',
      '--root',
      'apps/web',
    ])
    expect(result.status).toBe(1)
    expect(stripVTControlCharacters(result.stderr)).toContain(
      'Cannot combine --all and --root',
    )
  })
})
