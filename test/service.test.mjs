import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testCtx } from './helpers.mjs';
import { checkCheckoutUrl } from '../src/service.mjs';

async function setup() {
  const t = testCtx();
  await t.run('shop_configure', { name: 'Demo Shop', currency: 'USD', checkout_url: 'https://buy.stripe.com/test_demo' });
  await t.run('shop_add_product', { sku: 'tee', name: 'Black tee', price: 25, stock: 3 });
  await t.run('shop_add_product', { sku: 'MUG', name: 'Mug', price: 12.5 });
  return t;
}

test('checkout links: https only, no credentials, no card fields', () => {
  assert.equal(checkCheckoutUrl('https://buy.stripe.com/abc').knownProvider, true);
  assert.equal(checkCheckoutUrl('https://shop.example.com/pay').knownProvider, false);
  assert.throws(() => checkCheckoutUrl('http://buy.stripe.com/abc'), /https/);
  assert.throws(() => checkCheckoutUrl('https://a:b@example.com'), /credentials/);
  assert.throws(() => checkCheckoutUrl('https://example.com/pay?card=1'), /card fields/);
});

test('order from a relayed DM: parse, create, reserve stock, draft DM with checkout link; no payment taken', async () => {
  const { run } = await setup();
  const m = await run('inbox_relay', { channel: 'dm', from: '@jane', text: 'Hi! can I get 2 x TEE and a mug please', service: 'shop' });
  const parsed = await run('shop_parse_message', { inbox_id: m.id });
  assert.deepEqual([...parsed.proposedItems].sort((a, b) => a.sku.localeCompare(b.sku)), [{ sku: 'MUG', qty: 1 }, { sku: 'TEE', qty: 2 }]);
  const r = await run('shop_create_order', { customer: parsed.customer, items: parsed.proposedItems, inbox_id: m.id });
  assert.equal(r.order.status, 'awaiting_payment');
  assert.equal(r.order.total_cents, 6250);
  assert.equal(r.draft.kind, 'dm');
  assert.match(r.draft.text, /62\.50 USD/);
  assert.match(r.draft.text, /https:\/\/buy\.stripe\.com\/test_demo/);
  assert.match(r.draft.text, /never ask for card details/);
  assert.match(r.payment, /No payment is taken/);
  const [tee] = (await run('shop_list_products', {})).filter((p) => p.sku === 'TEE');
  assert.equal(tee.stock, 1);
  await assert.rejects(run('shop_create_order', { customer: 'bob', items: [{ sku: 'TEE', qty: 2 }] }), /only 1 of TEE left/);
  assert.equal((await run('inbox_list', { service: 'shop' }))[0].ref, `order:${r.order.id}`);
});

test('lifecycle: mark paid (owner-confirmed), ship with tracking, invalid transitions refused, DM drafts queued', async () => {
  const { run } = await setup();
  const { order } = await run('shop_create_order', { customer: 'jane', items: [{ sku: 'MUG', qty: 1 }] });
  await assert.rejects(run('shop_set_status', { id: order.id, status: 'shipped' }), /awaiting_payment; it can move to paid, cancelled/);
  await assert.rejects(run('shop_mark_paid', { id: order.id, confirmed_by: 'owner', payment_ref: '4242424242424242' }), /card number/);
  const paid = await run('shop_mark_paid', { id: order.id, confirmed_by: 'owner in chat', payment_ref: 'pi_test_123' });
  assert.equal(paid.order.status, 'paid');
  assert.equal(paid.order.payment_ref, 'pi_test_123');
  const shipped = await run('shop_set_status', { id: order.id, status: 'shipped', tracking: 'TRACK-1' });
  assert.match(shipped.draft.text, /TRACK-1/);
  await run('shop_set_status', { id: order.id, status: 'delivered', draft_update: false });
  await assert.rejects(run('shop_cancel_order', { id: order.id }), /final/);
  const drafts = await run('queue_list', { service: 'shop' });
  assert.equal(drafts.length, 3); // order, paid, shipped
  assert.ok(drafts.every((d) => d.kind === 'dm' && d.to_handle === 'jane'));
  const approve = await run('queue_approve', { id: drafts[0].id, approved_by: 'owner' });
  assert.equal(approve.status, 'ready_to_send');
  assert.match(approve.note, /never sent by this software/);
  assert.equal((await run('queue_mark_sent', { id: drafts[0].id })).status, 'sent');
});

test('cancel releases stock; announce drafts a public post; no checkout link means no order', async () => {
  const { run } = await setup();
  const { order } = await run('shop_create_order', { customer: 'jane', items: [{ sku: 'TEE', qty: 3 }] });
  await run('shop_cancel_order', { id: order.id, reason: 'changed mind' });
  assert.equal((await run('shop_list_products', {})).find((p) => p.sku === 'TEE').stock, 3);
  const post = await run('shop_announce_product', { sku: 'TEE' });
  assert.equal(post.kind, 'post');
  assert.match(post.text, /Black tee, 25\.00 USD\. Order: https:\/\/buy\.stripe\.com/);
  const bare = testCtx();
  await bare.run('shop_add_product', { sku: 'X', name: 'X', price: 1 });
  await assert.rejects(bare.run('shop_create_order', { customer: 'a', items: [{ sku: 'X', qty: 1 }] }), /no checkout link/);
  await assert.rejects(bare.run('shop_create_order', { customer: 'a', items: [{ sku: 'X', qty: 1 }], note: 'card 4242424242424242' }), /card number/);
});
