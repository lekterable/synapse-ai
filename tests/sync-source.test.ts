import {
  lstat,
  mkdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  getProjectMetadataPath,
  getSourceRoot,
  runCli,
  tempDir,
  writeSourceFile,
} from './helpers'

type Sandbox = {
  root: string
  home: string
  repo: string
  webConsumer: string
}

let sandbox: Sandbox

const createSandbox = async (): Promise<Sandbox> => {
  const root = await tempDir('synapse-sync-source-')
  const home = join(root, 'home')
  const repo = join(root, 'repo')
  const webConsumer = join(repo, 'apps', 'web-consumer')

  await Promise.all(
    [home, repo, webConsumer].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  )

  return { root, home, repo, webConsumer }
}

const readProjectMetadata = async (
  projectRoot: string,
): Promise<{
  syncedFiles: Record<string, string>
  fileHashes: Record<string, string>
}> =>
  JSON.parse(await readFile(getProjectMetadataPath(projectRoot), 'utf-8')) as {
    syncedFiles: Record<string, string>
    fileHashes: Record<string, string>
  }

describe('synapse sync source contract', () => {
  beforeEach(async () => {
    sandbox = await createSandbox()
  })

  it('should not copy the internal blocks store into a project', async () => {
    await writeSourceFile(sandbox.home, 'AGENTS.md', 'shared-agents\n')
    await writeSourceFile(
      sandbox.home,
      'blocks/code-conventions.md',
      'canonical-conventions\n',
    )
    expect(runCli(sandbox.repo, sandbox.home, ['init']).status).toBe(0)

    const result = runCli(sandbox.repo, sandbox.home, ['sync', '--yes'])
    const metadata = await readProjectMetadata(sandbox.repo)

    expect(result.status).toBe(0)
    expect(await readFile(join(sandbox.repo, 'AGENTS.md'), 'utf-8')).toBe(
      'shared-agents\n',
    )
    await expect(
      readFile(join(sandbox.repo, 'blocks', 'code-conventions.md'), 'utf-8'),
    ).rejects.toThrow()
    expect(metadata.syncedFiles).not.toHaveProperty(
      'blocks/code-conventions.md',
    )
    expect(metadata.fileHashes).not.toHaveProperty('blocks/code-conventions.md')
  })

  it('should record a byte-identical existing file as tracked after sync', async () => {
    const template = '## Summary\n\nidentical-template\n'
    await writeSourceFile(
      sandbox.home,
      '.github/pull_request_template.md',
      template,
    )
    await mkdir(join(sandbox.repo, '.github'), { recursive: true })
    await writeFile(
      join(sandbox.repo, '.github', 'pull_request_template.md'),
      template,
      'utf-8',
    )
    expect(runCli(sandbox.repo, sandbox.home, ['init']).status).toBe(0)

    const first = runCli(sandbox.repo, sandbox.home, ['sync'])
    const firstMetadata = await readProjectMetadata(sandbox.repo)
    const second = runCli(sandbox.repo, sandbox.home, ['sync', '--yes'])
    const secondMetadata = await readProjectMetadata(sandbox.repo)
    const status = runCli(sandbox.repo, sandbox.home, ['status'])

    expect(first.status).toBe(0)
    expect(stripVTControlCharacters(first.stdout)).toContain(
      'Tracked 1 identical file(s).',
    )
    expect(stripVTControlCharacters(first.stdout)).not.toContain(
      'All tracked files are already in sync.',
    )
    expect(firstMetadata.syncedFiles).toHaveProperty(
      '.github/pull_request_template.md',
    )
    expect(firstMetadata.fileHashes).toHaveProperty(
      '.github/pull_request_template.md',
    )
    expect(second.status).toBe(0)
    expect(stripVTControlCharacters(second.stdout)).toContain(
      'All tracked files are already in sync.',
    )
    expect(secondMetadata).toEqual(firstMetadata)
    expect(status.status).toBe(0)
    expect(stripVTControlCharacters(status.stdout)).not.toContain('➕')
  })

  it('should sync a scoped project whose scope has a blocks folder', async () => {
    await writeSourceFile(sandbox.home, 'AGENTS.md', 'shared-agents\n')
    await writeSourceFile(sandbox.home, 'scopes/react/blocks/notes.md', 'x\n')
    expect(
      runCli(sandbox.repo, sandbox.home, ['init', '--scope', 'react']).status,
    ).toBe(0)

    const result = runCli(sandbox.repo, sandbox.home, ['sync', '--yes'])

    expect(result.status).toBe(0)
    expect(await readFile(join(sandbox.repo, 'AGENTS.md'), 'utf-8')).toBe(
      'shared-agents\n',
    )
    await expect(
      readFile(join(sandbox.repo, 'blocks', 'notes.md'), 'utf-8'),
    ).rejects.toThrow()
  })

  it('should sync a relative symlink as a link, skip escaping or dangling ones, and not replace a directory', async () => {
    const skill = '.agents/skills/turborepo/SKILL.md'
    await writeSourceFile(sandbox.home, `scopes/turborepo/${skill}`, 'skill\n')
    const links = join(
      getSourceRoot(sandbox.home),
      'scopes',
      'turborepo',
      '.claude',
      'skills',
    )
    await mkdir(links, { recursive: true })
    await symlink('../../.agents/skills/turborepo', join(links, 'turborepo'))
    await symlink('../../../../outside', join(links, 'escape'))
    await symlink('../../.agents/skills/missing', join(links, 'dangling'))
    await mkdir(join(sandbox.repo, '.claude', 'skills', 'blocked'), {
      recursive: true,
    })
    await symlink('../../.agents/skills/turborepo', join(links, 'blocked'))
    expect(
      runCli(sandbox.repo, sandbox.home, ['init', '--scope', 'turborepo'])
        .status,
    ).toBe(0)

    const first = runCli(sandbox.repo, sandbox.home, ['sync', '--yes'])
    const linkPath = join(sandbox.repo, '.claude', 'skills', 'turborepo')
    const second = runCli(sandbox.repo, sandbox.home, ['sync', '--yes'])

    expect(first.status).toBe(0)
    expect(first.stderr).toContain('Skipping .claude/skills/escape')
    expect(first.stderr).toContain('Skipping .claude/skills/dangling')
    expect(first.stderr).toContain(
      'Failed to sync .claude/skills/blocked: a directory is in the way',
    )
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true)
    expect(await readlink(linkPath)).toBe('../../.agents/skills/turborepo')
    expect(await readFile(join(linkPath, 'SKILL.md'), 'utf-8')).toBe('skill\n')
    await expect(
      lstat(join(sandbox.repo, '.claude', 'skills', 'escape')),
    ).rejects.toThrow()
    expect(stripVTControlCharacters(second.stdout)).toMatch(
      /\.claude\/skills\/turborepo +in sync/,
    )
  })
  it('should skip a link to a link that is itself skipped', async () => {
    await writeSourceFile(sandbox.home, 'scopes/web/rules.md', 'rules\n')
    await writeSourceFile(sandbox.home, 'outside.md', 'shared\n')
    const layer = join(getSourceRoot(sandbox.home), 'scopes', 'web')
    await symlink('../../outside.md', join(layer, 'escape.md'))
    await symlink('escape.md', join(layer, 'chain.md'))
    await symlink('rules.md', join(layer, 'alias.md'))
    await symlink('alias.md', join(layer, 'chained-alias.md'))
    expect(
      runCli(sandbox.repo, sandbox.home, ['init', '--scope', 'web']).status,
    ).toBe(0)

    const result = runCli(sandbox.repo, sandbox.home, ['sync', '--yes'])

    expect(result.status).toBe(0)
    expect(result.stderr).toContain('Skipping chain.md')
    await expect(lstat(join(sandbox.repo, 'chain.md'))).rejects.toThrow()
    expect(
      await readFile(join(sandbox.repo, 'chained-alias.md'), 'utf-8'),
    ).toBe('rules\n')
  })
  it('should keep a project link to a file that matches the source in sync', async () => {
    await writeSourceFile(sandbox.home, 'CLAUDE.md', 'rules\n')
    await writeFile(join(sandbox.repo, 'AGENTS.md'), 'rules\n', 'utf-8')
    await symlink('AGENTS.md', join(sandbox.repo, 'CLAUDE.md'))
    expect(runCli(sandbox.repo, sandbox.home, ['init']).status).toBe(0)

    const result = runCli(sandbox.repo, sandbox.home, ['sync', '--yes'])

    expect(result.status).toBe(0)
    expect(stripVTControlCharacters(result.stdout)).toContain(
      'Tracked 1 identical file(s).',
    )
    expect(
      (await lstat(join(sandbox.repo, 'CLAUDE.md'))).isSymbolicLink(),
    ).toBe(true)
  })
})
