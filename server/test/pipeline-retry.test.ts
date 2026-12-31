import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { z } from 'zod';
import { readAISettings } from '../src/ai.js';
import { openDatabase } from '../src/db/database.js';
import type { Database } from '../src/db/database.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { RestaurantProcessor } from '../src/pipeline.js';
import { fixture } from './helpers.js';

const id = '90000000000000200';
const envelope = { message_id: id, channel_id: '123456789012345678', content: '店の紹介', created_at: new Date().toISOString(), omitted_asset_count: 0, assets: [] };
const row = z.object({ id: z.number(), version: z.number(), review_status: z.string() });
const run = (database: Database) => new RestaurantProcessor(database, readAISettings({}), '.local/none').processMessage(envelope);
const seed = async (database: Database, source: string, version: number, status: string): Promise<void> => {
  await database.execute("INSERT INTO messages(message_id,is_target,processing_status,fetch_error) VALUES($1,$2,'failed','x')", [id, true]);
  await database.execute("INSERT INTO shop_mentions(message_id,occurrence_index,extracted_name,resolution_status,review_status,metadata_review_status,extraction_source,version,created_at) VALUES($1,0,'n','not_found',$2,'pending',$3,$4,$5)", [id, status, source, version, new Date().toISOString()]);
};
const state = async (database: Database) => ({ mentions: await database.query('SELECT id,version,review_status FROM shop_mentions WHERE message_id=$1', row, [id]), status: (await database.query('SELECT processing_status AS s FROM messages WHERE message_id=$1', z.object({ s: z.string() }), [id]))[0]?.s });
for (const [name, source, version, status] of [['manual decision', 'manual_recovery', 2, 'approved'], ['deferred', 'manual_recovery', 2, 'deferred'], ['automatic approval', 'responses_structured', 1, 'approved'], ['legacy', 'legacy_import', 1, 'approved']] as const) test('retry of a failed post keeps its saved mention: ' + name, async () => {
  const { database } = await fixture();
  try { await seed(database, source, version, status); await run(database); const after = await state(database); assert.equal(after.status, 'succeeded'); assert.equal(after.mentions[0]?.review_status, status); } finally { await database.close(); }
});
test('retry of a failed post still extracts again when its recovery item is untouched', async () => {
  const { database } = await fixture();
  try { await seed(database, 'manual_recovery', 1, 'pending'); await assert.rejects(run(database), /ANTHROPIC_API_KEY/); const after = await state(database); assert.equal(after.status, 'failed'); assert.equal(after.mentions.length, 1); } finally { await database.close(); }
});

const url = process.env.TEST_POSTGRES_URL;
test('retry waits for a decision that is being saved and keeps it', { skip: url ? false : 'TEST_POSTGRES_URL is not set' }, async () => {
  assert.ok(url); const schema = 'meshi_test_' + randomUUID().replaceAll('-', ''); const control = openDatabase(url); const scoped = new URL(url); scoped.searchParams.set('options', '-c search_path=' + schema); const database = openDatabase(scoped.href);
  try {
    await control.execute(`CREATE SCHEMA ${schema}`); await migrateDatabase(database); await seed(database, 'manual_recovery', 1, 'pending');
    let updated = (): void => {}; const ready = new Promise<void>(resolve => { updated = resolve; });
    const decision = database.transaction(async connection => { await connection.execute("UPDATE shop_mentions SET version=2,review_status='approved' WHERE message_id=$1", [id]); updated(); await new Promise(resolve => setTimeout(resolve, 1500)); });
    await ready;
    await run(database);
    await decision; const after = await state(database); assert.equal(after.status, 'succeeded'); assert.equal(after.mentions[0]?.review_status, 'approved');
  } finally { await database.close(); try { await control.execute(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await control.close(); } }
});
