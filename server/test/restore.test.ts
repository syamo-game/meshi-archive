import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { discordPayloadSchema, restoredAssets, saveRestoreOutcome } from '../src/operations/restore.js';
import { assetRecord, mentionRecord } from '../src/records.js';
import { fixture } from './helpers.js';

test('source restoration preserves extracted text and review history, and records unavailable sources', async () => {
  const { database } = await fixture();
  try {
    const id = '90000000000000001'; const url = 'https://x.com/example/status/1234567890123456789'; const now = new Date().toISOString();
    await database.execute("INSERT INTO source_assets(message_id,kind,url,fetch_status,extracted_text,created_at) VALUES($1,'link',$2,'unavailable',$3,$4)", [id, url, '解析済み\n原文', now]);
    await database.execute("UPDATE shop_mentions SET difference_type='source_unavailable' WHERE message_id=$1", [id]);
    const payload = discordPayloadSchema.parse({ id, channel_id: '123456789012345678', content: url, timestamp: now, embeds: [{ url, title: '店舗情報' }], attachments: [] });
    assert.equal(restoredAssets(payload).length, 2);
    await database.transaction(connection => saveRestoreOutcome(connection, id, { payload, error: null, http_status: 200 }, 12));
    const restored = await database.query('SELECT * FROM source_assets WHERE message_id=$1 ORDER BY id', assetRecord, [id]);
    assert.equal(restored[0]?.extracted_text, '解析済み\n原文'); assert.equal(restored[0]?.fetch_status, 'available'); assert.equal(restored.length, 2);
    assert.equal((await database.query('SELECT * FROM shop_mentions WHERE message_id=$1', mentionRecord, [id]))[0]?.difference_type, 'source_restored');
    await database.transaction(connection => saveRestoreOutcome(connection, id, { payload: null, error: 'source_unavailable http_status=404', http_status: 404 }, 15));
    const mention = (await database.query('SELECT * FROM shop_mentions WHERE message_id=$1', mentionRecord, [id]))[0];
    assert.equal(mention?.shop_id, 1); assert.equal(mention?.review_status, 'pending');
    assert.deepEqual((await database.query('SELECT status FROM processing_runs WHERE message_id=$1 ORDER BY id', z.object({ status: z.string() }), [id])).map(row => row.status), ['succeeded', 'failed']);
  } finally { await database.close(); }
});
test('source restoration keeps saved embed text until the Discord text changes', async () => {
  const { database } = await fixture();
  try {
    const id = '90000000000000001'; const embed = '[Embed Title] 店舗情報\n[X Post Full Text] id=1\n全文';
    const cases = [
      { saved: '食べた\n' + embed, discord: '食べた ', expected: '食べた\n' + embed },
      { saved: '食べた\n' + embed, discord: '編集後', expected: '編集後' },
      { saved: '食べた\n' + embed, discord: '食べ', expected: '食べ' },
      { saved: embed, discord: '', expected: embed },
      { saved: '食べた', discord: '', expected: '' },
      { saved: '食べた\n最高', discord: '食べた', expected: '食べた' },
      { saved: '食べた\n最高\n' + embed, discord: '食べた', expected: '食べた' },
      { saved: '[閉店] 食堂', discord: '', expected: '' },
      { saved: null, discord: '食べた', expected: '食べた' },
    ];
    for (const item of cases) {
      await database.execute('UPDATE messages SET content=$1 WHERE message_id=$2', [item.saved, id]);
      const payload = discordPayloadSchema.parse({ id, channel_id: '123456789012345678', content: item.discord, timestamp: new Date().toISOString(), embeds: [], attachments: [] });
      await database.transaction(connection => saveRestoreOutcome(connection, id, { payload, error: null, http_status: 200 }, 1));
      assert.equal((await database.query('SELECT content FROM messages WHERE message_id=$1', z.object({ content: z.string().nullable() }), [id]))[0]?.content, item.expected);
    }
  } finally { await database.close(); }
});


test('a temporary restore failure keeps approvals and only records the failed run', async () => {
  const { database } = await fixture();
  try {
    const id = '90000000000000001';
    await database.execute("UPDATE shop_mentions SET review_status='approved' WHERE message_id=$1", [id]);
    const state = async () => ({ mentions: await database.query('SELECT * FROM shop_mentions WHERE message_id=$1 ORDER BY id', mentionRecord, [id]), message: await database.query('SELECT content,fetch_error FROM messages WHERE message_id=$1', z.object({ content: z.string().nullable(), fetch_error: z.string().nullable() }), [id]) });
    const before = await state(); assert.equal(before.mentions[0]?.review_status, 'approved');
    for (const status of [503, 429, 200, null]) {
      await database.transaction(connection => saveRestoreOutcome(connection, id, { payload: null, error: `stage=discord_fetch http_status=${status}`, http_status: status }, 1));
      assert.deepEqual(await state(), before, String(status));
    }
    const runs = await database.query("SELECT status,error FROM processing_runs WHERE message_id=$1 AND stage='discord_restore' ORDER BY id", z.object({ status: z.string(), error: z.string().nullable() }), [id]);
    assert.equal(runs.length, 4); assert.ok(runs.every(run => run.status === 'failed' && run.error?.includes('http_status=')));
    await database.transaction(connection => saveRestoreOutcome(connection, id, { payload: null, error: 'source_unavailable http_status=403', http_status: 403 }, 1));
    const after = await state(); assert.equal(after.mentions[0]?.review_status, 'pending'); assert.match(after.message[0]?.fetch_error ?? '', /403/);
  } finally { await database.close(); }
});
