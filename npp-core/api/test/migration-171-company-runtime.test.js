import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRuntimeEnvironment, validateRuntimeDatabaseUrl, assertRuntimeDatabaseIdentity } from '../scripts/verify-migration-171-company-runtime.mjs';

test('migration 171 uses exact effective DATABASE_URL, not unrelated environment values', () => {
  const expected = 'postgresql://npp_company_runtime:fake@192.0.2.1:5432/npp_production';
  const env = parseRuntimeEnvironment('DATABASE_URL=' + expected + '\0COMMENT=postgresql://postgres:fake@elsewhere/wrong\0');
  assert.equal(validateRuntimeDatabaseUrl(env.DATABASE_URL).pathname, '/npp_production');
  const wrong = parseRuntimeEnvironment('DATABASE_URL=postgresql://postgres:fake@elsewhere/wrong\0OTHER=' + expected + '\0');
  assert.throws(() => validateRuntimeDatabaseUrl(wrong.DATABASE_URL));
  assert.throws(() => validateRuntimeDatabaseUrl('postgresql://npp_company_runtime:fake@192.0.2.1/wrong'));
  assert.throws(() => validateRuntimeDatabaseUrl('postgresql://postgres:fake@192.0.2.1/npp_production'));
  assert.throws(() => validateRuntimeDatabaseUrl(undefined));
  assert.throws(() => parseRuntimeEnvironment('DATABASE_URL=' + expected + '\0DATABASE_URL=other\0'));
});

test('migration 171 checks actual PostgreSQL current/session role, database and DB VPS address', () => {
  const row = { current_role: 'npp_company_runtime', login_role: 'npp_company_runtime', database_name: 'npp_production', server_address: '192.0.2.1' };
  assert.doesNotThrow(() => assertRuntimeDatabaseIdentity(row, ['192.0.2.1']));
  for (const [key, value] of Object.entries({ current_role: 'postgres', login_role: 'postgres', database_name: 'wrong', server_address: '192.0.2.2' })) {
    assert.throws(() => assertRuntimeDatabaseIdentity({ ...row, [key]: value }, ['192.0.2.1']));
  }
  assert.throws(() => assertRuntimeDatabaseIdentity(null, ['192.0.2.1']));
});
