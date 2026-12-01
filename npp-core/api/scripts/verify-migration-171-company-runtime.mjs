import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { buildSslConfig } from '../src/db/pool.js';

// Accept the NUL-delimited environment of the running Company Node process,
// not a substring match in a file, nor a URL supplied on the command line.
export function parseRuntimeEnvironment(raw) {
  const env = Object.create(null);
  for (const entry of String(raw).split('\0')) {
    if (!entry) continue;
    const separator = entry.indexOf('=');
    if (separator < 1) throw new Error('invalid_runtime_environment');
    const name = entry.slice(0, separator);
    if (Object.hasOwn(env, name)) throw new Error('ambiguous_runtime_environment');
    env[name] = entry.slice(separator + 1);
  }
  return env;
}

export function validateRuntimeDatabaseUrl(value) {
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
      || decodeURIComponent(url.username) !== 'npp_company_runtime'
      || decodeURIComponent(url.pathname) !== '/npp_production'
      || !url.hostname) throw new Error('unexpected_runtime_database_target');
  return url;
}

export function assertRuntimeDatabaseIdentity(row, dbAddresses) {
  if (!row || row.current_role !== 'npp_company_runtime'
      || row.login_role !== 'npp_company_runtime'
      || row.database_name !== 'npp_production'
      || !dbAddresses.includes(row.server_address)) {
    throw new Error('unexpected_connected_database_identity');
  }
}

async function main() {
  const dbAddresses = process.argv.slice(2);
  if (dbAddresses.length < 1) throw new Error('missing_db_vps_addresses');
  const env = parseRuntimeEnvironment(readFileSync(0, 'utf8'));
  if (env.NODE_ENV !== 'production') throw new Error('unexpected_node_environment');
  validateRuntimeDatabaseUrl(env.DATABASE_URL);
  const config = loadConfig(env);
  const client = new pg.Client({
    connectionString: config.databaseUrl,
    ssl: buildSslConfig(config.databaseSslMode),
    connectionTimeoutMillis: 10000,
    query_timeout: 10000,
  });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    const result = await client.query(
      'SELECT current_user AS current_role, session_user AS login_role, current_database() AS database_name, host(inet_server_addr()) AS server_address'
    );
    assertRuntimeDatabaseIdentity(result.rows[0], dbAddresses);
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }
  // Output only a validated non-secret port; never log URL, user env or errors.
  process.stdout.write(String(config.port));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {
    console.error('COMPANY_RUNTIME_DATABASE_IDENTITY=FAILED');
    process.exitCode = 1;
  });
}
