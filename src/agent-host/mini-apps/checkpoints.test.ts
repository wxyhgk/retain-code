import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
import { tempFolder } from '../testing/temp'
import { AppCheckpoints, CHECKPOINTS_KEPT } from './checkpoints'

async function setup(): Promise<{ base: string; app: string; store: AppCheckpoints }> {
  const base = await tempFolder('kettu-checkpoints-')
  const app = path.join(base, 'app')
  await mkdir(path.join(app, 'src'), { recursive: true })
  await writeFile(path.join(app, 'app.json'), '{}')
  await writeFile(path.join(app, 'src', 'a.js'), 'one')
  return { base, app, store: new AppCheckpoints(path.join(base, 'kept')) }
}

it('copies the source alone and puts it back, keeping how it was before', async () => {
  const { base, app, store } = await setup()
  for (const name of ['node_modules', '.git', 'dist']) {
    await mkdir(path.join(app, name))
    await writeFile(path.join(app, name, 'x'), 'x')
  }
  await writeFile(path.join(base, 'secret'), 'secret')
  await symlink(path.join(base, 'secret'), path.join(app, 'link'))
  const { id } = await store.save('a', app, 'first')
  expect((await readdir(path.join(base, 'kept', 'a', id, 'files'))).sort()).toEqual([
    'app.json',
    'src',
  ])
  await writeFile(path.join(app, 'src', 'a.js'), 'two')
  await writeFile(path.join(app, 'src', 'new.js'), 'new')
  await store.restore('a', app, id)
  expect(await readFile(path.join(app, 'src', 'a.js'), 'utf8')).toBe('one')
  expect(await readdir(path.join(app, 'src'))).toEqual(['a.js'])
  expect(await readdir(path.join(app, 'node_modules'))).toEqual(['x'])
  const [before] = await store.list('a')
  await store.restore('a', app, before!.id)
  expect(await readFile(path.join(app, 'src', 'a.js'), 'utf8')).toBe('two')
})

it('never writes through a link put where its files were', async () => {
  const { base, app, store } = await setup()
  const { id } = await store.save('a', app, 'first')
  const outside = path.join(base, 'outside')
  await mkdir(outside)
  await writeFile(path.join(outside, 'a.js'), 'theirs')
  await rm(path.join(app, 'src'), { recursive: true })
  await symlink(outside, path.join(app, 'src'))
  await rm(path.join(app, 'app.json'))
  await symlink(path.join(outside, 'a.js'), path.join(app, 'app.json'))
  await store.restore('a', app, id)
  expect(await readFile(path.join(outside, 'a.js'), 'utf8')).toBe('theirs')
  expect((await lstat(path.join(app, 'src'))).isDirectory()).toBe(true)
  expect(await readFile(path.join(app, 'app.json'), 'utf8')).toBe('{}')
})

it('keeps the latest twelve, and the one being restored', async () => {
  const { app, store } = await setup()
  const first = await store.save('a', app, 'first')
  for (let i = 1; i < CHECKPOINTS_KEPT; i++) await store.save('a', app, `${i}`)
  await writeFile(path.join(app, 'src', 'a.js'), 'later')
  await store.restore('a', app, first.id)
  expect(await readFile(path.join(app, 'src', 'a.js'), 'utf8')).toBe('one')
  for (let i = 0; i < 5; i++) await store.save('a', app, `more ${i}`)
  const kept = await store.list('a')
  expect(kept).toHaveLength(CHECKPOINTS_KEPT)
  expect(kept[0]!.label).toBe('more 4')
})

it('refuses a checkpoint that is none', async () => {
  const { app, store } = await setup()
  await expect(store.restore('a', app, '../../app')).rejects.toMatchObject({ code: 'not_found' })
})
