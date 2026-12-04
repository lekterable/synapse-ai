import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { lstat, realpath, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathExists } from 'fs-extra'
import type { ConfigManager } from './config'
import {
  assertNoDirectory,
  backupFile,
  copyFileAtomic,
  copyLinkAtomic,
  entryExists,
  getEntryHash,
  getFileHash,
  isIgnored,
  isLink,
  listDirectoryFiles,
} from './file-manager'
import {
  BLOCKS_DIRECTORY,
  ensureSourceDir,
  listEffectiveSourceFiles,
  resolveEffectiveSourceFile,
  resolveSharedSourcePath,
  resolveTargetSourcePath,
  SCOPES_DIRECTORY,
  type SourceFileLocation,
} from './source'
import {
  isSubPath,
  normalizeRelativePath,
  toProjectRelativePath,
} from './utils/paths'
import {
  ensureProjectOwnsPath,
  findNestedProjectRootForPath,
  NestedProjectOwnershipError,
} from './utils/project-root'

export type FileStatus =
  | 'in-sync'
  | 'out-of-sync'
  | 'missing'
  | 'new'
  | 'removed-in-source'
export type ConflictStrategy = 'ask' | 'theirs' | 'ours' | 'skip'
export type SyncPlanReason =
  | 'in-sync'
  | 'missing-in-project'
  | 'changed'
  | 'conflict'
  | 'ignored'
  | 'missing-in-source'
  | 'removed-in-source'

export type FileStatusInfo = {
  file: string
  status: FileStatus
  lastSync?: string
}

export type SyncPlanItem = {
  file: string
  sourceFilePath: string
  projectFilePath: string
  reason: SyncPlanReason
  needsSync: boolean
  projectExists: boolean
  link: boolean
  removedInSource?: boolean
}

type SyncAccumulator = {
  count: number
  syncedFiles: Record<string, string>
  fileHashes: Record<string, string>
}

type AddFileOptions = {
  fileBasePath?: string
  targetScope?: string
}

type AddTarget = {
  relativeFilePath: string
  projectFilePath: string
  destPath: string
}

const isReservedSourcePath = (relativeFilePath: string): boolean =>
  [BLOCKS_DIRECTORY, SCOPES_DIRECTORY].some(
    (directory) =>
      relativeFilePath === directory ||
      relativeFilePath.startsWith(`${directory}/`),
  )

const assertRealProjectOwnsPath = (
  projectRoot: string,
  relativeFilePath: string,
  projectFilePath: string,
): void => {
  if (!existsSync(projectRoot)) return

  const stopDir = resolve(projectRoot)
  const realRoot = realpathSync(stopDir)

  const checkAncestor = (dir: string, deepest: boolean): void => {
    if (dir === stopDir) return
    const exists = Boolean(lstatSync(dir, { throwIfNoEntry: false }))
    if (exists) {
      let realDir: string
      try {
        realDir = realpathSync(dir)
      } catch {
        throw new Error(
          `Path resolves outside the project root: ${relativeFilePath}`,
        )
      }
      if (!isSubPath(realRoot, realDir)) {
        throw new Error(
          `Path resolves outside the project root: ${relativeFilePath}`,
        )
      }
      if (deepest) {
        const nested = findNestedProjectRootForPath(
          realRoot,
          join(realDir, 'x'),
        )
        if (nested) {
          throw new NestedProjectOwnershipError(
            realRoot,
            relativeFilePath,
            nested,
          )
        }
      }
    }
    const parent = dirname(dir)
    if (parent !== dir) checkAncestor(parent, deepest && !exists)
  }

  checkAncestor(dirname(projectFilePath), true)
}

const resolveProjectFilePath = (
  projectRoot: string,
  relativeFilePath: string,
): { file: string; projectFilePath: string } => {
  const file = normalizeRelativePath(relativeFilePath)

  if (!file || file.startsWith('../')) {
    throw new Error(`Invalid relative file path: ${relativeFilePath}`)
  }

  const projectFilePath = ensureProjectOwnsPath(projectRoot, file)
  assertRealProjectOwnsPath(projectRoot, file, projectFilePath)

  return {
    file,
    projectFilePath,
  }
}

const omitKey = (
  record: Record<string, string>,
  keyToRemove: string,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== keyToRemove),
  )

const isTrackedInMetadata = (
  metadata: ReturnType<ConfigManager['getProjectMetadata']>,
  file: string,
): boolean =>
  Object.hasOwn(metadata.fileHashes, file) ||
  Object.hasOwn(metadata.syncedFiles, file)

const collectTargetFiles = (
  sourceFiles: SourceFileLocation[],
  metadata: ReturnType<ConfigManager['getProjectMetadata']>,
): string[] =>
  [
    ...new Set([
      ...sourceFiles.map(({ file }) => file),
      ...Object.keys(metadata.fileHashes),
      ...Object.keys(metadata.syncedFiles),
    ]),
  ].sort((left, right) => left.localeCompare(right))

const isSafeSymlinkTarget = async (
  projectRoot: string,
  projectFilePath: string,
): Promise<boolean> => {
  const [realProjectRoot, realTarget] = await Promise.all([
    realpath(projectRoot).catch(() => undefined),
    realpath(projectFilePath).catch(() => undefined),
  ])

  if (
    !realProjectRoot ||
    !realTarget ||
    !isSubPath(realProjectRoot, realTarget)
  ) {
    return false
  }

  return findNestedProjectRootForPath(realProjectRoot, realTarget) === undefined
}

const matchesStoredHash = async (
  projectRoot: string,
  projectFilePath: string,
  storedHash: string | undefined,
): Promise<boolean> => {
  if (storedHash === undefined) {
    return false
  }

  const stats = await lstat(projectFilePath)
  if (stats.isDirectory()) {
    return false
  }

  if (stats.isSymbolicLink()) {
    if ((await getEntryHash(projectFilePath)) === storedHash) {
      return true
    }

    if (!(await isSafeSymlinkTarget(projectRoot, projectFilePath))) {
      return false
    }

    const targetStats = await stat(projectFilePath).catch(() => undefined)
    return targetStats?.isFile()
      ? (await getFileHash(projectFilePath)) === storedHash
      : false
  }

  return (await getFileHash(projectFilePath)) === storedHash
}

const resolveTargetedSourceFile = async (
  sourceRoot: string,
  file: string,
  scope: string | undefined,
): Promise<SourceFileLocation | undefined> => {
  const candidate = await resolveEffectiveSourceFile(sourceRoot, file, scope)
  if (!candidate || !(await isLink(candidate.path))) {
    return candidate
  }

  const syncableFiles = await listEffectiveSourceFiles(sourceRoot, scope)
  return syncableFiles.find((entry) => entry.file === file)
}

const buildSyncPlanItem = async (
  projectRoot: string,
  sourceRoot: string,
  scope: string | undefined,
  relativeFilePath: string,
  configManager: ConfigManager,
  metadata: ReturnType<ConfigManager['getProjectMetadata']>,
  sourceFileMap?: Map<string, SourceFileLocation>,
): Promise<SyncPlanItem> => {
  const { file, projectFilePath } = resolveProjectFilePath(
    projectRoot,
    relativeFilePath,
  )
  const tracked = isTrackedInMetadata(metadata, file)
  const reservedTrackedOrphan = tracked && isReservedSourcePath(file)
  const sourceFile = reservedTrackedOrphan
    ? undefined
    : sourceFileMap
      ? sourceFileMap.get(file)
      : await resolveTargetedSourceFile(sourceRoot, file, scope)
  const sourceFilePath =
    sourceFile?.path ??
    (reservedTrackedOrphan
      ? join(sourceRoot, file)
      : resolveSharedSourcePath(sourceRoot, file))
  const link =
    sourceFile !== undefined
      ? await isLink(sourceFile.path)
      : await isLink(projectFilePath)
  const hashOf = link ? getEntryHash : getFileHash
  const projectExists = await (link ? entryExists : pathExists)(projectFilePath)

  if (!sourceFile) {
    if (!tracked) {
      return {
        file,
        sourceFilePath,
        projectFilePath,
        reason: 'missing-in-source',
        needsSync: false,
        projectExists,
        link,
      }
    }

    if (await isIgnored(projectFilePath, projectRoot, configManager)) {
      return {
        file,
        sourceFilePath,
        projectFilePath,
        reason: 'ignored',
        needsSync: false,
        projectExists,
        link,
        removedInSource: true,
      }
    }

    if (!projectExists) {
      return {
        file,
        sourceFilePath,
        projectFilePath,
        reason: 'removed-in-source',
        needsSync: true,
        projectExists: false,
        link,
        removedInSource: true,
      }
    }

    const unmodified = await matchesStoredHash(
      projectRoot,
      projectFilePath,
      metadata.fileHashes[file],
    )

    return {
      file,
      sourceFilePath,
      projectFilePath,
      reason: unmodified ? 'removed-in-source' : 'conflict',
      needsSync: true,
      projectExists: true,
      link,
      removedInSource: true,
    }
  }

  if (await isIgnored(projectFilePath, projectRoot, configManager)) {
    return {
      file,
      sourceFilePath: sourceFile.path,
      projectFilePath,
      reason: 'ignored',
      needsSync: false,
      projectExists,
      link,
    }
  }

  const sourceHash = await hashOf(sourceFile.path)

  if (!projectExists) {
    return {
      file,
      sourceFilePath: sourceFile.path,
      projectFilePath,
      reason: 'missing-in-project',
      needsSync: true,
      projectExists: false,
      link,
    }
  }

  const projectHash = await hashOf(projectFilePath)
  const storedHash = metadata.fileHashes[file]

  if (projectHash === sourceHash) {
    return {
      file,
      sourceFilePath: sourceFile.path,
      projectFilePath,
      reason: 'in-sync',
      needsSync: storedHash !== sourceHash,
      projectExists: true,
      link,
    }
  }

  const hasConflict =
    storedHash !== undefined &&
    projectHash !== storedHash &&
    sourceHash !== storedHash

  return {
    file,
    sourceFilePath: sourceFile.path,
    projectFilePath,
    reason: hasConflict ? 'conflict' : 'changed',
    needsSync: true,
    projectExists: true,
    link,
  }
}

export const getStatusSymbol = (status: FileStatus): string => {
  switch (status) {
    case 'in-sync':
      return '✓'
    case 'out-of-sync':
      return '⚠'
    case 'missing':
      return '✗'
    case 'new':
      return '➕'
    case 'removed-in-source':
      return '−'
  }
}

export const buildSyncPlan = async (
  projectRoot: string,
  configManager: ConfigManager,
  targetFile?: string,
  fileBasePath: string = projectRoot,
): Promise<SyncPlanItem[]> => {
  const sourceRoot = await ensureSourceDir(configManager)
  const metadata = configManager.getProjectMetadata()

  if (targetFile) {
    const targetRelativePath = toProjectRelativePath(
      projectRoot,
      targetFile,
      fileBasePath,
    )
    return [
      await buildSyncPlanItem(
        projectRoot,
        sourceRoot,
        metadata.scope,
        targetRelativePath,
        configManager,
        metadata,
      ),
    ]
  }

  const sourceFiles = await listEffectiveSourceFiles(sourceRoot, metadata.scope)
  const sourceFileMap = new Map(sourceFiles.map((entry) => [entry.file, entry]))
  const targetFiles = collectTargetFiles(sourceFiles, metadata)

  return Promise.all(
    targetFiles.map((targetRelativePath) =>
      buildSyncPlanItem(
        projectRoot,
        sourceRoot,
        metadata.scope,
        targetRelativePath,
        configManager,
        metadata,
        sourceFileMap,
      ),
    ),
  )
}

const logSyncError = (item: SyncPlanItem, error: unknown): void => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`Failed to sync ${item.file}: ${message}`)

  if (process.env.DEBUG) {
    console.error(error)
  }
}

const applySyncPlanItem = async (
  accumulator: SyncAccumulator,
  item: SyncPlanItem,
  dryRun: boolean,
  backupEnabled: boolean,
  backupPath: string,
): Promise<SyncAccumulator> => {
  if (!item.needsSync) {
    return accumulator
  }

  if (dryRun) {
    return {
      ...accumulator,
      count: accumulator.count + 1,
    }
  }

  try {
    if (
      item.reason === 'removed-in-source' ||
      (item.reason === 'conflict' && item.removedInSource)
    ) {
      if (item.projectExists && (await entryExists(item.projectFilePath))) {
        const existingStats = await lstat(item.projectFilePath).catch(
          () => undefined,
        )
        if (existingStats?.isDirectory()) {
          throw new Error(
            'a directory is in the way; move or remove it manually',
          )
        }

        if (backupEnabled) {
          await backupFile(item.projectFilePath, backupPath)
        }

        await rm(item.projectFilePath, { force: true })
      }

      return {
        count: accumulator.count + 1,
        syncedFiles: omitKey(accumulator.syncedFiles, item.file),
        fileHashes: omitKey(accumulator.fileHashes, item.file),
      }
    }

    if (item.reason !== 'in-sync') {
      if (item.link) {
        await assertNoDirectory(item.projectFilePath)
      }

      if (backupEnabled && item.projectExists) {
        await backupFile(item.projectFilePath, backupPath)
      }

      await (item.link ? copyLinkAtomic : copyFileAtomic)(
        item.sourceFilePath,
        item.projectFilePath,
      )
    }

    const hash = await (item.link ? getEntryHash : getFileHash)(
      item.projectFilePath,
    )
    const stats = await (item.link ? lstat : stat)(item.projectFilePath)

    return {
      count: accumulator.count + 1,
      syncedFiles: {
        ...accumulator.syncedFiles,
        [item.file]: stats.mtime.toISOString(),
      },
      fileHashes: {
        ...accumulator.fileHashes,
        [item.file]: hash,
      },
    }
  } catch (error) {
    logSyncError(item, error)
    return accumulator
  }
}

const getDetectedStatus = (
  storedHash: string | undefined,
  projectHash: string,
  sourceHash: string,
): FileStatus => {
  if (!storedHash) {
    return 'new'
  }

  return projectHash === sourceHash && projectHash === storedHash
    ? 'in-sync'
    : 'out-of-sync'
}

export const applySyncPlan = async (
  plan: SyncPlanItem[],
  configManager: ConfigManager,
  dryRun: boolean = false,
): Promise<number> => {
  const metadata = configManager.getProjectMetadata()
  const globalConfig = configManager.getGlobalConfig()
  const initialAccumulator: SyncAccumulator = {
    count: 0,
    syncedFiles: { ...metadata.syncedFiles },
    fileHashes: { ...metadata.fileHashes },
  }
  const result = await plan.reduce<Promise<SyncAccumulator>>(
    async (accumulatorPromise, item) =>
      applySyncPlanItem(
        await accumulatorPromise,
        item,
        dryRun,
        globalConfig.backupEnabled,
        globalConfig.backupPath,
      ),
    Promise.resolve(initialAccumulator),
  )

  if (!dryRun) {
    configManager.setProjectMetadata({
      syncedFiles: result.syncedFiles,
      fileHashes: result.fileHashes,
    })
  }

  return result.count
}

export const addFile = async (
  path: string,
  projectRoot: string,
  configManager: ConfigManager,
  options: AddFileOptions = {},
): Promise<number | undefined> => {
  const metadata = configManager.getProjectMetadata()
  const sourceRoot = await ensureSourceDir(configManager)
  const fileBasePath = options.fileBasePath ?? projectRoot

  try {
    const resolvedInputPath = isAbsolute(path)
      ? path
      : resolve(fileBasePath, path)

    if (!isSubPath(projectRoot, resolvedInputPath)) {
      throw new Error(`File is outside the project root: ${path}`)
    }

    if (!(await pathExists(resolvedInputPath))) {
      return undefined
    }

    const inputStats = await stat(resolvedInputPath)
    const targetFiles = inputStats.isDirectory()
      ? await listDirectoryFiles(resolvedInputPath, projectRoot, configManager)
      : inputStats.isFile()
        ? [resolvedInputPath]
        : []

    const addTargets: AddTarget[] = targetFiles.map((projectFilePath) => {
      const relativeFilePath = toProjectRelativePath(
        projectRoot,
        projectFilePath,
      )

      return {
        relativeFilePath,
        projectFilePath: ensureProjectOwnsPath(projectRoot, relativeFilePath),
        destPath: resolveTargetSourcePath(
          sourceRoot,
          relativeFilePath,
          options.targetScope,
        ),
      }
    })

    if (addTargets.length === 0) {
      return undefined
    }

    const copiedTargets = await Promise.all(
      addTargets.map(
        async ({ relativeFilePath, projectFilePath, destPath }) => {
          await copyFileAtomic(projectFilePath, destPath)
          const [hash, projectStats] = await Promise.all([
            getFileHash(destPath),
            stat(projectFilePath),
          ])

          return {
            relativeFilePath,
            hash,
            lastSync: projectStats.mtime.toISOString(),
          }
        },
      ),
    )

    configManager.setProjectMetadata({
      syncedFiles: copiedTargets.reduce<Record<string, string>>(
        (syncedFiles, { relativeFilePath, lastSync }) => ({
          ...syncedFiles,
          [relativeFilePath]: lastSync,
        }),
        { ...metadata.syncedFiles },
      ),
      fileHashes: copiedTargets.reduce<Record<string, string>>(
        (fileHashes, { relativeFilePath, hash }) => ({
          ...fileHashes,
          [relativeFilePath]: hash,
        }),
        { ...metadata.fileHashes },
      ),
    })

    return copiedTargets.length
  } catch (error) {
    if (error instanceof NestedProjectOwnershipError) {
      throw error
    }

    return undefined
  }
}

export const detectConflicts = async (
  projectRoot: string,
  configManager: ConfigManager,
): Promise<FileStatusInfo[]> => {
  const sourceRoot = await ensureSourceDir(configManager)
  const metadata = configManager.getProjectMetadata()
  const sourceFiles = await listEffectiveSourceFiles(sourceRoot, metadata.scope)
  const sourceFileMap = new Map(
    sourceFiles.map((entry) => [entry.file, entry.path]),
  )
  const allFiles = collectTargetFiles(sourceFiles, metadata)

  const statuses = await Promise.all(
    allFiles.map(async (file): Promise<FileStatusInfo | undefined> => {
      const { projectFilePath } = resolveProjectFilePath(projectRoot, file)

      if (await isIgnored(projectFilePath, projectRoot, configManager)) {
        return undefined
      }

      const lastSync = metadata.syncedFiles[file]
      const sourceFilePath = sourceFileMap.get(file)

      if (sourceFilePath === undefined) {
        return {
          file,
          status: 'removed-in-source',
          lastSync,
        }
      }

      const link = await isLink(sourceFilePath)
      const hashOf = link ? getEntryHash : getFileHash
      const projectExists = await (link ? entryExists : pathExists)(
        projectFilePath,
      )

      if (!projectExists) {
        return {
          file,
          status: 'missing',
          lastSync,
        }
      }

      const [projectHash, sourceHash] = await Promise.all([
        hashOf(projectFilePath),
        hashOf(sourceFilePath),
      ])
      const storedHash = metadata.fileHashes[file]

      return {
        file,
        status: getDetectedStatus(storedHash, projectHash, sourceHash),
        lastSync,
      }
    }),
  )

  return statuses
    .filter((status): status is FileStatusInfo => status !== undefined)
    .sort((left, right) => left.file.localeCompare(right.file))
}
