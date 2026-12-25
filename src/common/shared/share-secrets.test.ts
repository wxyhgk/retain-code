import { expect, it } from 'vitest'
import { hideSecrets, HIDDEN_SECRET, isSecretFile } from './share-secrets'

const key = `sk-${'a1B2'.repeat(8)}`

it.each([
  [`use ${key} here`, `use ${HIDDEN_SECRET} here`],
  [`OPENAI_API_KEY=${key}`, `OPENAI_API_KEY=${HIDDEN_SECRET}`],
  ['DB_PASSWORD="correct-horse"', `DB_PASSWORD="${HIDDEN_SECRET}"`],
  ['{"access_token": "abcdef123456"}', `{"access_token": "${HIDDEN_SECRET}"}`],
  ['Authorization: Bearer abcdef123456', `Authorization: Bearer ${HIDDEN_SECRET}`],
  ['postgres://me:hunter2@db/app', `postgres://me:${HIDDEN_SECRET}@db/app`],
  [
    'a\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\nb',
    `a\n${HIDDEN_SECRET}\nb`,
  ],
])('hides the value in %j', (text, shown) => {
  expect(hideSecrets(text)).toEqual({ text: shown, hidden: 1 })
})

it.each([
  'const token = process.env.API_TOKEN',
  'password: string',
  'The token count is 1200.',
  'https://example.com/a:b',
  'InChIKey=RYYVLZVUVIJVGH-UHFFFAOYSA-N',
])('leaves %j as it is', (text) => {
  expect(hideSecrets(text)).toEqual({ text, hidden: 0 })
})

it('hides what the host knows wherever it is, the longer one whole', () => {
  const known = ['plainword', 'plainword-longer']
  expect(hideSecrets('a plainword-longer b plainword', known)).toEqual({
    text: `a ${HIDDEN_SECRET} b ${HIDDEN_SECRET}`,
    hidden: 2,
  })
})

it('knows the files that hold secrets, and the examples that hold none', () => {
  for (const file of ['.env', 'a/.env.local', 'key.pem', 'C:\\x\\id_ed25519', '.npmrc']) {
    expect(isSecretFile(file), file).toBe(true)
  }
  for (const file of ['.env.example', 'src/key.ts', 'environment.ts', 'tokens.css']) {
    expect(isSecretFile(file), file).toBe(false)
  }
})
