// Local PostgreSQL + pgvector without Docker or a system install: PGlite (Postgres compiled to
// WebAssembly) behind a Postgres wire-protocol socket on 127.0.0.1:55439. Works on Windows, macOS and Linux.
// Data lives in .local/db (PGLITE_DIR overrides it). Started by `npm run dev` and the installer.
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { mkdirSync } from 'node:fs'

const dir = process.env.PGLITE_DIR || '.local/db'
const port = Number(process.env.PGLITE_PORT || 55439)
mkdirSync(dir, { recursive: true })
const db = await PGlite.create({ extensions: { vector }, dataDir: dir })
const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port, maxConnections: 12 })
await server.start()
console.log(`pgvector database on 127.0.0.1:${port} (${dir})`)

// Close the database cleanly so its files are flushed: on Ctrl+C, on a stop message from
// the parent (scripts/dev.js, the installer), or when the parent process goes away.
let closing = false
async function stop() {
  if (closing) return
  closing = true
  try { await server.stop() } catch {}
  try { await db.close() } catch {}
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.on('message', m => { if (m === 'stop') stop() })
process.on('disconnect', stop)
