// One-off: copy client data out of the shared database into its own.
//   DATABASE_URL=<current> CLIENT_DATABASE_URL=<new, empty> node scripts/copy-client-data.js
// Run it with the server stopped. It reads the old database only, and writes all or nothing.
import pg from 'pg';
import { pathToFileURL } from 'url';

const TABLES = ['users', 'assessment_results', 'orders', 'consents', 'settings', 'bookings'];

export async function copyClientData(fromUrl, toUrl) {
  if (!fromUrl || !toUrl || fromUrl === toUrl) throw new Error('Set DATABASE_URL and a different CLIENT_DATABASE_URL.');
  process.env.CLIENT_DATABASE_URL = toUrl;
  const db = await import('../src/db.js');
  await db.countUsers(); // creates the tables in the new database

  const from = new pg.Client(db.pgOptions(fromUrl));
  const to = new pg.Client(db.pgOptions(toUrl));
  await from.connect();
  await to.connect();
  try {
    await from.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await to.query('BEGIN');
    await to.query("SET LOCAL timezone = 'UTC'"); // times without a zone are UTC
    const counts = {};
    for (const table of TABLES) {
      if ((await to.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount) {
        throw new Error(`The new database already has data in "${table}". Nothing was copied.`);
      }
      const columns = async (c) => (await c.query(`SELECT * FROM ${table} LIMIT 0`)).fields.map((f) => f.name);
      const target = new Set(await columns(to));
      const missing = (await columns(from)).filter((name) => !target.has(name));
      if (missing.length) throw new Error(`"${table}" has columns the new database lacks: ${missing.join(', ')}`);

      const { rows } = await from.query(`SELECT row_to_json(t)::text AS r FROM ${table} t`);
      for (const { r } of rows) {
        await to.query(`INSERT INTO ${table} SELECT * FROM json_populate_record(NULL::${table}, $1)`, [r]);
      }
      counts[table] = rows.length;
    }
    await to.query('COMMIT');
    return counts;
  } finally {
    await from.end();
    await to.end(); // an uncommitted copy is rolled back here
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  copyClientData(process.env.DATABASE_URL, process.env.CLIENT_DATABASE_URL)
    .then((counts) => { console.table(counts); process.exit(0); })
    .catch((err) => { console.error(err.message); process.exit(1); });
}
