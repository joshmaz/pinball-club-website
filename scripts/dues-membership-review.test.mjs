import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../assets/js/member-dues-reconciliation.js', import.meta.url), 'utf8');
const context = {};
vm.runInNewContext(script.replace('  const panel = document.getElementById("member-dues-reconciliation");',
  '  globalThis.reviewRules = { duesHistory, coverageSnapshot, reviewDate, paymentActivity, membershipPaymentStatus, membershipAccessSuggestion, canRecordRoutine }; return;'), context);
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
    credits: [
      ...['2026-01-30','2026-01-31','2026-03-02'].map(received =>
        ({ payer_key: 'member:1', member_id: '1', received })),
      ...['2026-01-28','2026-04-01'].map(received =>
        ({ payer_key: 'c', roster_key: 'c', monitored: true, received }))
    ]
  }, '2026-03-10');
  assert.deepEqual(Array.from(history, p => [p.date,p.total,p.unlinked.length,p.grace,p.partial]), [
    ['2026-01-31',2,1,0,false], ['2026-02-28',0,0,1,false], ['2026-03-02',1,0,1,true]
  ]);
  assert.equal(context.reviewRules.duesHistory({credits:[]}, '2026-03-10').length, 0);
});

test('sync cutoff, payment date and beneficiary coverage are distinct', () => {
  const state = { cutoff: '2026-12-27', credits: [
    { payer_key:'p', member_id:'a', received:'2026-12-26' },
    ...['b','c','d'].map(roster_key => ({ payer_key:'family', roster_key, received:'2026-12-02', monitored:true })),
    { payer_key:'prepaid', roster_key:'prepaid', received:'2026-12-02', coverage_start:'2026-11-01', months_paid:3 }
  ] };
  const history = context.reviewRules.duesHistory(state,'2026-12-28');
  assert.deepEqual(Array.from(history, point => [point.date,point.total,point.covered,point.partial]),
    [['2026-11-30',1,1,false],['2026-12-27',3,5,true]]);
  assert.equal(history[0].people.get('prepaid').last,'2026-12-02');
  assert.equal(history[1].linked.length,1);
  const january = context.reviewRules.coverageSnapshot(state.credits,'2027-01-31');
  assert.equal(january.people.get('prepaid').status,'current');
  assert.equal(january.people.get('prepaid').until,'2027-02-01');
  assert.equal(context.reviewRules.coverageSnapshot(state.credits,'2027-02-01').total,0);
});

test('a month with no new receipts still appears through the synced date', () => {
  const history = context.reviewRules.duesHistory({cutoff:'2026-12-03',credits:[
    {payer_key:'a',roster_key:'a',received:'2026-11-01',monitored:true}
  ]},'2026-12-04');
  assert.equal(history.at(-1).date,'2026-12-03');
  assert.equal(history.at(-1).total,0);
  assert.equal(history.at(-1).grace,1);
});
