// @ts-check
// Turns a profile with a few saved sessions into one with many, by copying them under new ids.
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** @param {string} data the data folder of an app that is not running @param {number} count sessions to end up with */
export async function multiplyHistory(data, count) {
  const file = join(data, 'state', 'sessions.json')
  const stored = JSON.parse(await readFile(file, 'utf8'))
  const db = new DatabaseSync(join(data, 'state', 'threads.db'))
  const originals = [...stored.sessions]
  db.exec('BEGIN')
  for (let index = originals.length; index < count; index += 1) {
    const from = originals[index % originals.length]
    const id = randomUUID()
    stored.sessions.push({ ...from, id, title: `${from.title ?? 'Session'} ${index}` })
    db.prepare(
      `INSERT INTO threads SELECT ?, agent_id, acp_session_id, json_set(session_json, '$.id', ?), next_pos, updated_at
         FROM threads WHERE session_id = ?`,
    ).run(id, id, from.id)
    for (const [table, columns] of Object.entries({
      entries: 'pos, turn, entry_id, kind, json',
      blobs: 'hash, mime, data',
      origins: 'seq, text, json',
    })) {
      db.prepare(
        `INSERT INTO ${table} (session_id, ${columns}) SELECT ?, ${columns} FROM ${table} WHERE session_id = ?`,
      ).run(id, from.id)
    }
  }
  db.exec('COMMIT')
  db.close()
  await writeFile(file, JSON.stringify(stored))
}
