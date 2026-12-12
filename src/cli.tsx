#!/usr/bin/env node

import meow from 'meow'
import { getCommandHandler, registerCommand } from './commands'
import { registerBlocksCommands } from './commands/blocks'
import { registerProjectCommands } from './commands/project'
import { registerSyncCommands } from './commands/sync'
import type { CliFlags } from './commands/types'
import { showError, showVersion } from './utils/output'

registerProjectCommands(registerCommand)
registerSyncCommands(registerCommand)
registerBlocksCommands(registerCommand)

const cli = meow(
  `
	Usage
	  $ synapse <command> [options]

	Commands
	  init             Initialize synapse in the current directory or root
	  link <path>      Link an existing synapse project in global config
	  unlink           Remove current synapse project
	  list             List registered synapse projects
	  prune            Remove stale registered projects
	  doctor           Run AI instruction checks for the current project; exits 1
	                   on any error finding
	  add <path>       Add a project file or directory to source storage
	  remove <path>    Remove a file or directory from source storage
	  sync [file]      Sync tracked files or prune unmodified files removed from
	                   source; exits 1 on unresolved non-interactive conflicts
	  status           Show sync status of tracked files; exits 0 unless --check
	                   finds non-in-sync files or an error occurs
	  diff <file>      Show diff between source and project version
	  blocks [action]  Shared blocks inside files:
	                     check (default)  compare with the source; exits 1 on drift
	                     sync             rewrite drifted blocks from the source
	                     pull <file>      make a file's blocks the new source
	                     report           read only: per repo, yes, no, drifted or
	                                      no-source for each block; always exits 0

	Options
	  --help, -h              Show help
	  --version, -v           Show version
	  --dry-run, -d           Preview changes without applying them
	  --yes, -y               Skip confirmation prompt in sync
	  --strategy, -s <mode>   Conflict strategy: ask | theirs | ours | skip
	  --root, -r <path>       Operate on a specific synapse project root
	  --scope <name[,name]>   init: set the project scope; add, remove: target a scope
	  --shared                add, remove: target the shared source root
	  --repos <file>          blocks: repos from a projects.yaml-style list
	  --check                 status: exit 1 if any active file is not in-sync or errors
	  --all                   status: show all registered projects (cannot combine with --root)
	  --json                  status, doctor, blocks check, blocks report: print JSON for scripts
	  --repo                  doctor: also check repo conventions (pnpm, one lockfile,
	                          master, JSON over YAML, $schema, unchanged migrations)

	Examples
	  $ synapse init
	  $ synapse init --root apps/web --scope web,react
	  $ synapse add .cursor
	  $ synapse add AGENTS.md --shared
	  $ synapse remove .cursor --root apps/web
	  $ synapse doctor --yes
	  $ synapse doctor --repo --json
	  $ synapse sync
	  $ synapse sync --root apps/web --strategy theirs --yes
	  $ synapse status --check --all
	  $ synapse status --json
	  $ synapse blocks check --repos ~/.config/projects.yaml
	  $ synapse blocks check --json
	  $ synapse blocks report --json
`,
  {
    importMeta: import.meta,
    flags: {
      help: {
        type: 'boolean',
        shortFlag: 'h',
      },
      version: {
        type: 'boolean',
        shortFlag: 'v',
      },
      dryRun: {
        type: 'boolean',
        shortFlag: 'd',
      },
      yes: {
        type: 'boolean',
        shortFlag: 'y',
      },
      strategy: {
        type: 'string',
        shortFlag: 's',
        default: 'ask',
      },
      root: {
        type: 'string',
        shortFlag: 'r',
      },
      scope: {
        type: 'string',
      },
      shared: {
        type: 'boolean',
      },
      repos: {
        type: 'string',
      },
      check: {
        type: 'boolean',
      },
      all: {
        type: 'boolean',
      },
      json: {
        type: 'boolean',
      },
      repo: {
        type: 'boolean',
      },
    },
  },
)

const parseCliFlags = (flags: Record<string, unknown>): CliFlags => {
  return {
    help: flags.help === true,
    version: flags.version === true,
    dryRun: flags.dryRun === true,
    yes: flags.yes === true,
    strategy: typeof flags.strategy === 'string' ? flags.strategy : 'ask',
    root: typeof flags.root === 'string' ? flags.root : undefined,
    scope: typeof flags.scope === 'string' ? flags.scope : undefined,
    shared: flags.shared === true,
    repos: typeof flags.repos === 'string' ? flags.repos : undefined,
    check: flags.check === true,
    all: flags.all === true,
    json: flags.json === true,
    repo: flags.repo === true,
  }
}

type ScopeFlag = 'scope' | 'shared'

// Commands that read --scope or --shared; the rest take the scope from .synapse.json.
const flagCommands: Record<ScopeFlag, string[]> = {
  scope: ['init', 'add', 'remove'],
  shared: ['add', 'remove'],
}

const unusedScopeFlag = (
  command: string,
  flags: CliFlags,
): ScopeFlag | undefined =>
  (['scope', 'shared'] as const).find(
    (flag) =>
      (flag === 'scope' ? flags.scope !== undefined : flags.shared) &&
      !flagCommands[flag].includes(command),
  )

const handleCommand = async (): Promise<void> => {
  const parsedFlags = parseCliFlags(cli.flags)

  if (parsedFlags.help) {
    cli.showHelp()
    return
  }

  if (parsedFlags.version) {
    showVersion(cli.pkg.version || '0.0.1')
    return
  }

  const [command, ...input] = cli.input

  if (!command) {
    cli.showHelp()
    return
  }

  const handler = getCommandHandler(command)

  if (!handler) {
    showError({
      problem: `Unknown command: ${command}`,
      reason: 'The command is not recognized by synapse',
      solution: 'Run "synapse --help" to see available commands',
    })
    return
  }

  const unusedFlag = unusedScopeFlag(command, parsedFlags)
  if (unusedFlag) {
    showError({
      problem: `${command} does not take --${unusedFlag}`,
      reason: `--${unusedFlag} only applies to: ${flagCommands[unusedFlag].join(', ')}. Other commands use the scope saved in .synapse.json`,
      solution:
        unusedFlag === 'scope'
          ? 'Change the project scope with "synapse init --scope <name[,name]>", then run the command again'
          : 'Run the command again without --shared',
    })
    return
  }

  try {
    await handler(input, parsedFlags)
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    showError({
      problem: 'Command execution failed',
      reason: errorMessage,
      solution: 'Check the command arguments and try again, or run with --help',
    })
  }
}

handleCommand().catch((error) => {
  const errorMessage = error instanceof Error ? error.message : String(error)
  showError({
    problem: 'Fatal error occurred',
    reason: errorMessage,
    solution: 'This may be a bug. Please report with the error message above.',
  })
})
