import type { DatabaseSync, StatementSync } from 'node:sqlite'

/** The statements of one open database, each compiled once. Their text holds no values. */
export class Statements {
  private readonly compiled = new Map<string, StatementSync>()

  constructor(private readonly db: DatabaseSync) {}

  of(sql: string): StatementSync {
    let statement = this.compiled.get(sql)
    if (!statement) this.compiled.set(sql, (statement = this.db.prepare(sql)))
    return statement
  }

  /** Runs `change` so that all it writes is kept, at the cost of one commit, or none of it. */
  together<T>(change: () => T): T {
    this.of('BEGIN IMMEDIATE').run()
    try {
      const result = change()
      this.of('COMMIT').run()
      return result
    } catch (error) {
      if (this.db.isTransaction) this.of('ROLLBACK').run()
      throw error
    }
  }
}
