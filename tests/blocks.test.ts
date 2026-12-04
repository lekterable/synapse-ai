import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  blockSources,
  findBlocks,
  replaceBlocks,
  scopedBlockSources,
} from '../src/blocks'

const cliPath = join(process.cwd(), 'dist', 'cli.js')

const doc = (body: string): string =>
  `# Agent guide\n\nRepo notes.\n\n<!-- synapse:conventions -->\n${body}\n<!-- /synapse:conventions -->\n\n## Repo only\n`

describe('blocks', () => {
  it('should replace only blocks that have a source and keep the rest of the file', () => {
    const text = `${doc('old rules')}<!-- synapse:other -->\nmine\n<!-- /synapse:other -->\n`
    const next = replaceBlocks(text, { conventions: 'new rules\n' })
    expect(findBlocks(next)).toEqual([
      { name: 'conventions', content: 'new rules' },
      { name: 'other', content: 'mine' },
    ])
    expect(next.startsWith('# Agent guide\n\nRepo notes.\n\n')).toBe(true)
    expect(next).toContain('\n\n## Repo only\n')
  })

  it('should report drift from a projects.yaml list, sync it, and exit 0 once in sync', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synapse-blocks-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    await mkdir(join(home, '.synapse', 'source', 'blocks'), { recursive: true })
    await writeFile(
      join(home, '.synapse', 'source', 'blocks', 'conventions.md'),
      'new rules\n',
    )
    await mkdir(join(root, 'projects', 'me', 'app'), { recursive: true })
    await mkdir(join(root, 'projects', 'me', 'lib'), { recursive: true })
    await writeFile(
      join(root, 'projects', 'me', 'app', 'CLAUDE.md'),
      doc('old rules'),
    )
    await writeFile(
      join(root, 'projects', 'me', 'lib', 'AGENTS.md'),
      doc('new rules'),
    )
    const repos = join(root, 'projects.yaml')
    await writeFile(
      repos,
      `root: ${join(root, 'projects')}\nrepos:\n  me/app: null\n  me/lib: null\n  me/missing: null\n`,
    )
    const run = (...args: string[]) =>
      spawnSync('node', [cliPath, 'blocks', ...args, '--repos', repos], {
        cwd: root,
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, NO_COLOR: '1' },
      })

    const before = run('check')
    expect(before.status).toBe(1)
    expect(before.stdout).toContain('1 in sync, 1 drifted, 0 without a source')

    expect(run('sync').status).toBe(0)
    expect(
      await readFile(join(root, 'projects', 'me', 'app', 'CLAUDE.md'), 'utf8'),
    ).toBe(doc('new rules'))
    expect(run('check').status).toBe(0)
  })
  it('should stack shared and matching scoped parts, broadest scope first, skipping empty ones', async () => {
    const source = await mkdtemp(join(tmpdir(), 'synapse-block-source-'))
    onTestFinished(() => rm(source, { recursive: true, force: true }))
    const part = async (path: string, text: string) => {
      await mkdir(join(source, path, '..'), { recursive: true })
      await writeFile(join(source, path), text)
    }
    await part('blocks/guides.md', 'shared\n')
    await part('scopes/react+web/blocks/guides.md', 'react web\n')
    await part('scopes/react/blocks/guides.md', 'react\n')
    await part('scopes/web/blocks/guides.md', '\n')
    await part('scopes/mobile/blocks/guides.md', 'mobile\n')
    await part('scopes/react/blocks/only-react.md', 'only react\n')

    expect(blockSources(source, 'web,react')).toEqual({
      guides: 'shared\n\nreact\n\nreact web',
      'only-react': 'only react',
    })
    expect(blockSources(source, undefined)).toEqual({ guides: 'shared' })
  })

  it('should leave out a block whose scoped parts are all empty from the scoped parts', async () => {
    const source = await mkdtemp(join(tmpdir(), 'synapse-block-source-'))
    onTestFinished(() => rm(source, { recursive: true, force: true }))
    await mkdir(join(source, 'scopes', 'react', 'blocks'), { recursive: true })
    await writeFile(join(source, 'scopes', 'react', 'blocks', 'empty.md'), '\n')
    await writeFile(
      join(source, 'scopes', 'react', 'blocks', 'rules.md'),
      'x\n',
    )

    expect(scopedBlockSources(source, 'react')).toEqual({ rules: 'x' })
  })

  it('should sync each repo with its own scope and treat an unreadable scope as none', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synapse-blocks-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const source = join(home, '.synapse', 'source')
    await mkdir(join(source, 'blocks'), { recursive: true })
    await mkdir(join(source, 'scopes', 'react', 'blocks'), { recursive: true })
    await writeFile(join(source, 'blocks', 'conventions.md'), 'shared\n')
    await writeFile(
      join(source, 'scopes', 'react', 'blocks', 'conventions.md'),
      'react rules\n',
    )
    const app = join(root, 'projects', 'app')
    const lib = join(root, 'projects', 'lib')
    await mkdir(app, { recursive: true })
    await mkdir(lib, { recursive: true })
    await writeFile(join(app, 'AGENTS.md'), doc('old'))
    await writeFile(
      join(app, '.synapse.json'),
      JSON.stringify({
        version: 1,
        scope: 'react',
        syncedFiles: {},
        fileHashes: {},
      }),
    )
    await writeFile(join(lib, 'AGENTS.md'), doc('old'))
    const broken = join(root, 'projects', 'broken')
    await mkdir(broken, { recursive: true })
    await writeFile(join(broken, 'AGENTS.md'), doc('old'))
    await writeFile(
      join(broken, '.synapse.json'),
      JSON.stringify({
        version: 1,
        scope: 'bad scope!',
        syncedFiles: {},
        fileHashes: {},
      }),
    )
    const repos = join(root, 'projects.yaml')
    await writeFile(
      repos,
      `root: ${join(root, 'projects')}\nrepos:\n  app: null\n  lib: null\n  broken: null\n`,
    )
    const run = (...args: string[]) =>
      spawnSync('node', [cliPath, 'blocks', ...args], {
        cwd: root,
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, NO_COLOR: '1' },
      })

    expect(run('sync', '--repos', repos).status).toBe(0)
    expect(await readFile(join(app, 'AGENTS.md'), 'utf8')).toBe(
      doc('shared\n\nreact rules'),
    )
    expect(await readFile(join(lib, 'AGENTS.md'), 'utf8')).toBe(doc('shared'))
    expect(await readFile(join(broken, 'AGENTS.md'), 'utf8')).toBe(
      doc('shared'),
    )
    expect(run('check', '--repos', repos).status).toBe(0)
  })

  it('should pull the shared part of a block with scoped parts and refuse an edited scoped part', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synapse-blocks-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const source = join(home, '.synapse', 'source')
    await mkdir(join(source, 'blocks'), { recursive: true })
    await mkdir(join(source, 'scopes', 'react', 'blocks'), { recursive: true })
    await writeFile(join(source, 'blocks', 'conventions.md'), 'shared\n')
    await writeFile(
      join(source, 'scopes', 'react', 'blocks', 'conventions.md'),
      'react rules\n',
    )
    const app = join(root, 'app')
    await mkdir(app, { recursive: true })
    await writeFile(
      join(app, '.synapse.json'),
      JSON.stringify({
        version: 1,
        scope: 'react',
        syncedFiles: {},
        fileHashes: {},
      }),
    )
    const file = join(app, 'AGENTS.md')
    const pull = () =>
      spawnSync('node', [cliPath, 'blocks', 'pull', file], {
        cwd: root,
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, NO_COLOR: '1' },
      })
    const shared = () =>
      readFile(join(source, 'blocks', 'conventions.md'), 'utf8')

    await writeFile(file, doc('shared v2\n\nreact rules'))
    expect(pull().status).toBe(0)
    expect(await shared()).toBe('shared v2\n')

    await writeFile(file, doc('shared v3\n\nreact rules, edited'))
    const refused = pull()
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain(
      'conventions does not end with the scoped parts',
    )
    expect(await shared()).toBe('shared v2\n')
  })

  it.each([
    ['no shared part yet', undefined],
    ['a shared part', 'shared\n'],
  ])(
    'should skip a block of only scoped parts on pull, with %s',
    async (_, existing) => {
      const root = await mkdtemp(join(tmpdir(), 'synapse-blocks-'))
      onTestFinished(() => rm(root, { recursive: true, force: true }))
      const home = join(root, 'home')
      const source = join(home, '.synapse', 'source')
      await mkdir(join(source, 'scopes', 'react', 'blocks'), {
        recursive: true,
      })
      await writeFile(
        join(source, 'scopes', 'react', 'blocks', 'conventions.md'),
        'react rules\n',
      )
      const sharedFile = join(source, 'blocks', 'conventions.md')
      if (existing !== undefined) {
        await mkdir(join(source, 'blocks'), { recursive: true })
        await writeFile(sharedFile, existing)
      }
      const app = join(root, 'app')
      await mkdir(app, { recursive: true })
      await writeFile(
        join(app, '.synapse.json'),
        JSON.stringify({
          version: 1,
          scope: 'react',
          syncedFiles: {},
          fileHashes: {},
        }),
      )
      await writeFile(join(app, 'AGENTS.md'), doc('react rules'))

      const pull = spawnSync(
        'node',
        [cliPath, 'blocks', 'pull', join(app, 'AGENTS.md')],
        {
          cwd: root,
          encoding: 'utf-8',
          env: { ...process.env, HOME: home, NO_COLOR: '1' },
        },
      )

      expect(pull.status).toBe(0)
      expect(pull.stdout).toContain('skipped  conventions')
      await (existing === undefined
        ? expect(readFile(sharedFile, 'utf8')).rejects.toThrow()
        : expect(readFile(sharedFile, 'utf8')).resolves.toBe(existing))
    },
  )

  it('should report which repo carries each block, as a table or JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synapse-blocks-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    const source = join(home, '.synapse', 'source')
    await mkdir(join(source, 'blocks'), { recursive: true })
    await mkdir(join(source, 'scopes', 'effect', 'blocks'), { recursive: true })
    await writeFile(join(source, 'blocks', 'conventions.md'), 'shared\n')
    await writeFile(
      join(source, 'scopes', 'effect', 'blocks', 'effect.md'),
      'fx\n',
    )
    const repo = (name: string) => join(root, 'projects', name)
    await Promise.all(
      ['app', 'lib', 'bare'].map((name) =>
        mkdir(repo(name), { recursive: true }),
      ),
    )
    await writeFile(join(repo('app'), 'AGENTS.md'), doc('shared'))
    await writeFile(join(repo('lib'), 'CLAUDE.md'), doc('old'))
    await writeFile(
      join(repo('bare'), 'AGENTS.md'),
      '<!-- synapse:effect -->\nmine\n<!-- /synapse:effect -->\n',
    )
    const repos = join(root, 'projects.yaml')
    await writeFile(
      repos,
      `root: ${join(root, 'projects')}\nrepos:\n  app: null\n  lib: null\n  bare: null\n  gone: null\n`,
    )
    const run = (...args: string[]) =>
      spawnSync(
        'node',
        [cliPath, 'blocks', 'report', '--repos', repos, ...args],
        {
          cwd: root,
          encoding: 'utf-8',
          env: { ...process.env, HOME: home, NO_COLOR: '1' },
        },
      )

    const json = run('--json')
    expect(json.status).toBe(0)
    expect(JSON.parse(json.stdout)).toEqual({
      blocks: ['conventions', 'effect'],
      repos: [
        {
          repo: repo('app'),
          missing: false,
          blocks: { conventions: 'yes', effect: 'no' },
        },
        {
          repo: repo('lib'),
          missing: false,
          blocks: { conventions: 'drifted', effect: 'no' },
        },
        {
          repo: repo('bare'),
          missing: false,
          blocks: { conventions: 'no', effect: 'no-source' },
        },
        {
          repo: repo('gone'),
          missing: true,
          blocks: {},
        },
      ],
    })
    const table = run()
    expect(table.status).toBe(0)
    expect(table.stdout).toMatch(/projects\/lib +drifted +no/)
    expect(table.stdout).toContain('projects/gone (missing)')
  })

  it('should output JSON without ANSI and preserve exit code 1 on drift for blocks check --json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'synapse-blocks-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    await mkdir(join(home, '.synapse', 'source', 'blocks'), { recursive: true })
    await writeFile(
      join(home, '.synapse', 'source', 'blocks', 'conventions.md'),
      'new rules\n',
    )
    const app = join(root, 'projects', 'app')
    const lib = join(root, 'projects', 'lib')
    await Promise.all([
      mkdir(app, { recursive: true }),
      mkdir(lib, { recursive: true }),
    ])
    await writeFile(join(app, 'CLAUDE.md'), doc('old rules'))
    await writeFile(
      join(lib, 'AGENTS.md'),
      `${doc('new rules')}<!-- synapse:extra -->\nlocal\n<!-- /synapse:extra -->\n`,
    )
    const repos = join(root, 'projects.yaml')
    await writeFile(
      repos,
      `root: ${join(root, 'projects')}\nrepos:\n  app: null\n  lib: null\n  missing: null\n`,
    )
    const run = (...args: string[]) =>
      spawnSync('node', [cliPath, 'blocks', ...args, '--repos', repos], {
        cwd: root,
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, FORCE_COLOR: '1' },
      })

    const before = run('check', '--json')
    expect(before.status).toBe(1)
    expect(before.stdout).toBe(stripVTControlCharacters(before.stdout))
    expect(JSON.parse(before.stdout)).toEqual({
      ok: false,
      summary: { inSync: 1, drifted: 1, noSource: 1 },
      states: [
        {
          repo: app,
          file: join(app, 'CLAUDE.md'),
          name: 'conventions',
          state: 'drifted',
        },
        {
          repo: lib,
          file: join(lib, 'AGENTS.md'),
          name: 'conventions',
          state: 'in-sync',
        },
        {
          repo: lib,
          file: join(lib, 'AGENTS.md'),
          name: 'extra',
          state: 'no-source',
        },
      ],
    })

    expect(run('sync').status).toBe(0)
    const after = run('check', '--json')
    expect(after.status).toBe(0)
    expect(JSON.parse(after.stdout)).toEqual({
      ok: true,
      summary: { inSync: 2, drifted: 0, noSource: 1 },
      states: [
        {
          repo: app,
          file: join(app, 'CLAUDE.md'),
          name: 'conventions',
          state: 'in-sync',
        },
        {
          repo: lib,
          file: join(lib, 'AGENTS.md'),
          name: 'conventions',
          state: 'in-sync',
        },
        {
          repo: lib,
          file: join(lib, 'AGENTS.md'),
          name: 'extra',
          state: 'no-source',
        },
      ],
    })
  })
})
