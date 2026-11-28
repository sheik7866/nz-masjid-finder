// Tests for the shared-data sync engine (verification.js):
// Supabase-wins merge, offline queueing, confirm/report/adminUpdate/adminDelete,
// and that RLS policies are never bypassed. Supabase is mocked with a fake fetch.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

function makeEnv(fetchImpl, opts) {
  opts = opts || {};
  const store = new Map();
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const listeners = {};
  const document = {
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
    dispatchEvent: (e) => { (listeners[e.type] || []).forEach((f) => { try { f(e); } catch (err) {} }); },
    visibilityState: 'visible',
  };
  class FakeEvent {
    constructor(type, init) { this.type = type; this.detail = (init && init.detail) || {}; }
  }
  const sandbox = {
    localStorage, document, CustomEvent: FakeEvent,
    navigator: { onLine: true }, setTimeout: (f) => 0, setInterval: () => 0,
    clearTimeout: () => {}, console, Date, JSON, Math, Promise, Array, Object, String, Number,
    fetch: fetchImpl || (() => Promise.reject(new Error('offline'))),
  };
  sandbox.window = sandbox;
sandbox.window.addEventListener = () => {};
  sandbox.NZ_CONFIG = opts.noSupabase
    ? { supabaseUrl: '', supabaseAnonKey: '' }
    : { supabaseUrl: 'https://fake.supabase.co', supabaseAnonKey: 'fake-anon-key' };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/config.js'), 'utf8'), sandbox, { filename: 'config.js' });
  // the app's config.js overwrites NZ_CONFIG: pin the harness values AFTER it
  sandbox.NZ_CONFIG = opts.noSupabase
    ? { supabaseUrl: '', supabaseAnonKey: '' }
    : { supabaseUrl: 'https://fake.supabase.co', supabaseAnonKey: 'fake-anon-key' };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/supabase.js'), 'utf8'), sandbox, { filename: 'supabase.js' });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/verification.js'), 'utf8'), sandbox, { filename: 'verification.js' });
  return { sandbox, V: sandbox.NZVerification, SB: sandbox.NZSupabase, store };
}

const pending = [];
const ok = (name, fn) => { pending.push({ name, fn }); };
const asyncOk = (name, fn) => { pending.push({ name, fn, async: true }); };

const ID = 'synctest/node-1';

const reply = (body) => Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify(body) });

// ---------------------------------------------------------------- no supabase: honest local-only
asyncOk('without Supabase configured, writes queue honestly and never claim to sync', async () => {
  const { V } = makeEnv(null, { noSupabase: true });
  const sync = await V.sync();
  assert.strictEqual(sync.mode, 'local');
  assert.strictEqual(V.backend, 'local');
  const res = await V.confirm(ID, { by: 'Ahmed' });
  assert.strictEqual(res.stored, 'queued');
  assert.strictEqual(res.reason, 'no-supabase');
  assert.strictEqual(V.queues().verifications, 1);
  assert.strictEqual(V.get(ID), null, 'queued writes are NOT visible until server accepts them');
});

// ---------------------------------------------------------------- sync loads shared rows; server wins
asyncOk('sync() loads verifications AND approved submissions', async () => {
  const server = { [ID]: { id: ID, status: 'verified', verified_by: 'Server', updated_at: '2026-01-02T00:00:00Z' } };
  const approvedRows = [
    { id: 'uuid-1', name: 'Approved Mosque', type: 'masjid', status: 'approved', city: 'Hamilton', lat: -37.78, lon: 175.28 },
    { id: 'uuid-2', name: 'Approved Halal', type: 'halal', status: 'approved', city: 'Auckland', lat: -36.85, lon: 174.76 },
  ];
  const { V } = makeEnv((url, opts) => {
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([server[ID]]) });
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify(approvedRows) });
    return Promise.reject(new Error('unexpected ' + url));
  });
  const r = await V.sync();
  assert.strictEqual(r.mode, 'supabase');
  assert.strictEqual(V.get(ID).verified_by, 'Server');
  assert.strictEqual(Object.keys(V.getAll()).length, 1, 'cache holds exactly the server set');
  assert.strictEqual(V.getAll()[ID].verified_by, 'Server');
  assert.strictEqual(V.approvedSubmissions().length, 2, 'approved submissions are cached');
  assert.strictEqual(V.approvedSubmissions()[0].status, 'approved');
  // resilience: a locally cached row the server has deleted must not come back
  const { V: V2 } = makeEnv((url) => {
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V2.sync();
  assert.strictEqual(V2.get(ID), null, 'deleted-on-server row is gone everywhere');
});

// ---------------------------------------------------------------- confirm goes to the server; visible immediately
ok('confirm() writes to Supabase and caches only the server-accepted row', async () => {
  const calls = [];
  const { V } = makeEnv((url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if ((opts.method || 'GET') === 'POST' && url.includes('/verifications')) {
      return Promise.resolve({ ok: true, status: 201, text: () => JSON.stringify('') });
    }
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  const res = await V.confirm(ID, { by: 'Ahmed', source: 'https://x.org', jummah: '1:15pm' });
  assert.strictEqual(res.stored, 'supabase');
  assert.strictEqual(V.get(ID).verified_by, 'Ahmed');
  const post = calls.find((c) => (c.opts.method || '') === 'POST' && c.url.includes('/verifications'));
  const body = JSON.parse(post.opts.body);
  assert.strictEqual(body.status, 'verified');
  assert.strictEqual(body.verified_by, 'Ahmed');
  assert.strictEqual(body.jummah_times, '1:15pm');
});

// ---------------------------------------------------------------- 409 on INSERT: report vs confirm
ok('a report on an existing row goes through report_verification(), not an UPDATE', async () => {
  const seen = [];
  const rpcBodies = [];
  const { V } = makeEnv((url, opts) => {
    seen.push({ url, method: opts.method });
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/rest/v1/rpc/report_verification')) {
      rpcBodies.push(JSON.parse(opts.body));
      return Promise.resolve({ ok: true, status: 204, text: () => JSON.stringify('') });
    }
    if (opts.method === 'POST') return Promise.resolve({ ok: false, status: 409, text: () => JSON.stringify({ code: '23505', message: 'duplicate' }) });
    if (opts.method === 'PATCH') return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify('') });
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  const res = await V.report(ID, { by: 'Sara', kind: 'moved', note: 'moved away' });
  assert.strictEqual(res.stored, 'supabase');
  assert.strictEqual(res.via, 'report');
  assert.strictEqual(rpcBodies.length, 1, 'the report function was called');
  assert.deepStrictEqual(rpcBodies[0], { p_id: ID, p_by: 'Sara', p_kind: 'moved', p_note: 'moved away' });
  assert.ok(!seen.some((c) => c.method === 'PATCH'), 'anon must never PATCH the table');
});

ok('a confirmation on an existing row still uses the admin UPDATE path', async () => {
  const seen = [];
  const { V } = makeEnv((url, opts) => {
    seen.push({ url, method: opts.method });
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (opts.method === 'POST') return Promise.resolve({ ok: false, status: 409, text: () => JSON.stringify({ code: '23505', message: 'duplicate' }) });
    if (opts.method === 'PATCH') return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify('') });
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  const res = await V.confirm(ID, { by: 'Ahmed' });
  assert.strictEqual(res.via, 'update');
  assert.ok(seen.some((c) => c.method === 'PATCH' && c.url.includes('id=eq.' + encodeURIComponent(ID))));
  assert.ok(!seen.some((c) => String(c.url).includes('/rpc/')), 'a verification is not routed to the report function');
});

// ---------------------------------------------------------------- offline: queued, not shown, flushed later
ok('offline writes queue invisibly and flush on the next sync', async () => {
  let online = true;
  const posted = [];
  const serverRows = {};
  const { sandbox, V } = makeEnv((url, opts) => {
    if (!online) return Promise.reject(new Error('network down'));
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify(Object.keys(serverRows).map((k) => serverRows[k])) });
    if (opts.method === 'POST' && url.includes('/verifications')) {
      const row = JSON.parse(opts.body);
      posted.push(row);
      serverRows[row.id] = Object.assign({}, row);   // the server now holds it
      return Promise.resolve({ ok: true, status: 201, text: () => JSON.stringify('') });
    }
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  sandbox.navigator.onLine = false;
  online = false;
  const res = await V.confirm(ID, { by: 'Ahmed' });
  assert.strictEqual(res.stored, 'queued');
  assert.strictEqual(V.get(ID), null, 'not visible while unconfirmed by the server');
  sandbox.navigator.onLine = true;
  online = true;
  const s2 = await V.sync();
  assert.strictEqual(s2.mode, 'supabase');
  assert.strictEqual(posted.length, 1);
  assert.strictEqual(posted[0].verified_by, 'Ahmed');
  assert.strictEqual(V.get(ID) && V.get(ID).verified_by, 'Ahmed', 'flushed row is cached from the server');
});

// ---------------------------------------------------------------- realtime push triggers a fresh sync
ok('subscribe() opens the realtime socket and joins both tables', async () => {
  const opened = [];
  const sockets = [];
  function FakeSock() { this.readyState = 1; this.sent = []; }
  FakeSock.prototype.send = function (m) { this.sent.push(JSON.parse(m)); };
  const sandboxWebSocket = function (urlStr) {
    opened.push(urlStr);
    const s = new FakeSock();
    sockets.push(s);
    setTimeout(() => { if (s.onopen) s.onopen(); }, 0);
    return s;
  };
  const { sandbox, V } = makeEnv((url) => {
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    return Promise.reject(new Error('unexpected ' + url));
  });
  sandbox.WebSocket = sandboxWebSocket;
  const ok1 = await V.subscribe(['verifications', 'submissions']);
  assert.strictEqual(ok1, true, 'subscribe resolved true');
  assert.strictEqual(opened.length, 1, 'one websocket opened');
  assert.ok(/\/realtime\/v1\/websocket\?apikey=/.test(opened[0]), 'realtime endpoint used');
  const topics = sockets[0].sent.filter((m) => m.event === 'phx_join').map((m) => m.topic);
  assert.deepStrictEqual(topics.sort(), ['realtime:submissions', 'realtime:verifications'], 'joined both tables');
  const joins = sockets[0].sent.filter((m) => m.event === 'phx_join');
  joins.forEach((j) => {
    assert.strictEqual(j.payload.config.postgres_changes[0].table, j.topic.replace('realtime:', ''));
  });
});

ok('a Realtime postgres_changes event triggers a fresh sync', async () => {
  let selects = 0;
  const server = [{ id: ID, status: 'verified', verified_by: 'Other device', updated_at: '2026-01-03T00:00:00Z' }];
  const { sandbox, V } = makeEnv((url) => {
    if (url.includes('/verifications?select=')) {
      selects += 1;
      return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify(server) });
    }
    return Promise.reject(new Error('unexpected'));
  });
  await V.sync();
  assert.strictEqual(selects, 1);
  assert.strictEqual(V.approvedSubmissions().length, 0, 'no approved rows yet');
  // the production nz:data listener is registered on DOMContentLoaded; replicate it here
  sandbox.document.addEventListener('nz:data', () => V.sync().catch(() => {}));
  sandbox.document.dispatchEvent(new sandbox.CustomEvent('nz:data', { detail: { table: 'verifications' } }));
  await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(selects >= 2, 'sync re-ran after realtime event (selects=' + selects + ')');
  assert.strictEqual(V.get(ID).verified_by, 'Other device');
});

// ---------------------------------------------------------------- admin paths use signed-in token, never queued
ok('adminUpdate/adminDelete go through is_admin() and never queue offline', async () => {
  const calls = [];
  const { V } = makeEnv((url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body });
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (opts.method === 'PATCH' || opts.method === 'DELETE') return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify('') });
    return Promise.reject(new Error('unexpected ' + url + ' ' + opts.method));
  });
  await V.sync();
  await V.adminUpdate(ID, { status: 'closed' });
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.includes('verifications')), 'admin PATCH used');
  await V.adminDelete(ID);
  assert.ok(calls.some((c) => c.method === 'DELETE'), 'admin DELETE used');
  assert.ok(V.get(ID) == null, 'deleted row leaves the cache');
});

// ---------------------------------------------------------------- undo
asyncOk('undo refuses to remove a shared row without a signed-in admin', async () => {
  const { V } = makeEnv(() => Promise.reject(new Error('undo must not call the network when signed out')));
  await assert.rejects(() => V.undo(ID), /signed-in admin/i);
});

asyncOk('undo deletes the shared row, clears the cache and asks for the deleted row back', async () => {
  const calls = [];
  const { V, SB } = makeEnv((url, opts) => {
    calls.push({ url, method: opts.method, prefer: opts.headers.Prefer });
    if (url.includes('/auth/v1/token')) {
      return Promise.resolve({
        ok: true, status: 200,
        text: () => JSON.stringify({ access_token: 'tok', refresh_token: 'r' }),
        json: () => Promise.resolve({ access_token: 'tok', refresh_token: 'r' }),
      });
    }
    if (url.includes('/verifications?select=')) {
      return Promise.resolve({
        ok: true, status: 200,
        text: () => JSON.stringify([{ id: ID, status: 'verified', verified_by: 'Admin', jummah_times: '1.30 pm', updated_at: '2026-01-02T00:00:00Z' }]),
      });
    }
    if (url.includes('/submissions') && url.includes('status=eq.approved')) {
      return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    }
    if (opts.method === 'DELETE') return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([{ id: ID }]) });
    return Promise.reject(new Error('unexpected ' + url + ' ' + opts.method));
  });
  await SB.signIn('admin@nz.nz', 'secret');
  await V.sync();
  assert.ok(V.get(ID), 'row is cached before the undo');
  await V.undo(ID);
  assert.strictEqual(V.get(ID), null, 'row removed from the cache');
  const del = calls.find((c) => c.method === 'DELETE');
  assert.ok(del && del.url.includes('id=eq.' + encodeURIComponent(ID)), 'DELETE by id');
  assert.ok(del.prefer.includes('return=representation'), 'asks for the deleted row to detect a silent no-op');
});

// ---------------------------------------------------------------- submissions share, never hide locally
ok('submitMasjid goes to the shared queue; offline only as a retry queue', async () => {
  const posted = [];
  const { sandbox, V } = makeEnv((url, opts) => {
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    if (url.includes('/submissions')) {
      posted.push(JSON.parse(opts.body));
      assert.ok(!opts.body.includes('"status"'), 'client must not send status');
      return Promise.resolve({ ok: true, status: 201, text: () => JSON.stringify('') });
    }
    return Promise.reject(new Error('unexpected'));
  });
  await V.sync();
  const res = await V.submitMasjid({ name: 'Test Masjid X', city: 'Hamilton', type: 'masjid' });
  assert.strictEqual(res.stored, 'supabase');
  assert.strictEqual(posted[0].name, 'Test Masjid X');
  assert.strictEqual(V.localSubmissions().length, 0, 'no shadow local list when shared');
  // the new row appears for every device only after admin approval — simulate it
  const { V: Vb } = makeEnv((url) => {
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([{ id: 'uuid-x', name: 'Test Masjid X', type: 'masjid', status: 'approved', city: 'Hamilton', lat: -37.78, lon: 175.28 }]) });
    if (url.includes('/verifications?select=')) return Promise.resolve({ ok: true, status: 200, text: () => JSON.stringify([]) });
    return Promise.reject(new Error('unexpected ' + url));
  });
  await Vb.sync();
  assert.strictEqual(Vb.approvedSubmissions().length, 1, 'a second device sees the approved row');
  assert.strictEqual(Vb.approvedSubmissions()[0].name, 'Test Masjid X');
  sandbox.navigator.onLine = false;
  const off = await V.submitMasjid({ name: 'Offline Masjid', city: 'Nelson', type: 'masjid' });
  assert.strictEqual(off.stored, 'queued');
  assert.strictEqual(V.localSubmissions().length, 1, 'offline rows visible only as pending retry');
  sandbox.navigator.onLine = true;
});

asyncOk('only an admin is offered Confirm on a listing that is already stored', async () => {
  const local = makeEnv(null, { noSupabase: true });
  assert.strictEqual(local.V.canChangeExisting(), true, 'local-only mode has nothing shared to protect');

  const session = { access_token: 'header.eyJ9.sig', user: { app_metadata: { role: 'admin' } } };
  const env = makeEnv((url) => {
    if (url.includes('/auth/v1/token')) {
      return Promise.resolve({
        ok: true, status: 200,
        text: () => JSON.stringify(session),
        json: () => Promise.resolve(session),
      });
    }
    return Promise.reject(new Error('unexpected ' + url));
  });
  assert.strictEqual(env.V.canChangeExisting(), false, 'a visitor gets no Confirm button');
  await env.SB.signIn('admin@example.org', 'secret');
  assert.strictEqual(env.V.canChangeExisting(), true, 'an admin can re-confirm');
});

// ---------------------------------------------------------------- halal evidence
asyncOk('accepted halal evidence is cached; a failing evidence read keeps the last good set', async () => {
  let evidenceOk = true;
  const evidenceRows = [
    { id: 'ev-1', listing_id: 'node/1', kind: 'certificate', certifier: 'FIANZ', status: 'accepted', reviewed_at: '2026-01-02T00:00:00Z' },
  ];
  const { V } = makeEnv((url) => {
    if (url.includes('/verifications?select=')) return reply([]);
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return reply([]);
    if (url.includes('/halal_evidence')) {
      if (!evidenceOk) return Promise.reject(new Error('evidence endpoint down'));
      return reply(evidenceRows);
    }
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  assert.strictEqual(V.halalEvidence().length, 1, 'accepted evidence reaches the app');
  evidenceOk = false;
  const r = await V.sync();
  assert.strictEqual(r.mode, 'supabase', 'an evidence outage does not fail the whole sync');
  assert.strictEqual(V.halalEvidence().length, 1, 'the last good accepted evidence is kept');
});

asyncOk('halal evidence is sent as pending and never shown as accepted before review', async () => {
  let posted = null;
  const { V } = makeEnv((url, opts) => {
    if (url.includes('/verifications?select=')) return reply([]);
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return reply([]);
    if (url.includes('/halal_evidence') && (opts.method || 'GET') === 'POST') {
      posted = JSON.parse(opts.body);
      return Promise.resolve({ ok: true, status: 201, text: () => JSON.stringify('') });
    }
    if (url.includes('/halal_evidence')) return reply([]);
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  const res = await V.submitHalalEvidence({
    listing_id: 'node/1', listing_name: 'Test Kitchen', kind: 'certificate',
    certifier: 'FIANZ', status: 'accepted',
  });
  assert.strictEqual(res.stored, 'supabase');
  assert.ok(!('status' in posted), 'the client never sends a status');
  assert.strictEqual(posted.certifier, 'FIANZ');
  assert.strictEqual(V.halalEvidence().length, 0, 'a submission alone changes no badge');
});

asyncOk('a missing evidence table is reported as a setup step, not a silent failure', async () => {
  const { V } = makeEnv((url) => {
    if (url.includes('/verifications?select=')) return reply([]);
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return reply([]);
    if (url.includes('/halal_evidence') && url.includes('status=eq.accepted')) return reply([]);
    if (url.includes('/halal_evidence')) {
      return Promise.resolve({
        ok: false, status: 404,
        text: () => JSON.stringify({ code: 'PGRST205', message: "Could not find the table 'public.halal_evidence' in the schema cache" }),
      });
    }
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  await assert.rejects(
    () => V.submitHalalEvidence({ listing_id: 'node/1', listing_name: 'X', kind: 'owner', owner_name: 'A' }),
    /Run supabase\/schema\.sql/,
  );
});

asyncOk('adminHalalEvidence PATCHes with the reviewer and refresh the accepted cache', async () => {
  let patch = null;
  const { V } = makeEnv((url, opts) => {
    if (url.includes('/verifications?select=')) return reply([]);
    if (url.includes('/submissions') && url.includes('status=eq.approved')) return reply([]);
    if (url.includes('/halal_evidence') && opts.method === 'PATCH') {
      patch = JSON.parse(opts.body);
      return reply('');
    }
    if (url.includes('/halal_evidence')) {
      return reply([{ id: 'ev-1', listing_id: 'node/1', kind: 'certificate', certifier: 'FIANZ', status: 'accepted', reviewed_by: 'admin@nz.nz' }]);
    }
    return Promise.reject(new Error('unexpected ' + url));
  });
  await V.sync();
  assert.strictEqual(V.halalEvidence().length, 1);
  await V.adminHalalEvidence('ev-1', { status: 'rejected', reviewed_by: 'admin@nz.nz', reviewed_at: new Date().toISOString() });
  assert.strictEqual(patch.status, 'rejected');
  assert.strictEqual(patch.reviewed_by, 'admin@nz.nz');
  assert.strictEqual(V.halalEvidence().length, 0, 'revoked evidence leaves the accepted cache');
});

(async () => {
  let good = 0;
  for (const t of pending) {
    try {
      await t.fn();
      good += 1;
      console.log('  ✓', t.name);
    } catch (e) {
      console.error('  ✗', t.name, '—', e.message);
      if (e.stack) console.error(e.stack.split('\n').slice(1, 6).join('\n'));
      process.exitCode = 1;
    }
  }
  console.log(`\n${good} checks passed (${pending.length} total)`);
})();
