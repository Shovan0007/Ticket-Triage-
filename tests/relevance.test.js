const test = require('node:test');
const assert = require('node:assert/strict');
const {selectCases} = require('../backend/src/relevance');
const E = require('../backend/src/engine');
const kb = require('../data/kb.json');
const byId = id => kb.cases.find(c => c.id === id);

test('all stored symptom descriptions match their own case at the evidence stage', () => {
  for (const c of kb.cases) {
    assert.equal(selectCases(c.symptoms,[c]).selected[0],c,c.id);
  }
});

test('unrelated fix text and a conflicting symptom do not count as evidence', () => {
  const q='My leave request was rejected for insufficient balance';
  const wrong={subject:'Leave request missing',symptoms:'Employee cannot see the leave request',fix:q};
  assert.deepEqual(selectCases(q,[wrong]).selected,[]);
  const right=byId('SF-04-001');
  assert.deepEqual(selectCases(q,[wrong,right]).selected,[right]);
});

test('prefer specific evidence and mark tied cases for review', () => {
  const q='My leave balance shows zero on PP3 while the administrator sees my accounts.';
  const c=byId('SF-03-002');
  assert.deepEqual(selectCases(q,[byId('SF-03-001'),c]).selected,[c]);
  assert.equal(selectCases(q,[c,{...c,id:'another'}]).ambiguous,true);
});

test('a matching diagnosis cannot establish support for a proposed action', () => {
  const c=byId('SF-01-002');
  const step={text:'Review the RBP target group and ensure that the future hire is excluded from the target population.',cites:[c.id]};
  assert.equal(E.verify({steps:[step]},[c]).groundedSteps,0);
});
