export type CliFlags = {
  help: boolean
  version: boolean
  dryRun: boolean
  yes: boolean
  strategy: string
  root?: string
  scope?: string
  shared: boolean
  repos?: string
  check: boolean
  all: boolean
  json: boolean
  repo: boolean
}

export type CommandHandler = (
  input: string[],
  flags: CliFlags,
) => Promise<void> | void
