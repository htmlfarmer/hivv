/**
 * HIVV AI Hub — the provider & bee management console composer.
 * ---------------------------------------------------------------------------
 * One page, ten capabilities, every number MEASURED or explicitly marked as
 * configuration. This file replaces the old inline <script> in aihub.html:
 * ZERO inline handlers — one delegated listener per event type, data-* on
 * every control (the database.html lesson, tests/test_inline_handlers.py).
 *
 * LAWS this file keeps:
 *   · null means NO DATA, never 0 — dash() renders every unknown as —.
 *   · every panel says where its numbers came from (title="source: …" in the
 *     markup, a source line under every panel built here).
 *   · the console law: the AUTO-LOAD set below contains ONLY doors that
 *     answer an anonymous browser. Operator doors (POST /api/free/*, PUT
 *     /api/control/*) and session doors (GET /api/keys) are fetched ONLY
 *     from an explicit click, and 401/403 renders an explanatory note —
 *     never a retry, never a blank box.
 *   · credentials: a stored key is written once and never read back. The
 *     gateway connections are copied through KEY_FIELDS — a whitelist — so
 *     this file is structurally incapable of displaying a secret.
 *   · no Math.random anywhere a measurement flows; no off-origin anything.
 *   · polling pauses when the tab is hidden (observatory law).
 *
 * AUTO-LOAD doors (all public — verified against the route code in
 * api/tests/provider-mgmt.test.js):
 *   /api/observatory/measure?days=7 · /api/control/{load-balancing,
 *   circuit-breakers,costs/summary,models,rate-limits/global} · /api/quota ·
 *   /api/provenance/stats?view=public&days=7 · /api/providers ·
 *   /api/free/{providers,status,observatory,models}
 * User-gated: GET/POST/PUT/DELETE /api/keys (session) · POST /api/free/
 * {probe,benchmark,discover,enable,disable,keys} · PUT /api/control/
 * load-balancing (operator) · GET /api/auth/csrf-token (only before a write).
 */
(function () {
  'use strict';

  var CYCLE_MS = 120000;          // 2 min — and only while the tab is visible
  var DAYS = 7;                   // the provenance/measure window

  // ── tiny helpers ───────────────────────────────────────────────────────
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    if (s === null || s === undefined) return '';
    var d = document.createElement('div');
    d.textContent = String(s);
    return d.innerHTML;
  }
  // null / undefined / '' → muted — ; a measured 0 still prints 0.
  function dash(v) {
    if (v === null || v === undefined || v === '') return '<span class="oh-dim">—</span>';
    return esc(v);
  }
  function num(v, digits) {
    if (v === null || v === undefined || v === '' || isNaN(Number(v))) return dash(null);
    return Number(v).toLocaleString(undefined,
      { maximumFractionDigits: digits === undefined ? 0 : digits });
  }
  function pct(v) {
    if (v === null || v === undefined || isNaN(Number(v))) return dash(null);
    return (Number(v) * 100).toFixed(Number(v) * 100 < 10 ? 1 : 0) + '%';
  }
  function ms(v) {
    if (v === null || v === undefined || isNaN(Number(v))) return dash(null);
    var n = Number(v);
    if (n < 1000) return Math.round(n) + ' ms';
    return (n / 1000).toFixed(1) + ' s';
  }
  function money(v, digits) {
    if (v === null || v === undefined || v === '' || isNaN(Number(v))) return dash(null);
    return '$' + Number(v).toFixed(digits === undefined ? 4 : digits);
  }
  function clock(ts) {
    if (!ts) return dash(null);
    var d = new Date(ts);
    if (isNaN(d.getTime())) return dash(null);
    return esc(d.toLocaleTimeString());
  }
  function ago(ts) {
    if (!ts) return dash(null);
    var t = new Date(ts).getTime();
    if (isNaN(t)) return dash(null);
    var s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return Math.round(s) + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  }
  function badge(text, cls) {
    return '<span class="oh-badge ' + (cls || 'oh-muted') + '">' + esc(text) + '</span>';
  }
  function kv(k, v) {
    return '<div class="oh-kv"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span></div>';
  }
  // headers/rows are built here; callers pass PRE-ESCAPED cells (esc() them).
  function table(headers, rows) {
    if (!rows.length) return '<div class="oh-empty">no rows — this source has nothing to report</div>';
    return '<table class="oh-table"><tr>' + headers.map(function (h) {
      var cls = h.charAt(0) === '#' ? ' class="num"' : '';
      return '<th' + cls + '>' + esc(h.replace(/^#/, '')) + '</th>';
    }).join('') + '</tr>' + rows.join('') + '</table>';
  }
  function note(msg, cls) {
    return '<div class="oh-note ' + (cls || '') + '">' + msg + '</div>';
  }
  function src(text) { return '<div class="oh-src">source: ' + text + '</div>'; }

  // The console law, rendered: an operator/session door answered 401/403.
  function deniedNote(data, what) {
    var m = data && data.error
      ? (typeof data.error === 'string' ? data.error : (data.error.message || ''))
      : '';
    return note('🔒 <b>' + esc(what) + '</b> — operator view required: run this from the hub '
      + 'host, sign in as an admin, or pass <code>X-Control-Token</code>.'
      + (m ? ' <span class="oh-dim">' + esc(m) + '</span>' : ''), 'deny');
  }
  function failNote(data, what) {
    var m = data && data.error
      ? (typeof data.error === 'string' ? data.error : (data.error.message || ''))
      : '';
    if (data && data.status === 401) return deniedNote(data, what);
    if (data && data.status === 403) return deniedNote(data, what);
    return note('⚠️ <b>' + esc(what) + '</b> did not answer'
      + (data && data.status ? ' (HTTP ' + esc(data.status) + ')' : ' (unreachable)')
      + (m ? ': <span class="oh-dim">' + esc(m) + '</span>' : '') + '', 'deny');
  }

  // ── fetching ───────────────────────────────────────────────────────────
  async function getJSON(url) {
    try {
      var r = await fetch(url, { cache: 'no-store' });
      var text = await r.text();
      var data = null;
      try { data = JSON.parse(text); } catch (_) { data = null; }
      if (r.status === 401 || r.status === 403) return { denied: true, status: r.status, data: data };
      if (!r.ok) return { error: true, status: r.status, data: data };
      return { data: data, status: r.status };
    } catch (e) {
      return { error: true, status: 0, data: null };
    }
  }

  // Writes. csrf=true only for the session doors (/api/keys) — the operator
  // doors gate on _operator() and carry no CSRF requirement.
  async function send(method, url, body, csrf) {
    var headers = { 'Content-Type': 'application/json' };
    if (csrf) {
      var t = await getJSON('/api/auth/csrf-token');
      if (!(t.data && t.data.csrfToken)) {
        return { denied: true, status: 401, data: { error: 'no CSRF token — sign in first' } };
      }
      headers['x-csrf-token'] = t.data.csrfToken;
    }
    try {
      var r = await fetch(url, {
        method: method, headers: headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      var text = await r.text();
      var data = null;
      try { data = JSON.parse(text); } catch (_) { data = null; }
      if (r.status === 401 || r.status === 403) return { denied: true, status: r.status, data: data };
      if (!r.ok) return { error: true, status: r.status, data: data };
      return { data: data, status: r.status };
    } catch (e) {
      return { error: true, status: 0, data: null };
    }
  }

  // ── the auto-load set — PUBLIC doors only (see header) ─────────────────
  var AUTO_DOORS = {
    measure: '/api/observatory/measure?days=' + DAYS,
    loadBalancing: '/api/control/load-balancing',
    breakers: '/api/control/circuit-breakers',
    costs: '/api/control/costs/summary',
    models: '/api/control/models',
    rateLimits: '/api/control/rate-limits/global',
    quota: '/api/quota',
    provenance: '/api/provenance/stats?view=public&days=' + DAYS,
    providers: '/api/providers',
    freeProviders: '/api/free/providers',
    freeStatus: '/api/free/status',
    freeObservatory: '/api/free/observatory',
    freeModels: '/api/free/models?limit=60'
  };
  // Session-gated: fetched ONLY from an explicit click (gwLoad below).
  var SESSION_DOORS = { keys: '/api/keys' };

  var state = {
    endpoints: [],
    found: [],
    modalMode: 'local',          // 'local' | 'gateway'
    gwKeys: [],                  // pick()-whitelisted rows only
    measure: null, measureAt: 0,
    lb: null,
    pools: [],
    cycleTimer: null
  };

  // ── credentials: the whitelist that makes a leak impossible ────────────
  // GET /api/keys already selects no secret; this copies ONLY these fields
  // out of the response, so no renderer can ever reach a credential field.
  var KEY_FIELDS = [
    'id', 'provider_id', 'key_name', 'api_endpoint', 'model', 'priority',
    'weight', 'is_active', 'is_shared', 'created_at', 'last_used_at',
    'total_requests', 'provider_name', 'provider_display_name'
  ];
  function pick(o, fields) {
    var out = {};
    if (!o) return out;
    fields.forEach(function (f) { out[f] = o[f]; });
    return out;
  }

  // ═══ TABS ═════════════════════════════════════════════════════════════
  function showTab(name) {
    document.querySelectorAll('.tab-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === name);
    });
    document.querySelectorAll('.tab-content').forEach(function (t) {
      t.style.display = (t.id === 'tab-' + name) ? 'block' : 'none';
    });
  }

  // ═══ CONSOLE-LOCAL ENDPOINTS (capability 1) ═══════════════════════════
  function loadEndpoints() {
    try {
      var raw = localStorage.getItem('hivv_endpoints');
      state.endpoints = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(state.endpoints)) state.endpoints = [];
    } catch (e) { state.endpoints = []; }
  }
  function saveEndpoints() {
    try { localStorage.setItem('hivv_endpoints', JSON.stringify(state.endpoints)); } catch (e) { /* private mode */ }
  }

  function modelsUrl(ep) {
    var u = String(ep.url || '').replace(/\/+$/, '');
    if (/\/chat\/completions$/.test(u)) return u.replace(/\/chat\/completions$/, '/models');
    if (/\/v1$/.test(u)) return u + '/models';
    return u + '/v1/models';
  }

  function renderEndpoints() {
    var list = $('endpoint-list');
    if (!list) return;
    if (state.endpoints.length === 0) {
      list.innerHTML = '<div class="empty-state"><div class="icon">🔍</div>'
        + '<p>No endpoints configured yet.</p>'
        + '<p style="margin-top: 8px;">Use the scanner or add manually below.</p></div>';
    } else {
      list.innerHTML = state.endpoints.map(function (ep, idx) {
        var prov = PROVIDER_INFO[ep.provider] || PROVIDER_INFO.custom;
        var latency = (typeof ep.latency === 'number') ? ep.latency : null;
        var latCls = latency === null ? '' : (latency < 200 ? ' fast' : latency < 1000 ? ' medium' : ' slow');
        var models = Array.isArray(ep.models) ? ep.models : [];
        return '<div class="endpoint-item ' + esc(ep.status || 'unknown') + '" data-ep="' + idx + '">'
          + '<div class="endpoint-icon">' + esc(prov.icon || '🤖') + '</div>'
          + '<div class="endpoint-info">'
          + '<div class="name">' + esc(ep.name) + '</div>'
          + '<div class="url">' + esc(ep.url) + '</div>'
          + (models.length
            ? '<div class="models-list">' + models.slice(0, 3).map(function (m) {
                return '<span class="model-tag">' + esc(m) + '</span>';
              }).join('')
              + (models.length > 3 ? '<span class="model-tag">+' + (models.length - 3) + '</span>' : '')
              + '</div>'
            : '')
          + '<div class="meta">' + (ep.tested_at ? 'probed ' + esc(ago(ep.tested_at)) + ' · ' + esc(clock(ep.tested_at)) : 'never probed')
          + (typeof ep.priority === 'number' ? ' · priority ' + esc(ep.priority) : '') + '</div>'
          + '</div>'
          + '<div class="endpoint-status">'
          + '<span class="status-badge status-' + esc(ep.status || 'unknown') + '">'
          + (ep.status === 'online' ? 'Online' : ep.status === 'offline' ? 'Offline' : 'Unknown')
          + '</span>'
          + '<div class="latency' + latCls + '">' + (latency === null ? '—' : '⏱ ' + esc(latency) + 'ms') + '</div>'
          + '<div class="latency">' + num(ep.probes || 0) + ' probe' + (ep.probes === 1 ? '' : 's') + '</div>'
          + '</div>'
          + '<div class="actions">'
          + '<button class="btn btn-sm btn-secondary" data-action="test" data-idx="' + idx + '">Test</button>'
          + '<button class="btn btn-sm btn-secondary" data-action="edit" data-idx="' + idx + '">Edit</button>'
          + '<button class="btn btn-sm btn-danger btn-sm" data-action="remove" data-idx="' + idx + '">Remove</button>'
          + '</div>'
          + '</div>';
      }).join('');
    }
    updateStats();
  }

  function updateStats() {
    var eps = state.endpoints;
    $('total-endpoints').textContent = String(eps.length);   // exact count of this list
    var probed = eps.filter(function (e) { return e.tested_at; });
    var online = eps.filter(function (e) { return e.status === 'online'; });
    $('online-count').textContent = probed.length
      ? online.length + ' online of ' + probed.length + ' probed'
      : '— (never probed)';

    var models = [];
    probed.forEach(function (e) {
      (e.models || []).forEach(function (m) { if (models.indexOf(m) < 0) models.push(m); });
    });
    $('total-models').textContent = probed.length ? String(models.length) : '—';

    var lats = eps.map(function (e) { return typeof e.latency === 'number' ? e.latency : null; })
      .filter(function (v) { return v !== null; });
    if (lats.length) {
      var avg = Math.round(lats.reduce(function (a, b) { return a + b; }, 0) / lats.length);
      $('avg-latency').textContent = avg + 'ms';
      var best = Math.min.apply(null, lats);
      var bestEp = eps.find(function (e) { return e.latency === best; });
      $('best-endpoint').textContent = bestEp ? bestEp.name : '—';
    } else {
      $('avg-latency').textContent = '—';
      $('best-endpoint').textContent = '—';
    }
  }

  async function testEndpoint(idx) {
    var ep = state.endpoints[idx];
    if (!ep) return;
    var row = document.querySelector('[data-ep="' + idx + '"]');
    if (row) row.classList.add('scanning');
    var start = Date.now();
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 10000);
    var status = 'offline', models = ep.models || [], err = '';
    try {
      var resp = await fetch(modelsUrl(ep), { signal: controller.signal });
      clearTimeout(timer);
      if (resp.ok) {
        var data = await resp.json();
        if (data.data) models = data.data.map(function (m) { return m.id; });
        else if (data.models) models = data.models.map(function (m) { return m.name || m.id; });
        else if (Array.isArray(data)) models = data.map(function (m) { return m.name || m.id; });
        status = 'online';
      } else {
        err = 'HTTP ' + resp.status;
      }
    } catch (e2) {
      clearTimeout(timer);
      err = e2 && e2.name === 'AbortError' ? 'timeout after 10s' : String((e2 && e2.message) || e2);
    }
    var latency = Date.now() - start;
    state.endpoints[idx] = Object.assign({}, ep, {
      status: status,
      latency: status === 'online' ? latency : null,
      models: models,
      probes: (ep.probes || 0) + 1,
      tested_at: Date.now()
    });
    saveEndpoints();
    renderEndpoints();
    showToast(status === 'online'
      ? '✓ ' + ep.name + ' — pass · ' + latency + 'ms · ' + clock(Date.now())
      : '✗ ' + ep.name + ' — fail (' + (err || 'unreachable') + ') · ' + clock(Date.now()));
  }

  async function refreshAllEndpoints() {
    showToast('Testing all ' + state.endpoints.length + ' endpoint(s)…');
    for (var i = 0; i < state.endpoints.length; i++) {
      await testEndpoint(i);
      await new Promise(function (r) { setTimeout(r, 300); });
    }
  }

  // ── edit modal ─────────────────────────────────────────────────────────
  function openModal(mode, idx) {
    state.modalMode = mode;
    $('edit-id').value = String(idx);
    if (mode === 'local') {
      var ep = state.endpoints[idx];
      if (!ep) return;
      $('modal-title').textContent = 'Edit endpoint (console-local)';
      $('edit-name').value = ep.name || '';
      $('edit-url').value = ep.url || '';
      $('edit-model').value = (ep.models && ep.models[0]) || '';
      $('edit-priority').value = ep.priority || 50;
      $('modal-overlay').classList.add('active');
    } else {
      var row = state.gwKeys.filter(function (k) { return String(k.id) === String(idx); })[0];
      if (!row) return;
      $('modal-title').textContent = 'Edit gateway connection';
      $('edit-name').value = row.key_name || '';
      $('edit-url').value = row.api_endpoint || '';
      $('edit-model').value = row.model || '';
      $('edit-priority').value = row.priority || 50;
      $('modal-overlay').classList.add('active');
    }
  }
  function closeModal() { $('modal-overlay').classList.remove('active'); }

  async function modalSave(e) {
    e.preventDefault();
    var idx = $('edit-id').value;
    if (state.modalMode === 'local') {
      var i = parseInt(idx, 10);
      if (!state.endpoints[i]) return closeModal();
      state.endpoints[i] = Object.assign({}, state.endpoints[i], {
        name: $('edit-name').value,
        url: $('edit-url').value,
        models: $('edit-model').value
          ? [$('edit-model').value]
          : (state.endpoints[i].models || []),
        priority: parseInt($('edit-priority').value, 10) || 50
      });
      saveEndpoints();
      renderEndpoints();
      closeModal();
      showToast('Endpoint updated');
      return;
    }
    var res = await send('PUT', '/api/keys/' + encodeURIComponent(idx), {
      key_name: $('edit-name').value,
      api_endpoint: $('edit-url').value,
      model: $('edit-model').value,
      priority: parseInt($('edit-priority').value, 10) || 50
    }, true);
    closeModal();
    if (res.denied) { $('gw-keys-out').innerHTML = deniedNote(res.data, 'editing a stored connection'); return; }
    if (res.error) { $('gw-keys-out').innerHTML = failNote(res.data, 'PUT /api/keys'); return; }
    showToast('Connection updated');
    gwLoad();
  }

  async function modalDelete() {
    var idx = $('edit-id').value;
    if (state.modalMode === 'local') {
      var i = parseInt(idx, 10);
      var ep = state.endpoints[i];
      if (!ep) return closeModal();
      if (!confirm('Remove "' + ep.name + '" from this console?')) return;
      state.endpoints.splice(i, 1);
      saveEndpoints();
      renderEndpoints();
      closeModal();
      showToast('Endpoint removed');
      return;
    }
    var row = state.gwKeys.filter(function (k) { return String(k.id) === String(idx); })[0];
    if (!row) return closeModal();
    if (!confirm('Delete the stored connection "' + (row.key_name || row.id) + '"? '
      + 'The encrypted key is destroyed with it.')) return;
    var res = await send('DELETE', '/api/keys/' + encodeURIComponent(idx), undefined, true);
    closeModal();
    if (res.denied) { $('gw-keys-out').innerHTML = deniedNote(res.data, 'deleting a stored connection'); return; }
    if (res.error) { $('gw-keys-out').innerHTML = failNote(res.data, 'DELETE /api/keys'); return; }
    showToast('Connection deleted');
    gwLoad();
  }

  function removeEndpoint(idx) {
    var ep = state.endpoints[idx];
    if (!ep) return;
    if (!confirm('Remove "' + ep.name + '" from this console?')) return;
    state.endpoints.splice(idx, 1);
    saveEndpoints();
    renderEndpoints();
    showToast('Endpoint removed');
  }

  // ── add / quick-add / scan ─────────────────────────────────────────────
  function addEndpoint(e) {
    e.preventDefault();
    var provider = $('add-provider').value;
    var host = $('add-host').value.trim();
    var url = $('add-url').value.trim();
    var model = $('add-model').value.trim();
    if (!url) {
      var port = (PROVIDER_INFO[provider] && PROVIDER_INFO[provider].defaultPort) || 8080;
      url = 'http://' + host + ':' + port;
    }
    state.endpoints.push({
      name: $('add-name').value,
      provider: provider,
      url: url,
      models: model ? [model] : [],
      priority: 50,
      status: 'unknown',
      shared: $('add-shared').checked,
      latency: null,
      probes: 0,
      tested_at: null
    });
    saveEndpoints();
    renderEndpoints();
    e.target.reset();
    showToast('Endpoint added — press Test to probe it');
    showTab('endpoints');
  }

  async function quickAdd(provider, host, port) {
    var url = 'http://' + host + ':' + port;
    var info = PROVIDER_INFO[provider] || PROVIDER_INFO.custom;
    showToast('Checking ' + info.name + ' at ' + host + ':' + port + '…');
    try {
      var resp = await fetch(url + info.modelsUrl, { signal: AbortSignal.timeout(5000) });
      if (!resp.ok) { showToast(info.name + ' not responding (' + resp.status + ')'); return; }
      var data = await resp.json();
      var models = [];
      if (data.data) models = data.data.map(function (m) { return m.id; });
      else if (data.models) models = data.models.map(function (m) { return m.name; });
      else if (Array.isArray(data)) models = data.map(function (m) { return m.name || (m.model && m.model.name); }).filter(Boolean);
      state.endpoints.push({
        name: info.name + ' @ ' + host, provider: provider, url: url,
        models: models, priority: 50, status: 'online', latency: null,
        probes: 1, tested_at: Date.now()
      });
      saveEndpoints();
      renderEndpoints();
      showToast('✓ ' + info.name + ' added with ' + models.length + ' model(s) · ' + clock(Date.now()));
    } catch (err) {
      showToast(info.name + ' unreachable: ' + (err && err.message ? err.message : err));
    }
  }

  async function startScan() {
    var target = $('scan-target').value.trim();
    if (!target) { showToast('Enter an IP or hostname'); return; }
    var ports = Array.prototype.slice
      .call(document.querySelectorAll('#tab-scan input[type="checkbox"]:checked'))
      .map(function (c) { return c.value; });
    if (!ports.length) { showToast('Select at least one port'); return; }

    var resultsEl = $('scan-results'), statusEl = $('scan-status');
    var progressEl = $('scan-progress'), foundEl = $('scan-found');
    resultsEl.style.display = 'block';
    statusEl.textContent = 'Scanning ' + target + '…';
    progressEl.style.width = '0%';
    foundEl.innerHTML = '';
    state.found = [];
    scanning = true;

    for (var i = 0; i < ports.length; i++) {
      if (!scanning) break;
      var port = ports[i];
      statusEl.textContent = 'Checking port ' + port + '…';
      progressEl.style.width = ((i + 1) / ports.length * 100) + '%';
      var url = 'http://' + target + ':' + port;
      try {
        var controller = new AbortController();
        var timer = setTimeout(function () { controller.abort(); }, 5000);
        var resp = await fetch(url + '/v1/models', { signal: controller.signal });
        clearTimeout(timer);
        if (resp.ok) {
          var data = await resp.json();
          var models = [];
          if (data.data) models = data.data.map(function (m) { return m.id; });
          else if (data.models) models = data.models.map(function (m) { return m.name; });
          state.found.push({ url: url, port: port, models: models });
          foundEl.innerHTML += '<div style="margin-bottom: 8px; padding: 8px; background: #0a2a1a; border-radius: 8px; border-left: 3px solid #00ff88;">'
            + '<strong style="color: #00ff88;">✓ Found ' + esc(target) + ':' + esc(port) + '</strong>'
            + (models.length
              ? '<div style="margin-top: 4px; font-size: 0.85em; color: #888;">Models: '
                + esc(models.slice(0, 5).join(', ')) + '</div>'
              : '')
            + '</div>';
        }
      } catch (e) { /* this port is not serving — expected for most ports */ }
      await new Promise(function (r) { setTimeout(r, 200); });
    }

    scanning = false;
    statusEl.textContent = state.found.length
      ? 'Found ' + state.found.length + ' endpoint(s)!'
      : 'No endpoints found.';
    if (state.found.length) {
      var b = document.createElement('button');
      b.className = 'btn btn-primary';
      b.setAttribute('data-action', 'add-found');
      b.style.marginTop = '12px';
      b.textContent = 'Add All Found Endpoints';
      foundEl.appendChild(b);
    }
  }

  function addFoundEndpoints() {
    var added = 0;
    state.found.forEach(function (f) {
      var provider = detectProvider(f.port);
      var info = PROVIDER_INFO[provider] || PROVIDER_INFO.custom;
      state.endpoints.push({
        name: info.name + ' @ ' + f.url.replace('http://', ''),
        provider: provider, url: f.url, models: f.models, priority: 50,
        status: 'online', latency: null, probes: 1, tested_at: Date.now()
      });
      added++;
    });
    saveEndpoints();
    renderEndpoints();
    showToast('Added ' + added + ' endpoint(s)');
    $('scan-results').style.display = 'none';
    state.found = [];
    showTab('endpoints');
  }

  function detectProvider(port) {
    var keys = Object.keys(PROVIDER_INFO);
    for (var i = 0; i < keys.length; i++) {
      if (PROVIDER_INFO[keys[i]].defaultPort === Number(port)) return keys[i];
    }
    return 'custom';
  }

  // ═══ GATEWAY CONNECTIONS — session door, user-gated (capabilities 1·2) ═
  async function gwLoad() {
    var out = $('gw-keys-out');
    out.innerHTML = '<div class="oh-empty">loading stored connections…</div>';
    var res = await getJSON(SESSION_DOORS.keys);
    if (res.denied) {
      out.innerHTML = deniedNote(res.data, 'stored connections (GET /api/keys)')
        + '<div class="oh-src">Sign in on this gateway (My Account) and press <b>List my gateway connections</b> again. '
        + 'Nothing here is fetched automatically — a browser without a session would only ever see 401.</div>';
      state.gwKeys = [];
      return;
    }
    if (res.error) {
      out.innerHTML = failNote(res.data, 'GET /api/keys')
        + '<div class="oh-src">A local-first gateway with no database has no stored connections — that is a legal configuration, not a fault.</div>';
      state.gwKeys = [];
      return;
    }
    var rows = (res.data && res.data.keys) || [];
    // THE WHITELIST: copy only KEY_FIELDS out of the response, so no field
    // outside this list can ever reach a renderer.
    state.gwKeys = rows.map(function (k) { return pick(k, KEY_FIELDS); });
    if (!state.gwKeys.length) {
      out.innerHTML = '<div class="oh-empty">no stored connections yet — add one below, or enable a free pool.</div>';
      return;
    }
    out.innerHTML = table(
      ['label', 'provider', 'model', '#priority', 'active', 'last used', '#requests', 'actions'],
      state.gwKeys.map(function (k) {
        return '<tr>'
          + '<td>' + dash(k.key_name) + '</td>'
          + '<td>' + dash(k.provider_display_name || k.provider_name) + '</td>'
          + '<td>' + dash(k.model) + '<br><span class="oh-dim">' + dash(k.api_endpoint) + '</span></td>'
          + '<td class="num">' + num(k.priority) + '</td>'
          + '<td>' + (k.is_active ? badge('active', 'oh-ok') : badge('disabled', 'oh-muted')) + '</td>'
          + '<td>' + (k.last_used_at ? esc(ago(k.last_used_at)) : dash(null)) + '</td>'
          + '<td class="num">' + num(k.total_requests) + '</td>'
          + '<td><button class="btn btn-sm btn-secondary" data-action="gw-edit" data-id="'
            + esc(k.id) + '">Edit</button> '
          + '<button class="btn btn-sm btn-danger btn-sm" data-action="gw-remove" data-id="'
            + esc(k.id) + '">Delete</button></td>'
          + '</tr>';
      })
    ) + '<div class="oh-src">' + state.gwKeys.length + ' connection(s) · the secret itself is not in this response and never will be</div>';
  }

  async function gwAdd(e) {
    e.preventDefault();
    var out = $('gw-add-out');
    out.innerHTML = '';
    var providerId = parseInt($('gw-provider').value, 10);
    if (!providerId) { out.innerHTML = note('Pick a provider first (the list comes from GET /api/providers).', 'deny'); return; }
    var res = await send('POST', '/api/keys', {
      provider_id: providerId,
      key_name: $('gw-name').value,
      key_value: $('gw-secret').value,
      api_endpoint: $('gw-endpoint').value || null,
      model: $('gw-model').value || null
    }, true);
    if (res.denied) { out.innerHTML = deniedNote(res.data, 'adding a connection (POST /api/keys)'); return; }
    if (res.error) { out.innerHTML = failNote(res.data, 'POST /api/keys'); return; }
    out.innerHTML = note('✓ connection stored — encrypted at rest, sealed from every read door. '
      + 'It is never shown again; the label above is all you get.', 'ok');
    e.target.reset();
    gwLoad();
  }

  // ═══ FREE-POOL CONNECTIONS (operator writes, public reads) ════════════
  function renderPools() {
    var out = $('pools-out');
    var pools = state.pools;
    if (!pools.length) { out.innerHTML = '<div class="oh-empty">no pools reported by GET /api/free/providers</div>'; return; }
    out.innerHTML = table(
      ['pool', 'access', 'privacy', 'credential', 'models', 'actions'],
      pools.map(function (p) {
        var keyCell = p.keyless
          ? badge('keyless', 'oh-muted')
          : (p.key_present ? badge('key stored', 'oh-ok') : badge('no key', 'oh-warn'));
        return '<tr>'
          + '<td><b>' + esc(p.name || p.id) + '</b><br><span class="oh-dim">' + esc(p.id) + '</span></td>'
          + '<td>' + dash(p.access) + '</td>'
          + '<td>' + dash(p.privacy_tier) + '</td>'
          + '<td>' + keyCell + '</td>'
          + '<td class="num">' + num(p.models) + '</td>'
          + '<td>'
          + '<button class="btn btn-sm btn-secondary" data-action="pool-enable" data-pool="'
            + esc(p.id) + '">Enable</button> '
          + '<button class="btn btn-sm btn-secondary" data-action="pool-disable" data-pool="'
            + esc(p.id) + '">Disable</button>'
          + '<br><span class="oh-dim">' + esc(p.how_to_add || '') + '</span>'
          + '</td>'
          + '</tr>';
      })
    );
    var sel = $('pk-provider');
    if (sel && sel.options.length <= 1) {
      sel.innerHTML = '<option value="">select a pool…</option>' + pools.map(function (p) {
        return '<option value="' + esc(p.id) + '">' + esc(p.name || p.id) + '</option>';
      }).join('');
    }
  }

  async function poolOp(action, poolId) {
    var out = $('pk-out');
    out.innerHTML = '<div class="oh-empty">working…</div>';
    var path = action === 'enable' ? '/api/free/enable/' : '/api/free/disable/';
    var res = await send('POST', path + encodeURIComponent(poolId), {}, false);
    if (res.denied) {
      out.innerHTML = deniedNote(res.data, 'POST /api/free/' + action)
        + '<div class="oh-src">Probing, enabling and key registration spend real quota or move real traffic — '
        + 'the door is operator-only by design (loopback · X-Control-Token · admin session).</div>';
      return;
    }
    if (res.error) { out.innerHTML = failNote(res.data, 'POST /api/free/' + action); return; }
    var msg = res.data && res.data.note ? res.data.note : 'done';
    out.innerHTML = note('✓ ' + esc(action) + ' ' + esc(poolId) + ': ' + esc(msg), 'ok');
    loadFree();
  }

  async function poolKeyAdd(e) {
    e.preventDefault();
    var out = $('pk-out');
    var provider = $('pk-provider').value;
    if (!provider) { out.innerHTML = note('Pick a pool first.', 'deny'); return; }
    var res = await send('POST', '/api/free/keys', {
      provider: provider,
      api_key: $('pk-secret').value,
      model: $('pk-model').value || undefined
    }, false);
    if (res.denied) {
      out.innerHTML = deniedNote(res.data, 'POST /api/free/keys')
        + '<div class="oh-src">The key is encrypted into ai_keys on the hub and the response confirms only '
        + '<b>that it was stored</b> — no door echoes it back.</div>';
      return;
    }
    if (res.error) { out.innerHTML = failNote(res.data, 'POST /api/free/keys'); return; }
    out.innerHTML = note('✓ ' + esc(provider) + ': ' + esc(res.data && res.data.note
      ? res.data.note : 'key stored'), 'ok');
    e.target.reset();
    loadFree();
  }

  // ═══ FAILOVER — read (cap 3) + write (cap 9) ══════════════════════════
  function renderLoadBalancing() {
    var out = $('lb-out');
    var res = state.lb;
    if (!res) { out.innerHTML = '<div class="oh-empty">loading gateway routing state…</div>'; return; }
    if (res.denied) { out.innerHTML = deniedNote(res.data, 'GET /api/control/load-balancing'); return; }
    if (res.error) { out.innerHTML = failNote(res.data, 'GET /api/control/load-balancing'); return; }
    var d = res.data || {};
    var aff = d.model_affinities ? Object.keys(d.model_affinities) : [];
    out.innerHTML =
        kv('strategy', dash(d.strategy))
      + kv('auto-failover', d.failover_enabled === true ? badge('enabled', 'oh-ok')
          : d.failover_enabled === false ? badge('disabled', 'oh-bad') : dash(null))
      + kv('canary %', d.canary_percent != null ? num(d.canary_percent) + '%' : dash(null))
      + kv('cascade protection', d.cascade_protection === true ? badge('on', 'oh-ok')
          : d.cascade_protection === false ? badge('off', 'oh-warn') : dash(null))
      + kv('cross-role fallback', d.allow_cross_role_fallback === true ? badge('allowed', 'oh-warn')
          : d.allow_cross_role_fallback === false ? badge('blocked', 'oh-muted') : dash(null))
      + kv('active nodes in the pool', d.current_active_nodes != null ? num(d.current_active_nodes) : dash(null))
      + kv('model affinities pinned', aff.length
          ? esc(aff.join(', '))
          : dash(null) + ' <span class="oh-dim">(none — models are free to route anywhere measurable)</span>');
    // mirror the measured values into the write form (cap 9)
    if (d.strategy) $('lb-strategy').value = d.strategy;
    if (d.failover_enabled !== undefined && d.failover_enabled !== null) {
      $('lb-failover').value = d.failover_enabled ? 'true' : 'false';
    }
    if (d.canary_percent != null) $('lb-canary').value = String(d.canary_percent);
  }

  async function saveRouting(e) {
    e.preventDefault();
    var out = $('lb-save-out');
    out.innerHTML = '<div class="oh-empty">saving…</div>';
    var body = {
      loadBalancing: $('lb-strategy').value,
      failoverEnabled: $('lb-failover').value === 'true',
      canaryPercent: parseInt($('lb-canary').value, 10) || 0
    };
    var res = await send('PUT', AUTO_DOORS.loadBalancing, body, false);
    if (res.denied) {
      out.innerHTML = deniedNote(res.data, 'PUT /api/control/load-balancing')
        + '<div class="oh-src">Nothing was saved. Run the gateway on this host or pass the control token — '
        + 'the gateway will not take routing writes from an unauthenticated browser.</div>';
      return;
    }
    if (res.error) { out.innerHTML = failNote(res.data, 'PUT /api/control/load-balancing'); return; }
    out.innerHTML = note('✓ saved — re-reading the measured value…', 'ok');
    state.lb = await getJSON(AUTO_DOORS.loadBalancing);
    renderLoadBalancing();
    setTimeout(function () { out.innerHTML = ''; }, 4000);
  }

  // ═══ MEASURE-driven panels (health · quotas · errors · costs) ═════════
  function renderHealth(freeObs, cbRes) {
    var out = $('health-out');
    var parts = [];
    var m = state.measure;
    if (!m) {
      parts.push('<div class="oh-empty">loading /api/observatory/measure…</div>');
    } else if (m.denied) parts.push(deniedNote(m.data, 'GET /api/observatory/measure'));
    else if (m.error) parts.push(failNote(m.data, 'GET /api/observatory/measure'));
    else {
      var d = m.data || {};
      var rel = d.reliability || {};

      // provider circuit breakers
      var br = rel.breakers;
      if (Array.isArray(br)) {
        parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:6px;">Provider circuit breakers</h3>');
        parts.push(br.length
          ? table(['provider', 'state', '#failures', '#successes', 'retry at'],
              br.map(function (b) {
                var st = String(b.state || '').toLowerCase();
                return '<tr><td>' + esc(b.provider) + '</td>'
                  + '<td>' + badge(b.state || 'unknown', st === 'open' ? 'oh-bad' : st === 'closed' ? 'oh-ok' : 'oh-warn') + '</td>'
                  + '<td class="num">' + num(b.failures) + '</td>'
                  + '<td class="num">' + num(b.successes) + '</td>'
                  + '<td>' + (b.retry_at ? esc(ago(b.retry_at)) : dash(null)) + '</td></tr>';
              }))
          : '<div class="oh-empty">no breaker has ever tripped — the router has not needed to fail over</div>');
      } else {
        parts.push('<div class="oh-empty">provider breaker state: no data from this source</div>');
      }

      // endpoint success recency (durable window)
      var eps = rel.endpoints;
      if (Array.isArray(eps)) {
        parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Endpoint reliability · last '
          + num(d.days) + ' days (provenance)</h3>');
        parts.push(table(['endpoint', '#requests', '#failures', 'success', 'avg'],
          eps.map(function (e2) {
            return '<tr><td>' + esc(e2.endpoint) + '</td>'
              + '<td class="num">' + num(e2.requests) + '</td>'
              + '<td class="num">' + num(e2.failures) + '</td>'
              + '<td class="num">' + pct(e2.success_rate === null || e2.success_rate === undefined
                  ? null : e2.success_rate / 100) + '</td>'
              + '<td class="num">' + ms(e2.avg_duration_ms) + '</td></tr>';
          })));
      }

      // source degradation, always visible
      if (d.sources) {
        parts.push('<div class="oh-src">sources: ' + Object.keys(d.sources).map(function (k) {
          var v = d.sources[k];
          return esc(k) + ' ' + (v === 'ok' ? '✓' : badge(String(v), v === 'ok' ? 'oh-ok' : 'oh-warn'));
        }).join(' · ') + '</div>');
      }
    }

    // node/model breakers (public control read)
    if (cbRes) {
      if (cbRes.denied) parts.push(deniedNote(cbRes.data, 'GET /api/control/circuit-breakers'));
      else if (cbRes.error) parts.push(failNote(cbRes.data, 'GET /api/control/circuit-breakers'));
      else {
        var rows = Array.isArray(cbRes.data) ? cbRes.data : [];
        parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Node / model circuit breakers</h3>');
        parts.push(rows.length
          ? table(['key', 'state', '#failures'], rows.map(function (b) {
              var st = String(b.state || '').toLowerCase();
              return '<tr><td>' + esc(b.key) + '</td><td>'
                + badge(b.state || 'unknown', st === 'open' ? 'oh-bad' : 'oh-ok') + '</td>'
                + '<td class="num">' + num(b.failures) + '</td></tr>';
            }))
          : '<div class="oh-empty">none open — no node or model is currently cut out</div>');
      }
    }

    // free-pool health (public)
    if (freeObs && freeObs.data && Array.isArray(freeObs.data.pools)) {
      parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Free pools · last verified</h3>');
      parts.push(table(['pool', 'status', '#ok', '#fail', '#429', 'EWMA', 'last verified'],
        freeObs.data.pools.map(function (p) {
          var st = String(p.status || 'unknown');
          return '<tr><td>' + esc(p.name || p.id) + '</td>'
            + '<td>' + badge(st, st === 'up' ? 'oh-ok' : st === 'down' ? 'oh-bad' : 'oh-warn') + '</td>'
            + '<td class="num">' + num(p.ok_count) + '</td>'
            + '<td class="num">' + num(p.fail_count) + '</td>'
            + '<td class="num">' + num(p.count_429) + '</td>'
            + '<td class="num">' + ms(p.ewma_latency_ms) + '</td>'
            + '<td>' + (p.last_verified_at ? esc(ago(p.last_verified_at)) : dash(null)) + '</td></tr>';
        })));
    } else if (freeObs && (freeObs.denied || freeObs.error)) {
      parts.push(failNote(freeObs.data, 'GET /api/free/observatory'));
    }

    out.innerHTML = parts.join('');
  }

  function renderQuota(freeStatus) {
    var out = $('quota-out');
    var parts = [];
    var m = state.measure;
    if (m && m.data && m.data.quota) {
      var q = m.data.quota;
      parts.push('<h3 style="color:#fff; font-size:0.95em;">Configured limits (defaults the gate enforces)</h3>');
      var lim = q.limits || {};
      parts.push(Object.keys(lim).length
        ? table(['limit', '#value'], Object.keys(lim).map(function (k) {
            return '<tr><td>' + esc(k) + '</td><td class="num">' + num(lim[k]) + '</td></tr>';
          }))
        : '<div class="oh-empty">no limits reported</div>');
      var c = q.consumption;
      parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Consumption today (hive-wide)</h3>');
      parts.push(c
        ? table(['metric', '#today'], [
            '<tr><td>requests</td><td class="num">' + num(c.requests_today) + '</td></tr>',
            '<tr><td>tokens</td><td class="num">' + num(c.tokens_today) + '</td></tr>',
            '<tr><td>cost</td><td class="num">' + money(c.cost_today) + '</td></tr>'
          ])
        : '<div class="oh-empty">no consumption recorded today — null, not 0</div>');
      parts.push(kv('quota rejections (in-process, since boot)',
        q.rejections === null || q.rejections === undefined
          ? dash(null) + ' <span class="oh-dim">(never recorded)</span>'
          : num(q.rejections)));
      if (q.note) parts.push('<div class="oh-src">' + esc(q.note) + '</div>');
    } else if (m && (m.denied || m.error)) {
      parts.push(failNote(m.data, 'GET /api/observatory/measure'));
    }

    // the caller's own session quota (public — anonymous has its own answer)
    if (state.quotaRes) {
      var qr = state.quotaRes;
      if (qr.denied) parts.push(deniedNote(qr.data, 'GET /api/quota'));
      else if (qr.error) parts.push(failNote(qr.data, 'GET /api/quota'));
      else if (qr.data) {
        var s = qr.data;
        parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">This session</h3>');
        parts.push(kv('session', s.is_anonymous === true ? badge('anonymous', 'oh-warn')
          : badge('signed in (user ' + s.user_id + ')', 'oh-ok')));
        parts.push(kv('allowed right now', s.allowed === true ? badge('yes', 'oh-ok') : badge('no', 'oh-bad')));
        var sl = s.limits || {}, sr = s.remaining || {};
        parts.push(Object.keys(sl).length
          ? table(['limit', '#configured', '#remaining'], Object.keys(sl).map(function (k) {
              return '<tr><td>' + esc(k) + '</td><td class="num">' + num(sl[k]) + '</td>'
                + '<td class="num">' + (sr[k] !== undefined ? num(sr[k]) : dash(null)) + '</td></tr>';
            }))
          : '');
        if (s.usage) {
          parts.push(table(['usage', '#value'], Object.keys(s.usage).map(function (k) {
            return '<tr><td>' + esc(k) + '</td><td class="num">' + num(s.usage[k]) + '</td></tr>';
          })));
        }
        if (s.message) parts.push('<div class="oh-src">' + esc(s.message) + '</div>');
      }
    }

    // the orchestrator's global gate (public read; 0 = unlimited BY CONFIG)
    if (state.rateRes && state.rateRes.data && typeof state.rateRes.data === 'object') {
      var g = state.rateRes.data;
      var gkeys = Object.keys(g);
      if (gkeys.length) {
        parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">'
          + 'Orchestrator global gate (configured)</h3>');
        parts.push(table(['limit', '#configured'], gkeys.map(function (k) {
          var v = g[k];
          var label = k === 'rpm' ? 'requests / minute'
            : k === 'rpd' ? 'requests / day'
            : k === 'rpm_' ? 'requests / month'
            : k;
          var shown = (v === 0) ? '0 <span class="oh-dim">(unlimited by config)</span>' : num(v);
          return '<tr><td>' + esc(label) + '</td><td class="num">' + shown + '</td></tr>';
        })));
      }
    }

    // per-pool headroom (public)
    if (freeStatus && freeStatus.data && Array.isArray(freeStatus.data.pools)) {
      parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Free-pool headroom (live)</h3>');
      parts.push(table(['pool', 'rpm', 'rpd', 'tpm', 'tpd', 'throttled', 'key'],
        freeStatus.data.pools.map(function (p) {
          function cell(x) {
            if (!x) return dash(null);
            if (x.remaining === null || x.remaining === undefined) return dash(null);
            return num(x.used) + '/' + num(x.limit);
          }
          return '<tr><td>' + esc(p.name || p.id) + '</td>'
            + '<td class="num">' + cell(p.rpm) + '</td>'
            + '<td class="num">' + cell(p.rpd) + '</td>'
            + '<td class="num">' + cell(p.tpm) + '</td>'
            + '<td class="num">' + cell(p.tpd) + '</td>'
            + '<td>' + (p.throttled_until ? esc(ago(p.throttled_until)) : dash(null)) + '</td>'
            + '<td>' + (p.key_present ? badge('stored', 'oh-ok') : badge('none', 'oh-warn')) + '</td></tr>';
        })));
      if (freeStatus.data.note) parts.push('<div class="oh-src">' + esc(freeStatus.data.note) + '</div>');
    } else if (freeStatus && (freeStatus.denied || freeStatus.error)) {
      parts.push(failNote(freeStatus.data, 'GET /api/free/status'));
    }

    out.innerHTML = parts.join('');
  }

  function renderErrors(provRes) {
    var out = $('errors-out');
    var parts = [];
    var m = state.measure;
    if (m && m.data && m.data.errors) {
      var e2 = m.data.errors;
      parts.push(kv('errors counted', num(e2.total)));
      parts.push(kv('timeouts', num(e2.timeouts)));
      parts.push(kv('timeout share', e2.timeout_share === null || e2.timeout_share === undefined
        ? dash(null) : pct(e2.timeout_share / 100)));
      var bc = e2.by_class || {};
      var keys = Object.keys(bc);
      parts.push(keys.length
        ? table(['class', '#count'], keys.map(function (k) {
            return '<tr><td>' + esc(k) + '</td><td class="num">' + num(bc[k]) + '</td></tr>';
          }))
        : '<div class="oh-empty">no error class has been recorded</div>');
      if (e2.window) parts.push('<div class="oh-src">' + esc(e2.window) + '</div>');
    } else if (m && (m.denied || m.error)) {
      parts.push(failNote(m.data, 'GET /api/observatory/measure'));
    } else {
      parts.push('<div class="oh-empty">no error statistics from this source</div>');
    }

    // durable window (provenance, view=public)
    if (provRes && provRes.data && provRes.data.data) {
      var p = provRes.data.data;
      var o = p.overall || {};
      var req = o.requests, fail = o.failures;
      parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Provenance window · last '
        + num(DAYS) + ' days (durable)</h3>');
      parts.push(table(['metric', '#value'], [
        '<tr><td>requests</td><td class="num">' + num(req) + '</td></tr>',
        '<tr><td>successes</td><td class="num">' + num(o.successes) + '</td></tr>',
        '<tr><td>failures</td><td class="num">' + num(fail) + '</td></tr>',
        '<tr><td>failure rate</td><td class="num">'
          + (req ? pct(fail / req) : dash(null)) + '</td></tr>',
        '<tr><td>avg duration</td><td class="num">' + ms(o.avg_duration_ms) + '</td></tr>',
        '<tr><td>duration p50 / p95</td><td class="num">'
          + ms(o.p50_duration_ms) + ' / ' + ms(o.p95_duration_ms) + '</td></tr>'
      ]));
      var be = p.by_endpoint || [];
      if (be.length) {
        parts.push(table(['endpoint', '#requests', '#failures', 'avg', 'cost'],
          be.slice(0, 10).map(function (x) {
            return '<tr><td>' + esc(x.endpoint) + '</td>'
              + '<td class="num">' + num(x.requests) + '</td>'
              + '<td class="num">' + num(x.failures) + '</td>'
              + '<td class="num">' + ms(x.avg_duration_ms) + '</td>'
              + '<td class="num">' + money(x.cost_usd) + '</td></tr>';
          })));
      }
    } else if (provRes && (provRes.denied || provRes.error)) {
      parts.push(failNote(provRes.data, 'GET /api/provenance/stats'));
    } else {
      parts.push('<div class="oh-empty">provenance window: no data (local-first gateway without a ledger)</div>');
    }
    out.innerHTML = parts.join('');
  }

  function renderCosts(provRes) {
    var out = $('costs-out');
    var parts = [];
    var m = state.measure;
    if (m && m.data && m.data.tokens) {
      var t = m.data.tokens;
      parts.push(table(['metric', '#value'], [
        '<tr><td>requests (window)</td><td class="num">' + num(t.requests) + '</td></tr>',
        '<tr><td>input tokens</td><td class="num">' + num(t.input) + '</td></tr>',
        '<tr><td>output tokens</td><td class="num">' + num(t.output) + '</td></tr>',
        '<tr><td>cost (window)</td><td class="num">' + money(t.cost_usd) + '</td></tr>'
      ]));
      parts.push('<div class="oh-src">window = last ' + num(t.days) + ' days of the durable provenance ledger · '
        + 'cost is summed from per-request cost_usd, which is <b>estimated</b> from unit prices where the provider reported no usage</div>');
    } else if (m && (m.denied || m.error)) {
      parts.push(failNote(m.data, 'GET /api/observatory/measure'));
    } else {
      parts.push('<div class="oh-empty">no token/cost window from this source</div>');
    }

    if (state.costsRes && state.costsRes.data) {
      var c = state.costsRes.data;
      parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Today (gateway cost ledger)</h3>');
      parts.push(kv('cost today', money(c.today && c.today.totalCost)));
      parts.push(kv('requests today', c.today && c.today.requests != null ? num(c.today.requests) : dash(null)));
      var pp = c.per_provider ? Object.keys(c.per_provider) : [];
      if (pp.length) {
        parts.push(table(['provider', '#input tok', '#output tok', 'cost (est.)'],
          pp.map(function (k) {
            var v = c.per_provider[k] || {};
            return '<tr><td>' + esc(k) + '</td>'
              + '<td class="num">' + num(v.inputTokens) + '</td>'
              + '<td class="num">' + num(v.outputTokens) + '</td>'
              + '<td class="num">' + money(v.estimatedCost) + '</td></tr>';
          })));
      }
      var pm = c.per_model ? Object.keys(c.per_model) : [];
      if (pm.length) {
        parts.push(table(['model', 'cost (est.)'], pm.slice(0, 12).map(function (k) {
          var v = c.per_model[k];
          var cost = (v && typeof v === 'object') ? (v.estimatedCost != null ? v.estimatedCost : v.cost) : v;
          return '<tr><td>' + esc(k) + '</td><td class="num">' + money(cost) + '</td></tr>';
        })));
      }
      if (!pp.length && !pm.length) {
        parts.push('<div class="oh-empty">no spend recorded today — the ledger starts when the first request lands</div>');
      }
    } else if (state.costsRes && (state.costsRes.denied || state.costsRes.error)) {
      parts.push(failNote(state.costsRes.data, 'GET /api/control/costs/summary'));
    }

    // per-bee cost over the window (provenance by_node, public view)
    if (provRes && provRes.data && provRes.data.data && Array.isArray(provRes.data.data.by_node)) {
      var bn = provRes.data.data.by_node;
      if (bn.length) {
        parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Cost by answering bee · last '
          + num(DAYS) + ' days</h3>');
        parts.push(table(['bee', '#requests', 'cost'],
          bn.slice(0, 10).map(function (x) {
            return '<tr><td>' + esc(x.node_id) + '</td>'
              + '<td class="num">' + num(x.requests) + '</td>'
              + '<td class="num">' + money(x.cost_usd) + '</td></tr>';
          })));
      }
    }
    out.innerHTML = parts.join('');
  }

  function renderModelsPanel(ctrlRes, freeRes) {
    var out = $('models-out');
    var parts = [];
    if (ctrlRes && ctrlRes.data && Array.isArray(ctrlRes.data)) {
      var bySource = {};
      ctrlRes.data.forEach(function (m) {
        var s = m.source || 'unknown';
        (bySource[s] = bySource[s] || []).push(m);
      });
      var srcs = Object.keys(bySource);
      if (srcs.length) {
        parts.push('<div class="oh-src">models advertised by bees, grouped by the source they came from</div>');
        parts.push(srcs.map(function (s) {
          var rows = bySource[s];
          var names = [];
          rows.forEach(function (r) { if (names.indexOf(r.name) < 0) names.push(r.name); });
          return '<div style="margin-top:8px;"><b style="color:#ffd93d;">' + esc(s) + '</b> · '
            + num(names.length) + ' model(s)<div class="models-list">'
            + names.slice(0, 20).map(function (n) {
                return '<span class="model-tag">' + esc(n) + '</span>';
              }).join('')
            + (names.length > 20 ? '<span class="model-tag">+' + (names.length - 20) + '</span>' : '')
            + '</div></div>';
        }).join(''));
      } else {
        parts.push('<div class="oh-empty">no bee is advertising a model right now</div>');
      }
    } else if (ctrlRes && (ctrlRes.denied || ctrlRes.error)) {
      parts.push(failNote(ctrlRes.data, 'GET /api/control/models'));
    }

    if (freeRes && freeRes.data && Array.isArray(freeRes.data.models)) {
      var fm = freeRes.data.models;
      parts.push('<h3 style="color:#fff; font-size:0.95em; margin-top:14px;">Free-pool registry · '
        + num(freeRes.data.total) + ' model(s)</h3>');
      parts.push(table(['model', 'pool', '#ctx', 'access', 'last verified'],
        fm.slice(0, 40).map(function (m) {
          return '<tr><td>' + esc(m.display_name || m.id) + '</td>'
            + '<td>' + esc(m.provider_id) + '</td>'
            + '<td class="num">' + num(m.context_length) + '</td>'
            + '<td>' + dash(m.access_type) + '</td>'
            + '<td>' + (m.last_verified ? esc(ago(m.last_verified)) : dash(null)) + '</td></tr>';
        })));
      if (fm.length > 40) {
        parts.push('<div class="oh-src">showing 40 of ' + num(freeRes.data.total)
          + ' — ask GET /api/free/models?limit=200 for the rest</div>');
      }
    } else if (freeRes && (freeRes.denied || freeRes.error)) {
      parts.push(failNote(freeRes.data, 'GET /api/free/models'));
    }
    out.innerHTML = parts.join('');
  }

  function renderProbePanel() {
    var out = $('probe-out');
    var pools = state.pools;
    var obs = state.freeObs;
    if (!pools.length) { out.innerHTML = '<div class="oh-empty">no pools from GET /api/free/providers</div>'; return; }
    var obsById = {};
    if (obs && obs.data && Array.isArray(obs.data.pools)) {
      obs.data.pools.forEach(function (p) { obsById[p.id] = p; });
    }
    out.innerHTML = table(
      ['pool', 'status', 'last verified', 'EWMA', 'models', 'probe'],
      pools.map(function (p) {
        var h = obsById[p.id] || {};
        var st = h.status || 'unknown';
        return '<tr><td><b>' + esc(p.name || p.id) + '</b></td>'
          + '<td>' + badge(String(st), st === 'up' ? 'oh-ok' : st === 'down' ? 'oh-bad' : 'oh-warn') + '</td>'
          + '<td>' + (h.last_verified_at ? esc(ago(h.last_verified_at)) + ' <span class="oh-dim">'
              + esc(clock(h.last_verified_at)) + '</span>' : dash(null)) + '</td>'
          + '<td class="num">' + ms(h.ewma_latency_ms) + '</td>'
          + '<td class="num">' + num(p.models) + '</td>'
          + '<td><button class="btn btn-sm btn-secondary" data-action="probe" data-pool="'
              + esc(p.id) + '">Probe</button> '
            + '<button class="btn btn-sm btn-secondary" data-action="bench" data-pool="'
              + esc(p.id) + '">Benchmark</button></td></tr>';
      })
    );
  }

  async function runProbe(kind, poolId) {
    var out = $('probe-results');
    var path = kind === 'probe' ? '/api/free/probe/' : '/api/free/benchmark/';
    var res = await send('POST', path + encodeURIComponent(poolId), {}, false);
    var at = clock(Date.now());
    if (res.denied) {
      out.insertAdjacentHTML('afterbegin', deniedNote(res.data, 'POST /api/free/' + kind + ' (' + poolId + ')'));
      return;
    }
    if (res.error) {
      out.insertAdjacentHTML('afterbegin', failNote(res.data, 'POST /api/free/' + kind + ' (' + poolId + ')'));
      return;
    }
    var d = res.data || {};
    var html;
    if (kind === 'probe') {
      var f = d.findings || {};
      var pass = d.ok === true;
      html = note((pass ? '✓ PASS' : '✗ FAIL') + ' · ' + esc(poolId)
        + (f.model ? ' · model ' + esc(f.model) : '')
        + (f.latency_ms != null ? ' · ' + esc(ms(f.latency_ms)) : '')
        + ' · tested ' + esc(at)
        + (d.error || f.error ? '<br><span class="oh-dim">' + esc(d.error || f.error) + '</span>' : '')
        + '<br><span class="oh-dim">models listed: ' + (f.models === null || f.models === undefined
            ? '—' : esc(f.models)) + ' · chat: ' + (f.chat == null ? '—' : esc(f.chat))
          + ' · tools: ' + (f.tools == null ? '—' : esc(f.tools)) + '</span>',
        pass ? 'ok' : 'deny');
    } else {
      var samples = Array.isArray(d.samples) ? d.samples : [];
      var good = samples.filter(function (s) { return s.ok; });
      var lats = good.map(function (s) { return s.latency_ms; }).filter(function (v) { return typeof v === 'number'; });
      var avgLat = lats.length ? Math.round(lats.reduce(function (a, b) { return a + b; }, 0) / lats.length) : null;
      var tps = d.tokens_per_sec != null ? d.tokens_per_sec
        : (d.avg_tokens_per_sec != null ? d.avg_tokens_per_sec : null);
      html = note((good.length ? '✓ PASS' : '✗ FAIL') + ' · ' + esc(poolId)
        + (d.model ? ' · model ' + esc(d.model) : '')
        + ' · ' + esc(num(good.length)) + '/' + esc(num(samples.length)) + ' runs ok'
        + (avgLat != null ? ' · avg ' + esc(ms(avgLat)) : '')
        + (tps != null ? ' · ' + esc(num(tps, 1)) + ' tok/s' : '')
        + ' · tested ' + esc(at)
        + (d.error ? '<br><span class="oh-dim">' + esc(d.error) + '</span>' : ''),
        good.length ? 'ok' : 'deny');
    }
    out.insertAdjacentHTML('afterbegin', html);
    loadFree(); // refresh the public last-verified columns
  }

  async function runDiscovery() {
    var out = $('discover-out');
    out.innerHTML = '<div class="oh-empty">discovering… (operator-only: it writes rows)</div>';
    var res = await send('POST', '/api/free/discover', {}, false);
    if (res.denied) {
      out.innerHTML = deniedNote(res.data, 'POST /api/free/discover')
        + '<div class="oh-src">Discovery writes discovered catalogues into the registry — run it from the hub host '
        + '(or as an admin). The public catalogue below needs no such gate.</div>';
      return;
    }
    if (res.error) { out.innerHTML = failNote(res.data, 'POST /api/free/discover'); return; }
    var results = (res.data && res.data.results) || [];
    out.innerHTML = table(['pool', 'found', 'written', 'result'],
      results.map(function (r) {
        return '<tr><td>' + esc(r.pool) + '</td>'
          + '<td class="num">' + num(r.found) + '</td>'
          + '<td class="num">' + num(r.written) + '</td>'
          + '<td>' + (r.ok ? badge('discovered', 'oh-ok') : badge(r.error || 'failed', 'oh-bad')) + '</td></tr>';
      }));
    loadFree();
  }

  // ═══ loading ══════════════════════════════════════════════════════════
  async function loadMeasure() {
    state.measure = await getJSON(AUTO_DOORS.measure);
    state.measureAt = Date.now();
    renderHealth(state.freeObs, state.cbRes);
    renderQuota(state.freeStatus);
    renderErrors(state.provRes);
    renderCosts(state.provRes);
  }

  async function loadFree() {
    var results = await Promise.all([
      getJSON(AUTO_DOORS.freeProviders),
      getJSON(AUTO_DOORS.freeStatus),
      getJSON(AUTO_DOORS.freeObservatory),
      getJSON(AUTO_DOORS.freeModels)
    ]);
    var fp = results[0], fs = results[1], fo = results[2], fm = results[3];
    if (fp.data && Array.isArray(fp.data.pools)) state.pools = fp.data.pools;
    state.freeStatus = fs;
    state.freeObs = fo;
    state.freeModelsRes = fm;
    renderPools();
    renderQuota(fs);
    renderHealth(fo, state.cbRes);
    renderProbePanel();
    renderModelsPanel(state.modelsRes, fm);
  }

  async function loadPublic() {
    var results = await Promise.all([
      getJSON(AUTO_DOORS.loadBalancing),
      getJSON(AUTO_DOORS.breakers),
      getJSON(AUTO_DOORS.costs),
      getJSON(AUTO_DOORS.models),
      getJSON(AUTO_DOORS.quota),
      getJSON(AUTO_DOORS.provenance),
      getJSON(AUTO_DOORS.providers),
      getJSON(AUTO_DOORS.rateLimits)
    ]);
    state.lb = results[0];
    state.cbRes = results[1];
    state.costsRes = results[2];
    state.modelsRes = results[3];
    state.quotaRes = results[4];
    state.provRes = results[5];
    state.providersRes = results[6];
    state.rateRes = results[7];

    renderLoadBalancing();
    fillProviderSelect(state.providersRes);
    renderModelsPanel(state.modelsRes, state.freeModelsRes);
    renderQuota(state.freeStatus);
    renderErrors(state.provRes);
    renderCosts(state.provRes);
    renderHealth(state.freeObs, state.cbRes);
  }

  function fillProviderSelect(res) {
    var sel = $('gw-provider');
    if (!sel) return;
    if (res && res.data && Array.isArray(res.data.providers) && res.data.providers.length) {
      sel.innerHTML = '<option value="">select a provider…</option>' + res.data.providers.map(function (p) {
        return '<option value="' + esc(p.id) + '">' + esc(p.display_name || p.name) + '</option>';
      }).join('');
    } else {
      sel.innerHTML = '<option value="">unavailable — no provider list (no database?)</option>';
    }
  }

  async function cycle() {
    if (document.hidden) return;              // paused when the tab is hidden
    try {
      await Promise.all([loadMeasure(), loadPublic(), loadFree()]);
    } catch (e) { /* one bad cycle must not kill the loop */ }
  }

  // ═══ toast ════════════════════════════════════════════════════════════
  function showToast(msg) {
    var existing = document.querySelector('.toast');
    if (existing) existing.remove();
    var toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = msg;
    document.body.appendChild(toast);
    setTimeout(function () { toast.remove(); }, 4000);
  }

  // ═══ ONE delegated listener per event type (no inline handlers) ════════
  function onClick(e) {
    if (!e.target || !e.target.closest) return;
    var tab = e.target.closest('.tab-btn');
    if (tab) { showTab(tab.getAttribute('data-tab')); return; }

    var el = e.target.closest('[data-action]');
    if (!el) return;
    var action = el.getAttribute('data-action');
    var idx = el.getAttribute('data-idx');
    var pool = el.getAttribute('data-pool');

    switch (action) {
      case 'refresh-all': refreshAllEndpoints(); break;
      case 'test': testEndpoint(parseInt(idx, 10)); break;
      case 'edit': openModal('local', idx); break;
      case 'remove': removeEndpoint(parseInt(idx, 10)); break;
      case 'quickadd':
        quickAdd(el.getAttribute('data-provider'), el.getAttribute('data-host'),
          el.getAttribute('data-port'));
        break;
      case 'scan': startScan(); break;
      case 'add-found': addFoundEndpoints(); break;
      case 'modal-cancel': closeModal(); break;
      case 'modal-delete': modalDelete(); break;
      case 'gw-load': gwLoad(); break;
      case 'gw-edit': openModal('gateway', idx === null ? el.getAttribute('data-id') : idx); break;
      case 'gw-remove':
        state.modalMode = 'gateway';
        $('edit-id').value = el.getAttribute('data-id');
        modalDelete();
        break;
      case 'pools-reload': loadFree(); break;
      case 'pool-enable': poolOp('enable', pool); break;
      case 'pool-disable': poolOp('disable', pool); break;
      case 'probe': runProbe('probe', pool); break;
      case 'bench': runProbe('benchmark', pool); break;
      case 'discover': runDiscovery(); break;
      case 'lb-reload':
        getJSON(AUTO_DOORS.loadBalancing).then(function (r) { state.lb = r; renderLoadBalancing(); });
        break;
      case 'measure-reload': loadMeasure(); break;
      case 'quota-reload':
        getJSON(AUTO_DOORS.quota).then(function (r) { state.quotaRes = r; renderQuota(state.freeStatus); });
        loadMeasure();
        break;
      case 'models-reload':
        Promise.all([getJSON(AUTO_DOORS.models), getJSON(AUTO_DOORS.freeModels)])
          .then(function (rs) {
            state.modelsRes = rs[0];
            renderModelsPanel(rs[0], rs[1]);
          });
        break;
      default: break;
    }
  }

  function onSubmit(e) {
    if (!e.target || !e.target.closest) return;
    var form = e.target.closest('form[data-form]');
    if (!form) return;
    switch (form.getAttribute('data-form')) {
      case 'add': addEndpoint(e); break;
      case 'edit': modalSave(e); break;
      case 'gw-add': gwAdd(e); break;
      case 'pool-key': poolKeyAdd(e); break;
      case 'routing': saveRouting(e); break;
      default: break;
    }
  }

  // ═══ boot ═════════════════════════════════════════════════════════════
  var PROVIDER_INFO = {
    lmstudio: { name: 'LM Studio', icon: '💻', defaultPort: 1234, modelsUrl: '/v1/models' },
    ollama: { name: 'Ollama', icon: '🦙', defaultPort: 11434, modelsUrl: '/api/tags' },
    llamacpp: { name: 'llama.cpp', icon: '🔧', defaultPort: 8080, modelsUrl: '/v1/models' },
    vllm: { name: 'vLLM', icon: '🚀', defaultPort: 8000, modelsUrl: '/v1/models' },
    textgen: { name: 'Text Generation', icon: '📝', defaultPort: 5000, modelsUrl: '/v1/models' },
    oobabooga: { name: 'Oobabooga', icon: '🎭', defaultPort: 5000, modelsUrl: '/v1/models' },
    koboldcpp: { name: 'KoboldCPP', icon: '🏰', defaultPort: 5000, modelsUrl: '/v1/models' },
    localai: { name: 'LocalAI', icon: '🤖', defaultPort: 8080, modelsUrl: '/v1/models' },
    custom: { name: 'Custom', icon: '⚙️', defaultPort: 0, modelsUrl: '/v1/models' }
  };
  var scanning = false;

  function start() {
    loadEndpoints();
    document.addEventListener('click', onClick);
    document.addEventListener('submit', onSubmit);
    renderEndpoints();
    cycle();
    state.cycleTimer = setInterval(cycle, CYCLE_MS);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) cycle();         // refresh immediately on return
    });
    if (window.HIVVLive && HIVVLive.start) HIVVLive.start();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
