/* public_html/js/feedback-queue.js — THE QUEUE, for the operator.
 *
 * Every report filed by a person or an AI lives in one table. Until now the
 * only way to see it was SQL: the public door showed a caller their OWN
 * rows, and there was no board at all. This page is that board.
 *
 * THE LAWS IT KEEPS
 *   · the console law — a browser never fires a request that can only 401.
 *     It asks /api/feedback/access (public, and it says only "may you see
 *     it?") and asks the queue ONLY when the answer is yes.
 *   · null is not zero — a count that was not measured renders as an em dash.
 *   · no inline handlers — one addEventListener on a stable ancestor, and
 *     every value is written as TEXT, never as markup.
 *   · the shared cadence — one poll, paused when the tab is hidden.
 */
(function () {
  'use strict';

  var gate = document.getElementById('gate');
  var watcherBox = document.getElementById('watcher');
  var countsBox = document.getElementById('counts');
  var listBox = document.getElementById('list');

  function num(v) {
    if (v === null || v === undefined) return '—';
    return String(v);
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function when(iso) {
    if (!iso) return '—';
    try { return String(iso).slice(0, 16).replace('T', ' '); } catch (_e) { return '—'; }
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function renderWatcher(st) {
    if (!st) return;
    clear(watcherBox);
    watcherBox.hidden = false;
    watcherBox.setAttribute('title', 'source: GET /api/feedback/triage');
    var head = el('div', 'row');
    head.appendChild(el('strong', null, 'The watcher'));
    head.appendChild(el('span', 'pill ' + (st.enabled ? 'ok' : 'warn'),
      st.enabled ? 'running' : 'disabled'));
    watcherBox.appendChild(head);
    var facts = el('div', 'facts');
    facts.appendChild(el('span', null, 'interval: ' + num(st.interval_s) + 's'));
    facts.appendChild(el('span', null, 'board: ' + num(st.board_size) + ' models'));
    facts.appendChild(el('span', null, 'waiting: ' + num(st.waiting)));
    facts.appendChild(el('span', null, 'model available: ' + (st.router ? 'yes' : 'no')));
    watcherBox.appendChild(facts);
    var last = st.last_sweep;
    var line = el('div', 'meta');
    if (last) {
      line.textContent = 'last sweep ' + when(last.at) + ' — swept ' + num(last.swept)
        + ', not triaged ' + num(last.skipped)
        + (last.skipped && last.skipped !== null && typeof last.skipped === 'string'
          ? ' (' + last.skipped + ')' : '');
    } else {
      line.textContent = 'last sweep: none yet — the watcher starts with the gateway.';
    }
    watcherBox.appendChild(line);
  }

  function renderCounts(summary) {
    if (!summary) return;
    clear(countsBox);
    countsBox.hidden = false;
    countsBox.setAttribute('title', 'source: GET /api/feedback/queue');
    var byStatus = summary.by_status || {};
    var byType = summary.by_type || {};
    var row = el('div', 'row');
    row.appendChild(el('strong', null, 'By status'));
    var keys = Object.keys(byStatus).sort();
    if (!keys.length) row.appendChild(el('span', 'meta', 'no reports yet'));
    keys.forEach(function (k) {
      row.appendChild(el('span', 'pill', k + ' ' + num(byStatus[k])));
    });
    countsBox.appendChild(row);
    var row2 = el('div', 'row');
    row2.appendChild(el('strong', null, 'By type'));
    Object.keys(byType).sort().forEach(function (k) {
      row2.appendChild(el('span', 'pill alt', k + ' ' + num(byType[k])));
    });
    countsBox.appendChild(row2);
  }

  function renderQueue(items) {
    clear(listBox);
    listBox.hidden = false;
    listBox.setAttribute('title', 'source: GET /api/feedback/queue');
    if (!items || !items.length) {
      listBox.appendChild(el('div', 'item', '✓ no reports in the queue'));
      return;
    }
    var table = el('table');
    var head = el('tr');
    ['#', 'type', 'status', 'age', 'triage', 'report', 'reply'].forEach(function (h) {
      head.appendChild(el('th', null, h));
    });
    table.appendChild(head);
    items.forEach(function (fb) {
      var tr = el('tr');
      tr.appendChild(el('td', 'id', '#' + num(fb.id)));
      tr.appendChild(el('td', null, fb.type || '—'));
      tr.appendChild(el('td', 'status ' + (fb.status || ''), fb.status || '—'));
      tr.appendChild(el('td', null, fb.age_days === null || fb.age_days === undefined
        ? '—' : fb.age_days + 'd'));
      var tri = fb.triage || {};
      tr.appendChild(el('td', null, tri.cls ? (tri.cls + ' · ' + (tri.severity || '—'))
        : '—'));
      var msg = el('td', 'msg');
      msg.appendChild(el('div', 'subject', fb.subject || '(no subject)'));
      msg.appendChild(el('div', 'body', String(fb.message || '').slice(0, 240)));
      tr.appendChild(msg);
      var reply = el('td', 'reply');
      reply.textContent = fb.review_notes ? String(fb.review_notes) : '—';
      tr.appendChild(reply);
      table.appendChild(tr);
    });
    listBox.appendChild(table);
  }

  function load() {
    fetch('/api/feedback/access', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (acc) {
        if (!acc || !acc.admin) {
          gate.textContent = 'The queue is operator-only. Sign in as an admin, or run '
            + '`hivv feedback --all` on the hub box.';
          gate.className = 'item note';
          return null;
        }
        gate.textContent = 'operator view · every report filed by a person or an AI.';
        gate.className = 'item ok';
        return Promise.all([
          fetch('/api/feedback/queue?limit=100', { cache: 'no-store' })
            .then(function (r) { return r.json(); }),
          fetch('/api/feedback/triage', { cache: 'no-store' })
            .then(function (r) { return r.json(); }),
        ]);
      })
      .then(function (both) {
        if (!both) return;
        renderWatcher(both[1]);
        renderCounts((both[0] || {}).summary);
        renderQueue((both[0] || {}).items);
      })
      .catch(function (e) {
        gate.textContent = 'could not reach the hub: ' + e.message;
        gate.className = 'item warn';
      });
  }

  if (window.HIVVcadence && typeof window.HIVVcadence.register === 'function') {
    window.HIVVcadence.register({
      name: 'feedback-queue', mechanism: 'poll', intervalMs: 15000, run: load,
    });
  } else {
    load();
    setInterval(load, 15000);
  }
})();
