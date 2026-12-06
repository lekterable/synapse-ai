import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onTestFinished } from 'vitest'

export type CliResult = {
  status?: number
  stdout: string
  stderr: string
}

export const cliPath = join(process.cwd(), 'dist', 'cli.js')

export const runCli = (
  cwd: string,
  home: string,
  args: string[],
  options: { input?: string; env?: Record<string, string> } = {},
): CliResult => {
  const result = spawnSync('node', [cliPath, ...args], {
    cwd,
    encoding: 'utf-8',
    input: options.input,
    env: {
      ...process.env,
      HOME: home,
      COLUMNS: '200',
      LINES: '40',
      ...options.env,
    },
  })

  return {
    status: result.status ?? undefined,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

export const tempDir = async (prefix: string): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

export const sha256 = (value: string): string =>
  createHash('sha256').update(value).digest('hex')

export const getSourceRoot = (home: string): string =>
  join(home, '.synapse', 'source')

export const getProjectMetadataPath = (projectRoot: string): string =>
  join(projectRoot, '.synapse.json')

export const writeText = async (
  filePath: string,
  content: string,
): Promise<void> => {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf-8')
}

export const writeSourceFile = (
  home: string,
  relativeFilePath: string,
  content: string,
): Promise<void> =>
  writeText(join(getSourceRoot(home), relativeFilePath), content)
