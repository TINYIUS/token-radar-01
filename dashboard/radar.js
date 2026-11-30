// Token Radar dashboard. Reads window.RADAR (written beside this page by
// main.ts), renders the ranked board, filters, sorting and a detail view
// with the model breakdown and farm plan for every protocol. No network:
// every byte shown comes from the local data file.
(function () {
  'use strict';

  var DATA = window.RADAR;
  var root = document.getElementById('rows');
  if (!DATA || !root) return;

  var params = new URLSearchParams(window.location.search);
  if (params.get('focus') === '1') document.body.classList.add('focus');
  var state = {
    tab: params.get('tab') === 'live' ? 'live' : 'board',
    q: params.get('q') || '',
    category: params.get('category') || 'all',
    chain: params.get('chain') || 'all',
    watchlist: params.get('watchlist') === '1',
    sort: params.get('sort') || 'implied',
    detail: params.get('detail') || null,
  };

  var money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return money.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(d) {
    if (d === null || d === undefined) return 'unknown';
    if (d >= 365) return (d / 365).toFixed(1) + 'y';
    return Math.round(d) + 'd';
  }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // The model in one function, recomputed in the page from the same figures
  // the program scored: TVL, 7-day change, age listed, chain spread.
  function impliedOf(row) {
    var m = DATA.model;
    var growth = Math.min(m.growth_cap, Math.max(m.growth_floor, row.change_7d === null ? 0 : row.change_7d));
    var growthMult = 1 + (growth / 100) * m.growth_weight;
    var age = row.age_days === null ? null : row.age_days;
    var maturity = age === null ? m.unknown_age_multiplier
      : m.maturity_floor + (Math.min(age, m.maturity_days) / m.maturity_days) * m.maturity_range;
    var chainMult = 1 + m.chain_bonus * Math.min(Math.max(row.chains.length - 1, 0), 5);
    return {
      value: Math.max(1, Math.round(row.tvl_usd * m.base_multiple * growthMult * maturity * chainMult)),
      growthMult: growthMult, maturity: maturity, chainMult: chainMult, growth: growth,
    };
  }

  // ---- controls -----------------------------------------------------------
  var qEl = document.getElementById('q');
  var catEl = document.getElementById('category');
  var chainEl = document.getElementById('chain');
  var wlEl = document.getElementById('watchlist');
  var sortEl = document.getElementById('sort');
  var tabBoard = document.getElementById('tab-board');
  var tabLive = document.getElementById('tab-live');

  function fillSelect(el, values, label) {
    var html = '<option value="all">' + label + '</option>';
    values.forEach(function (v) { html += '<option value="' + esc(v) + '">' + esc(v) + '</option>'; });
    el.innerHTML = html;
  }
  var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Uncategorised'; }))).sort();
  var chains = Array.from(new Set(DATA.rows.reduce(function (a, r) { return a.concat(r.chains); }, []))).sort();
  fillSelect(catEl, categories, 'All categories');
  fillSelect(chainEl, chains, 'All chains');
  qEl.value = state.q;
  catEl.value = state.category;
  chainEl.value = state.chain;
  wlEl.checked = state.watchlist;
  sortEl.value = state.sort;

  // ---- stats --------------------------------------------------------------
  var top = DATA.rows[0];
  document.getElementById('stats').innerHTML =
    stat(DATA.board_size, 'protocols ranked') +
    stat(DATA.watchlist_size, 'on the watchlist') +
    stat(fmtUsd(top ? top.implied_value_usd : 0), 'top implied value' + (top ? ' — ' + esc(top.name) : '')) +
    stat(DATA.live_size, 'live tokens set aside, at market value');
  function stat(big, label) {
    return '<div class="stat"><b>' + esc(String(big)) + '</b><span>' + esc(label) + '</span></div>';
  }

  // ---- filtering and sorting ----------------------------------------------
  function visibleRows() {
    var list = state.tab === 'live' ? DATA.live.slice() : DATA.rows.slice();
    if (state.tab === 'board') {
      var q = state.q.trim().toLowerCase();
      if (q) list = list.filter(function (r) {
        return r.name.toLowerCase().indexOf(q) >= 0 || r.slug.toLowerCase().indexOf(q) >= 0;
      });
      if (state.category !== 'all') list = list.filter(function (r) { return (r.category || 'Uncategorised') === state.category; });
      if (state.chain !== 'all') list = list.filter(function (r) { return r.chains.indexOf(state.chain) >= 0; });
      if (state.watchlist) list = list.filter(function (r) { return r.watchlist; });
    }
    var dir = -1;
    var key = state.sort;
    list.sort(function (a, b) {
      var av, bv;
      if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'change') { av = a.change_7d === null ? -9999 : a.change_7d; bv = b.change_7d === null ? -9999 : b.change_7d; }
      else if (key === 'age') { av = a.age_days === null ? -1 : a.age_days; bv = b.age_days === null ? -1 : b.age_days; }
      else if (key === 'name') { return a.name.localeCompare(b.name); }
      else { av = a.implied_value_usd !== undefined ? a.implied_value_usd : (a.mcap_usd || 0); bv = b.implied_value_usd !== undefined ? b.implied_value_usd : (b.mcap_usd || 0); }
      return (bv - av) * (dir === -1 ? 1 : -1) || (a.slug < b.slug ? -1 : 1);
    });
    return list;
  }

  function changeCell(n) {
    var cls = n === null ? '' : (n > 0 ? 'up' : (n < 0 ? 'down' : ''));
    return '<td class="num ' + cls + '">' + fmtPct(n) + '</td>';
  }

  function render() {
    tabBoard.setAttribute('aria-selected', state.tab === 'board' ? 'true' : 'false');
    tabLive.setAttribute('aria-selected', state.tab === 'live' ? 'true' : 'false');
    var list = visibleRows();
    var total = state.tab === 'live' ? DATA.live_size : DATA.board_size;
    document.getElementById('count').textContent =
      'Showing ' + list.length + ' of ' + total +
      (state.tab === 'live' ? ' live-token protocols (market value, not a modelled implied value).'
        : ' pre-token protocols, ranked by implied value.');
    if (list.length === 0) {
      root.innerHTML = '<tr><td colspan="8" class="empty">Nothing matches this filter. Clear the search or pick another category.</td></tr>';
    } else {
      root.innerHTML = list.map(function (r) {
        var value = state.tab === 'live' ? r.mcap_usd : r.implied_value_usd;
        var rankCell = state.tab === 'live' ? '<td class="num">&mdash;</td>'
          : '<td class="num rank">#' + r.rank + '</td>';
        var badge = r.watchlist ? '<span class="badge">Watchlist</span>' : '';
        return '<tr data-slug="' + esc(r.slug) + '" tabindex="0" class="' + (state.detail === r.slug ? 'selected' : '') + '">' +
          rankCell +
          '<td><span class="name">' + esc(r.name) + '</span>' + badge + '<span class="slug">' + esc(r.slug) + '</span></td>' +
          '<td>' + esc(r.category || '—') + '</td>' +
          '<td>' + esc(r.chains.slice(0, 3).join(', ') || '—') + '</td>' +
          '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
          changeCell(r.change_7d) +
          '<td class="num">' + fmtAge(state.tab === 'live' ? null : r.age_days) + '</td>' +
          '<td class="num"><strong>' + fmtUsd(value) + '</strong></td>' +
          '</tr>';
      }).join('');
    }
    renderDetail();
  }

  // ---- detail view ----------------------------------------------------------
  function findRow(slug) {
    for (var i = 0; i < DATA.rows.length; i++) if (DATA.rows[i].slug === slug) return DATA.rows[i];
    return null;
  }

  function renderDetail() {
    var box = document.getElementById('detail');
    var row = state.detail ? findRow(state.detail) : null;
    if (!row) {
      var first = visibleRows()[0];
      row = first && first.implied_value_usd !== undefined ? first : (DATA.rows[0] || null);
    }
    if (!row) { box.innerHTML = '<p class="note">No protocol selected.</p>'; return; }
    var calc = impliedOf(row);
    var base = Math.round(row.tvl_usd * DATA.model.base_multiple);
    var check = calc.value === row.implied_value_usd ? 'matches the board' : 'recomputed in this page';
    var bars = [
      ['TVL base', base / Math.max(1, row.implied_value_usd), fmtUsd(base)],
      ['Growth ×' + calc.growthMult.toFixed(2), calc.growthMult / 1.9, '×' + calc.growthMult.toFixed(2)],
      ['Maturity ×' + calc.maturity.toFixed(2), calc.maturity, '×' + calc.maturity.toFixed(2)],
      ['Chains ×' + calc.chainMult.toFixed(2), (calc.chainMult - 1) / 0.1, '×' + calc.chainMult.toFixed(2)],
    ];
    var steps = row.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    box.innerHTML =
      '<h2>' + esc(row.name) + '</h2>' +
      '<p class="sub">Rank #' + row.rank + ' &middot; ' + esc(row.slug) +
      (row.watchlist ? ' &middot; on the watchlist' : ' &middot; outside the watchlist') +
      ' &middot; records no token</p>' +
      '<div class="dgrid">' +
      '<div><b>' + fmtUsd(row.implied_value_usd) + '</b><span>Implied value (' + check + ')</span></div>' +
      '<div><b>' + fmtUsd(row.tvl_usd) + '</b><span>TVL</span></div>' +
      '<div><b>' + fmtPct(row.change_7d) + '</b><span>TVL change, 7 days</span></div>' +
      '<div><b>' + fmtAge(row.age_days) + '</b><span>Listed' + (row.listed_at ? ' since ' + esc(row.listed_at) : ' (date unknown)') + '</span></div>' +
      '<div><b>' + esc(row.category || '—') + '</b><span>Category</span></div>' +
      '<div><b>' + esc(row.chains.join(', ') || '—') + '</b><span>Chains</span></div>' +
      '</div>' +
      '<h3>Why it ranks here</h3>' +
      '<ul class="bars">' + bars.map(function (b) {
        return '<li><span>' + esc(b[0]) + '</span><span class="bar"><i style="width:' +
          Math.max(4, Math.min(100, Math.round(b[1] * 100))) + '%"></i></span><b>' + esc(b[2]) + '</b></li>';
      }).join('') + '</ul>' +
      '<p class="note">Base is TVL &times; 0.30; growth uses the clamped 7-day change; maturity ' +
      'rises with time listed and no token; chains add 2% per extra chain.</p>' +
      '<h3>How to farm it — ' + row.farm_steps.length + ' steps</h3>' +
      '<ol class="steps">' + steps + '</ol>' +
      '<p class="note">Each step states its cost and time. Implied value is this radar&rsquo;s own ' +
      'claim, not a promise that a token launches.</p>';
  }

  // ---- events ---------------------------------------------------------------
  root.addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (tr) { state.detail = tr.getAttribute('data-slug'); render(); }
  });
  root.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var tr = e.target.closest('tr[data-slug]');
    if (tr) { state.detail = tr.getAttribute('data-slug'); render(); }
  });
  document.querySelectorAll('th[data-sort]').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-sort');
      state.sort = k === 'implied' ? 'implied' : k;
      sortEl.value = state.sort;
      render();
    });
  });
  qEl.addEventListener('input', function () { state.q = qEl.value; render(); });
  catEl.addEventListener('change', function () { state.category = catEl.value; render(); });
  chainEl.addEventListener('change', function () { state.chain = chainEl.value; render(); });
  wlEl.addEventListener('change', function () { state.watchlist = wlEl.checked; render(); });
  sortEl.addEventListener('change', function () { state.sort = sortEl.value; render(); });
  tabBoard.addEventListener('click', function () { state.tab = 'board'; render(); });
  tabLive.addEventListener('click', function () { state.tab = 'live'; render(); });

  render();
})();
