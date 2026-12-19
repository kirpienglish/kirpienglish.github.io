/* Kirpi English · platform.js
 *
 * Uygulama (index.html) platforma yalnız boot() içinde window.claude.use(name) ile bağlanır.
 * Bu dosya aynı arayüzü Supabase ile sağlar; index.html'in geri kalanı değişmez.
 *
 *   user  → Supabase Auth   (öğretmen: app_metadata.role = 'teacher'; öğrenci: app_metadata.student_id)
 *   db    → Postgres 'docs' tablosu (col, id, data, ver) + Realtime değişiklik akışı, RLS (supabase/schema.sql)
 *   room  → Realtime özel kanalı (broadcast + presence)
 *   sample→ kapalı (Claude özellikleri ilk sürümde yok)
 *
 * Devre dışı kaldığı durumlar:
 *   - window.claude zaten varsa (Claude artifact içinde çalışıyor)
 *   - adreste ?sekme varsa oturum yalnız o sekmede tutulur (iki sekmede öğretmen + öğrenci denemesi)
 *   - adreste ?yerel varsa → uygulama tarayıcı depolamasına (do2-data) düşer (yerel deneme)
 *
 * Testler için: window.KIRPI_CONFIG (ayarlar) ve window.KIRPI_CREATE_CLIENT (sahte Supabase) bu dosyadan önce tanımlanabilir.
 */
(function () {
  'use strict';
  if (window.claude) return;
  if (/[?&]yerel(=|&|$)/.test(location.search)) return;

  const CFG = Object.assign({
    url: 'https://xoyuyaeyuqbcmfxdmvjt.supabase.co',
    key: 'sb_publishable_PqgoFm1foq2fiOZwUg4V7w_LCpafo1b', // herkese açık (publishable) anahtar
    lib: 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm',
    room: 'kirpi-room',   // canlı ders kanalı (tek öğretmen, tek oda; dersler mesaj içindeki lesson ile ayrılır)
    ctlRoom: 'kirpi-ctl', // öğretmen komutları (yıldız, kilit, izin, sekme…): herkes dinler, yalnız öğretmen yayınlar (RLS)
    table: 'docs',
    presenceMs: 300,      // presence (ad, renk, el kaldırma: seyrek) en sık ~3/sn
    fastMs: 125,          // imleç / sürükleme / tahta imleci yayını en sık 8/sn (presence'ın 20/sn proje sınırına girmesin)
    fastKeys: ['cur', 'xp', 'drag'],
    timeoutMs: 10000
  }, window.KIRPI_CONFIG || {});

  const rid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const PEER = 'p' + rid();                                   // bu sekmenin kimliği
  const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const fail = (code, msg) => Object.assign(new Error(msg || code), { code });
  const codeOf = e => {
    if (!e) return 'unknown';
    const m = String(e.message || ''), c = String(e.code || '');
    if (c === '42501' || c === 'PGRST301' || /permission|row-level|jwt|not allowed|unauthori/i.test(m)) return 'permission-denied';
    if (/fetch|network|timed? ?out|failed/i.test(m)) return 'unavailable';
    return c || 'unknown';
  };
  const safe = (f, ...a) => { try { f && f(...a) } catch (e) { console.error(e) } };

  /* ---------- Supabase istemcisi ---------- */
  let sbP = null;
  function sb() {
    if (!sbP) sbP = (async () => {
      const create = window.KIRPI_CREATE_CLIENT || (await import(CFG.lib)).createClient;
      // ?sekme → oturum yalnız bu sekmede (sessionStorage): aynı tarayıcıda bir sekme öğretmen, biri öğrenci olabilir
      const tabOnly = /[?&]sekme(=|&|$)/.test(location.search);
      const c = create(CFG.url, CFG.key, {
        auth: Object.assign({ persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: 'kirpi-auth' },
          tabOnly ? { storage: window.sessionStorage } : {})
      });
      const s = await getSession(c);
      if (s && c.realtime && c.realtime.setAuth) await c.realtime.setAuth(s.access_token);
      return c;
    })();
    return sbP;
  }
  async function getSession(c) {
    const r = await (c || await sb()).auth.getSession();
    return (r && r.data && r.data.session) || null;
  }
  const meta = s => (s && s.user && s.user.app_metadata) || {};

  /* ---------- user ---------- */
  function makeUser() {
    return {
      async id() { const s = await getSession(); return s ? String(s.user.id) : '' },
      async isOwner() { return meta(await getSession()).role === 'teacher' },
      async canEdit() { return !!(await getSession()) },
      async studentId() { return String(meta(await getSession()).student_id || '') }
    };
  }

  /* ---------- db ---------- */
  // Bilinen belgeler: key 'col/id' → {data|null, ver}. ver her yazımda artan sayı (veritabanı tetikleyicisi);
  // eski bir Realtime olayı yeni yazımı ezmesin diye karşılaştırılır.
  const D = { store: new Map(), cols: new Map(), docs: new Map(), loaded: new Set(), ch: null, chOn: false };
  const K = (col, id) => col + '/' + id;
  const split = path => {
    const i = String(path).indexOf('/');
    if (i < 1 || i === path.length - 1) throw fail('invalid-argument', 'Geçersiz yol: ' + path);
    return [path.slice(0, i), path.slice(i + 1)];
  };
  const colSnap = col => {
    const docs = [];
    for (const [k, v] of D.store) if (v.data != null && k.startsWith(col + '/')) {
      const id = k.slice(col.length + 1), d = v.data;
      docs.push({ id, exists: true, data: () => clone(d) });
    }
    return { docs, size: docs.length, empty: !docs.length, forEach: f => docs.forEach(f), metadata: { fromCache: false } };
  };
  const docSnap = (col, id) => {
    const v = D.store.get(K(col, id)), d = v ? v.data : null;
    return { id, exists: d != null, data: () => (d == null ? undefined : clone(d)), metadata: { fromCache: false } };
  };
  function notify(col, id) {
    if (D.loaded.has(col)) for (const w of D.cols.get(col) || []) safe(w.cb, colSnap(col));
    for (const w of D.docs.get(K(col, id)) || []) if (w.loaded) safe(w.cb, docSnap(col, id));
  }
  function put(col, id, data, ver) {
    const k = K(col, id), old = D.store.get(k);
    if (ver != null && old && old.ver != null && ver <= old.ver) return;
    D.store.set(k, { data: data == null ? null : data, ver: ver != null ? ver : old ? old.ver : null });
    notify(col, id);
  }

  async function fetchCol(col) {
    const c = await sb();
    const { data, error } = await c.from(CFG.table).select('id,data,ver').eq('col', col);
    if (error) throw fail(codeOf(error), error.message);
    const seen = new Set();
    for (const r of data || []) { seen.add(r.id); put(col, r.id, r.data, r.ver) }
    for (const [k, v] of D.store) if (k.startsWith(col + '/') && v.data != null && !seen.has(k.slice(col.length + 1))) D.store.set(k, { data: null, ver: v.ver });
    D.loaded.add(col);
    for (const w of D.cols.get(col) || []) safe(w.cb, colSnap(col));
  }
  async function fetchDoc(col, id) {
    const c = await sb();
    const { data, error } = await c.from(CFG.table).select('data,ver').eq('col', col).eq('id', id).maybeSingle();
    if (error) throw fail(codeOf(error), error.message);
    const k = K(col, id), old = D.store.get(k);
    if (data) put(col, id, data.data, data.ver);
    else if (old && old.data != null) D.store.set(k, { data: null, ver: old.ver });
    for (const w of D.docs.get(k) || []) { w.loaded = true; safe(w.cb, docSnap(col, id)) }
  }
  // Tek değişiklik kanalı: tablodaki her ekleme/güncelleme/silme (RLS'e göre yalnız görebildiklerim).
  async function ensureChanges() {
    if (D.ch) return;
    const c = await sb();
    if (D.ch) return;
    D.ch = c.channel('db-' + CFG.table)
      .on('postgres_changes', { event: '*', schema: 'public', table: CFG.table }, p => {
        const t = p.eventType || p.type;
        if (t === 'DELETE') { const o = p.old || {}; if (o.col && o.id) put(o.col, o.id, null, null) }
        else { const n = p.new || {}; if (n.col && n.id) put(n.col, n.id, n.data, n.ver) }
      })
      .subscribe(st => {
        const was = D.chOn; D.chOn = st === 'SUBSCRIBED';
        if (D.chOn && !was) resync();   // (yeniden) bağlanınca kaçan değişiklikleri al
      });
  }
  let resyncT = 0;
  function resync() {
    clearTimeout(resyncT);
    resyncT = setTimeout(() => {
      for (const col of D.cols.keys()) if ((D.cols.get(col) || []).length) fetchCol(col).catch(() => {});
      for (const [k, ws] of D.docs) if (ws.length) { const [col, id] = split(k); fetchDoc(col, id).catch(() => {}) }
    }, 50);
  }
  function watch(map, key, w, load) {
    const list = map.get(key) || []; list.push(w); map.set(key, list);
    ensureChanges().catch(() => {});
    load().catch(e => safe(w.err, e.code ? e : fail(codeOf(e), e.message)));
    return () => { const l = map.get(key) || []; const i = l.indexOf(w); if (i >= 0) l.splice(i, 1) };
  }
  function makeDb() {
    return {
      collection(col) {
        return {
          onSnapshot(cb, err) {
            const w = { cb, err };
            return watch(D.cols, col, w, () => fetchCol(col));
          }
        };
      },
      doc(path) {
        const [col, id] = split(path);
        return {
          id,
          onSnapshot(cb, err) { return watch(D.docs, K(col, id), { cb, err, loaded: false }, () => fetchDoc(col, id)) },
          async get() { await fetchDoc(col, id); return docSnap(col, id) },
          async set(data) {
            const c = await sb(), v = clone(data);
            const { data: row, error } = await c.from(CFG.table)
              .upsert({ col, id, data: v }, { onConflict: 'col,id' }).select('ver').maybeSingle();
            if (error) throw fail(codeOf(error), error.message);
            put(col, id, v, row ? row.ver : null);
          },
          async delete() {
            const c = await sb();
            const { error } = await c.from(CFG.table).delete().eq('col', col).eq('id', id);
            if (error) throw fail(codeOf(error), error.message);
            put(col, id, null, null);
          }
        };
      }
    };
  }

  /* ---------- tanı: mesaj sayaçları; adreste ?tani varsa köşede gösterilir ---------- */
  let STATS = null;
  function stats() {
    if (STATS) return STATS;
    const S = { since: Date.now(), out: {}, in: {}, errs: [], status: '', drops: 0, rate: { out: 0, in: 0 } };
    const win = [];   // son 1 sn'deki olaylar (gelen + giden) → anlık hız
    const api = {
      n(t, dir) { S[dir][t] = (S[dir][t] || 0) + 1; win.push([Date.now(), dir]) },
      err(m) { S.errs.push(new Date().toLocaleTimeString('tr-TR') + ' ' + m); if (S.errs.length > 6) S.errs.shift() },
      status(st, e) { if (S.status === 'SUBSCRIBED' && st !== 'SUBSCRIBED') S.drops++; S.status = st; if (st !== 'SUBSCRIBED' && e) api.err(st + ': ' + String(e.message || e).slice(0, 80)) },
      data: S
    };
    setInterval(() => {
      const t = Date.now() - 1000; while (win.length && win[0][0] < t) win.shift();
      S.rate.out = win.filter(x => x[1] === 'out').length; S.rate.in = win.filter(x => x[1] === 'in').length;
      S.peak = Math.max(S.peak || 0, S.rate.out + S.rate.in);
      if (/[?&]tani(=|&|$)/.test(location.search)) draw();
    }, 1000);
    function draw() {
      let el = document.getElementById('kpTani');
      if (!el) { el = document.createElement('pre'); el.id = 'kpTani'; el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:99999;margin:0;padding:8px 10px;max-width:46vw;font:12px/1.35 ui-monospace,monospace;background:rgba(20,20,30,.86);color:#e8f5e9;border-radius:10px;pointer-events:none;white-space:pre-wrap'; document.body.appendChild(el) }
      const f = o => Object.keys(o).sort().map(k => k + ' ' + o[k]).join(' · ') || '-';
      el.textContent = 'Kanal: ' + S.status + ' · kopma ' + S.drops + '\nŞu an: ' + (S.rate.out + S.rate.in) + '/sn (en yüksek ' + (S.peak || 0) + ')\nGiden: ' + f(S.out) + '\nGelen: ' + f(S.in) + (S.errs.length ? '\nHata: ' + S.errs.join('\n') : '');
    }
    return (STATS = api);
  }

  /* ---------- room ---------- */
  async function makeRoom() {
    const c = await sb();
    if (!(await getSession(c))) throw fail('unauthenticated', 'Giriş yapılmadı');
    const L = {}, conn = new Set(), peerCbs = new Set();
    let status = '', denied = false, mine = {}, lastT = 0, trackT = 0;
    // Hızlı değişen presence alanları (imleç vb.) presence yerine '_p' yayınıyla gider; gelenler eşe göre burada birleşir
    const fast = {}, fastMine = {};
    let fastDirty = false, fastLastT = 0, fastT = 0;
    const ST = stats();
    const ch = c.channel(CFG.room, { config: { private: true, broadcast: { self: false, ack: true }, presence: { key: PEER } } });
    const peerList = () => {
      const st = ch.presenceState() || {}, out = [];
      for (const key of Object.keys(st)) {
        const m = (st[key] || [])[0] || {};
        out.push({ peer: key, sameTab: key === PEER, kind: 'viewer', presence: Object.assign(clone(m.p || {}), key === PEER ? clone(fastMine) : clone(fast[key] || {})) });
      }
      if (!out.some(p => p.sameTab) && status === 'SUBSCRIBED') out.push({ peer: PEER, sameTab: true, kind: 'viewer', presence: Object.assign(clone(mine), clone(fastMine)) });
      return out;
    };
    const firePeers = () => { const ps = peerList(); for (const f of peerCbs) safe(f, { peers: ps }) };
    const track = () => {
      clearTimeout(trackT); trackT = 0;
      if (status !== 'SUBSCRIBED') return;
      lastT = Date.now(); ST.n('presence', 'out');
      Promise.resolve(ch.track({ p: mine })).catch(() => {});
    };
    const sendFast = () => {
      clearTimeout(fastT); fastT = 0;
      if (status !== 'SUBSCRIBED' || !fastDirty) return;
      fastDirty = false; fastLastT = Date.now(); ST.n('_p', 'out');
      Promise.resolve(ch.send({ type: 'broadcast', event: '_p', payload: { d: clone(fastMine), p: PEER } })).then(r => { if (r !== 'ok') ST.err('_p ' + r) }, e => ST.err('_p ' + (e && e.message || e)));
    };
    ch.on('broadcast', { event: '*' }, msg => {
      const p = (msg && msg.payload) || {};
      ST.n(msg.event, 'in');
      if (msg.event === 'ctl') return;   // öğretmen komutları yalnız ctlRoom'dan gelir
      if (msg.event === '_p') {
        if (p.p && p.p !== PEER && p.d && typeof p.d === 'object') { fast[p.p] = Object.assign(fast[p.p] || {}, p.d); firePeers() }
        return;
      }
      for (const o of L[msg.event] || []) safe(o.cb, { data: p.d, sameTab: p.p === PEER, peer: p.p || '' });
    });
    ch.on('presence', { event: 'sync' }, () => {
      ST.n('presence', 'in');
      const st = ch.presenceState() || {};
      for (const k of Object.keys(fast)) if (!st[k]) delete fast[k];   // ayrılan eşin imleci kalmasın
      firePeers();
    });
    let firstDone;
    const first = new Promise(r => { firstDone = r });
    ch.subscribe((st, e) => {
      const was = status === 'SUBSCRIBED';
      status = st;
      const on = st === 'SUBSCRIBED';
      ST.status(st, e);
      if (on) { track(); fastDirty = true; sendFast() }
      if (st === 'CHANNEL_ERROR' && e && /unauthori|denied|permission|not allowed/i.test(String(e.message || e))) {
        denied = true;
        for (const t in L) for (const o of L[t]) safe(o.err, fail('permission-denied'));
      }
      if (was !== on) { for (const f of conn) safe(f, on); firePeers() }
      if (on || st === 'CHANNEL_ERROR' || st === 'TIMED_OUT' || st === 'CLOSED') firstDone();
    });
    await Promise.race([first, wait(CFG.timeoutMs)]);
    if (denied) { try { c.removeChannel(ch) } catch (e) {} throw fail('permission-denied', 'Canlı derse bağlanma izni yok') }
    // Öğretmen komut kanalı: öğrenci dinler ama yayın yapamaz (Supabase'te 'kirpi ctl yayin' kuralı yalnız öğretmene)
    let ctlStatus = '';
    const ctl = c.channel(CFG.ctlRoom, { config: { private: true, broadcast: { self: false, ack: true } } });
    ctl.on('broadcast', { event: 'ctl' }, msg => {
      const p = (msg && msg.payload) || {};
      ST.n('ctl', 'in');
      for (const o of L.ctl || []) safe(o.cb, { data: p.d, sameTab: p.p === PEER, peer: p.p || '' });
    });
    let ctlDone;
    const ctlFirst = new Promise(r => { ctlDone = r });
    ctl.subscribe((st, e) => { ctlStatus = st; if (st !== 'SUBSCRIBED') ST.err('ctl ' + st + (e ? ' ' + (e.message || e) : '')); if (st !== 'JOINING') ctlDone() });
    await Promise.race([ctlFirst, wait(CFG.timeoutMs)]);
    return {
      connected: () => status === 'SUBSCRIBED',
      async emit(topic, data) {
        const cc = topic === 'ctl';
        if ((cc ? ctlStatus : status) !== 'SUBSCRIBED') { ST.err(topic + ' bağlı değil'); throw fail('unavailable', 'Bağlı değil') }
        ST.n(String(topic), 'out');
        const r = await (cc ? ctl : ch).send({ type: 'broadcast', event: String(topic), payload: { d: clone(data), p: PEER } });
        if (r !== 'ok') { ST.err(topic + ' ' + r); throw fail(r === 'timed out' ? 'deadline-exceeded' : 'unavailable', String(r)) }
      },
      on(topic, cb, err) {
        const o = { cb, err };
        (L[topic] = L[topic] || []).push(o);
        if (denied) safe(err, fail('permission-denied'));
        return () => { const l = L[topic]; const i = l.indexOf(o); if (i >= 0) l.splice(i, 1) };
      },
      onConnection(f) { conn.add(f); return () => conn.delete(f) },
      onPeers(f) { peerCbs.add(f); safe(f, { peers: peerList() }); return () => peerCbs.delete(f) },
      // Uygulama presence'ı parça parça günceller ({hand:null}, {cur:{…}}): birleştirilir, en sık presenceMs'de bir gönderilir.
      async presence(o) {
        if (!o || typeof o !== 'object') return;
        let slow = false;
        for (const k of Object.keys(o)) {
          if (CFG.fastKeys.includes(k)) { fastMine[k] = clone(o[k]); fastDirty = true }
          else if (JSON.stringify(mine[k]) !== JSON.stringify(o[k])) { mine[k] = clone(o[k]); slow = true }
        }
        if (fastDirty && !fastT) { const g = CFG.fastMs - (Date.now() - fastLastT); if (g <= 0) sendFast(); else fastT = setTimeout(sendFast, g) }
        if (!slow || trackT) return;
        const gap = CFG.presenceMs - (Date.now() - lastT);
        if (gap <= 0) track(); else trackT = setTimeout(track, gap);
      }
    };
  }

  /* ---------- window.claude ---------- */
  const made = {};
  window.claude = {
    platform: 'kirpi-supabase',
    use(name) {
      if (name === 'sample') return Promise.reject(fail('unavailable', 'Claude özellikleri bu sürümde kapalı'));
      const mk = { user: async () => { await sb(); return makeUser() }, db: async () => { await sb(); return makeDb() }, room: makeRoom }[name];
      if (!mk) return Promise.reject(fail('not-found', 'Bilinmeyen yetenek: ' + name));
      if (!made[name]) made[name] = mk().catch(e => { delete made[name]; throw e });
      return made[name];
    }
  };

  /* ---------- giriş yardımcıları (Adım 4'teki giriş ekranı bunları kullanacak) ---------- */
  window.kirpi = {
    config: CFG,
    stats: () => stats().data,
    peer: PEER,
    client: sb,
    session: () => getSession(),
    async signIn(email, password) {
      const c = await sb();
      const { data, error } = await c.auth.signInWithPassword({ email, password });
      if (error) throw fail(codeOf(error), error.message);
      if (c.realtime && c.realtime.setAuth) await c.realtime.setAuth(data.session.access_token);
      return data.session;
    },
    // Öğrenci: link + 4 haneli PIN → join fonksiyonu → tek kullanımlık anahtar → oturum.
    // Hata kodları: 'wrong' (e.left = kalan deneme), 'locked' (e.until = kilidin bittiği an), 'bad-request', 'server', 'unavailable'
    async joinWithPin(student, pin) {
      const c = await sb();
      const { data, error } = await c.functions.invoke('join', { body: { student: String(student), pin: String(pin) } });
      if (error) {
        let b = null;
        try { b = error.context && typeof error.context.json === 'function' ? await error.context.json() : null } catch (e) {}
        throw Object.assign(fail((b && b.error) || 'unavailable', (b && b.error) || error.message), { left: b && b.left, until: b && b.until });
      }
      if (!data || !data.token_hash) throw fail('server', 'Giriş anahtarı gelmedi');
      let r = await c.auth.verifyOtp({ token_hash: data.token_hash, type: 'email' });
      if (r.error) r = await c.auth.verifyOtp({ token_hash: data.token_hash, type: 'magiclink' });
      if (r.error || !r.data || !r.data.session) throw fail('server', r.error ? r.error.message : 'Oturum açılamadı');
      if (c.realtime && c.realtime.setAuth) await c.realtime.setAuth(r.data.session.access_token);
      return r.data.session;
    },
    async signOut() { const c = await sb(); await c.auth.signOut() }
  };
})();
