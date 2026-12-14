import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../assets/js/member-dues-reconciliation.js', import.meta.url), 'utf8');
const context = {};
vm.runInNewContext(script.replace('  const panel = document.getElementById("member-dues-reconciliation");',
  '  globalThis.reviewRules = { duesHistory, paymentActivity, membershipPaymentStatus, membershipAccessSuggestion, canRecordRoutine }; return;'), context);
const { paymentActivity, membershipPaymentStatus, membershipAccessSuggestion, canRecordRoutine } = context.reviewRules;

test('possible reductions require a confirmed report cutoff and no newer payment', () => {
  assert.equal(membershipAccessSuggestion(true, 'late', false, false), '');
  assert.equal(membershipAccessSuggestion(true, 'late', true, true), '');
  assert.equal(membershipAccessSuggestion(true, 'pending', true, false), '');
  assert.match(membershipAccessSuggestion(true, 'late', true, false), /Verify PayPal/);
  assert.equal(membershipAccessSuggestion(false, 'current', false, false), 'Consider Full Access');
});

test('admin labels prefer a member name when the display name is an email', () => {
  const portal = readFileSync(new URL('../assets/js/member-portal.js', import.meta.url), 'utf8');
  const formatter = portal.match(/  function adminMemberName\(row\) \{[\s\S]*?\n  \}/)[0];
  const adminMemberName = vm.runInNewContext('(' + formatter + ')');
  assert.equal(adminMemberName({
    first_name: 'Alex', last_name: 'Example', display_name: 'alex@example.test', email: 'alex@example.test'
  }), 'Alex Example');
  assert.equal(adminMemberName({ display_name: 'Ace', email: 'alex@example.test' }), 'Ace');
  assert.equal(adminMemberName({ email: 'alex@example.test' }), 'alex@example.test');
});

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

test('membership compares recorded dues with today and leaves uncertain history unclassified', () => {
  const receipts = ['2026-01-31', '2026-02-28'];
  assert.equal(membershipPaymentStatus(receipts, false, false, '2026-03-27'), 'current');
  assert.equal(membershipPaymentStatus(receipts, false, false, '2026-03-28'), 'grace');
  assert.equal(membershipPaymentStatus(receipts, false, false, '2026-04-03'), 'grace');
  assert.equal(membershipPaymentStatus(receipts, false, false, '2026-04-04'), 'late');
  assert.equal(membershipPaymentStatus(receipts, false, true, '2026-04-04'), 'pending');
  assert.equal(membershipPaymentStatus(['2026-02-28'], false, false, '2026-04-04'), 'unknown');
  assert.equal(membershipPaymentStatus(['2026-02-28'], true, false, '2026-04-04'), 'late');
  assert.equal(membershipPaymentStatus([], false, false, '2026-04-04'), 'unknown');
  assert.equal(membershipPaymentStatus(['2026-03-31'], false, false, '2026-04-04'), 'current');
});

test('October payments remain current for an October report reviewed in November', () => {
  const receipts = ['2026-09-04', '2026-10-04'];
  assert.equal(membershipPaymentStatus(receipts, false, false, '2026-10-31'), 'current');
  assert.equal(membershipPaymentStatus(receipts, false, true, '2026-10-31'), 'current');
  assert.equal(membershipPaymentStatus(receipts, false, false, '2026-11-30'), 'late');
});

test('dues history merges linked addresses, excludes future receipts and separates grace', () => {
  const history = context.reviewRules.duesHistory({
    payers: [{email:'a', member_id:'1'}, {email:'b', member_id:'1'}, {email:'c', review_enabled:true}],
    receipts: {a:['2026-01-30'], b:['2026-01-31','2026-03-02'], c:['2026-01-28','2026-04-01']}
  }, '2026-03-10');
  assert.deepEqual(Array.from(history, p => [p.date,p.total,p.unlinked.length,p.grace,p.partial]), [
    ['2026-01-31',2,1,0,false], ['2026-02-28',0,0,1,false], ['2026-03-02',1,0,1,true]
  ]);
  assert.equal(context.reviewRules.duesHistory({payers:[]}, '2026-03-10').length, 0);
});
