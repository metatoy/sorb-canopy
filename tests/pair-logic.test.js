// Sign-in pairing: the <pair-logic> block of ui.html, run as shipped.
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');

const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
const block = html.split('// <pair-logic>')[1].split('// </pair-logic>')[0];
const L = vm.runInNewContext('//' + block + '\n;({ genPairingCode, sha256, matchCode, publishProblem, isOrgKey, projectVerdict, sameTokens, mergeTheirs, applyFileReport, changedKeys })');

const hex = (bytes) => Buffer.from(Array.from(bytes)).toString('hex');

describe('match code', () => {
  // sorb-cloud docs/pairing-approval.md
  for (const [code, first6, match] of [
    ['aB3_-xY7zQ1w2E4rT6yU8iO0', 'd7cb641e33b9', 'RD6 YMT'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef', '918c28f73f02', 'KEA RZ4'],
    ['0000000000000000000000000000000-', 'f45bf47f0554', 'NVN Z7N'],
  ]) {
    it(match, () => {
      assert.equal(hex(L.sha256(code)).slice(0, 12), first6);
      assert.equal(L.matchCode(code), match);
    });
  }
  it('SHA-256 agrees with node across block boundaries and non-ASCII', () => {
    for (const s of ['', 'é€😀', ...[1, 54, 55, 56, 63, 64, 65, 119, 120, 128].map((n) => 'x'.repeat(n))]) {
      assert.equal(hex(L.sha256(s)), nodeCrypto.createHash('sha256').update(s, 'utf8').digest('hex'), JSON.stringify(s));
    }
  });
});

describe('pairing code', () => {
  it('is new every time and within the server’s format', () => {
    const a = L.genPairingCode(nodeCrypto.webcrypto), b = L.genPairingCode(nodeCrypto.webcrypto);
    assert.match(a, /^[A-Za-z0-9_-]{32}$/);
    assert.notEqual(a, b);
  });
  it('has no fallback without a secure random source', () => {
    for (const source of [undefined, null, {}, { getRandomValues() { throw new Error('no'); } }]) {
      assert.equal(L.genPairingCode(source), null);
    }
    assert.ok(!block.includes('Math.random'));
  });
});

describe('publish-tokens refusals', () => {
  it('asks for a new sign-in for an unmarked or read-only key', () => {
    for (const error of ['reconnect_required', 'read_only']) assert.equal(L.publishProblem({ error }).signIn, true);
    assert.equal(L.publishProblem({ error: 'reconnect_required' }).text, 'Sign in again to save to your project');
  });
  it('has plain words for the others and never repeats server text', () => {
    assert.match(L.publishProblem({ error: 'rate_limited', retryAfterMs: 4200 }).text, /in 5 seconds/);
    for (const error of ['demo_read_only', 'publish_unavailable']) {
      const p = L.publishProblem({ error, message: 'SERVER WORDS' });
      assert.ok(!p.signIn && !p.text.includes('SERVER'));
    }
    assert.equal(L.publishProblem({ error: 'something_else' }), null);
    assert.equal(L.publishProblem({}), null);
  });
});

describe('a save that is too large', () => {
  it('shows what the cloud says', () => {
    const p = L.publishProblem({ error: 'payload_too_large', message: 'A token value is longer than 4,096 characters.' });
    assert.equal(p.text, 'A token value is longer than 4,096 characters.');
    assert.ok(!p.signIn);
    assert.match(L.publishProblem({ error: 'payload_too_large' }).text, /too large/);
  });
});

describe('saving over a newer save', () => {
  const merge = (theirs, mine, seen, touched = {}) => JSON.parse(JSON.stringify(L.mergeTheirs(theirs, mine, seen, touched)));
  const seen = { a: 'blue', gap: '4' };
  it('puts only my edits on top of theirs', () => {
    assert.deepEqual(merge({ a: 'yellow', gap: '4' }, { a: 'blue', gap: '8' }, seen), { tokens: { a: 'yellow', gap: '8' }, changed: ['gap'] });
  });
  it('keeps my value where we both changed, and names it', () => {
    assert.deepEqual(merge({ a: 'yellow', gap: '4' }, { a: 'red', gap: '4' }, seen), { tokens: { a: 'red', gap: '4' }, changed: ['a'] });
  });
  it('never loaded: only what was typed or removed counts', () => {
    assert.deepEqual(merge({ a: 'yellow', gap: '4', x: '1' }, { a: 'old', gap: '8', local: 'z' }, null, { gap: true, x: true }),
      { tokens: { a: 'yellow', gap: '8' }, changed: ['gap', 'x'] });
  });
  it('adds what I added, keeps what they added, and does not bring back what they removed', () => {
    assert.deepEqual(merge({ a: 'blue', theirs: '1' }, { a: 'blue', gap: '4', mine: '2' }, seen),
      { tokens: { a: 'blue', theirs: '1', mine: '2' }, changed: ['mine'] });
  });
  it('compares whole sets', () => {
    assert.ok(L.sameTokens({ a: '1', b: '2' }, { b: '2', a: '1' }));
    assert.ok(!L.sameTokens({ a: '1' }, { a: '1', b: '2' }));
    assert.ok(!L.sameTokens({ a: '1' }, null));
  });
});

describe('a report from the Figma file', () => {
  const run = (screen, base, report, all) => JSON.parse(JSON.stringify(L.applyFileReport(screen, base, report, all)));
  const screen = { a: 'yellow', b: '1', d: '2', gap: '4' };   // b and d only in the project
  const base = { a: 'green', gap: '4' };
  it('applies only what changed in the file', () => {
    assert.deepEqual(run(screen, base, { a: 'green', gap: '8' }), { tokens: { a: 'yellow', b: '1', d: '2', gap: '8' }, changed: ['gap'] });
  });
  it('keeps a typed value unless the file changed that name afterwards', () => {
    assert.equal(run({ ...screen, a: 'typed' }, base, { a: 'green', gap: '8' }).tokens.a, 'typed');
    assert.equal(run({ ...screen, a: 'typed' }, base, { a: 'blue', gap: '4' }).tokens.a, 'blue');
  });
  it('removes what the file removed, and follows a rename', () => {
    assert.deepEqual(run(screen, base, { a: 'green' }).changed, ['gap']);
    assert.deepEqual(run(screen, base, { a: 'green', space: '4' }),
      { tokens: { a: 'yellow', b: '1', d: '2', space: '4' }, changed: ['gap', 'space'] });
  });
  it('does not bring back a token deleted here', () => {
    assert.ok(!('gap' in run({ a: 'yellow' }, base, { a: 'blue', gap: '4' }).tokens));
  });
  it('"Sync from Figma now" takes every file value and keeps project-only ones', () => {
    assert.deepEqual(run(screen, base, { a: 'green', gap: '4' }, true), { tokens: { a: 'green', b: '1', d: '2', gap: '4' }, changed: ['a'] });
  });
});

describe('org key', () => {
  it('is the publishable kind only', () => {
    assert.equal(L.isOrgKey('sorb_pk_Ab1-_'), true);
    for (const bad of ['sorb_sk_x', 'sorb_ag_x', 'sorb_pk_', 'sorb_pk_a b', '', 'x sorb_pk_a']) assert.equal(L.isOrgKey(bad), false, bad);
  });
});

describe('are kept edits going to the same project?', () => {
  it('only a project id proves it', () => {
    const v = (a, b) => L.projectVerdict(a, b);
    assert.equal(v({ projectId: 'p1', orgId: 'o' }, { projectId: 'p1', orgId: 'o' }), 'same');
    assert.equal(v({ projectId: 'p1', orgId: 'o' }, { projectId: 'p2', orgId: 'o' }), 'different');
    assert.equal(v({ orgId: 'o1' }, { orgId: 'o2' }), 'different');
    assert.equal(v({ orgId: 'o' }, { orgId: 'o' }), 'unsure');
    assert.equal(v({ orgId: '' }, { orgId: 'o' }), 'unsure');
    assert.equal(v(null, { orgId: 'o' }), 'unsure');
  });
});

describe('what is not saved yet', () => {
  const keys = (saved, mine) => Array.from(L.changedKeys(saved, mine));
  it('nothing when both match', () => assert.deepEqual(keys({ a: '1' }, { a: '1' }), []));
  it('counts changed, removed and new tokens', () => {
    assert.deepEqual(keys({ b: '1', c: '1', d: '1' }, { b: '2', d: '1', a: '9' }), ['a', 'b', 'c']);
  });
  it('a new token called like an object method still counts', () => {
    assert.deepEqual(keys({ a: '1' }, { a: '1', toString: '2' }), ['toString']);
  });
});
