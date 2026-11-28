// Regression tests for the verify hooks in app.js.
//
// The hooks live in a second IIFE, separate from the closure that owns
// updateBackendBadge(). Loading the real script in a VM and firing the events
// it listens for catches a helper that is out of scope (the original crash was
// "ReferenceError: updateBackendBadge is not defined" on every sync) and an
// Undo button wired to a method the store does not expose.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function makeApp(store) {
  const listeners = {};
  const els = {};
  const node = () => ({
    hidden: false, style: {}, textContent: '', innerHTML: '', value: '', dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, getAttribute() { return null; },
    addEventListener(type, fn) {
      this._l = this._l || {};
      (this._l[type] = this._l[type] || []).push(fn);
    },
    appendChild() {}, focus() {},
    querySelector() { return null; }, querySelectorAll() { return []; },
  });
  const document = {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener() {},
    querySelectorAll() { return []; },
    getElementById(id) { return (els[id] = els[id] || node()); },
    createElement() { return node(); },
    body: { appendChild() {}, textContent: '' },
    documentElement: {},
    visibilityState: 'visible',
    readyState: 'complete',
    dispatchEvent(ev) { (listeners[ev.type] || []).slice().forEach((fn) => fn(ev)); },
  };
  const layer = () => ({
    addTo() { return this; }, clearLayers() {},
  });
  const V = {
    undoCalls: [],
    confirmed: [],
    isVerifying: () => false,
    setVerifying() {},
    stats: () => ({ verified: 1, flagged: 0 }),
    syncState: () => ({ backend: 'supabase', shared: 3, queued: 0, realtime: false }),
    decorate: (m) => m,
    sync: async () => ({ mode: 'supabase' }),
    subscribe: async () => false,
    exportJson: () => ({ records: [] }),
    clearAll() {},
    confirm: async (id) => { V.confirmed.push(id); return { stored: 'supabase' }; },
    report: async () => ({}),
    async undo(id) { V.undoCalls.push(id); },
  };
  // A test can swap in a store that rejects or queues a write.
  if (store) Object.assign(V, store);
  const sandbox = {
    document,
    navigator: { onLine: true },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console, Date, JSON, Math, Promise, Array, Object, String, Number,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    location: { hash: '' }, history: { replaceState() {} }, alert() {}, CSS: { escape: (s) => s },
    CustomEvent: function (type, init) { this.type = type; this.detail = (init && init.detail) || {}; },
    FormData: class { entries() { return [['by', 'Tester'], ['source', 'https://example.org'], ['jummah', '1:15pm']][Symbol.iterator](); } },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ masjids: [], meta: {} }) }),
    L: {
      map: () => ({ setView() { return this; }, invalidateSize() {}, flyTo() {} }),
      tileLayer: () => ({ addTo() {} }),
      layerGroup: layer,
      latLngBounds: () => ({}),
      divIcon: () => ({}),
      marker: () => ({ bindPopup() { return this; }, on() { return this; }, addTo() { return this; } }),
      circleMarker: () => ({ addTo() { return this; }, bindPopup() { return this; } }),
    },
    NZVerification: V,
  };
  sandbox.window = sandbox;
  sandbox.window.addEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8'), sandbox, { filename: 'app.js' });
  return { sandbox, els, V };
}

const pending = [];
const ok = (name, fn) => { pending.push({ name, fn }); };

ok('a sync refresh updates the badge instead of crashing on an out-of-scope helper', async () => {
  const { sandbox, els, V } = makeApp();
  const App = sandbox.NZApp;
  let renders = 0;
  App.renderMasjidList = () => { renders += 1; };
  sandbox.document.dispatchEvent(new sandbox.CustomEvent('DOMContentLoaded'));
  await flush();
  await flush();
  App.masjids = [{ id: 'node/1', name: 'Test Masjid', lat: -36.8, lon: 174.7, address: { formatted: '1 Test Rd' }, kind: 'mosque' }];
  const before = renders;
  assert.doesNotThrow(() => sandbox.document.dispatchEvent(new sandbox.CustomEvent('nz:masjids-changed')));
  assert.ok(renders > before, 'the list re-rendered after the sync event');
  assert.strictEqual(els.backendState.textContent, '· shared: 3 record(s)', 'badge text was written');
});

ok('Undo calls the shared store instead of a missing method', async () => {
  const { sandbox, els, V } = makeApp();
  const App = sandbox.NZApp;
  let renders = 0;
  App.renderMasjidList = () => { renders += 1; };
  sandbox.document.dispatchEvent(new sandbox.CustomEvent('DOMContentLoaded'));
  await flush();
  await flush();
  App.masjids = [{ id: 'node/1', name: 'Test Masjid', lat: -36.8, lon: 174.7, address: { formatted: '1 Test Rd' }, kind: 'mosque' }];
  const clicks = els.mList._l.click || [];
  assert.ok(clicks.length > 0, 'the verify hooks registered their click handler');
  for (const fn of clicks) {
    await fn({ target: { closest: (sel) => (sel === '[data-act]' ? { dataset: { id: 'node/1', act: 'undo' } } : null) }, stopPropagation() {} });
  }
  assert.deepStrictEqual(V.undoCalls, ['node/1'], 'undo reached the store');
  assert.ok(renders > 0, 'the card was re-rendered after the undo');
});

ok('saving a confirmation re-renders through the shared badge updater', async () => {
  const { sandbox, els, V } = makeApp();
  const App = sandbox.NZApp;
  let renders = 0;
  App.renderMasjidList = () => { renders += 1; };
  sandbox.document.dispatchEvent(new sandbox.CustomEvent('DOMContentLoaded'));
  await flush();
  await flush();
  App.masjids = [{ id: 'node/1', name: 'Test Masjid', lat: -36.8, lon: 174.7, address: { formatted: '1 Test Rd' }, kind: 'mosque' }];
  const submits = els.mList._l.submit || [];
  assert.ok(submits.length > 0, 'the verify hooks registered their submit handler');
  for (const fn of submits) {
    await fn({
      target: { closest: () => ({ dataset: { id: 'node/1', form: 'confirm' }, querySelector: () => null }) },
      preventDefault() {},
    });
  }
  assert.deepStrictEqual(V.confirmed, ['node/1'], 'confirmation reached the store');
  assert.ok(renders > 0, 'the card re-rendered without a ReferenceError');
});

ok('a failed or queued verification is never announced as saved', async () => {
  const submit = async (store) => {
    const { sandbox, els } = makeApp(store);
    const App = sandbox.NZApp;
    App.renderMasjidList = () => {};
    sandbox.document.dispatchEvent(new sandbox.CustomEvent('DOMContentLoaded'));
    await flush();
    await flush();
    App.masjids = [{ id: 'node/1', name: 'Test Masjid', lat: -36.8, lon: 174.7, address: { formatted: '1 Test Rd' }, kind: 'mosque' }];
    for (const fn of els.mList._l.submit || []) {
      await fn({
        target: { closest: () => ({ dataset: { id: 'node/1', form: 'confirm' }, querySelector: () => null }) },
        preventDefault() {},
      });
    }
    return els.toast.textContent;
  };

  // The old handler toasted “✓ Verified and saved” before the write was even
  // sent, so a rejected write told the volunteer their work had counted.
  const failed = await submit({ confirm: async () => { throw new Error('JWT expired'); } });
  assert.ok(/^Not saved/.test(failed), 'a rejected write says so: ' + failed);
  assert.ok(/JWT expired/.test(failed), 'and keeps the reason: ' + failed);
  assert.ok(!/Verified/.test(failed), 'it never claims the listing was verified');

  const queued = await submit({ confirm: async () => ({ stored: 'queued' }) });
  assert.ok(/will sync when you are back online/.test(queued), 'an offline write is reported as queued: ' + queued);
  assert.ok(!/✓ Verified and saved/.test(queued), 'not as saved for everyone');
});

ok('the walkthrough is modal, keyboard dismissible and replayable', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const tour = fs.readFileSync(path.join(__dirname, '../public/tour.js'), 'utf8');
  assert.ok(/tour\.js\?v=\d+/.test(html), 'tour.js is loaded, with a cache-busting version');
  assert.ok(/id="tourBtn"/.test(html), 'the “How it works” replay link is in the panel');
  assert.ok(tour.includes("'dialog'") && tour.includes('aria-modal'), 'the overlay is announced as a modal dialog');
  assert.ok(tour.includes('Escape') && tour.includes('ArrowRight'), 'Esc closes it and the arrows step through');
  assert.ok(tour.includes("localStorage.setItem(KEY, '1')"), 'the seen-once flag is persisted');
  assert.ok(/prefers-reduced-motion/.test(fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8')), 'the spotlight honours reduced motion');
});

ok('the launch screen greets first, then gets out of the way', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '../public/styles.css'), 'utf8');
  const splash = fs.readFileSync(path.join(__dirname, '../public/splash.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const tour = fs.readFileSync(path.join(__dirname, '../public/tour.js'), 'utf8');
  assert.ok(/id="splash"/.test(html), 'the splash is in the HTML, so it paints before any script runs');
  assert.ok(/Assalāmu ʿalaykum/.test(html), 'it greets with a Muslim greeting');
  assert.ok(/splash\.js\?v=\d+/.test(html), 'its controller loads with a cache-busting version');
  assert.ok(/\.splash\.is-hidden/.test(css), 'it can be faded out');
  assert.ok(/prefers-reduced-motion/.test(css) && /\.splash-wait span/.test(css), 'the motion is opt-out for reduced-motion users');
  assert.ok(/setTimeout\(hide, MAX_MS\)/.test(splash), 'a hard stop lifts it even if boot never finishes');
  assert.ok(/localStorage/.test(splash) && /SESSION_MS/.test(splash), 'one greeting per browsing session, shared across tabs');
  assert.ok(/classList\.add\('no-splash'\)/.test(splash) && /\.no-splash \.splash/.test(css), 'a warm reload hides it before the first paint');
  assert.ok(html.indexOf('splash.js') < html.indexOf('<body>'), 'that decision runs in <head>, before the body paints');
  assert.ok(/window\.NZSplash\.hide\(\)/.test(app), 'the app lifts it once the first listings are on screen');
  assert.ok(!/Kia ora/.test(tour), 'the walkthrough no longer opens with “Kia ora”');
  assert.ok(/Assalāmu/.test(tour), 'the walkthrough opens with a Muslim greeting');
  assert.ok(/id=\s*'splash'|getElementById\('splash'\)/.test(tour), 'the walkthrough waits for it to lift');
});

ok('a second tab in the same session never sees the launch screen', () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/splash.js'), 'utf8');
  const storage = {}; // one browser profile: localStorage is shared by every tab
  const boot = (now) => {
    const classes = new Set();
    const listeners = {};
    const splash = {
      hidden: false,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
      setAttribute() {},
      getAttribute() { return null; },
    };
    const sandbox = {
      document: {
        documentElement: { classList: { add: (c) => classes.add(c), contains: (c) => classes.has(c) } },
        getElementById: () => splash,
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
      },
      localStorage: {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
        setItem: (k, v) => { storage[k] = String(v); },
      },
      setTimeout: () => 0,
      Date: { now: () => now },
      console,
    };
    sandbox.window = sandbox;
    vm.runInNewContext(src, sandbox);
    (listeners.DOMContentLoaded || []).forEach((fn) => fn());
    return { skipped: classes.has('no-splash'), splash, api: sandbox.NZSplash };
  };
  const t0 = 1795000000000;
  const MIN = 60 * 1000;

  const first = boot(t0);
  assert.strictEqual(first.skipped, false, 'the first load of a session greets');
  assert.strictEqual(typeof first.api.hide, 'function', 'and app.js can lift it');

  const secondTab = boot(t0 + 1 * MIN);
  assert.strictEqual(secondTab.skipped, true, 'a second tab in the same session is greeted silently');
  assert.strictEqual(secondTab.splash.hidden, true, 'and the greeting is out of the document for it');
  assert.doesNotThrow(() => secondTab.api.hide(), 'a no-op lift is not an error');

  const reload = boot(t0 + 5 * MIN);
  assert.strictEqual(reload.skipped, true, 'a reload stays inside the same session');

  const nextSession = boot(t0 + 36 * MIN); // 31 quiet minutes after the reload above
  assert.strictEqual(nextSession.skipped, false, 'after 30 quiet minutes the next session greets again');
});

ok('the walkthrough switches to the Prayer screen before the tab-bar step', () => {
  const tour = fs.readFileSync(path.join(__dirname, '../public/tour.js'), 'utf8');
  const prayer = tour.indexOf("tab: 'prayer'");
  const tabbar = tour.indexOf("target: '.tabbar'");
  assert.ok(prayer > 0, 'a step names the Prayer tab');
  assert.ok(tabbar > 0 && prayer < tabbar, 'the Prayer step comes before the tab-bar step');
  assert.ok(/#pTimes li\.next/.test(tour), 'the Prayer step points at the row of the prayer still to come');
  assert.ok(/NZApp\.showTab/.test(tour), 'the step drives the app’s own tab switcher');
  assert.ok(/if \(step\.tab && currentTab\(\) !== step\.tab\) goTab\(step\.tab\)/.test(tour), 'the switch happens when the step is entered');
  assert.ok(/startTab/.test(tour) && /goTab\(startTab\)/.test(tour), 'leaving the tour returns to the tab the visitor came from');
});

ok('a visitor is not offered Confirm on a listing only an admin can change', () => {
  const { sandbox } = makeApp({ canChangeExisting: () => false });
  const m = {
    id: 'node/9', name: 'Flagged Masjid', lat: -36.8, lon: 174.7,
    address: { formatted: '9 Test Rd' }, kind: 'mosque',
    verification: { status: 'moved', reported_by: 'Amina', reported_at: new Date().toISOString(), report_note: 'Moved two streets over' },
  };
  const html = sandbox.NZMapExtra.verifySection(m);
  assert.ok(!/data-act="confirm"/.test(html), 'no Confirm button on a stored listing: ' + html);
  assert.ok(/Already reported — awaiting review/.test(html), 'the queue state is explained');
  assert.ok(/Moved two streets over/.test(html), 'the existing report is still shown');
  assert.ok(/data-act="report"/.test(html), 'the visitor can still report');
});

ok('an admin still gets Confirm on a listing that is already stored', () => {
  const { sandbox } = makeApp({ canChangeExisting: () => true });
  const m = {
    id: 'node/9', name: 'Flagged Masjid', lat: -36.8, lon: 174.7,
    address: { formatted: '9 Test Rd' }, kind: 'mosque',
    verification: { status: 'moved', reported_by: 'Amina', reported_at: new Date().toISOString() },
  };
  const html = sandbox.NZMapExtra.verifySection(m);
  assert.ok(/data-act="confirm"/.test(html), 'an admin can re-confirm: ' + html);
  assert.ok(!/awaiting review/.test(html), 'and does not get the visitors-only message');
});

ok('home is the landing screen and its tiles open the other views', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, '../public/views.js'), 'utf8');

  assert.ok(/<section class="view" id="view-home">/.test(html), 'the home view is the visible one on load');
  assert.ok(/<section class="view" id="view-map" hidden>/.test(html), 'the map no longer lands first');
  assert.ok(/data-tab="home"/.test(html), 'the tab bar offers Home');
  assert.ok(/const TABS = \['home'/.test(app), 'home is a real tab, not just markup');
  assert.ok(/name = 'home'/.test(app), 'an unknown or empty #hash falls back to home');
  for (const go of ['map', 'halal', 'qibla', 'ramadan']) {
    assert.ok(new RegExp('data-go="' + go + '"').test(html), 'a tile opens ' + go);
  }
  assert.ok(/showTab\(b\.dataset\.go\)/.test(views), 'the tiles drive the app’s own tab switcher');
  assert.ok(/e\.detail\.tab === 'home'\) renderHome\(\)/.test(views), 'home renders itself when it is opened');
});

ok('a card never presents a calculated time as a person-confirmed one', () => {
  const { sandbox } = makeApp();
  const App = sandbox.NZApp;
  sandbox.NZPrayer = {
    computeLocal: () => ({ times: { fajr: '04:12', dhuhr: '13:08', asr: '17:05', maghrib: '20:31', isha: '21:58' } }),
  };
  const base = {
    id: 'node/1', name: 'Test Masjid', lat: -36.8, lon: 174.7, kind: 'mosque',
    address: { formatted: '1 Test Rd' }, phones: [], raw_tags: {},
  };

  const unchecked = App.masjidCard(Object.assign({}, base));
  assert.ok(/Not confirmed/.test(unchecked), 'an unchecked listing says nothing is confirmed');
  assert.ok(/Calculated here/.test(unchecked), 'its times are labelled as calculated');
  assert.ok(/04:12/.test(unchecked) && /21:58/.test(unchecked), 'and show the calculated day');
  assert.ok(!/mtag ok">Verified/.test(unchecked), 'it never claims a person checked it');

  const submitted = App.masjidCard(Object.assign({}, base, { jummah_times: '1.20pm' }));
  assert.ok(/Not checked/.test(submitted), 'a submitted but unchecked time is labelled as such');
  assert.ok(!/mtag ok">Verified/.test(submitted), 'and never as confirmed');

  const checked = App.masjidCard(Object.assign({}, base, {
    verified: true, verified_by: 'admin', verified_at: new Date().toISOString(), jummah_times: '1.20pm',
  }));
  assert.ok(/mtag ok">Verified/.test(checked), 'a verified listing is labelled confirmed');
  assert.ok(/1\.20pm/.test(checked) && /admin/.test(checked), 'with the time and who checked it');
  assert.ok(!/Not confirmed/.test(checked), 'and no longer says nothing is confirmed');
  assert.ok(/Calculated here/.test(checked), 'while the calculated times stay labelled calculated');
});

ok('the three states are distinct and a listing shows its own history', () => {
  const { sandbox } = makeApp();
  const App = sandbox.NZApp;
  const now = new Date().toISOString();
  const base = {
    id: 'node/1', name: 'Test Masjid', lat: -36.8, lon: 174.7, kind: 'mosque',
    address: { formatted: '1 Test Rd' }, phones: [], raw_tags: {},
  };

  const plain = App.masjidCard(Object.assign({}, base));
  assert.ok(/Unverified/.test(plain), 'an untouched listing reads Unverified');
  assert.ok(!/Needs review/.test(plain), 'and is not labelled reviewed');

  const flagged = App.masjidCard(Object.assign({}, base, {
    status: 'needs_review',
    verification: {
      status: 'needs_review', reported_by: 'Sam', reported_at: now, report_note: 'Phone is disconnected',
      history: [{ action: 'reported:needs_review', at: now, by: 'Sam', note: 'Phone is disconnected' }],
    },
  }));
  assert.ok(/Needs review/.test(flagged), 'a reported listing reads Needs review');
  assert.ok(!/Unverified/.test(flagged), 'and is not lumped back in with unverified');
  assert.ok(/Phone is disconnected/.test(flagged), 'the report note is shown');
  assert.ok(/Verification history \(1\)/.test(flagged), 'its history is available');

  const checked = App.masjidCard(Object.assign({}, base, {
    verified: true, status: 'verified', verified_by: 'admin', verified_at: now,
    verification: {
      status: 'verified', verified_by: 'admin', verified_at: now, source_url: 'https://example.org/times',
      history: [
        { action: 'reported:closed', at: new Date(Date.now() - 40 * 86400000).toISOString(), by: 'Sam', note: 'Was closed' },
        { action: 'verified', at: now, by: 'admin', source: 'https://example.org/times' },
      ],
    },
  }));
  assert.ok(/✓ Verified/.test(checked), 'a checked listing reads Verified');
  assert.ok(!/Needs review/.test(checked), 'and drops the review warning');
  assert.ok(/checked by admin/.test(checked), 'with who checked it');
  assert.ok(/example\.org\/times/.test(checked), 'and a link to the evidence used');
  assert.ok(/Verification history \(2\)/.test(checked), 'both events are listed');
  assert.ok(/Reported — closed or no longer exists/.test(checked), 'an earlier report stays in the history');
});

ok('halal listings use the five-step evidence ladder and never certify an OSM tag', () => {
  const { sandbox } = makeApp();
  const App = sandbox.NZApp;
  const base = {
    id: 'node/1', name: 'Test Kitchen', lat: -36.8, lon: 174.7, category: 'Restaurant',
    halal_tag: 'yes',
    sources: [{ type: 'OpenStreetMap', url: 'https://www.openstreetmap.org/node/1' }],
  };

  const claimed = App.halalCard(Object.assign({}, base));
  assert.strictEqual(App.halalState(base), 'claimed');
  assert.ok(/Halal claimed/.test(claimed), 'an OSM halal tag reads as a claim');
  assert.ok(!/Halal certified/.test(claimed), 'and never as certified');
  assert.ok(/openstreetmap\.org\/node\/1/.test(claimed), 'with a link to the OSM record');
  assert.ok(/not a certificate/.test(claimed), 'and says so in words');

  const only = App.halalCard(Object.assign({}, base, { halal_tag: 'only' }));
  assert.ok(/Halal claimed/.test(only) && /halal only/.test(only), 'a halal-only tag is still a claim');

  const certified = App.halalCard(Object.assign({}, base, {
    certification: 'FIANZ certificate 1234', certification_url: 'https://example.org/cert.pdf',
  }));
  assert.strictEqual(App.halalState(Object.assign({}, base, { certification: 'FIANZ 1234' })), 'certified');
  assert.ok(/Halal certified/.test(certified) && /FIANZ certificate 1234/.test(certified), 'a certificate is named');
  assert.ok(/example\.org\/cert\.pdf/.test(certified), 'and its evidence is linked');

  const owned = App.halalCard(Object.assign({}, base, { muslim_owned: true }));
  assert.strictEqual(App.halalState(Object.assign({}, base, { muslim_owned: true })), 'muslim_owned');
  assert.ok(/Muslim-owned/.test(owned) && /owner confirmed/i.test(owned), 'owner confirmation is its own step');

  const communitySource = [{ type: 'Community submission', url: null }];
  const communityRecord = Object.assign({}, base, { halal_tag: null, community: true, sources: communitySource });
  const community = App.halalCard(communityRecord);
  assert.strictEqual(App.halalState(communityRecord), 'community');
  assert.ok(/Community reported/.test(community), 'a member submission reads Community reported');
  assert.ok(!/Halal certified/.test(community), 'and is not dressed up as certification');

  const unverified = App.halalCard(Object.assign({}, base, { halal_tag: 'cuisine' }));
  assert.strictEqual(App.halalState(Object.assign({}, base, { halal_tag: 'cuisine' })), 'unverified');
  assert.ok(/Unverified/.test(unverified) && /status is unknown/.test(unverified), 'a cuisine-only record stays unknown');
});

ok('the halal filters cover the review groups and every shipped category', () => {
  const { sandbox } = makeApp();
  const App = sandbox.NZApp;
  const labels = App.HALAL_GROUPS.map((g) => g.label);
  for (const want of ['Restaurants', 'Takeaways', 'Butchers', 'Supermarkets & groceries', 'Bakeries']) {
    assert.ok(labels.indexOf(want) !== -1, 'a ' + want + ' filter exists');
  }
  const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/halal.json'), 'utf8'));
  doc.businesses.forEach((b) => {
    assert.notStrictEqual(App.halalGroupOf(b), 'other', b.category + ' has no filter group');
  });
  assert.ok(App.HALAL_STATES.certified && App.HALAL_STATES.muslim_owned &&
    App.HALAL_STATES.community && App.HALAL_STATES.claimed && App.HALAL_STATES.unverified,
  'all five halal states exist');

  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, '../public/views.js'), 'utf8');
  assert.ok(/id="hStatus"/.test(html), 'the panel filters by halal status');
  assert.ok(/id="hClear"/.test(html), 'the search has the same clear button as the masjid panel');
  assert.ok(/App\.halalGroupOf\(b\) !== hState\.group/.test(views), 'the category filter uses the groups');
  assert.ok(/App\.halalState\(b\) !== hState\.status/.test(views), 'the status filter uses the ladder');
  assert.ok(/App\.halalCard\(b\)/.test(views), 'both directories share one card renderer');
});

ok('certified and Muslim-owned are earned only by accepted evidence', () => {
  const { sandbox } = makeApp();
  const App = sandbox.NZApp;
  const base = {
    id: 'node/9', name: 'Test Kitchen', lat: -36.8, lon: 174.7, category: 'Butcher',
    halal_tag: 'yes',
    sources: [{ type: 'OpenStreetMap', url: 'https://www.openstreetmap.org/node/9' }],
  };
  const rows = [
    { id: 'ev-old', listing_id: 'node/9', kind: 'certificate', certifier: 'Old body', reference: 'OLD-1', status: 'accepted', reviewed_by: 'admin', reviewed_at: '2025-01-01T00:00:00Z' },
    { id: 'ev-new', listing_id: 'node/9', kind: 'certificate', certifier: 'FIANZ', reference: 'NZ-1234', evidence_url: 'https://example.org/c.pdf', status: 'accepted', reviewed_by: 'admin@nz.nz', reviewed_at: '2026-01-02T00:00:00Z' },
    { id: 'ev-owner', listing_id: 'node/9', kind: 'owner', owner_name: 'A. Rahman', role: 'Owner', status: 'accepted', reviewed_by: 'admin', reviewed_at: '2026-01-03T00:00:00Z' },
    { id: 'ev-pending', listing_id: 'node/9', kind: 'certificate', certifier: 'Pending body', status: 'pending' },
  ];

  const [certified] = App.applyHalalEvidence([base], rows);
  assert.strictEqual(App.halalState(certified), 'certified');
  assert.strictEqual(certified.certification.body, 'FIANZ');
  assert.strictEqual(certified.certification_url, 'https://example.org/c.pdf');
  const card = App.halalCard(certified);
  assert.ok(/Halal certified/.test(card), 'accepted certificate earns the certified level');
  assert.ok(/NZ-1234/.test(card), 'the certificate reference is shown');
  assert.ok(/example\.org\/c\.pdf/.test(card), 'and the evidence is linked');
  assert.ok(/checked by admin@nz\.nz/.test(card), 'with who reviewed it');
  assert.ok(!/OLD-1/.test(card), 'the newest accepted certificate wins');
  assert.ok(!/Pending body/.test(card), 'pending evidence changes nothing');

  const [owned] = App.applyHalalEvidence([base], [rows[2]]);
  assert.strictEqual(App.halalState(owned), 'muslim_owned');
  assert.ok(/A\. Rahman/.test(App.halalCard(owned)), 'accepted owner confirmation names the owner');

  const [pendingOnly] = App.applyHalalEvidence([base], [rows[3]]);
  assert.strictEqual(App.halalState(pendingOnly), 'claimed', 'an OSM tag plus pending evidence stays a claim');
  assert.strictEqual(App.applyHalalEvidence([base], [])[0], base, 'no evidence leaves the record untouched');
});

ok('each halal card offers certificate and owner evidence, reviewed before a badge changes', () => {
  const { sandbox } = makeApp();
  const App = sandbox.NZApp;
  const card = App.halalCard({
    id: 'node/9', name: 'Test Kitchen', lat: -36.8, lon: 174.7, category: 'Restaurant',
    halal_tag: 'yes', sources: [],
  });
  assert.ok(/data-hedit="node\/9"/.test(card), 'the card has the evidence control');

  const form = App.halalEvidenceForm({ id: 'node/9', name: 'Test Kitchen' });
  assert.ok(/data-halal-kind="certificate"/.test(form), 'there is a certificate form');
  assert.ok(/name="certifier" required/.test(form), 'a certificate must name its certifying body');
  assert.ok(/data-halal-kind="owner"/.test(form), 'there is an owner confirmation form');
  assert.ok(/name="owner_name" required/.test(form), 'an owner confirmation must name a person');
  assert.ok(/data-halal-id="node\/9"/.test(form), 'both forms target this listing');
  assert.ok(/nothing here becomes certified automatically/i.test(form), 'the form says a person reviews it');

  const views = fs.readFileSync(path.join(__dirname, '../public/views.js'), 'utf8');
  assert.ok(/submitHalalEvidence/.test(views), 'the form sends to the shared review queue');
  const admin = fs.readFileSync(path.join(__dirname, '../public/admin.js'), 'utf8');
  assert.ok(/data-hev-accept/.test(admin) && /adminHalalEvidence/.test(admin),
    'an admin accepts evidence before a badge changes');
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
      if (e.stack) console.error(e.stack.split('\n').slice(1, 5).join('\n'));
      process.exitCode = 1;
    }
  }
  console.log(`\n${good} checks passed (${pending.length} total)`);
})();
