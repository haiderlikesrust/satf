(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const nf = new Intl.NumberFormat('en-US');
  const fmtBtc = (s) => (s / 1e8).toFixed(8);
  const fmtSats = (s) => nf.format(Math.floor(s));
  const when = (ts) => (ts ? new Date(ts).toLocaleString() : '—');
  let key = sessionStorage.getItem('satforge.admin') || '';
  let data = null;
  let settingsDirty = false;
  let batchSig = '';
  const txDraft = new Map(); // batch id -> txid being typed

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function cell(cls, ...children) {
    const td = el('td', cls);
    td.append(...children);
    return td;
  }
  function fmtHash(h) {
    const u = ['H/s', 'kH/s', 'MH/s', 'GH/s'];
    let i = 0;
    while (h >= 1000 && i < u.length - 1) {
      h /= 1000;
      i++;
    }
    return `${h >= 100 || i === 0 ? Math.round(h) : h.toFixed(2)} ${u[i]}`;
  }
  function txLink(txid) {
    const a = el('a', 'tx', `${txid.slice(0, 8)}…${txid.slice(-6)} ↗`);
    a.href = `https://mempool.space/tx/${txid}`;
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  }
  function button(text, cls, fn) {
    const b = el('button', `btn small ${cls}`, text);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  }

  async function api(path, body) {
    const r = await fetch('/api/admin/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-admin-key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let j = {};
    try {
      j = await r.json();
    } catch {
      /* empty */
    }
    if (r.status === 401) {
      lock();
      throw new Error(j.message || 'Wrong admin key.');
    }
    if (!r.ok) throw new Error(j.message || 'Request failed.');
    return j;
  }

  let toastTimer;
  function toast(text, isErr) {
    const t = $('toast');
    t.textContent = text;
    t.classList.toggle('err', !!isErr);
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 7000);
  }
  async function act(fn, okText) {
    try {
      const out = await fn();
      if (okText) toast(typeof okText === 'function' ? okText(out) : okText);
      await load();
    } catch (err) {
      toast(err.message, true);
    }
  }

  function lock() {
    key = '';
    sessionStorage.removeItem('satforge.admin');
    $('panel').hidden = true;
    $('login').hidden = false;
    $('lockBtn').hidden = true;
  }

  function download(name, text) {
    const a = el('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  async function exportBatch(id, unit) {
    const { items } = await api(`batch/${id}`);
    const lines = items.map((i) => `${i.address},${unit === 'btc' ? fmtBtc(i.sats) : i.sats}`);
    download(`satforge-batch-${id}-${unit}.csv`, lines.join('\n') + '\n');
  }

  const DEPOSIT_LABEL = {
    incoming: ['Waiting', 'wait'], held: ['Held for you', 'bad'], split: ['Split', 'done'],
    ignored: ['Ignored', ''], dropped: ['Dropped by network', ''],
  };
  const BATCH_LABEL = {
    pending: ['To send', 'wait'], sending: ['Sending', 'wait'], paid: ['Paid', 'done'], cancelled: ['Cancelled', ''], failed: ['Failed', 'bad'],
  };

  function render() {
    const s = data.stats;
    const a = data.autopay;

    $('oWallet').textContent = data.walletSats === null ? (data.settings.poolAddress ? 'Checking…' : 'Not set') : `${fmtBtc(data.walletSats)} BTC`;
    $('oWalletSub').textContent = data.pollError
      ? data.pollError
      : data.walletSats === null
        ? (data.settings.poolAddress ? '' : 'add it in Settings')
        : `checked ${new Date(data.walletCheckedAt).toLocaleTimeString()}`;
    $('oOwed').textContent = `${fmtSats(s.owedSats)} sats`;
    $('oDist').textContent = `${fmtBtc(s.distributedSats)} BTC`;
    $('oDistSub').textContent = `${fmtBtc(s.paidSats)} BTC paid out`;
    $('oLive').textContent = nf.format(s.activeMiners);
    $('oLiveSub').textContent = `${fmtHash(s.netHashrate)} · ${nf.format(s.totalMiners)} all-time`;

    $('autoBox').dataset.armed = a.armed ? '1' : '0';
    const badge = $('autoBadge');
    badge.textContent = a.armed ? 'Armed' : 'Off';
    badge.className = `badge ${a.armed ? 'done' : ''}`;
    $('autoNote').textContent = a.note || a.reason || '';
    $('autoHelp').hidden = a.hasKey;
    $('manualBox').hidden = a.armed;
    if (!$('batchMin').value) $('batchMin').value = data.settings.minPayoutSats;
    $('eligibleHint').textContent = `${data.eligible.n} over the minimum · ${fmtSats(data.eligible.sats)} sats`;

    if (!settingsDirty) {
      for (const input of $('settingsForm').elements) {
        if (!input.name || !(input.name in data.settings)) continue;
        if (input.type === 'checkbox') input.checked = data.settings[input.name] === '1';
        else input.value = data.settings[input.name];
      }
    }

    // deposits
    const dRows = data.deposits.map((d) => {
      const [label, cls] = DEPOSIT_LABEL[d.status] || [d.status, ''];
      const status = d.status === 'incoming' && !d.confirmed ? 'Confirming' : d.status === 'split' ? `Split to ${d.miners}` : label;
      const actions = el('div', 'actions');
      if (d.status === 'held' || d.status === 'ignored') {
        actions.append(button('Split to miners', 'btn-primary', () => {
          if (confirm(`Split ${fmtSats(d.sats)} sats between the miners?`)) act(() => api('deposit', { outpoint: d.outpoint, action: 'release' }), 'Released. It will be split once confirmed.');
        }));
      }
      if (d.status === 'held' || d.status === 'incoming') {
        actions.append(button('Not a fee', 'btn-outline', () => {
          if (confirm('Leave this deposit out? Miners will not be credited for it.')) act(() => api('deposit', { outpoint: d.outpoint, action: 'ignore' }), 'Deposit ignored.');
        }));
      }
      const tr = el('tr');
      tr.append(el('td', '', when(d.seen_at)), el('td', 'r', `${fmtSats(d.sats)} sats`), cell('', el('span', `badge ${cls}`, status)), cell('', txLink(d.txid)), cell('', actions));
      return tr;
    });
    $('deposits').replaceChildren(...dRows);
    $('depositsEmpty').hidden = dRows.length > 0;

    // batches (only rebuilt when they change, so a half-typed txid is never wiped)
    const sig = JSON.stringify(data.batches);
    if (sig !== batchSig) {
      batchSig = sig;
      const bRows = data.batches.map((b) => {
        const [label, cls] = BATCH_LABEL[b.status] || [b.status, ''];
        const actions = el('div', 'actions');
        if (b.status === 'pending') {
          const tx = el('input', 'input');
          tx.placeholder = 'txid after you send it';
          tx.spellcheck = false;
          tx.value = txDraft.get(b.id) || '';
          tx.addEventListener('input', () => txDraft.set(b.id, tx.value));
          actions.append(
            button('CSV (BTC)', 'btn-outline', () => exportBatch(b.id, 'btc').catch((e) => toast(e.message, true))),
            button('CSV (sats)', 'btn-outline', () => exportBatch(b.id, 'sats').catch((e) => toast(e.message, true))),
            tx,
            button('Mark paid', 'btn-primary', () => act(() => api(`batch/${b.id}/paid`, { txid: tx.value }), `Batch #${b.id} marked paid. Miners can now see the txid.`)),
            button('Cancel', 'btn-outline', () => {
              if (confirm(`Cancel batch #${b.id}? The balances go back to the miners. Only do this if you have NOT sent it.`)) {
                act(() => api(`batch/${b.id}/cancel`, {}), `Batch #${b.id} cancelled.`);
              }
            }),
          );
        } else if (b.txid) actions.append(txLink(b.txid));
        else if (b.error) actions.append(el('span', 'sub', b.error.slice(0, 80)));
        const tr = el('tr');
        tr.append(
          el('td', '', `#${b.id}`), el('td', '', b.kind === 'auto' ? 'Automatic' : 'By hand'),
          cell('', el('span', `badge ${cls}`, label)), el('td', 'r', nf.format(b.count)),
          el('td', 'r', `${fmtBtc(b.total_sats)} BTC`), el('td', 'r', b.fee_sats ? `${fmtSats(b.fee_sats)} sats` : '—'),
          el('td', '', when(b.created_at)), cell('', actions),
        );
        return tr;
      });
      $('batches').replaceChildren(...bRows);
      $('batchesEmpty').hidden = bRows.length > 0;
    }

    // miners
    const mRows = data.miners.map((m) => {
      const addr = el('td', 'addr', m.address);
      if (m.banned) addr.append(' ', el('span', 'badge bad', 'Blocked'));
      const tr = el('tr');
      tr.append(
        addr,
        el('td', 'r', m.hashrate > 0 ? fmtHash(m.hashrate) : 'offline'),
        el('td', 'r', m.banned ? '—' : m.pct.toFixed(2) + '%'),
        el('td', 'r', fmtSats(m.balance_sats)),
        el('td', 'r', fmtSats(m.locked_sats)),
        el('td', 'r', fmtSats(m.paid_sats)),
        el('td', '', when(m.last_seen)),
        cell('', button(m.banned ? 'Unblock' : 'Block', 'btn-outline', () => {
          if (m.banned || confirm(`Block ${m.address}? It stops earning from new fee drops.`)) {
            act(() => api('ban', { address: m.address, banned: !m.banned }), m.banned ? 'Address unblocked.' : 'Address blocked.');
          }
        })),
      );
      return tr;
    });
    $('miners').replaceChildren(...mRows);
    $('minersEmpty').hidden = mRows.length > 0;
    $('minersTag').textContent = `${nf.format(s.totalMiners)} total`;
  }

  async function load() {
    data = await api('overview');
    $('login').hidden = true;
    $('panel').hidden = false;
    $('lockBtn').hidden = false;
    render();
  }

  // ------------------------------------------------------------ wiring
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    key = $('keyInput').value.trim();
    $('loginMsg').textContent = '';
    try {
      await load();
      sessionStorage.setItem('satforge.admin', key);
      $('keyInput').value = '';
    } catch (err) {
      $('loginMsg').textContent = err.message;
    }
  });
  $('lockBtn').addEventListener('click', lock);

  $('batchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    act(() => api('batch', { minSats: Number($('batchMin').value) }),
      (o) => `Batch #${o.id} built: ${o.count} miner${o.count === 1 ? '' : 's'}, ${fmtBtc(o.total)} BTC. Download the CSV and send it from your wallet.`);
  });

  $('settingsForm').addEventListener('input', () => (settingsDirty = true));
  $('settingsForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const body = {};
    for (const input of e.target.elements) {
      if (input.name) body[input.name] = input.type === 'checkbox' ? (input.checked ? '1' : '0') : input.value;
    }
    settingsDirty = false;
    act(() => api('settings', body), 'Settings saved.');
  });
  $('checkWallet').addEventListener('click', () => act(() => api('check-wallet', {}), 'Wallet checked.'));

  if (key) load().catch(() => {});
  setInterval(() => {
    if (key && !$('panel').hidden && !document.hidden) load().catch(() => {});
  }, 10000);
})();
