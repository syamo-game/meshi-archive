import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidateRecord, mentionRecord, shopRecord } from '../src/records.js';
import { reusableResolutionBasis } from '../src/reevaluation.js';
import { fixture } from './helpers.js';

test('automatic reuse matches normalized identities and refuses ambiguous shops', async () => {
  const { database } = await fixture();
  try {
    // Shop 2 is the target. Shop 1 becomes its twin later, so a lookup that keeps only the last shop fails here.
    await database.execute("UPDATE shops SET area='門前仲町',address='江東区木場1丁目2番3号',phone='03-1111-2222',external_source='tabelog',external_id='100' WHERE id=2");
    await database.execute("INSERT INTO resolution_candidates(mention_id,rank,name,provenance,is_verified,name_similarity_milli,is_strong_match,created_at) SELECT id,1,'店舗02','web_search',true,1000,true,created_at FROM shop_mentions WHERE shop_id=31");
    await database.execute("UPDATE shop_mentions SET shop_id=NULL,extracted_name='店舗02',extracted_area=NULL WHERE shop_id=31");
    await database.execute("UPDATE shop_mentions SET extracted_name='通称の店',extracted_area='門前仲町' WHERE shop_id=2");
    const shops = await database.query('SELECT * FROM shops ORDER BY id', shopRecord); const mentions = await database.query('SELECT * FROM shop_mentions ORDER BY id', mentionRecord);
    const candidate = (await database.query('SELECT * FROM resolution_candidates', candidateRecord))[0]; const target = shops[1]; const pending = mentions.at(-1); assert.ok(candidate && target && pending);
    const twins = shops.map(shop => shop.id === 1 ? { ...shop, shop_name: target.shop_name, area: target.area, phone: target.phone } : shop);
    const strong = (evidence: Partial<typeof candidate>, stored = shops): string | null => reusableResolutionBasis(pending, target, { shops: stored, mentions, candidates: [{ ...candidate, ...evidence }] });
    const exact = (name: string, stored = shops): string | null => reusableResolutionBasis({ ...pending, extracted_name: name, extracted_area: '門前仲町' }, target, { shops: stored, mentions, candidates: [] });
    assert.equal(strong({}), null);
    // Each strong field must find the shop alone, even when it is written differently.
    assert.equal(strong({ phone: '+81 3-1111-2222' }), 'verified_candidate');
    assert.equal(strong({ address: '江東区木場１－２－３' }), 'verified_candidate');
    assert.equal(strong({ external_source: '食べログ', external_id: '１００' }), 'verified_candidate');
    assert.equal(exact('店舗02'), 'existing_shop');
    assert.equal(exact('通称の店'), 'existing_shop');
    // Two approved shops with the same identity are never resolved automatically.
    assert.equal(strong({ phone: '0311112222' }, twins), null);
    assert.equal(exact('店舗02', twins), null);
  } finally { await database.close(); }
});
