import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../assets/js/member-dues-reconciliation.js', import.meta.url), 'utf8');
const context = {};
vm.runInNewContext(script.replace('  const panel = document.getElementById("member-dues-reconciliation");',
  '  globalThis.reviewRules = { paymentActivity, membershipReviewReason, canRecordRoutine }; return;'), context);
const { paymentActivity, membershipReviewReason, canRecordRoutine } = context.reviewRules;

test('bulk recording keeps familiar unmatched payers unlinked and leaves exceptions for review', () => {
  const entry = { group: {}, payer: { roster_name: 'Known payer' }, review: { activity: 'Regular payer', matches: [] } };
  assert.equal(canRecordRoutine(entry, true), true);
  assert.equal(canRecordRoutine(entry, false), false);
  assert.equal(canRecordRoutine({ ...entry, payer: { member_id: 'member' } }, false), true);
  assert.equal(canRecordRoutine({ ...entry, group: { duplicates: 1 } }, true), false);
  assert.equal(canRecordRoutine({ ...entry, review: { ...entry.review, matches: [{ id: 'member' }] } }, true), false);
  assert.equal(canRecordRoutine({ ...entry, review: { ...entry.review, activity: 'Returning payer' } }, true), false);
});

test('payer activity distinguishes first payments, backfills, and returning payers', () => {
  assert.equal(paymentActivity([], ['2026-04-30T12:00:00']), 'New payer');
  const history = ['2026-01-31T12:00:00'];
  assert.equal(paymentActivity(history, ['2025-12-31T12:00:00']), 'Previously seen payer');
  assert.equal(paymentActivity(history, ['2026-02-28T12:00:00', '2026-03-31T12:00:00']), 'Regular payer');
  assert.equal(paymentActivity(history, ['2026-04-30T12:00:00']),
    'Returning payer · Previous payment 2026-01-31');
});

test('review flags active monthly members only with confirmed coverage across the grace period', () => {
  const receipts = ['2026-01-31', '2026-02-28'];
  const verified = { from: '2026-03-01', through: '2026-04-04' };
  const reason = (coverage, pending = false, recorded = receipts, monitored = false) =>
    membershipReviewReason(true, recorded, monitored, pending, coverage, '2026-04-04');

  assert.equal(reason(null), '');
  assert.equal(reason({ ...verified, from: '2026-03-29' }), '');
  assert.equal(reason({ ...verified, through: '2026-04-03' }), '');
  assert.equal(reason(verified, true), '');
  assert.equal(reason(verified, false, ['2026-02-28']), '');
  assert.match(reason(verified, false, ['2026-02-28'], true), /Possible missed renewal/);
  assert.equal(reason(verified), 'Possible missed renewal · Expected around 2026-03-28');
  assert.equal(reason(verified, false, [...receipts, '2026-03-30']), '');
});

test('recent confirmed dues can flag a basic membership even without a coverage range', () => {
  assert.equal(membershipReviewReason(false, ['2026-03-31'], false, false, null, '2026-04-04'),
    'Recent dues recorded');
  assert.equal(membershipReviewReason(false, ['2026-01-31'], false, false, null, '2026-04-04'), '');
});
