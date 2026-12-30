'use strict';
/* 두 폰 연동.
   - 화면과 저장은 기존처럼 폰에서 먼저 처리하고, 바뀐 것만 Supabase로 보냅니다(오프라인에서도 사용 가능).
   - base = 서버와 마지막으로 맞춘 내용. 지금 내용과 비교해 "내가 바꾼 것 / 상대가 바꾼 것"을 구분합니다. */
(() => {
  const TABLE = 'fridge_records', BASE_KEY = KEY + '-sync-base', PAGE = 1000;
  const cfg = window.FRIDGE_CONFIG || {}, key = String(cfg.publishableKey || '').trim();
  let client = null, user = null, base = {}, status = 'setup', running = false, again = false;
  let timer = 0, channel = null, live = false, renderPending = false, lastPull = 0, bootError = '';

  // ---- 상태 <-> 기록 줄(row) 변환 ----
  const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
    : v && typeof v === 'object' ? '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
    : JSON.stringify(v);
  const LISTS = { inventory: x => cleanItem(x), shopping: x => cleanItem(x, true), book: cleanRecord, deals: cleanDeal };
  const cleanEvent = x => { if (!x || dayNumber(x.date) === null || !['used', 'discarded', 'transferred', 'registered'].includes(x.type) || !Number.isSafeInteger(x.count) || x.count < 1) throw new Error('event'); return { id: String(x.id), date: x.date, type: x.type, count: x.count }; };
  const cleanDecision = x => { if (!x || dayNumber(x.date) === null || !Number.isFinite(x.seconds) || x.seconds < 0) throw new Error('decision'); return { date: x.date, seconds: x.seconds }; };
  const cleanChoice = x => { if (!x || dayNumber(x.date) === null || !recipeById(x.recipeId)) throw new Error('choice'); return { date: x.date, recipeId: x.recipeId }; };
  const cleaners = { ...LISTS, event: cleanEvent, decision: cleanDecision, choice: cleanChoice };

  function flatten(s) {
    const out = new Map(), put = (kind, id, data) => { const k = kind + '/' + id; if (!out.has(k)) out.set(k, stable(data)); };
    for (const kind of Object.keys(LISTS)) for (const x of s[kind] || []) put(kind, x.id, x);
    for (const x of s.metrics.events) put('event', x.id, x);
    for (const x of s.metrics.decisions) put('decision', x.date, x);
    if (s.choice) put('choice', 'today', s.choice);
    return out;
  }
  function build(map) {
    const next = blank(), of = kind => [...map].filter(([k]) => k.startsWith(kind + '/')).map(([, v]) => JSON.parse(v));
    for (const kind of Object.keys(LISTS)) next[kind] = of(kind);
    next.metrics.events = of('event').sort((a, b) => a.date.localeCompare(b.date));
    next.metrics.decisions = of('decision').sort((a, b) => a.date.localeCompare(b.date));
    for (const e of next.metrics.events) next.metrics[e.type] += e.count;
    next.choice = of('choice')[0] || null;
    return validate(next);
  }

  // ---- 서버와 마지막으로 맞춘 내용 ----
  function loadBase(uid) {
    try { const b = JSON.parse(localStorage.getItem(BASE_KEY)); if (b && b.uid === uid && b.rows && typeof b.rows === 'object') return b.rows; } catch {}
    return null;
  }
  function saveBase() { try { localStorage.setItem(BASE_KEY, JSON.stringify({ uid: user.id, rows: base })); } catch (e) { console.warn(e); } }

  async function fetchAll() {
    const map = new Map();
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await client.from(TABLE).select('kind,id,data').eq('deleted', false).order('kind').order('id').range(from, from + PAGE - 1);
      if (error) throw error;
      for (const r of data) { try { map.set(r.kind + '/' + r.id, stable(cleaners[r.kind](r.data))); } catch { console.warn('읽을 수 없는 기록을 건너뜀', r.kind, r.id); } }
      if (data.length < PAGE) return map;
    }
  }
  function mergeRemote(remote) {
    const local = flatten(state), merged = new Map();
    const keys = new Set([...local.keys(), ...remote.keys(), ...Object.keys(base)]);
    for (const k of keys) {
      const l = local.get(k), r = remote.get(k), b = base[k];
      let v;
      if (l === r) v = l;
      else if (b === undefined) v = r ?? l;      // 처음 만나는 기록: 서버 우선, 없으면 내 것을 올림
      else if (l === b) v = r;                   // 상대만 바꿈(삭제 포함)
      else if (r === b) v = l;                   // 나만 바꿈(삭제 포함)
      else if (l !== undefined && r !== undefined && /^(inventory|shopping|book)\//.test(k)) v = stable(merge3(JSON.parse(b), JSON.parse(l), JSON.parse(r))); // 둘 다 바꿈: 칸별로 합침
      else v = l ?? r;                           // 한쪽이 지웠으면 남긴 쪽
      if (v !== undefined) merged.set(k, v);
    }
    base = Object.fromEntries(remote);
    if (stable(Object.fromEntries(merged)) !== stable(Object.fromEntries(local))) {
      const next = build(merged);
      state = next;
      if (!localSave()) throw new Error('local-save');
      paint();
    }
    saveBase();
  }
  async function push() {
    const local = flatten(state), rows = [];
    for (const [k, v] of local) if (base[k] !== v) rows.push([k, v]);
    for (const k of Object.keys(base)) if (!local.has(k)) rows.push([k, undefined]);
    for (let i = 0; i < rows.length; i += 300) {
      const part = rows.slice(i, i + 300);
      const { error } = await client.from(TABLE).upsert(part.map(([k, v]) => {
        const cut = k.indexOf('/');
        return { owner: user.id, kind: k.slice(0, cut), id: k.slice(cut + 1), data: JSON.parse(v ?? base[k]), deleted: v === undefined };
      }), { onConflict: 'owner,kind,id' });
      if (error) throw error;
      for (const [k, v] of part) if (v === undefined) delete base[k]; else base[k] = v;
      saveBase();
    }
  }
  async function sync() {
    if (!client || !user) return;
    if (saveBlocked) { setStatus('error'); return; }
    if (running) { again = true; return; }
    running = true;
    const uid = user.id;
    try {
      do {
        again = false;
        const remote = await fetchAll();
        if (user?.id !== uid) return;
        mergeRemote(remote);
        await push();
        lastPull = Date.now();
      } while (again && user?.id === uid);
      if (user?.id === uid) setStatus('ok');
    } catch (e) { console.warn('연동 오류', e); if (user) setStatus(navigator.onLine ? 'error' : 'offline'); }
    finally { running = false; }
  }
  const schedule = (ms = 250) => { clearTimeout(timer); timer = setTimeout(sync, ms); };

  // ---- 기존 저장 뒤에 연동 예약 ----
  const localSave = save;
  save = function () { const ok = localSave(); if (ok && user) { setStatus(navigator.onLine ? 'saving' : 'offline'); schedule(); } return ok; };

  // ---- 로그인 ----
  async function connect(nextUser) {
    if (user?.id === nextUser.id) return;
    user = nextUser;
    const saved = loadBase(user.id);
    // 이 폰의 저장 파일이 비었거나 복구된 상태면, 빠진 재료를 "삭제"로 오해하지 않도록 서버 내용을 기준으로 합칩니다.
    base = saved && !recoveryNotice && observedRaw !== null ? saved : {};
    setStatus('saving');
    if (!saved && (state.inventory.length || state.shopping.length || state.book.length)) {
      try {
        const remote = await fetchAll();
        if (remote.size && !confirm(`공용 냉장고에 이미 기록이 있어요.\n이 폰의 재료 ${state.inventory.length}개 · 장보기 ${state.shopping.length}개 · 레시피 ${state.book.length}개도 합칠까요?\n\n[취소]를 누르면 공용 냉장고 내용만 사용해요.`)) {
          localStorage.setItem(KEY + '-before-sync', JSON.stringify(state));
          state = blank(); localSave();
        }
      } catch (e) { console.warn(e); user = null; setStatus(navigator.onLine ? 'error' : 'offline'); setTimeout(checkSession, 5000); return; }
    }
    subscribe(); await sync(); paint();
  }
  function subscribe() {
    if (channel) client.removeChannel(channel);
    channel = client.channel('fridge').on('postgres_changes', { event: '*', schema: 'public', table: TABLE, filter: `owner=eq.${user.id}` }, () => schedule(200))
      .subscribe(s => { live = s === 'SUBSCRIBED'; if (live) schedule(100); });
  }
  async function checkSession() {
    if (!client || user) return;
    const { data } = await client.auth.getSession();
    if (data?.session?.user) connect(data.session.user); else setStatus(navigator.onLine ? 'login' : 'offline');
  }
  async function login(form) {
    const f = new FormData(form), out = form.querySelector('.inline-error'), btn = form.querySelector('button');
    out.textContent = ''; btn.disabled = true;
    try {
      const { data, error } = await client.auth.signInWithPassword({ email: String(f.get('email')).trim(), password: String(f.get('password')) });
      if (error) { out.textContent = error.code === 'invalid_credentials' ? '이메일 또는 비밀번호가 맞지 않아요.' : error.code === 'email_not_confirmed' ? 'Supabase에서 이 계정의 이메일 확인(Auto Confirm)이 필요해요.' : navigator.onLine ? `로그인하지 못했어요. (${error.message})` : '인터넷 연결을 확인해 주세요.'; return; }
      closeSheet(); await connect(data.user);
      toast(status === 'ok' ? '공용 냉장고에 연결했어요' : '로그인했지만 아직 저장소에 연결하지 못했어요');
    } finally { btn.disabled = false; }
  }
  async function logout() {
    if (!confirm('이 폰에서 로그아웃할까요? 기록은 이 폰과 공용 냉장고에 그대로 남아요.')) return;
    if (channel) client.removeChannel(channel);
    channel = null; live = false; user = null; clearTimeout(timer);
    await client.auth.signOut({ scope: 'local' });
    closeSheet(); setStatus('login');
  }

  // ---- 화면 ----
  const LABEL = { setup: '설정 필요', login: '로그인', saving: '맞추는 중', ok: '함께 저장됨', offline: '오프라인', error: '연결 오류' };
  const HELP = {
    setup: '아직 공개용 키가 들어 있지 않아 이 폰에만 저장돼요. config.js를 확인해 주세요.',
    login: '두 폰에서 같은 계정으로 로그인하면 재료, 장보기, 레시피 북을 함께 써요.',
    saving: '공용 냉장고와 내용을 맞추고 있어요.', ok: '저장됐어요. 이 계정으로 로그인한 폰은 모두 같은 냉장고를 봐요.',
    offline: '지금 바꾼 내용은 이 폰에 저장했다가 인터넷이 연결되면 보내요.',
    error: '공용 냉장고에 연결하지 못했어요. 바꾼 내용은 이 폰에 남아 있어요. SQL 실행 여부와 Supabase 프로젝트가 일시 정지되지 않았는지 확인해 주세요.'
  };
  const chip = document.createElement('button');
  chip.id = 'syncChip'; chip.type = 'button';
  const css = document.createElement('style');
  css.textContent = '#syncChip{margin-left:auto;margin-right:8px;min-height:44px;padding:0 10px;border-radius:14px;font-size:12px;font-weight:750;white-space:nowrap;color:var(--muted)}#syncChip::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:#b9b19c}#syncChip[data-s=ok]::before{background:#4c8a55}#syncChip[data-s=error]::before{background:#b8472f}#syncChip[data-s=saving]::before,#syncChip[data-s=offline]::before{background:#d59a35}.sync-banner{display:flex;align-items:center;gap:10px;justify-content:space-between}.sync-banner p{font-size:13px;line-height:1.5}';
  document.head.append(css); $('#settingsButton').before(chip);
  function setStatus(s) { const changed = (s === 'login') !== (status === 'login'); status = s; chip.dataset.s = s; chip.textContent = LABEL[s]; chip.setAttribute('aria-label', '연동 상태: ' + LABEL[s]); if (changed) paint(); /* 로그인 안내가 나타나거나 사라질 때만 다시 그림 */ }
  function paint() {
    const typing = document.activeElement?.id === 'inventorySearch';
    if ($('#sheet').open || typing) { renderPending = true; return; }
    renderPending = false; render();
  }
  const baseRender = render;
  render = function () {
    baseRender();
    if (status === 'login') $('#main').insertAdjacentHTML('afterbegin', '<div class="info-block sync-banner"><p>같은 계정으로 로그인하면<br>두 폰이 함께 쓸 수 있어요.</p><button class="primary" type="button" data-sync="open">로그인</button></div>');
  };
  function openSync() {
    const canLogin = client && !user;
    openSheet('함께 쓰는 냉장고', `<div class="settings-list"><div class="info-block"><strong>${LABEL[status]}</strong>${esc(bootError || HELP[status])}</div>${canLogin ? `<form id="syncForm"><div class="field"><label for="syncEmail">로그인 이메일</label><input id="syncEmail" name="email" type="email" autocomplete="username" required><p class="tiny">두 폰 모두 같은 이메일과 비밀번호를 넣어 주세요.</p></div><div class="field"><label for="syncPw">비밀번호</label><input id="syncPw" name="password" type="password" autocomplete="current-password" required></div><div class="inline-error" role="alert"></div><button class="primary full" type="submit">로그인</button></form>` : ''}${user ? `<div class="info-block"><strong>로그인 계정</strong>${esc(user.email)}</div><button class="secondary full" type="button" data-sync="now">최신 내용 불러오기</button><button class="secondary full danger" type="button" data-sync="logout">이 폰에서 로그아웃</button>` : ''}</div>`);
  }
  chip.addEventListener('click', openSync);
  document.addEventListener('click', e => { const a = e.target.closest('[data-sync]')?.dataset.sync; if (a === 'open') openSync(); if (a === 'logout') logout(); if (a === 'now') { closeSheet(); setStatus('saving'); sync().then(() => toast(HELP[status])); } });
  document.addEventListener('submit', e => { if (e.target.id === 'syncForm') { e.preventDefault(); login(e.target); } });
  $('#sheet').addEventListener('close', () => { if (renderPending) paint(); });
  document.addEventListener('focusout', e => { if (e.target.id === 'inventorySearch' && renderPending) setTimeout(paint, 200); });
  window.syncWarning = () => user ? '\n\n주의: 로그인 중이라 두 사람이 함께 쓰는 냉장고 전체가 바뀌어요.' : '';

  // ---- 시작 ----
  function badKey() {
    if (!key || key.includes('붙여넣기')) return '아직 공개용 키가 들어 있지 않아 이 폰에만 저장돼요. config.js를 확인해 주세요.';
    let role = ''; try { role = JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role; } catch {}
    if (key.startsWith('sb_secret_') || role === 'service_role') return '비밀 키가 들어 있어 연결을 막았어요. 이 키가 이미 공개됐다면 Supabase에서 바로 폐기하고, Publishable key로 바꿔 주세요.';
    if (!key.startsWith('sb_publishable_') && role !== 'anon') return '키 형식이 맞지 않아요. sb_publishable_ 로 시작하는 키인지 확인해 주세요.';
    return '';
  }
  bootError = badKey();
  if (bootError || !window.supabase) { bootError ||= '연동 파일(supabase.js)을 불러오지 못했어요.'; setStatus('setup'); chip.dataset.s = 'setup'; return; }
  client = window.supabase.createClient(cfg.url, key, { auth: { storageKey: KEY + '-auth', detectSessionInUrl: false } });
  client.auth.onAuthStateChange((event, session) => setTimeout(() => {
    if (session?.user) connect(session.user);
    else if (event === 'SIGNED_OUT' && user) { user = null; if (channel) client.removeChannel(channel); channel = null; live = false; setStatus('login'); }
  }, 0));
  const wake = () => { if (document.hidden) return; if (user) schedule(50); else checkSession(); };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  window.addEventListener('offline', () => { if (user) setStatus('offline'); });
  setInterval(() => { if (user && !document.hidden && navigator.onLine && Date.now() - lastPull > (live ? 60000 : 10000)) schedule(0); }, 5000);
  setStatus('saving'); checkSession();
})();
