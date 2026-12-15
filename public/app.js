(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const nf = new Intl.NumberFormat('en-US');
  const SLOT_MS = 5 * 60 * 1000;
  const CORES = Math.min(64, navigator.hardwareConcurrency || 4);

  const state = {
    address: '',
    mining: false,
    workers: [],
    job: null,
    jobAt: 0,
    threads: Math.max(1, Math.floor(CORES / 2)),
    hashes: 0,
    rate: 0,
    lastTick: performance.now(),
    startedAt: 0,
    accepted: 0,
    lastAccepted: 0,
    cappedNoted: false,
    netErrAt: 0,
    stats: null,
    seenDrops: null,
  };

  // ------------------------------------------------------------ formatting
  const fmtBtc = (sats) => (sats / 1e8).toFixed(8);
  const fmtSats = (sats) => nf.format(Math.floor(sats));
  const fmtUsd = (sats, usd) => '$' + nf.format(Math.round((sats / 1e8) * usd * 100) / 100);
  function fmtHash(h) {
    const units = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s'];
    let i = 0;
    while (h >= 1000 && i < units.length - 1) {
      h /= 1000;
      i++;
    }
    const n = h >= 100 || i === 0 ? Math.round(h).toString() : h >= 10 ? h.toFixed(1) : h.toFixed(2);
    return [n, units[i]];
  }
  function fmtDiff(d) {
    if (d >= 1e9) return (d / 1e9).toFixed(2) + 'G';
    if (d >= 1e6) return (d / 1e6).toFixed(2) + 'M';
    if (d >= 1e3) return (d / 1e3).toFixed(0) + 'k';
    return String(d);
  }
  function ago(ts) {
    const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  }
  function clock(ms) {
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }
  const pct = (p) => (p >= 10 ? p.toFixed(1) : p > 0 ? p.toFixed(p >= 0.01 ? 2 : 4) : '0') + '%';
  const mask = (a) => `${a.slice(0, 7)}…${a.slice(-5)}`;
  const shortTx = (t) => `${t.slice(0, 6)}…${t.slice(-6)}`;
  const plural = (n, word) => `${nf.format(n)} ${word}${n === 1 ? '' : 's'}`;
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function txLink(txid) {
    const a = el('a', 'tx', shortTx(txid) + ' ↗');
    a.href = `https://mempool.space/tx/${txid}`;
    a.target = '_blank';
    a.rel = 'noopener';
    a.title = 'View this transaction on mempool.space';
    return a;
  }
  function feedRow(amount, meta, ...side) {
    const li = el('li');
    const what = el('div', 'what');
    what.append(el('span', 'amt', amount), el('span', 'meta', meta));
    const s = el('div', 'side');
    s.append(...side);
    li.append(what, s);
    return li;
  }
  function setValue(id, number, unit) {
    const n = $(id);
    n.replaceChildren(number, el('small', '', unit));
  }

  // A new version of the forge takes over without going down, but one request can land on the server
  // that is just leaving. Those (and brief network blips) are retried quietly.
  async function api(path, body) {
    const init = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined;
    let r;
    for (let attempt = 0; ; attempt++) {
      try {
        r = await fetch(path, init);
        if (r.status < 502 || r.status > 504 || attempt >= 4) break;
      } catch (err) {
        if (attempt >= 4) throw err;
      }
      await new Promise((done) => setTimeout(done, 300 * 2 ** attempt));
    }
    let data = {};
    try {
      data = await r.json();
    } catch {
      /* empty body */
    }
    return { ok: r.ok, status: r.status, data };
  }

  // ------------------------------------------------------------ log
  const logEl = $('log');
  function log(text, cls) {
    const row = el('div', cls || '');
    row.append(el('span', 't', new Date().toLocaleTimeString('en-GB')), text);
    logEl.append(row);
    while (logEl.childElementCount > 80) logEl.firstElementChild.remove();
    logEl.scrollTop = logEl.scrollHeight;
  }

  // ------------------------------------------------------------ site stats
  function setLink(id, url) {
    const a = $(id);
    a.hidden = !url;
    if (url) a.href = url;
  }

  function renderStats(s) {
    state.stats = s;
    const tick = '$' + s.ticker;
    document.querySelectorAll('[data-ticker]').forEach((n) => {
      if (n.textContent !== tick) n.textContent = tick;
    });

    $('sPaid').textContent = fmtBtc(s.paidSats);
    $('sPaidUsd').textContent = s.usd ? `≈ ${fmtUsd(s.paidSats, s.usd)}` : `${fmtSats(s.paidSats)} sats`;
    const [n, u] = fmtHash(s.netHashrate);
    setValue('sNet', n, u);
    $('sActive').textContent = nf.format(s.activeMiners);
    $('sDist').textContent = fmtBtc(s.distributedSats);
    $('sIncoming').textContent = s.incomingSats > 0
      ? `+${fmtSats(s.incomingSats)} sats confirming`
      : s.owedSats > 0 ? `${fmtSats(s.owedSats)} sats queued for payout` : 'split between forgers so far';
    $('sLast').textContent = s.lastDropAt ? ago(s.lastDropAt) : '—';
    $('sLastSub').textContent = s.lastDropAt ? 'split the moment it confirmed' : 'waiting for the first one';

    $('minPay').textContent = fmtSats(s.minPayoutSats);
    $('halfLife').textContent = s.halfLifeMin === 60 ? 'hour' : s.halfLifeMin % 60 === 0 ? `${s.halfLifeMin / 60} hours` : `${s.halfLifeMin} minutes`;
    $('autoWord').textContent = s.autopay ? ' automatically' : '';

    const buy = $('buyBtn');
    buy.hidden = !s.coinUrl;
    if (s.coinUrl) buy.href = s.coinUrl;
    // the X account is fixed in the page; an address saved in the admin panel replaces it
    if (s.xUrl) $('xLink').href = $('navX').href = s.xUrl;
    setLink('tgLink', s.tgUrl);
    setLink('coinLink', s.coinUrl);
    setLink('poolLink', s.poolAddress ? `https://mempool.space/address/${s.poolAddress}` : '');
    $('caWrap').hidden = !s.coinCa;
    $('caText').textContent = s.coinCa;

    // fee drops
    const drops = s.drops.map((d) => {
      const badge = d.state === 'split'
        ? el('span', 'badge done', 'Split')
        : el('span', 'badge wait', d.state === 'queued' ? 'Queued' : 'Confirming');
      const meta = d.state === 'split'
        ? `split between ${plural(d.miners, 'forger')} · ${ago(d.at)}`
        : d.state === 'queued' ? `confirmed, waiting for forgers · ${ago(d.at)}` : `seen ${ago(d.at)} · splits after 1 confirmation`;
      return feedRow(`+${fmtBtc(d.sats)} BTC`, meta, badge, txLink(d.txid));
    });
    $('drops').replaceChildren(...drops);
    $('dropsEmpty').hidden = drops.length > 0;

    // announce new drops in the rig log while mining
    const ids = new Set(s.drops.map((d) => `${d.txid}:${d.state}`));
    if (state.seenDrops && state.mining) {
      for (const d of s.drops) {
        if (!state.seenDrops.has(`${d.txid}:${d.state}`)) {
          log(d.state === 'split' ? `fee drop split: ${fmtSats(d.sats)} sats between ${plural(d.miners, 'forger')}` : `fee drop incoming: ${fmtSats(d.sats)} sats`, 'hot');
        }
      }
    }
    state.seenDrops = ids;

    // payouts
    const payouts = s.payouts.map((p) =>
      feedRow(`${fmtBtc(p.total_sats)} BTC`, `sent to ${plural(p.count, 'forger')} · ${ago(p.paid_at)}`, txLink(p.txid)));
    $('payouts').replaceChildren(...payouts);
    $('payoutsEmpty').hidden = payouts.length > 0;

    // leaderboard
    const mine = state.address ? mask(state.address) : '';
    const rows = s.leaderboard.map((r, i) => {
      const tr = el('tr', r.address === mine ? 'me' : '');
      const [hn, hu] = fmtHash(r.hashrate);
      tr.append(
        el('td', '', String(i + 1)),
        el('td', '', r.address + (r.address === mine ? '  (you)' : '')),
        el('td', 'r', r.hashrate > 0 ? `${hn} ${hu}` : 'offline'),
        el('td', 'r', pct(r.pct)),
      );
      return tr;
    });
    $('leaders').replaceChildren(...rows);
    $('leadersEmpty').hidden = rows.length > 0;
    $('leaders').parentElement.hidden = rows.length === 0;
  }

  async function pollStats() {
    try {
      const r = await api('/api/stats');
      if (r.ok) renderStats(r.data);
    } catch {
      /* offline: keep the last numbers */
    }
  }

  // ------------------------------------------------------------ my stats
  function renderMiner(m) {
    const min = state.stats ? state.stats.minPayoutSats : 1000;
    const unpaid = m.balanceSats + m.lockedSats;
    $('myPct').textContent = pct(m.sharePct);
    $('myBal').textContent = fmtSats(unpaid);
    $('myPaid').textContent = fmtSats(m.paidSats);
    $('myShares').textContent = nf.format(m.shares);
    $('payBar').style.width = Math.min(100, (unpaid / min) * 100).toFixed(1) + '%';
    $('payHint').textContent = m.lockedSats > 0
      ? 'payout on its way'
      : unpaid >= min ? 'next in line for payout' : `${fmtSats(min - unpaid)} sats to payout`;

    const items = m.payouts.map((p) =>
      feedRow(`${fmtSats(p.sats)} sats`,
        `batch #${p.id}${p.fee_sats ? ` · ${fmtSats(p.fee_sats)} sats network fee` : ''} · ${ago(p.paid_at || p.created_at)}`,
        p.status === 'paid' && p.txid ? txLink(p.txid) : el('span', 'badge wait', 'Sending')));
    $('myPayouts').replaceChildren(...items);
    $('myPayoutsWrap').hidden = items.length === 0;

    if (m.banned && state.mining) {
      stop();
      log('this address has been blocked from the forge', 'err');
    }
  }

  async function pollMiner() {
    if (!state.address) return;
    try {
      const r = await api('/api/miner', { address: state.address });
      if (r.ok) renderMiner(r.data);
    } catch {
      /* offline */
    }
  }

  // ------------------------------------------------------------ mining
  function setJob(job, quiet) {
    const changed = !state.job || state.job.diff !== job.diff;
    state.job = job;
    state.jobAt = Date.now();
    for (const w of state.workers) w.postMessage({ type: 'job', job });
    $('myDiff').textContent = fmtDiff(job.diff);
    if (changed && !quiet) log(`difficulty tuned to ${fmtDiff(job.diff)} for this device`, 'hot');
  }

  function onWorkerMessage(ev) {
    const m = ev.data;
    if (m.type === 'hashes') state.hashes += m.n;
    else if (m.type === 'share') submitShare(m);
  }

  function spawnWorker() {
    const w = new Worker('/miner-worker.js');
    w.onmessage = onWorkerMessage;
    w.onerror = () => log('a mining thread crashed', 'err');
    if (state.job) w.postMessage({ type: 'job', job: state.job });
    state.workers.push(w);
  }

  function syncWorkers() {
    while (state.workers.length < state.threads) spawnWorker();
    while (state.workers.length > state.threads) state.workers.pop().terminate();
  }

  async function submitShare(m) {
    if (!state.mining) return;
    try {
      const r = await api('/api/share', { address: state.address, slot: m.slot, diff: m.diff, nonce: m.nonce });
      if (!state.mining) return;
      if (r.ok) {
        state.accepted++;
        state.lastAccepted = Date.now();
        log(`share accepted  ${m.hash.slice(0, 20)}…  +${fmtDiff(m.diff)} work`, 'ok');
        if (r.data.capped && !state.cappedNoted) {
          state.cappedNoted = true;
          log('this address is at the per-address hashrate cap; extra work is not credited', 'hot');
        }
      } else if (r.status === 403) {
        stop();
        log('this address has been blocked from the forge', 'err');
        return;
      } else if (r.data.error === 'low_difficulty') {
        // the forge restarted and our job is from before: grab a fresh one right away
        refreshJob();
      } else if (r.data.error && r.data.error !== 'duplicate' && r.data.error !== 'slow_down' && r.data.error !== 'stale') {
        log(`share rejected (${r.data.error})`, 'err');
      }
      if (r.data.job) setJob(r.data.job);
    } catch {
      if (Date.now() - state.netErrAt > 10000) {
        state.netErrAt = Date.now();
        log('lost contact with the forge, retrying…', 'err');
      }
    }
  }

  async function fetchJob(address) {
    const r = await api('/api/job', { address });
    if (!r.ok) throw new Error(r.data.message || 'The forge did not answer. Try again in a moment.');
    return r.data;
  }

  let refreshing = false;
  let refreshedAt = 0;
  async function refreshJob() {
    if (refreshing || !state.mining || Date.now() - refreshedAt < 5000) return;
    refreshing = true;
    refreshedAt = Date.now();
    try {
      const data = await fetchJob(state.address);
      if (state.mining) setJob(data.job);
    } catch {
      /* the next tick retries */
    } finally {
      refreshing = false;
    }
  }

  function msg(text, ok) {
    const n = $('formMsg');
    n.textContent = text;
    n.classList.toggle('ok', !!ok);
  }

  async function start() {
    if (state.mining) return;
    const input = $('addr').value.trim();
    if (!input) {
      msg('Paste a Bitcoin address first. That is where your BTC gets sent.');
      $('addr').focus();
      return;
    }
    if (typeof Worker === 'undefined') {
      msg('This browser cannot run mining threads.');
      return;
    }
    $('startBtn').disabled = true;
    $('toggleBtn').disabled = true;
    try {
      const data = await fetchJob(input);
      state.address = data.address;
      try {
        localStorage.setItem('satforge.addr', data.address);
      } catch {
        /* private mode */
      }
      $('addr').value = data.address;
      state.mining = true;
      state.accepted = 0;
      state.cappedNoted = false;
      state.lastAccepted = Date.now();
      state.startedAt = Date.now();
      state.hashes = 0;
      state.rate = 0;
      state.lastTick = performance.now();
      state.job = null;
      msg('Forge lit. Keep this tab open to keep forging.', true);
      log(`forge lit for ${mask(data.address)} on ${plural(state.threads, 'thread')}`, 'hot');
      setJob(data.job, true);
      syncWorkers();
      renderRig();
      pollMiner();
      $('rig').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      msg(err.message);
    } finally {
      $('startBtn').disabled = false;
      $('toggleBtn').disabled = false;
    }
  }

  function stop() {
    if (!state.mining) return;
    state.mining = false;
    for (const w of state.workers) w.terminate();
    state.workers = [];
    state.rate = 0;
    state.hashes = 0;
    log(`forge stopped after ${plural(state.accepted, 'share')}; your balance is kept`, 'hot');
    msg('');
    renderRig();
    pollMiner();
  }

  function renderRig() {
    const on = state.mining;
    $('rig').dataset.state = on ? 'on' : 'idle';
    $('rigStatus').textContent = on ? 'Forging' : 'Idle';
    $('rigAddr').textContent = state.address ? `Paying to ${state.address}` : 'Enter a Bitcoin address above to fire it up.';
    const t = $('toggleBtn');
    t.textContent = on ? 'Stop forging' : 'Start forging';
    t.classList.toggle('btn-quiet', on);
    t.classList.toggle('btn-primary', !on);
    $('startBtn').textContent = on ? 'Forging…' : 'Start forging';
    $('addr').readOnly = on;
    $('thCount').textContent = state.threads;
    $('thHint').textContent = `of ${CORES} on this device`;
    $('logMeta').textContent = on ? plural(state.threads, 'thread') : 'idle';
    if (!on) {
      $('myHash').textContent = '0';
      $('myHashUnit').textContent = 'H/s';
      $('heatBar').style.width = '0%';
    }
    renderNavCta();
  }

  // the nav button starts mining; while mining it shows the live hashrate and jumps to the rig
  function renderNavCta() {
    const on = state.mining;
    const cta = $('navCta');
    cta.classList.toggle('is-live', on);
    cta.classList.toggle('btn-primary', !on);
    cta.querySelector('i').hidden = !on;
    $('navCtaMore').hidden = on;
    $('navCtaText').textContent = on ? (state.rate ? fmtHash(state.rate).join(' ') : 'Forging') : 'Start';
  }

  function setThreads(n) {
    state.threads = Math.max(1, Math.min(CORES, n));
    if (state.mining) syncWorkers();
    renderRig();
  }

  // once a second: hashrate readout and session clock
  setInterval(() => {
    if (!state.mining) return;
    const now = performance.now();
    const dt = (now - state.lastTick) / 1000;
    if (dt <= 0) return;
    const inst = state.hashes / dt;
    state.hashes = 0;
    state.lastTick = now;
    state.rate = state.rate ? state.rate * 0.7 + inst * 0.3 : inst;
    const [n, u] = fmtHash(state.rate);
    $('myHash').textContent = n;
    $('myHashUnit').textContent = u;
    const heat = Math.max(0.04, Math.min(1, Math.log10(Math.max(10, state.rate)) / 7.5));
    $('heatBar').style.width = (heat * 100).toFixed(0) + '%';
    $('myTime').textContent = clock(Date.now() - state.startedAt);
    renderNavCta();
  }, 1000);

  // keep the job fresh: new time slot, or the device is too slow for the current difficulty
  setInterval(() => {
    if (!state.mining || !state.job) return;
    const stale = state.job.slot < Math.floor(Date.now() / SLOT_MS);
    const starving = Date.now() - Math.max(state.lastAccepted, state.jobAt) > 20000;
    if (stale || starving) refreshJob();
  }, 10000);

  // ------------------------------------------------------------ wiring
  $('startForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.mining) $('rig').scrollIntoView({ behavior: 'smooth', block: 'start' });
    else start();
  });
  $('toggleBtn').addEventListener('click', () => (state.mining ? stop() : start()));
  $('navCta').addEventListener('click', (e) => {
    if (state.mining) return; // plain link to the rig
    e.preventDefault();
    if ($('addr').value.trim()) return $('startForm').requestSubmit();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    $('addr').focus({ preventScroll: true });
  });

  // nav: solid backdrop once the page scrolls, and the current section's link is marked
  const onScroll = () => document.documentElement.toggleAttribute('data-scrolled', window.scrollY > 8);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
  const navLinks = new Map([...document.querySelectorAll('.nav-links a')].map((a) => [a.getAttribute('href').slice(1), a]));
  const spy = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      navLinks.forEach((a, id) => (id === en.target.id ? a.setAttribute('aria-current', 'true') : a.removeAttribute('aria-current')));
    }
  }, { rootMargin: '-30% 0px -65% 0px' });
  navLinks.forEach((_, id) => $(id) && spy.observe($(id)));
  $('thMinus').addEventListener('click', () => setThreads(state.threads - 1));
  $('thPlus').addEventListener('click', () => setThreads(state.threads + 1));
  $('addr').addEventListener('input', () => {
    msg('');
    $('toggleBtn').disabled = !$('addr').value.trim();
  });
  $('caCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('caText').textContent);
      $('caCopy').textContent = 'Copied';
      setTimeout(() => ($('caCopy').textContent = 'Copy'), 1500);
    } catch {
      /* clipboard blocked */
    }
  });

  try {
    const saved = localStorage.getItem('satforge.addr');
    if (saved) {
      $('addr').value = saved;
      state.address = saved;
      $('toggleBtn').disabled = false;
    }
  } catch {
    /* private mode */
  }

  renderRig();
  pollStats().then(pollMiner);
  setInterval(pollStats, 5000);
  setInterval(pollMiner, 6000);
})();
