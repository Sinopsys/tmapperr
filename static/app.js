(() => {
  'use strict';

  const POLL_MS = 2000;
  const HISTORY = 150;                 // sparkline samples (~5 min)
  const SAME_SPOT_DEG = 0.004;         // a peer city this close to home (~450 m) is drawn as home itself
  const RGB = { down: [79, 216, 255], up: [255, 174, 66], idle: [143, 163, 199] };

  const $ = (id) => document.getElementById(id);
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function rateParts(bytes) {
    if (bytes < 1024) return [String(Math.round(bytes)), 'B/s'];
    if (bytes < 1024 * 1024) return [(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0), 'KB/s'];
    return [(bytes / 1048576).toFixed(bytes < 104857600 ? 1 : 0), 'MB/s'];
  }
  const fmtRate = (b) => rateParts(b).join(' ');
  const plural = (n, one, many) => (n === 1 ? one : many);
  const peersWord = (n) => `${n} ${plural(n, 'peer', 'peers')}`;

  const toRad = Math.PI / 180;
  function angDist(a, b) {             // great-circle distance, degrees
    const dLat = (b.lat - a.lat) * toRad, dLng = (b.lng - a.lng) * toRad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
    return 2 * Math.asin(Math.min(1, Math.sqrt(h))) / toRad;
  }

  // ------------------------------------------------------------------ state
  let data = null;                     // last good /api/state payload
  let filter = null;                   // id of the torrent the map is narrowed to
  let aggs = [];                       // per-city aggregates for the current filter
  let hoverKey = null;                 // marker key whose tooltip is open
  let pinnedKey = null;                // marker highlighted from the cities list
  let selectedKey = null;              // city expanded in the cities list
  let zoomScale = 1;                   // arc and ring size factor for the current camera height
  let styledAlt = 0;                   // camera altitude zoomScale was last computed for
  let framed = false;                  // camera has been pointed at the network once
  let polySig = '';
  let countryPeers = {};
  const history = [];
  const arcStore = new Map();          // id -> arc object (kept stable so animations don't restart)
  const markerStore = new Map();
  const ringStore = new Map();

  // ------------------------------------------------------------------ globe
  const borderColor = (f) => (countryPeers[f.cc] ? 'rgba(150,205,255,0.6)' : 'rgba(150,190,255,0.18)');

  const globeEl = $('globe');
  const globe = new Globe(globeEl, { animateIn: true })
    .backgroundImageUrl('img/night-sky.png')
    .globeImageUrl('img/earth-night.jpg')
    .bumpImageUrl('img/earth-topology.png')
    .atmosphereColor('#5db4ff')
    .atmosphereAltitude(0.17)
    // country outlines only (a filled cap would hide short arcs running under it);
    // countries with peers get a brighter outline
    .polygonAltitude(0.003)
    .polygonCapColor(() => null)
    .polygonSideColor(() => null)
    .polygonStrokeColor((f) => borderColor(f))
    .polygonsTransitionDuration(0)
    // flows
    .arcColor('color')
    .arcStroke('stroke')
    .arcAltitude('alt')
    .arcDashLength('dashLen')
    .arcDashGap('dashGap')
    .arcDashInitialGap('dashInit')
    .arcDashAnimateTime('dashTime')
    .arcLabel((d) => d.label)
    .arcsTransitionDuration(0)
    // ripples: emitted where data leaves, absorbed where it arrives
    .ringColor((d) => (t) => rgba(d.rgb, (1 - t) * d.alpha))
    .ringMaxRadius('maxR')
    .ringPropagationSpeed('speed')
    .ringRepeatPeriod('period')
    // city markers
    .htmlElement((d) => d.el)
    .htmlAltitude(0.0005)
    .htmlTransitionDuration(0);

  const controls = globe.controls();
  controls.autoRotate = false;
  controls.autoRotateSpeed = 0.35;
  // minDistance stays at the library default (just above the surface): neighbouring
  // cities a few kilometres apart only separate when you zoom all the way in
  controls.maxDistance = 520;

  function resize() {
    globe.width(window.innerWidth).height(window.innerHeight);
    // keep the globe clear of the left panel when the right one is hidden
    if (globe.globeOffset) {
      const w = window.innerWidth;
      globe.globeOffset(w > 720 && w <= 1100 ? [170, 0] : [0, 0]);
    }
  }
  window.addEventListener('resize', resize);
  resize();

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) globe.pauseAnimation(); else globe.resumeAnimation();
  });

  fetch('vendor/countries.geojson').then((r) => r.json()).then((geo) => {
    const fix = { France: 'FR', Norway: 'NO' };   // Natural Earth leaves these two without ISO_A2
    for (const f of geo.features) {
      const p = f.properties;
      f.cc = p.ISO_A2 && p.ISO_A2 !== '-99' ? p.ISO_A2 : fix[p.ADMIN] || '';
    }
    globe.polygonsData(geo.features.filter((f) => f.cc !== 'AQ'));
    polySig = '';
    syncCountries();
  }).catch(() => { /* outlines are decoration; the map works without them */ });

  // ------------------------------------------------------------- aggregation
  function aggregate() {
    const by = new Map();
    for (const p of data.peers) {
      if (filter !== null && p.t !== filter) continue;
      if (p.l < 0) continue;
      const place = data.places[p.l];
      let a = by.get(place.key);
      if (!a) by.set(place.key, a = { place, down: 0, up: 0, peers: [], ips: new Set(), torrents: new Set() });
      a.down += p.d;
      a.up += p.u;
      a.peers.push(p);
      a.ips.add(p.a);
      a.torrents.add(p.t);
    }
    return [...by.values()].sort((a, b) =>
      (b.down + b.up) - (a.down + a.up) || b.ips.size - a.ips.size || a.place.key.localeCompare(b.place.key));
  }

  // ------------------------------------------------------------------- arcs
  // peak height of an arc: proportional to its length, with a little extra so that
  // arcs between neighbouring cities still rise off the surface
  const arcAlt = (scale, dist) => {
    const len = dist * toRad;
    return scale * len / 2 + Math.min(0.004, len * 0.5);
  };
  // Arc thickness is an angle on the globe, so it has to shrink as the camera comes down,
  // or a line that looks thin from orbit fills the screen at street level.
  const strokeFor = (rate) => clamp(0.08 + 0.11 * Math.log10(1 + rate / 1024), 0.1, 0.55) * zoomScale;
  const dashTimeFor = (rate, dist) => {
    // busier flows move faster; longer arcs take proportionally longer so speed looks even
    const base = clamp(3400 - 520 * Math.log10(1 + rate / 1024), 1300, 3400);
    return base * clamp(dist / 25, 0.55, 2.4);
  };

  function syncArcs(home) {
    const seen = new Set();
    const put = (id, props) => {
      let o = arcStore.get(id);
      if (!o) arcStore.set(id, o = { id, dashInit: Math.random() });
      Object.assign(o, props);
      seen.add(id);
    };
    if (home) {
      for (const a of aggs) {
        const pl = a.place;
        const dist = angDist(pl, home);
        if (dist < SAME_SPOT_DEG) continue;
        const name = esc(pl.city || pl.country || pl.cc);
        const here = { lat: home.lat, lng: home.lng }, there = { lat: pl.lat, lng: pl.lng };
        const flow = (dir, rate, from, to, alt) => {
          const c = RGB[dir];
          const ends = { startLat: from.lat, startLng: from.lng, endLat: to.lat, endLng: to.lng, alt };
          const label = `<div class="tt-title">${dir === 'down' ? `${name} → me` : `me → ${name}`}</div>`
            + `<div class="tt-rates"><span class="${dir === 'down' ? 'd' : 'u'}">${dir === 'down' ? '↓' : '↑'} ${fmtRate(rate)}</span></div>`
            + `<div class="tt-sub">${peersWord(a.ips.size)} · ${esc(pl.country)}</div>`;
          // a faint continuous track plus bright dashes that travel from source to destination
          put(`${pl.key}|${dir}|track`, { ...ends, label, color: [rgba(c, 0.1), rgba(c, 0.5)], stroke: null, dashLen: 1, dashGap: 0, dashTime: 0 });
          put(`${pl.key}|${dir}|flow`, {
            ...ends, label, color: [rgba(c, 0.3), rgba(c, 1)],
            stroke: Math.min(strokeFor(rate), dist * 0.1),  // never fatter than the arc is long
            dashLen: 0.3, dashGap: 0.22, dashTime: dashTimeFor(rate, dist),
          });
        };
        if (a.down > 0) flow('down', a.down, there, here, arcAlt(0.3, dist));
        if (a.up > 0) flow('up', a.up, here, there, arcAlt(0.46, dist));
        if (!a.down && !a.up) {
          put(`${pl.key}|idle`, {
            startLat: home.lat, startLng: home.lng, endLat: pl.lat, endLng: pl.lng, alt: arcAlt(0.2, dist),
            color: rgba(RGB.idle, 0.2), stroke: null, dashLen: 1, dashGap: 0, dashTime: 0,
            label: `<div class="tt-title">${name}</div><div class="tt-sub">${peersWord(a.ips.size)} · connected, idle</div>`,
          });
        }
      }
    }
    for (const id of [...arcStore.keys()]) if (!seen.has(id)) arcStore.delete(id);
    globe.arcsData([...arcStore.values()]);
  }

  // ---------------------------------------------------------------- markers
  function makeMarker(key) {
    const el = document.createElement('div');
    el.className = 'mk';
    el.innerHTML = '<i class="dot"></i><span class="lbl"></span>';
    const dot = el.firstChild;
    dot.addEventListener('mouseenter', (e) => { hoverKey = key; el.classList.add('hl'); showTip(e); });
    dot.addEventListener('mousemove', moveTip);
    // The dot sits above the canvas and swallows the wheel; pass it on so zoom works over a marker.
    dot.addEventListener('wheel', (e) => {
      e.preventDefault();
      globe.renderer().domElement.dispatchEvent(new WheelEvent('wheel', e));
    }, { passive: false });
    dot.addEventListener('mouseleave', () => {
      hoverKey = null;
      el.classList.toggle('hl', pinnedKey === key || selectedKey === key);
      hideTip();
    });
    dot.addEventListener('click', () => {
      const m = markerStore.get(key);
      if (key !== '@home') selectPlace(key);
      else if (m) globe.pointOfView({ lat: m.lat, lng: m.lng, altitude: Math.min(globe.pointOfView().altitude, 0.3) }, 900);
    });
    return { key, el, dot, lbl: el.lastChild };
  }

  function syncMarkers(home) {
    const seen = new Set();
    const get = (key) => {
      let m = markerStore.get(key);
      if (!m) markerStore.set(key, m = makeMarker(key));
      seen.add(key);
      return m;
    };
    let local = null;                  // peers in our own city fold into the home marker
    for (const a of aggs) {
      if (home && angDist(a.place, home) < SAME_SPOT_DEG) { local = a; continue; }
      const m = get(a.place.key);
      m.lat = a.place.lat; m.lng = a.place.lng; m.agg = a;
      const cls = ['mk'];
      if (a.down > 0) cls.push('down');
      if (a.up > 0) cls.push('up');
      if (!a.down && !a.up) cls.push('idle');
      if (hoverKey === m.key || pinnedKey === m.key || selectedKey === m.key) cls.push('hl');
      m.el.className = cls.join(' ');
      m.el.style.setProperty('--s', `${clamp(5 + 2.2 * Math.sqrt(a.ips.size), 6, 17).toFixed(1)}px`);
      m.lbl.innerHTML = esc(a.place.city || a.place.country || a.place.cc)
        + (a.down > 0 ? `<b class="d">↓ ${fmtRate(a.down)}</b>` : '')
        + (a.up > 0 ? `<b class="u">↑ ${fmtRate(a.up)}</b>` : '');
    }
    if (home) {
      const m = get('@home');
      m.lat = home.lat; m.lng = home.lng; m.agg = local; m.home = home;
      m.el.className = 'mk home' + (hoverKey === '@home' ? ' hl' : '');
      m.lbl.textContent = `me · ${home.city || home.country || 'home'}`;
    }
    for (const key of [...markerStore.keys()]) if (!seen.has(key)) markerStore.delete(key);
    globe.htmlElementsData([...markerStore.values()]);
    if (hoverKey && !markerStore.has(hoverKey)) { hoverKey = null; hideTip(); }
    if (hoverKey) fillTip();
  }

  // ------------------------------------------------------------------ rings
  function syncRings(home) {
    const seen = new Set();
    const put = (id, props) => {
      let o = ringStore.get(id);
      if (!o) ringStore.set(id, o = { id });
      Object.assign(o, props);
      seen.add(id);
    };
    if (home) {
      const down = aggs.reduce((s, a) => s + a.down, 0), up = aggs.reduce((s, a) => s + a.up, 0);
      // at home: download ripples converge inward, upload ripples radiate outward
      const homeR = 3.2 * zoomScale;   // ripples keep their on-screen size at any zoom
      const at = { lat: home.lat, lng: home.lng, maxR: homeR };
      if (down > 0) put('@home|down', { ...at, rgb: RGB.down, alpha: 0.75, speed: -homeR / 2, period: 1100 });
      if (up > 0) put('@home|up', { ...at, rgb: RGB.up, alpha: 0.75, speed: homeR / 2, period: 1100 });
      if (!down && !up) put('@home|idle', { ...at, rgb: [255, 255, 255], alpha: 0.35, speed: homeR / 4, period: 2600 });
      let n = 0;
      for (const a of aggs) {            // the busiest remote cities pulse too
        if (n >= 10 || (!a.down && !a.up)) break;
        const dist = angDist(a.place, home);
        if (dist < SAME_SPOT_DEG) continue;
        n++;
        const dir = a.down >= a.up ? 'down' : 'up';
        const maxR = Math.min(dist * 0.3, 1.5 * zoomScale);   // small next to home, so it does not swallow it
        put(`${a.place.key}|${dir}`, {
          lat: a.place.lat, lng: a.place.lng, rgb: RGB[dir], alpha: 0.6,
          maxR, speed: (dir === 'down' ? 0.6 : -0.6) * maxR, period: 1500,
        });
      }
    }
    for (const id of [...ringStore.keys()]) if (!seen.has(id)) ringStore.delete(id);
    globe.ringsData([...ringStore.values()]);
  }

  // -------------------------------------------------------------- countries
  function syncCountries() {
    countryPeers = {};
    for (const a of aggs) countryPeers[a.place.cc] = (countryPeers[a.place.cc] || 0) + a.ips.size;
    const sig = Object.keys(countryPeers).sort().join(',');
    if (sig === polySig) return;
    polySig = sig;
    globe.polygonStrokeColor((f) => borderColor(f));   // re-set to make the layer repaint
  }

  // ---------------------------------------------------------------- tooltip
  const tip = $('tip');
  function fillTip() {
    const m = markerStore.get(hoverKey);
    if (!m) return;
    const a = m.agg;
    const names = new Map(data.torrents.map((t) => [t.id, t.name]));
    let html = '';
    if (m.home) {
      html += `<div class="tt-title">me · ${esc(m.home.city || 'home')}</div>`
        + `<div class="tt-sub">${esc([m.home.country, m.home.ip].filter(Boolean).join(' · '))}</div>`;
      if (!a) html += '<div class="tt-sub">every flow starts or ends here</div>';
    } else {
      const pl = a.place;
      html += `<div class="tt-title">${esc(pl.city || pl.country)}</div>`
        + `<div class="tt-sub">${esc([pl.region !== pl.city ? pl.region : '', pl.country].filter(Boolean).join(' · '))}</div>`;
    }
    if (a) {
      if (m.home) html += `<div class="tt-sub">${peersWord(a.ips.size)} in my own city</div>`;
      html += `<div class="tt-rates"><span class="d">↓ ${fmtRate(a.down)}</span><span class="u">↑ ${fmtRate(a.up)}</span></div>`;
      const peers = [...a.peers].sort((x, y) => (y.d + y.u) - (x.d + x.u)).slice(0, 7);
      html += '<div class="tt-peers">' + peers.map((p) =>
        `<span>${esc(p.a)}</span><span class="c">${esc(p.c || '—')}</span>`
        + (p.d > 0 ? `<span class="d">↓ ${fmtRate(p.d)}</span>` : p.u > 0 ? `<span class="u">↑ ${fmtRate(p.u)}</span>` : '<span>·</span>')).join('') + '</div>';
      if (a.peers.length > peers.length) html += `<div class="tt-more">and ${a.peers.length - peers.length} more</div>`;
      const tor = [...a.torrents].map((id) => names.get(id)).filter(Boolean);
      if (tor.length) {
        html += '<div class="tt-tor">' + tor.slice(0, 4).map((n) => `<div>${esc(n)}</div>`).join('')
          + (tor.length > 4 ? `<div>and ${tor.length - 4} more</div>` : '') + '</div>';
      }
    }
    tip.innerHTML = html;
  }
  function moveTip(e) {
    const pad = 16, r = tip.getBoundingClientRect();
    let x = e.clientX + pad, y = e.clientY + pad;
    if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - pad;
    if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - pad;
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  }
  // The library keeps showing its own tooltip for whatever arc lies under the marker;
  // the body class hides it while ours is open.
  function showTip(e) { fillTip(); tip.hidden = false; document.body.classList.add('tip-open'); moveTip(e); }
  function hideTip() { tip.hidden = true; document.body.classList.remove('tip-open'); }

  // ----------------------------------------------------------------- panels
  function renderHeader() {
    const sel = filter !== null && data.torrents.find((t) => t.id === filter);
    const down = sel ? sel.down : data.totals.down, up = sel ? sel.up : data.totals.up;
    for (const [id, v] of [['rateDown', down], ['rateUp', up]]) {
      const [num, unit] = rateParts(v);
      $(id).innerHTML = `${num}<small>${unit}</small>`;
    }
    const ips = new Set(), countries = new Set();
    for (const a of aggs) { a.ips.forEach((ip) => ips.add(ip)); countries.add(a.place.cc); }
    const active = data.torrents.filter((t) => t.down > 0 || t.up > 0).length;
    $('counts').innerHTML = [
      [ips.size, plural(ips.size, 'peer', 'peers')],
      [aggs.length, plural(aggs.length, 'city', 'cities')],
      [countries.size, plural(countries.size, 'country', 'countries')],
      [`${active}/${data.totals.torrents}`, 'active'],
    ].map(([n, label]) => `<div><b>${n}</b><span>${label}</span></div>`).join('');
  }

  function renderTorrents() {
    const list = [...data.torrents].sort((a, b) =>
      (b.down + b.up) - (a.down + a.up) || b.peers - a.peers || a.name.localeCompare(b.name));
    $('torrentsNote').textContent = list.length ? `${list.length} with peers` : '';
    $('torrents').innerHTML = list.length ? list.map((t) => {
      const dl = t.state !== 'seeding';
      const pct = dl ? `${(t.pct * 100).toFixed(t.pct < 0.1 ? 1 : 0)}%` : 'seeding';
      return `<button type="button" class="row${t.id === filter ? ' sel' : ''}" data-id="${esc(t.id)}" title="${esc(t.name)}">`
        + `<span class="name">${esc(t.name)}</span>`
        + `<span class="meta"><span class="d${t.down > 0 ? ' on' : ''}">↓ ${fmtRate(t.down)}</span>`
        + `<span class="u${t.up > 0 ? ' on' : ''}">↑ ${fmtRate(t.up)}</span><span class="grow"></span>`
        + `<span>${peersWord(t.peers)}</span><span>${pct}</span></span>`
        + `<span class="bar ${dl ? 'dl' : 'seed'}"><i style="width:${(t.pct * 100).toFixed(1)}%"></i></span></button>`;
    }).join('') : '<div class="empty">No torrents with connected peers right now.</div>';

    const chip = $('filterChip');
    const sel = filter !== null && data.torrents.find((t) => t.id === filter);
    chip.hidden = !sel;
    if (sel) chip.innerHTML = `<span title="${esc(sel.name)}">only: ${esc(sel.name)}</span><button type="button" data-clear>show all</button>`;
  }

  // what exactly is moving between us and one city: every peer there, with its torrent
  function placeDetail(a) {
    const names = new Map(data.torrents.map((t) => [t.id, t.name]));
    const peers = [...a.peers].sort((x, y) => (y.d + y.u) - (x.d + x.u) || x.a.localeCompare(y.a));
    const shown = peers.slice(0, 40);
    return '<div class="detail">' + shown.map((p) => {
      const name = names.get(p.t) || 'unknown torrent';
      return `<div class="peer"><span class="ip">${esc(p.a)}</span><span class="c">${esc(p.c || '')}</span>`
        + (p.d > 0 ? `<span class="d">↓ ${fmtRate(p.d)}</span>` : '')
        + (p.u > 0 ? `<span class="u">↑ ${fmtRate(p.u)}</span>` : '')
        + (!p.d && !p.u ? '<span>idle</span>' : '')
        + `</div><div class="tname" title="${esc(name)}">${esc(name)}</div>`;
    }).join('')
      + (peers.length > shown.length ? `<div class="tt-more">and ${peers.length - shown.length} more</div>` : '')
      + '</div>';
  }

  function renderPlaces() {
    $('placesNote').textContent = data.totals.unlocated ? `${data.totals.unlocated} not located` : '';
    $('places').innerHTML = aggs.length ? aggs.map((a) => {
      const pl = a.place, sel = pl.key === selectedKey;
      return `<button type="button" class="row place${sel ? ' sel' : ''}" data-key="${esc(pl.key)}" aria-expanded="${sel}">`
        + `<span class="name"><span class="cc">${esc(pl.cc || '??')}</span><span class="city">${esc(pl.city || '—')}</span><span class="country">${esc(pl.country)}</span></span>`
        + `<span class="meta"><span class="d${a.down > 0 ? ' on' : ''}">↓ ${fmtRate(a.down)}</span>`
        + `<span class="u${a.up > 0 ? ' on' : ''}">↑ ${fmtRate(a.up)}</span><span class="grow"></span>`
        + `<span>${peersWord(a.ips.size)}</span></span></button>`
        + (sel ? placeDetail(a) : '');
    }).join('') : '<div class="empty">No connected peers.</div>';
  }

  // Expand a city in the list and fly close enough that it stands clear of home.
  function selectPlace(key) {
    selectedKey = selectedKey === key ? null : key;
    syncMarkers(data.home);
    renderPlaces();
    const a = selectedKey && aggs.find((x) => x.place.key === selectedKey);
    if (!a) return;
    const gap = data.home ? angDist(a.place, data.home) : 180;
    globe.pointOfView({ lat: a.place.lat, lng: a.place.lng, altitude: clamp(gap / 13, 0.004, 0.9) }, 900);
  }

  function drawSpark() {
    const cv = $('spark'), dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth, h = cv.clientHeight;
    if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (history.length < 2) return;
    const max = Math.max(1, ...history.map((s) => Math.max(s.d, s.u)));
    const x = (i) => w - (history.length - 1 - i) * (w / (HISTORY - 1));
    const y = (v) => h - 2 - (v / max) * (h - 6);
    for (const [key, c] of [['d', RGB.down], ['u', RGB.up]]) {
      ctx.beginPath();
      history.forEach((s, i) => (i ? ctx.lineTo(x(i), y(s[key])) : ctx.moveTo(x(i), y(s[key]))));
      ctx.strokeStyle = rgba(c, 0.95);
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.lineTo(x(history.length - 1), h);
      ctx.lineTo(x(0), h);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, rgba(c, 0.22));
      g.addColorStop(1, rgba(c, 0));
      ctx.fillStyle = g;
      ctx.fill();
    }
  }

  // ----------------------------------------------------------------- camera
  function frameNetwork(ms) {
    const home = data && data.home;
    const pts = aggs.map((a) => a.place);
    if (home) pts.push(home);
    if (!pts.length) return;
    // centroid on the sphere, weighted towards home so it stays in view
    let x = 0, y = 0, z = 0;
    const add = (p, w) => {
      const la = p.lat * toRad, lo = p.lng * toRad;
      x += w * Math.cos(la) * Math.cos(lo); y += w * Math.cos(la) * Math.sin(lo); z += w * Math.sin(la);
    };
    pts.forEach((p) => add(p, 1));
    if (home) add(home, pts.length);
    const c = { lat: Math.atan2(z, Math.hypot(x, y)) / toRad, lng: Math.atan2(y, x) / toRad };
    const spread = Math.max(...pts.map((p) => angDist(p, c)));
    globe.pointOfView({ lat: c.lat, lng: c.lng, altitude: clamp(0.45 + spread / 32, 0.75, 2.3) }, ms);
  }

  // ------------------------------------------------------------------- loop
  function setZoom(altitude) {
    styledAlt = altitude;
    zoomScale = clamp(altitude / 1.6, 0.0015, 1.25);
  }
  // Re-size arcs and ripples while zooming, but only once the height has changed noticeably.
  globe.onZoom((pov) => {
    if (!data || !(pov.altitude > 0) || Math.abs(Math.log(pov.altitude / styledAlt)) < 0.1) return;
    setZoom(pov.altitude);
    syncArcs(data.home);
    syncRings(data.home);
  });

  function render() {
    if (filter !== null && !data.torrents.some((t) => t.id === filter)) filter = null;
    setZoom(globe.pointOfView().altitude);
    aggs = aggregate();
    const home = data.home;
    syncArcs(home);
    syncMarkers(home);
    syncRings(home);
    syncCountries();
    renderHeader();
    renderTorrents();
    renderPlaces();
    drawSpark();
    if (!framed) { framed = true; frameNetwork(1600); }
  }

  function setStatus(ok, message) {
    $('status').className = `status ${ok ? 'ok' : 'bad'}`;
    $('statusText').textContent = `${data ? `${data.client} · ` : ''}${ok ? 'online' : 'offline'}`;
    const banner = $('banner');
    if (ok && data && !data.home) {
      banner.hidden = false;
      banner.textContent = 'Could not work out where the torrent client is, so there is nowhere to draw the arcs from. Start tmapperr with --home "lat,lon,label".';
    } else {
      banner.hidden = ok;
      if (!ok) banner.textContent = `No data: ${message}`;
    }
  }

  async function tick() {
    try {
      const res = await fetch('api/state', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (!payload.ok) throw new Error(payload.error || 'the torrent client returned an error');
      data = payload;
      history.push({ d: data.totals.down, u: data.totals.up });
      if (history.length > HISTORY) history.shift();
      setStatus(true);
      render();
    } catch (e) {
      setStatus(false, e.message);
    } finally {
      setTimeout(tick, document.hidden ? 6000 : POLL_MS);
    }
  }

  // ----------------------------------------------------------------- events
  $('left').addEventListener('click', (e) => {
    if (!data) return;
    if (e.target.closest('[data-clear]')) filter = null;
    else {
      const row = e.target.closest('.row[data-id]');
      if (!row) return;
      const id = row.dataset.id;
      filter = filter === id ? null : id;
    }
    render();
    frameNetwork(900);
  });

  const places = $('places');
  const pin = (key) => {
    if (key === pinnedKey) return;
    for (const [k, on] of [[pinnedKey, false], [key, true]]) {
      const m = k && markerStore.get(k);
      if (m) m.el.classList.toggle('hl', on || hoverKey === k || selectedKey === k);
    }
    pinnedKey = key;
  };
  places.addEventListener('mouseover', (e) => {
    const row = e.target.closest('.row[data-key]');
    pin(row ? row.dataset.key : null);
  });
  places.addEventListener('mouseleave', () => pin(null));
  places.addEventListener('click', (e) => {
    const row = e.target.closest('.row[data-key]');
    if (row) selectPlace(row.dataset.key);
  });

  $('spin').addEventListener('click', (e) => {
    controls.autoRotate = !controls.autoRotate;
    e.currentTarget.setAttribute('aria-pressed', String(controls.autoRotate));
  });
  $('recenter').addEventListener('click', () => frameNetwork(900));
  window.addEventListener('resize', drawSpark);

  tick();
})();
