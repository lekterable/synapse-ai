import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import chalk from 'chalk'
import { createConfigManager } from '../config'
import {
  getCommandFileBasePath,
  getMissingProjectErrorDetails,
  resolveProjectContext,
} from '../project-context'
import {
  ensureSourceDir,
  formatScopeForDisplay,
  removeSourcePath,
  reservedSourceNamespaceHint,
  resolveEffectiveSourceFile,
  validateScopeName,
} from '../source'
import {
  addFile,
  applySyncPlan,
  buildSyncPlan,
  type ConflictStrategy,
  detectConflicts,
  type FileStatus,
  type FileStatusInfo,
  getStatusSymbol,
  type SyncPlanItem,
  type SyncPlanReason,
} from '../sync-engine'
import { diffFiles } from '../utils/diff'
import { print, showError, showSuccess, showWarning } from '../utils/output'
import { toProjectRelativePath } from '../utils/paths'
import {
  ensureProjectOwnsPath,
  NestedProjectOwnershipError,
} from '../utils/project-root'
import { confirm, renderLines } from '../utils/ui'
import type { CommandHandler } from './types'

const CONFLICT_STRATEGIES: ConflictStrategy[] = [
  'ask',
  'theirs',
  'ours',
  'skip',
]

type ConflictResolution = {
  selected: SyncPlanItem[]
  skipped: SyncPlanItem[]
}

const REASON_LABELS: Record<SyncPlanReason, string> = {
  'in-sync': chalk.green('in sync'),
  'missing-in-project': chalk.blue('missing in project'),
  changed: chalk.yellow('changed'),
  conflict: chalk.red('conflict'),
  ignored: chalk.dim('ignored'),
  'missing-in-source': chalk.red('missing in source'),
  'removed-in-source': chalk.magenta('removed in source'),
}

const getReasonLabel = (reason: SyncPlanReason): string => REASON_LABELS[reason]

const showSkippedConflictWarning = (count: number): void => {
  if (count > 0) {
    showWarning(`Skipped ${count} conflict file(s).`)
  }
}

const renderPlan = (plan: SyncPlanItem[]): void => {
  if (plan.length === 0) {
    return
  }

  const maxFileLength = Math.max(...plan.map((item) => item.file.length), 20)
  const padding = maxFileLength + 2

  print(
    [
      chalk.bold('Sync Plan'),
      `${chalk.bold('File'.padEnd(padding))}State`,
      '-'.repeat(padding + 20),
      ...plan.map(
        (item) => `${item.file.padEnd(padding)}${getReasonLabel(item.reason)}`,
      ),
    ].join('\n'),
  )
}

const parseStrategy = (value: unknown): ConflictStrategy => {
  if (typeof value !== 'string') {
    return 'ask'
  }

  if (CONFLICT_STRATEGIES.includes(value as ConflictStrategy)) {
    return value as ConflictStrategy
  }

  throw new Error(`Invalid --strategy value: ${value}`)
}

const resolveConflictSelection = async (
  conflicts: SyncPlanItem[],
  strategy: ConflictStrategy,
  dryRun: boolean,
): Promise<ConflictResolution> => {
  if (strategy === 'theirs') {
    return { selected: conflicts, skipped: [] }
  }

  if (strategy === 'ours' || strategy === 'skip') {
    return { selected: [], skipped: conflicts }
  }

  if (dryRun || conflicts.length === 0) {
    return { selected: conflicts, skipped: [] }
  }

  if (!process.stdin.isTTY) {
    showError({
      problem: 'Interactive conflict resolution is unavailable',
      reason: 'Conflict strategy "ask" requires a TTY prompt for each conflict',
      solution:
        'Use --yes with --strategy theirs, or choose --strategy ours/skip',
    })
  }

  return conflicts.reduce<Promise<ConflictResolution>>(
    async (resolutionPromise, conflictItem) => {
      const resolution = await resolutionPromise
      const overwrite = await confirm(
        conflictItem.removedInSource
          ? `Conflict in ${conflictItem.file}. File was modified locally and removed in source. Delete local file?`
          : `Conflict in ${conflictItem.file}. Overwrite local changes with source version?`,
        false,
      )

      return overwrite
        ? {
            selected: [...resolution.selected, conflictItem],
            skipped: resolution.skipped,
          }
        : {
            selected: resolution.selected,
            skipped: [...resolution.skipped, conflictItem],
          }
    },
    Promise.resolve({ selected: [], skipped: [] }),
  )
}

const resolveRequiredProjectContext = (
  rootFlag: string | undefined,
): NonNullable<ReturnType<typeof resolveProjectContext>> => {
  const context = resolveProjectContext(rootFlag)

  if (!context) {
    return showError(getMissingProjectErrorDetails(rootFlag))
  }

  return context
}

const parseSourceTargetScope = (
  metadataScope: string | undefined,
  flags: { scope?: string; shared: boolean },
): string | undefined => {
  if (flags.shared && flags.scope) {
    throw new Error('Use either --shared or --scope, but not both')
  }

  if (flags.shared) {
    return undefined
  }

  return flags.scope
    ? validateScopeName(flags.scope)
    : metadataScope
      ? validateScopeName(metadataScope)
      : undefined
}

const formatStatus = (status: FileStatus): string => {
  const symbol = getStatusSymbol(status)
  const colors: Record<FileStatus, (text: string) => string> = {
    'in-sync': chalk.green,
    'out-of-sync': chalk.yellow,
    missing: chalk.red,
    new: chalk.blue,
    'removed-in-source': chalk.magenta,
  }
  return status === 'removed-in-source'
    ? colors[status](`${symbol} removed in source`)
    : colors[status](symbol)
}

const formatStatusLine = (status: FileStatusInfo, padding: number): string =>
  `${status.file.padEnd(padding)}${formatStatus(status.status)}${
    status.lastSync
      ? `  ${new Date(status.lastSync).toLocaleDateString()}`
      : '  Never'
  }`

const formatDisplayPath = (filePath: string): string => {
  const userHome = process.env.HOME || homedir()
  const normalizeComparable = (pathValue: string): string =>
    pathValue.replace(/^\/private(?=\/var\/)/, '')
  const comparablePath = normalizeComparable(filePath)
  const comparableHome = normalizeComparable(userHome)

  if (!comparableHome || comparableHome === '/') {
    return filePath
  }

  if (comparablePath === comparableHome) {
    return '~'
  }

  const slashPrefix = comparableHome.endsWith('/')
    ? comparableHome
    : `${comparableHome}/`
  const backslashPrefix = comparableHome.endsWith('\\')
    ? comparableHome
    : `${comparableHome}\\`

  if (comparablePath.startsWith(slashPrefix)) {
    return `~/${comparablePath.slice(slashPrefix.length)}`
  }

  if (comparablePath.startsWith(backslashPrefix)) {
    return `~\\${comparablePath.slice(backslashPrefix.length)}`
  }

  return filePath
}

const showNestedProjectOwnershipError = (
  problem: string,
  error: NestedProjectOwnershipError,
): never => {
  return showError({
    problem,
    reason: error.message,
    solution:
      'Run the command from the nested project root, or use --root <nested-project> instead',
  })
}

const syncHandler: CommandHandler = async (input, flags) => {
  if (input.length > 1) {
    showError({
      problem: 'Too many arguments for sync command',
      reason: 'Sync accepts either no file argument or exactly one file path',
      solution: 'Usage: synapse sync [file-path]',
    })
    return
  }

  const dryRun = flags.dryRun === true
  const yes = flags.yes === true

  let strategy: ConflictStrategy
  try {
    strategy = parseStrategy(flags.strategy)
  } catch (error) {
    showError({
      problem: 'Invalid conflict strategy',
      reason: error instanceof Error ? error.message : String(error),
      solution: 'Use one of: ask, theirs, ours, skip',
    })
    return
  }

  const effectiveStrategy: ConflictStrategy =
    strategy === 'ask' && yes ? 'theirs' : strategy
  const targetFile = input[0]
  const context = resolveRequiredProjectContext(flags.root)
  const { projectRoot, configManager } = context

  let plan: SyncPlanItem[]
  try {
    plan = await buildSyncPlan(
      projectRoot,
      configManager,
      targetFile,
      getCommandFileBasePath(projectRoot, flags.root),
    )
  } catch (error) {
    if (error instanceof NestedProjectOwnershipError) {
      showNestedProjectOwnershipError(
        'Cannot sync across nested synapse project boundary',
        error,
      )
    }

    showError({
      problem: 'Cannot build sync plan',
      reason: error instanceof Error ? error.message : String(error),
      solution: `Use a file path inside the selected project root and avoid the reserved ${reservedSourceNamespaceHint} namespace`,
    })
    return
  }

  const missingInSource = plan.find(
    (item) => item.reason === 'missing-in-source',
  )
  if (missingInSource) {
    showError({
      problem: `Cannot sync file: ${missingInSource.file}`,
      reason: 'The file does not exist in source directory',
      solution: `Run "synapse add ${missingInSource.file}" to add it to source first`,
    })
    return
  }

  if (plan.length === 0) {
    showWarning('No source files found for this project.')
    return
  }

  renderPlan(plan)

  // Identical files with no stored hash only need their hash recorded: no file changes, so no prompt.
  const untracked = plan.filter(
    (item) => item.needsSync && item.reason === 'in-sync',
  )
  if (untracked.length > 0) {
    if (dryRun) {
      showWarning(`Would track ${untracked.length} identical file(s).`)
    } else {
      const tracked = await applySyncPlan(untracked, configManager, false)
      if (tracked > 0) {
        showSuccess(`Tracked ${tracked} identical file(s).`)
      }
      if (tracked < untracked.length) {
        showWarning(`Failed to track ${untracked.length - tracked} file(s).`)
      }
    }
  }

  const actionable = plan.filter(
    (item) => item.needsSync && item.reason !== 'in-sync',
  )
  if (actionable.length === 0) {
    if (untracked.length === 0) {
      showWarning('All tracked files are already in sync.')
    }
    return
  }

  const conflicts = actionable.filter((item) => item.reason === 'conflict')
  const nonConflicts = actionable.filter((item) => item.reason !== 'conflict')
  const conflictResolution = await resolveConflictSelection(
    conflicts,
    effectiveStrategy,
    dryRun,
  )
  const selected = [...nonConflicts, ...conflictResolution.selected]
  const skippedConflicts = conflictResolution.skipped

  if (selected.length === 0) {
    showWarning('No files selected for sync.')
    showSkippedConflictWarning(skippedConflicts.length)
    return
  }

  if (dryRun) {
    showWarning(`Would sync ${selected.length} file(s).`)
    if (skippedConflicts.length > 0) {
      showWarning(`Would skip ${skippedConflicts.length} conflict file(s).`)
    }
    return
  }

  if (!yes) {
    if (!process.stdin.isTTY) {
      showError({
        problem: 'Confirmation requires interactive terminal',
        reason: 'Sync now prompts for confirmation before applying changes',
        solution:
          'Re-run with --yes to apply without prompt, or use --dry-run to preview',
      })
      return
    }

    const proceed = await confirm(
      `Apply sync for ${selected.length} file(s)?`,
      false,
    )
    if (!proceed) {
      showWarning('Sync cancelled.')
      return
    }
  }

  const count = await applySyncPlan(selected, configManager, false)

  if (count > 0) {
    showSuccess(`Synced ${count} file(s).`)
  } else {
    showWarning('No files were synced due to errors.')
  }

  if (count < selected.length) {
    showWarning(`Failed to sync ${selected.length - count} file(s).`)
  }

  showSkippedConflictWarning(skippedConflicts.length)
}

const addHandler: CommandHandler = async (input, flags) => {
  const [file] = input

  if (file === undefined) {
    showError({
      problem: 'No path specified for add command',
      reason: 'The add command requires a file or directory path argument',
      solution: 'Usage: synapse add <path>',
    })
    return
  }

  if (input.length > 1) {
    showError({
      problem: 'Too many arguments for add command',
      reason: 'The add command accepts exactly one file or directory path',
      solution: 'Usage: synapse add <path>',
    })
    return
  }

  const context = resolveRequiredProjectContext(flags.root)
  const { projectRoot, configManager, metadata } = context

  let targetScope: string | undefined
  try {
    targetScope = parseSourceTargetScope(metadata.scope, flags)
  } catch (error) {
    showError({
      problem: 'Invalid add target',
      reason: error instanceof Error ? error.message : String(error),
      solution:
        'Use --shared for shared files, or --scope <name> for one scope',
    })
    return
  }

  let addedCount: number | undefined
  try {
    addedCount = await addFile(file, projectRoot, configManager, {
      fileBasePath: getCommandFileBasePath(projectRoot, flags.root),
      targetScope,
    })
  } catch (error) {
    if (error instanceof NestedProjectOwnershipError) {
      showNestedProjectOwnershipError(
        'Cannot add path from nested synapse project boundary',
        error,
      )
    }

    throw error
  }

  if (addedCount) {
    const targetLabel = targetScope
      ? `scope: ${formatScopeForDisplay(targetScope)}`
      : 'shared'
    showSuccess(
      `Added ${addedCount} file(s) to source (${targetLabel}): ${file}`,
    )
  } else {
    showError({
      problem: `Cannot add path: ${file}`,
      reason: `Path may not exist, may be outside the selected project root, may be fully ignored, or may use the reserved ${reservedSourceNamespaceHint} namespace`,
      solution:
        'Ensure the path exists inside the selected project, contains addable files, and use --shared or --scope appropriately',
    })
  }
}

const removeHandler: CommandHandler = async (input, flags) => {
  const [file] = input

  if (file === undefined) {
    showError({
      problem: 'No path specified for remove command',
      reason: 'The remove command requires a file or directory path argument',
      solution: 'Usage: synapse remove <path>',
    })
    return
  }

  if (input.length > 1) {
    showError({
      problem: 'Too many arguments for remove command',
      reason: 'The remove command accepts exactly one file or directory path',
      solution: 'Usage: synapse remove <path>',
    })
    return
  }

  const context = resolveRequiredProjectContext(flags.root)
  const { projectRoot, configManager, metadata } = context

  let targetScope: string | undefined
  try {
    targetScope = parseSourceTargetScope(metadata.scope, flags)
  } catch (error) {
    showError({
      problem: 'Invalid remove target',
      reason: error instanceof Error ? error.message : String(error),
      solution:
        'Use --shared for shared files, or --scope <name> for one scope',
    })
    return
  }

  let relativePath: string
  try {
    relativePath = toProjectRelativePath(
      projectRoot,
      file,
      getCommandFileBasePath(projectRoot, flags.root),
    )
  } catch (error) {
    showError({
      problem: `Cannot remove path: ${file}`,
      reason: error instanceof Error ? error.message : String(error),
      solution: `Use a path inside the selected project root and avoid the reserved ${reservedSourceNamespaceHint} namespace`,
    })
    return
  }

  try {
    ensureProjectOwnsPath(projectRoot, relativePath)
  } catch (error) {
    if (error instanceof NestedProjectOwnershipError) {
      showNestedProjectOwnershipError(
        'Cannot remove path from nested synapse project boundary',
        error,
      )
    }

    throw error
  }

  const sourceRoot = await ensureSourceDir(configManager)
  const removedCount = await removeSourcePath(
    sourceRoot,
    relativePath,
    targetScope,
  )

  if (removedCount) {
    const targetLabel = targetScope
      ? `scope: ${formatScopeForDisplay(targetScope)}`
      : 'shared'
    showSuccess(
      `Removed ${removedCount} file(s) from source (${targetLabel}): ${relativePath}`,
    )
    return
  }

  showError({
    problem: `Cannot remove path: ${relativePath}`,
    reason: 'The file or directory does not exist in the selected source layer',
    solution:
      'Check the selected path and use --shared or --scope to target the correct source layer',
  })
}

type ProjectStatusReport = {
  project: string
  scope?: string
  missing: boolean
  ok: boolean
  error?: string
  files: FileStatusInfo[]
}

const detectProjectStatuses = async (
  projectRoot: string,
  configManager: ReturnType<typeof createConfigManager>,
): Promise<FileStatusInfo[]> => {
  try {
    return await detectConflicts(projectRoot, configManager)
  } catch (error) {
    if (error instanceof NestedProjectOwnershipError) {
      showNestedProjectOwnershipError(
        'Cannot read status across nested synapse project boundary',
        error,
      )
    }

    throw error
  }
}

const collectAllProjectStatuses = async (
  projects: string[],
): Promise<ProjectStatusReport[]> =>
  Promise.all(
    projects.map(async (projectRoot) => {
      const configManager = createConfigManager(projectRoot)
      if (!existsSync(projectRoot) || !configManager.hasProjectMetadata()) {
        return {
          project: projectRoot,
          missing: true,
          ok: true,
          files: [],
        }
      }

      try {
        const metadata = configManager.getProjectMetadata()
        const scope = metadata.scope
          ? validateScopeName(metadata.scope)
          : undefined
        const files = await detectConflicts(projectRoot, configManager)
        return {
          project: projectRoot,
          scope,
          missing: false,
          ok: files.every((file) => file.status === 'in-sync'),
          files,
        }
      } catch (error) {
        return {
          project: projectRoot,
          missing: false,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          files: [],
        }
      }
    }),
  )

const statusHandler: CommandHandler = async (input, flags) => {
  if (input.length > 0) {
    showError({
      problem: 'Too many arguments for status command',
      reason: 'The status command does not accept positional arguments',
      solution:
        'Usage: synapse status [--root <path> | --all] [--check] [--json]',
    })
    return
  }

  if (flags.all && flags.root) {
    showError({
      problem: 'Cannot combine --all and --root',
      reason: '--all checks every registered project, while --root targets one',
      solution: 'Run with either --all or --root <path>, not both',
    })
    return
  }

  if (flags.all) {
    const projects = createConfigManager().getGlobalConfig().projects
    const reports = await collectAllProjectStatuses(projects)
    const hasIssues = reports.some((report) => !report.ok)

    if (flags.check && hasIssues) {
      process.exitCode = 1
    }

    if (flags.json) {
      print(
        JSON.stringify(
          {
            ok: !hasIssues,
            projects: reports,
          },
          undefined,
          2,
        ),
      )
      return
    }

    if (reports.length === 0) {
      showWarning('No registered projects.')
      return
    }

    const maxFileLength = Math.max(
      ...reports.flatMap((report) =>
        report.files.map((file) => file.file.length),
      ),
      20,
    )
    const padding = maxFileLength + 2

    reports.forEach((report) => {
      const label = formatDisplayPath(report.project)
      if (report.missing) {
        print(`${chalk.bold(label)}  ${chalk.red('(missing)')}`)
        return
      }

      if (report.error) {
        print(`${chalk.bold(label)}  ${chalk.red(`(error: ${report.error})`)}`)
        return
      }

      if (report.files.length === 0) {
        print(`${chalk.bold(label)}  ${chalk.dim('(no tracked files)')}`)
        return
      }

      const scopeSuffix = report.scope
        ? chalk.dim(` (${formatScopeForDisplay(report.scope)})`)
        : ''
      print(`${chalk.bold(label)}${scopeSuffix}`)
      report.files.forEach((file) => {
        print(`  ${formatStatusLine(file, padding)}`)
      })
    })

    const allFiles = reports.flatMap((report) => report.files)
    const inSyncCount = allFiles.filter(
      (file) => file.status === 'in-sync',
    ).length
    const notInSyncCount = allFiles.length - inSyncCount
    const errorCount = reports.filter(
      (report) => report.error !== undefined,
    ).length
    const errorSuffix = errorCount > 0 ? `, ${errorCount} error(s)` : ''
    print(
      `${inSyncCount} in sync, ${notInSyncCount} not in sync${errorSuffix} across ${reports.length} project(s)`,
    )
    return
  }

  const context = resolveRequiredProjectContext(flags.root)
  const statuses = await detectProjectStatuses(
    context.projectRoot,
    context.configManager,
  )
  const hasIssues = statuses.some((status) => status.status !== 'in-sync')

  if (flags.check && hasIssues) {
    process.exitCode = 1
  }

  if (flags.json) {
    print(
      JSON.stringify(
        {
          project: context.projectRoot,
          scope: context.metadata.scope,
          ok: !hasIssues,
          files: statuses,
        },
        undefined,
        2,
      ),
    )
    return
  }

  if (statuses.length === 0) {
    showWarning('No source files found for this project.')
    return
  }

  const maxFileLength = Math.max(
    ...statuses.map((status) => status.file.length),
    20,
  )
  const padding = maxFileLength + 2
  const separatorLength = padding + 20

  await renderLines([
    `${chalk.bold('File'.padEnd(padding))}Status${chalk.bold('  Last Sync')}`,
    '-'.repeat(separatorLength),
    ...statuses.map((status) => formatStatusLine(status, padding)),
  ])
}

const diffHandler: CommandHandler = async (input, flags) => {
  const [file] = input

  if (file === undefined) {
    showError({
      problem: 'No file specified for diff command',
      reason: 'The diff command requires a file path argument',
      solution: 'Usage: synapse diff <file-path>',
    })
    return
  }

  if (input.length > 1) {
    showError({
      problem: 'Too many arguments for diff command',
      reason: 'The diff command accepts exactly one file path',
      solution: 'Usage: synapse diff <file-path>',
    })
    return
  }

  const context = resolveRequiredProjectContext(flags.root)
  const { projectRoot, configManager, metadata } = context
  const sourceRoot = await ensureSourceDir(configManager)

  let relativePath: string
  try {
    relativePath = toProjectRelativePath(
      projectRoot,
      file,
      getCommandFileBasePath(projectRoot, flags.root),
    )
  } catch (error) {
    showError({
      problem: `Cannot diff file: ${file}`,
      reason: error instanceof Error ? error.message : String(error),
      solution: `Use a file path inside the selected project root and avoid the reserved ${reservedSourceNamespaceHint} namespace`,
    })
    return
  }

  const sourceFile = await resolveEffectiveSourceFile(
    sourceRoot,
    relativePath,
    metadata.scope,
  )

  if (!sourceFile) {
    showError({
      problem: `Cannot diff file: ${relativePath}`,
      reason: 'The file does not exist in source directory',
      solution: `Run "synapse add ${relativePath}" to add it to source first`,
    })
    return
  }

  let projectFilePath: string
  try {
    projectFilePath = ensureProjectOwnsPath(projectRoot, relativePath)
  } catch (error) {
    if (error instanceof NestedProjectOwnershipError) {
      showNestedProjectOwnershipError(
        'Cannot diff across nested synapse project boundary',
        error,
      )
    }

    throw error
  }
  const diff = await diffFiles(sourceFile.path, projectFilePath)

  if (diff === undefined) {
    showSuccess('Files are identical')
  } else if (
    diff === 'Source file does not exist' ||
    diff === 'Project file does not exist' ||
    diff === 'Binary files differ'
  ) {
    showWarning(diff)
  } else {
    await renderLines([
      chalk.bold(`Diff: ${relativePath}`),
      chalk.dim(`--- Source: ${formatDisplayPath(sourceFile.path)}`),
      chalk.dim(`+++ Project: ${formatDisplayPath(projectFilePath)}`),
      '',
      diff,
    ])
  }
}

export const registerSyncCommands = (
  register: (name: string, handler: CommandHandler) => void,
): void => {
  register('sync', syncHandler)
  register('add', addHandler)
  register('remove', removeHandler)
  register('status', statusHandler)
  register('diff', diffHandler)
}
