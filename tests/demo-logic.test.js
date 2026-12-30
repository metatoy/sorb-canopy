// Tests for the demo / privacy logic in ui.html. The block between the
// <demo-logic> markers is run as shipped (no copy), with fake timers and a
// fake bridge.
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'ui.html'), 'utf8');
const block = html.split('// <demo-logic>')[1].split('// </demo-logic>')[0];
const L = vm.runInNewContext(
  '//' + block + '\n;({ DEMO_TOKENS, demoPlainName, demoBaseline, demoHexToRgb, demoPreviewBody, demoValid, demoChanged, retrySeconds, mayShareData, makeGuardedFetch, createDemoSession })',
);

function fakeTimers() {
  let now = 0, seq = 0;
  const q = new Map();
  return {
    setTimeout(fn, ms) { q.set(++seq, { at: now + ms, fn }); return seq; },
    clearTimeout(id) { q.delete(id); },
    pending() { return q.size; },
    async advance(ms) {
      const end = now + ms;
      await flush();
      for (;;) {
        const due = [...q].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        q.delete(due[0]); now = due[1].at; due[1].fn(); await flush();
      }
      now = end;
    },
  };
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// answers: queue of responses; an Error means the network failed.
function harness(answers = []) {
  const timers = fakeTimers();
  const log = [], opened = [];
  let n = 0;
  const session = L.createDemoSession({
    request(method, p, body) {
      log.push({ method, path: p, body: body === undefined ? undefined : JSON.parse(body) });
      const a = answers.shift();
      if (a instanceof Error) return Promise.reject(a);
      if (a) return Promise.resolve(a);
      return Promise.resolve(method === 'POST' ? { status: 200, body: { id: 'p' + ++n } } : { status: 200, body: {} });
    },
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    onChange() {}, open: (id) => opened.push(id),
  });
  return { session, st: session.state, timers, log, opened };
}
const lines = (log) => log.map((r) => r.method + ' ' + r.path);

describe('demo tokens', () => {
  it('has the eight wireframe tokens in order', () => {
    assert.equal(L.DEMO_TOKENS.map((t) => t[0]).join(), [
      'bs-primary', 'bs-link-color', 'bs-link-hover-color', 'bs-body-bg', 'bs-body-color',
      'bs-tertiary-bg', 'bs-border-color', 'bs-border-radius'].join());
  });
  it('has a plain name for each, shown first; the body keeps code names', () => {
    assert.equal(L.DEMO_TOKENS.map((t) => t[2]).join(), ['Main color', 'Link color', 'Link color on hover',
      'Page background', 'Text color', 'Section background', 'Border color', 'Corner roundness'].join());
    assert.equal(L.demoPlainName('bs-body-bg'), 'Page background');
    assert.ok(!L.demoPreviewBody(L.demoBaseline()).includes('Main color'));
  });
  it('sends the -rgb companions the store needs', () => {
    const body = JSON.parse(L.demoPreviewBody({ ...L.demoBaseline(), 'bs-primary': '#f26722' }));
    assert.equal(body['bs-primary-rgb'], '242, 103, 34');
    assert.equal(body['bs-body-bg-rgb'], '255, 255, 255');
    assert.equal(Object.keys(body).length, 13);
  });
  it('accepts only complete values of the same kind', () => {
    for (const v of ['#fff', '#f26722', '#F26722cc']) assert.ok(L.demoValid('bs-primary', v), v);
    for (const v of ['', '#f2', '#f2672', 'red', 'url(x)', '1rem']) assert.ok(!L.demoValid('bs-primary', v), v);
    for (const v of ['0', '1.5rem', '12px', '.5em']) assert.ok(L.demoValid('bs-border-radius', v), v);
    for (const v of ['1.', '1', 'rem', '#fff', '9999rem']) assert.ok(!L.demoValid('bs-border-radius', v), v);
    assert.ok(!L.demoValid('not-a-token', '#fff'));
  });
});

describe('nothing personal before sign-in', () => {
  const base = { demo: false, hasHandshake: false, apiKey: '', origin: 'https://h', hostedOrigin: 'https://h' };
  it('is closed for a new user on the hosted bridge and in the demo', () => {
    assert.equal(L.mayShareData(base), false);
    assert.equal(L.mayShareData({ ...base, demo: true, apiKey: 'sorb_pk_x', hasHandshake: true }), false);
  });
  it('opens after sign-in, a key, or an own bridge', () => {
    assert.equal(L.mayShareData({ ...base, hasHandshake: true }), true);
    assert.equal(L.mayShareData({ ...base, apiKey: 'sorb_pk_x' }), true);
    assert.equal(L.mayShareData({ ...base, origin: 'http://localhost:7777' }), true);
  });
  it('the guarded fetch never calls the network when closed', async () => {
    let calls = 0;
    const f = L.makeGuardedFetch(() => false, () => '', () => { calls++; });
    for (const [url, opts] of [['/figma-name', {}], ['/verify/activity', { method: 'POST', body: '{"displayName":"Jane"}' }], ['/tokens/figma', { method: 'POST' }]]) {
      await assert.rejects(f(url, opts), { code: 'not_connected' });
    }
    assert.equal(calls, 0);
  });
});

describe('demo session', () => {
  it('nothing is sent until the store is opened', async () => {
    const h = harness();
    h.session.edit('bs-primary', '#f26722');
    await h.timers.advance(1000);
    assert.equal(h.log.length, 0);
  });
  it('creates its own preview, then PUTs edits debounced', async () => {
    const h = harness();
    await h.session.open();
    assert.deepEqual(h.opened, ['p1']);
    h.session.edit('bs-primary', '#f26722');
    await h.timers.advance(100);
    h.session.edit('bs-primary', '#000000');
    await h.timers.advance(300);
    assert.deepEqual(lines(h.log), ['POST /preview', 'PUT /preview/p1']);
    assert.equal(h.log[1].body['bs-primary'], '#000000');
  });
  it('two visitors never share a preview id', async () => {
    const a = harness([{ status: 200, body: { id: 'aaa' } }]), b = harness([{ status: 200, body: { id: 'bbb' } }]);
    await a.session.open(); await b.session.open();
    assert.deepEqual([...a.opened, ...b.opened], ['aaa', 'bbb']);
  });
  it('an expired preview is replaced, and Open the store again opens the new one', async () => {
    const h = harness();
    await h.session.open();
    h.log.length = 0;
    const gone = { status: 404, body: { error: 'Preview not found' } };
    const h2 = harness([{ status: 200, body: { id: 'old' } }, gone, { status: 200, body: { id: 'new' } }]);
    await h2.session.open();
    h2.session.edit('bs-primary', '#f26722');
    await h2.timers.advance(300);
    assert.deepEqual(lines(h2.log), ['POST /preview', 'PUT /preview/old', 'POST /preview']);
    assert.equal(h2.log[2].body['bs-primary'], '#f26722');
    assert.equal(h2.st.expired, true);
    assert.equal(h2.st.opened, false);
    await h2.session.open();
    assert.deepEqual(h2.opened, ['old', 'new']);
    assert.equal(h2.st.expired, false);
  });
  it('429: counts down from Retry-After, keeps edits and retries by itself', async () => {
    const h = harness([null, { status: 429, retryAfter: '20', body: { code: 'rate_limited' } }]);
    await h.session.open();
    h.session.edit('bs-primary', '#f26722');
    await h.timers.advance(300);
    assert.equal(h.st.trouble, 'busy');
    assert.equal(h.st.seconds, 20);
    await h.timers.advance(5000);
    assert.equal(h.st.seconds, 15);
    h.session.edit('bs-body-bg', '#eeeeee');       // kept, not sent while waiting
    await h.timers.advance(1000);
    assert.equal(h.log.length, 2);
    await h.timers.advance(15000);
    assert.equal(h.st.trouble, null);
    assert.equal(h.log.length, 3);
    assert.equal(h.log[2].body['bs-primary'], '#f26722');
    assert.equal(h.log[2].body['bs-body-bg'], '#eeeeee');
    assert.equal(h.timers.pending(), 0);
  });
  it('429 on open does not open a tab later by itself', async () => {
    const h = harness([{ status: 429, retryAfter: '2' }]);
    await h.session.open();
    await h.timers.advance(3000);
    assert.equal(h.st.previewId, 'p1');
    assert.deepEqual(h.opened, []);
  });
  it('retrySeconds falls back to the body, then 20', () => {
    assert.equal(L.retrySeconds('7'), 7);
    assert.equal(L.retrySeconds(null, 4500), 5);
    assert.equal(L.retrySeconds(null), 20);
    assert.equal(L.retrySeconds('99999'), 600);
  });
  it('network failure keeps edits; Try again sends them', async () => {
    const h = harness([null, new TypeError('Failed to fetch')]);
    await h.session.open();
    h.session.edit('bs-primary', '#f26722');
    await h.timers.advance(300);
    assert.equal(h.st.trouble, 'offline');
    assert.equal(h.st.tokens['bs-primary'], '#f26722');
    await h.session.retry();
    assert.equal(h.st.trouble, null);
    assert.equal(h.log[2].body['bs-primary'], '#f26722');
  });
  it('maps 403, 413 and 5xx', async () => {
    for (const [status, trouble] of [[403, 'unavailable'], [401, 'unavailable'], [413, 'toobig'], [503, 'down']]) {
      const h = harness([{ status, body: {} }]);
      assert.equal(await h.session.open(), false);
      assert.equal(h.st.trouble, trouble, String(status));
      assert.deepEqual(h.opened, []);
    }
  });
  it('Undo restores the store; Leave demo deletes the preview and stops timers', async () => {
    const h = harness();
    await h.session.open();
    h.session.edit('bs-primary', '#f26722');
    await h.timers.advance(300);
    await h.session.undo();
    assert.equal(h.log.at(-1).body['bs-primary'], '#2f5c9e');
    assert.equal(L.demoChanged(h.st.tokens).length, 0);
    h.session.edit('bs-primary', '#111111');
    h.session.leave();
    await h.timers.advance(1000);
    assert.equal(lines(h.log).at(-1), 'DELETE /preview/p1');
    assert.equal(h.timers.pending(), 0);
  });
  it('sends token values only: no name, no variables', async () => {
    const h = harness();
    await h.session.open();
    for (const k of Object.keys(h.log[0].body)) assert.match(k, /^bs-[a-z-]+$/);
  });
});

describe('what ships', () => {
  it('keeps the demo key empty in the repo', () => {
    assert.match(html, /var DEMO_PK\s+= '';/);
    assert.ok(!/sorb_pk_[A-Za-z0-9]{8}/.test(html));
  });
  it('no shared preview, no name in a URL, no beta link; disclaimer unchanged', () => {
    assert.ok(!html.includes('DEMO_PREVIEW_ID'));
    assert.ok(!html.includes('?exclude='));
    assert.ok(!html.includes('Join the beta'));
    assert.ok(html.includes('Works with Figma. Not affiliated with, or endorsed by, Figma. Figma is a trademark of Figma, Inc.'));
  });
  it('packaging writes a publishable key and refuses anything else', async () => {
    const { injectDemoKey } = await import('../scripts/demo-key.mjs');
    assert.match(injectDemoKey(html, 'sorb_pk_demo123'), /var DEMO_PK\s+= 'sorb_pk_demo123';/);
    for (const bad of ['sorb_sk_x', "sorb_pk_'+alert(1)+'", '']) assert.throws(() => injectDemoKey(html, bad));
  });
});

describe('an edit made while the store is opening', () => {
  it('is sent as soon as the preview exists', async () => {
    let answer;
    const log = [];
    const session = L.createDemoSession({
      request(method, path, body) {
        log.push({ method, body: body && JSON.parse(body) });
        if (method === 'POST') return new Promise((resolve) => { answer = resolve; });
        return Promise.resolve({ status: 200, body: {} });
      },
      setTimeout: () => 1, clearTimeout() {}, onChange() {}, open() {},
    });
    const opening = session.open();
    await flush();
    session.edit('bs-primary', '#f26722');
    answer({ status: 200, body: { id: 'p1' } });
    await opening;
    assert.deepEqual(log.map((r) => r.method), ['POST', 'PUT']);
    assert.equal(log[1].body['bs-primary'], '#f26722');
    assert.equal(session.state.sent, L.demoPreviewBody(session.state.tokens));
  });
});
