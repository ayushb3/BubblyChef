/**
 * A user-scoped Supabase client over tables that keep state (issue #966): a primary
 * key that refuses or ignores a second insert, row-level security to one user, and a
 * hook around every write so a test can fail or stop at any point.
 */
export type Row = Record<string, unknown> & { id: string }

export class StatefulSupabase {
  tables: Record<string, Row[]> = { pantry_items: [], ingestion_logs: [], pantry_events: [] }
  /** Runs before and after each write. Throwing "before" stops it; "after" loses its reply. */
  onWrite: ((table: string, when: 'before' | 'after') => void) | null = null
  /** What answers with an error: `ingestion_logs read`, `ingestion_logs write`. */
  broken = new Set<string>()
  private nextId = 0

  as(userId: string) {
    return { from: (table: string) => new Query(this, table, userId) }
  }

  newId(): string {
    return `random-${++this.nextId}`
  }
}

type Result = { data: Row[] | null; error: { message: string } | null }

class Query implements PromiseLike<Result> {
  private tests: Array<(row: Row) => boolean> = []
  private write: (() => Row[]) | null = null

  constructor(
    private readonly db: StatefulSupabase,
    private readonly table: string,
    private readonly userId: string,
  ) {}

  private get rows(): Row[] {
    return this.db.tables[this.table]
  }

  select() {
    return this
  }

  eq(column: string, value: unknown) {
    this.tests.push((row) => row[column] === value)
    return this
  }

  in(column: string, values: unknown[]) {
    this.tests.push((row) => values.includes(row[column]))
    return this
  }

  insert(payload: Array<Record<string, unknown>>) {
    return this.put(payload, false)
  }

  upsert(payload: Array<Record<string, unknown>>, options: { onConflict: string; ignoreDuplicates: boolean }) {
    if (options.onConflict !== 'id' || !options.ignoreDuplicates) throw new Error('not modelled')
    return this.put(payload, true)
  }

  private put(payload: Array<Record<string, unknown>>, ignoreDuplicates: boolean) {
    this.write = () => {
      if (payload.some((row) => row.user_id !== this.userId)) {
        throw new Error('new row violates row-level security policy')
      }
      const taken = new Set(this.rows.map((row) => row.id))
      const fresh = payload.filter((row) => !taken.has(row.id as string))
      if (fresh.length < payload.length && !ignoreDuplicates) throw new Error('duplicate key value')
      const added = fresh.map((row) => ({ ...row, id: (row.id as string) ?? this.db.newId() }))
      this.rows.push(...added)
      return added
    }
    return this
  }

  private run(): Result {
    if (this.db.broken.has(`${this.table} ${this.write ? 'write' : 'read'}`)) return { data: null, error: { message: 'connection reset' } }
    if (!this.write) {
      const visible = this.rows.filter((row) => row.user_id === this.userId)
      return { data: visible.filter((row) => this.tests.every((test) => test(row))), error: null }
    }
    this.db.onWrite?.(this.table, 'before')
    let data: Row[]
    try {
      data = this.write()
    } catch (err) {
      return { data: null, error: { message: (err as Error).message } }
    }
    this.db.onWrite?.(this.table, 'after')
    return { data, error: null }
  }

  then<A = Result, B = never>(
    resolve?: ((value: Result) => A | PromiseLike<A>) | null,
    reject?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return new Promise<Result>((done) => done(this.run())).then(resolve, reject)
  }
}
