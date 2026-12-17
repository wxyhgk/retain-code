import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withoutPush } from './no-push'

const run = promisify(execFile)

describe('withoutPush', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-no-push-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('stops pushes and leaves commits, fetches and the configuration already there', async () => {
    const own: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(dir, 'none'),
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'Test',
      GIT_CONFIG_KEY_1: 'user.email',
      GIT_CONFIG_VALUE_1: 'test@example.com',
    }
    const agent = withoutPush(own)
    const work = path.join(dir, 'work')
    const git = (env: NodeJS.ProcessEnv, ...args: string[]) => run('git', args, { cwd: work, env })
    await run('git', ['init', '-q', '--bare', 'remote.git'], { cwd: dir, env: own })
    await run('git', ['init', '-q', 'work'], { cwd: dir, env: own })
    await git(own, 'remote', 'add', 'origin', path.join(dir, 'remote.git'))

    await git(agent, 'commit', '-q', '--allow-empty', '-m', 'By the agent')
    for (const to of ['origin', path.join(dir, 'remote.git'), 'me@example.invalid:a/b.git']) {
      await expect(git(agent, 'push', to, 'HEAD:refs/heads/main')).rejects.toThrow(
        'kettu-agents-may-not-push',
      )
    }
    // Kettu's own push, in the environment without it, goes out, and the agent sees it.
    await git(own, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    await git(agent, 'fetch', '-q', 'origin')
    const { stdout } = await git(agent, 'log', '-1', '--format=%an %s', 'origin/main')
    expect(stdout.trim()).toBe('Test By the agent')
  })
})
