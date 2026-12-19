/* =====================================================================
   Lokki app prototype — logic
   One Lokki Unit on the car or motorcycle (ESP32 + GPS + 4G + MPU6050 +
   buzzer) and this phone app. The real app talks to the unit over
   Bluetooth when near and receives SMS / 4G messages when far. Here the
   "Hardware simulator" panel stands in for the unit and the owner.
   ===================================================================== */
(function () {
  'use strict';

  // ---------- Models -------------------------------------------------------
  // Bluetooth signal strength from distance (log-distance path loss).
  // Calibrated so -80 dBm ≈ 15 m and -60 dBm ≈ 3 m, matching the zones
  // in the design document. Bluetooth reaches about 45 m.
  var TX_AT_1M = -46, PATH_LOSS = 2.86, BLE_RANGE_M = 45;
  var FAR_BELOW = -80, CLOSE_ABOVE = -60, FOUND_WITHIN_M = 2;
  var START_M = 220; // where "Park & walk away" leaves you

  function rssiAt(d) { return Math.round(TX_AT_1M - 10 * PATH_LOSS * Math.log10(Math.max(d, 0.3))); }
  function distFromRssi(r) { return Math.pow(10, (TX_AT_1M - r) / (10 * PATH_LOSS)); }
  function zoneOf(r) { return r == null ? 'far' : r > CLOSE_ABOVE ? 'close' : r >= FAR_BELOW ? 'near' : 'far'; }

  var ZONES = {
    far:   { cls: 'zone--far',   label: 'Far away',       vib: 'slow pulse every 1.5 s', pulse: 120, every: 1500,
             hint: 'Keep walking. Your phone vibrates faster as you get closer.' },
    near:  { cls: 'zone--near',  label: 'Getting closer', vib: 'fast pulse every 0.6 s', pulse: 120, every: 600,
             hint: 'You are in range. Follow the stronger signal.' },
    close: { cls: 'zone--close', label: 'Very close!',    vib: 'rapid buzz',              pulse: 200, every: 300,
             hint: 'It is right around here. Ping it to hear it beep.' }
  };

  // Map drawing (SVG units). 1 unit ≈ 2 m.
  var PIN = { x: 268, y: 50 };
  var YOU_START = { x: 40, y: 196 };
  var YOU_END = { x: 268, y: 76 };
  var PARK_GPS = { lat: 6.9135, lng: 122.0626 }; // WMSU Main Campus, Zamboanga City
  var ROUTE = [[268, 50], [268, 97], [213, 97], [213, 166], [128, 166], [128, 214]];
  var M_PER_UNIT = 2, DEG_PER_UNIT = 0.000018;

  function mapsUrl(p) { return 'https://maps.google.com/?q=' + p.lat.toFixed(5) + ',' + p.lng.toFixed(5); }
  function compass(deg) {
    var names = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
    return names[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
  }

  // ---------- State --------------------------------------------------------
  var STORE_KEY = 'lokki.v3';
  var MAIN_SCREENS = ['home', 'find', 'spot', 'history', 'settings', 'track'];

  function now() { return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  function load() { try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { return {}; } }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ spot: state.spot, vehicle: state.vehicle, sms: state.sms })); } catch (e) { /* private mode */ }
  }
  function fresh() {
    var saved = load();
    return {
      screen: 'welcome', pairStep: 0, pairCode: '',
      vehicle: saved.vehicle || 'motorcycle', sms: saved.sms || '0917 123 4567',
      d: 2.5, guard: false, autoDisarm: true, found: false, manualMode: null,
      underground: false, power: 'main', moving: false, track: { i: 0, f: 0, trail: [ROUTE[0]], log: [] },
      pinging: false, walking: false, alertTime: '', parkedAt: now(),
      spot: saved.spot || { level: 'Open lot', zone: 'Left Row, slot 14', note: 'Near the gate' },
      settings: { sens: 'Normal', every: '30 s', vol: 'Loud', vib: 'Normal' },
      log: [{ t: now(), text: 'Lokki Unit: no motion for 60 s → PARKED, GPS saved to Firebase', kind: 'info' }]
    };
  }
  var state = fresh();
  var timers = { walk: null, ping: null, pair: null, buzz: null, track: null, banner: null };

  function addLog(text, kind) {
    state.log.unshift({ t: now(), text: text, kind: kind || 'info' });
    state.log = state.log.slice(0, 14);
  }
  function set(patch) { Object.assign(state, patch); render(); }

  // ---------- Helpers -----------------------------------------------------
  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  function bindText(name, value) { $$('[data-bind="' + name + '"]').forEach(function (n) { n.textContent = value; }); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function listItems(ul, items, build) { ul.textContent = ''; items.forEach(function (it) { ul.appendChild(build(it)); }); }
  function timeRow(l) { var li = el('li'); li.appendChild(el('time', null, l.t)); li.appendChild(el('span', null, l.text)); return li; }
  function lerp(a, b, t) { return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }; }

  function inBle() { return state.d <= BLE_RANGE_M && !state.moving; }
  function rssi() { return inBle() ? rssiAt(state.d) : null; }
  function finderMode() { return state.manualMode || (inBle() ? 'near' : 'map'); }
  function vehicleWord() { return state.vehicle === 'car' ? 'car' : 'motorcycle'; }

  // Real phone feedback: a beep through the speaker, vibration on Android.
  var audioCtx = null;
  function beep(times, vol) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      var gain = { Soft: 0.05, Normal: 0.12, Loud: 0.25 }[vol] || 0.12;
      for (var i = 0; i < times; i++) {
        var t = audioCtx.currentTime + i * 0.35;
        var osc = audioCtx.createOscillator(), g = audioCtx.createGain();
        osc.type = 'square'; osc.frequency.value = 2400;
        g.gain.setValueAtTime(gain, t); g.gain.setValueAtTime(0, t + 0.18);
        osc.connect(g); g.connect(audioCtx.destination);
        osc.start(t); osc.stop(t + 0.2);
      }
    } catch (e) { /* no audio: the log still shows the beep */ }
  }
  function vibrate(p) { if (navigator.vibrate) navigator.vibrate(p); }

  // Finder vibration: the phone does what the wristband used to do.
  function updateBuzz() {
    var want = state.screen === 'find' && finderMode() === 'near' && state.settings.vib !== 'Off' && !state.found;
    var z = ZONES[zoneOf(rssi())];
    var key = want ? z.every + ':' + state.settings.vib : '';
    if (key === timers.buzzKey) return;
    clearInterval(timers.buzz); timers.buzz = null; timers.buzzKey = key;
    if (!want || !navigator.vibrate) return;
    var len = z.pulse * (state.settings.vib === 'Strong' ? 1.6 : 1);
    vibrate(len);
    timers.buzz = setInterval(function () { vibrate(len); }, z.every);
  }

  function showBanner(text, goTo) {
    $('#bannerText').textContent = text;
    $('#bannerTime').textContent = '· ' + now();
    var b = $('#banner');
    b.hidden = false;
    b.setAttribute('data-target', goTo || '');
    clearTimeout(timers.banner);
    timers.banner = setTimeout(function () { b.hidden = true; }, 7000);
  }

  // ---------- Actions -----------------------------------------------------
  function go(screen) {
    if (screen === 'pair') { set({ screen: 'pair', pairStep: 0 }); return; }
    if (screen === 'find' && state.screen !== 'find') addLog('App: finder open (' + (inBle() ? 'Bluetooth in range' : 'GPS map') + ')', 'info');
    set({ screen: screen });
  }

  function setDistance(next) {
    var wasBle = inBle();
    var oldZone = zoneOf(rssi());
    state.d = Math.max(0.8, Math.min(START_M, next));
    if (inBle() !== wasBle) {
      state.manualMode = null;
      addLog(inBle() ? 'Phone ↔ Lokki Unit: Bluetooth connected (' + rssiAt(state.d) + ' dBm)' : 'Phone ↔ Lokki Unit: Bluetooth out of range', 'info');
    } else if (inBle() && zoneOf(rssi()) !== oldZone) {
      addLog('Phone: RSSI ' + rssi() + ' dBm → ' + zoneOf(rssi()).toUpperCase() + ' zone', 'info');
    }
    if (state.d <= FOUND_WITHIN_M && !state.found) {
      state.found = true;
      if (state.guard && state.autoDisarm) { state.guard = false; addLog('Phone next to unit → guard DISARMED', 'ok'); }
      else addLog('Owner reached the ' + vehicleWord(), 'ok');
      stopWalk();
    } else if (state.d > FOUND_WITHIN_M && state.found) {
      state.found = false;
    }
    render();
  }

  function stopWalk() { clearInterval(timers.walk); timers.walk = null; state.walking = false; }
  function toggleWalk() {
    if (timers.walk) { stopWalk(); render(); return; }
    if (state.d <= FOUND_WITHIN_M) { addLog('Already at the ' + vehicleWord() + '. Use "Park & walk away" first.', 'info'); render(); return; }
    if (state.screen !== 'find') go('find');
    state.walking = true;
    timers.walk = setInterval(function () {
      setDistance(state.d * 0.8 - 1.2 + (Math.random() * 1.2 - 0.6));
    }, 900);
    render();
  }

  function leaveCar() {
    stopWalk(); stopTracking();
    addLog('Phone: Bluetooth lost for 2 min (owner left)', 'info');
    addLog('Lokki Unit: guard ARMED → Firebase status ARMED', 'ok');
    state.manualMode = null;
    set({
      d: START_M, found: false, guard: true, parkedAt: now(),
      screen: (state.screen === 'welcome' || state.screen === 'pair' || state.screen === 'alert' || state.screen === 'track') ? 'home' : state.screen
    });
  }

  function ping() {
    var via = inBle() ? 'Bluetooth' : 'Firebase over 4G';
    addLog('Phone → Lokki Unit (' + via + '): PING', 'info');
    addLog('Lokki Unit: buzzer beeping (' + state.settings.vol + ')', 'ok');
    beep(3, state.settings.vol);
    clearTimeout(timers.ping);
    timers.ping = setTimeout(function () { set({ pinging: false }); }, 2500);
    set({ pinging: true });
  }

  function trackPoint() {
    var tr = state.track, a = ROUTE[tr.i], b = ROUTE[Math.min(tr.i + 1, ROUTE.length - 1)];
    return { x: a[0] + (b[0] - a[0]) * tr.f, y: a[1] + (b[1] - a[1]) * tr.f };
  }
  function trackGps(p) { return { lat: PARK_GPS.lat - (p.y - PIN.y) * DEG_PER_UNIT, lng: PARK_GPS.lng + (p.x - PIN.x) * DEG_PER_UNIT }; }
  function trackMeters() {
    var m = 0, tr = state.track;
    for (var i = 1; i < tr.trail.length; i++) {
      m += Math.hypot(tr.trail[i][0] - tr.trail[i - 1][0], tr.trail[i][1] - tr.trail[i - 1][1]);
    }
    return Math.round(m * M_PER_UNIT);
  }
  function trackStep() {
    var tr = state.track, step = 16; // units per update
    while (step > 0 && tr.i < ROUTE.length - 1) {
      var a = ROUTE[tr.i], b = ROUTE[tr.i + 1];
      var len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      var left = len * (1 - tr.f);
      if (step < left) { tr.f += step / len; step = 0; }
      else { step -= left; tr.i += 1; tr.f = 0; tr.trail.push(ROUTE[tr.i]); }
    }
    var p = trackPoint();
    var trail = tr.trail.slice();
    trail.push([p.x, p.y]);
    tr.drawn = trail;
    var gps = trackGps(p);
    var meters = Math.round(Math.hypot(p.x - PIN.x, p.y - PIN.y) * M_PER_UNIT);
    tr.log.unshift({ t: now(), text: meters + ' m from parking spot · ' + gps.lat.toFixed(4) + ', ' + gps.lng.toFixed(4) });
    tr.log = tr.log.slice(0, 5);
    addLog('Lokki Unit → Firebase + SMS: location update (' + meters + ' m away)', 'warn');
    if (tr.i >= ROUTE.length - 1) {
      clearInterval(timers.track); timers.track = null;
      addLog('Lokki Unit: vehicle stopped moving', 'warn');
      tr.log.unshift({ t: now(), text: 'Stopped moving here' });
    }
    render();
  }
  function stopTracking() {
    clearInterval(timers.track); timers.track = null;
    state.moving = false;
    state.track = { i: 0, f: 0, trail: [ROUTE[0]], log: [] };
  }

  function vehicleMoved() {
    addLog('Lokki Unit: MPU6050 motion detected', 'warn');
    if (!state.guard) {
      addLog('Ignored: guard is OFF (owner is near)', 'info');
      render();
      return;
    }
    stopWalk(); stopTracking();
    state.moving = true;
    state.track.drawn = [ROUTE[0], ROUTE[0]];
    addLog('Lokki Unit: buzzer ALARM', 'warn'); addLog('Lokki Unit → Firebase: event MOVED + GPS', 'warn');
    addLog('Lokki Unit → SMS to ' + state.sms + ': ALERT + map link', 'warn');
    showBanner('LOKKI ALERT: Your ' + vehicleWord() + ' is moving! ' + mapsUrl(PARK_GPS).replace('https://', ''), 'track');
    vibrate([600, 200, 600, 200, 600]);
    beep(2, 'Normal');
    timers.track = setInterval(trackStep, 1600);
    set({ screen: 'alert', alertTime: now() });
  }

  function togglePower() {
    if (state.power === 'main') {
      addLog('Lokki Unit: main 12 V lost → running on backup 18650', 'warn');
      addLog('Lokki Unit → Firebase + SMS: POWER CUT alert', 'warn');
      showBanner('LOKKI: Main power was cut on your ' + vehicleWord() + '. Running on backup battery. ' + mapsUrl(PARK_GPS).replace('https://', ''), 'home');
      vibrate([300, 150, 300]);
      set({ power: 'backup' });
    } else {
      addLog('Lokki Unit: main 12 V restored, charging backup', 'ok');
      set({ power: 'main' });
    }
  }

  function toggleUnderground() {
    state.underground = !state.underground;
    addLog(state.underground ? 'GPS: no sky view → keeping last fix' : 'GPS: fix regained (9 satellites)', 'info');
    render();
  }

  // Setup steps: 0 not found → 1 searching → 2 found, compare the code →
  // 3 pairing + sending settings → 4 connected.
  function pairNext() {
    if (state.pairStep === 4) { go('home'); return; }
    if (state.pairStep === 2) {
      state.sms = $('#smsNumber').value.trim() || state.sms;
      save();
      addLog('App ↔ Lokki Unit: code ' + state.pairCode + ' confirmed → paired', 'ok');
      set({ pairStep: 3 });
      timers.pair = setTimeout(function () {
        addLog('App → Lokki Unit: vehicle = ' + vehicleWord() + ', SMS = ' + state.sms, 'info');
        addLog('App → Firebase: unit LK-7F3A linked to your account', 'ok');
        set({ pairStep: 4 });
      }, 1000);
      return;
    }
    if (state.pairStep !== 0) return;
    set({ pairStep: 1 });
    addLog('App: scanning for Lokki Units over Bluetooth…', 'info');
    timers.pair = setTimeout(function () {
      state.pairCode = '482 913'; // fixed per unit, printed on the sticker
      addLog('App: found Lokki LK-7F3A (−52 dBm)', 'info');
      addLog('Lokki Unit: beep, shows it is the one', 'info');
      beep(1, 'Soft');
      set({ pairStep: 2 });
    }, 1100);
  }
  function pairCancel() {
    clearTimeout(timers.pair);
    addLog('App: pairing cancelled (code did not match)', 'warn');
    set({ pairStep: 0 });
  }

  function resetAll() {
    stopWalk(); stopTracking();
    clearInterval(timers.buzz); timers.buzzKey = '';
    clearTimeout(timers.ping); clearTimeout(timers.pair); clearTimeout(timers.banner);
    vibrate(0);
    $('#banner').hidden = true;
    state = fresh();
    fillForms();
    render();
  }

  // ---------- Render ------------------------------------------------------
  function render() {
    var s = state;
    var ble = inBle(), r = rssi(), zKey = zoneOf(r), z = ZONES[zKey], mode = finderMode();
    var v = vehicleWord();

    // Screens + dock
    $$('[data-screen]').forEach(function (sec) { sec.hidden = sec.getAttribute('data-screen') !== s.screen; });
    $('#dock').hidden = MAIN_SCREENS.indexOf(s.screen) < 0;
    $$('#dock .dock__item').forEach(function (b) {
      if (b.getAttribute('data-go') === s.screen) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });

    // Shared text
    bindText('vehicle', v);
    bindText('spot', s.spot.level + ' · ' + s.spot.zone);
    bindText('note', s.spot.note);
    bindText('guard', s.guard ? 'ON' : 'OFF');
    bindText('gps', s.moving ? 'Tracking · 9 satellites' : s.underground ? 'No sky · last fix kept' : 'Fix · 9 satellites');
    bindText('cell', s.underground ? '1 bar · SMS OK' : '4 bars · SMS OK');
    bindText('ble', ble ? 'Connected · ' + r + ' dBm' : 'Out of range');
    bindText('power', s.power === 'main' ? '12 V battery' : 'Backup cell');
    $$('[data-vicon]').forEach(function (u) { u.setAttribute('href', v === 'car' ? '#i-car' : '#i-moto'); });

    // Setup
    $$('.choice').forEach(function (b) { b.setAttribute('aria-checked', String(b.getAttribute('data-vehicle') === s.vehicle)); });
    var pu = $('#pairUnit');
    pu.textContent = ['Not found', 'Searching…', 'Found', 'Pairing…', 'Connected'][s.pairStep];
    pu.className = ['badge badge--muted', 'badge', 'badge', 'badge', 'badge badge--solid'][s.pairStep];
    $('#pairBtn').textContent = ['Scan for Lokki Unit', 'Searching…', 'Codes match, pair', 'Pairing…', 'Finish setup'][s.pairStep];
    $('#pairBtn').disabled = s.pairStep === 1 || s.pairStep === 3;
    $('#pairCode').hidden = s.pairStep !== 2;
    $('#pairDigits').textContent = s.pairCode || '';

    // Home
    $('#carStatus').textContent = s.moving ? 'MOVING' : s.found ? 'You are with it' : 'Parked';
    $('#parkedAt').textContent = s.parkedAt;
    $('#guardHint').textContent = s.guard ? 'You get an SMS if it moves, wherever you are.'
      : ble ? 'Off because your phone is near it.' : 'Off. Turn it on to watch for movement.';
    $('#guardIcon').classList.toggle('is-off', !s.guard);
    $('#guardSwitch').setAttribute('aria-checked', String(s.guard));
    listItems($('#recent'), s.log.slice(0, 3), timeRow);

    // Find: mode toggle
    $$('.toggle button').forEach(function (b) { b.setAttribute('aria-checked', String(b.getAttribute('data-mode') === mode)); });
    $('#mapMode').hidden = mode !== 'map';
    $('#nearMode').hidden = mode !== 'near';

    // Find: map
    var t = 1 - Math.min(s.d, START_M) / START_M;
    var you = lerp(YOU_START, YOU_END, t);
    $('#fmPin').setAttribute('transform', 'translate(' + PIN.x + ' ' + PIN.y + ')');
    $('#fmYou').setAttribute('transform', 'translate(' + you.x.toFixed(1) + ' ' + you.y.toFixed(1) + ')');
    var line = $('#fmLine');
    line.setAttribute('x1', you.x.toFixed(1)); line.setAttribute('y1', you.y.toFixed(1));
    line.setAttribute('x2', PIN.x); line.setAttribute('y2', PIN.y);
    var ang = Math.atan2(PIN.y - you.y, PIN.x - you.x) * 180 / Math.PI + 90;
    $('#arrow .svg').style.transform = 'rotate(' + ang.toFixed(0) + 'deg)';
    var dm = Math.round(s.d);
    $('#mapDist').textContent = s.found ? 'You are here' : dm + ' m away';
    $('#mapDir').textContent = s.found ? 'Right next to your ' + v : 'Walk ' + compass(ang) + ' · ' + s.spot.level;
    $('#mapsLink').href = mapsUrl(PARK_GPS);
    $('#gpsNote').hidden = !s.underground;
    $('#nearNote').hidden = !(ble && mode === 'map' && !s.found);

    // Find: nearby (Bluetooth)
    var find = $('#find');
    find.classList.remove('zone--far', 'zone--near', 'zone--close');
    find.classList.add(z.cls);
    if (ble) {
      var d = distFromRssi(r);
      $('#dist').textContent = d < 1 ? '< 1 m' : '≈ ' + Math.round(d) + ' m';
      $('#zoneLabel').textContent = z.label;
      $('#zoneHint').textContent = z.hint;
      $('#rssiLine').textContent = r + ' dBm · phone: ' + (s.settings.vib === 'Off' ? 'vibration off' : z.vib);
    } else {
      $('#dist').textContent = '—';
      $('#zoneLabel').textContent = 'Not in range yet';
      $('#zoneHint').textContent = 'Bluetooth reaches about 40 m. Use the map until you get closer.';
      $('#rssiLine').textContent = 'no signal';
    }
    var strength = ble ? Math.max(1, Math.min(5, Math.round(((r + 95) / 45) * 5))) : 0;
    $$('#bars span').forEach(function (b, i) { b.classList.toggle('is-on', i < strength); });
    $('#bars').setAttribute('aria-label', 'Signal strength ' + strength + ' of 5');
    $('#foundNote').hidden = !(s.found && s.screen === 'find');
    var pingBtn = $('#pingBtn');
    pingBtn.textContent = s.pinging ? 'Beeping…' : 'Ping (make it beep)';
    pingBtn.classList.toggle('is-busy', s.pinging);
    $('#pingHint').textContent = ble ? 'Sent over Bluetooth. Listen for the beep.' : 'Out of Bluetooth range, so the Ping goes through Firebase over 4G.';

    // Alert + tracking
    $('#alertTime').textContent = s.alertTime;
    var tr = s.track, tp = s.moving ? trackPoint() : PIN;
    $('#tmStart').setAttribute('cx', PIN.x); $('#tmStart').setAttribute('cy', PIN.y);
    $('#tmPin').setAttribute('transform', 'translate(' + tp.x.toFixed(1) + ' ' + tp.y.toFixed(1) + ')');
    $('#tmTrail').setAttribute('points', (tr.drawn || [ROUTE[0]]).map(function (p) { return p[0] + ',' + p[1]; }).join(' '));
    var tg = trackGps(tp), away = Math.round(Math.hypot(tp.x - PIN.x, tp.y - PIN.y) * M_PER_UNIT);
    $('#trackDist').textContent = away + ' m from where you parked';
    $('#trackInfo').textContent = (timers.track ? 'Moving · ' : 'Stopped · ') + 'updated ' + (tr.log[0] ? tr.log[0].t : now()) + ' · every ' + s.settings.every;
    $('#trackLink').href = mapsUrl(tg);
    listItems($('#trackLog'), tr.log.length ? tr.log : [{ t: s.alertTime || now(), text: 'Waiting for the first GPS update…' }], timeRow);

    // History
    listItems($('#historyList'), s.log, function (l) {
      var li = el('li');
      li.appendChild(el('span', 'dot' + (l.kind === 'ok' ? ' dot--ok' : l.kind === 'warn' ? ' dot--warn' : '')));
      li.appendChild(el('span', 'grow', l.text));
      li.appendChild(el('time', null, l.t));
      return li;
    });

    // Settings
    $$('.seg').forEach(function (g) {
      var key = g.getAttribute('data-setting');
      $$('button', g).forEach(function (b) { b.setAttribute('aria-checked', String(b.textContent === s.settings[key])); });
    });
    $('#autoSwitch').setAttribute('aria-checked', String(s.autoDisarm));
    $('#smsShow').textContent = s.sms;

    // Simulator panel
    $('#mpu').textContent = s.moving ? 'MOTION!' : s.guard ? 'watching' : 'idle';
    $('#buzzer').textContent = s.moving ? 'ALARM' : s.pinging ? 'BEEPING' : 'quiet';
    var vibOn = s.screen === 'find' && mode === 'near' && ble && s.settings.vib !== 'Off' && !s.found;
    $('#phoneVib').textContent = s.screen === 'alert' ? 'alarm pattern' : vibOn ? z.vib : 'off';
    var walk = $('#simWalk');
    walk.textContent = s.walking ? 'Stop walking' : '2 · Walk back to it';
    walk.setAttribute('aria-pressed', String(s.walking));
    walk.className = 'btn ' + (s.walking ? 'btn--dark' : 'btn--outline');
    var under = $('#simUnder');
    under.textContent = s.underground ? 'Back outside' : 'Go underground';
    under.setAttribute('aria-pressed', String(s.underground));
    $('#simPower').textContent = s.power === 'main' ? 'Cut main power' : 'Restore main power';
    listItems($('#log'), s.log, timeRow);

    updateBuzz();
  }

  // ---------- Forms -------------------------------------------------------
  function fillForms() {
    var f = $('#spotForm');
    f.level.value = state.spot.level; f.zone.value = state.spot.zone; f.note.value = state.spot.note;
    $('#smsNumber').value = state.sms;
  }

  // ---------- Wire up -----------------------------------------------------
  document.addEventListener('click', function (e) {
    var g = e.target.closest('[data-go]');
    if (g) { go(g.getAttribute('data-go')); return; }
    if (e.target.closest('[data-action="ping"]')) ping();
  });

  $('#banner').addEventListener('click', function () {
    var target = this.getAttribute('data-target');
    this.hidden = true;
    if (target) go(target);
  });
  $$('.choice').forEach(function (b) {
    b.addEventListener('click', function () { state.vehicle = b.getAttribute('data-vehicle'); save(); render(); });
  });
  $('#pairBtn').addEventListener('click', pairNext);
  $('#pairCancel').addEventListener('click', pairCancel);
  $$('.toggle button').forEach(function (b) {
    b.addEventListener('click', function () { state.manualMode = b.getAttribute('data-mode'); render(); });
  });
  $('#dismissAlert').addEventListener('click', function () {
    stopTracking();
    addLog('App → Lokki Unit: guard OFF, alarm stopped (owner)', 'info');
    vibrate(0);
    set({ screen: 'home', guard: false });
  });
  $('#stopTrack').addEventListener('click', function () {
    stopTracking();
    addLog('App → Lokki Unit: tracking stopped, guard OFF', 'ok');
    set({ screen: 'home', guard: false });
  });
  $('#guardSwitch').addEventListener('click', function () {
    addLog('App → Lokki Unit: guard ' + (state.guard ? 'OFF' : 'ON'), 'info');
    set({ guard: !state.guard });
  });
  $('#autoSwitch').addEventListener('click', function () { set({ autoDisarm: !state.autoDisarm }); });

  $$('.seg').forEach(function (group) {
    var key = group.getAttribute('data-setting');
    group.getAttribute('data-options').split(',').forEach(function (opt) {
      var b = el('button', null, opt);
      b.type = 'button'; b.setAttribute('role', 'radio');
      b.addEventListener('click', function () {
        state.settings[key] = opt;
        addLog('App → Lokki Unit: ' + key + ' = ' + opt, 'info');
        render();
      });
      group.appendChild(b);
    });
  });

  $('#spotForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var f = e.target;
    state.spot = { level: f.level.value.trim() || 'Level ?', zone: f.zone.value.trim() || 'Zone ?', note: f.note.value.trim() };
    save();
    addLog('App: parking note saved', 'ok');
    go('home');
  });
  $('#photoInput').addEventListener('change', function (e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var img = $('#photoImg');
    img.src = URL.createObjectURL(file);
    img.hidden = false;
    $('#photoText').hidden = true;
  });

  $('#simLeave').addEventListener('click', leaveCar);
  $('#simWalk').addEventListener('click', toggleWalk);
  $('#simCloser').addEventListener('click', function () { setDistance(state.d * 0.75 - 1); });
  $('#simAway').addEventListener('click', function () { setDistance(state.d * 1.35 + 3); });
  $('#simUnder').addEventListener('click', toggleUnderground);
  $('#simMoved').addEventListener('click', vehicleMoved);
  $('#simPower').addEventListener('click', togglePower);
  $('#simReset').addEventListener('click', resetAll);

  var simTab = $('#simTab'), sim = $('#sim');
  simTab.addEventListener('click', function () {
    var open = !sim.classList.contains('is-open');
    sim.classList.toggle('is-open', open);
    simTab.setAttribute('aria-expanded', String(open));
  });

  // Open a screen from the link, e.g. index.html#find (handy for a demo).
  function fromHash() {
    var h = (location.hash || '').slice(1);
    var startAt = { find: START_M, 'find-near': 12, 'find-close': 2.6 };
    if (startAt[h] != null) { state.d = startAt[h]; state.guard = true; state.screen = 'find'; render(); return; }
    if (h === 'alert' || h === 'track') {
      state.guard = true; state.d = START_M; state.screen = 'home';
      vehicleMoved();
      if (h === 'track') { trackStep(); trackStep(); go('track'); }
      return;
    }
    if (h && $('[data-screen="' + h + '"]')) { state.screen = h; render(); }
  }
  window.addEventListener('hashchange', fromHash);

  fillForms();
  render();
  fromHash();
})();
