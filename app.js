// Kundenfahrten – PWA. Daten liegen nur im localStorage dieses Geräts.
{
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const RATE = 0.75, RADIUS = 30, LS = 'kundenfahrten.v1';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
const OSRM = 'https://router.project-osrm.org/route/v1/driving/';

let settings = {ms: true, office: '', home: '', officePt: null, homePt: null, awake: true};
let trips = {};
let form = {mode: '', from: 'buero'};
let watchId = null, wakeLock = null, lastSave = 0;

/* ---------- storage ---------- */
function load() {
  try {
    const d = JSON.parse(localStorage.getItem(LS) || '{}');
    if (d.settings) settings = {...settings, ...d.settings};
    if (d.trips) trips = d.trips;
  } catch (e) {}
}
function save() {
  try { localStorage.setItem(LS, JSON.stringify({settings, trips})); }
  catch (e) { toast('Speichern fehlgeschlagen'); }
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

/* ---------- helpers ---------- */
const fmtT = ts => new Date(ts).toLocaleTimeString('de-CH', {hour: '2-digit', minute: '2-digit'});
const fmtD = ts => new Date(ts).toLocaleDateString('de-CH', {day: '2-digit', month: '2-digit', year: 'numeric'});
const qOf = ts => { const d = new Date(ts); return d.getFullYear() + '-Q' + (Math.floor(d.getMonth() / 3) + 1); };
const chf = n => (Math.round(n * 20) / 20).toFixed(2);
function toast(m) { const t = $('toast'); t.textContent = m; t.classList.remove('hide'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.add('hide'), 2800); }
function hav(a, b) {
  const R = 6371, r = x => x * Math.PI / 180;
  const dLa = r(b.lat - a.lat), dLo = r(b.lon - a.lon);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/* ---------- web services ---------- */
async function geocode(q) {
  const u = NOMINATIM + '?format=jsonv2&limit=1&accept-language=de&countrycodes=ch,li,de,at,fr,it&q=' + encodeURIComponent(q);
  const r = await fetch(u, {headers: {'Accept': 'application/json'}});
  if (!r.ok) throw new Error('geo ' + r.status);
  const j = await r.json();
  if (!j.length) throw new Error('notfound');
  return {lat: +j[0].lat, lon: +j[0].lon, name: String(j[0].display_name || '').split(',').slice(0, 3).join(',')};
}
async function routeKm(a, b) {
  const r = await fetch(OSRM + a.lon + ',' + a.lat + ';' + b.lon + ',' + b.lat + '?overview=false');
  if (!r.ok) throw new Error('route ' + r.status);
  const j = await r.json();
  if (!j.routes || !j.routes.length) throw new Error('noroute');
  return j.routes[0].distance / 1000;
}
function getPos() {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('nogps'));
    navigator.geolocation.getCurrentPosition(p => res({lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy}), rej, {enableHighAccuracy: true, timeout: 15000, maximumAge: 30000});
  });
}

/* ---------- GPS tracking ---------- */
function startTracking(t) {
  if (!navigator.geolocation || watchId !== null) return;
  watchId = navigator.geolocation.watchPosition(p => {
    const c = p.coords;
    $('gDot').classList.add('live');
    $('gInfo').textContent = 'GPS aktiv, Genauigkeit ±' + Math.round(c.accuracy) + ' m';
    if (c.accuracy > 50) return;
    const pt = {lat: c.latitude, lon: c.longitude, ts: p.timestamp};
    const last = t.lastPt;
    if (last) {
      const d = hav(last, pt), dt = Math.max(1, (pt.ts - last.ts) / 1000);
      if (d < 0.025) return;                // weniger als 25 m: ignorieren (Zittern)
      if (d * 1000 / dt > 75) { t.lastPt = pt; return; } // >270 km/h: Sprung, nicht zählen
      t.gpsKm = (t.gpsKm || 0) + d;
    }
    t.lastPt = pt;
    $('gKm').textContent = (t.gpsKm || 0).toFixed(1);
    if (Date.now() - lastSave > 15000) { lastSave = Date.now(); save(); }
  }, e => {
    $('gDot').classList.remove('live');
    $('gInfo').textContent = e.code === 1 ? 'GPS nicht erlaubt. In den iPhone-Einstellungen unter Datenschutz > Ortungsdienste freigeben.' : 'GPS-Signal fehlt gerade.';
  }, {enableHighAccuracy: true, maximumAge: 5000, timeout: 30000});
  keepAwake();
}
function stopTracking() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
  $('gDot').classList.remove('live');
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}
async function keepAwake() {
  if (!settings.awake || !('wakeLock' in navigator) || wakeLock) return;
  try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } catch (e) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && activeTrip()) { keepAwake(); render(); }
  if (document.visibilityState === 'hidden') save();
});

/* ---------- distance + 30 km rule ---------- */
async function computeDist(t) {
  t.calc = 'busy'; save(); render();
  try {
    if (!settings.officePt && settings.office) settings.officePt = await geocode(settings.office);
    if (!settings.homePt && settings.home) settings.homePt = await geocode(settings.home);
    if (!t.dest) t.dest = await geocode(t.ziel);
    if (!t.startPt) t.startPt = t.from === 'home' ? settings.homePt : t.from === 'buero' ? settings.officePt : null;
    if (!t.startPt) t.startPt = settings.officePt;
    t.officeAir = settings.officePt ? hav(settings.officePt, t.dest) : null;
    t.homeAir = settings.homePt ? hav(settings.homePt, t.dest) : null;
    if (t.mode === 'auto' && t.startPt) t.routeKm = await routeKm(t.startPt, t.dest);
    t.calc = t.officeAir == null ? 'nooffice' : 'ok';
  } catch (e) {
    t.calc = String(e.message) === 'notfound' ? 'notfound' : 'err';
  }
  save(); render();
}
function evaluate(t) {
  if (t.officeAir == null) return null;
  let center = 'Büro', radiusKm = t.officeAir;
  if (t.from === 'home' && t.homeAir != null && t.homeAir < t.officeAir) { center = 'Wohnort'; radiusKm = t.homeAir; }
  const ms = t.ms !== false;
  const billable = !ms || radiusKm > RADIUS;
  const est = t.routeKm != null ? t.routeKm * (t.retour ? 2 : 1) : null;
  let km = null, src = '';
  if (t.kmOverride != null) { km = t.kmOverride; src = 'von dir'; }
  else if (t.end && t.gpsKm && (est == null || t.gpsKm >= 0.7 * est)) { km = t.gpsKm; src = 'GPS'; }
  else if (est != null) { km = est; src = 'Route'; }
  km = km == null ? null : Math.round(km);
  const amount = t.mode === 'auto' && billable && km ? km * RATE : 0;
  return {center, radiusKm, billable, ms, km, src, amount};
}
function meals(t) {
  const out = [], s = new Date(t.start), e = t.end ? new Date(t.end) : null;
  if (s.getHours() * 60 + s.getMinutes() < 450) out.push('Frühstück bis 15 (Abfahrt vor 7:30)');
  if (e && (e.getHours() * 60 + e.getMinutes() >= 1170 || e.toDateString() !== s.toDateString())) out.push('Abendessen bis 40 (zurück nach 19:30)');
  return out;
}
function calcHTML(t) {
  const kmIn = v => t.mode !== 'auto' ? '' :
    '<label for="km_' + t.id + '">km total (anpassen falls nötig)</label><input id="km_' + t.id + '" data-km="' + t.id + '" inputmode="decimal" value="' + esc(v ?? '') + '">';
  if (t.calc === 'busy') return '<p style="margin-top:12px"><span class="spin"></span>Distanz wird berechnet…</p>';
  if (t.calc === 'notfound') return '<p style="margin-top:12px">Ziel nicht gefunden. Prüfe die Adresse und tippe auf „Distanz neu berechnen“.</p>' + kmIn(t.kmOverride);
  if (t.calc === 'nooffice') return '<p style="margin-top:12px">Büro-Adresse fehlt. Trag sie in den Einstellungen ein.</p>' + kmIn(t.kmOverride);
  if (t.calc === 'err') return '<p style="margin-top:12px">Kein Internet oder Dienst nicht erreichbar. Später „Distanz neu berechnen“ tippen.</p>' + kmIn(t.kmOverride);
  const r = evaluate(t); if (!r) return kmIn(t.kmOverride);
  const kmTxt = r.km != null ? r.km + ' km × 0.75 = CHF ' + chf(r.amount) : 'km eintragen';
  const verdict = !r.ms
    ? (t.mode === 'auto' ? 'Abrechenbar: ' + kmTxt : 'Abrechenbar: Billett in Perk erfassen')
    : r.billable
      ? (t.mode === 'auto' ? 'Über 30 km: ' + kmTxt : 'Über 30 km: Billett' + (t.retour ? ' (auch Retour)' : '') + ' in Perk erfassen')
      : 'Innerhalb 30 km: durch die Pauschale gedeckt, nicht abrechnen';
  const m = meals(t);
  return '<div class="verdict ' + (r.billable ? 'yes' : 'no') + '">' + esc(verdict) + '</div>' +
    '<div class="kv">' +
    '<span>Luftlinie ab ' + esc(r.center) + '</span><b>' + Math.round(r.radiusKm) + ' km</b>' +
    (t.routeKm != null ? '<span>Route einfach</span><b>' + Math.round(t.routeKm) + ' km</b>' : '') +
    (r.km != null && t.mode === 'auto' ? '<span>km gezählt (' + esc(r.src) + ')</span><b>' + r.km + ' km</b>' : '') +
    (t.dest ? '<span>Ziel</span><b>' + esc(t.dest.name) + '</b>' : '') +
    '</div>' + kmIn(t.kmOverride ?? r.km) +
    (m.length ? '<p class="mute" style="margin-top:10px">Mögliche Spesen (mit Beleg): ' + esc(m.join(', ')) + '</p>' : '') +
    (t.mode === 'auto' && r.billable ? '<p class="mute" style="margin-top:6px">Auto nur abrechenbar, wenn es deutlich Zeit oder Geld spart.</p>' : '');
}

/* ---------- render ---------- */
const activeTrip = () => Object.values(trips).find(t => !t.end);
let lastDone = null;
function render() {
  const a = activeTrip();
  $('newTrip').classList.toggle('hide', !!a);
  $('active').classList.toggle('hide', !a);
  if (a) {
    $('aMode').textContent = a.mode === 'auto' ? 'Auto' : 'ÖV';
    $('aTime').textContent = 'Start ' + fmtT(a.start) + (a.from === 'home' ? ' ab Zuhause' : a.from === 'buero' ? ' ab Büro' : '');
    $('aKunde').textContent = a.kunde;
    $('aZiel').textContent = a.ziel + (a.retour ? ' · hin und zurück' : ' · nur hin');
    $('gKm').textContent = (a.gpsKm || 0).toFixed(1);
    const box = $('aCalc'); if (!box.contains(document.activeElement)) box.innerHTML = calcHTML(a);
    $('done').classList.add('hide');
  } else if (lastDone && trips[lastDone]) {
    const t = trips[lastDone], d = $('done');
    if (!d.contains(document.activeElement)) d.innerHTML = '<div class="row" style="justify-content:space-between"><span class="ok">Fahrt gespeichert</span><button class="small" id="doneX">OK</button></div><h2 style="margin-top:8px">' + esc(t.kunde) + '</h2><p class="mute">' + fmtT(t.start) + ' bis ' + fmtT(t.end) + (t.gpsKm ? ' · GPS ' + t.gpsKm.toFixed(1) + ' km' : '') + '</p>' + calcHTML(t);
    d.classList.remove('hide');
  } else $('done').classList.add('hide');
  document.querySelectorAll('#modeSeg button').forEach(b => b.classList.toggle('on', b.dataset.mode === form.mode));
  document.querySelectorAll('#fromSeg button').forEach(b => b.classList.toggle('on', b.dataset.from === form.from));
  const ok = form.mode && $('kunde').value.trim() && $('ziel').value.trim();
  $('startBtn').disabled = !ok; $('startHint').classList.toggle('hide', !!ok);
  const all = Object.values(trips).sort((x, y) => y.start - x.start);
  const uniq = k => [...new Set(all.map(t => t[k]).filter(Boolean))].slice(0, 30).map(v => '<option value="' + esc(v) + '">').join('');
  $('kundenList').innerHTML = uniq('kunde'); $('zielList').innerHTML = uniq('ziel');
  renderLog();
}
function renderLog() {
  const all = Object.values(trips).sort((a, b) => b.start - a.start);
  const qs = [...new Set([qOf(Date.now()), ...all.map(t => qOf(t.start))])].sort().reverse();
  const sel = $('quarter'), cur = qs.includes(sel.value) ? sel.value : qs[0];
  sel.innerHTML = qs.map(q => '<option value="' + q + '">' + q.replace('-', ' ') + '</option>').join('');
  sel.value = cur;
  const list = all.filter(t => qOf(t.start) === cur);
  let km = 0, amt = 0, oev = 0;
  list.forEach(t => { const r = evaluate(t); if (!r || !t.end) return; if (t.mode === 'auto' && r.billable) { km += r.km || 0; amt += r.amount; } if (t.mode === 'oev' && r.billable) oev++; });
  $('sKm').textContent = km; $('sChf').textContent = chf(amt); $('sOev').textContent = oev;
  $('tripList').innerHTML = list.length ? list.map(t => {
    const r = evaluate(t);
    return '<div class="trip"><div class="row" style="justify-content:space-between"><b>' + esc(t.kunde) + '</b><span class="mute">' + fmtD(t.start) + '</span></div>' +
      '<div class="mute">' + esc(t.ziel) + ' · ' + (t.mode === 'auto' ? 'Auto' : 'ÖV') + (t.retour ? ' · retour' : '') + (t.end ? '' : ' · läuft') + '</div>' +
      '<div class="row" style="margin-top:6px;justify-content:space-between">' +
      (r ? '<span class="tag' + (r.billable ? ' r' : '') + '">' + (r.billable ? (t.mode === 'auto' ? (r.km ?? '?') + ' km · CHF ' + chf(r.amount) : 'Billett in Perk') : 'Pauschale') + '</span>'
         : '<button class="small" data-recalc="' + t.id + '">Distanz berechnen</button>') +
      '<button class="small" data-del="' + t.id + '">Löschen</button></div></div>';
  }).join('') : '<p class="mute">Noch keine Fahrten in diesem Quartal.</p>';
}
function csv() {
  const cur = $('quarter').value;
  const rows = [['Datum', 'Start', 'Ende', 'Kunde', 'Ziel', 'Verkehrsmittel', 'Start ab', 'Retour', 'Luftlinie km', 'km total', 'km-Quelle', 'Abrechenbar', 'CHF']];
  Object.values(trips).filter(t => qOf(t.start) === cur && t.end).sort((a, b) => a.start - b.start).forEach(t => {
    const r = evaluate(t) || {};
    rows.push([fmtD(t.start), fmtT(t.start), fmtT(t.end), t.kunde, t.ziel, t.mode === 'auto' ? 'Auto' : 'ÖV', {home: 'Zuhause', buero: 'Büro', gps: 'GPS'}[t.from], t.retour ? 'ja' : 'nein',
      r.radiusKm != null ? Math.round(r.radiusKm) : '', t.mode === 'auto' ? (r.km ?? '') : '', t.mode === 'auto' ? r.src || '' : '', r.billable ? 'ja' : 'nein', t.mode === 'auto' && r.billable ? chf(r.amount) : '']);
  });
  return rows.map(r => r.map(c => /[;"\n]/.test(String(c)) ? '"' + String(c).replace(/"/g, '""') + '"' : c).join(';')).join('\n');
}
async function shareFile(name, text, type) {
  const file = new File([text], name, {type});
  if (navigator.canShare && navigator.canShare({files: [file]})) {
    try { await navigator.share({files: [file], title: name}); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ---------- events ---------- */
document.querySelectorAll('nav button').forEach(b => b.onclick = () => {
  document.querySelectorAll('nav button').forEach(x => x.classList.toggle('on', x === b));
  ['fahrt', 'log', 'set'].forEach(v => $('v-' + v).classList.toggle('hide', v !== b.dataset.v));
  scrollTo(0, 0);
});
$('modeSeg').onclick = e => { const m = e.target.dataset.mode; if (m) { form.mode = m; render(); } };
$('fromSeg').onclick = e => { const f = e.target.dataset.from; if (f) { form.from = f; render(); } };
$('kunde').oninput = $('ziel').oninput = render;
$('startBtn').onclick = async () => {
  if (!settings.office && !settings.officePt) toast('Tipp: Büro-Adresse in Einstellungen eintragen');
  const t = {id: 't' + Date.now().toString(36), mode: form.mode, from: form.from, kunde: $('kunde').value.trim().slice(0, 120), ziel: $('ziel').value.trim().slice(0, 200),
    retour: $('retour').checked, ms: settings.ms, start: Date.now(), end: null, startPt: null, dest: null, officeAir: null, homeAir: null, routeKm: null, gpsKm: 0, lastPt: null, kmOverride: null, calc: 'busy'};
  $('kunde').value = ''; $('ziel').value = ''; form.mode = ''; lastDone = null;
  trips[t.id] = t; save(); render();
  startTracking(t);
  if (t.from === 'gps') { try { const p = await getPos(); t.startPt = {lat: p.lat, lon: p.lon}; } catch (e) {} }
  computeDist(t);
};
$('endBtn').onclick = () => {
  const t = activeTrip(); if (!t) return;
  stopTracking(); t.end = Date.now(); delete t.lastPt; if (t.calc === 'busy') t.calc = 'err';
  lastDone = t.id; save(); render(); scrollTo(0, 0);
};
$('cancelBtn').onclick = () => {
  const t = activeTrip(); if (!t) return; const b = $('cancelBtn');
  if (b.dataset.c) { stopTracking(); delete trips[t.id]; save(); render(); delete b.dataset.c; b.textContent = 'Fahrt verwerfen'; }
  else { b.dataset.c = 1; b.textContent = 'Wirklich verwerfen?'; setTimeout(() => { delete b.dataset.c; b.textContent = 'Fahrt verwerfen'; }, 4000); }
};
$('recalcBtn').onclick = () => { const t = activeTrip(); if (t) { t.dest = null; t.routeKm = null; computeDist(t); } };
document.addEventListener('click', e => {
  if (e.target.id === 'doneX') { lastDone = null; render(); }
  const rc = e.target.dataset && e.target.dataset.recalc; if (rc && trips[rc]) computeDist(trips[rc]);
});
document.addEventListener('change', e => {
  const id = e.target.dataset && e.target.dataset.km; if (!id || !trips[id]) return;
  const v = parseFloat(String(e.target.value).replace(',', '.'));
  trips[id].kmOverride = isNaN(v) ? null : v; e.target.blur(); save(); render();
});
$('tripList').onclick = e => { const id = e.target.dataset.del; if (!id) return; const b = e.target; if (b.dataset.c) { delete trips[id]; save(); render(); } else { b.dataset.c = 1; b.textContent = 'Sicher?'; } };
$('quarter').onchange = renderLog;
document.querySelectorAll('[data-here]').forEach(b => b.onclick = async () => {
  const k = b.dataset.here; b.textContent = 'Suche Standort…';
  try { const p = await getPos(); settings[k + 'Pt'] = {lat: p.lat, lon: p.lon, name: 'GPS-Standort'}; $(k).value = $(k).value || 'GPS-Standort'; settings[k] = $(k).value; save(); showPts(); toast('Standort gespeichert'); }
  catch (e) { toast('GPS nicht verfügbar'); }
  b.textContent = 'Aktuellen Standort als ' + (k === 'office' ? 'Büro' : 'Zuhause');
});
$('saveSet').onclick = async () => {
  const office = $('office').value.trim().slice(0, 200), home = $('home').value.trim().slice(0, 200);
  if (office !== settings.office) settings.officePt = null;
  if (home !== settings.home) settings.homePt = null;
  Object.assign(settings, {ms: $('ms').checked, office, home, awake: $('awake').checked});
  save(); toast('Gespeichert, Adressen werden geprüft…');
  try { if (office && !settings.officePt) settings.officePt = await geocode(office); } catch (e) { toast('Büro-Adresse nicht gefunden'); }
  try { if (home && !settings.homePt) settings.homePt = await geocode(home); } catch (e) { toast('Wohnadresse nicht gefunden'); }
  save(); showPts();
};
function showPts() {
  $('officeOk').textContent = settings.officePt ? 'Gefunden: ' + settings.officePt.name : '';
  $('homeOk').textContent = settings.homePt ? 'Gefunden: ' + settings.homePt.name : '';
}
$('copyBtn').onclick = async () => { try { await navigator.clipboard.writeText(csv()); toast('Kopiert'); } catch (e) { toast('Kopieren nicht möglich'); } };
$('dlBtn').onclick = () => shareFile('kundenfahrten_' + $('quarter').value + '.csv', '\ufeff' + csv(), 'text/csv');
$('backupBtn').onclick = () => shareFile('kundenfahrten_sicherung_' + new Date().toLocaleDateString('sv') + '.json', JSON.stringify({settings, trips}), 'application/json');
$('restoreBtn').onclick = () => $('restoreFile').click();
$('restoreFile').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try { const d = JSON.parse(await f.text()); if (!d.trips) throw 0; Object.assign(trips, d.trips); if (d.settings) settings = {...settings, ...d.settings}; save(); fillSettings(); render(); toast(Object.keys(d.trips).length + ' Fahrten geladen'); }
  catch (err) { toast('Datei ist keine gültige Sicherung'); }
  e.target.value = '';
};
function fillSettings() { $('ms').checked = settings.ms !== false; $('office').value = settings.office || ''; $('home').value = settings.home || ''; $('awake').checked = settings.awake !== false; showPts(); }

/* ---------- boot ---------- */
load(); fillSettings(); render();
const a = activeTrip(); if (a) startTracking(a);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
$('installHint').textContent = standalone ? 'Auto oder ÖV wählen, Kunde und Ziel eingeben, starten.' : 'Tipp: In Safari „Teilen“ > „Zum Home-Bildschirm“ tippen, dann läuft es wie eine App.';
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
