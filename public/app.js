/* NZ Masjid Finder — app shell: tabs, shared state, and the Masjid map. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  function submissionToMasjid(s) {
    const lat = s.lat != null ? Number(s.lat) : null;
    const lon = s.lon != null ? Number(s.lon) : null;
    const addr = [s.address, s.city, s.postcode].filter(Boolean).join(', ') || null;
    return {
      id: 'sub/' + s.id,
      osm: null,
      name: s.name,
      alt_names: [],
      kind: 'mosque',
      denomination: null,
      address: { line1: s.address || null, suburb: null, city: s.city || null, postcode: s.postcode || null, formatted: addr },
      lat: lat, lon: lon,
      region: guessRegion(s.city) || 'New Zealand',
      phones: s.contact ? [s.contact] : null,
      email: null,
      website: s.website || null,
      facebook: null,
      wheelchair: null,
      capacity: null,
      notes: ['Community submission', s.notes].filter(Boolean).join(' — ') || null,
      opening_hours: null,
      jummah_times: null,
      prayer_times: null,
      verified: false,
      verified_by: null,
      verified_at: null,
      status: 'unverified',
      last_checked: null,
      community: true,
      submission_id: s.id,
      sources: [{ type: 'Community submission', url: null }],
      raw_tags: {},
    };
  }
  function guessRegion(city) {
    const c = (city || '').toLowerCase();
    const table = { auckland: 'Auckland', hamilton: 'Waikato', tauranga: 'Bay of Plenty', rotorua: 'Bay of Plenty', gisborne: 'Gisborne', napier: "Hawke's Bay", hastings: "Hawke's Bay", palmerston: 'Manawatu-Whanganui', wellington: 'Wellington', nelson: 'Nelson', christchurch: 'Canterbury', dunedin: 'Otago', queenstown: 'Otago', invercargill: 'Southland' };
    for (const k of Object.keys(table)) { if (c.indexOf(k) !== -1) return table[k]; }
    return null;
  }

  const App = {
    masjids: [],
    halal: [],
    meta: {},
    communityMasjids: [],
    communityHalal: [],
    communityEvents: [],
    userPos: null,
    place: { lat: -36.8485, lon: 174.7633, label: 'Auckland' },
    maps: {},          // id -> L.Map
    layers: {},        // id -> L.LayerGroup
    esc, $,
  };
  window.NZApp = App;

  // ------------------------------------------------------------ tabs
  // Home is the landing screen: one place to see the next prayer and pick a
  // section, instead of dropping a first-time visitor into the map's filters.
  const TABS = ['home', 'map', 'prayer', 'halal', 'ramadan', 'qibla'];

  function showTab(name) {
    if (!TABS.includes(name)) name = 'home';
    document.querySelectorAll('.view').forEach((v) => {
      v.hidden = v.id !== 'view-' + name;
    });
    document.querySelectorAll('.tab').forEach((t) => {
      const on = t.dataset.tab === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', String(on));
    });
    if (location.hash.slice(1) !== name) history.replaceState(null, '', '#' + name);
    // Leaflet needs a nudge when its container becomes visible
    const map = App.maps[name];
    if (map) setTimeout(() => map.invalidateSize(), 60);
    document.dispatchEvent(new CustomEvent('nz:tab', { detail: { tab: name } }));
  }
  App.showTab = showTab;

  document.querySelectorAll('.tab').forEach((t) => {
    t.addEventListener('click', () => showTab(t.dataset.tab));
  });
  window.addEventListener('hashchange', () => showTab(location.hash.slice(1) || 'home'));

  // ------------------------------------------------------------ helpers
  const KIND_LABEL = { mosque: 'Masjid', centre: 'Islamic centre', musalla: 'Musalla', other: 'Islamic place' };

  function distanceKm(a, b) {
    if (!a || !b) return null;
    const R = 6371, toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b[0] - a[0]);
    const dLon = toRad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const fmtKm = (km) => (km == null ? '' : km < 1 ? Math.round(km * 1000) + ' m' : km.toFixed(1) + ' km');
  App.distanceKm = distanceKm;

  function directionsLinks(m) {
    const label = encodeURIComponent(m.name);
    return {
      google: 'https://www.google.com/maps/dir/?api=1&destination=' + m.lat + ',' + m.lon + '&travelmode=driving',
      apple: 'https://maps.apple.com/?daddr=' + m.lat + ',' + m.lon + '&q=' + label + '&dirflg=d',
      osm: 'https://www.openstreetmap.org/directions?to=' + m.lat + '%2C' + m.lon,
    };
  }
  App.directionsLinks = directionsLinks;

  const telHref = (p) => 'tel:' + p.replace(/[^\d+]/g, '');

  function baseMap(id, center, zoom) {
    if (App.maps[id]) return App.maps[id];
    const map = L.map(id, { zoomControl: true, scrollWheelZoom: true }).setView(center || [-41.2, 172.9], zoom || 5);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    App.maps[id] = map;
    // A window resize left the map framed for the old width — half the Pacific
    // above and below NZ — until the next search. Refit to what is on screen.
    if (!App.mapResizeWired) {
      App.mapResizeWired = true;
      let t = 0;
      window.addEventListener('resize', () => {
        clearTimeout(t);
        t = setTimeout(() => {
          Object.keys(App.maps).forEach((k) => { if (App.maps[k]) App.maps[k].invalidateSize(); });
          if (App.refreshMeta) App.refreshMeta();
          const mapView = $('view-map');
          if (mapView && !mapView.hidden && App.renderMasjidList) App.renderMasjidList(true);
        }, 180);
      });
    }
    // Clusters keep overlapping pins usable when zoomed out; individual pins
    // appear once the map is close enough (or after clicking a cluster).
    App.layers[id] = (L.markerClusterGroup ? L.markerClusterGroup({
      showCoverageOnHover: false,
      spiderfyOnMaxZoom: true,
      disableClusteringAtZoom: 14,
      maxClusterRadius: 45,
      iconCreateFunction: (cluster) => {
        const n = cluster.getChildCount();
        const size = n < 10 ? 36 : n < 50 ? 42 : 48;
        return L.divIcon({
          html: '<span>' + n + '</span>',
          className: 'pin-cluster',
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
        });
      },
    }) : L.layerGroup()).addTo(map);  // plugin CDN down: show plain pins rather than no map
    return map;
  }
  App.baseMap = baseMap;

  const pin = (color) => L.divIcon({
    className: 'pin-wrap',
    html: '<span class="pin" style="background:' + color + '"></span>',
    iconSize: [22, 22], iconAnchor: [11, 22], popupAnchor: [0, -20],
  });
  App.pin = pin;

  // ------------------------------------------------------------ location
  function requestLocation() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('Geolocation unavailable'));
      navigator.geolocation.getCurrentPosition(
        (p) => {
          App.userPos = [p.coords.latitude, p.coords.longitude];
          App.place = { lat: p.coords.latitude, lon: p.coords.longitude, label: 'Your location' };
          document.dispatchEvent(new CustomEvent('nz:location', { detail: App.place }));
          resolve(App.place);
        },
        (err) => {
          // iOS gives a clearer reason than the default — surface it
          const msg = err.code === 1
            ? 'Location is blocked. On iPhone: Settings → Privacy & Security → Location Services → Safari → While Using, then reload.'
            : (err.code === 3 ? 'Location timed out. Move somewhere with a clearer view of the sky and try again.' : err.message);
          reject(new Error(msg));
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
      );
    });
  }
  App.requestLocation = requestLocation;

  // ------------------------------------------------------------ masjid map view
  // Two kinds of time appear on a listing and they must never look alike: what
  // a person confirmed against the masjid's own details, and what this device
  // calculated from the sun's position for its coordinates. The old card showed
  // a bare "Jumu'ah" line whether or not anybody had checked it.
  const CARD_PRAYERS = [['fajr', 'Fajr'], ['dhuhr', 'Dhuhr'], ['asr', 'Asr'], ['maghrib', 'Maghrib'], ['isha', 'Isha']];

  /** "today" / "3 days ago" for a verification date, in whole days. */
  const relTime = (iso) => {
    if (!iso) return '';
    const d = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    if (d <= 0) return 'today';
    if (d === 1) return 'yesterday';
    if (d < 31) return d + ' days ago';
    const mo = Math.round(d / 30);
    return mo < 12 ? mo + ' month' + (mo > 1 ? 's' : '') + ' ago' : Math.round(d / 365) + ' year(s) ago';
  };
  App.relTime = relTime;

  // The three states the store can hold. 'needs_review' is only one of them:
  // a closed, moved or out-of-date report all mean the same thing to a visitor,
  // which is "do not trust this listing until it is checked again".
  const REVIEW_LABEL = {
    needs_review: 'something is wrong', closed: 'closed or no longer exists',
    moved: 'the location has moved', outdated: 'contact details are out of date',
  };

  function stateOf(m) {
    if (m.status) return m.status;
    return m.verified ? 'verified' : 'unverified';
  }

  function historyLabel(entry) {
    const a = String((entry && entry.action) || '');
    if (a === 'verified') return 'Verified';
    if (a.indexOf('reported:') === 0) {
      const kind = a.slice(9);
      return 'Reported — ' + (REVIEW_LABEL[kind] || kind.replace(/_/g, ' '));
    }
    if (a.indexOf('sanitised:') === 0) return 'Cleaned up by a schema migration';
    return a || 'Note';
  }

  /** Every recorded change to a listing, newest first, from the store's history. */
  function historyHtml(v) {
    const hist = v && Array.isArray(v.history) ? v.history : [];
    if (!hist.length) return '';
    const items = hist.slice().reverse().map((h) => {
      const bits = [historyLabel(h)];
      if (h.by) bits.push('by ' + esc(h.by));
      if (h.at) bits.push(esc(relTime(h.at) || String(h.at).slice(0, 10)));
      const detail = h.note || h.detail || '';
      return '<li>' + bits.join(' · ') +
        (detail ? ' — “' + esc(detail) + '”' : '') +
        (h.source ? ' · <a href="' + esc(h.source) + '" target="_blank" rel="noopener">source</a>' : '') +
        '</li>';
    });
    return '<details class="vhist"><summary>Verification history (' + hist.length + ')</summary>' +
      '<ul>' + items.join('') + '</ul></details>';
  }
  App.historyHtml = historyHtml;

  function masjidTimes(m) {
    const P = window.NZPrayer;
    const v = m.verification || null;
    const status = stateOf(m);
    const rows = [];
    const submittedJummah = m.jummah_times && status !== 'verified'
      ? '<p class="mline"><span class="mtag none">Not checked</span>' +
        '<span>Jumu\u2019ah <b>' + esc(m.jummah_times) + '</b> · from a submission, not confirmed by anyone</span></p>'
      : '';

    if (status === 'verified') {
      const bits = [];
      if (m.jummah_times) bits.push('Jumu\u2019ah <b>' + esc(m.jummah_times) + '</b>');
      bits.push(m.verified_by ? 'checked by ' + esc(m.verified_by) : 'checked by a person');
      if (m.verified_at) bits.push(esc(relTime(m.verified_at)));
      if (v && v.source_url) {
        bits.push('<a href="' + esc(v.source_url) + '" target="_blank" rel="noopener">source</a>');
      }
      rows.push('<p class="mline"><span class="mtag ok">Verified</span><span>' + bits.join(' · ') + '</span></p>');
      if (m.prayer_times) {
        rows.push('<p class="mline"><span class="mtag ok">Timetable</span><span>' + esc(m.prayer_times) + '</span></p>');
      }
    } else if (status !== 'unverified') {
      const bits = [];
      if (v && v.reported_by) bits.push('by ' + esc(v.reported_by));
      if (v && v.reported_at) bits.push(esc(relTime(v.reported_at)));
      const note = v && v.report_note ? ' — “' + esc(v.report_note) + '”' : '';
      const why = REVIEW_LABEL[status] || status.replace(/_/g, ' ');
      rows.push('<p class="mline"><span class="mtag review">Reported</span><span>' +
        why.charAt(0).toUpperCase() + why.slice(1) +
        (bits.length ? ' · ' + bits.join(' · ') : ' · by a visitor') + note + '</span></p>');
    } else {
      rows.push('<p class="mline"><span class="mtag none">Not confirmed</span>' +
        '<span>No Jumu\u2019ah or jam\u0101\u2019ah time checked by a person yet.</span></p>');
    }
    // A time from a submission without a verifier is shown, but never as checked.
    if (submittedJummah) rows.push(submittedJummah);

    if (P && P.computeLocal) {
      try {
        const day = P.computeLocal(m.lat, m.lon, new Date());
        const parts = CARD_PRAYERS
          .map(([k, label]) => (day.times && day.times[k] ? label + ' ' + day.times[k] : ''))
          .filter(Boolean);
        if (parts.length) {
          rows.push('<p class="mline" title="Calculated on this device from the sun’s position for these coordinates — not the masjid’s own timetable.">' +
            '<span class="mtag calc">Calculated here</span><span>' + parts.join(' · ') + '</span></p>');
        }
      } catch (e) { /* a card must never break the list */ }
    }

    return '<div class="mtimes">' + rows.join('') + '</div>';
  }
  App.masjidTimes = masjidTimes;

  function masjidCard(m) {
    const dir = directionsLinks(m);
    const d = App.userPos ? distanceKm(App.userPos, [m.lat, m.lon]) : null;
    const phone = m.phones && m.phones[0];
    const addr = (m.address && m.address.formatted) || (m.lat.toFixed(4) + ', ' + m.lon.toFixed(4));
    return '<h3>' + esc(m.name) + '</h3>' +
      '<p class="addr">' + esc(addr) + (m.region ? ' · ' + esc(m.region) : '') + '</p>' +
      '<div class="badges">' +
        '<span class="badge kind">' + esc(KIND_LABEL[m.kind] || 'Islamic place') + '</span>' +
        (stateOf(m) === 'verified'
          ? '<span class="badge verified">✓ Verified</span>'
          : stateOf(m) === 'unverified'
            ? '<span class="badge unverified">Unverified</span>'
            : '<span class="badge flagged">⚠ Needs review</span>') +
        (d != null ? '<span class="badge dist">' + fmtKm(d) + ' away</span>' : '') +
      '</div>' +
      '<div class="actions">' +
        '<a class="mapdir" href="' + dir.google + '" target="_blank" rel="noopener">Google Maps</a>' +
        '<a href="' + dir.apple + '" target="_blank" rel="noopener">Apple Maps</a>' +
        (phone ? '<a href="' + esc(telHref(phone)) + '">' + esc(phone) + '</a>' : '') +
        (m.website ? '<a href="' + esc(m.website) + '" target="_blank" rel="noopener">Website</a>' : '') +
      '</div>' +
      (m.wheelchair === 'yes' ? '<p class="mfacts">♿ Wheelchair accessible <span class="muted-src">(OpenStreetMap)</span></p>' : '') +
      (m.opening_hours ? '<p class="mfacts">🕒 ' + esc(m.opening_hours) + '</p>' : '') +
      masjidTimes(m) +
      (m.verification ? historyHtml(m.verification) : '') +
      (window.NZMapExtra ? window.NZMapExtra.verifySection(m) : '');
  }
  App.masjidCard = masjidCard;

  // ------------------------------------------------------------ halal cards
  // Five levels of evidence, strongest first. An OpenStreetMap halal tag is a
  // claim recorded by a contributor, so it is never shown as certification;
  // a listing with no halal evidence says its status is unknown instead of
  // borrowing the credibility of the rest of the directory.
  const HALAL_STATES = {
    certified: { label: 'Halal certified', cls: 'cert' },
    muslim_owned: { label: 'Muslim-owned', cls: 'owned' },
    community: { label: 'Community reported', cls: 'community' },
    claimed: { label: 'Halal claimed', cls: 'claimed' },
    unverified: { label: 'Unverified', cls: 'unverified' },
  };
  App.HALAL_STATES = HALAL_STATES;

  // The review's filter groups, mapped onto the categories the OSM build emits.
  const HALAL_GROUPS = [
    { key: 'restaurant', label: 'Restaurants', cats: ['Restaurant'] },
    { key: 'takeaway', label: 'Takeaways', cats: ['Fast food'] },
    { key: 'butcher', label: 'Butchers', cats: ['Butcher'] },
    { key: 'grocery', label: 'Supermarkets & groceries', cats: ['Supermarket', 'Convenience store', 'Drinks'] },
    { key: 'bakery', label: 'Bakeries', cats: ['Bakery'] },
    { key: 'cafe', label: 'Cafés', cats: ['Cafe', 'Ice cream'] },
  ];
  App.HALAL_GROUPS = HALAL_GROUPS;

  function halalGroupOf(b) {
    const cat = (b && b.category) || '';
    const g = HALAL_GROUPS.find((x) => x.cats.indexOf(cat) !== -1);
    return g ? g.key : 'other';
  }
  App.halalGroupOf = halalGroupOf;

  function halalState(b) {
    if (b.certification) return 'certified';
    if (b.muslim_owned) return 'muslim_owned';
    const src = (b.sources && b.sources[0]) || null;
    // A member submitted this one; an admin reviewed the listing, not the
    // halal claim, so it is "community reported" and nothing stronger.
    if (b.community || (src && src.type === 'Community submission')) return 'community';
    if (b.halal_tag === 'yes' || b.halal_tag === 'only') return 'claimed';
    return 'unverified';
  }
  App.halalState = halalState;

  // Accepted review rows are the ONLY thing that can earn the two strongest
  // levels. Pending or rejected evidence is ignored; when a business has two
  // accepted rows of the same kind, the most recently reviewed one wins.
  function acceptedEvidenceFor(rows, id, kind) {
    return (rows || [])
      .filter((e) => e && e.status === 'accepted' && e.kind === kind &&
        String(e.listing_id) === String(id))
      .sort((a, b) => String(b.reviewed_at || b.updated_at || '')
        .localeCompare(String(a.reviewed_at || a.updated_at || '')))[0] || null;
  }

  function applyHalalEvidence(list, rows) {
    const accepted = Array.isArray(rows) ? rows : [];
    return (list || []).map((b) => {
      const cert = acceptedEvidenceFor(accepted, b.id, 'certificate');
      const owner = acceptedEvidenceFor(accepted, b.id, 'owner');
      if (!cert && !owner) return b;
      const out = Object.assign({}, b);
      if (cert) {
        out.certification = {
          body: cert.certifier || null,
          reference: cert.reference || null,
          url: cert.evidence_url || null,
          reviewed_by: cert.reviewed_by || null,
          reviewed_at: cert.reviewed_at || null,
        };
        out.certification_url = cert.evidence_url || null;
      }
      if (owner) {
        out.muslim_owned = true;
        out.owner_confirmation = {
          name: owner.owner_name || null,
          role: owner.role || null,
          url: owner.evidence_url || null,
          reviewed_by: owner.reviewed_by || null,
          reviewed_at: owner.reviewed_at || null,
        };
      }
      return out;
    });
  }
  App.applyHalalEvidence = applyHalalEvidence;

  function halalSourceLink(b) {
    const src = (b.sources || []).find((s) => s && s.url);
    if (!src) return '';
    return ' · <a href="' + esc(src.url) + '" target="_blank" rel="noopener">' +
      (src.type === 'OpenStreetMap' ? 'OSM record' : 'source') + '</a>';
  }

  function halalEvidence(b, status) {
    if (status === 'certified') {
      const cert = b.certification;
      const text = typeof cert === 'string'
        ? cert
        : (cert && [cert.body, cert.reference ? 'No. ' + cert.reference : ''].filter(Boolean).join(' · ')) || '';
      const url = (cert && cert.url) || b.certification_url || '';
      const checked = cert && typeof cert === 'object' && cert.reviewed_by
        ? ' · checked by ' + esc(cert.reviewed_by) +
          (cert.reviewed_at ? ' ' + esc(relTime(cert.reviewed_at)) : '')
        : '';
      return '<p class="mline"><span class="mtag ok">Certificate</span><span>Certificate evidence on file' +
        (text ? ' — <b>' + esc(text) + '</b>' : '') +
        (url ? ' · <a href="' + esc(url) + '" target="_blank" rel="noopener">see certificate</a>' : '') +
        checked + '</span></p>';
    }
    if (status === 'muslim_owned') {
      const o = b.owner_confirmation || null;
      const who = o && o.name
        ? ' — <b>' + esc(o.name) + '</b>' + (o.role ? ' (' + esc(o.role) + ')' : '')
        : '';
      const checked = o && o.reviewed_by ? ' · checked by ' + esc(o.reviewed_by) : '';
      const url = (o && o.url) || '';
      return '<p class="mline"><span class="mtag ok">Owner</span><span>The owner confirmed this business is Muslim-owned' +
        who + checked +
        (url ? ' · <a href="' + esc(url) + '" target="_blank" rel="noopener">see evidence</a>' : '') +
        halalSourceLink(b) + '</span></p>';
    }
    if (status === 'community') {
      return '<p class="mline"><span class="mtag calc">Community</span><span>Added by a member and reviewed before publishing — no halal certificate was supplied.</span></p>';
    }
    if (status === 'claimed') {
      const only = b.halal_tag === 'only';
      return '<p class="mline"><span class="mtag calc">Halal tag</span><span>' +
        (only
          ? 'OpenStreetMap tags this business <b>halal only</b> — a community tag, not a certificate.'
          : 'OpenStreetMap tags <b>halal food</b> here; not everything served is necessarily halal, and it is not a certificate.') +
        halalSourceLink(b) + '</span></p>';
    }
    return '<p class="mline"><span class="mtag none">Imported</span><span>Imported from OpenStreetMap with no halal tag recorded — the halal status is unknown.' +
      halalSourceLink(b) + '</span></p>';
  }

  function halalCard(b) {
    const status = halalState(b);
    const meta = HALAL_STATES[status];
    const dir = directionsLinks(b);
    const d = App.userPos ? distanceKm(App.userPos, [b.lat, b.lon]) : null;
    // OSM sometimes packs two numbers into one field ("+64 9 …;0800 …"); the
    // first is the one a tel: link can dial.
    const phone = b.phone ? String(b.phone).split(';')[0].trim() : '';
    const addr = [b.address, b.region].filter(Boolean).join(' · ') ||
      (typeof b.lat === 'number' ? b.lat.toFixed(4) + ', ' + b.lon.toFixed(4) : '');
    return '<h3>' + esc(b.name) + '</h3>' +
      '<p class="addr">' + esc(addr) + '</p>' +
      '<div class="badges">' +
        '<span class="badge kind">' + esc(b.category || 'Halal business') + '</span>' +
        '<span class="badge ' + meta.cls + '">' + (status === 'certified' ? '✓ ' : '') + meta.label + '</span>' +
        (d != null ? '<span class="badge dist">' + fmtKm(d) + ' away</span>' : '') +
      '</div>' +
      '<div class="actions">' +
        '<a class="mapdir" href="' + dir.google + '" target="_blank" rel="noopener">Google Maps</a>' +
        '<a href="' + dir.apple + '" target="_blank" rel="noopener">Apple Maps</a>' +
        (phone ? '<a href="' + esc(telHref(phone)) + '">' + esc(phone) + '</a>' : '') +
        (b.website ? '<a href="' + esc(b.website) + '" target="_blank" rel="noopener">Website</a>' : '') +
      '</div>' +
      (b.cuisine ? '<p class="mfacts">🍽 ' + esc(b.cuisine) + '</p>' : '') +
      (b.opening_hours ? '<p class="mfacts">🕒 ' + esc(b.opening_hours) + '</p>' : '') +
      '<div class="mtimes">' + halalEvidence(b, status) + '</div>' +
      '<div class="vbtns hevidence-open"><button class="vbtn" type="button" data-hedit="' + esc(b.id) + '">' +
        'Add certificate / owner evidence</button></div>';
  }
  App.halalCard = halalCard;

  // Built on demand by the halal view so 223 cards do not each carry two forms.
  // Two separate forms, because a certificate needs a certifier and an owner
  // confirmation needs a person — mixing them would let either pass validation.
  function halalEvidenceForm(b) {
    let by = '';
    try { by = (JSON.parse(localStorage.getItem('nzmasjidfinder.verifier') || '{}').name) || ''; } catch (e) { by = ''; }
    const hidden = '<input type="hidden" name="listing_name" value="' + esc(b.name || '') + '" />';
    const close = '<button class="vbtn undo" type="button" data-hevclose>Close</button>';
    return '<div class="hevidence">' +
      '<details open><summary>Halal certificate evidence</summary>' +
        '<form class="vform" data-halal-kind="certificate" data-halal-id="' + esc(b.id) + '">' + hidden +
          '<label>Halal certifying body *</label>' +
          '<input name="certifier" required maxlength="120" placeholder="e.g. FIANZ" />' +
          '<label>Certificate number or reference</label>' +
          '<input name="reference" maxlength="80" placeholder="e.g. NZ-1234" />' +
          '<label>Link to the certificate or register entry</label>' +
          '<input name="evidence_url" type="url" maxlength="300" placeholder="https://…" />' +
          '<label>Your name (optional, stored with the record)</label>' +
          '<input name="submitted_by" maxlength="60" value="' + esc(by) + '" />' +
          '<label>Note (optional)</label>' +
          '<textarea name="note" maxlength="300" placeholder="Where the certificate is displayed, expiry date…"></textarea>' +
          '<p class="hint">An admin checks the certificate against the certifier before the badge changes. Nothing here becomes certified automatically.</p>' +
          '<div class="formbtns"><button class="vbtn confirm" type="submit">Send certificate for review</button>' + close + '</div>' +
          '<p class="hstatus hint"></p>' +
        '</form></details>' +
      '<details><summary>Owner: confirm Muslim ownership</summary>' +
        '<form class="vform" data-halal-kind="owner" data-halal-id="' + esc(b.id) + '">' + hidden +
          '<label>Owner or manager name *</label>' +
          '<input name="owner_name" required maxlength="120" placeholder="The person making the confirmation" />' +
          '<label>Role</label>' +
          '<select name="role"><option value="Owner">Owner</option><option value="Manager">Manager</option><option value="Staff">Staff</option></select>' +
          '<label>Contact for the reviewer</label>' +
          '<input name="contact" maxlength="120" placeholder="Phone or email" />' +
          '<label>Link to evidence (optional)</label>' +
          '<input name="evidence_url" type="url" maxlength="300" placeholder="https://…" />' +
          '<label>Your name (optional, stored with the record)</label>' +
          '<input name="submitted_by" maxlength="60" value="' + esc(by) + '" />' +
          '<label>Note (optional)</label>' +
          '<textarea name="note" maxlength="300" placeholder="e.g. Spoke to the owner on the phone"></textarea>' +
          '<p class="hint">The owner or an admin checks this before the Muslim-owned badge appears. A submission alone does not change the badge.</p>' +
          '<div class="formbtns"><button class="vbtn confirm" type="submit">Send owner confirmation</button>' + close + '</div>' +
          '<p class="hstatus hint"></p>' +
        '</form></details>' +
      '</div>';
  }
  App.halalEvidenceForm = halalEvidenceForm;

  const state = { query: '', region: '', kind: '', onlyContact: false, onlyVerified: false, activeId: null, openForm: {} };
  App.masjidState = state;

  function filtered() {
    const tokens = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = App.masjids.filter((m) => {
      if (state.region && m.region !== state.region) return false;
      if (state.kind && m.kind !== state.kind) return false;
      if (state.onlyVerified && !m.verified) return false;
      if (state.onlyContact && !((m.phones && m.phones.length) || m.website || m.email)) return false;
      if (!tokens.length) return true;
      const hay = [m.name].concat(m.alt_names || [], [
        m.address && m.address.formatted, m.address && m.address.suburb,
        m.address && m.address.city, m.address && m.address.postcode, m.region, m.denomination,
      ]).filter(Boolean).join(' ').toLowerCase();
      return tokens.every((t) => hay.indexOf(t) !== -1);
    });
    if (App.userPos) {
      list.sort((a, b) => distanceKm(App.userPos, [a.lat, a.lon]) - distanceKm(App.userPos, [b.lat, b.lon]));
    } else {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    return list;
  }
  App.filteredMasjids = filtered;

  function renderMasjidList(fit) {
    const items = filtered();
    const countEl = $('mCount');
    if (countEl) countEl.textContent = items.length + ' of ' + App.masjids.length;
    const list = $('mList');
    if (!list) return;
    if (!items.length) {
      list.innerHTML = '';
      const empty = $('mEmpty');
      if (empty) { empty.hidden = false; }
      return;
    }
    const empty = $('mEmpty');
    if (empty) empty.hidden = true;
    list.innerHTML = items.map((m) =>
      '<li class="card' + (m.id === state.activeId ? ' active' : '') + '" data-id="' + esc(m.id) + '">' +
      masjidCard(m) + '</li>').join('');

    const layer = App.layers.masjidMap;
    if (!layer) return;
    layer.clearLayers();
    items.forEach((m) => {
      L.marker([m.lat, m.lon], { icon: pin(m.verified ? '#0d5c4b' : '#8a6d1f'), title: m.name })
        .bindPopup('<h3>' + esc(m.name) + '</h3><p>' + esc((m.address && m.address.formatted) || '') + '</p>' +
          '<div class="actions"><a class="mapdir" href="' + directionsLinks(m).google +
          '" target="_blank" rel="noopener">Google</a><a href="' + directionsLinks(m).apple +
          '" target="_blank" rel="noopener">Apple</a></div>')
        .on('click', () => { state.activeId = m.id; renderMasjidList(false); })
        .addTo(layer);
    });
    if (fit) {
      // Two results a street apart used to fill the map with one street, with
      // the tiles still loading; capping the zoom keeps a town in view.
      if (items.length === 1) App.maps.masjidMap.setView([items[0].lat, items[0].lon], 13);
      else if (items.length) App.maps.masjidMap.fitBounds(L.latLngBounds(items.map((m) => [m.lat, m.lon])), { padding: [30, 30], maxZoom: 12 });
      setTimeout(() => App.maps.masjidMap.invalidateSize(), 60);
    }
  }
  App.renderMasjidList = renderMasjidList;

  function wireMasjidView() {
    const q = $('mQuery');
    if (!q) return;
    let t;
    q.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => { state.query = q.value; renderMasjidList(true); }, 180);
    });
    $('mClear').addEventListener('click', () => { q.value = ''; state.query = ''; renderMasjidList(true); });
    $('mRegion').addEventListener('change', (e) => { state.region = e.target.value; renderMasjidList(true); });
    $('mKind').addEventListener('change', (e) => { state.kind = e.target.value; renderMasjidList(true); });
    $('mContact').addEventListener('change', (e) => { state.onlyContact = e.target.checked; renderMasjidList(true); });
    $('mVerified').addEventListener('change', (e) => { state.onlyVerified = e.target.checked; renderMasjidList(true); });
    $('mNear').addEventListener('click', () => {
      requestLocation().then(() => {
        state.region = '';
        $('mRegion').value = '';
        L.circleMarker(App.userPos, { radius: 8, color: '#fff', weight: 2, fillColor: '#1d6ee0', fillOpacity: 1 })
          .addTo(App.maps.masjidMap).bindPopup('You are here');
        renderMasjidList(true);
      }).catch((e) => alert(e.message + '\n\nYou can still search by city, suburb or postcode.'));
    });
    $('mList').addEventListener('click', (e) => {
      if (e.target.closest('a, button, form')) return;
      const card = e.target.closest('.card');
      if (!card) return;
      state.activeId = card.dataset.id;
      renderMasjidList(false);
      const m = App.masjids.find((x) => x.id === state.activeId);
      if (m) App.maps.masjidMap.flyTo([m.lat, m.lon], 14, { duration: 0.5 });
    });
  }

  // ------------------------------------------------------------- sync readout
  function updateBackendBadge() {
    const V = window.NZVerification;
    const backendEl = $('backendState');
    if (!V || !backendEl) return;
    const st = (V.syncState ? V.syncState() : { backend: V.backend, shared: 0, queued: 0 });
    if (st.backend === 'supabase') {
      backendEl.textContent = '· shared: ' + st.shared + ' record(s)' +
        (st.queued ? ' · ' + st.queued + ' queued' : '') +
        (st.realtime ? ' · live' : '');
    } else if (st.backend === 'supabase-offline') {
      backendEl.textContent = '· offline — showing last shared data (' + (st.queued || 0) + ' change(s) queued)';
    } else {
      backendEl.textContent = '· this device only (Supabase not configured)';
    }
    try {
      const App = window.NZApp;
      if (V && App && App.masjids) {
        const st2 = V.stats(App.masjids.map((m) => m.id));
        const el = $('verifyStats');
        if (el) el.textContent = st2.verified + ' verified · ' + st2.flagged + ' flagged · ' + (App.masjids.length - st2.verified - st2.flagged) + ' unchecked';
      }
    } catch (e) { /* stats must never break boot */ }
  }
  // The verify-hooks IIFE below is a separate closure, so share the badge
  // updater through App instead of expecting it to be in that scope.
  App.updateBackendBadge = updateBackendBadge;

  // ------------------------------------------------------------ boot
  function rebuildFromSources(mDoc, hDoc) {
    const V = window.NZVerification;
    const approved = (V && V.approvedSubmissions) ? V.approvedSubmissions() : [];
    const approvedMasjids = approved
        .filter((s) => (s.type || 'masjid') === 'masjid' && s.status === 'approved')
        .map(submissionToMasjid)
        .filter((m) => m.lat != null && m.lon != null && !isNaN(m.lat) && !isNaN(m.lon));
      const approvedHalal = approved
        .filter((s) => s.type === 'halal' && s.status === 'approved')
        .map((s) => ({
          id: 'sub/' + s.id,
          name: s.name,
          category: 'Halal business',
          cuisine: s.notes || null,
          address: [s.address, s.city, s.postcode].filter(Boolean).join(', ') || null,
          city: s.city || null,
          postcode: s.postcode || null,
          lat: s.lat != null ? Number(s.lat) : null,
          lon: s.lon != null ? Number(s.lon) : null,
          region: guessRegion(s.city) || 'New Zealand',
          phone: s.contact || null,
          website: s.website || null,
          opening_hours: null,
          // Approved for publishing, not certified halal: the card says
          // "Community reported" until a certificate or owner confirmation
          // is recorded.
          verified: false,
          community: true,
          sources: [{ type: 'Community submission', url: null }],
        }))
        .filter((b) => b.lat != null && b.lon != null && !isNaN(b.lat) && !isNaN(b.lon));
      const approvedEvents = approved.filter((s) => s.type === 'event' && s.status === 'approved');
    App.masjids = (mDoc.masjids || []).concat(approvedMasjids).map((m) => (V ? V.decorate(m) : m));
    App.communityMasjids = approvedMasjids;
    App.communityHalal = approvedHalal;
    App.communityEvents = approvedEvents;
    App.meta = mDoc.meta || {};
    // Certificate and owner evidence only counts once an admin accepted it.
    const acceptedEvidence = (V && V.halalEvidence) ? V.halalEvidence() : [];
    App.halal = applyHalalEvidence((hDoc && hDoc.businesses ? hDoc.businesses : []).concat(approvedHalal), acceptedEvidence);
    App.halalMeta = (hDoc && hDoc.meta) || {};
    document.dispatchEvent(new CustomEvent('nz:community', { detail: { masjids: approvedMasjids.length, halal: approvedHalal.length, events: approvedEvents.length } }));
    const metaEl = $('meta');
    const vtag = $('vtag');
    if (vtag) {
      // A visitor-facing trust signal: how many of these listings are verified.
      // A build tag with a community count helped nobody, so it is gone; a
      // failed background fetch is logged instead of printed in the header.
      const verifiedN = App.masjids.filter((m) => m.verified).length;
      vtag.textContent = verifiedN ? verifiedN + ' verified' : '';
      vtag.hidden = !verifiedN;
      if (V && V.lastError) console.warn('community data:', V.lastError);
    }
    // On a phone the long line ran under the action buttons, so only the masjid
    // count is shown there; both counts still fit on anything wider.
    const setMetaText = () => {
      if (!metaEl) return;
      const phone = !window.matchMedia || window.matchMedia('(max-width: 520px)').matches;
      metaEl.textContent = App.masjids.length + ' masjids' +
        (phone ? '' : ' · ' + App.halal.length + ' halal spots');
    };
    setMetaText();
    App.refreshMeta = setMetaText;

    const regions = {};
    App.masjids.forEach((m) => { regions[m.region] = (regions[m.region] || 0) + 1; });
    const sel = $('mRegion');
    if (sel) {
      sel.innerHTML = '<option value="">All regions</option>';
      Object.entries(regions).sort((a, b) => b[1] - a[1]).forEach(([r, n]) => {
        const o = document.createElement('option');
        o.value = r; o.textContent = r + ' (' + n + ')';
        sel.appendChild(o);
      });
    }
    renderMasjidList(true);
  }

  // ------------------------------------------------------------ offline banner
  function wireOfflineBar() {
    const bar = $('offlineBar');
    if (!bar) return;
    let timer = null;
    const show = (msg) => { bar.textContent = msg; bar.hidden = false; };
    const hide = () => { bar.hidden = true; };
    const refresh = () => { if (navigator.onLine) hide(); else show('Offline — showing saved data'); };

    refresh();
    window.addEventListener('offline', () => show('Offline — showing saved data'));
    window.addEventListener('online', () => {
      show('Back online');
      clearTimeout(timer);
      timer = setTimeout(hide, 2200);
    });
    // network failed but navigator.onLine is still true (captive portal,
    // dropped connection): the service worker says it answered from the cache
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'nz-served-from-cache') show('Offline — showing saved data');
      });
    }
  }

  async function boot() {
    const metaEl = $('meta');
    wireOfflineBar();
    try {
      const [mRes, hRes] = await Promise.all([
        fetch('data/masjids.json', { cache: 'no-cache' }),
        fetch('data/halal.json', { cache: 'no-cache' }).catch(() => null),
      ]);
      const mDoc = await mRes.json();
      const hDoc = (hRes && hRes.ok) ? await hRes.json() : null;
      const V = window.NZVerification;
      App.rawMosques = mDoc;
      App.rawHalal = hDoc;
      rebuildFromSources(mDoc, hDoc);

      baseMap('masjidMap');
      renderMasjidList(true);
      wireMasjidView();
      updateBackendBadge();

      document.addEventListener('nz:sync', () => {
        try {
          if (!App.rawMosques) return;
          rebuildFromSources(App.rawMosques, App.rawHalal);
          renderMasjidList(false);
          updateBackendBadge();
          document.dispatchEvent(new CustomEvent('nz:masjids-changed'));
        } catch (e) { console.warn('community refresh failed', e); }
      });

      // Shared community data loads after the cached listings are on screen:
      // a slow, blocked or offline backend must never hold up first paint.
      // sync() dispatches nz:sync above once it lands.
      try { if (V && V.sync) V.sync().catch(() => {}); } catch (e) { /* backend optional */ }
      try { if (V && V.subscribe) V.subscribe(['verifications', 'submissions']).catch(() => {}); } catch (e) { /* realtime optional */ }
    } catch (err) {
      if (metaEl) metaEl.textContent = 'Data failed to load';
      console.error(err);
    }
    showTab(location.hash.slice(1) || 'home');
    // First listings are on screen (or the failure is showing): lift the launch
    // screen. splash.js also has a hard stop of its own.
    if (window.NZSplash) window.NZSplash.hide();
  }

  document.addEventListener('DOMContentLoaded', boot);
})();

/* ---------------------------------------------------------------- verify hooks
 * The verification UI lives in app.js (it needs the list renderer); the
 * storage/queueing lives in verification.js.
 */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  function toast(msg) {
    const t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 2800);
  }
  window.NZToast = toast;

  function updateStats() {
    try {
      const V = window.NZVerification;
      const App = window.NZApp;
      if (!V || !App || !App.masjids) return;
      const st = V.stats(App.masjids.map((m) => m.id));
      const el = $('verifyStats');
      if (el) el.textContent = st.verified + ' verified · ' + st.flagged + ' flagged · ' + (App.masjids.length - st.verified - st.flagged) + ' unchecked';
    } catch (e) { /* stats are best-effort and must never break boot */ }
  }


  // The card renderer in the closure above is the one that formats dates;
  // share it rather than keeping a second copy that could drift.
  const relTime = window.NZApp.relTime;

  function verifyBoxHtml(m) {
    const v = m.verification;
    const dir = window.NZApp.directionsLinks(m);
    const V = window.NZVerification;
    if (v && v.status === 'verified') {
      // Undo only appears when it can actually work: a signed-out visitor used
      // to get a button that always failed, next to an admin's own verification.
      const canUndo = !(V && V.canUndo) || V.canUndo();
      return '<div class="vbox">' +
        '<p class="vline">✓ Confirmed by <b>' + esc(v.verified_by) + '</b> ' + esc(relTime(v.verified_at)) +
        (v.source_url ? ' · <a href="' + esc(v.source_url) + '" target="_blank" rel="noopener">source</a>' : ' · <i>no source link</i>') +
        '</p><div class="vbtns">' +
        (canUndo ? '<button class="vbtn undo" data-act="undo" data-id="' + esc(m.id) + '" type="button">Undo</button>' : '') +
        '<button class="vbtn report" data-act="report" data-id="' + esc(m.id) + '" type="button">Report a change</button>' +
        '</div></div>';
    }
    const flagged = v && v.status && v.status !== 'unverified';
    // A listing that already has a shared row cannot be confirmed by a visitor:
    // re-confirming is an UPDATE, and RLS grants UPDATE only to is_admin(). A
    // report is still open to everyone (report_verification()), so show where
    // the listing stands and offer that, instead of a button that cannot work.
    const canChange = !(V && V.canChangeExisting) || V.canChangeExisting();
    if (v && !canChange) {
      return '<div class="vbox">' +
        (flagged ? '<p class="vline">⚠ Reported by <b>' + esc(v.reported_by || 'Anonymous') + '</b> ' + esc(relTime(v.reported_at)) +
          (v.report_note ? ' — “' + esc(v.report_note) + '”' : '') + '</p>' : '') +
        '<p class="vline">' + (flagged
          ? 'Already reported — awaiting review. An admin checks it against the masjid’s own details.'
          : 'Already on file — only an admin can change it.') +
        ' You can still report a problem below.</p>' +
        '<div class="vbtns">' +
        '<button class="vbtn report" data-act="report" data-id="' + esc(m.id) + '" type="button">Report issue</button>' +
        '<a class="vbtn" href="' + dir.google + '" target="_blank" rel="noopener">Check on map</a>' +
        '</div></div>';
    }
    return '<div class="vbox">' +
      (flagged ? '<p class="vline">⚠ Reported by <b>' + esc(v.reported_by || 'Anonymous') + '</b> ' + esc(relTime(v.reported_at)) +
        (v.report_note ? ' — “' + esc(v.report_note) + '”' : '') + '</p>' : '') +
      '<p class="vline">Check the address, phone and Jumu\'ah time against the masjid\'s own website or a phone call before confirming.' +
      (m.website ? ' <a href="' + esc(m.website) + '" target="_blank" rel="noopener">Open their site ↗</a>' : '') + '</p>' +
      '<div class="vbtns">' +
      '<button class="vbtn confirm" data-act="confirm" data-id="' + esc(m.id) + '" type="button">✓ Confirm details</button>' +
      '<button class="vbtn report" data-act="report" data-id="' + esc(m.id) + '" type="button">Report issue</button>' +
      '<a class="vbtn" href="' + dir.google + '" target="_blank" rel="noopener">Check on map</a>' +
      '</div></div>';
  }

  function formHtml(m, act) {
    const confirm = act === 'confirm';
    const saved = JSON.parse(localStorage.getItem('nzmasjidfinder.verifier') || '{}');
    return '<form class="vform" data-form="' + act + '" data-id="' + esc(m.id) + '">' +
      '<label>Your name (recorded on the listing)</label>' +
      '<input name="by" required maxlength="60" value="' + esc(saved.name || '') + '" placeholder="e.g. Ahmed R." />' +
      (confirm
        ? '<label>Source you checked</label>' +
          '<input name="source" type="url" maxlength="300" value="' + esc(m.website || '') + '" placeholder="https://their-website.co.nz" />' +
          '<label>Jumu\'ah time (only if verified — otherwise leave blank)</label>' +
          '<input name="jummah" maxlength="120" value="' + esc(m.jummah_times || '') + '" placeholder="e.g. Khutbah 1:15pm, Salah 1:45pm" />'
        : '<label>What\'s wrong?</label>' +
          '<select name="kind">' +
          '<option value="needs_review">Details are wrong (hours, phone, address)</option>' +
          '<option value="closed">Closed / no longer exists</option>' +
          '<option value="moved">Moved location</option>' +
          '<option value="outdated">Outdated contact details</option>' +
          '</select>') +
      '<label>Note (optional)</label>' +
      '<textarea name="note" maxlength="300" placeholder="' + (confirm ? 'e.g. Address and phone match their site' : 'e.g. Phone number is disconnected') + '"></textarea>' +
      '<p class="hint">' + (confirm ? 'Your name and source are stored with the listing so verification is never anonymous.' : 'This marks the listing unverified and sends it to the review queue.') + '</p>' +
      '<div class="formbtns">' +
      '<button class="vbtn ' + (confirm ? 'confirm' : 'report') + '" type="submit">' + (confirm ? 'Save verification' : 'Send report') + '</button>' +
      '<button class="vbtn undo" type="button" data-act="cancel" data-id="' + esc(m.id) + '">Cancel</button>' +
      '</div></form>';
  }

  window.NZMapExtra = {
    verifySection(m) {
      const V = window.NZVerification;
      const st = window.NZApp.masjidState;
      if (!V || (!V.isVerifying() && !m.verification)) return '';
      const form = st.openForm[m.id];
      return form ? formHtml(m, form) : verifyBoxHtml(m);
    },
  };

  function refresh(id) {
    const App = window.NZApp;
    const V = window.NZVerification;
    const idx = App.masjids.findIndex((m) => m.id === id);
    if (idx >= 0) {
      const base = Object.assign({}, App.masjids[idx]);
      delete base.verification; delete base.verified; delete base.status;
      delete base.verified_by; delete base.verified_at; delete base.jummah_times;
      App.masjids[idx] = V.decorate(base);
    }
    delete App.masjidState.openForm[id];
    updateStats();
    App.updateBackendBadge();
    App.renderMasjidList(false);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const V = window.NZVerification;
    const App = window.NZApp;
    const btn = $('adminBtn');
    if (!btn || !V) return;

    btn.setAttribute('aria-pressed', String(V.isVerifying()));
    $('verifyBar').hidden = !V.isVerifying();
    updateStats();

    btn.addEventListener('click', () => {
      const on = !V.isVerifying();
      V.setVerifying(on);
      btn.setAttribute('aria-pressed', String(on));
      $('verifyBar').hidden = !on;
      App.masjidState.openForm = {};
      updateStats();
      App.renderMasjidList(false);
      toast(on ? 'Verification mode on — tap “Confirm details” on a card' : 'Verification mode off');
    });

    $('exportBtn').addEventListener('click', () => {
      const payload = V.exportJson(App.masjids);
      if (!payload.records.length) return toast('Nothing verified yet');
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'nz-masjid-verifications-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      URL.revokeObjectURL(a.href);
      toast('Exported ' + payload.records.length + ' record(s)');
    });

    $('resetBtn').addEventListener('click', () => {
      if (!confirm('Remove all verifications and reports stored in this browser?')) return;
      V.clearAll();
      App.masjids = App.masjids.map((m) => V.decorate(Object.assign({}, m, {
        verification: undefined, verified: false, status: 'unverified', verified_by: null, verified_at: null,
      })));
      updateStats();
      App.renderMasjidList(false);
      toast('All verifications cleared');
    });

    const list = $('mList');
    list.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      e.stopPropagation();
      const id = b.dataset.id;
      const act = b.dataset.act;
      if (act === 'confirm' || act === 'report') {
        App.masjidState.openForm = {};
        App.masjidState.openForm[id] = act;
        App.renderMasjidList(false);
        const card = document.querySelector('.card[data-id="' + CSS.escape(id) + '"]');
        const input = card && card.querySelector('.vform input, .vform select');
        if (input) input.focus();
        return;
      }
      if (act === 'cancel') { delete App.masjidState.openForm[id]; App.renderMasjidList(false); return; }
      if (act === 'undo') {
        try {
          await V.undo(id);
          refresh(id);
          toast('Verification removed');
        } catch (err) {
          toast('Not undone — ' + (err.message || 'the database refused'));
        }
        return;
      }
    });

    list.addEventListener('submit', async (e) => {
      const form = e.target.closest('.vform');
      if (!form) return;
      e.preventDefault();
      const id = form.dataset.id;
      const act = form.dataset.form;
      const data = Object.fromEntries(new FormData(form).entries());
      const name = (data.by || '').trim();
      if (!name) return toast('Please add your name — verification must not be anonymous');
      localStorage.setItem('nzmasjidfinder.verifier', JSON.stringify({ name }));
      // The success message must wait for the store: a rejected write left the
      // listing unchanged, and an offline write is only queued here. Claiming
      // either was saved tells a volunteer their work counted when it did not.
      const submit = form.querySelector('button[type="submit"]');
      if (submit) submit.disabled = true;
      try {
        const res = act === 'confirm' ? await V.confirm(id, data) : await V.report(id, data);
        refresh(id);
        if (res && res.stored === 'queued') {
          toast(res.reason === 'no-supabase'
            ? 'Saved on this device only — shared sync is not configured'
            : 'Saved on this device — it will sync when you are back online');
        } else toast(act === 'confirm'
          ? '✓ Verified and saved with your name'
          : 'Report saved — listing marked for review');
      } catch (err) {
        // Keep the form open and filled in so the same details can be retried.
        if (submit) submit.disabled = false;
        toast('Not saved — ' + (err.message || 'the database refused') + '. Nothing was changed.');
      }
    });

    document.addEventListener('nz:tab', (e) => {
      if (e.detail.tab === 'map') App.renderMasjidList(false);
  });
  document.addEventListener('nz:masjids-changed', () => {
      const V = window.NZVerification;
      if (V) {
        App.masjids = App.masjids.map((m) => {
          const base = Object.assign({}, m);
          delete base.verification;
          return V.decorate(base);
        });
      }
      App.updateBackendBadge();
      App.renderMasjidList(false);
  });
  });

  // ------------------------------------------------------------ offline shell
  // Registered after load so it never delays first paint; a failure here is
  // silent because offline support is an enhancement, not a requirement.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }
})();
