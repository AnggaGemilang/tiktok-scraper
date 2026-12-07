import * as fs from 'fs';
import * as path from 'path';
import { getPool, closePool } from './pool';
import { env } from '../config/env';

async function main() {
  const schemaPath = path.resolve(process.cwd(), 'sql', 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf-8');
  const pool = getPool();

  console.log(`[db:init] ${env.databaseUrl.replace(/:[^:@/]+@/, ':***@')}`);
  await pool.query(sql);
  console.log('[db:init] Schema applied.');

  const { rows } = await pool.query(`SELECT COUNT(*)::int AS c FROM worker_accounts`);
  if (rows[0].c === 0) {
    const sessionPath = path.resolve(env.defaultSessionRoot, env.workerId);
    await pool.query(
      `INSERT INTO worker_accounts (worker_key, tiktok_account, proxy_url, session_path, status, session_ready)
       VALUES ($1, $2, NULL, $3, 'active', FALSE)
       ON CONFLICT (worker_key) DO NOTHING`,
      [env.workerId, 'default', sessionPath]
    );
    console.log(`[db:init] Seeded worker=${env.workerId} session=${sessionPath}`);
    console.log(`[db:init] Jalankan: npm run session -- ${env.workerId}`);
  }

  await closePool();
  console.log('[db:init] Done.');
}

main().catch((err) => {
  console.error('[db:init] Failed:', err);
  process.exit(1);
});
