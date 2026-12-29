declare module "sql.js" {
  interface Database {
    exec(sql: string): Array<{ values: unknown[][] }>
    close(): void
  }
  interface SqlJsStatic {
    Database: new (data?: Uint8Array | ArrayBuffer) => Database
  }
  const initSqlJs: (config?: unknown) => Promise<SqlJsStatic>
  export default initSqlJs
  export type { Database }
}

