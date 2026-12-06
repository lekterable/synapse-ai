import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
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

const SYNC_TIME = '2026-01-01T00:00:00.000Z'

const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex')

const synced = (files: string[]): Record<string, string> =>
  Object.fromEntries(files.map((file) => [file, SYNC_TIME]))

type Sandbox = Awaited<ReturnType<typeof createSandbox>>

const createSandbox = async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'synapse-status-test-')),
  )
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
  sandbox: Sandbox,
  ignoredPatterns: string[] = [],
): ConfigManager => {
  const metadataPath = join(projectRoot, '.synapse.json')
  let globalConfig: GlobalConfig = {
    sourcePath: sandbox.sourceRoot,
    backupEnabled: true,
    backupPath: sandbox.backupRoot,
    ignoredPatterns,
    projects: [projectRoot],
  }

  const getProjectMetadata = (): ProjectMetadata =>
    existsSync(metadataPath)
      ? (JSON.parse(readFileSync(metadataPath, 'utf-8')) as ProjectMetadata)
      : {
          version: 1,
          scope: undefined,
          syncedFiles: {},
          fileHashes: {},
          doctor: { initialized: false },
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
    deleteProjectMetadata: () => rmSync(metadataPath, { force: true }),
    getSourcePath: () => sandbox.sourceRoot,
    getBackupPath: () => sandbox.backupRoot,
  }
}

const writeText = async (filePath: string, content: string): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf-8')
}

const writeGlobalConfig = async (
  home: string,
  projects: string[],
): Promise<void> =>
  writeText(
    join(home, '.config', 'synapse', 'config.json'),
    `${JSON.stringify({
      sourcePath: join(home, '.synapse', 'source'),
      backupEnabled: true,
      backupPath: join(home, '.synapse', 'backups'),
      ignoredPatterns: [],
      projects,
    })}\n`,
  )

const writeProjectMetadata = async (
  projectRoot: string,
  metadata: Partial<ProjectMetadata>,
): Promise<void> =>
  writeText(
    join(projectRoot, '.synapse.json'),
    `${JSON.stringify({ version: 1, syncedFiles: {}, fileHashes: {}, ...metadata })}\n`,
  )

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

    const configManager = createTestConfigManager(projectRoot, sandbox)
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: {},
      fileHashes: {},
    })

    const initialPlan = await buildSyncPlan(projectRoot, configManager)
    expect(await applySyncPlan(initialPlan, configManager)).toBe(2)
    await rm(join(sandbox.sourceRoot, 'AGENTS.md'))

    expect(await detectConflicts(projectRoot, configManager)).toEqual([
      expect.objectContaining({
        file: 'AGENTS.md',
        status: 'removed-in-source',
        lastSync: expect.any(String),
      }),
      expect.objectContaining({ file: 'keep.md', status: 'in-sync' }),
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
      syncedFiles: synced(['AGENTS.md']),
      fileHashes: { 'AGENTS.md': sha256('original-content\n') },
    })

    const configManager = createTestConfigManager(projectRoot, sandbox)
    expect(await detectConflicts(projectRoot, configManager)).toEqual([
      { file: 'AGENTS.md', status: 'removed-in-source', lastSync: SYNC_TIME },
    ])
    expect(await buildSyncPlan(projectRoot, configManager)).toEqual([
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
    const configManager = createTestConfigManager(projectRoot, sandbox)
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['gone.md']),
      fileHashes: { 'gone.md': sha256('old\n') },
    })

    expect(await detectConflicts(projectRoot, configManager)).toEqual([
      { file: 'gone.md', status: 'removed-in-source', lastSync: SYNC_TIME },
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
    const configManager = createTestConfigManager(projectRoot, sandbox)
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['debug.log']),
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
    await writeText(join(projectRoot, 'target-file.md'), 'file-content\n')
    await symlink('target-a.md', join(projectRoot, 'clean-link.md'))
    await symlink('target-edited.md', join(projectRoot, 'dirty-link.md'))
    await symlink('target-file.md', join(projectRoot, 'content-link.md'))
    const configManager = createTestConfigManager(projectRoot, sandbox)
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: synced([
        'clean-link.md',
        'dirty-link.md',
        'content-link.md',
      ]),
      fileHashes: {
        'clean-link.md': sha256('symlink:target-a.md'),
        'dirty-link.md': sha256('symlink:target-b.md'),
        'content-link.md': sha256('file-content\n'),
      },
    })

    const plan = await buildSyncPlan(projectRoot, configManager)
    expect(plan).toEqual([
      expect.objectContaining({
        file: 'clean-link.md',
        reason: 'removed-in-source',
        needsSync: true,
        projectExists: true,
        link: true,
      }),
      expect.objectContaining({
        file: 'content-link.md',
        reason: 'removed-in-source',
        needsSync: true,
        projectExists: true,
        link: true,
      }),
      expect.objectContaining({
        file: 'dirty-link.md',
        reason: 'conflict',
        needsSync: true,
        projectExists: true,
        link: true,
        removedInSource: true,
      }),
    ])

    expect(
      await applySyncPlan(
        plan.filter((item) => item.reason !== 'conflict'),
        configManager,
      ),
    ).toBe(2)
    await expect(lstat(join(projectRoot, 'clean-link.md'))).rejects.toThrow()
    await expect(lstat(join(projectRoot, 'content-link.md'))).rejects.toThrow()
    expect(
      (await lstat(join(projectRoot, 'dirty-link.md'))).isSymbolicLink(),
    ).toBe(true)
  })

  it('should render removed in source in CLI sync --dry-run and prune unmodified orphans via sync --yes', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await writeText(join(projectRoot, 'orphan.md'), 'orphan\n')
    await writeGlobalConfig(sandbox.home, [projectRoot])
    await writeProjectMetadata(projectRoot, {
      syncedFiles: synced(['orphan.md']),
      fileHashes: { 'orphan.md': sha256('orphan\n') },
    })

    const dryRun = runCli(projectRoot, sandbox.home, ['sync', '--dry-run'])
    expect(dryRun.status).toBe(0)
    expect(stripVTControlCharacters(dryRun.stdout)).toMatch(
      /orphan\.md\s+removed in source/,
    )
    expect(runCli(projectRoot, sandbox.home, ['sync', '--yes']).status).toBe(0)
    await expect(
      readFile(join(projectRoot, 'orphan.md'), 'utf-8'),
    ).rejects.toThrow()
  })

  it('should prune absent syncedFiles-only orphans and flag on-disk ones as conflict', async () => {
    const sandbox = await createSandbox()
    const syncProject = join(sandbox.root, 'sync-proj')
    const configManager = createTestConfigManager(syncProject, sandbox)
    await writeText(join(syncProject, 'legacy.md'), 'keep-me\n')
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['legacy.md', 'gone-legacy.md']),
      fileHashes: {},
    })

    const statuses = await detectConflicts(syncProject, configManager)
    expect(statuses.map((item) => [item.file, item.status])).toEqual([
      ['gone-legacy.md', 'removed-in-source'],
      ['legacy.md', 'removed-in-source'],
    ])
    const fullPlan = await buildSyncPlan(syncProject, configManager)
    expect(
      fullPlan.map((item) => [item.file, item.reason, item.projectExists]),
    ).toEqual([
      ['gone-legacy.md', 'removed-in-source', false],
      ['legacy.md', 'conflict', true],
    ])
    expect(
      await applySyncPlan(
        fullPlan.filter((item) => item.reason !== 'conflict'),
        configManager,
      ),
    ).toBe(1)
    expect(configManager.getProjectMetadata().syncedFiles).not.toHaveProperty(
      'gone-legacy.md',
    )
    expect(await readFile(join(syncProject, 'legacy.md'), 'utf-8')).toBe(
      'keep-me\n',
    )
  })

  it('should treat tracked files under the reserved blocks namespace as removed-in-source', async () => {
    const sandbox = await createSandbox()
    const syncProject = join(sandbox.root, 'sync-proj')
    const configManager = createTestConfigManager(syncProject, sandbox)
    await writeText(
      join(syncProject, 'blocks', 'code-conventions.md'),
      'old-block\n',
    )
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['blocks/code-conventions.md']),
      fileHashes: {
        'blocks/code-conventions.md': sha256('old-block\n'),
      },
    })

    const statuses = await detectConflicts(syncProject, configManager)
    expect(statuses.map((item) => [item.file, item.status])).toEqual([
      ['blocks/code-conventions.md', 'removed-in-source'],
    ])
    const plan = await buildSyncPlan(syncProject, configManager)
    expect(
      plan.map((item) => [item.file, item.reason, item.projectExists]),
    ).toEqual([['blocks/code-conventions.md', 'removed-in-source', true]])
    expect(await applySyncPlan(plan, configManager)).toBe(1)
    await expect(
      readFile(join(syncProject, 'blocks', 'code-conventions.md'), 'utf-8'),
    ).rejects.toThrow()
  })

  it('should treat tracked files pointing at an escaping source symlink as removed-in-source', async () => {
    const sandbox = await createSandbox()
    const syncProject = join(sandbox.root, 'sync-proj')
    const configManager = createTestConfigManager(syncProject, sandbox)
    await writeText(join(sandbox.home, 'outside.md'), 'outside\n')
    await symlink('../outside.md', join(sandbox.sourceRoot, 'escape.md'))
    await writeText(join(syncProject, 'escape.md'), 'old-safe\n')
    configManager.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['escape.md']),
      fileHashes: {
        'escape.md': sha256('old-safe\n'),
      },
    })

    expect(
      (await detectConflicts(syncProject, configManager)).map((item) => [
        item.file,
        item.status,
      ]),
    ).toEqual([['escape.md', 'removed-in-source']])
    const fullPlan = await buildSyncPlan(syncProject, configManager)
    expect(
      fullPlan.map((item) => [item.file, item.reason, item.projectExists]),
    ).toEqual([['escape.md', 'removed-in-source', true]])
    expect(
      await buildSyncPlan(syncProject, configManager, 'escape.md'),
    ).toEqual([
      expect.objectContaining({
        file: 'escape.md',
        reason: 'removed-in-source',
      }),
    ])
    expect(await applySyncPlan(fullPlan, configManager)).toBe(1)
  })

  it('should leave a directory in the way untouched and warn during orphan cleanup', async () => {
    const sandbox = await createSandbox()
    const dirProject = join(sandbox.root, 'dir-proj')
    await writeText(join(dirProject, 'AGENTS.md', 'note.txt'), 'keep\n')
    await writeGlobalConfig(sandbox.home, [dirProject])
    await writeProjectMetadata(dirProject, {
      syncedFiles: synced(['AGENTS.md']),
      fileHashes: { 'AGENTS.md': sha256('old\n') },
    })

    const dirResult = runCli(dirProject, sandbox.home, ['sync', '--yes'])
    expect(dirResult.status).toBe(0)
    expect(dirResult.stderr).toContain('a directory is in the way')
    expect(
      await readFile(join(dirProject, 'AGENTS.md', 'note.txt'), 'utf-8'),
    ).toBe('keep\n')
  })

  it('should reject tracked orphan paths traversing a symlinked directory outside the project', async () => {
    const sandbox = await createSandbox()
    const outsideDir = join(sandbox.root, 'outside')
    const outsideFile = join(outsideDir, 'secret.txt')
    await writeText(outsideFile, 'do-not-delete\n')

    const escapeProject = join(sandbox.root, 'escape-proj')
    await mkdir(escapeProject, { recursive: true })
    await symlink(outsideDir, join(escapeProject, 'sub'))
    const escapeConfig = createTestConfigManager(escapeProject, sandbox)
    escapeConfig.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['sub/secret.txt']),
      fileHashes: { 'sub/secret.txt': sha256('do-not-delete\n') },
    })

    await expect(detectConflicts(escapeProject, escapeConfig)).rejects.toThrow(
      'Path resolves outside the project root',
    )
    await expect(buildSyncPlan(escapeProject, escapeConfig)).rejects.toThrow(
      'Path resolves outside the project root',
    )
    expect(await readFile(outsideFile, 'utf-8')).toBe('do-not-delete\n')
  })

  it('should reject tracked orphan paths traversing a symlinked directory into a nested project', async () => {
    const sandbox = await createSandbox()
    const nestedHost = join(sandbox.root, 'nested-host')
    const nestedApp = join(nestedHost, 'apps', 'web')
    await writeText(join(nestedApp, 'src', 'nested.txt'), 'nested-keep\n')
    await writeProjectMetadata(nestedApp, {})
    await symlink(join(nestedApp, 'src'), join(nestedHost, 'sub'))
    const nestedConfig = createTestConfigManager(nestedHost, sandbox)
    nestedConfig.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['sub/nested.txt']),
      fileHashes: { 'sub/nested.txt': sha256('nested-keep\n') },
    })

    await expect(buildSyncPlan(nestedHost, nestedConfig)).rejects.toThrow(
      'belongs to nested synapse project',
    )
  })

  it('should treat a symlink pointing outside the project as conflict without hashing its target', async () => {
    const sandbox = await createSandbox()
    const outsideFile = join(sandbox.root, 'outside', 'secret.txt')
    await writeText(outsideFile, 'do-not-delete\n')

    const linkHost = join(sandbox.root, 'link-host')
    await mkdir(linkHost, { recursive: true })
    await symlink(outsideFile, join(linkHost, 'leak.md'))
    const linkConfig = createTestConfigManager(linkHost, sandbox)
    linkConfig.setProjectMetadata({
      version: 1,
      syncedFiles: synced(['leak.md']),
      fileHashes: { 'leak.md': sha256('do-not-delete\n') },
    })

    expect(await buildSyncPlan(linkHost, linkConfig)).toEqual([
      expect.objectContaining({
        file: 'leak.md',
        reason: 'conflict',
        removedInSource: true,
      }),
    ])
  })
})

const statusFile = (file: string, status: string) => ({
  file,
  status,
  lastSync: SYNC_TIME,
})

const setupAllProjects = async () => {
  const sandbox = await createSandbox()
  const homeApp = join(sandbox.home, 'app')
  const siblingLib = join(sandbox.root, 'home2', 'lib')
  const gone = join(sandbox.root, 'gone')
  const noConfig = join(sandbox.root, 'no-config')
  const scratch = join(sandbox.root, 'scratch')
  await Promise.all([
    mkdir(scratch, { recursive: true }),
    mkdir(noConfig, { recursive: true }),
  ])
  await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), 'shared\n')
  await writeText(join(homeApp, 'AGENTS.md'), 'shared\n')
  await writeText(join(siblingLib, 'AGENTS.md'), 'edited\n')
  await writeProjectMetadata(homeApp, {
    syncedFiles: synced(['AGENTS.md']),
    fileHashes: { 'AGENTS.md': sha256('shared\n') },
  })
  await writeProjectMetadata(siblingLib, {
    scope: 'web',
    syncedFiles: synced(['AGENTS.md']),
    fileHashes: { 'AGENTS.md': sha256('shared\n') },
  })
  await writeGlobalConfig(sandbox.home, [homeApp, siblingLib, gone, noConfig])
  return { sandbox, homeApp, siblingLib, gone, noConfig, scratch }
}

describe('status --check --all --json', () => {
  it('should exit 0 with status --check when all files are in sync', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    const content = 'shared-rules\n'
    await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), content)
    await writeText(join(projectRoot, 'AGENTS.md'), content)
    await writeGlobalConfig(sandbox.home, [projectRoot])
    await writeProjectMetadata(projectRoot, {
      syncedFiles: synced(['AGENTS.md']),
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
      if (sourceContent !== undefined)
        await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), sourceContent)
      if (projectContent !== undefined)
        await writeText(join(projectRoot, 'AGENTS.md'), projectContent)
      await writeGlobalConfig(sandbox.home, [projectRoot])
      await writeProjectMetadata(
        projectRoot,
        hasMetadata
          ? {
              syncedFiles: synced(['AGENTS.md']),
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

  it('should print clean JSON without ANSI for status --json and report ok true when in sync', async () => {
    const sandbox = await createSandbox()
    const projectRoot = join(sandbox.root, 'project')
    await writeText(join(sandbox.sourceRoot, 'keep.md'), 'same\n')
    await writeText(join(projectRoot, 'keep.md'), 'same\n')
    await writeGlobalConfig(sandbox.home, [projectRoot])
    await writeProjectMetadata(projectRoot, {
      scope: 'web',
      syncedFiles: synced(['keep.md']),
      fileHashes: { 'keep.md': sha256('same\n') },
    })

    const inSync = runCli(projectRoot, sandbox.home, ['status', '--json'], {
      FORCE_COLOR: '1',
    })
    expect(inSync.status).toBe(0)
    expect(inSync.stdout).toBe(stripVTControlCharacters(inSync.stdout))
    expect(JSON.parse(inSync.stdout)).toEqual({
      project: projectRoot,
      scope: 'web',
      ok: true,
      files: [statusFile('keep.md', 'in-sync')],
    })

    await writeText(join(projectRoot, 'orphan.md'), 'old\n')
    await writeProjectMetadata(projectRoot, {
      scope: 'web',
      syncedFiles: synced(['keep.md', 'orphan.md']),
      fileHashes: { 'keep.md': sha256('same\n'), 'orphan.md': sha256('old\n') },
    })

    const checked = runCli(projectRoot, sandbox.home, [
      'status',
      '--check',
      '--json',
    ])
    expect(checked.status).toBe(1)
    expect(JSON.parse(checked.stdout)).toEqual({
      project: projectRoot,
      scope: 'web',
      ok: false,
      files: [
        statusFile('keep.md', 'in-sync'),
        statusFile('orphan.md', 'removed-in-source'),
      ],
    })
  })

  it('should render all registered projects, shorten only exact HOME paths, and exit 1 under --check', async () => {
    const { sandbox, siblingLib, gone, noConfig, scratch } =
      await setupAllProjects()

    const allPlain = runCli(scratch, sandbox.home, ['status', '--all'])
    expect(allPlain.status).toBe(0)
    const stdout = stripVTControlCharacters(allPlain.stdout)
    expect(stdout).toContain('~/app')
    expect(stdout).toContain(`${siblingLib} (web)`)
    expect(stdout).not.toContain('~2/')
    expect(stdout).toContain(`${gone}  (missing)`)
    expect(stdout).toContain(`${noConfig}  (missing)`)
    expect(stdout).toContain('1 in sync, 1 not in sync across 4 project(s)')
    expect(
      runCli(scratch, sandbox.home, ['status', '--all', '--check']).status,
    ).toBe(1)
  })

  it('should emit ANSI-free JSON for status --all --json and respect --check', async () => {
    const { sandbox, homeApp, siblingLib, gone, noConfig, scratch } =
      await setupAllProjects()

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
          project: homeApp,
          missing: false,
          ok: true,
          files: [statusFile('AGENTS.md', 'in-sync')],
        },
        {
          project: siblingLib,
          scope: 'web',
          missing: false,
          ok: false,
          files: [statusFile('AGENTS.md', 'out-of-sync')],
        },
        { project: gone, missing: true, ok: true, files: [] },
        { project: noConfig, missing: true, ok: true, files: [] },
      ],
    })

    await writeText(join(siblingLib, 'AGENTS.md'), 'shared\n')
    const allFixed = runCli(scratch, sandbox.home, [
      'status',
      '--all',
      '--check',
      '--json',
    ])
    expect(allFixed.status).toBe(0)
    expect(JSON.parse(allFixed.stdout)).toMatchObject({ ok: true })
  })

  it('should isolate invalid scopes and nested ownership errors per project in status --all', async () => {
    const sandbox = await createSandbox()
    const healthy = join(sandbox.root, 'healthy')
    const badScope = join(sandbox.root, 'bad-scope')
    const nestedHost = join(sandbox.root, 'nested-host')
    const scratch = join(sandbox.root, 'scratch')
    await Promise.all([
      mkdir(scratch, { recursive: true }),
      mkdir(badScope, { recursive: true }),
    ])
    await writeText(join(sandbox.sourceRoot, 'AGENTS.md'), 'shared\n')
    await writeText(join(healthy, 'AGENTS.md'), 'shared\n')
    await writeProjectMetadata(healthy, {
      syncedFiles: synced(['AGENTS.md']),
      fileHashes: { 'AGENTS.md': sha256('shared\n') },
    })
    await writeProjectMetadata(badScope, { scope: 'bad scope!' })
    await writeText(join(nestedHost, 'apps', 'web', '.cursorrules'), 'nested\n')
    await writeProjectMetadata(join(nestedHost, 'apps', 'web'), {})
    await writeProjectMetadata(nestedHost, {
      syncedFiles: synced(['apps/web/.cursorrules']),
      fileHashes: { 'apps/web/.cursorrules': sha256('nested\n') },
    })
    await writeGlobalConfig(sandbox.home, [healthy, badScope, nestedHost])

    const textResult = runCli(scratch, sandbox.home, [
      'status',
      '--all',
      '--check',
    ])
    expect(textResult.status).toBe(1)
    const stdout = stripVTControlCharacters(textResult.stdout)
    expect(stdout).toContain(healthy)
    expect(stdout).toContain(`${badScope}  (error:`)
    expect(stdout).toContain(`${nestedHost}  (error:`)
    expect(stdout).toContain(
      '1 in sync, 0 not in sync, 2 error(s) across 3 project(s)',
    )

    const jsonResult = runCli(scratch, sandbox.home, [
      'status',
      '--all',
      '--check',
      '--json',
    ])
    expect(jsonResult.status).toBe(1)
    expect(JSON.parse(jsonResult.stdout)).toEqual({
      ok: false,
      projects: [
        {
          project: healthy,
          missing: false,
          ok: true,
          files: [statusFile('AGENTS.md', 'in-sync')],
        },
        {
          project: badScope,
          missing: false,
          ok: false,
          error: expect.stringContaining('Scope names may only contain'),
          files: [],
        },
        {
          project: nestedHost,
          missing: false,
          ok: false,
          error: expect.stringContaining('belongs to nested synapse project'),
          files: [],
        },
      ],
    })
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
