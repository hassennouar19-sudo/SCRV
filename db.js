'use strict';
/* PostgreSQL connection pool + helpers shared by server.js and scripts/import-json.js */
const fs = require('fs'), path = require('path');
const { Pool } = require('pg');

// DATABASE_URL=postgres://user:pass@host:5432/scrv   (or the standard PGHOST / PGUSER / PGPASSWORD / PGDATABASE vars)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || undefined,
  max: +process.env.PG_POOL_MAX || 10,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: process.env.PGSSL_NO_VERIFY !== 'true' } : undefined
});
pool.on('error', e => console.error('[scrv] idle database client error:', e.message));

/* Run fn(client) inside BEGIN/COMMIT; any throw rolls everything back. */
async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch (_) { /* connection already broken */ }
    throw e;
  } finally {
    c.release();
  }
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'db', 'schema.sql'), 'utf8');
  // Advisory lock so two processes starting at once don't race on CREATE ... IF NOT EXISTS
  await tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(461830291)');
    await c.query(sql);
  });
}

module.exports = { pool, tx, migrate };
