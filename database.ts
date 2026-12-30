import { SQL } from "bun";

/**
 * A PostgreSQL pool that lends each connection to one caller at a time: a whole `begin()`, or a single query. Callers
 * beyond `max` wait here, first come first served. Use it for everything that serves requests.
 *
 * Every connection is its own `SQL` with `max: 1`. One that closes is replaced. The caller then gets an error, which
 * does not tell whether a COMMIT went through, so whatever is retried has to be safe to repeat.
 *
 * Two limits, in ms. PostgreSQL cancels a statement after `statement`, waiting for locks included. `limit` is the
 * longest a caller may hold a connection, and has to be longer than `statement`.
 *
 * Inside `begin()`, use only the transaction it gives you, one query at a time. Not supported here: `reserve()`,
 * `begin(options, work)` and query methods such as `.simple()` outside a transaction.
 */
export function openDatabase(url: string, { max = 30, statement = 60_000, limit = 90_000 } = {}): SQL {
  /** `lose` fails the caller that holds the connection now. */
  type Connection = { sql: SQL; closed: boolean; lose?: (error: Error) => void };
  let closing = false;

  function connect(): Connection {
    const connection: Connection = {
      closed: false,
      sql: new SQL(url, {
        max: 1,
        connectionTimeout: 5,
        // Only time spent idle inside a transaction counts, not a slow statement or waiting for a lock.
        connection: { idle_in_transaction_session_timeout: "60000", statement_timeout: String(statement) },
        onclose(error) {
          if (connection.closed || closing) return;
          connection.closed = true;
          // The query in flight normally fails by itself, with a better error.
          setTimeout(() => connection.lose?.(error ?? new Error("database connection closed")), 1000);
          const at = idle.indexOf(connection);
          if (at >= 0) idle[at] = replace(connection);
        },
      }),
    };
    return connection;
  }
  function replace(old: Connection) {
    // With a timeout, close() does not wait for an open transaction to finish.
    old.sql.close({ timeout: 1 }).catch(() => {});
    return connect();
  }

  const idle: Connection[] = [];
  for (let i = 0; i < max; i++) idle.push(connect());
  const waiting: ((connection: Connection) => void)[] = [];

  async function lease<T>(work: (sql: SQL) => PromiseLike<T>): Promise<T> {
    const connection = idle.pop() ?? (await new Promise<Connection>((resolve) => waiting.push(resolve)));
    // New for every caller.
    const { promise: lost, reject } = Promise.withResolvers<never>();
    connection.lose = reject;
    const overdue = setTimeout(() => {
      connection.closed = true;
      reject(new Error("database connection gave no answer"));
    }, limit);
    try {
      return await Promise.race([work(connection.sql), lost]);
    } catch (e) {
      // The server's own errors and the caller's leave the connection usable. The driver's do not, nor do the ones
      // PostgreSQL sends when it ends the connection (57P01 and the like, 25P03 for one idle in a transaction).
      const { code = "", errno = "" } = (e ?? {}) as { code?: string; errno?: string };
      if (/^ERR_POSTGRES_(?!SERVER_ERROR)/.test(code) || /^(57P|08|25P03)/.test(String(errno)) || e instanceof TypeError)
        connection.closed = true;
      throw e;
    } finally {
      clearTimeout(overdue);
      connection.lose = undefined;
      if (closing) connection.sql.close().catch(() => {});
      const next = connection.closed && !closing ? replace(connection) : connection;
      const first = waiting.shift();
      if (first) first(next);
      else idle.push(next);
    }
  }

  const unsupported = (name: string) => () => {
    throw new Error(`openDatabase does not support ${name}`);
  };

  // Bun's queries are lazy: they run when awaited, and one that never is can be part of another. Keep both, but
  // run the query on a leased connection. `query` itself is never started.
  function leased(query: any, build: (sql: SQL) => PromiseLike<unknown>) {
    let result: Promise<unknown> | undefined;
    const run = () => (result ??= lease(build));
    query.then = (ok: any, failed: any) => run().then(ok, failed);
    query.catch = (failed: any) => run().catch(failed);
    query.finally = (done: any) => run().finally(done);
    for (const name of ["simple", "values", "raw", "execute", "cancel"]) query[name] = unsupported(name);
    return query;
  }

  // Never connects: it only builds queries.
  const builder = new SQL(url, { max: 1 });
  const sql = (first: any, ...values: any[]) => {
    const query = (builder as any)(first, ...values);
    // sql(rows) and sql(names) are helpers for use inside a query, not queries.
    return Array.isArray(first?.raw) ? leased(query, (client) => client(first, ...values)) : query;
  };
  return Object.assign(sql, {
    unsafe: (text: string, values?: any[]) => leased(builder.unsafe(text, values), (client) => client.unsafe(text, values)),
    begin: async (work: (tx: any) => Promise<unknown>) =>
      typeof work === "function" ? await lease((client) => client.begin(work)) : unsupported("begin(options, work)")(),
    reserve: unsupported("reserve"),
    close: async (options?: { timeout?: number }) => {
      closing = true;
      await Promise.all(idle.map((connection) => connection.sql.close(options)));
    },
  }) as unknown as SQL;
}
