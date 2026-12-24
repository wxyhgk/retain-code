// @ts-check
// Upstream's features import each other's files; here a feature uses another only through its
// index. This takes the breaks `tools/lint/boundaries.mjs` finds, exports what they use from the
// feature's index, and imports it from there.
//
//   node tools/upstream/features.mjs
//
// Its output needs Prettier. An index brings everything it exports with it, so list in
// boundaries.json instead what a light page (tray, screen) uses and what the main window has no
// need of as it starts, then check with `node tools/build/startup-size.mjs`.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const FEATURES = 'src/frontend/renderer/src/features'
const found = spawnSync(process.execPath, ['tools/lint/boundaries.mjs'], { encoding: 'utf8' })
const line = /- (\S+?):\d+ imports (\S+): a feature uses another only through its index/g

for (const [, file = '', target = ''] of `${found.stdout}${found.stderr}`.matchAll(line)) {
  const [feature = '', ...rest] = path.posix.relative(FEATURES, target).split('/')
  const inside = rest.join('/').replace(/\.tsx?$/, '')
  const text = readFileSync(file, 'utf8')
  const statement = [
    ...text.matchAll(/^import (type )?(?:(\w+)(?:, )?)?(?:\{([^}]*)\} )?from '([^']+)'\n/gm),
  ].find(
    ([, , , , from = '']) =>
      from === `@renderer/features/${feature}/${inside}` ||
      (from.startsWith('.') &&
        path.posix.join(path.posix.dirname(file), from) === `${FEATURES}/${feature}/${inside}`),
  )
  if (!statement || (statement[2] && statement[2] !== 'type') || !statement[3]) {
    console.log(`${file}: settle its import of ${target} by hand`)
    continue
  }
  const names = statement[3]
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => (statement[1] && !name.startsWith('type ') ? `type ${name}` : name))
  const index = `${FEATURES}/${feature}/index.ts`
  let exported = existsSync(index)
    ? readFileSync(index, 'utf8')
    : `// What other features use of ${feature}.\n\n`
  for (const name of names) {
    const own = name.replace(/ as \w+$/, '')
    if (new RegExp(`\\b${own.replace(/^type /, '')}\\b`).test(exported)) continue
    const group = new RegExp(`export \\{([^}]*)\\} from './${inside}'\\n`)
    exported = group.test(exported)
      ? exported.replace(
          group,
          (_, had) => `export { ${had.trim().replace(/,$/, '')}, ${own} } from './${inside}'\n`,
        )
      : `${exported}export { ${own} } from './${inside}'\n`
  }
  writeFileSync(index, exported)
  writeFileSync(
    file,
    text.replace(
      statement[0],
      `import { ${names.join(', ')} } from '@renderer/features/${feature}'\n`,
    ),
  )
}
