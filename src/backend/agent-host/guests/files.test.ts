import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { tempFolder } from '../testing/temp'
import { guestFile, guestFiles } from './files'

const platform = process.platform as Platform

it('shows a guest the files of the project alone, and none that hold secrets', async () => {
  const outside = await tempFolder('kettu-guest-outside-')
  await writeFile(path.join(outside, 'private.txt'), 'private')
  const project = await tempFolder('kettu-guest-project-')
  await mkdir(path.join(project, 'src'))
  await mkdir(path.join(project, '.git'))
  await writeFile(path.join(project, '.git', 'config'), 'remote')
  await writeFile(path.join(project, 'src', 'main.ts'), 'export {}')
  await writeFile(path.join(project, 'readme.md'), 'Hello')
  await writeFile(path.join(project, 'picture.bin'), Buffer.from([0, 1, 2, 0, 255]))
  for (const name of ['.env', '.env.local', 'server.pem', 'id_rsa']) {
    await writeFile(path.join(project, name), 'secret')
  }
  if (platform !== 'win32') {
    await symlink(outside, path.join(project, 'out'))
    await symlink(path.join(outside, 'private.txt'), path.join(project, 'link.txt'))
    await symlink(path.join(project, '.env'), path.join(project, 'plain.txt'))
  }

  expect(await guestFiles(project, '', platform)).toEqual([
    { name: 'src', folder: true },
    { name: 'picture.bin', folder: false },
    { name: 'readme.md', folder: false },
  ])
  expect(await guestFiles(project, 'src', platform)).toEqual([{ name: 'main.ts', folder: false }])
  expect(await guestFile(project, 'src/main.ts', platform)).toEqual({ text: 'export {}' })
  expect(await guestFile(project, 'picture.bin', platform)).toEqual({ text: null })

  const refused = [
    '..',
    '../',
    `../${path.basename(outside)}/private.txt`,
    'src/../../x',
    path.join(outside, 'private.txt'),
    '~/.ssh/id_rsa',
    '.git/config',
    '.env',
    '.env.local',
    'server.pem',
    'id_rsa',
    'out/private.txt',
    'link.txt',
    'plain.txt',
    'nothing.txt',
    '',
  ]
  for (const name of refused) {
    await expect(guestFile(project, name, platform), name).rejects.toMatchObject({
      code: 'not_found',
    })
  }
  for (const name of ['..', '.git', 'out', outside]) {
    await expect(guestFiles(project, name, platform), name).rejects.toMatchObject({
      code: 'not_found',
    })
  }
})
