// ============================================================
// 💰 정산 모듈 (settlement.js)
//   📦 아이템 드랍 → 담당자 전달 → 보관함 → 입찰/판매 → 정산(균등 배분)
//   💸 복구·축복 지원비 (주 단위 신청 → 운영진 확정 → 지급)
//
// - app.js 가 먼저 로드되어야 함 (db, users, schedules, isAdmin, getHash, ADMIN_PW_HASH 등을 사용)
// - 모든 로직은 이 파일 안(IIFE)에 격리되어 app.js 와 이름이 겹치지 않음. 바깥에는 window.Settle 만 노출.
//
// Firebase 경로
//   boss_items/{bossId}/items               보스별 아이템 이름 목록 (입력할 때마다 자동 누적)
//   boss_drops/{날짜}_{bossId}/items/{id}    드랍 기록
//   boss_storage/{id}                       보관함 (전달 완료된 아이템 + 판매 정보)
//   boss_settlement/{S타임스탬프}             정산 내역
//   hunter_config/storageManagers           담당자 (userId 배열)
//   boss_reimburse/{주시작일(일)}/{id}        지원비 신청
//   boss_reimburse_img/{id}                 지원비 증빙 이미지 (압축 dataURL, 보기 눌렀을 때만 로드)
//   hunter_config/reimbursePrices           지원비 단가 {recovery, blessing}
// ============================================================
(function () {
'use strict';

const UNIT = '다이아';
const SERVERS = {
    jingir:  { name: '진기르', color: '#3498db' },
    pandora: { name: '판도라', color: '#9b59b6' },
    support: { name: '지원',   color: '#27ae60' }
};

// ── 공통 유틸 ──────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (Number(n) || 0).toLocaleString();
const sid = (v) => String(v == null ? '' : v).replace(/[^0-9A-Za-z_\-]/g, '');   // onclick 인자용으로 정리한 키
const nowIso = () => new Date().toISOString();
const koCmp = (a, b) => String(a).localeCompare(String(b), 'ko');

function serverBadge(sv) {
    if (!sv) return '';
    const s = SERVERS[sv] || { name: sv, color: '#95a5a6' };
    return `<span style="display:inline-block; padding:1px 6px; border-radius:4px; background:${s.color}; color:white; font-size:0.72rem; font-weight:bold; margin-left:4px;">${esc(s.name)}</span>`;
}
function badge(text, color) {
    return `<span style="display:inline-block; padding:2px 8px; border-radius:10px; background:${color}; color:white; font-size:0.74rem; font-weight:bold;">${text}</span>`;
}
function chip(label, active, color, onclick) {
    return `<button onclick="${onclick}" style="padding:4px 12px; border-radius:20px; border:2px solid ${color}; background:${active ? color : 'white'}; color:${active ? 'white' : color}; font-size:0.8rem; font-weight:bold; cursor:pointer;">${label}</button>`;
}
function actBtn(label, onclick, bg) {
    return `<button onclick="${onclick}" style="padding:6px 11px; border:none; border-radius:6px; background:${bg}; color:white; font-size:0.8rem; font-weight:bold; cursor:pointer;">${label}</button>`;
}
// ※ style.css 에 input,select{width:100%; padding:10px; margin-bottom:10px} 전역 규칙이 있어서
//   체크박스·인라인 입력은 아래 스타일로 크기/여백을 명시해 덮어쓴다.
const inputStyle = 'width:100%; margin:0; padding:9px; border:2px solid #ddd; border-radius:7px; font-size:0.92rem; box-sizing:border-box; background:white;';
const cbStyle = 'width:16px; height:16px; margin:0; padding:0; border:none; flex:none; cursor:pointer;';

// ── 상태 ─────────────────────────────────────────────────
const state = {
    inited: false, pane: 'items', storageLoaded: false, dropTarget: 'follow', dropStRefs: {}, dropStorage: {}, variants: [], variantNames: {},                                                       // variantNames: 층 이름(공백 제거) → 어느 스케줄에든 등록된 보스 이름
     variantSel: '', variantMem: {}, undeliv: [], undelivLoaded: false, undelivLoading: false, undelivStale: false, admVariants: {}, admEntries: [], admBoss: '', adm: null, admLoading: false,
    managers: [],                 // 담당자 userId[]
    storage: [], stFilter: 'all', stServer: '',
    drops: [], dropKey: '', dropRef: null, bossItems: [],
    settlements: [], recipients: new Set(), calcItemIds: [],
    calcMode: 'equal', calcRatios: { jingir: 0, pandora: 0, support: 0, other: 0 }, calcFixed: {},     // 정산 계산: 분배 방식 / 서버별 비율(%) / 직접 지정 금액
    stQuery: '', stCat: { type: '', job: '' }, stSort: 'recent', stShow: 40, stPanel: false,      // 보관함 검색 / 종류·직업 분류 / 정렬 / 한 번에 보여줄 개수
    catRules: {}, catCache: {}, catDraft: null, itemTags: {},                                          // + 아이템별로 직접 지정한 분류(이름 → {type, job})
                                                         // 분류 규칙(관리자 설정) / 이름별 분류 계산 캐시 / 설정창 임시 편집본
    backupStatus: null, backupCool: 0,
    serverChanges: {}, serverChOn: false,                                                       // 운영진이 서버를 바꾼 기록 { 번호: [{ms, from, to}] } (길드원이 출석하며 바꾼 것과 같게 계산하려고)
    statsOff: 0, statsForceCur: false,                                                       // 통계 탭에서 보고 있는 주(0=이번 주, 1=지난 주 …) / 내 출석·입찰·분배 계산은 항상 이번 주로 고정
    distMonth: null, distSel: '', distBusy: false, distErr: '', distToken: 0,                     // 분배 정산의 기준 월(월 출석률)
    assignDocs: {}, assignRefs: {}, assignVer: 0, assignVerSeen: 0,                              // 서버 배정 문서(일~토 주별, 일요일 키) 실시간 보관
    nameChanges: [],                                                                           // 길드원 이름 변경 내역(기기의 [내 이름]을 새 이름으로 옮기는 데 씀)
    dropBusy: false,                                                                           // 드랍 기록을 저장하는 중 (한 번 더 눌러도 다시 기록하지 않음)
    supDirty: false,                                                                           // 지원조 명단을 고르는 중(저장 전)인지
    mypay: { list: [], loaded: false, err: false, sig: '' },                                   // 내 분배금: 최근 정산 기록(본인 몫만 화면에 보여 줌)
    bidRule: { minRate: 50, ready: false }, bidElig: { att: {}, today: '', at: 0 },            // 입찰 자격: 2순위 출석률 기준 / 신청 시점에 읽은 당일 출석
    dist: { minRate: 50, tiers: [{ size: 10, pct: 50 }, { size: 10, pct: 30 }, { size: 10, pct: 20 }], ready: false },   // 분배 기준 (출석률 50% 이상 · 1~10등 50% / 11~20등 30% / 21~30등 20%)
    bids: {}, bidSel: new Set(), bidAdmin: '',
    itemPrices: {}, part: { exclude: {}, configured: false, ready: false }, partRaw: null, partStats: null, partAt: 0, partBusy: false, partWeek: '',   // 아이템별 입찰가 / 출석률 설정(제외 보스) / 이번 주 출석 통계                                                          // 입찰 신청: { 사용자ID: { 아이템ID: 입찰 } } / 체크한 아이템 / 관리자 패널 상태
                                                                     // 구글시트 백업 상태(Apps Script 가 기록) / 연속 요청 방지
    supportTeam: [], calcSupportPct: 50                                                                  // 지원조 명단(userId[], 관리자만 설정) / 지원조 몫(%)
};

function depsOk() {
    return typeof db !== 'undefined' && typeof users !== 'undefined' && typeof schedules !== 'undefined' && typeof isAdmin !== 'undefined';
}
const getUsers = () => (typeof users !== 'undefined' && Array.isArray(users)) ? users : [];
const getSchedules = () => (typeof schedules !== 'undefined' && Array.isArray(schedules)) ? schedules.filter(x => !x.adhoc) : [];      // 관리자 임시 출석 체크(adhoc)는 정규 일정이 아님
const userById = (id) => getUsers().find(u => Number(u.id) === Number(id));
const myNameList = () => (typeof getMyNames === 'function') ? getMyNames() : [];

// ── 권한 ─────────────────────────────────────────────────
async function requireAdmin() {
    if (isAdmin) return true;
    const pw = prompt('관리자 비밀번호를 입력하세요:');
    if (pw === null) return false;
    let ok = false;
    try { ok = (await getHash(pw)) === ADMIN_PW_HASH; } catch (e) { ok = false; }
    if (!ok) alert('❌ 비밀번호가 틀렸습니다.');
    return ok;
}
function isMyManager() {
    const names = myNameList();
    return getUsers().some(u => names.includes(u.name) && state.managers.includes(Number(u.id)));
}
const canManage = () => !!isAdmin || isMyManager();
async function requireManage() { return canManage() ? true : requireAdmin(); }

// ── 모달 ─────────────────────────────────────────────────
function showModal(html) {
    let m = $('settle-modal');
    if (!m) {
        m = document.createElement('div');
        m.id = 'settle-modal';
        m.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.5); z-index:3000; display:none; justify-content:center; align-items:center;';
        m.addEventListener('click', (e) => { if (e.target === m) closeModal(); });
        document.body.appendChild(m);
    }
    m.innerHTML = `<div style="background:white; border-radius:12px; padding:20px; width:92%; max-width:420px; max-height:88vh; overflow-y:auto;">${html}</div>`;
    m.style.display = 'flex';
}
function closeModal() {
    const m = $('settle-modal');
    if (m) { m.style.display = 'none'; m.innerHTML = ''; }
}

// ── 화면 뼈대 (탭 최초 진입 시 1회 생성) ───────────────────────
function buildRoot() {
    const root = $('settle-root');
    root.innerHTML = `
    <div id="settle-pane-items">
        <!-- 내 분배금 (본인 것만) -->
        <div class="card" id="settle-mypay-card" style="display:none; border:2px solid #f5cba7; background:#fffaf2;">
            <h2 style="font-size:1.05rem; margin:0 0 8px;">💰 내 분배금</h2>
            <div id="settle-mypay"></div>
        </div>

        <!-- 지난 정산 내역 (혈원용 · 관리자·담당자는 정산 카드의 [지난 정산 내역]으로 봄) -->
        <div class="card" id="settle-past-card" style="display:none;"></div>

        <!-- 정산 (관리자·담당자만 보임) -->
        <div class="card" id="settle-calc-card">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:6px;">
                <h2 style="font-size:1.05rem; margin:0;">📊 정산</h2>
                <div id="settle-calc-actions" style="display:flex; gap:6px; flex-wrap:wrap;"></div>
            </div>
            <p style="font-size:0.8rem; color:#7f8c8d; margin:0 0 8px; line-height:1.55;">낙찰된 금액이 여기에 쌓여요. <b>[이번 아이템 판매 금액 정산 진행]</b>에서 출석률로 계산한 금액을 확인하고 <b>[분배 완료]</b>를 누르면 개인별 금액으로 확정되고, 쌓인 금액은 0이 됩니다.</p>
            <div id="settle-accum"></div>
            <div id="settle-calc-area"></div>
            <div id="settle-history-area"></div>
        </div>

        <!-- 보관함 -->
        <div class="card">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
                <h2 style="font-size:1.05rem; margin:0;">🏪 아이템 보관함</h2>
                <div id="settle-storage-actions" style="display:flex; gap:6px; flex-wrap:wrap;"></div>
            </div>
            <div id="settle-bids-area"></div>
            <div id="settle-storage-filters" style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;"></div>
            <div id="settle-storage-cats"></div>
            <div id="settle-storage-list"></div>
            <div id="settle-bid-bar"></div>
        </div>

    </div>
`;
}

function showPane() {                                           // 아이템/정산 탭은 아이템·정산 화면 하나뿐 (복구비 관리는 [복구비] 탭으로 옮김)
    state.pane = 'items';
    const it = $('settle-pane-items');
    if (it) it.style.display = 'block';
}
function renderSeg() { /* 예전의 [아이템·정산 / 복구비 관리] 전환 막대는 복구비 탭으로 옮겨져서 하는 일 없음 */ }

// 하단 [정산] 메뉴는 관리자·담당자에게만 보임 (일반 사용자는 출석 · 복구비 신청 · 내 정보 중심)
// 하단 [정산] 메뉴는 모두에게 보임. 관리자·담당자는 전체 기능, 일반 사용자는 아이템 보관함만 (낙찰자·낙찰가·정산·복구비 관리·백업은 숨김)
function updateNav() {
    const n = $('nav-settle');
    if (n) n.style.display = '';
}
// 권한(관리자·담당자 여부)에 맞게 화면 정리: 일반 사용자에겐 정산 카드·구분 버튼·미전달 칩·낙찰가 정렬을 숨김
function viewerSync() {
    const mg = canManage();
    if (!mg && state.stFilter === 'undelivered') state.stFilter = 'all';
    if (!mg && state.stSort === 'price') state.stSort = 'recent';
    const calc = $('settle-calc-card'); if (calc) calc.style.display = mg ? '' : 'none';
    const past = $('settle-past-card'); if (past && (past.style.display === 'none') !== mg) renderPastCard();      // 관리자 모드를 켜고 끄면 혈원용 정산 내역도 바로 숨김/표시
}

// ── 탭 진입/모드 변경 ────────────────────────────────────
function onOpen() {
    const root = $('settle-root');
    if (!root) return;
    if (!depsOk()) {
        root.innerHTML = '<div class="card"><p style="color:#c0392b;">정산 모듈을 시작할 수 없습니다. app.js 가 먼저 로드되었는지 확인하세요.</p></div>';
        return;
    }
    if (!state.inited) {
        buildRoot();
        state.inited = true;
        showPane('items');
    }
    if (!state.viewerDefaulted) { state.viewerDefaulted = true; if (state.stFilter === 'all') state.stFilter = 'pending'; }     // 처음에는 "보관중"인 아이템부터 (다른 상태는 칩을 눌러서)
    ensureListeners();
    refreshAll();
}
function onModeChange() {
    syncDropBox(true);
    updateNav();
    myAttTick();
    renderBackupCard();
    partToggleTick();
    renderPartCard(true);
    renderDistCard(true);
    renderSupportCard(true);
    navFit();
    if (state.inited) { syncBidListeners(); refreshAll(); }
    rbRenderUser();
    reimbSegSync();
}
function refreshAll() {
    renderStorage();
    renderCalcActions();
    renderMyPay();
    if (state.stFilter === 'undelivered' && (!state.undelivLoaded || state.undelivStale) && !state.undelivLoading) loadUndelivered();
}

// 담당자/보관함 구독은 필요할 때(정산 탭 열기, 드랍 칸 펼치기)만 시작 — 출석 화면을 열 때마다 보관함 전체를 내려받지 않도록
let listenersOn = false;
// 담당자 목록은 아주 작아서 출석 탭 시작 때 구독, 보관함 "전체"는 정산 탭을 열 때만 구독
let managersOn = false, storageOn = false;
function ensureManagers() {
    if (managersOn || !depsOk()) return;
    managersOn = true;
    db.ref('hunter_config/storageManagers').on('value', snap => {
        state.managers = Object.values(snap.val() || {}).map(Number).filter(n => !isNaN(n));
        renderDrops(); renderStorage(); renderCalcActions(); renderVariantSelect(); updateNav();
    });
}
function ensureStorage() {
    if (storageOn || !depsOk()) return;
    storageOn = true;
    db.ref('boss_storage').on('value', snap => {
        const arr = [];
        snap.forEach(ch => { const v = ch.val(); if (v && typeof v === 'object') arr.push(Object.assign({}, v, { id: v.id != null ? v.id : ch.key })); });
        state.storage = arr;
        state.storageLoaded = true;
        renderPastCard();                                  // 판매일은 보관함에서 읽으므로 보관함이 바뀌면 같이 갱신
        renderStorage(); renderDrops(); renderCalcActions();
    });
}
let supportOn = false;
function ensureSupportTeam() {
    if (supportOn || !depsOk()) return;
    supportOn = true;
    db.ref('hunter_config/supportTeam').on('value', snap => {
        state.supportTeam = Object.values(snap.val() || {}).map(Number).filter(n => !isNaN(n));
        renderSupportCard(false);
        renderCalcActions();
        teamRulesRefresh();
        if ($('settle-calc-area') && $('settle-calc-area').innerHTML) renderCalc();        // 정산 계산 화면이 열려 있으면 지원조 표시/계산 갱신
    });
}
function ensureListeners() { ensureManagers(); ensureSupportTeam(); ensureCatRules(); ensureItemTags(); ensureItemPrices(); ensureDist(); ensureBidRule(); ensureStorage(); syncBidListeners(); }

// ============================================================
// 📦 드랍 기록
// ============================================================
function renderWinnerSelect() {
    const sel = $('settle-drop-winner');
    if (!sel) return;
    const prev = sel.value;
    const list = getUsers().slice().sort((a, b) => koCmp(a.name, b.name));
    sel.innerHTML = '<option value="">획득자 선택</option>' + list.map(u => {
        const sv = SERVERS[u.server] ? ' (' + SERVERS[u.server].name + ')' : '';
        return `<option value="${Number(u.id)}">${esc(u.name + sv)}</option>`;
    }).join('');
    if (prev) sel.value = prev;
}

// ── 기록 대상 보스: 출석 탭의 "현재 진행 중인 보스"를 따라감 (수동으로 다른 보스도 선택 가능) ──
const nowD = () => (typeof getEffectiveNow === 'function') ? getEffectiveNow() : new Date();
function ymdOf(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }

// 오늘 이미 시작한 보스 중 가장 최근 것 (진행 중인 보스가 없을 때 기본 대상)
function latestBossToday() {
    const now = nowD();
    const mins = now.getHours() * 60 + now.getMinutes();
    const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t)); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
    const list = getSchedules()
        .filter(b => b && b.dayOfWeek === now.getDay() && toMin(b.time) !== null && toMin(b.time) <= mins)
        .sort((a, b) => toMin(a.time) - toMin(b.time));
    return list.length ? list[list.length - 1] : null;
}

// "위에서 선택한 보스" 기준 대상 (출석 탭의 현재 보스 → 없으면 가장 최근 보스)
function followTarget() {
    const manualDate = (typeof currentScheduleDate !== 'undefined' && currentScheduleDate) ? currentScheduleDate : null;
    let bossId = (typeof currentScheduleId !== 'undefined') ? currentScheduleId : null;
    let fallback = false;
    if (!bossId && !manualDate) {
        const lb = latestBossToday();
        if (lb) { bossId = lb.id; fallback = true; }
    }
    const boss = bossId ? (getSchedules().find(s => s.id === bossId) || null) : null;
    return { date: manualDate || ymdOf(nowD()), bossId: bossId, boss: boss, fallback: fallback };
}

function dropTarget() {
    const v = state.dropTarget;
    if (v && v !== 'follow') {                      // "YYYY-MM-DD_보스ID" (날짜는 10자 고정)
        const date = v.slice(0, 10), bossId = v.slice(11);
        return { date: date, bossId: bossId, boss: getSchedules().find(s => s.id === bossId) || null, fallback: false };
    }
    return followTarget();
}

function renderDropTargets() {
    const sel = $('settle-drop-target');
    if (!sel) return;
    const f = followTarget();
    const when = (f.boss ? f.boss.time + ' ' + f.boss.name : '');
    const dateTxt = (f.date !== ymdOf(nowD())) ? f.date.slice(5) + ' ' : '';
    let followLabel;
    if (f.boss && !f.fallback) followLabel = '⭐ 선택된 보스 · ' + dateTxt + when;
    else if (f.boss)           followLabel = '⭐ 최근 보스 · ' + when;
    else                       followLabel = '⭐ 선택된 보스 없음';
    const now = nowD();
    const group = (label, d) => {
        const list = getSchedules().filter(b => b && b.dayOfWeek === d.getDay()).sort((a, b) => String(a.time).localeCompare(String(b.time)));
        if (!list.length) return '';
        const ds = ymdOf(d);
        return `<optgroup label="${label} (${ds.slice(5)})">` + list.map(b => `<option value="${ds}_${esc(b.id)}">${esc(b.time)} ${esc(b.name)}</option>`).join('') + '</optgroup>';
    };
    const yest = new Date(now); yest.setDate(now.getDate() - 1);
    const prev = state.dropTarget;
    sel.innerHTML = '<option value="follow">' + esc(followLabel) + '</option>' + group('오늘', now) + group('어제', yest);
    sel.value = Array.from(sel.options).some(o => o.value === prev) ? prev : 'follow';
    state.dropTarget = sel.value;
}

function onDropTargetChange() {
    const sel = $('settle-drop-target');
    state.dropTarget = sel ? sel.value : 'follow';
    syncDropBox(true);
}

function loadDrops() {
    const t = dropTarget();
    const key = (t.date && t.bossId) ? t.date + '_' + t.bossId : '';
    if (key && key === state.dropKey && state.dropRef) return;      // 같은 대상이면 다시 구독하지 않음
    if (state.dropRef) { state.dropRef.off('value'); state.dropRef = null; }
    state.dropKey = key;
    state.drops = [];
    Object.keys(state.dropStRefs).forEach(k => state.dropStRefs[k].off('value'));
    state.dropStRefs = {}; state.dropStorage = {};
    loadVariants(t.bossId);
    renderDrops();
    if (!key) return;
    const ref = db.ref('boss_drops/' + key + '/items');
    state.dropRef = ref;
    ref.on('value', snap => {
        if (state.dropRef !== ref) return;
        const arr = [];
        snap.forEach(ch => {
            const v = ch.val();
            if (v && typeof v === 'object') arr.push(Object.assign({}, v, { id: v.id != null ? v.id : ch.key, _k: ch.key }));
        });
        arr.sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
        state.drops = arr;
        syncDropStorage();
        renderDrops();
    });
}

// 이 보스 드랍 건별로 보관함 항목만 구독 (보관함 전체를 받지 않고도 '보관중/낙찰 완료' 표시)
function syncDropStorage() {
    const want = {};
    state.drops.forEach(d => { want[sid(d.id)] = d.id; });
    Object.keys(state.dropStRefs).forEach(k => {
        if (!want[k]) { state.dropStRefs[k].off('value'); delete state.dropStRefs[k]; delete state.dropStorage[k]; }
    });
    Object.keys(want).forEach(k => {
        if (state.dropStRefs[k]) return;
        const ref = db.ref('boss_storage/' + want[k]);
        state.dropStRefs[k] = ref;
        ref.on('value', snap => {
            if (state.dropStRefs[k] !== ref) return;
            const v = snap.val();
            if (v && typeof v === 'object') state.dropStorage[k] = Object.assign({}, v, { id: v.id != null ? v.id : want[k] });
            else delete state.dropStorage[k];
            renderDrops();
        });
    });
}

// ── 출석 탭 "현재 진행 중인 보스" 아래에 들어가는 드랍 칸 ──
let dropMsgTimer = null;
function showDropMsg(text) {
    const el = $('settle-drop-msg');
    if (!el) return;
    el.textContent = text;
    el.style.display = 'block';
    clearTimeout(dropMsgTimer);
    dropMsgTimer = setTimeout(() => { el.style.display = 'none'; }, 6000);
}

function buildDropBox() {
    const box = $('drop-box');
    if (!box || box.dataset.built) return false;
    box.dataset.built = '1';
    const lab = 'font-size:0.8rem; font-weight:bold; color:#555; display:block; margin:0 0 4px;';
    box.innerHTML = `
    <details id="settle-drop-details" style="border:1px solid #e0e0e0; border-radius:10px; background:white;">
        <summary style="padding:11px 14px; cursor:pointer; font-weight:bold; color:#2c3e50; font-size:0.92rem;">
            📦 드랍 기록 <span id="settle-drop-count" style="margin-left:6px; padding:1px 8px; border-radius:10px; background:#eef2f5; color:#5D6D7E; font-size:0.75rem;"></span>
        </summary>
        <div style="padding:2px 14px 14px;">
            <p style="font-size:0.78rem; color:#7f8c8d; margin:0 0 10px;">보스에서 나온 아이템과 획득자를 기록하고, 담당자에게 전달되면 ✅ 전달완료를 체크하세요(보관함에 등록됩니다). 보스가 끝난 뒤에도 기록할 수 있고, 지난 보스는 "기록할 보스"에서 오늘·어제 것을 고르세요. 아이템 이름은 처음 입력하면 이 보스 목록에 저장되어 다음부터 선택할 수 있습니다.</p>
            <label style="${lab}">기록할 보스</label>
            <select id="settle-drop-target" onchange="Settle.onDropTargetChange()" style="${inputStyle} margin-bottom:8px;"></select>
            <div id="settle-drop-variant-wrap" style="display:none; margin-bottom:8px;">
                <label style="${lab}">어떤 보스를 잡았나요?</label>
                <select id="settle-drop-variant" onchange="Settle.onVariantChange()" style="${inputStyle}"></select>
            </div>
            <div id="settle-var-edit" style="text-align:right; margin:-2px 0 8px;"></div>
            <select id="settle-drop-item" onchange="Settle.onItemSelect()" style="${inputStyle} margin-bottom:6px;"></select>
            <input type="text" id="settle-drop-item-direct" maxlength="60" placeholder="아이템 이름을 직접 입력" style="${inputStyle} display:none; border-color:#e67e22; margin-bottom:6px;">
            <div style="display:flex; gap:6px;">
                <select id="settle-drop-winner" style="${inputStyle} flex:1;"></select>
                <button class="btn btn-primary" onclick="Settle.addDrop()" style="white-space:nowrap;">➕ 기록</button>
            </div>
            <div id="settle-drop-msg" style="display:none; margin-top:8px; padding:7px 10px; background:#d5f4e6; color:#16a085; border-radius:6px; font-size:0.82rem; font-weight:bold;"></div>
            <div id="settle-drops-list" style="margin-top:12px;"></div>
        </div>
    </details>`;
    return true;
}

// 출석 탭의 현재 보스/날짜/사용자/스케줄/관리자 모드가 바뀌면 드랍 칸을 맞춰서 갱신
let dropSig = '';
function dropSignature() {
    const cs = (typeof currentScheduleId !== 'undefined') ? currentScheduleId : null;
    const cd = (typeof currentScheduleDate !== 'undefined') ? currentScheduleDate : null;
    const f = followTarget();
    return [cs, cd, f.bossId, f.date, getUsers().length, getSchedules().length, !!isAdmin, state.dropTarget, myNameList().join(',')].join('|');
}
function syncDropBox(force) {
    if (!$('settle-drop-target')) return;
    const sig = dropSignature();
    if (!force && sig === dropSig) return;
    dropSig = sig;
    updateNav();
    rbRenderUser();
    if (state.inited) { syncBidListeners(); renderStorage(); }
    renderDropTargets();
    renderWinnerSelect();
    renderVariantSelect();
    loadDrops();
    renderDrops();
    dropBoxAuto();
}
// 기록할 보스가 있으면 펼치고, 없으면 접어 둠 (직접 펼치거나 접으면 보스가 바뀔 때까지 그대로)
let dropAutoKey = null;
function dropBoxAuto() {
    const d = $('settle-drop-details'), t = dropTarget(), key = t.boss ? t.date + '_' + t.bossId : '';
    if (!d || key === dropAutoKey) return;
    dropAutoKey = key; d.open = !!key;
}
function initDropBox() {
    if (!depsOk() || !buildDropBox()) return;
    const start = () => { ensureManagers(); syncDropBox(true); setInterval(() => syncDropBox(false), 1000); };
    if (typeof authReadyPromise !== 'undefined' && authReadyPromise && typeof authReadyPromise.then === 'function') authReadyPromise.then(start);
    else start();
}

// 저장소 상태를 최신으로 확인 (구독 전이면 한 건만 직접 조회)
async function stFresh(id) {
    if (state.storageLoaded) return stById(id);
    try {
        const v = (await db.ref('boss_storage/' + id).once('value')).val();
        return (v && typeof v === 'object') ? Object.assign({}, v, { id: v.id != null ? v.id : id }) : null;
    } catch (e) { return stById(id); }
}




/*__DROP_REMOVED_loadDrops__*/

// ── 이 시간대에 나올 수 있는 보스(층) 목록 ─────────────────────
// 일정 이름에 "/" 가 있으면 자동으로 나눔: "오만 1층 / 6층" → ["오만 1층", "오만 6층"], "라바 암살/마령" → ["라바 암살", "마령"]
function deriveVariants(name) {
    const raw = String(name || '');
    const i = raw.indexOf('/');
    if (i <= 0) return [];
    const L = raw.slice(0, i).trim(), R = raw.slice(i + 1).trim();
    if (!L || !R) return [];
    const m = /^(.*?)(\d+)\s*층?$/.exec(L);
    if (m && /^\d+\s*층$/.test(R)) return [(m[1] + m[2] + '층').trim(), (m[1] + R.replace(/\s+/g, '')).trim()];
    return [L, R];
}
const variantKey = (label) => String(label).replace(/[.$#\[\]\/]/g, '_');

let varReq = 0, itemsReq = 0;
// ── 같은 층 이름의 보스 이름 가져오기 ──
//   보스 이름("오만 1층 · 왕곡의 제니스 퀸")은 스케줄마다 따로 저장(boss_variants/{스케줄번호})되는데,
//   관리 탭의 [보스 아이템 설정]은 모든 스케줄의 것을 층 이름 기준으로 합쳐서 보여 주므로, 드랍 기록도 같게 맞춤:
//   이 스케줄에 보스 이름이 없는 층은, 다른 스케줄에 같은 층 이름으로 등록된 보스 이름을 가져다 씀 (이 스케줄에 직접 등록한 이름이 있으면 그것이 우선)
let varNamesOn = false;
function ensureVariantNames() {
    if (varNamesOn || !depsOk()) return;
    varNamesOn = true;
    db.ref('boss_variants').on('value', snap => {
        const all = snap.val() || {}, map = {};
        Object.keys(all).sort().forEach(sid => {
            Object.values(all[sid] || {}).forEach(v => {
                if (!v || typeof v !== 'object') return;
                const label = String(v.label || '').trim(), nm = String(v.bossName || '').trim();
                if (label && nm && !map[normName(label)]) map[normName(label)] = nm;
            });
        });
        state.variantNames = map;
        if (dropTarget().bossId && state.variants.length) { fillVariantNames(); renderVariantSelect(); }
    });
}
function fillVariantNames() {                                  // 이 스케줄에 직접 등록한 이름(own)이 있으면 그것, 없으면 다른 스케줄에 같은 층 이름으로 등록된 이름 (매번 다시 계산하므로 원래 쪽이 바뀌면 따라감)
    state.variants.forEach(v => { if (v.own === undefined) v.own = v.bossName || ''; v.bossName = v.own || state.variantNames[normName(v.label)] || ''; });
}

function loadVariants(bossId) {
    const boss = bossId ? getSchedules().find(b => b.id === bossId) : null;
    const remember = (list) => (state.variantMem[bossId] && list.some(v => v.label === state.variantMem[bossId])) ? state.variantMem[bossId] : '';
    ensureVariantNames();
    state.variants = boss ? deriveVariants(boss.name).map(l => ({ label: l, bossName: '' })) : [];
    fillVariantNames();
    state.variantSel = remember(state.variants);
    renderVariantSelect();
    loadBossItems();
    if (!bossId) return;
    const req = ++varReq;
    db.ref('boss_variants/' + bossId).once('value').then(snap => {       // 직접 등록한 보스 이름이 있으면 그것을 사용
        if (req !== varReq || dropTarget().bossId !== bossId) return;
        const stored = Object.values(snap.val() || {})
            .filter(v => v && typeof v === 'object' && String(v.label || '').trim())
            .map(v => ({ label: String(v.label).trim(), bossName: String(v.bossName || '').trim() }));
        if (!stored.length) return;
        state.variants = stored;
        fillVariantNames();
        state.variantSel = remember(stored);
        renderVariantSelect();
        loadBossItems();
    }).catch(e => console.warn('보스 목록 로드 실패:', e));
}

function renderVariantSelect() {
    const wrap = $('settle-drop-variant-wrap'), sel = $('settle-drop-variant'), edit = $('settle-var-edit');
    if (!wrap || !sel) return;
    const t = dropTarget();
    if (edit) edit.innerHTML = (t.boss && canManage())
        ? '<button onclick="Settle.openVariants()" style="padding:3px 9px; border:1px solid #8e44ad; border-radius:6px; background:white; color:#8e44ad; font-size:0.75rem; font-weight:bold; cursor:pointer;">⚙️ 이 시간대 보스 이름 등록</button>'
        : '';
    const need = state.variants.length >= 2;
    wrap.style.display = need ? 'block' : 'none';
    if (!need) { state.variantSel = ''; return; }
    sel.innerHTML = '<option value="">어떤 보스인지 선택 (필수)</option>'
        + state.variants.map(v => `<option value="${esc(v.label)}">${esc(v.label)}${v.bossName ? ' · ' + esc(v.bossName) : ''}</option>`).join('');
    sel.value = state.variantSel || '';
}

function onVariantChange() {
    const sel = $('settle-drop-variant');
    state.variantSel = sel ? sel.value : '';
    const t = dropTarget();
    if (t.bossId) state.variantMem[t.bossId] = state.variantSel;     // 같은 시간대에서는 방금 고른 보스를 기억
    loadBossItems();
}

// ── 시간대 보스 이름 등록 (관리자/담당자) ──
function varRowHtml(v) {
    return `<div class="settle-var-row" style="display:flex; gap:6px; margin-bottom:6px; align-items:center;">
        <input type="text" class="settle-var-label" maxlength="30" placeholder="구분 (예: 오만 1층)" value="${esc(v.label)}" style="${inputStyle} flex:1;">
        <input type="text" class="settle-var-name" maxlength="40" placeholder="보스 이름 (선택)" value="${esc(v.bossName)}" style="${inputStyle} flex:1.3;">
        <button onclick="Settle.removeVariantRow(this)" style="padding:8px 10px; border:none; border-radius:6px; background:#e74c3c; color:white; cursor:pointer; flex:none;">✕</button>
    </div>`;
}
async function openVariants() {
    const t = dropTarget();
    if (!t.boss) return;
    if (!(await requireManage())) return;
    const rows = state.variants.length ? state.variants : [{ label: '', bossName: '' }];
    showModal(`
        <h3 style="margin:0 0 4px; color:#2c3e50;">⚙️ 보스 이름 등록</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0 0 10px;"><b>${esc(t.boss.time + ' ' + t.boss.name)}</b> 시간대에 나올 수 있는 보스를 등록하세요. 드랍을 기록할 때 이 중에서 고릅니다. (2개 이상이면 선택창이 나타납니다)</p>
        <div id="settle-var-rows">${rows.map(varRowHtml).join('')}</div>
        <button onclick="Settle.addVariantRow()" style="padding:6px 12px; border:1px dashed #8e44ad; border-radius:6px; background:white; color:#8e44ad; font-weight:bold; font-size:0.82rem; cursor:pointer;">+ 보스 추가</button>
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('저장', 'Settle.saveVariants()', '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('일정 이름대로', 'Settle.resetVariants()', '#7f8c8d').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'flex:1; padding:11px')}
        </div>`);
}
function addVariantRow() {
    const box = $('settle-var-rows');
    if (box) box.insertAdjacentHTML('beforeend', varRowHtml({ label: '', bossName: '' }));
}
function removeVariantRow(btn) {
    const row = btn && btn.closest ? btn.closest('.settle-var-row') : null;
    if (row) row.remove();
}
async function saveVariants() {
    const t = dropTarget();
    if (!t.bossId) return;
    if (!(await requireManage())) return;
    const list = [], seen = new Set();
    document.querySelectorAll('#settle-var-rows .settle-var-row').forEach(r => {
        const label = (r.querySelector('.settle-var-label').value || '').trim();
        const bossName = (r.querySelector('.settle-var-name').value || '').trim();
        if (label && !seen.has(label)) { seen.add(label); list.push({ label: label, bossName: bossName }); }
    });
    try {
        if (list.length) await db.ref('boss_variants/' + t.bossId).set(list);
        else await db.ref('boss_variants/' + t.bossId).remove();
        closeModal();
        loadVariants(t.bossId);
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
async function resetVariants() {
    const t = dropTarget();
    if (!t.bossId) return;
    if (!(await requireManage())) return;
    if (!confirm('등록한 보스 이름을 지우고, 일정 이름("/" 기준)대로 되돌릴까요?')) return;
    try {
        await db.ref('boss_variants/' + t.bossId).remove();
        closeModal();
        loadVariants(t.bossId);
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

// ============================================================
// 📦 관리 탭 > 보스 아이템 설정 — 보스별 아이템 이름 관리 (출석 탭 [드랍 기록]의 아이템 선택과 같은 데이터)
//   boss_items/@{보스이름}/items   보스별 공통 목록 (같은 보스는 요일·시간대와 상관없이 하나)
//   예전에 일정별/층별로 쌓인 목록은 읽어서 합쳐 보여주고, 편집하면 위 공통 목록으로 정리됨
// ============================================================
const numCmp = (a, b) => String(a).localeCompare(String(b), 'ko', { numeric: true });
const DOW_KO = ['일', '월', '화', '수', '목', '금', '토'];

function slotVariantList(sch) {
    const stored = state.admVariants[sch.id];
    const list = stored ? Object.values(stored).filter(v => v && String(v.label || '').trim()).map(v => ({ label: String(v.label).trim(), bossName: String(v.bossName || '').trim() })) : [];
    if (list.length) return list;
    return deriveVariants(sch.name).map(l => ({ label: l, bossName: '' }));
}

// 일정 전체에서 "보스" 목록을 뽑음 (같은 보스가 요일마다 나와도 하나로 합침)
function adminBossEntries() {
    const map = new Map();
    getSchedules().forEach(sch => {
        if (!sch || !sch.name) return;
        const vars = slotVariantList(sch);
        const multi = vars.length >= 2;
        (multi ? vars : [{ label: sch.name, bossName: '' }]).forEach(v => {
            const key = normName(v.label);
            const e = map.get(key) || { key: key, name: v.label, bossName: '', sched: [] };
            if (v.bossName && !e.bossName) e.bossName = v.bossName;
            e.sched.push({ s: sch, multi: multi, label: v.label });
            map.set(key, e);
        });
    });
    return Array.from(map.values()).sort((a, b) => numCmp(a.name, b.name));
}

function initAdminItems() {
    const card = $('acc-items');
    if (!card || card.dataset.built) return;
    const body = card.querySelector('.accordion-body');
    if (!body) return;
    card.dataset.built = '1';
    body.innerHTML = `
        <p style="color:#7f8c8d; margin:15px 0 12px; font-size:0.88rem; line-height:1.5;">보스별로 드랍되는 아이템 이름을 관리합니다. 같은 보스는 요일·시간대와 상관없이 하나의 목록을 쓰고, 출석 탭의 <b>[드랍 기록]</b>에서 그대로 선택할 수 있습니다.</p>
        <div style="margin-bottom:12px;">
            <label style="color:#2c3e50; font-weight:bold; margin-bottom:6px; display:block;">보스 선택:</label>
            <select id="settle-adm-boss" onchange="Settle.adminOnBossChange()" style="width:100%; padding:10px; font-size:1rem; border:2px solid #5D6D7E; border-radius:6px; margin:0;"><option value="">보스를 선택하세요</option></select>
        </div>
        <div id="settle-adm-body"></div>`;
    const tab = $('tab-users');
    if (tab) {                                             // 관리 탭이 열릴 때마다 보스 목록을 새로 읽음 (app.js 수정 없이 감지)
        let was = tab.classList.contains('active');
        new MutationObserver(() => {
            const now = tab.classList.contains('active');
            if (now && !was) adminOpen();
            was = now;
        }).observe(tab, { attributes: true, attributeFilter: ['class'] });
        if (was) afterAuth(adminOpen);
    }
}
function afterAuth(fn) {
    if (typeof authReadyPromise !== 'undefined' && authReadyPromise && typeof authReadyPromise.then === 'function') authReadyPromise.then(fn);
    else fn();
}

// ============================================================
// 📊 내 출석 (출석 탭 맨 위) — 통계 탭과 같은 calculateStats() 로 계산한 이번 주(수~화) 내 출석
//   boss_attendance 중 이번 주 날짜 범위(키 "날짜_보스ID")만 실시간으로 받음 (전체 출석 기록을 읽지 않음)
// ============================================================
const myAtt = { q: null, cb: null, week: '', data: null, sig: '' };

function myAttDetach() {
    if (myAtt.q) { try { myAtt.q.off('value', myAtt.cb); } catch (e) { /* 이미 해제됨 */ } }
    myAtt.q = null; myAtt.cb = null; myAtt.week = ''; myAtt.data = null;
}
function myAttAttach(startKey, endKey) {
    myAttDetach();
    const q = db.ref('boss_attendance').orderByKey().startAt(startKey).endAt(endKey + '\uf8ff');
    const cb = (snap) => { if (myAtt.q !== q) return; myAtt.data = snap.val() || {}; renderMyAtt(); };
    myAtt.q = q; myAtt.cb = cb; myAtt.week = startKey;
    q.on('value', cb);
}
function myAttUsers() {                                  // 내 이름(최대 5개) 중 명단에 있는 사람
    const seen = new Set(), out = [];
    myNameList().forEach(n => { const u = getUsers().find(x => x.name === n); if (u && !seen.has(u.id)) { seen.add(u.id); out.push(u); } });
    return out;
}

function renderMyAtt() {
    const box = $('my-attendance-box');
    if (!box) return;
    const mine = myAttUsers();
    if (!mine.length || typeof getWeekStart !== 'function' || typeof calculateStats !== 'function') { box.style.display = 'none'; box.innerHTML = ''; return; }
    const ws = getWeekStart(), we = new Date(ws);
    we.setDate(ws.getDate() + 6);
    const head = `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px;">
            <span style="font-size:0.85rem; font-weight:bold; color:#2c3e50;">📊 내 출석 <span style="font-weight:normal; color:#95a5a6; font-size:0.76rem;">이번 주 (수 ${md(ws)} ~ 화 ${md(we)})</span></span>
            <button onclick="switchTab('stats')" style="padding:2px 8px; border:1px solid #d0d7de; border-radius:6px; background:white; color:#5D6D7E; font-size:0.72rem; cursor:pointer; white-space:nowrap; flex:none;">통계 ›</button>
        </div>`;
    box.style.display = 'block';
    let stats = null;
    if (myAtt.data && typeof calculateStats === 'function') {
        const log = console.log; console.log = function () {};                // calculateStats 의 디버그 로그가 콘솔을 채우지 않게
        try { stats = calcCurrentStats(myAtt.data).userStats; } catch (e) { stats = null; } finally { console.log = log; }
    }
    const rows = mine.map(u => {
        const st = stats ? stats[String(u.id)] : null;
        const nm = `<b style="color:#2c3e50;">${esc(u.name)}</b>${serverBadge(u.server)}`;
        if (!myAtt.data) return `<div style="padding:6px 0; font-size:0.82rem; color:#95a5a6;">${nm} 불러오는 중...</div>`;
        if (!st || !st.serverTotal) return `<div style="padding:6px 0; font-size:0.82rem; color:#7f8c8d;">${nm} 이번 주 출석 기록이 아직 없습니다.</div>`;
        const pct = Math.max(0, Math.min(100, Number(st.rate) || 0));
        return `<div style="padding:6px 0;">
            <div style="display:flex; justify-content:space-between; align-items:baseline; gap:8px; font-size:0.85rem;">
                <span>${nm}</span>
                <span><b style="font-size:1.1rem; color:#2980b9;">${esc(st.rate)}%</b> <span style="color:#7f8c8d; font-size:0.78rem;">${st.present}/${st.serverTotal}회 출석</span></span>
            </div>
            <div style="height:6px; background:#ecf0f1; border-radius:3px; margin-top:4px; overflow:hidden;"><div style="width:${pct}%; height:100%; background:#3498db;"></div></div>
        </div>`;
    }).join('');
    box.innerHTML = `<div style="background:white; border:1px solid #e0e0e0; border-radius:10px; padding:10px 12px;">${head}${rows}</div>`;
}

// 1초마다: 이름/명단/주가 바뀌었는지 확인 (이름이 없으면 구독하지 않음)
function myAttTick() {
    navFit();
    ensureAssignDocs();
    ensureServerChanges();
    if (state.assignVer !== state.assignVerSeen) { state.assignVerSeen = state.assignVer; afterAssignChange(); }          // 서버 배정이 바뀌면 출석률을 쓰는 화면을 바로 다시 계산
    if (state.nameChanges.length) migrateMyNames();                                   // 길드원 명단을 나중에 받는 경우에도 옛 이름을 새 이름으로 옮김
    if ($('rbu-window')) { const wk = String(rbOpenWeek()); if (wk !== rb.windowSig) { rb.windowSig = wk; rbPopulateUserWeeks(); rbRenderUser(); } }          // 신청 기간이 열리고 닫히는 순간 화면을 바로 바꿈
    if ($('settle-mypay') && myUsers().map(u => u.id).join(',') !== state.mypay.sig) renderMyPay();        // 내 이름을 새로 등록·해제하면 분배금 칸도 바로 갱신
    const box = $('my-attendance-box');
    if (!box || !depsOk()) return;
    if (!myAttUsers().length) {
        if (myAtt.q) myAttDetach();
        if (box.style.display !== 'none') renderMyAtt();
        return;
    }
    if (typeof getWeekStart !== 'function' || typeof formatLocalDate !== 'function' || typeof calculateStats !== 'function') {
        if (box.style.display !== 'none') renderMyAtt();                           // 통계 함수를 쓸 수 없으면 칸을 숨김
        return;
    }
    const ws = getWeekStart(), we = new Date(ws);
    we.setDate(ws.getDate() + 6);
    const key = formatLocalDate(ws);
    if (myAtt.week !== key) myAttAttach(key, formatLocalDate(we));              // 최초 / 새 주(수요일)가 시작되면 다시 구독
    const assignN = (typeof weekAssignCache !== 'undefined' && weekAssignCache) ? Object.keys(weekAssignCache).length : 0;
    const sig = myAttUsers().map(u => u.id + ':' + u.server).join(',') + '|' + getUsers().length + '|' + assignN;
    if (sig !== myAtt.sig) { myAtt.sig = sig; renderMyAtt(); }                // 서버 배정/명단이 늦게 도착해도 다시 계산
}
function initMyAtt() { afterAuth(() => { myAttTick(); setInterval(myAttTick, 1000); }); }


async function adminOpen() {
    if (!depsOk() || state.admLoading) return;
    state.admLoading = true;
    ensureCatRules(); ensureItemTags(); ensureItemPrices();                      // 아이템별 분류 선택칸에 쓸 분류 목록과 지정 내용
    renderPartCard(true);
    renderDistCard(true);
    ensureBackupStatus(); renderBackupCard();                // 아이템/정산 구글 백업 카드의 상태
    try { state.admVariants = (await db.ref('boss_variants').once('value')).val() || {}; }
    catch (e) { state.admVariants = {}; }
    state.admLoading = false;
    state.admEntries = adminBossEntries();
    const sel = $('settle-adm-boss');
    if (sel) {
        const prev = state.admBoss;
        sel.innerHTML = '<option value="">보스를 선택하세요</option>' + state.admEntries.map(e => `<option value="${esc(e.key)}">${esc(e.name)}${e.bossName ? ' · ' + esc(e.bossName) : ''}</option>`).join('');
        sel.value = state.admEntries.some(e => e.key === prev) ? prev : '';
        state.admBoss = sel.value;
    }
    await adminLoadBoss();
}
function adminOnBossChange() {
    const sel = $('settle-adm-boss');
    state.admBoss = sel ? sel.value : '';
    adminLoadBoss();
}

let admReq = 0;
async function adminLoadBoss() {
    const e = state.admEntries.find(x => x.key === state.admBoss);
    if (!e) { state.adm = null; adminRender(); return; }
    const gKey = bossListKey(e.name);
    const uKeys = [], aKeys = [];                          // uKeys: 이 보스 것이 확실한 예전 목록 / aKeys: 시간대 공통(어느 층 것인지 알 수 없음)
    e.sched.forEach(x => {
        const k = x.multi ? x.s.id + '~' + variantKey(x.label) : x.s.id;
        if (!uKeys.includes(k)) uKeys.push(k);
        if (x.multi && !aKeys.includes(x.s.id)) aKeys.push(x.s.id);
    });
    const keys = [gKey].concat(uKeys, aKeys);
    const req = ++admReq;
    let snaps;
    try { snaps = await Promise.all(keys.map(k => db.ref('boss_items/' + k + '/items').once('value'))); }
    catch (err) { alert('❌ 아이템 목록을 불러오지 못했습니다: ' + err.message); return; }
    if (req !== admReq) return;
    const rd = (sn) => Object.values(sn.val() || {}).filter(v => typeof v === 'string' && v.trim());
    const items = [];
    const add = (n) => { if (!items.includes(n)) items.push(n); };
    rd(snaps[0]).forEach(add);
    uKeys.forEach(k => rd(snaps[keys.indexOf(k)]).forEach(add));
    const slotLists = {}, slot = new Map();
    aKeys.forEach(k => {
        const list = rd(snaps[keys.indexOf(k)]);
        slotLists[k] = list;
        list.forEach(n => { const ks = slot.get(n) || []; ks.push(k); slot.set(n, ks); });
    });
    state.adm = { e: e, gKey: gKey, uKeys: uKeys, items: items, slotLists: slotLists, slot: Array.from(slot.entries()).map(([name, ks]) => ({ name: name, keys: ks })) };
    adminRender();
}

function adminRender() {
    const box = $('settle-adm-body');
    if (!box) return;
    const a = state.adm;
    if (!a) { box.innerHTML = '<p style="color:#95a5a6; font-size:0.88rem; margin:6px 0;">위에서 보스를 선택하면 그 보스의 아이템 목록을 관리할 수 있습니다.</p>'; return; }
    const days = a.e.sched.map(x => DOW_KO[x.s.dayOfWeek] + ' ' + x.s.time).filter((v, i, arr) => arr.indexOf(v) === i).join(', ');
    const row = (n, btns, stack) => `<div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:6px 8px; padding:7px 10px; border-bottom:1px solid #f3f3f3;"><span style="color:#2c3e50; word-break:break-all; ${stack ? 'flex:1 1 100%;' : 'flex:1 1 0; min-width:0;'}">${esc(n)}</span><span style="display:flex; gap:6px; flex:none;">${btns}</span></div>`;
    const tagSel = (g, label, n, i) => {
        const ex = explicitTag(n, g), auto = autoCatsOf(n)[g];
        return `<label style="display:flex; align-items:center; gap:4px; font-size:0.74rem; color:#7f8c8d;">${label}
            <select onchange="Settle.adminSetTag(${i}, '${g}', this.value)" style="width:auto; max-width:132px; margin:0; padding:3px 4px; border:1.5px solid ${ex ? '#8e44ad' : '#ddd'}; border-radius:6px; font-size:0.78rem;">
                <option value=""${!ex ? ' selected' : ''}>${esc('자동 (' + (auto.length ? auto.join('·') : '없음') + ')')}</option>
                ${catRules()[g].map(c => `<option value="${esc(c.name)}"${ex === c.name ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}
                <option value="${NONE_CAT}"${ex === NONE_CAT ? ' selected' : ''}>없음(기타)</option>
                <option value="__new">➕ 새 분류 만들기…</option>
            </select></label>`;
    };
    const priceInp = (n, i) => `<label style="display:flex; align-items:center; gap:4px; font-size:0.74rem; color:#7f8c8d;">💎 기준가 <input type="number" min="1" max="${BID_MAX}" step="1" value="${priceOf(n) || ''}" placeholder="미정" onchange="Settle.adminSetPrice(${i}, this.value)" style="width:92px; margin:0; padding:3px 6px; border:1.5px solid ${priceOf(n) ? '#e67e22' : '#ddd'}; border-radius:6px; font-size:0.8rem; text-align:right;"> ${UNIT}</label>`;
    const itemRow = (n, i) => `<div style="padding:7px 10px; border-bottom:1px solid #f3f3f3;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;"><span style="color:#2c3e50; word-break:break-all; flex:1; min-width:0;">${esc(n)}</span>${actBtn('✕', `Settle.adminDeleteItem(${i})`, '#e74c3c')}</div>
        <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:4px;">${tagSel('type', '종류', n, i)}${tagSel('job', '직업', n, i)}${priceInp(n, i)}</div>
    </div>`;
    const newSel = (g, label) => `<label style="display:flex; align-items:center; gap:4px; font-size:0.76rem; color:#7f8c8d;">${label}
        <select id="settle-adm-new-${g}" style="width:auto; max-width:132px; margin:0; padding:3px 4px; border:1.5px solid #ddd; border-radius:6px; font-size:0.78rem;">
            <option value="">자동</option>${catRules()[g].map(c => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('')}<option value="${NONE_CAT}">없음(기타)</option></select></label>`;
    box.innerHTML = `
        <div style="background:#f8f9fa; border-radius:8px; padding:9px 12px; margin-bottom:10px; font-size:0.85rem;">
            <b style="color:#2c3e50;">${esc(a.e.name)}</b>${a.e.bossName ? ' · ' + esc(a.e.bossName) : ''}
            <div style="font-size:0.75rem; color:#95a5a6; margin-top:2px;">나오는 시간: ${esc(days)}</div>
        </div>
        <div style="font-size:0.85rem; font-weight:bold; color:#555; margin-bottom:2px;">아이템 ${a.items.length}개</div>
        <div style="font-size:0.74rem; color:#95a5a6; margin-bottom:4px; line-height:1.5;">🏷️ 아이템마다 종류·직업을 정하면 보관함에서 그 분류로 걸러 볼 수 있습니다. 정하지 않으면 이름의 키워드로 자동 분류합니다.<br>💎 <b>기준가</b>는 입찰할 때 참고로 보여주는 금액입니다. 입찰은 각자 금액을 적어 신청하고, 낙찰가는 낙찰된 사람이 적은 금액이 됩니다. 비워 두면 표시하지 않습니다. (같은 이름의 아이템은 어느 보스에서든 같은 기준가)</div>
        <div style="border:1px solid #eee; border-radius:8px; margin-bottom:10px; max-height:260px; overflow-y:auto;">
            ${a.items.length ? a.items.map((n, i) => itemRow(n, i)).join('') : '<div style="padding:12px; color:#95a5a6; font-size:0.85rem; text-align:center;">등록된 아이템이 없습니다.</div>'}
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-bottom:6px;"><span style="font-size:0.76rem; color:#7f8c8d; font-weight:bold;">추가할 아이템의 분류</span>${newSel('type', '종류')}${newSel('job', '직업')}<label style="display:flex; align-items:center; gap:4px; font-size:0.76rem; color:#7f8c8d;">💎 기준가 <input type="number" id="settle-adm-new-price" min="1" max="${BID_MAX}" step="1" placeholder="미정" style="width:92px; margin:0; padding:3px 6px; border:1.5px solid #ddd; border-radius:6px; font-size:0.8rem; text-align:right;"> ${UNIT}</label></div>
        <textarea id="settle-adm-input" rows="3" placeholder="추가할 아이템 이름 (여러 개는 줄바꿈으로 구분)" style="width:100%; margin:0 0 8px; padding:9px; border:2px solid #ddd; border-radius:7px; font-size:0.92rem; box-sizing:border-box;"></textarea>
        <button class="btn btn-primary" onclick="Settle.adminAddItems()" style="width:100%;">➕ 아이템 추가</button>
        ${a.slot.length ? `
        <div style="margin-top:14px; border:1px dashed #e67e22; border-radius:8px; padding:9px 11px; background:#fffaf2;">
            <div style="font-size:0.82rem; font-weight:bold; color:#d35400;">예전에 "시간대 공통"으로 저장된 아이템 ${a.slot.length}개</div>
            <div style="font-size:0.74rem; color:#7f8c8d; margin:2px 0 6px;">어느 층 보스 것인지 알 수 없어 따로 표시합니다. 이 보스 것이면 [옮기기], 아니면 삭제하세요. (삭제하면 같은 시간대의 다른 층에서도 사라집니다)</div>
            ${a.slot.map((it, i) => row(it.name, actBtn('이 보스로 옮기기', `Settle.adminMoveSlot(${i})`, '#16a085') + actBtn('✕', `Settle.adminDeleteSlot(${i})`, '#e74c3c'), true)).join('')}
        </div>` : ''}`;
}

// 저장: 보스별 공통 목록에 쓰고, 이 보스 것이 확실한 예전 목록은 비워서 한 곳으로 정리
async function adminSave(list, extra) {
    const a = state.adm;
    if (!a) return;
    const updates = {};
    updates['boss_items/' + a.gKey + '/items'] = list.length ? list : null;
    a.uKeys.forEach(k => { updates['boss_items/' + k + '/items'] = null; });
    Object.keys(extra || {}).forEach(k => { updates['boss_items/' + k + '/items'] = extra[k]; });
    try {
        await db.ref().update(updates);
        await adminLoadBoss();
        loadBossItems();                                    // 출석 탭 드랍 칸의 아이템 선택 목록도 바로 갱신
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

async function adminAddItems() {
    const a = state.adm;
    if (!a) { alert('보스를 먼저 선택하세요.'); return; }
    const raw = ($('settle-adm-input').value || '').split('\n').map(x => x.trim().slice(0, 60)).filter(Boolean);
    if (!raw.length) { alert('추가할 아이템 이름을 입력하세요.'); return; }
    const pr = ($('settle-adm-new-price') || {}).value;
    const newPrice = (pr === undefined || String(pr).trim() === '') ? 0 : Number(pr);
    if (newPrice && (!Number.isInteger(newPrice) || newPrice < 1 || newPrice > BID_MAX)) { alert('기준가는 1 이상의 정수(' + UNIT + ')로 입력하세요. 비우면 "미정"입니다.'); return; }
    if (!(await requireAdmin())) return;
    const list = a.items.slice(), newNames = [];
    raw.forEach(n => { if (!list.includes(n)) { list.push(n); newNames.push(n); } });
    if (!newNames.length) { alert('이미 모두 등록된 아이템입니다.'); return; }
    const pickType = ($('settle-adm-new-type') || {}).value || '', pickJob = ($('settle-adm-new-job') || {}).value || '';
    await adminSave(list);
    if (pickType || pickJob) await tagSet(newNames, { type: pickType || undefined, job: pickJob || undefined });      // 함께 고른 분류를 새 아이템에 지정
    if (newPrice > 0) await priceSet(newNames, newPrice);                                                           // 함께 적은 입찰가도 지정
    const inp = $('settle-adm-input');
    if (inp) inp.value = '';
}

async function adminDeleteItem(i) {
    const a = state.adm;
    const name = a ? a.items[i] : null;
    if (!name) return;
    if (!(await requireAdmin())) return;
    if (!confirm(`"${name}" 을(를) ${a.e.name} 아이템 목록에서 삭제할까요?\n(이미 기록된 드랍 내역은 그대로 남습니다)`)) return;
    await adminSave(a.items.filter(x => x !== name));
}

// ── 아이템별 분류 직접 지정 (관리자) ──
// patch: { type?: 이름 | NONE_CAT | '' (지정 해제), job?: 같음 }. undefined 는 그대로 둠
async function tagSet(names, patch) {
    const updates = {};
    names.forEach(n => {
        const key = tagKey(n), cur = state.itemTags[key] || {};
        const next = { type: cur.type || '', job: cur.job || '' };
        CAT_SETS.forEach(([g]) => { if (patch[g] !== undefined) next[g] = patch[g] || ''; });
        const entry = {};
        if (next.type) entry.type = next.type;
        if (next.job) entry.job = next.job;
        updates['hunter_config/itemTags/' + key] = (entry.type || entry.job) ? Object.assign({ name: n }, entry) : null;
    });
    try { await db.ref().update(updates); } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
// ── 아이템별 입찰가 지정 (관리자) — price 0 이면 지정 해제(미정) ──
async function priceSet(names, price) {
    const updates = {};
    names.forEach(n => { updates['hunter_config/itemPrices/' + tagKey(n)] = price > 0 ? { name: n, price: price } : null; });
    try { await db.ref().update(updates); } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
async function adminSetPrice(i, v) {
    const a = state.adm, name = a ? a.items[i] : null;
    if (!name) return;
    if (!(await requireAdmin())) { adminRender(); return; }
    const raw = String(v == null ? '' : v).trim();
    let price = 0;
    if (raw !== '') {
        price = Number(raw);
        if (!Number.isInteger(price) || price < 1 || price > BID_MAX) { alert('기준가는 1 이상의 정수(' + UNIT + ')로 입력하세요. 비우면 "미정"이 됩니다.'); adminRender(); return; }
    }
    await priceSet([name], price);
}
// 분류가 없으면 만들고, 이미 같은 이름이 있으면 그것을 씀. 반환: 사용할 분류 이름 (실패 시 '')
async function catEnsure(g, name) {
    const rules = catRules();
    const same = rules[g].find(c => c.name.toLowerCase() === name.toLowerCase());
    if (same) return same.name;
    if (rules[g].length >= 40) { alert('분류는 묶음마다 최대 40개까지입니다.'); return ''; }
    const next = { type: rules.type.map(c => ({ name: c.name, keywords: c.keywords.slice() })), job: rules.job.map(c => ({ name: c.name, keywords: c.keywords.slice() })) };
    next[g].push({ name: name, keywords: [] });
    try { await db.ref('hunter_config/itemCategories').set(next); return name; }
    catch (e) { alert('❌ 저장 실패: ' + e.message); return ''; }
}
async function adminSetTag(i, g, v) {
    const a = state.adm, name = a ? a.items[i] : null;
    if (!name) return;
    if (!(await requireAdmin())) { adminRender(); return; }
    let val = v;
    if (v === '__new') {
        const nm = String(prompt('새 ' + (g === 'type' ? '종류' : '직업') + ' 분류 이름을 입력하세요 (10자 이내)') || '').trim();
        if (!nm) { adminRender(); return; }
        if (nm.length > 10) { alert('분류 이름은 10자 이내로 입력하세요.'); adminRender(); return; }
        val = await catEnsure(g, nm);
        if (!val) { adminRender(); return; }
    }
    await tagSet([name], { [g]: val });
}


async function adminMoveSlot(i) {
    const a = state.adm;
    const it = a ? a.slot[i] : null;
    if (!it) return;
    if (!(await requireAdmin())) return;
    const list = a.items.slice();
    if (!list.includes(it.name)) list.push(it.name);
    const extra = {};
    it.keys.forEach(k => { const rest = (a.slotLists[k] || []).filter(x => x !== it.name); extra[k] = rest.length ? rest : null; });
    await adminSave(list, extra);
}

async function adminDeleteSlot(i) {
    const a = state.adm;
    const it = a ? a.slot[i] : null;
    if (!it) return;
    if (!(await requireAdmin())) return;
    if (!confirm(`"${it.name}" 을(를) 시간대 공통 목록에서 삭제할까요?\n(같은 시간대의 다른 층에서도 사라집니다)`)) return;
    const extra = {};
    it.keys.forEach(k => { const rest = (a.slotLists[k] || []).filter(x => x !== it.name); extra[k] = rest.length ? rest : null; });
    await adminSave(a.items.slice(), extra);
}


// ── 아이템 목록: 보스(층)별 + 예전에 쌓인 시간대 공통 목록을 합쳐서 보여줌 ──
const normName = (n) => String(n || '').replace(/\s+/g, '');                 // "오만 1층" 과 "오만1층" 을 같은 보스로 취급
const bossListKey = (name) => '@' + variantKey(normName(name));              // boss_items/@보스이름/items (요일·시간대와 무관한 보스별 공통 목록)
function currentBossName() {
    const t = dropTarget();
    if (!t.boss) return '';
    if (state.variantSel) return state.variantSel;
    return state.variants.length >= 2 ? '' : t.boss.name;
}
function itemKeys() {
    const t = dropTarget();
    if (!t.bossId) return [];
    const name = currentBossName();
    const keys = [];
    if (name) keys.push(bossListKey(name));                                   // 1순위: 보스별 공통 목록 (관리 탭에서 설정, 새 아이템도 여기에 저장)
    if (state.variantSel) keys.push(t.bossId + '~' + variantKey(state.variantSel));   // 예전: 일정+층별 목록
    keys.push(t.bossId);                                                      // 예전: 일정별 목록
    return keys;
}
function loadBossItems() {
    state.bossItems = [];
    renderItemSelect();
    const keys = itemKeys();
    if (!keys.length) return;
    const req = ++itemsReq;
    Promise.all(keys.map(k => db.ref('boss_items/' + k + '/items').once('value'))).then(snaps => {
        if (req !== itemsReq) return;
        const seen = new Set(), list = [];
        snaps.forEach(sn => Object.values(sn.val() || {}).forEach(v => {
            if (typeof v === 'string' && v.trim() && !seen.has(v)) { seen.add(v); list.push(v); }
        }));
        state.bossItems = list;
        renderItemSelect();
    }).catch(e => console.warn('아이템 목록 로드 실패:', e));
}
function renderItemSelect() {
    const sel = $('settle-drop-item');
    if (!sel) return;
    const needVar = state.variants.length >= 2 && !state.variantSel;
    sel.disabled = needVar;
    if (needVar) { sel.innerHTML = '<option value="">먼저 위에서 어떤 보스인지 선택하세요</option>'; return; }
    const prev = sel.value;
    sel.innerHTML = '<option value="">아이템 선택 (이 보스 목록)</option>'
        + state.bossItems.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('')
        + '<option value="__direct__">✏️ 직접 입력...</option>';
    if (prev && state.bossItems.includes(prev)) sel.value = prev;
}
function onItemSelect() {
    const sel = $('settle-drop-item'), direct = $('settle-drop-item-direct');
    if (sel.value === '__direct__') { sel.value = ''; direct.style.display = 'block'; direct.focus(); }
    else if (sel.value) { direct.style.display = 'none'; direct.value = ''; }
}
function getItemName() {
    const direct = $('settle-drop-item-direct'), sel = $('settle-drop-item');
    if (direct && direct.style.display !== 'none' && direct.value.trim()) return direct.value.trim();
    return (sel && sel.value && sel.value !== '__direct__') ? sel.value : '';
}
function learnItem(name) {
    const keys = itemKeys();
    if (!keys.length || state.bossItems.includes(name)) return Promise.resolve();
    return db.ref('boss_items/' + keys[0] + '/items').transaction(cur => {      // 새 아이템은 그 보스의 공통 목록에 저장 (다른 요일에도 그대로 선택 가능)
        const arr = Array.isArray(cur) ? cur.slice() : Object.values(cur || {});
        if (!arr.includes(name)) arr.push(name);
        return arr;
    }).then(() => {
        if (!state.bossItems.includes(name)) state.bossItems.push(name);
        renderItemSelect();
    }).catch(e => console.warn('아이템 목록 저장 실패:', e));
}

function storageFromDrop(d) {
    return {
        id: String(d.id), itemName: d.itemName,
        bossId: d.bossId, bossName: d.bossName, bossServer: d.bossServer || '',
        bossVariant: d.bossVariant || '', bossVariantName: d.bossVariantName || '',
        date: d.date, winner: d.winner, winnerId: d.winnerId, winnerServer: d.winnerServer || '',
        dropPath: 'boss_drops/' + d.date + '_' + d.bossId + '/items/' + (d._k != null ? d._k : d.id),
        addedAt: nowIso(), sold: false, bidPrice: 0, buyer: ''
    };
}

async function addDrop() {
    if (state.dropBusy) return;                                // 저장하는 동안(응답이 느릴 때) 한 번 더 눌러도 같은 드랍을 또 기록하지 않음
    const t = dropTarget();
    const itemName = getItemName();
    const winner = userById(parseInt($('settle-drop-winner').value));
    if (!t.boss)   { alert('기록할 보스가 없습니다.\n위의 "보스 선택"에서 보스를 고르거나, "기록할 보스"를 직접 선택하세요.'); return; }
    if (!itemName) { alert('아이템을 선택하거나 직접 입력하세요.'); return; }
    if (!winner)   { alert('획득자를 선택하세요.'); return; }
    if (state.variants.length >= 2 && !state.variantSel) { alert('어떤 보스를 잡았는지(예: 1층 / 6층) 먼저 선택하세요.'); return; }
    const vObj = state.variants.find(v => v.label === state.variantSel) || null;
    const date = t.date, bossId = t.bossId, boss = t.boss, vLabel = vObj ? vObj.label : '';
    state.dropBusy = true;
    const btn = document.querySelector('button[onclick="Settle.addDrop()"]'), btnLabel = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '기록 중…'; }
    try {
        // 같은 보스에 같은 사람이 같은 아이템을 이미 기록했는지 확인 (방금 다른 기기에서 기록한 것까지 새로 읽어서 봄)
        let same = [];
        try {
            const cur = (await db.ref('boss_drops/' + date + '_' + bossId + '/items').once('value')).val() || {};
            same = Object.keys(cur).map(k => cur[k]).filter(d => d && d.itemName === itemName && Number(d.winnerId) === Number(winner.id) && (d.bossVariant || '') === vLabel);
        } catch (e) { same = []; }
        if (same.length) {
            const latest = same.map(d => Date.parse(d.timestamp) || 0).sort((a, b) => b - a)[0], mins = latest ? Math.max(0, Math.round((Date.now() - latest) / 60000)) : null;
            if (!confirm('"' + itemName + '" · ' + winner.name + ' 님의 드랍이 같은 보스(' + boss.time + ' ' + boss.name + (vLabel ? ' · ' + vLabel : '') + ')에 이미 기록되어 있어요 (' + same.length + '건' + (mins !== null ? ', 가장 최근 ' + (mins < 1 ? '방금' : mins + '분 전') : '') + ').\n\n같은 아이템이 정말 한 번 더 나왔다면 [확인], 중복이면 [취소]를 눌러 주세요.')) return;
        }
        const id = Date.now() + '_' + Number(winner.id);
        const isMgr = state.managers.includes(Number(winner.id));      // 담당자가 먹었으면 전달·보관함 자동 처리
        const drop = {
            id: id, itemName: itemName, winner: winner.name, winnerId: Number(winner.id), winnerServer: winner.server || '',
            bossId: bossId, bossName: boss.name, bossServer: winner.server || '', date: date,
            bossVariant: vLabel, bossVariantName: vObj ? vObj.bossName : '',
            delivered: isMgr, inStorage: isMgr, timestamp: nowIso()
        };
        const updates = {};
        updates['boss_drops/' + date + '_' + bossId + '/items/' + id] = drop;
        if (isMgr) updates['boss_storage/' + id] = storageFromDrop(Object.assign({ _k: id }, drop));   // 보관함에도 실제로 등록
        try {
            await db.ref().update(updates);
            state.undelivStale = true;
            await learnItem(itemName);
            $('settle-drop-item').value = '';
            $('settle-drop-item-direct').value = '';
            $('settle-drop-item-direct').style.display = 'none';
            $('settle-drop-winner').value = '';
            showDropMsg('✅ ' + itemName + ' → ' + boss.time + ' ' + boss.name + (vObj ? ' · ' + vObj.label : '') + (date !== ymdOf(nowD()) ? ' (' + date.slice(5) + ')' : '') + ' 기록 완료');
        } catch (e) {
            alert('❌ 드랍 기록 실패: ' + e.message);
        }
    } finally {
        state.dropBusy = false;
        if (btn) { btn.disabled = false; btn.textContent = btnLabel; }
    }
}

const stById = (id) => state.storage.find(s => sid(s.id) === sid(id));
const findDrop = (k) => state.drops.find(d => sid(d.id) === k);

function renderDrops() {
    const box = $('settle-drops-list');
    if (!box) return;
    const cnt = $('settle-drop-count');
    if (cnt) cnt.textContent = state.dropKey ? state.drops.length + '개' : '';
    const msg = (t) => `<p style="color:#95a5a6; text-align:center; padding:12px; font-size:0.88rem; margin:0;">${t}</p>`;
    if (!state.dropKey) { box.innerHTML = msg('지금 기록할 보스가 없습니다.<br>위 "보스 선택"에서 보스를 고르거나, 위의 "기록할 보스"에서 선택하세요.'); return; }
    if (!state.drops.length) { box.innerHTML = msg('이 보스의 드랍 기록이 없습니다.'); return; }
    const t = dropTarget();
    const mg = canManage();
    const hint = mg ? '' : '<div style="font-size:0.76rem; color:#7f8c8d; margin-top:4px; line-height:1.5;">ℹ️ ✅ 전달완료 체크는 <b>관리자·담당자</b>만 보입니다. 담당자라면 <b>[내 이름 설정]</b>에 담당자로 지정된 본인 이름이 등록되어 있어야 합니다.</div>';
    box.innerHTML = `<div style="font-size:0.82rem; font-weight:bold; color:#555; margin-bottom:6px;">${esc(t.date.slice(5))} ${t.boss ? esc(t.boss.time + ' ' + t.boss.name) : ''} · 드랍 ${state.drops.length}개</div>` + state.drops.map(d => {
        const k = sid(d.id);
        const st = state.storageLoaded ? stById(d.id) : (state.dropStorage[k] || null);
        const mgrWinner = state.managers.includes(Number(d.winnerId));
        let status;
        if (st && st.sold) status = badge(st.settledId ? '정산 완료' : '낙찰 완료', '#27ae60');
        else if (st || d.inStorage) status = badge('보관중', '#e67e22');
        else if (d.delivered) status = badge('전달완료', '#16a085');
        else status = badge('미전달', '#d35400');
        const controls = mg ? `
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:8px;">
                <label style="display:flex; align-items:center; gap:4px; padding:5px 9px; background:${d.delivered ? '#d5f4e6' : '#fef9e7'}; border-radius:6px; cursor:pointer; font-size:0.82rem; font-weight:bold; white-space:nowrap;">
                    <input type="checkbox" style="${cbStyle}" ${d.delivered ? 'checked' : ''} onchange="Settle.toggleDelivered('${k}', this.checked)"> ✅ 전달완료 (보관함 등록)
                </label>
                ${actBtn('🗑️', `Settle.deleteDrop('${k}')`, '#e74c3c')}
            </div>` : '';
        return `
        <div style="border:2px solid ${d.delivered ? '#a9dfbf' : '#f0e6cc'}; border-radius:8px; padding:10px 12px; margin-bottom:8px; background:white;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                <b style="color:#2c3e50;">${esc(d.itemName)}</b>${status}
            </div>
            ${d.bossVariant ? `<div style="font-size:0.8rem; color:#6c3483; margin-top:3px;">🗡️ ${esc(d.bossVariant)}${d.bossVariantName ? ' · ' + esc(d.bossVariantName) : ''}</div>` : ''}
            <div style="font-size:0.82rem; color:#666; margin-top:3px;">
                획득: <b>${esc(d.winner)}</b>${serverBadge(d.winnerServer)}${mgrWinner ? ' ' + badge('담당자', '#8e44ad') : ''}
                ${mgrWinner && d.inStorage ? '<span style="color:#8e44ad; font-size:0.76rem;"> · 자동 보관함 등록</span>' : ''}
            </div>
            <div style="font-size:0.74rem; color:#aaa; margin-top:2px;">${esc(new Date(d.timestamp).toLocaleString('ko-KR'))}</div>
            ${controls}
        </div>`;
    }).join('') + hint;
}

// 전달완료 체크 = 담당자에게 전달되어 보관함에 들어간 것 (체크하면 보관함에 등록, 해제하면 보관함에서 제거)
async function toggleDelivered(k, checked) {
    const d = findDrop(k);
    if (!d) return;
    if (!(await requireManage())) { renderDrops(); return; }
    const st = await stFresh(d.id);
    if (!checked && st && st.sold) { alert('이미 낙찰된 아이템입니다. 정산 탭 보관함에서 낙찰 취소를 먼저 해주세요.'); renderDrops(); return; }
    const base = 'boss_drops/' + state.dropKey + '/items/' + d._k;
    const updates = {};
    updates[base + '/delivered'] = !!checked;
    updates[base + '/inStorage'] = !!checked;
    if (checked) { if (!st) updates['boss_storage/' + d.id] = storageFromDrop(d); }
    else updates['boss_storage/' + d.id] = null;
    try { await db.ref().update(updates); state.undelivStale = true; } catch (e) { alert('❌ 저장 실패: ' + e.message); renderDrops(); }
}
async function deleteDrop(k) {
    const d = findDrop(k);
    if (!d) return;
    if (!(await requireManage())) return;
    const st = await stFresh(d.id);
    if (st && st.sold) { alert('낙찰된 아이템은 삭제할 수 없습니다. 보관함에서 낙찰 취소를 먼저 해주세요.'); return; }
    if (!confirm(`"${d.itemName}" 드랍 기록을 삭제할까요?`)) return;
    const updates = {};
    updates['boss_drops/' + state.dropKey + '/items/' + d._k] = null;
    updates['boss_storage/' + d.id] = null;
    try {
        const bs = await db.ref('boss_bids').once('value');                           // 이 아이템에 걸린 입찰도 함께 삭제 (남겨 두면 주인 없는 입찰이 됨)
        bs.forEach(u => { if (bidNode(u.val())[d.id]) updates['boss_bids/' + u.key + '/' + d.id] = null; });
    } catch (e) { /* 입찰 정리에 실패해도 삭제는 진행 */ }
    try { await db.ref().update(updates); state.undelivStale = true; logAct('del', '드랍 기록 삭제: ' + d.itemName + ' · 획득 ' + d.winner); } catch (e) { alert('❌ 삭제 실패: ' + e.message); }
}

// ============================================================
// 🏪 보관함
// ============================================================
function setStorageFilter(f) {
    if (f === 'undelivered' && !canManage()) f = 'all';                 // 미전달 목록은 관리자·담당자만 (드랍 기록도 읽지 않음)
    state.stFilter = f;
    state.stShow = STORAGE_PAGE;
    if (f === 'undelivered' && (!state.undelivLoaded || state.undelivStale)) loadUndelivered();   // 미전달 목록은 눌렀을 때 읽음
    else renderStorage();
}
function setStorageServer(sv) { state.stServer = sv; state.stShow = STORAGE_PAGE; renderStorage(); }

// ============================================================
// 🔎 보관함 검색 · 분류 — 아이템이 많아져도 찾기 쉽게
//   · 분류는 아이템 이름에 들어 있는 키워드로 자동 판단 (종류: 주문서·반지…, 직업: 법사·기사…). 키워드는 관리자가 고칠 수 있음
//   · 종류 × 직업 은 동시에 고를 수 있고(예: 법사 + 반지), 검색어·상태·서버 필터와도 함께 적용
//   · 한 번에 40개씩만 보여주고 [더 보기]로 늘림
// ============================================================
const STORAGE_PAGE = 40;
const NONE_CAT = '__none';
const CAT_SETS = [['type', '종류'], ['job', '직업']];
const DEFAULT_CATS = {
    type: [
        { name: '주문서', keywords: ['주문서', '스크롤'] },
        { name: '반지', keywords: ['반지'] },
        { name: '목걸이', keywords: ['목걸이'] },
        { name: '귀걸이', keywords: ['귀걸이'] },
        { name: '방어구', keywords: ['투구', '갑옷', '망토', '장갑', '각반', '부츠', '장화', '방패', '티셔츠', '허리띠', '벨트'] },
        { name: '무기', keywords: ['지팡이', '크로우', '석궁', '단검', '키링크', '체인소드', '이도류', '도끼', '양손검', '한손검'] },
        { name: '마법인형', keywords: ['마법인형', '카드'] },
        { name: '비법서', keywords: ['비법서', '제작'] },
        { name: '스킬북', keywords: ['스킬북', '마법서', '기술서'] }
    ],
    job: [
        { name: '군주', keywords: ['군주'] },
        { name: '기사', keywords: ['기사'] },
        { name: '요정', keywords: ['요정'] },
        { name: '법사', keywords: ['법사', '마법사'] },
        { name: '다크엘프', keywords: ['다크엘프', '다엘'] },
        { name: '용기사', keywords: ['용기사'] },
        { name: '환술사', keywords: ['환술사'] },
        { name: '전사', keywords: ['전사'] },
        { name: '검사', keywords: ['검사'] }
    ]
};
const normKey = (t) => String(t || '').replace(/\s+/g, '').toLowerCase();
const qarg = (t) => encodeURIComponent(String(t)).replace(/'/g, '%27');           // onclick="...('값')" 안에 안전하게 넣기 위한 인코딩

function catRules() {
    const v = state.catRules || {};
    return { type: (v.type && v.type.length) ? v.type : DEFAULT_CATS.type, job: (v.job && v.job.length) ? v.job : DEFAULT_CATS.job };
}
function normRules(v) {                                                          // DB 값 → 규칙 (깨진 값은 무시, 없는 묶음은 기본값 사용)
    const out = {};
    CAT_SETS.forEach(([g]) => {
        const arr = Object.values((v && v[g]) || {}).filter(c => c && typeof c === 'object' && String(c.name || '').trim());
        if (arr.length) out[g] = arr.map(c => ({ name: String(c.name).trim(), keywords: Object.values(c.keywords || {}).map(k => String(k).trim()).filter(Boolean) }));
    });
    return out;
}
// 아이템 이름 → { type: [분류이름…], job: [분류이름…] }. 더 긴 키워드 안에 들어 있는 짧은 키워드는 제외 ("용기사" 안의 "기사")
// 키워드로 자동 판단한 분류. 더 긴 키워드 안에 들어 있는 짧은 키워드는 제외 ("용기사" 안의 "기사")
function autoCatsOf(name) {
    const flat = normKey(name), rules = catRules(), out = { type: [], job: [] };
    CAT_SETS.forEach(([g]) => {
        const hits = [];
        rules[g].forEach(c => {
            const kws = (c.keywords || []).map(normKey).filter(k => k && flat.indexOf(k) >= 0).sort((a, b) => b.length - a.length);
            if (kws.length) hits.push({ name: c.name, kw: kws[0] });
        });
        out[g] = hits.filter(h => !hits.some(o => o !== h && o.kw.length > h.kw.length && o.kw.indexOf(h.kw) >= 0)).map(h => h.name);
    });
    return out;
}
// 관리 탭 [보스 아이템 설정]에서 아이템별로 직접 지정한 분류: 분류 이름 / NONE_CAT(없음) / ''(지정 안 함 = 자동)
const tagKey = (name) => normKey(name).replace(/[.$#\[\]\/]/g, '_').slice(0, 120);
function explicitTag(name, g) {
    const t = state.itemTags[tagKey(name)];
    const v = t ? t[g] : '';
    if (v === NONE_CAT) return NONE_CAT;
    return v && catRules()[g].some(c => c.name === v) ? v : '';
}
// 최종 분류 = 직접 지정한 것이 있으면 그것, 없으면 키워드 자동 판단
function itemCats(name) {
    const key = String(name || '');
    if (state.catCache[key]) return state.catCache[key];
    const out = autoCatsOf(key);
    CAT_SETS.forEach(([g]) => { const ex = explicitTag(key, g); if (ex === NONE_CAT) out[g] = []; else if (ex) out[g] = [ex]; });
    state.catCache[key] = out;
    return out;
}
function catTagLine(name, extra) {                                                      // 보관함 카드에 붙이는 작은 분류 표시
    const c = itemCats(name), parts = c.type.concat(c.job);
    return parts.length || extra ? `<div style="font-size:0.74rem; color:#8e44ad; margin-top:1px;">${parts.length ? '🏷️ ' + parts.map(esc).join(' · ') : ''}${extra || ''}</div>` : '';
}
// 검색어(띄어쓰기로 여러 단어, 모두 포함) + 종류/직업 선택에 맞는지. skip: 칩 개수를 셀 때 그 묶음의 선택은 빼고 계산
function stPass(o, skip) {
    if (state.stQuery) {
        const hay = normKey((canManage() ? [o.itemName, o.bossName, o.bossVariant, o.bossVariantName, o.winner, o.buyer] : [o.itemName]).filter(Boolean).join(' '));
        if (!state.stQuery.split(/\s+/).map(normKey).filter(Boolean).every(t => hay.indexOf(t) >= 0)) return false;
    }
    const c = itemCats(o.itemName);
    for (const [g] of CAT_SETS) {
        if (g === skip) continue;
        const sel = state.stCat[g];
        if (!sel) continue;
        if (sel === NONE_CAT ? c[g].length > 0 : c[g].indexOf(sel) < 0) return false;
    }
    return true;
}
const stActiveCount = () => (state.stCat.type ? 1 : 0) + (state.stCat.job ? 1 : 0);
function stValidateSel() {                                                       // 분류 규칙이 바뀌어 없어진 분류를 선택 중이면 해제
    const rules = catRules();
    CAT_SETS.forEach(([g]) => { const sel = state.stCat[g]; if (sel && sel !== NONE_CAT && !rules[g].some(c => c.name === sel)) state.stCat[g] = ''; });
}

function ensureCatBar() {
    const bar = $('settle-storage-cats');
    if (!bar || $('settle-st-q')) return;
    bar.innerHTML = `
        <div style="display:flex; gap:6px; margin-bottom:6px;">
            <input type="search" id="settle-st-q" value="${esc(state.stQuery)}" placeholder="${canManage() ? '🔎 아이템·보스·획득자 검색 (띄어쓰기로 여러 단어)' : '🔎 아이템 이름 검색 (띄어쓰기로 여러 단어)'}" oninput="Settle.setStQuery(this.value)" style="flex:1; min-width:0; margin:0; padding:9px 10px; border:2px solid #ddd; border-radius:8px; font-size:0.9rem; box-sizing:border-box;">
            <button id="settle-st-toggle" onclick="Settle.toggleCatPanel()" style="flex:none; padding:0 12px; border-radius:8px; font-weight:bold; font-size:0.85rem; cursor:pointer; white-space:nowrap;"></button>
        </div>
        <div id="settle-st-panel" style="display:none; background:#f8f9fa; border-radius:8px; padding:8px 10px; margin-bottom:6px;"></div>
        <div id="settle-st-summary" style="font-size:0.78rem; color:#7f8c8d; margin-bottom:8px; line-height:1.5;"></div>`;
}
// base: 상태/서버 필터까지만 적용한 목록 (칩의 개수 계산용), shown: 조건에 맞는 개수
function renderCatBar(base, shown) {
    ensureCatBar();
    const qbox = $('settle-st-q');
    if (qbox) qbox.placeholder = canManage() ? '🔎 아이템·보스·획득자 검색 (띄어쓰기로 여러 단어)' : '🔎 아이템 이름 검색 (띄어쓰기로 여러 단어)';      // 권한이 바뀌어도 안내 문구가 맞게 (검색칸은 다시 그리지 않으므로 여기서 갱신)
    const panel = $('settle-st-panel'), sum = $('settle-st-summary'), tog = $('settle-st-toggle');
    if (!panel || !sum || !tog) return;
    stValidateSel();
    const rules = catRules();
    let html = '';
    CAT_SETS.forEach(([g, label]) => {
        const cnt = {}; let none = 0;
        base.filter(o => stPass(o, g)).forEach(o => {
            const cs = itemCats(o.itemName)[g];
            if (!cs.length) none++; else cs.forEach(n => { cnt[n] = (cnt[n] || 0) + 1; });
        });
        const sel = state.stCat[g];
        const chips = rules[g].filter(c => cnt[c.name] || sel === c.name)
            .map(c => chip(esc(c.name) + ' ' + (cnt[c.name] || 0), sel === c.name, '#34495e', `Settle.setStCat('${g}', '${qarg(c.name)}')`));
        if (none || sel === NONE_CAT) chips.push(chip('기타 ' + none, sel === NONE_CAT, '#95a5a6', `Settle.setStCat('${g}', '${NONE_CAT}')`));
        html += `<div style="margin-bottom:8px;"><div style="font-size:0.76rem; font-weight:bold; color:#555; margin-bottom:4px;">${label}</div>
            <div style="display:flex; gap:5px; flex-wrap:wrap;">${chip('전체', !sel, '#5D6D7E', `Settle.setStCat('${g}', '')`)}${chips.join('')}</div></div>`;
    });
    const so = (v, t) => `<option value="${v}"${state.stSort === v ? ' selected' : ''}>${t}</option>`;
    html += `<div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
        <span style="font-size:0.78rem; color:#555; font-weight:bold;">정렬</span>
        <select id="settle-st-sort" onchange="Settle.setStSort(this.value)" style="width:auto; margin:0; padding:5px 8px; border:2px solid #ddd; border-radius:6px; font-size:0.82rem;">${so('recent', '최신순')}${so('old', '오래된순')}${so('name', '이름순')}${canManage() ? so('price', '낙찰가 높은순') : ''}</select>
        ${actBtn('필터 초기화', 'Settle.clearStFilters()', '#95a5a6')}
    </div>`;
    panel.innerHTML = html;
    panel.style.display = state.stPanel ? 'block' : 'none';
    const n = stActiveCount();
    tog.textContent = '분류 ' + (state.stPanel ? '▴' : '▾') + (n ? ' ' + n : '');
    tog.style.cssText = 'flex:none; padding:0 12px; border-radius:8px; font-weight:bold; font-size:0.85rem; cursor:pointer; white-space:nowrap; ' + (n ? 'background:#34495e; color:white; border:2px solid #34495e;' : 'background:white; color:#34495e; border:2px solid #d5d8dc;');
    const act = [];
    CAT_SETS.forEach(([g, label]) => { const sel = state.stCat[g]; if (sel) act.push(label + ': <b>' + (sel === NONE_CAT ? '기타' : esc(sel)) + '</b>'); });
    sum.innerHTML = `조건에 맞는 아이템 <b>${shown}</b>개${shown !== base.length ? ' / 전체 ' + base.length + '개' : ''}${act.length ? ' · ' + act.join(' · ') : ''}${state.stQuery ? ' · 검색 "<b>' + esc(state.stQuery) + '</b>"' : ''}`;
}
const stMoreBtn = (total, shown) => total > shown ? `<div style="text-align:center; margin:8px 0 2px;">${actBtn('⬇️ 더 보기 (남은 ' + (total - shown) + '개)', 'Settle.moreStorage()', '#5D6D7E')}</div>` : '';

function setStQuery(v) { state.stQuery = String(v || '').trim(); state.stShow = STORAGE_PAGE; renderStorage(); }
function setStCat(g, v) {
    const val = v === '' ? '' : decodeURIComponent(v);
    state.stCat[g] = (val && state.stCat[g] === val) ? '' : val;                 // 이미 선택한 분류를 다시 누르면 해제
    state.stShow = STORAGE_PAGE;
    renderStorage();
}
function setStSort(v) { state.stSort = v; state.stShow = STORAGE_PAGE; renderStorage(); }
function toggleCatPanel() { state.stPanel = !state.stPanel; renderStorage(); }
function moreStorage() { state.stShow += STORAGE_PAGE; renderStorage(); }
function clearStFilters() {
    state.stQuery = ''; state.stCat = { type: '', job: '' }; state.stSort = 'recent'; state.stShow = STORAGE_PAGE;
    const q = $('settle-st-q'); if (q) q.value = '';
    renderStorage();
}

let tagsOn = false;
function ensureItemTags() {
    if (tagsOn || !depsOk()) return;
    tagsOn = true;
    db.ref('hunter_config/itemTags').on('value', snap => {
        const v = snap.val() || {};
        state.itemTags = {};
        Object.keys(v).forEach(k => { const t = v[k]; if (t && typeof t === 'object') state.itemTags[k] = { name: String(t.name || ''), type: t.type || '', job: t.job || '' }; });
        state.catCache = {}; stValidateSel(); renderStorage();
        if (state.adm) adminRender();                                              // 관리 탭 편집기의 선택칸도 최신 상태로
    });
}
let pricesOn = false;
function ensureItemPrices() {                                                          // 관리자가 아이템별로 정해 둔 입찰가: hunter_config/itemPrices/{이름키} = { name, price }
    if (pricesOn || !depsOk()) return;
    pricesOn = true;
    db.ref('hunter_config/itemPrices').on('value', snap => {
        const v = snap.val() || {};
        state.itemPrices = {};
        Object.keys(v).forEach(k => { const t = v[k], p = Math.floor(Number(t && t.price)); if (t && typeof t === 'object' && p > 0) state.itemPrices[k] = { name: String(t.name || ''), price: p }; });
        renderStorage(); renderBidAdmin();
        if (state.adm) adminRender();
    });
}
// 같은 이름의 아이템이 가장 최근에 팔린 금액 → { price, at } (없으면 null). 낙찰자는 알려주지 않음
function recentSales(name, n) {                                                       // 최근에 팔린 순서로 n건
    const k = tagKey(name);
    return state.storage.filter(i => i.sold && Number(i.bidPrice) > 0 && tagKey(i.itemName) === k)
        .sort((a, b) => String(soldDay(b)).localeCompare(String(soldDay(a))) || String(b.soldAt || '').localeCompare(String(a.soldAt || '')))
        .slice(0, n).map(i => ({ price: Number(i.bidPrice), at: soldDay(i) }));
}
function lastSaleOf(name) { return recentSales(name, 1)[0] || null; }
const lastSaleHtml = (name) => { const l = lastSaleOf(name); return l ? `📌 지난 판매 금액 <b>${fmt(l.price)} ${UNIT}</b> <span style="font-weight:normal; color:#95a5a6;">(${dayLab(l.at)})</span>` : ''; };
const priceOf = (name) => { const t = state.itemPrices[tagKey(name)]; return t ? t.price : 0; };
let catRulesOn = false;
function ensureCatRules() {
    if (catRulesOn || !depsOk()) return;
    catRulesOn = true;
    db.ref('hunter_config/itemCategories').on('value', snap => { state.catRules = normRules(snap.val()); state.catCache = {}; stValidateSel(); renderStorage(); if (state.adm) adminRender(); });
}

// ── 분류 설정 (관리자 전용) ──
const catCountFor = (keywords) => {
    const ks = (keywords || []).map(normKey).filter(Boolean);
    if (!ks.length) return 0;
    return state.storage.filter(i => { const f = normKey(i.itemName); return ks.some(k => f.indexOf(k) >= 0); }).length;
};
function catUnclassified(g) {                                                    // 저장된 규칙으로 분류되지 않는 아이템 이름 (규칙을 보완할 때 참고)
    const seen = new Set(), names = [];
    state.storage.forEach(i => { const n = i.itemName; if (n && !seen.has(n)) { seen.add(n); if (!itemCats(n)[g].length) names.push(n); } });
    return names;
}
async function openCatSettings() {
    if (!(await requireAdmin())) return;
    ensureListeners();
    try { await Promise.all([db.ref('hunter_config/itemCategories').once('value'), db.ref('boss_storage').limitToLast(1).once('value')]); } catch (e) { alert('❌ 지금 분류 설정을 불러오지 못했습니다: ' + e.message); return; }      // 저장된 규칙을 받은 뒤에 열기 (관리 탭에서 바로 열어도 기본값으로 덮어쓰지 않게)
    state.catDraft = JSON.parse(JSON.stringify(catRules()));
    CAT_SETS.forEach(([g]) => state.catDraft[g].forEach(c => { c.orig = c.name; }));          // 이름을 바꾸는지 알아보기 위해 원래 이름을 기억
    renderCatEditor();
}
function catDraftSync() {                                                        // 입력칸에 적은 내용을 임시 편집본에 반영
    if (!state.catDraft) return;
    CAT_SETS.forEach(([g]) => {
        const rows = Array.from(document.querySelectorAll('#settle-cat-editor .cat-row[data-set="' + g + '"]'));
        if (!rows.length) return;
        state.catDraft[g] = rows.map(r => ({ name: r.querySelector('.cat-name').value.trim(), keywords: r.querySelector('.cat-kw').value.split(/[,\n]/).map(k => k.trim()).filter(Boolean), orig: r.dataset.orig || '' }));
    });
}
function renderCatEditor() {
    const d = state.catDraft;
    if (!d) return;
    const row = (g, c, i) => `<div class="cat-row" data-set="${g}" data-orig="${esc(c.orig || '')}" style="display:flex; gap:6px; align-items:center; margin-bottom:6px;">
        <input class="cat-name" value="${esc(c.name)}" maxlength="10" placeholder="이름" oninput="Settle.catRowCount(this)" style="width:78px; flex:none; margin:0; padding:7px 8px; border:2px solid #ddd; border-radius:6px; font-size:0.85rem; box-sizing:border-box;">
        <input class="cat-kw" value="${esc((c.keywords || []).join(', '))}" placeholder="키워드 (쉼표로 구분)" oninput="Settle.catRowCount(this)" style="flex:1; min-width:0; margin:0; padding:7px 8px; border:2px solid #ddd; border-radius:6px; font-size:0.85rem; box-sizing:border-box;">
        <span class="cat-cnt" style="font-size:0.72rem; color:#7f8c8d; width:34px; text-align:right; flex:none;">${catCountFor(c.keywords)}개</span>
        <button onclick="Settle.catDelRow('${g}', ${i})" style="width:26px; height:26px; border-radius:50%; border:none; background:#e74c3c; color:white; cursor:pointer; font-size:12px; flex:none;">✕</button></div>`;
    const sec = ([g, label]) => {
        const un = catUnclassified(g);
        return `<div style="margin-bottom:14px;">
            <div style="font-size:0.9rem; font-weight:bold; color:#2c3e50; margin-bottom:4px;">${label} 분류</div>
            ${d[g].map((c, i) => row(g, c, i)).join('')}
            <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">${actBtn('➕ 분류 추가', `Settle.catAddRow('${g}')`, '#5D6D7E')}
                <span style="font-size:0.74rem; color:#95a5a6;">아이템 이름에 키워드가 들어 있으면 그 분류로 묶입니다.</span></div>
            ${un.length ? `<div style="font-size:0.74rem; color:#d35400; margin-top:4px; line-height:1.5;">분류 안 된 아이템 ${un.length}종: ${un.slice(0, 8).map(esc).join(', ')}${un.length > 8 ? ' 외 ' + (un.length - 8) + '종' : ''}</div>` : ''}
        </div>`;
    };
    showModal(`
        <h3 style="margin:0 0 4px; color:#2c3e50;">🏷️ 아이템 분류 설정</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0 0 10px; line-height:1.5;">보관함에서 아이템을 분류별로 걸러 볼 수 있게 이름과 키워드를 정합니다. 오른쪽 숫자는 지금 보관함에서 그 키워드에 해당하는 아이템 수입니다. (관리자만 변경)</p>
        <div id="settle-cat-editor" style="max-height:52vh; overflow-y:auto; padding-right:2px;">${CAT_SETS.map(sec).join('')}</div>
        <div style="display:flex; gap:8px; margin-top:12px;">
            ${actBtn('저장', 'Settle.saveCatSettings()', '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('기본값으로', 'Settle.resetCatSettings()', '#7f8c8d').replace('padding:6px 11px', 'padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'padding:11px')}
        </div>`);
}
function catRowCount(el) {
    const r = el.closest('.cat-row');
    if (!r) return;
    const kws = r.querySelector('.cat-kw').value.split(/[,\n]/).map(k => k.trim()).filter(Boolean);
    r.querySelector('.cat-cnt').textContent = catCountFor(kws) + '개';
}
function catAddRow(g) { catDraftSync(); if (state.catDraft) { state.catDraft[g].push({ name: '', keywords: [] }); renderCatEditor(); } }
function catDelRow(g, i) { catDraftSync(); if (state.catDraft) { state.catDraft[g].splice(i, 1); renderCatEditor(); } }
async function saveCatSettings() {
    catDraftSync();
    const d = state.catDraft;
    if (!d) return;
    const out = {};
    for (const [g, label] of CAT_SETS) {
        const list = d[g] || [];
        if (!list.length) { alert(label + ' 분류가 비어 있습니다. 최소 1개는 있어야 합니다. (쓰지 않으려면 키워드를 비워 두세요)'); return; }
        if (list.length > 40) { alert(label + ' 분류는 최대 40개까지입니다.'); return; }
        const seen = new Set();
        for (const c of list) {
            if (!c.name) { alert(label + ' 분류의 이름을 입력하세요.'); return; }
            const key = c.name.toLowerCase();
            if (seen.has(key)) { alert(label + ' 분류 이름이 겹칩니다: ' + c.name); return; }
            seen.add(key);
            if (c.keywords.some(k => k.length > 20)) { alert('키워드는 20자 이내로 입력하세요. (' + c.name + ')'); return; }
        }
        out[g] = list.map(c => ({ name: c.name, keywords: c.keywords }));
    }
    // 이름만 바꾼 분류는 "이름 변경"으로 보고, 그 분류로 직접 지정한 아이템도 함께 옮김. 삭제된 분류는 영향을 안내
    const renames = [], removed = [], oldRules = catRules();
    CAT_SETS.forEach(([g]) => {
        const newNames = out[g].map(c => c.name);
        d[g].forEach(c => { if (c.orig && c.orig !== c.name && !newNames.includes(c.orig)) renames.push({ g: g, from: c.orig, to: c.name }); });
        oldRules[g].forEach(c => { if (!newNames.includes(c.name) && !renames.some(r => r.g === g && r.from === c.name)) removed.push({ g: g, name: c.name }); });
    });
    const carried = (g, nm) => Object.keys(state.itemTags).filter(k => state.itemTags[k][g] === nm);
    let msg = '';
    renames.forEach(r => { const n = carried(r.g, r.from).length; if (n) msg += `\n· 이름 변경 "${r.from}" → "${r.to}": 직접 지정한 아이템 ${n}개도 함께 바뀝니다.`; });
    removed.forEach(r => { const n = carried(r.g, r.name).length; if (n) msg += `\n· "${r.name}" 삭제: 직접 지정한 아이템 ${n}개는 자동 분류(키워드)로 돌아갑니다.`; });
    if (msg && !confirm('분류를 바꾸면 아이템 분류에 영향이 있습니다.' + msg + '\n\n계속할까요?')) return;
    if (!(await requireAdmin())) return;                                         // 저장 시점에도 관리자 확인
    try {
        const updates = { 'hunter_config/itemCategories': JSON.stringify(out) === JSON.stringify(DEFAULT_CATS) ? null : out };
        renames.forEach(r => carried(r.g, r.from).forEach(k => { updates['hunter_config/itemTags/' + k + '/' + r.g] = r.to; }));
        await db.ref().update(updates);
        state.catDraft = null;
        closeModal();
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
async function resetCatSettings() {
    if (!confirm('분류를 기본값으로 되돌릴까요?\n(직접 추가·수정한 분류와 키워드가 모두 사라집니다)')) return;
    if (!(await requireAdmin())) return;
    try { await db.ref('hunter_config/itemCategories').remove(); state.catDraft = null; closeModal(); } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}


function renderStorage() {
    const acts = $('settle-storage-actions'), fil = $('settle-storage-filters'), box = $('settle-storage-list');
    if (!box) return;
    const mg = canManage();
    stValidateSel();                                                                   // 분류 규칙이 바뀌어 사라진 분류를 선택 중이면, 목록을 계산하기 전에 먼저 해제
    viewerSync();
    renderBidBar(); renderBidAdmin();
    acts.innerHTML = (mg ? actBtn('🏆 낙찰', 'Settle.openAuction()', '#e67e22') : '')
                   + (isAdmin ? actBtn('🙋 입찰 신청' + (pendingBids().length ? ' (' + pendingBids().length + ')' : ''), 'Settle.bidAdminToggle()', '#e67e22') : '');
    fil.innerHTML =
        '<div class="st-fil"><span class="lb">상태</span>' + chip('전체', state.stFilter === 'all', '#5D6D7E', "Settle.setStorageFilter('all')")
        + chip('보관중', state.stFilter === 'pending', '#e67e22', "Settle.setStorageFilter('pending')")
        + chip('낙찰 완료 (정산 대기)', state.stFilter === 'sold', '#27ae60', "Settle.setStorageFilter('sold')")
        + chip('정산 완료 아이템', state.stFilter === 'settled', '#16a085', "Settle.setStorageFilter('settled')")
        + (mg ? chip('미전달' + (state.undelivLoaded ? ' ' + notInStorage().length : ''), state.stFilter === 'undelivered', '#d35400', "Settle.setStorageFilter('undelivered')") : '')
        + '</div><div class="st-fil"><span class="lb">서버</span>'
        + chip('전서버', !state.stServer, '#95a5a6', "Settle.setStorageServer('')")
        + Object.keys(SERVERS).map(k => chip(SERVERS[k].name, state.stServer === k, SERVERS[k].color, `Settle.setStorageServer('${k}')`)).join('') + '</div>';

    if (state.stFilter === 'undelivered') { renderUndelivered(box); return; }

    const base = state.storage.filter(i => {
        if (state.stFilter === 'pending' && i.sold) return false;
        if (state.stFilter === 'sold' && (!i.sold || i.settledId)) return false;
        if (state.stFilter === 'settled' && !(i.sold && i.settledId)) return false;
        if (state.stServer && i.bossServer !== state.stServer) return false;
        return true;
    });
    const byRecent = (a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || ''));
    const sorter = state.stSort === 'old' ? (a, b) => -byRecent(a, b)
        : state.stSort === 'name' ? (a, b) => koCmp(a.itemName, b.itemName) || byRecent(a, b)
        : state.stSort === 'price' ? (a, b) => (Number(b.bidPrice) || 0) - (Number(a.bidPrice) || 0) || byRecent(a, b)
        : byRecent;
    const list = base.filter(i => stPass(i)).sort(sorter);
    renderCatBar(base, list.length);

    const pendingN = state.storage.filter(i => !i.sold).length;
    const waiting = unsettledItems().reduce((t, i) => t + (Number(i.bidPrice) || 0), 0);
    const tile = (label, val, bg, color, sub) => `<div style="flex:1; background:${bg}; border-radius:8px; padding:8px; text-align:center;"><div style="font-size:0.74rem; color:#7f8c8d;">${label}</div><div style="font-size:1.05rem; font-weight:bold; color:${color};">${val}</div>${sub ? `<div style="font-size:0.7rem; color:#7f8c8d; margin-top:2px;">${sub}</div>` : ''}</div>`;
    const waitN = state.storage.filter(i => i.sold && !i.settledId).length;
    const head = mg                                                                    // 쌓인 금액은 바로 위 [📊 정산] 카드에 한 번만
        ? `<div style="display:flex; gap:8px; margin-bottom:10px;">${tile('보관중', pendingN + '개', '#e8f4fd', '#2980b9')}${tile('낙찰 완료 (정산 대기)', waitN + '개', '#eafaf1', '#1e8449')}</div>`
        : `<div style="display:flex; gap:8px; margin-bottom:8px;">${tile('보관중', pendingN + '개', '#e8f4fd', '#2980b9')}${tile('낙찰 완료 (정산 대기)', waitN + '개', '#eef2f3', '#7f8c8d')}</div>`
          + `<div id="settle-waiting-tile" style="display:flex; gap:8px; margin-bottom:10px;">${tile('💰 지금 쌓인 금액', fmt(waiting) + ' ' + UNIT, '#fff4e5', '#e67e22', waiting ? '낙찰됐고 아직 정산하지 않은 금액' : '정산할 금액이 없습니다')}</div>` + accumListHtml(unsettledItems());      // 일반 사용자에겐 낙찰자·낙찰가 대신 "정산해야 할 총액"만

    const bidHint = (state.stFilter !== 'sold' && state.stFilter !== 'settled' && state.storage.some(i => !i.sold)) ? '<div style="font-size:0.78rem; color:#7f8c8d; background:#fffaf0; border:1px dashed #f5cba7; border-radius:8px; padding:7px 10px; margin-bottom:10px; line-height:1.5;">💡 입찰하려는 <b>아이템을 누르면 선택</b>돼요. 다 고른 뒤 아래에 뜨는 <b>[🙋 입찰 신청]</b>을 누르세요. 한 개만, 또는 여러 개를 한꺼번에 신청할 수 있어요. <b>누구나</b> 원하는 금액을 적어 입찰할 수 있고, 낙찰은 관리자가 확정합니다.</div>' : '';

    if (!list.length) { box.innerHTML = head + bidHint + '<p style="color:#95a5a6; text-align:center; padding:14px; margin:0; font-size:0.88rem;">조건에 맞는 아이템이 없습니다.</p>'; return; }
    const dupKey = (x) => [String(x.itemName || '').replace(/\s+/g, ''), String(x.winnerId !== undefined && x.winnerId !== null ? x.winnerId : x.winner), x.date, x.bossName, x.bossVariant || ''].join('|');
    const dupMap = {};
    if (mg) state.storage.forEach(x => { const dk = dupKey(x); dupMap[dk] = (dupMap[dk] || 0) + 1; });          // 같은 날 같은 보스에서 같은 사람이 먹은 같은 아이템이 여러 건이면 표시
    const card = (it) => {
        const k = sid(it.id);
        const sold = !!it.sold;
        const btns = [];
        if (isAdmin && !sold && bidsOfItem(it.id).length) btns.push(actBtn('🙋 입찰 ' + bidsOfItem(it.id).length + '건', `Settle.openBidAdmin('${k}')`, '#d35400'));
        if (mg && !sold) btns.push(actBtn('🏆 낙찰', `Settle.openAuction('${k}')`, '#e67e22'));
        if (mg && !sold) btns.push(actBtn('🗑️', `Settle.deleteStorage('${k}')`, '#e74c3c'));
        if (mg && sold && !it.settledId) btns.push(actBtn('↩️ 낙찰 취소', `Settle.unsell('${k}')`, '#7f8c8d'));
        return `
        <div data-st-card="${esc(k)}"${sold ? '' : ` class="bid-card${state.bidSel.has(k) ? ' bid-on' : ''}" onclick="Settle.bidCardTap(event, '${k}')"`} style="border:2px solid ${sold ? '#a9dfbf' : '#e0e0e0'}; border-radius:8px; padding:10px 12px; margin-bottom:8px; background:${sold ? '#f0fff4' : 'white'};">
            <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                <div style="flex:1; min-width:150px;">
                    <div style="font-weight:bold; color:#2c3e50;">${sold ? '' : bidCheckbox(k)}${esc(it.itemName)} ${sold ? badge(it.settledId ? '정산 완료' : '낙찰 완료', it.settledId ? '#16a085' : '#27ae60') : (mg ? '' : badge('보관중', '#2980b9'))}</div>
                    ${catTagLine(it.itemName, !mg && it.bossServer ? serverBadge(it.bossServer) : '')}
                    ${mg ? `<div style="font-size:0.8rem; color:#666;">📅 ${esc(it.date)} ⚔️ ${esc(it.bossName)}${it.bossVariant ? ` <span style="display:inline-block; padding:1px 6px; border-radius:4px; background:#f4ecf7; color:#6c3483; font-size:0.72rem; font-weight:bold;">${esc(it.bossVariant)}${it.bossVariantName ? ' · ' + esc(it.bossVariantName) : ''}</span>` : ''}${serverBadge(it.bossServer)}</div>` : ''}
                    ${mg ? `<div style="font-size:0.8rem; color:#666;">획득: <b>${esc(it.winner)}</b>${sold && mg ? ` → 낙찰: <b>${esc(it.buyer)}</b> <span style="color:#2980b9; font-weight:bold;">${fmt(it.bidPrice)} ${UNIT}</span>` : ''}</div>` : ''}
                    ${sold && (it.settledId || (mg && it.soldAt)) ? `<div style="font-size:0.78rem; color:#7f8c8d;">${mg && it.soldAt ? '💰 ' + dayLab(it.soldAt) + ' 판매' : ''}${it.settledId ? (mg && it.soldAt ? ' → ' : '') + '<b style="color:#16a085;">📊 ' + dayLab(settledDay(it)) + ' 정산</b>' : ''}</div>` : ''}
                    ${mg && dupMap[dupKey(it)] > 1 ? `<div style="font-size:0.78rem; color:#c0392b; font-weight:bold;">⚠️ 같은 아이템이 ${dupMap[dupKey(it)]}건 기록돼 있어요${sold ? '' : ' — 중복이면 하나를 삭제하세요'}</div>` : ''}
                    ${!sold && lastSaleOf(it.itemName) ? `<div style="font-size:0.8rem; color:#2471a3;">${lastSaleHtml(it.itemName)}</div>` : ''}
                    ${!sold && priceOf(it.itemName) ? `<div style="font-size:0.8rem; color:#e67e22; font-weight:bold;">💎 기준가 ${fmt(priceOf(it.itemName))} ${UNIT}</div>` : ''}
                    ${!sold ? bidHintHtml(it) : ''}
                    ${bidLineHtml(it)}
                </div>
                <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; justify-content:flex-end;">${btns.join('')}</div>
            </div>
        </div>`;
    };
    // 정산이 끝난 아이템은 맨 아래 "정산 완료 아이템" 묶음(정산한 날짜별)으로 따로 모음
    const settled = list.filter(i => i.sold && i.settledId), live = list.filter(i => !(i.sold && i.settledId));
    let html = '';
    if (mg && state.stFilter !== 'settled') {
        const tab = (v, t) => `<button onclick="Settle.setStGroup('${v}')" class="st-tab${stGroup === v ? ' on' : ''}">${t}</button>`;
        html += `<div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin-bottom:10px;"><span style="font-size:0.78rem; font-weight:bold; color:#555;">묶어 보기</span>${tab('', '안 묶음')}${tab('day', '📅 날짜별')}${tab('week', '🗓️ 주차별')}</div>`;
    }
    if (mg && stGroup && state.stFilter !== 'settled') {
        const bySold = state.stFilter === 'sold', dOf = (i) => bySold ? soldDay(i) : (i.date || i.addedAt), word = bySold ? '판매' : '획득';
        const g = groupList(live, i => stGroup === 'week' ? wedOf(dOf(i)) : (dayObj(dOf(i)) ? dayKey(dayObj(dOf(i))) : ''));
        const keys = Object.keys(g).sort(); if (state.stSort !== 'old') keys.reverse();
        html += keys.map((k, n) => {
            const l = g[k], sold = l.filter(i => i.sold), amt = priceSum(sold);
            return stGroupHtml(stGroup + state.stFilter + k, n === 0, `${stGroup === 'week' ? '🗓️ ' + esc(wedLab(k)) : '📅 ' + dayLab(k)} ${word}`, `${l.length}개${!bySold && sold.length ? ' (판매 ' + sold.length + ')' : ''}${amt ? ' · ' + fmt(amt) : ''}`, l, card);
        }).join('');
    } else {
        html += live.slice(0, state.stShow).map(card).join('') + stMoreBtn(live.length, state.stShow);
    }
    if (settled.length) {
        const g = groupList(settled, i => String(i.settledId)), keys = Object.keys(g).sort((a, b) => String(settledDay(g[b][0])).localeCompare(String(settledDay(g[a][0]))));
        const inner = keys.map((k, n) => {
            const r = settlementOf(k), d = dayObj(settledDay(g[k][0]));
            return stGroupHtml('set' + k, n === 0, `📊 ${d ? d.getFullYear() + '. ' : ''}${dayLab(settledDay(g[k][0]))} 정산${r && r.month ? ' <span style="font-weight:normal; color:#e67e22;">' + esc(monthLabel(r.month)) + ' 분배</span>' : ''}`, `${g[k].length}개${mg ? ' · ' + fmt(priceSum(g[k])) : ''}`, g[k], card, mg ? `<div style="text-align:right; margin-bottom:8px;">${actBtn('📋 이 정산의 수령 현황', `Settle.openSettlement('${esc(sid(k))}')`, '#3498db')}</div>` : '');
        }).join('');
        html += state.stFilter === 'settled' ? inner : stGroupHtml('settledAll', false, '✅ 정산 완료 아이템', `${settled.length}개 · 정산 ${keys.length}번`, null, null, inner);
    }
    box.innerHTML = head + bidHint + html;
}
// 지난 정산 목록 (언제 · 무엇을 · 얼마나). 보관함 아이템의 정산 번호로 만들어서 따로 읽지 않음
function settleHistory() {
    const g = groupList(state.storage.filter(i => i.sold && i.settledId), i => String(i.settledId));
    return Object.keys(g).map(k => { const r = settlementOf(k); return { id: k, at: settledDay(g[k][0]), items: g[k], sum: r && Number(r.totalAmount) ? Number(r.totalAmount) : priceSum(g[k]), month: r && r.month ? r.month : '' }; })
        .sort((a, b) => String(b.at).localeCompare(String(a.at)));
}
function soldRange(l) { const a = l.map(soldDay).filter(dayObj).sort(), x = dayLab(a[0]), y = dayLab(a[a.length - 1]); return !a.length || x === y ? x : x + ' ~ ' + y; }
function sinceText(past) {                                            // "지난 정산 이후" — 쌓인 돈이 모두 지난 정산보다 뒤에 팔린 것일 때만 표시
    return past.length && unsettledItems().every(i => String(soldDay(i)) > String(past[0].at)) ? '지난 정산(' + dayLab(past[0].at).replace(/\(.\)$/, '') + ') 이후 ' : '';
}
// 보관함 묶음: 펼친 묶음만 카드를 그림 (아이템이 많아도 가볍게). 펼침 상태는 다시 그려도 유지
let stGroup = ''; try { stGroup = localStorage.getItem('stGroup') || ''; } catch (e) { /* 무시 */ }
if (!['', 'day', 'week'].includes(stGroup)) stGroup = '';
const stGrpOpen = {};
function setStGroup(v) { stGroup = v; try { localStorage.setItem('stGroup', v); } catch (e) { /* 무시 */ } renderStorage(); }
function stGroupToggle(k, on) { stGrpOpen[k] = on; renderStorage(); }
function stGroupHtml(key, def, title, info, list, card, extra) {
    const k = sid(key), on = stGrpOpen[k] === undefined ? def : stGrpOpen[k];
    return `<div class="st-grp${on ? ' on' : ''}"><button type="button" class="st-grp-h" aria-expanded="${on}" onclick="Settle.stGroupToggle('${k}', ${!on})"><span>${on ? '▼' : '▶'} ${title}</span><span class="info">${info}</span></button>${on ? `<div class="st-grp-b">${extra || ''}${list ? list.map(card).join('') : ''}</div>` : ''}</div>`;
}

async function deleteStorage(k) {
    const it = stById(k);
    if (!it) return;
    if (!(await requireManage())) return;
    if (it.sold) { alert('낙찰된 아이템은 삭제할 수 없습니다.'); return; }
    if (!confirm(`"${it.itemName}" 을(를) 보관함에서 삭제할까요?\n(드랍 기록은 "미전달" 상태로 돌아갑니다)`)) return;
    const updates = {};
    updates['boss_storage/' + it.id] = null;
    if (it.dropPath) { updates[it.dropPath + '/inStorage'] = false; updates[it.dropPath + '/delivered'] = false; }
    try {
        const bs = await db.ref('boss_bids').once('value');                           // 이 아이템에 걸린 입찰도 함께 삭제
        bs.forEach(u => { if (bidNode(u.val())[it.id]) updates['boss_bids/' + u.key + '/' + it.id] = null; });
    } catch (e) { /* 입찰 정리에 실패해도 삭제는 진행 */ }
    try { await db.ref().update(updates); state.undelivStale = true; logAct('del', '보관함 아이템 삭제: ' + it.itemName + ' (' + it.date + ' ' + it.bossName + ')'); } catch (e) { alert('❌ 삭제 실패: ' + e.message); }
}

// ============================================================
// 📭 미전달 아이템 — 담당자에게 아직 전달되지 않아 보관함에 없는 드랍
//   boss_drops 의 키가 "날짜_일정ID" 이므로 최근 UNDELIV_DAYS 일만 키 범위로 읽음 (전체를 읽지 않음)
// ============================================================
const UNDELIV_DAYS = 45;

async function loadUndelivered(quiet) {
    if (state.undelivLoading) return;
    state.undelivLoading = true;
    renderStorage();
    const from = ymdOf(new Date(Date.now() - UNDELIV_DAYS * 86400000));
    try {
        const snap = await db.ref('boss_drops').orderByKey().startAt(from).once('value');
        const list = [];
        snap.forEach(ch => {
            const pk = String(ch.key);
            if (pk.slice(0, 10) < from) return;
            const items = (ch.val() || {}).items || {};
            Object.keys(items).forEach(k => {
                const v = items[k];
                if (!v || typeof v !== 'object') return;
                const bossId = v.bossId || pk.slice(11);                      // 예전 기록은 날짜/보스ID 가 키에만 있음
                const sch = getSchedules().find(b => b.id === bossId);
                list.push(Object.assign({}, v, {
                    id: v.id != null ? v.id : k, _k: k, _pk: pk,
                    date: v.date || pk.slice(0, 10), bossId: bossId, bossName: v.bossName || (sch ? sch.name : '')
                }));
            });
        });
        state.undeliv = list;
        state.undelivLoaded = true;
        state.undelivStale = false;
    } catch (e) {
        if (quiet !== true) alert('❌ 미전달 목록을 불러오지 못했습니다: ' + e.message);
    }
    state.undelivLoading = false;
    renderStorage();
}
function reloadUndelivered() { loadUndelivered(); }

// 보관함에 없는 드랍 (= 아직 담당자에게 전달되지 않았거나, 예전 방식으로 전달완료만 체크된 것)
function notInStorage() {
    return state.undeliv.filter(d => !(state.storageLoaded ? !!stById(d.id) : d.delivered === true));
}
function undeliveredList() {
    return notInStorage()
        .filter(d => !state.stServer || (d.bossServer || d.winnerServer) === state.stServer)
        .sort((a, b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));      // 오래 못 전달한 것부터
}

function renderUndelivered(box) {
    if (state.undelivLoading && !state.undelivLoaded) {
        box.innerHTML = '<p style="color:#95a5a6; text-align:center; padding:14px; margin:0; font-size:0.88rem;">미전달 목록을 불러오는 중...</p>';
        return;
    }
    const mg = canManage();
    const allU = undeliveredList();
    const list = allU.filter(d => stPass(d));
    renderCatBar(allU, list.length);
    const today = ymdOf(nowD());
    const ago = (ds) => {
        const n = Math.round((new Date(today + 'T00:00:00') - new Date(ds + 'T00:00:00')) / 86400000);
        return n <= 0 ? '오늘' : n + '일 전';
    };
    const head = `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
        <div style="font-size:0.85rem; font-weight:bold; color:#d35400;">📭 아직 전달되지 않은 아이템 ${list.length}건${list.length !== allU.length ? ' / 전체 ' + allU.length + '건' : ''} <span style="font-weight:normal; color:#95a5a6; font-size:0.76rem;">(최근 ${UNDELIV_DAYS}일)</span></div>
        ${actBtn('🔄 새로고침', 'Settle.reloadUndelivered()', '#5D6D7E')}
    </div>`;
    if (!list.length) { box.innerHTML = head + '<p style="color:#95a5a6; text-align:center; padding:14px; margin:0; font-size:0.88rem;">' + (allU.length ? '조건에 맞는 미전달 아이템이 없습니다.' : '미전달 아이템이 없습니다. 👍') + '</p>'; return; }
    box.innerHTML = head + list.slice(0, state.stShow).map(d => {
        const pk = sid(d._pk), kk = sid(d._k);
        const marked = d.delivered === true;                 // 전달완료로 표시됐지만 보관함에는 없는 경우
        return `
        <div style="border:2px solid ${marked ? '#f5cba7' : '#f0e6cc'}; border-radius:8px; padding:10px 12px; margin-bottom:8px; background:white;">
            <div style="display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                <div style="flex:1; min-width:150px;">
                    <div style="font-weight:bold; color:#2c3e50;">${esc(d.itemName)} ${marked ? badge('보관함 미등록', '#e67e22') : badge('미전달', '#d35400')}</div>
                    ${catTagLine(d.itemName)}
                    <div style="font-size:0.8rem; color:#666;">📅 ${esc(d.date)} (${ago(d.date)}) ⚔️ ${esc(d.bossName)}${d.bossVariant ? ` <span style="display:inline-block; padding:1px 6px; border-radius:4px; background:#f4ecf7; color:#6c3483; font-size:0.72rem; font-weight:bold;">${esc(d.bossVariant)}${d.bossVariantName ? ' · ' + esc(d.bossVariantName) : ''}</span>` : ''}</div>
                    <div style="font-size:0.8rem; color:#666;">획득: <b>${esc(d.winner)}</b>${serverBadge(d.bossServer || d.winnerServer)}</div>
                    ${marked ? '<div style="font-size:0.75rem; color:#e67e22; margin-top:2px;">전달완료로 표시되어 있지만 보관함에는 없습니다.' + (mg ? ' [전달 확인]을 누르면 보관함에 등록됩니다.' : '') + '</div>' : ''}
                </div>
                <div style="display:flex; gap:6px; align-items:center;">${mg ? actBtn('✅ 전달 확인', `Settle.confirmDelivery('${pk}', '${kk}')`, '#16a085') + actBtn('🗑️', `Settle.deleteUndelivered('${pk}', '${kk}')`, '#e74c3c') : ''}</div>
            </div>
        </div>`;
    }).join('') + stMoreBtn(list.length, state.stShow) + (mg ? '' : '<p style="font-size:0.78rem; color:#7f8c8d; margin:6px 0 0;">ℹ️ 전달 확인은 관리자·담당자만 할 수 있습니다.</p>');
}

const findUndeliv = (pk, k) => state.undeliv.find(d => sid(d._pk) === pk && sid(d._k) === k);

// 전달 확인 = 담당자가 받아서 보관함에 등록 (드랍 카드의 ✅ 전달완료 체크와 같은 처리)
async function confirmDelivery(pk, k) {
    const d = findUndeliv(pk, k);
    if (!d) return;
    if (!(await requireManage())) return;
    const st = await stFresh(d.id);
    const base = 'boss_drops/' + d._pk + '/items/' + d._k;
    const updates = {};
    updates[base + '/delivered'] = true;
    updates[base + '/inStorage'] = true;
    if (!st) updates['boss_storage/' + d.id] = storageFromDrop(d);
    try {
        await db.ref().update(updates);
        d.delivered = true; d.inStorage = true;
        renderStorage();
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

async function deleteUndelivered(pk, k) {
    const d = findUndeliv(pk, k);
    if (!d) return;
    if (!(await requireManage())) return;
    const st = await stFresh(d.id);
    if (st && st.sold) { alert('낙찰된 아이템은 삭제할 수 없습니다.'); return; }
    if (!confirm(`"${d.itemName}" 드랍 기록을 삭제할까요?`)) return;
    const updates = {};
    updates['boss_drops/' + d._pk + '/items/' + d._k] = null;
    updates['boss_storage/' + d.id] = null;
    try {
        await db.ref().update(updates);
        logAct('del', '미전달 기록 삭제: ' + d.itemName + ' · 획득 ' + d.winner);
        state.undeliv = state.undeliv.filter(x => x !== d);
        renderStorage();
    } catch (e) { alert('❌ 삭제 실패: ' + e.message); }
}


// ── 낙찰 처리 (관리자·담당자) ─────────────────────────────────────────────
function openAuction(preId) {
    if (!canManage()) return;
    const pending = state.storage.filter(i => !i.sold);
    if (!pending.length) { alert('낙찰 처리할 수 있는 보관 중인 아이템이 없습니다.'); return; }
    const buyers = getUsers().slice().sort((a, b) => koCmp(a.name, b.name));
    const lab = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:10px 0 4px;';
    showModal(`
        <h3 style="margin:0 0 6px; color:#2c3e50;">🏆 낙찰 처리</h3>
        <label style="${lab}">아이템</label>
        <select id="settle-au-item" onchange="Settle.auRef()" style="${inputStyle}">
            ${pending.map(i => `<option value="${esc(sid(i.id))}"${sid(i.id) === sid(preId) ? ' selected' : ''}>${esc(i.itemName)} (${esc(i.date)} ${esc(i.bossName)})</option>`).join('')}
        </select>
        <label style="${lab}">낙찰가 (${UNIT})</label>
        <div id="settle-au-ref"></div>
        <input type="number" id="settle-au-price" min="1" step="1" inputmode="numeric" placeholder="낙찰 금액" oninput="this.dataset.auto=''" style="${inputStyle}">
        <label style="${lab}">낙찰자</label>
        <select id="settle-au-buyer" style="${inputStyle}">
            <option value="">낙찰자 선택</option>
            ${buyers.map(u => `<option value="${Number(u.id)}">${esc(u.name)}</option>`).join('')}
        </select>
        <div style="display:flex; gap:8px; margin-top:16px;">
            ${actBtn('✅ 낙찰 확정', 'Settle.confirmAuction()', '#e67e22').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'flex:1; padding:11px')}
        </div>`);
    auRef();
}
// 고른 아이템의 참고 금액: 같은 이름 아이템의 최근 판매 3건 + 기준가 + (관리자만) 신청 중인 최고 금액
function auRef() {
    const box = $('settle-au-ref'), inp = $('settle-au-price'), sel = $('settle-au-item');
    if (!box || !inp || !sel) return;
    if (inp.dataset.auto) { inp.value = ''; inp.dataset.auto = ''; }                    // 다른 아이템으로 바꾸면, 버튼으로 넣었던 앞 아이템의 금액은 비움 (직접 적은 금액은 그대로)
    const it = stById(sel.value);
    if (!it) { box.innerHTML = ''; return; }
    const past = recentSales(it.itemName, 3), pr = priceOf(it.itemName);
    const top = isAdmin ? Math.max(0, ...bidsOfItem(it.id).map(b => Math.floor(Number(b.amount)) || 0)) : 0;
    const row = (t, v, c) => `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:3px 0; color:${c};"><span>${t}</span><button type="button" class="bid-use" onclick="Settle.auUse(${v})">이 금액 넣기</button></div>`;
    box.innerHTML = `<div style="margin-bottom:7px; padding:7px 10px; border-radius:7px; background:#eef6fc; font-size:0.86rem;">
        ${past.length ? past.map((l, i) => row(`${i ? '그 전 판매' : '📌 지난 판매 금액'} <b>${fmt(l.price)} ${UNIT}</b> <span style="color:#95a5a6;">(${dayLab(l.at)})</span>`, l.price, i ? '#7f8c8d' : '#2471a3')).join('') : '<div style="color:#7f8c8d; padding:3px 0;">📌 지난 판매 기록이 없는 아이템입니다.</div>'}
        ${pr ? row(`💎 기준가 <b>${fmt(pr)} ${UNIT}</b>`, pr, '#d35400') : ''}
        ${top ? row(`🙋 신청 중 최고 금액 <b>${fmt(top)} ${UNIT}</b>`, top, '#c0392b') : ''}
    </div>`;
}
function auUse(v) { const i = $('settle-au-price'); if (i) { i.value = v; i.dataset.auto = '1'; } }

async function confirmAuction() {
    const k = $('settle-au-item').value;
    const price = parseInt($('settle-au-price').value);
    const buyer = userById(parseInt($('settle-au-buyer').value));
    const it = stById(k);
    if (!it)            { alert('아이템을 선택하세요.'); return; }
    if (!(price > 0))   { alert('낙찰가를 입력하세요.'); return; }
    if (!buyer)         { alert('낙찰자를 선택하세요.'); return; }
    if (!(await requireManage())) return;
    if (it.sold)        { alert('이미 낙찰된 아이템입니다.'); return; }
    const last = lastSaleOf(it.itemName);
    if (last && price > last.price * 10 && !confirm(`지난 판매 금액(${fmt(last.price)} ${UNIT})보다 10배 넘게 큽니다.\n입력한 금액: ${fmt(price)} ${UNIT}\n이대로 낙찰할까요?`)) return;      // 0을 더 붙인 실수 방지
    try {
        await db.ref('boss_storage/' + it.id).update({ sold: true, bidPrice: price, buyer: buyer.name, buyerId: Number(buyer.id), soldAt: nowIso() });
        logAct('award', it.itemName + ' → ' + buyer.name + ' ' + fmt(price) + ' ' + UNIT);
        closeModal();
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

async function unsell(k) {
    const it = stById(k);
    if (!it || !it.sold) return;
    if (!(await requireManage())) return;
    if (it.settledId) { alert('이미 정산된 아이템입니다. [지난 정산 내역]에서 정산을 취소한 뒤에 가능합니다.'); return; }
    if (!confirm(`"${it.itemName}" 낙찰을 취소할까요? (낙찰 정보가 지워집니다)`)) return;
    const was = it.buyer + ' ' + fmt(it.bidPrice) + ' ' + UNIT;
    try {
        await db.ref('boss_storage/' + it.id).update({ sold: false, bidPrice: 0, buyer: '', buyerId: null, soldAt: null });
        logAct('undo', '낙찰 취소: ' + it.itemName + ' (' + was + ')');
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

// ── 담당자 설정 ───────────────────────────────────────────
async function openManagers() {
    if (!(await requireAdmin())) return;
    const list = getUsers().slice().sort((a, b) => koCmp(a.name, b.name));
    showModal(`
        <h3 style="margin:0 0 4px; color:#2c3e50;">👤 보관함 담당자 설정</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0 0 10px;">담당자가 아이템을 획득하면 전달완료(보관함 등록)가 자동 처리되고, 담당자는 전달 확인·낙찰·정산을 직접 처리할 수 있습니다.</p>
        <input type="text" id="settle-mgr-search" placeholder="이름 검색" oninput="Settle.filterManagerRows()" style="${inputStyle} margin-bottom:8px;">
        <div id="settle-mgr-list" style="max-height:46vh; overflow-y:auto; border:1px solid #eee; border-radius:8px;">
            ${list.map(u => `<label class="settle-mgr-row" data-name="${esc(u.name)}" style="display:flex; align-items:center; gap:8px; padding:8px 10px; border-bottom:1px solid #f3f3f3; cursor:pointer;">
                <input type="checkbox" style="${cbStyle}" value="${Number(u.id)}" ${state.managers.includes(Number(u.id)) ? 'checked' : ''}> ${esc(u.name)}${serverBadge(u.server)}</label>`).join('')}
        </div>
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('저장', 'Settle.saveManagers()', '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'flex:1; padding:11px')}
        </div>`);
}
function filterManagerRows() {
    const q = ($('settle-mgr-search').value || '').trim();
    document.querySelectorAll('#settle-mgr-list .settle-mgr-row').forEach(r => {
        r.style.display = (!q || (r.dataset.name || '').includes(q)) ? 'flex' : 'none';
    });
}
async function saveManagers() {
    const ids = Array.from(document.querySelectorAll('#settle-mgr-list input[type=checkbox]')).filter(c => c.checked).map(c => Number(c.value));
    try {
        await db.ref('hunter_config/storageManagers').set(ids);
        closeModal();
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

// ── 지원조 설정 (관리자 전용) ───────────────────────────────
// ── 지원조 명단 관리 (관리자 전용) — 관리 탭 > [🤝 지원조 명단 관리] (길드원 명단 관리 바로 아래) ──
function supCardMsg(t) {
    const m = $('sup-msg');
    if (!m) return;
    m.textContent = t;
    clearTimeout(supCardMsg.t);
    supCardMsg.t = setTimeout(() => { const x = $('sup-msg'); if (x) x.textContent = ''; }, 3500);
}
function supCardSig() { return JSON.stringify([state.supportTeam, getUsers().map(u => [u.id, u.name, u.server]).sort((a, b) => Number(a[0]) - Number(b[0]))]); }
function renderSupportCard(force) {
    const acc = $('acc-support'), body = $('sup-body'), badge = $('sup-badge');
    if (!acc || !body) return;
    if (!isAdmin) { acc.style.display = 'none'; if (body.innerHTML) { body.innerHTML = ''; body.dataset.sig = ''; } state.supDirty = false; return; }          // 관리자가 아니면 숨기고 목록도 비움
    acc.style.display = '';
    ensureSupportTeam();
    if (badge) badge.textContent = state.supportTeam.length ? '지원조 ' + state.supportTeam.length + '명' : '지원조 명단 없음';        // 제목 아래 표시는 항상 최신으로
    const sig = supCardSig();
    if (!force && (body.dataset.sig === sig || state.supDirty)) return;                 // 바뀐 게 없거나, 고르는 중이면(저장 전) 목록은 덮어쓰지 않음
    if (force) state.supDirty = false;
    body.dataset.sig = sig;
    const list = getUsers().slice().sort((a, b) => koCmp(a.name, b.name));
    const need = (u) => state.supportTeam.includes(Number(u.id)) || u.server === 'support';      // 지원조였거나 서버가 "지원"인 사람은 빼면 서버를 새로 골라야 함
    if (!list.length) { body.innerHTML = '<div style="padding:14px 0; color:#95a5a6; font-size:0.85rem;">길드원 명단을 불러오는 중…</div>'; return; }
    body.innerHTML = `<div style="margin-top:12px;">
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0 0 6px; line-height:1.55;">체크한 사람이 <b>지원조</b>입니다. 지원조는 <b>서버가 "지원"으로 고정</b>됩니다. 출석은 다른 사람처럼 <b>[출석하기]를 눌러야</b> 합니다.</p>
        <p style="font-size:0.8rem; color:#d35400; margin:0 0 10px; line-height:1.55;">지원조에서 <b>뺀 사람은 진기르 / 판도라 중에서 서버를 선택</b>해야 하고, 출석하기를 눌러야 출석됩니다. 지원조 명단은 관리자만 바꿀 수 있습니다.</p>
        <input type="text" id="settle-sup-search" placeholder="이름 검색" oninput="Settle.filterSupportRows()" style="${inputStyle} margin-bottom:8px;">
        <div style="display:flex; gap:6px; align-items:center; margin-bottom:8px; flex-wrap:wrap; font-size:0.76rem; color:#7f8c8d;">서버를 골라야 하는 사람 모두: ${actBtn('진기르로', "Settle.supBulk('jingir')", '#3498db')}${actBtn('판도라로', "Settle.supBulk('pandora')", '#9b59b6')}</div>
        <div id="settle-sup-list" style="max-height:44vh; overflow-y:auto; border:1px solid #eee; border-radius:8px;">
            ${list.map(u => { const chk = state.supportTeam.includes(Number(u.id)), nd = need(u); return `<div class="settle-sup-row" data-name="${esc(u.name)}" style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:7px 10px; border-bottom:1px solid #f3f3f3;">
                <label style="display:flex; align-items:center; gap:8px; cursor:pointer; flex:1; min-width:0;"><input type="checkbox" style="${cbStyle}" value="${Number(u.id)}" ${chk ? 'checked' : ''} onchange="Settle.supRowChange(${Number(u.id)})"> <span style="min-width:0; word-break:break-all;">${esc(u.name)}${serverBadge(u.server)}</span></label>
                <select class="settle-sup-srv" data-uid="${Number(u.id)}" data-need="${nd ? 1 : 0}" onchange="Settle.supDirty()" style="width:auto; margin:0; padding:4px 6px; border:1.5px solid #e67e22; border-radius:6px; font-size:0.8rem; ${(!chk && nd) ? '' : 'display:none;'}"><option value="">서버 선택</option><option value="jingir">진기르</option><option value="pandora">판도라</option></select>
            </div>`; }).join('')}
        </div>
        <div style="display:flex; gap:8px; margin-top:14px; align-items:center; flex-wrap:wrap;">
            ${actBtn('저장', 'Settle.saveSupportTeam()', '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('되돌리기', 'Settle.supReset()', '#7f8c8d').replace('padding:6px 11px', 'padding:11px')}
        </div>
        <div id="sup-msg" style="margin-top:8px; font-size:0.8rem; color:#27ae60; min-height:1.1em;"></div>
    </div>`;
}
function initSupportAdmin() {                                  // "길드원 명단 관리" 카드 바로 아래에 만듦
    if ($('acc-support')) return;
    const anchor = $('acc-users') || $('acc-items');
    if (!anchor) return;
    const acc = document.createElement('div');
    acc.className = 'accordion-card';
    acc.id = 'acc-support';
    acc.style.display = 'none';
    acc.innerHTML = `
        <div class="accordion-header" onclick="toggleAccordion('acc-support')">
            <h2>🤝 지원조 명단 관리 <span id="sup-badge" style="display:block; font-size:0.76rem; font-weight:normal; color:#8e44ad; margin-top:2px;"></span></h2>
            <span class="accordion-arrow">▼</span>
        </div>
        <div class="accordion-body"><div id="sup-body"></div></div>`;
    anchor.insertAdjacentElement('afterend', acc);
}
function openSupportAdmin() {                                  // 정산 화면의 바로가기 → 관리 탭의 지원조 명단 관리 카드를 펼쳐서 보여 줌
    if (!isAdmin) return;                                                           // 관리자만 (저장할 때도 관리자 확인)
    if (typeof switchTab === 'function') switchTab('users');
    const acc = $('acc-support');
    if (!acc) return;
    acc.classList.add('open');
    renderSupportCard(true);
    if (acc.scrollIntoView) acc.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function supDirty() { state.supDirty = true; }                  // 고르는 중에는 다른 갱신이 덮어쓰지 않음
function supReset() { renderSupportCard(true); supCardMsg('되돌렸습니다.'); }
function supRowChange(uid) {                                   // 지원조에서 체크를 끄면(서버를 새로 골라야 하는 사람만) 서버 선택칸을 보여 줌
    state.supDirty = true;
    const cb = document.querySelector('#settle-sup-list input[type=checkbox][value="' + uid + '"]'), sel = document.querySelector('#settle-sup-list select[data-uid="' + uid + '"]');
    if (!cb || !sel) return;
    sel.style.display = (!cb.checked && sel.dataset.need === '1') ? '' : 'none';
}
function supBulk(srv) {
    state.supDirty = true;
    document.querySelectorAll('#settle-sup-list select.settle-sup-srv').forEach(sel => { if (sel.style.display !== 'none') sel.value = srv; });
}
function filterSupportRows() {
    const q = ($('settle-sup-search') ? $('settle-sup-search').value : '').trim();
    document.querySelectorAll('#settle-sup-list .settle-sup-row').forEach(r => { r.style.display = !q || r.dataset.name.indexOf(q) >= 0 ? 'flex' : 'none'; });
}
async function saveSupportTeam() {
    if (!(await requireAdmin())) return;                       // 저장 시점에도 관리자 확인
    const ids = Array.from(document.querySelectorAll('#settle-sup-list input[type=checkbox]')).filter(c => c.checked).map(c => Number(c.value));
    const idset = new Set(ids), missing = [], updates = {};
    getUsers().forEach(u => {
        const uid = Number(u.id);
        if (idset.has(uid)) { if (u.server !== 'support') { addServerLog(updates, u, 'support'); updates['boss_attendance_users/' + u.id + '/server'] = 'support'; } return; }          // 지원조: 서버는 지원으로 고정
        if (!(state.supportTeam.includes(uid) || u.server === 'support')) return;
        const sel = document.querySelector('#settle-sup-list select[data-uid="' + uid + '"]'), v = sel ? sel.value : '';
        if (v === 'jingir' || v === 'pandora') { addServerLog(updates, u, v); updates['boss_attendance_users/' + u.id + '/server'] = v; } else missing.push(u.name);              // 뺀 사람: 진기르/판도라 중 선택 필수
    });
    if (missing.length) { alert('지원조에서 뺀 사람(또는 서버가 지원인 지원조 아닌 사람)은 진기르 또는 판도라 서버를 선택해야 합니다.\n선택이 필요한 사람: ' + missing.slice(0, 8).join(', ') + (missing.length > 8 ? ' 외 ' + (missing.length - 8) + '명' : '')); return; }
    updates['hunter_config/supportTeam'] = ids.length ? ids : null;
    try {
        await db.ref().update(updates);
        state.supDirty = false;
        renderSupportCard(true);
        supCardMsg('✅ 저장했습니다.');
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

// ============================================================
// ☁️ 구글시트 자동 백업 — 상태 확인 / 지금 백업 (관리자)
//   백업 자체는 구글 Apps Script 가 매주 수요일 오전 6시에 알아서 실행하고(사이트를 열지 않아도 됨),
//   결과를 hunter_config/backupStatus 에 기록합니다. 여기서는 그 상태를 보여주고, [지금 백업]으로 바로 실행을 요청합니다.
// ============================================================
const BK_URL = 'settleBackupUrl', BK_KEY = 'settleBackupKey';
function backupCfg() {
    try { return { url: localStorage.getItem(BK_URL) || '', key: localStorage.getItem(BK_KEY) || '' }; }
    catch (e) { return { url: '', key: '' }; }
}
let backupOn = false;
function ensureBackupStatus() {
    if (backupOn || !depsOk()) return;
    backupOn = true;
    db.ref('hunter_config/backupStatus').on('value', snap => {
        const v = snap.val();
        state.backupStatus = v && typeof v === 'object' ? v : null;
        renderBackupCard();
    });
}
const BK_SRC = { trigger: '자동 실행', manual: '직접 실행', web: '사이트에서 요청', setup: '처음 설정' };
function renderBackupCard() {
    const acc = $('acc-backup'), box = $('settle-backup-body'), badge = $('settle-backup-badge');
    if (!acc || !box) return;
    if (!isAdmin) { acc.style.display = 'none'; return; }
    acc.style.display = '';
    const st = state.backupStatus, cfg = backupCfg();
    const when = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString('ko-KR'); };
    let line, tone = '#7f8c8d', mark = '', days = 0;
    if (!st) {
        line = '아직 백업 기록이 없습니다. 구글 Apps Script를 설치하면 매주 수요일 오전 6시에 복구비·아이템·정산이 시트에 자동으로 정리됩니다. (설치 방법: 설치방법.md)';
        mark = '미설정';
    } else if (st.ok) {
        const rows = st.rows || {};
        const link = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/.test(String(st.sheetUrl || ''))
            ? ` <a href="${esc(st.sheetUrl)}" target="_blank" rel="noopener noreferrer" style="color:#2980b9; font-weight:bold; white-space:nowrap;">📄 시트 열기</a>` : '';
        days = Math.floor((Date.now() - new Date(st.at).getTime()) / 86400000);
        line = `✅ 마지막 백업 <b>${esc(when(st.at))}</b> (${esc(BK_SRC[st.source] || '')}) · ${st.mode === 'all' ? '전체 기간' : '최근 ' + (Number(st.weeks) || 0) + '주'} · 복구비 ${fmt(rows.reimb)}행 · 아이템 ${fmt(rows.items)}개 · 정산 ${fmt(rows.settle)}건${link}`;
        if (days >= 9) line += `<div style="color:#d35400; margin-top:4px;">⚠️ 마지막 백업이 ${days}일 전입니다. 매주 자동 실행이 멈추지 않았는지 확인하세요. (Apps Script → 트리거)</div>`;
        tone = '#27ae60';
        mark = days >= 9 ? '⚠️ ' + days + '일 전' : '✅ ' + (new Date(st.at).getMonth() + 1) + '/' + new Date(st.at).getDate();
    } else {
        line = `❌ 마지막 시도 <b>${esc(when(st.at))}</b> 실패: ${esc(String(st.error || '알 수 없는 오류').slice(0, 300))}`;
        tone = '#c0392b';
        mark = '❌ 실패';
    }
    if (badge) { badge.textContent = mark; badge.style.color = tone; }                 // 접어 둔 상태에서도 제목 옆에서 상태를 알 수 있게
    box.innerHTML = `
        <div style="display:flex; gap:6px; margin:15px 0 10px;">${actBtn('📤 지금 백업', 'Settle.backupNowRequest()', '#27ae60')}${actBtn('⚙️ 설정', 'Settle.openBackupSettings()', '#8e44ad')}</div>
        <div style="font-size:0.85rem; line-height:1.6; color:${tone};">${line}</div>
        <p style="font-size:0.76rem; color:#95a5a6; margin:8px 0 0; line-height:1.5;">매주 수요일 오전 6시에 복구비·아이템 드랍/판매·정산이 주 단위로 정리됩니다. 확정·지급·판매 같은 상태는 나중에 바뀌므로 최근 4주를 매번 다시 정리합니다.${cfg.url && cfg.key ? '' : ' [지금 백업] 버튼은 ⚙️ 설정에서 웹 앱 주소와 키를 한 번 입력하면 쓸 수 있습니다.'}</p>`;
}
// 관리 탭에 "아이템/정산 구글 백업" 접이식 카드를 만듦 ("통계 내보내기" 카드 바로 아래, app.js·index.html 수정 없이)
function initBackupAdmin() {
    if ($('acc-backup')) return;
    const anchor = $('acc-export') || $('acc-items');
    if (!anchor) return;
    const acc = document.createElement('div');
    acc.className = 'accordion-card';
    acc.id = 'acc-backup';
    acc.style.display = 'none';
    acc.innerHTML = `
        <div class="accordion-header" onclick="toggleAccordion('acc-backup')">
            <h2>☁️ 아이템/정산 구글 백업 <span id="settle-backup-badge" style="font-size:0.78rem; font-weight:normal; margin-left:6px;"></span></h2>
            <span class="accordion-arrow">▼</span>
        </div>
        <div class="accordion-body"><div id="settle-backup-body"></div></div>`;
    anchor.insertAdjacentElement('afterend', acc);
    renderBackupCard();
}
async function openBackupSettings() {
    if (!(await requireAdmin())) return;
    const cfg = backupCfg();
    const lab = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:12px 0 4px;';
    showModal(`
        <h3 style="margin:0 0 4px; color:#2c3e50;">⚙️ 구글시트 백업 설정</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0; line-height:1.5;">[지금 백업] 버튼에만 필요합니다. (자동 백업은 이 설정 없이도 구글에서 매주 실행됩니다) 이 기기의 브라우저에만 저장되며, 다른 기기에서도 쓰려면 각각 입력하세요.</p>
        <label style="${lab}">웹 앱 주소 (Apps Script 배포 URL)</label>
        <input type="text" id="settle-bk-url" value="${esc(cfg.url)}" placeholder="https://script.google.com/macros/s/.../exec" style="${inputStyle}">
        <label style="${lab}">백업 키</label>
        <input type="text" id="settle-bk-key" value="${esc(cfg.key)}" placeholder="Apps Script 에서 setup 실행 시 로그에 표시된 키" autocomplete="off" style="${inputStyle}">
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('저장', 'Settle.saveBackupSettings()', '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('삭제', 'Settle.clearBackupSettings()', '#7f8c8d').replace('padding:6px 11px', 'padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'padding:11px')}
        </div>`);
}
async function saveBackupSettings() {
    const url = ($('settle-bk-url').value || '').trim(), key = ($('settle-bk-key').value || '').trim();
    if (!url) { alert('웹 앱 주소를 입력하세요.'); return; }
    if (url.indexOf('https://script.google.com/') !== 0) { alert('Apps Script 웹 앱 주소가 아닙니다. (https://script.google.com/ 으로 시작해야 합니다)'); return; }
    if (!/\/exec$/.test(url)) { alert('주소는 /exec 로 끝나야 합니다. (배포 → 웹 앱 URL)'); return; }
    if (key.length < 8 || /\s/.test(key)) { alert('백업 키를 확인하세요. (공백 없이 8자 이상)'); return; }
    if (!(await requireAdmin())) return;
    try { localStorage.setItem(BK_URL, url); localStorage.setItem(BK_KEY, key); }
    catch (e) { alert('❌ 이 브라우저에는 설정을 저장할 수 없습니다.'); return; }
    closeModal();
    renderBackupCard();
}
async function clearBackupSettings() {
    if (!(await requireAdmin())) return;
    try { localStorage.removeItem(BK_URL); localStorage.removeItem(BK_KEY); } catch (e) { /* 무시 */ }
    closeModal();
    renderBackupCard();
}
async function backupNowRequest() {
    if (!(await requireAdmin())) return;
    const cfg = backupCfg();
    if (!cfg.url || !cfg.key) {
        alert('먼저 ⚙️ 설정에서 웹 앱 주소와 백업 키를 입력해 주세요.\n(자동 백업은 설정 없이도 매주 실행됩니다. 이 버튼은 지금 바로 백업하고 싶을 때만 필요합니다)');
        openBackupSettings();
        return;
    }
    if (Date.now() < state.backupCool) { alert('방금 백업을 요청했습니다. 1~2분 뒤에 상태가 바뀝니다.'); return; }
    if (!confirm('지금 구글시트로 백업할까요?\n최근 4주의 복구비·아이템·정산을 다시 정리합니다. (1~2분 걸립니다)')) return;
    try {
        await fetch(cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, mode: 'no-cors', body: JSON.stringify({ action: 'backup', key: cfg.key }) });
        state.backupCool = Date.now() + 15000;
        alert('✅ 백업 요청을 보냈습니다.\n보통 1~2분 안에 끝나며, 이 카드의 "마지막 백업" 시각이 바뀌면 완료된 것입니다.');
    } catch (e) {
        alert('❌ 요청을 보내지 못했습니다: ' + e.message + '\n주소와 인터넷 연결을 확인해 주세요.');
    }
}

// ============================================================
// 🙋 입찰 신청 — 길드원이 보관함 아이템에 입찰을 신청하고, 관리자가 출석률 등을 보고 낙찰자를 확정
//   · 입찰 자격: 1순위 = 아이템이 나온 당일, 그 보스 시간(날짜_일정번호 출석 기록)에 출석한 사람만 / 2순위 = 당일이 지났거나 당일 출석자가 없으면, 입찰을 누르는 시점의 출석률이 기준(기본 50%) 이상인 사람
//     (UI에서 확인하는 규칙이며, 신청 기록에 priority·rate 를 남김. 기준은 hunter_config/bidRule = { minRate })
//   · 누구나 금액을 직접 적어 입찰하고, 낙찰가는 그 금액이 됨. 관리자가 아이템 설정에서 정해 둔 값은 참고용 기준가 — 아이템 이름별로 정해 둔 값(hunter_config/itemPrices)을 씁니다.
//   · 순서는 이번 주 출석률이 높은 순 (같으면 먼저 신청한 순). 출석률은 통계 탭과 같은 값
//   boss_bids/{사용자ID}/{아이템ID} = { itemId, itemName, bossName, date, userId, name, amount(신청 당시 입찰가·선택), createdAt, updatedAt }
//   · 일반 사용자는 내 캐릭터의 노드만 구독합니다 (다른 사람의 입찰가는 내려받지 않음). 관리자는 전체를 구독합니다.
//   · 낙찰/낙찰 실패/대기 중 표시는 보관함 아이템의 판매 정보(buyerId)로 계산합니다. → 낙찰을 취소하면 자동으로 "대기 중"으로 돌아갑니다.
//   · 확정 = 관리자가 입찰 하나를 고르면 기존 [입찰/판매]와 같은 판매 기록(낙찰자·낙찰가)이 만들어집니다. → 정산 계산에 그대로 이어짐
// ============================================================
const BID_MAX = 999999999;
const myUsers = () => { const names = myNameList(); return getUsers().filter(u => names.includes(u.name)); };
function bidNode(v) {                                          // 파이어베이스가 숫자 키 묶음을 배열로 돌려줄 수 있어 객체로 통일
    const o = {};
    if (Array.isArray(v)) v.forEach((x, i) => { if (x && typeof x === 'object') o[i] = x; });
    else if (v && typeof v === 'object') Object.keys(v).forEach(k => { if (v[k] && typeof v[k] === 'object') o[k] = v[k]; });
    return o;
}
const bidListen = {};
let bidRootCb = null;
function syncBidListeners() {
    if (!depsOk()) return;
    if (isAdmin) {                                              // 관리자: 전체 구독
        ensureParticipation();
        if (!bidRootCb) {
            bidRootCb = snap => { const t = {}; snap.forEach(ch => { t[ch.key] = bidNode(ch.val()); }); state.bids = t; renderBidUi(); };
            db.ref('boss_bids').on('value', bidRootCb);
        }
        Object.keys(bidListen).forEach(uid => { db.ref('boss_bids/' + uid).off('value', bidListen[uid]); delete bidListen[uid]; });
        return;
    }
    if (bidRootCb) { db.ref('boss_bids').off('value', bidRootCb); bidRootCb = null; state.bids = {}; state.bidAdmin = ''; }
    const want = new Set(myUsers().map(u => String(u.id)));      // 일반 사용자: 내 캐릭터의 입찰만 구독
    Object.keys(bidListen).forEach(uid => { if (!want.has(uid)) { db.ref('boss_bids/' + uid).off('value', bidListen[uid]); delete bidListen[uid]; delete state.bids[uid]; } });
    Object.keys(state.bids).forEach(uid => { if (!want.has(uid)) delete state.bids[uid]; });
    want.forEach(uid => {
        if (bidListen[uid]) return;
        bidListen[uid] = snap => { state.bids[uid] = bidNode(snap.val()); renderBidUi(); };
        db.ref('boss_bids/' + uid).on('value', bidListen[uid]);
    });
    renderBidUi();
}
function renderBidUi() { if (!state.inited) return; renderStorage(); }
const bidsOfItem = (itemId) => Object.keys(state.bids).map(uid => (state.bids[uid] || {})[String(itemId)]).filter(Boolean);
function myBidsOfItem(itemId) {
    const out = [];
    myUsers().forEach(u => { const b = (state.bids[String(u.id)] || {})[String(itemId)]; if (b) out.push(b); });
    return out;
}
function bidStateOf(b, it) {                                   // 대기 중 / 낙찰 / 낙찰 실패 (아이템의 판매 정보로 계산)
    if (!it.sold) return 'pending';
    const won = (it.buyerId !== undefined && it.buyerId !== null && it.buyerId !== '') ? Number(it.buyerId) === Number(b.userId) : it.buyer === b.name;
    return won ? 'won' : 'lost';
}
function pendingBids() {                                       // 아직 판매되지 않은 아이템에 걸린 입찰 (관리자용)
    const out = [];
    Object.keys(state.bids).forEach(uid => Object.keys(state.bids[uid] || {}).forEach(iid => {
        const b = state.bids[uid][iid], it = state.storage.find(x => String(x.id) === String(iid));
        if (b && it && !it.sold) out.push({ b: b, it: it });
    }));
    return out;
}
const bidCheckbox = (k) => `<input type="checkbox" class="bid-cb" ${state.bidSel.has(k) ? 'checked' : ''} onchange="Settle.toggleBidSel('${k}', this.checked)" title="입찰할 아이템 선택">`;
function bidPick(k) { toggleBidSel(k, !state.bidSel.has(k)); }
function bidCardTap(ev, k) {                                   // 카드 아무 곳이나 눌러도 선택/해제 (버튼·체크 칸을 누르거나 글자를 드래그한 경우는 제외)
    if (ev.target.closest('button, input, a, select, label, summary')) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && String(sel).trim()) return;
    bidPick(k);
}
function bidMarkCard(k) {                                      // 목록을 다시 그리지 않고 그 카드의 선택 표시만 바꿈 (스크롤이 움직이지 않게)
    const on = state.bidSel.has(k);
    document.querySelectorAll('[data-st-card]').forEach(c => {
        if (c.dataset.stCard !== k) return;
        c.classList.toggle('bid-on', on);
        const cb = c.querySelector('.bid-cb');
        if (cb) cb.checked = on;
    });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function bidEligLoad(items) {                            // 입찰을 누르는 그 시점의 출석률 + 당일 아이템의 그 보스 시간 출석자를 새로 읽음
    await partLoad(true);
    for (let i = 0; i < 15 && (state.partBusy || !state.partStats); i++) await sleep(100);                  // 다른 곳에서 읽는 중이면 끝날 때까지 잠깐 기다림
    const today = ymdOf(nowD()), att = {};
    const keys = Array.from(new Set(items.filter(it => it && it.date === today && it.bossId).map(it => it.date + '_' + it.bossId)));
    await Promise.all(keys.map(async key => {
        try {
            const v = (await db.ref('boss_attendance/' + key + '/attendees').once('value')).val() || {}, set = new Set();
            Object.keys(v).forEach(uid => { const st = normalizeStatus(v[uid]); if (st === 'present' || st === 'late') set.add(Number(uid)); });
            att[key] = set;
        } catch (e) { att[key] = null; }
    }));
    state.bidElig = { att: att, today: today, at: Date.now() };
}
function bidEligOf(it, user) {                                 // → { priority, label, rate } — 누구나 신청할 수 있고, 여기서는 순위(1·2·3)만 정함
    const today = ymdOf(nowD()), key = it && it.bossId ? it.date + '_' + it.bossId : '', set = state.bidElig.att[key];
    if (it && it.date === today && it.bossId && set && set.size) {                                         // 당일 아이템: 그 보스 시간 출석자가 1순위
        if (set.has(Number(user.id))) return { priority: 1, label: '1순위 · 오늘 이 보스 시간에 출석', rate: rateOf(user.id).rate };
    }
    const r = rateOf(user.id), min = state.bidRule.minRate;                                                // 그 외에는 지금 출석률이 기준 이상이면 2순위, 미만이면 3순위
    if (!r.loaded) return { priority: 0, label: '순위는 관리자 화면에서 출석률로 정해져요', rate: 0 };      // 출석률을 못 읽어도 신청은 됨
    if (r.raw >= min) return { priority: 2, label: '2순위 · 출석률 ' + r.rate + '%', rate: r.rate };
    return { priority: 3, label: '3순위 · 출석률 ' + r.rate + '% (기준 ' + (Math.round(min * 10) / 10) + '% 미만)', rate: r.rate };
}
function bidHintHtml(it) {                                     // 카드에 붙는 한 줄: 입찰 순위 안내
    const today = ymdOf(nowD()), m = Math.round(state.bidRule.minRate * 10) / 10;
    return `<div style="font-size:0.74rem; color:#7f8c8d; margin-top:2px;">🎯 ${it.date === today && it.bossId ? '오늘 그 보스 출석자 먼저' : '출석률 ' + m + '% 이상 먼저'}</div>`;
}

function bidLineHtml(it) {                                     // 카드에 붙는 "내 입찰" 줄
    const k = sid(it.id);
    return myBidsOfItem(it.id).map(b => {
        const st = bidStateOf(b, it);
        const pr = Number(b.amount) || 0;
        const tone = st === 'won' ? '#27ae60' : st === 'lost' ? '#95a5a6' : '#e67e22';
        const label = st === 'won' ? '🏆 낙찰 (낙찰가 ' + fmt(it.bidPrice) + ' ' + UNIT + ')' : st === 'lost' ? '낙찰 실패' : '⏳ 대기 중 · 관리자 확정 전';
        const btns = st === 'pending' ? actBtn('✏️ 금액 수정', `Settle.openBidModal('${k}', ${Number(b.userId)})`, '#2980b9') + actBtn('신청 취소', `Settle.cancelMyBid('${k}', ${Number(b.userId)})`, '#7f8c8d') : '';
        return `<div style="margin-top:6px; padding:6px 8px; background:#fff8e6; border:1px solid #ffe0a3; border-radius:6px; font-size:0.8rem; display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;">
            <span>🙋 내 입찰 <b>${esc(b.name)}</b>${st === 'pending' && pr ? ' · 입찰가 <b style="color:#2980b9;">' + fmt(pr) + ' ' + UNIT + '</b>' : ''} · <b style="color:${tone};">${label}</b></span><span style="display:flex; gap:4px;">${btns}</span></div>`;
    }).join('');
}
function renderBidBar() {                                      // 체크한 아이템이 있으면 아래쪽에 떠 있는 [입찰 신청] 바
    const el = $('settle-bid-bar');
    if (!el) return;
    state.bidSel = new Set(Array.from(state.bidSel).filter(k => { const it = stById(k); return it && !it.sold; }));
    const n = state.bidSel.size;
    if (!n) { el.innerHTML = ''; return; }
    // 화면 아래(하단 메뉴 바로 위)에 고정: 상위 .container 가 overflow:hidden 이라 sticky 는 쓸 수 없음. 마지막 카드를 가리지 않도록 같은 높이의 여백도 둠
    el.innerHTML = `<div style="height:92px;"></div><div style="position:fixed; left:50%; transform:translateX(-50%); bottom:78px; width:calc(100% - 28px); max-width:612px; z-index:900; box-sizing:border-box; background:#2c3e50; color:white; border-radius:12px; padding:10px 12px; display:flex; justify-content:space-between; align-items:center; gap:8px; box-shadow:0 4px 14px rgba(0,0,0,0.3);">
        <span style="font-size:0.9rem;">🙋 선택 <b>${n}</b>개</span>
        <span style="display:flex; gap:6px;">${actBtn('🙋 입찰 신청', 'Settle.openBidModal()', '#e67e22')}${actBtn('선택 해제', 'Settle.clearBidSel()', '#7f8c8d')}</span></div>`;
}
function toggleBidSel(k, on) { if (on) state.bidSel.add(k); else state.bidSel.delete(k); bidMarkCard(k); renderBidBar(); }
function clearBidSel() { state.bidSel = new Set(); renderStorage(); }

async function openBidModal(k, uid) {
    const mine = myUsers();
    if (!mine.length) { alert('먼저 출석 체크 탭의 [⭐ 내 이름] 버튼으로 내 이름을 등록해 주세요.\n(내 이름으로 등록한 캐릭터로 입찰합니다)'); return; }
    const keys = k ? [k] : Array.from(state.bidSel);
    const items = keys.map(stById).filter(it => it && !it.sold);
    if (!items.length) { alert(k ? '이미 낙찰된 아이템이라 입찰할 수 없습니다.' : '입찰할 아이템을 먼저 체크하세요.'); return; }
    const who = (uid !== undefined && uid !== null) ? mine.filter(u => Number(u.id) === Number(uid)) : mine;
    if (!who.length) { alert('이 입찰의 캐릭터가 내 이름에 등록되어 있지 않습니다.'); return; }
    ensureBidRule();
    showModal('<div style="padding:26px 8px; text-align:center; color:#7f8c8d; font-size:0.9rem;">⏳ 출석률과 지난 판매 금액을 확인하는 중…</div>');
    try { await bidEligLoad(items); } catch (e) { state.bidElig = { att: {}, today: ymdOf(nowD()), at: 0 }; }
    const lab = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:12px 0 4px;';
    showModal(`
        <h3 style="margin:0 0 6px; color:#2c3e50;">🙋 입찰 신청</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0; line-height:1.55;"><b>누구나</b> 원하는 금액을 적어 입찰할 수 있어요. 내가 적은 금액은 <b>관리자만</b> 볼 수 있고, 낙찰은 관리자가 순위와 금액을 보고 확정합니다. 확정 전에는 금액을 고치거나 취소할 수 있어요.</p>
        <label style="${lab}">입찰 캐릭터</label>
        ${who.length > 1
            ? `<select id="settle-bid-char" onchange="Settle.bidCharChange()" style="${inputStyle}">${who.map(u => `<option value="${Number(u.id)}">${esc(u.name)}</option>`).join('')}</select>`
            : `<input type="hidden" id="settle-bid-char" value="${Number(who[0].id)}"><div style="font-weight:bold;">${esc(who[0].name)}${serverBadge(who[0].server)}</div>`}
        <div id="settle-bid-rows">
            ${items.map(it => { const pr = priceOf(it.itemName), ls = lastSaleOf(it.itemName), kk = esc(sid(it.id)); const use = (v, t) => `<button type="button" class="bid-use" onclick="Settle.bidUse('${kk}', ${v})">${t}</button>`; return `<div data-bk="${kk}" style="border:1px solid #e5e8ea; border-radius:8px; padding:10px 12px; margin-top:8px;">
                <div style="display:flex; justify-content:space-between; gap:8px;"><b style="color:#2c3e50;">${esc(it.itemName)}</b><span class="settle-bid-done" style="color:#27ae60; font-weight:bold; font-size:0.78rem; text-align:right;"></span></div>
                ${canManage() ? `<div style="font-size:0.76rem; color:#7f8c8d;">📅 ${esc(it.date)} ⚔️ ${esc(it.bossName)}</div>` : (it.bossServer ? `<div style="margin-top:2px;">${serverBadge(it.bossServer)}</div>` : '')}
                <div style="margin-top:7px; padding:8px 10px; border-radius:7px; background:#eef6fc; font-size:0.86rem; color:#2471a3; display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;"><span>${ls ? lastSaleHtml(it.itemName) : '📌 아직 판매된 적이 없는 아이템이에요'}</span>${ls ? use(ls.price, '이 금액 넣기') : ''}</div>
                ${pr ? `<div style="margin-top:5px; padding:0 10px; font-size:0.8rem; color:#d35400; display:flex; justify-content:space-between; align-items:center; gap:6px;"><span>💎 관리자 기준가 ${fmt(pr)} ${UNIT}</span>${use(pr, '이 금액 넣기')}</div>` : ''}
                <label style="display:flex; align-items:center; gap:8px; margin:9px 0 0; font-size:0.86rem; font-weight:bold; color:#555;"><span style="flex:none;">내 입찰 금액</span>
                    <input type="number" class="settle-bid-amt" inputmode="numeric" min="1" max="${BID_MAX}" step="1" placeholder="금액 입력" oninput="Settle.bidSum()" style="flex:1; min-width:0; margin:0; padding:9px 10px; border:2px solid #e67e22; border-radius:7px; font-size:1rem; font-weight:bold; text-align:right; box-sizing:border-box;"><span style="flex:none;">${UNIT}</span></label>
                <div class="settle-bid-elig" style="font-size:0.78rem; margin-top:6px; color:#1e8449; font-weight:bold;"></div>
            </div>`; }).join('')}
        </div>
        <div id="settle-bid-sum" style="margin-top:10px; font-size:0.82rem; color:#555; line-height:1.5;"></div>
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('🙋 입찰 신청', 'Settle.submitBids()', '#e67e22').replace('<button', '<button id="settle-bid-submit"').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'flex:1; padding:11px')}
        </div>`);
    bidCharChange();
}
function bidCharChange() {                                     // 캐릭터를 바꾸면 그 캐릭터의 순위와, 이미 신청했다면 그때 적은 금액을 보여줌
    const sel = $('settle-bid-char');
    if (!sel) return;
    const me = myUsers().find(u => Number(u.id) === Number(sel.value));
    document.querySelectorAll('#settle-bid-rows [data-bk]').forEach(row => {
        const it = stById(row.dataset.bk), b = it ? (state.bids[String(sel.value)] || {})[String(it.id)] : null, el = (it && me) ? bidEligOf(it, me) : null;
        const inp = row.querySelector('.settle-bid-amt'), old = b ? Number(b.amount) || 0 : 0;
        if (b || row.dataset.done) inp.value = old || '';                     // 새로 신청하는 아이템에 적어 둔 금액은 캐릭터를 바꿔도 유지
        row.dataset.done = b ? '1' : ''; row.dataset.old = old || '';
        row.querySelector('.settle-bid-done').textContent = b ? '✓ 이미 신청함 · 금액을 고치면 수정돼요' : '';
        row.querySelector('.settle-bid-elig').textContent = el ? '✅ ' + el.label : '';
    });
    bidSum();
}
function bidUse(k, v) {                                        // [이 금액 넣기]
    const row = Array.from(document.querySelectorAll('#settle-bid-rows [data-bk]')).find(r => r.dataset.bk === k);
    if (row) { row.querySelector('.settle-bid-amt').value = v; bidSum(); }
}
function bidRows() {                                           // 입력칸 읽기: 새로 신청하거나 금액이 바뀐 줄만 골라냄
    return Array.from(document.querySelectorAll('#settle-bid-rows [data-bk]')).map(r => {
        const raw = r.querySelector('.settle-bid-amt').value.trim(), n = Number(raw), done = !!r.dataset.done;
        return { k: r.dataset.bk, done: done, raw: raw, amount: n, valid: raw !== '' && Number.isInteger(n) && n >= 1 && n <= BID_MAX, same: done && raw === String(r.dataset.old || ''), row: r };
    });
}
function bidSum() {
    const todo = bidRows().filter(x => !x.same), okRows = todo.filter(x => x.valid), sum = $('settle-bid-sum'), btn = $('settle-bid-submit');
    const nw = okRows.filter(x => !x.done).length, ed = okRows.length - nw, blank = todo.length - okRows.length;
    if (btn) { btn.disabled = !okRows.length; btn.style.opacity = okRows.length ? '' : '0.45'; }
    if (sum) sum.innerHTML = okRows.length ? [nw ? '새로 신청 <b>' + nw + '개</b>' : '', ed ? '금액 수정 <b>' + ed + '개</b>' : ''].filter(Boolean).join(' · ') + ' · 합계 <b style="color:#e67e22;">' + fmt(okRows.reduce((t, x) => t + x.amount, 0)) + ' ' + UNIT + '</b>' + (blank ? ' <span style="color:#c0392b;">· 금액을 안 적은 ' + blank + '개가 있어요</span>' : '')
        : '<span style="color:#95a5a6;">' + (todo.length ? '입찰할 금액을 적어 주세요.' : '바뀐 금액이 없습니다.') + '</span>';
}
let bidBusy = false;
async function submitBids() {
    if (bidBusy) return;
    const sel = $('settle-bid-char');
    const me = sel ? myUsers().find(u => Number(u.id) === Number(sel.value)) : null;
    if (!me) { alert('입찰할 캐릭터를 선택하세요. (내 이름으로 등록한 캐릭터만 가능합니다)'); return; }
    const todo = bidRows().filter(x => !x.same), bad = todo.filter(x => !x.valid);
    if (!todo.length) { alert('바뀐 금액이 없습니다.'); return; }
    if (bad.length) {
        alert('입찰 금액을 1 이상의 정수(' + UNIT + ')로 적어 주세요.\n\n· ' + bad.map(x => (stById(x.k) || {}).itemName || '').join('\n· '));
        bad[0].row.querySelector('.settle-bid-amt').focus(); return;
    }
    // 지난 판매 금액·기준가보다 10배 넘게 크면 0을 잘못 붙였을 수 있어 한 번 확인
    const big = todo.filter(x => { const it = stById(x.k); if (!it) return false; const ref = Math.max((lastSaleOf(it.itemName) || { price: 0 }).price, priceOf(it.itemName)); return ref > 0 && x.amount >= ref * 10; });
    if (big.length && !confirm('금액이 지난 판매 금액(또는 기준가)보다 10배 이상 큽니다. 맞나요?\n\n' + big.map(x => '· ' + stById(x.k).itemName + ' ' + fmt(x.amount) + ' ' + UNIT).join('\n'))) return;
    bidBusy = true;
    try {
        const fresh = [], skipped = [];
        for (const x of todo) {
            const it = await stFresh(x.k);
            if (!it || it.sold) { skipped.push(it ? it.itemName : '(삭제된 아이템)'); continue; }
            fresh.push({ it: it, x: x });
        }
        if (!fresh.length) { alert('입찰할 수 있는 아이템이 없습니다. 모두 이미 낙찰되었거나 삭제되었습니다.'); closeModal(); return; }
        try { await bidEligLoad(fresh.map(f => f.it)); } catch (e) { state.bidElig = { att: {}, today: ymdOf(nowD()), at: 0 }; }       // 누르는 지금 시점의 순위
        const updates = {}; let nw = 0, ed = 0;
        fresh.forEach(({ it, x }) => {
            const el = bidEligOf(it, me), prev = (state.bids[String(me.id)] || {})[String(it.id)];
            const rec = { itemId: String(it.id), itemName: it.itemName, bossName: it.bossName || '', date: it.date || '', userId: Number(me.id), name: me.name, amount: x.amount, createdAt: prev && prev.createdAt ? prev.createdAt : nowIso(), updatedAt: nowIso(), rate: el.rate };
            const pri = prev && Number(prev.priority) ? (el.priority ? Math.min(Number(prev.priority), el.priority) : Number(prev.priority)) : el.priority;      // 금액만 고쳐도 먼저 받은 순위는 유지
            if (pri) rec.priority = pri;
            updates['boss_bids/' + me.id + '/' + it.id] = rec;
            if (prev) ed++; else nw++;
        });
        try { await db.ref().update(updates); }
        catch (err) { alert('❌ 입찰 신청 실패: ' + err.message); return; }
        fresh.forEach(f => state.bidSel.delete(sid(f.it.id)));
        closeModal();
        renderStorage();
        alert('✅ ' + [nw ? nw + '건 입찰 신청을 접수했습니다.' : '', ed ? ed + '건의 입찰 금액을 고쳤습니다.' : ''].filter(Boolean).join('\n') + '\n관리자가 확정하면 결과가 아이템 카드에 표시됩니다.' + (skipped.length ? '\n\n⚠️ 이미 낙찰되어 제외됨: ' + skipped.join(', ') : ''));
    } finally { bidBusy = false; }
}
async function cancelMyBid(k, uid) {
    const it = stById(k);
    const me = myUsers().find(u => Number(u.id) === Number(uid));
    if (!it || !me) return;
    if (it.sold) { alert('이미 판매가 끝나 입찰을 취소할 수 없습니다.'); return; }
    if (!confirm('"' + it.itemName + '" 입찰을 취소할까요? (' + me.name + ')')) return;
    try { await db.ref('boss_bids/' + me.id + '/' + it.id).remove(); }
    catch (err) { alert('❌ 취소 실패: ' + err.message); }
}

// ── 출석률 설정: 출석률에 넣지 않을 보스 (hunter_config/participation = { excludeBosses: { 보스이름키: 보스이름 }, bossesConfigured }) ──
//   제외한 보스의 출석 기록은 통계 탭 · 내 출석 · 입찰 순서 · 분배 모두의 출석률에서 빠짐 (calculateStats 래퍼가 반영)
//   처음(설정을 저장한 적 없음)에는 신념 · 무너지는 섬 · 마스터 지배 · 마족 보스가 빠져 있음
const PART_DEFAULT_EXCLUDE_WORDS = ['신념', '무너지는섬', '마스터지배', '마족'];      // 처음(기본값)에 출석률에서 빼는 보스: 이름(공백 제거)에 이 글자가 들어 있으면 제외. 오만 보스 등은 모두 포함
let partOn = false;
function ensureParticipation() {
    if (partOn || !depsOk()) return;
    partOn = true;
    db.ref('hunter_config/participation').on('value', snap => {
        const v = snap.val() || {};
        const ex = {};
        if (v.excludeBosses && typeof v.excludeBosses === 'object') Object.keys(v.excludeBosses).forEach(k => { if (v.excludeBosses[k]) ex[k] = String(v.excludeBosses[k]); });
        const configured = v.bossesConfigured === true || Object.keys(ex).length > 0;                // 예전 방식으로 저장된 제외 목록도 "설정함"으로 취급
        state.part = { exclude: ex, configured: configured, ready: true };
        if (state.partRaw) partCompute(); else renderBidAdmin();
        partToggleTick();
        renderPartCard(true);
        teamRulesRefresh();
    });
}

let bidRuleOn = false;
function ensureBidRule() {                                     // 입찰 2순위 출석률 기준 (모든 길드원이 입찰 자격을 확인하려면 필요)
    if (bidRuleOn || !depsOk()) return;
    bidRuleOn = true;
    db.ref('hunter_config/bidRule').on('value', snap => {
        const v = snap.val() || {}, n = Number(v.minRate);
        state.bidRule = { minRate: (v.minRate === undefined || v.minRate === null || isNaN(n)) ? 50 : Math.max(0, Math.min(100, n)), ready: true };
        renderStorage(); renderPartCard(true);
    });
}


let distOn = false;
function ensureDist() {                                        // 분배 기준: hunter_config/distribution = { basePct, minRate }
    if (distOn || !depsOk()) return;
    distOn = true;
    db.ref('hunter_config/distribution').on('value', snap => {
        const v = snap.val() || {};
        const num = (x, d) => { const n = Number(x); return (x === undefined || x === null || isNaN(n)) ? d : Math.max(0, Math.min(100, n)); };
        const tv = v.tiers ? (Array.isArray(v.tiers) ? v.tiers : Object.values(v.tiers)) : null;
        const tiers = (tv && tv.length === DIST_DEFAULT.tiers.length) ? tv.map((t, i) => ({ size: Math.max(1, Math.floor(Number(t && t.size)) || DIST_DEFAULT.tiers[i].size), pct: (t && !isNaN(Number(t.pct))) ? Math.max(0, Math.min(100, Number(t.pct))) : DIST_DEFAULT.tiers[i].pct })) : DIST_DEFAULT.tiers.map(t => ({ size: t.size, pct: t.pct }));
        state.dist = { minRate: num(v.minRate, DIST_DEFAULT.minRate), tiers: tiers, ready: true };
        renderAttendBox();
        renderDistCard(true);
    });
}

function rateOf(userId) {                                      // 이번 주 출석률 (통계 탭과 같은 값, 제외 보스 반영)
    const st = state.partStats ? state.partStats[String(userId)] : null;
    const have = !!(st && st.serverTotal), raw = have ? Math.max(0, Math.min(100, Number(st.rate) || 0)) : 0;
    return { raw: raw, rate: Math.round(raw * 10) / 10, have: have, team: isTeamUser({ id: userId }), loaded: !!state.partStats };
}

function partDefaultExclude() {                                // 기본값으로 제외할 보스 (지금 일정에 있는 보스 중)
    const m = {};
    getSchedules().forEach(sch => { if (sch && sch.name && PART_DEFAULT_EXCLUDE_WORDS.some(w => normName(sch.name).indexOf(w) >= 0)) m[tagKey(sch.name)] = String(sch.name); });
    return m;
}
function partExcludeMap() { return state.part.configured ? (state.part.exclude || {}) : partDefaultExclude(); }      // 지금 적용 중인 제외 목록
function partBossGroups() {                                    // 일정에서 보스 이름별로 묶음 (같은 보스가 요일마다 있어도 하나)
    const m = new Map();
    getSchedules().forEach(sch => {
        if (!sch || !sch.name) return;
        const key = tagKey(sch.name), e = m.get(key) || { key: key, name: String(sch.name), ids: [] };
        e.ids.push(String(sch.id)); m.set(key, e);
    });
    const exm = partExcludeMap();
    Object.keys(exm).forEach(k => { if (!m.has(k)) m.set(k, { key: k, name: exm[k], ids: [] }); });   // 지금은 없는 보스를 제외해 둔 경우도 목록에 남김
    return Array.from(m.values()).sort((a, b) => numCmp(a.name, b.name));
}
function partCompute() {                                       // 이미 읽은 이번 주 출석으로 통계 탭과 같은 계산 (제외 보스는 calculateStats 래퍼가 반영)
    if (!state.partRaw || typeof calculateStats !== 'function') return;
    const log = console.log; console.log = function () {};
    let stats = null;
    try { stats = calcCurrentStats(state.partRaw).userStats; } catch (e) { stats = null; } finally { console.log = log; }
    state.partStats = stats || {};
    renderBidAdmin();
    renderAttendBox();
}

async function partLoad(force) {                               // 이번 주 출석 기록을 한 번 읽어 둠 (1분 안에는 다시 읽지 않음). 계산은 partCompute
    if (state.partBusy || typeof getWeekStart !== 'function' || typeof calculateStats !== 'function' || typeof formatLocalDate !== 'function') return;
    if (!force && state.partAt && Date.now() - state.partAt < 60000) return;
    state.partBusy = true;
    try {
        const ws = getWeekStart(), we = new Date(ws);
        we.setDate(ws.getDate() + 6);
        const a = formatLocalDate(ws), b = formatLocalDate(we);
        const snap = await db.ref('boss_attendance').orderByKey().startAt(a).endAt(b + '\uf8ff').once('value');
        state.partRaw = snap.val() || {};
        state.partAt = Date.now();
        state.partWeek = '수 ' + md(ws) + ' ~ 화 ' + md(we);
        state.partBusy = false;
        partCompute();
        return;
    } catch (e) { state.partRaw = state.partRaw || {}; state.partStats = state.partStats || {}; state.partAt = Date.now(); }      // 읽기에 실패해도 1분 동안은 다시 시도하지 않음 (무한 반복 방지)
    state.partBusy = false;
    renderBidAdmin();
}
const PART_LAB = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:12px 0 4px;';
function partFormHtml(pfx) {                                   // 출석률 설정 폼(보스 목록): pfx = 입력칸 ID 머리말 ('pa')
    const gs = partBossGroups(), ex = partExcludeMap();
    return `
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0; line-height:1.55;">출석률에 <b>넣을 보스</b>를 고릅니다. 체크를 끈 보스의 출석 기록은 <b>통계 탭 · 내 출석 · 입찰 순서 · 분배</b>의 출석률에서 모두 빠집니다.<br>처음(기본값)에는 <b>신념 · 무너지는 섬 · 마스터 지배 · 마족</b> 보스가 빠져 있고 오만 등 나머지는 모두 포함입니다.</p>
        <label style="${PART_LAB}">출석률에 넣을 보스</label>
        <div id="${pfx}-bosses" style="max-height:190px; overflow-y:auto; border:1px solid #eee; border-radius:8px; padding:2px 10px;">${gs.length ? gs.map(g => `<label style="display:flex; align-items:center; gap:8px; padding:6px 0; border-bottom:1px solid #f3f3f3; font-size:0.88rem; cursor:pointer;"><input type="checkbox" data-pk="${esc(g.key)}" data-pn="${esc(g.name)}" ${ex[g.key] ? '' : 'checked'} style="${cbStyle}"> <span style="flex:1; min-width:0; word-break:break-all;">${esc(g.name)}</span></label>`).join('') : '<div style="padding:10px 0; color:#95a5a6; font-size:0.84rem;">등록된 보스가 없습니다.</div>'}</div>
        <div style="margin-top:6px;">${actBtn('모두 포함', `Settle.partBossAll('${pfx}')`, '#16a085')}</div>
        <label style="${PART_LAB}">입찰 2순위 출석률 기준 (% 이상 2순위 · 미만 3순위)</label>
        <div style="font-size:0.74rem; color:#7f8c8d; line-height:1.5; margin-bottom:5px;">아이템 입찰은 <b>나온 당일에는 그 보스 시간에 출석한 사람(1순위)</b>만 누를 수 있고, <b>당일이 지나면(또는 당일 출석자가 없으면)</b> 입찰을 누르는 시점의 출석률이 이 기준 이상인 사람(2순위)이 누를 수 있습니다.</div>
        <input type="number" id="${pfx}-bidmin" min="0" max="100" step="1" value="${state.bidRule.minRate}" style="${inputStyle}">`;
}
function partBossAll(pfx) { document.querySelectorAll('#' + (pfx || 'pa') + '-bosses input[type=checkbox]').forEach(c => { c.checked = true; }); }

// ── 출석 체크 화면 ([출석하기]와 [내 출석] 사이, 관리자 모드): 지금 보고 있는 스케줄을 출석률에 넣을지 바로 체크 ──
function initPartToggle() {
    const mine = $('my-attendance-box');
    if (!mine || $('part-toggle-box')) return;
    const box = document.createElement('div');                                      // [출석하기] 버튼과 [내 출석] 칸 사이
    box.id = 'part-toggle-box';
    box.style.cssText = 'display:none; padding:0 18px 10px;';
    mine.parentElement.insertBefore(box, mine);
    afterAuth(() => { partToggleTick(); setInterval(partToggleTick, 1000); });
}
function partCurrentBoss() {                                   // 출석 화면이 보여 주는 보스(일정)
    const id = (typeof currentScheduleId !== 'undefined') ? currentScheduleId : null;
    return id ? (getSchedules().find(x => String(x.id) === String(id)) || null) : null;
}
function partToggleTick() {
    renderPartCard(false);
    renderDistCard(false);
    renderSupportCard(false);                                                          // 관리 탭 카드도 설정·보스 목록이 바뀌었으면 갱신
    const box = $('part-toggle-box');
    if (!box) return;
    const hide = () => { if (box.style.display !== 'none' || box.innerHTML) { box.style.display = 'none'; box.innerHTML = ''; box.dataset.sig = ''; } };
    if (!isAdmin || !depsOk()) { hide(); return; }
    ensureParticipation();
    const sch = partCurrentBoss();
    if (!sch || !state.part.ready) { hide(); return; }                              // 보고 있는 스케줄이 없으면 칸을 만들지 않음
    const key = tagKey(sch.name), ex = partExcludeMap(), inc = !ex[key];
    const sig = [key, sch.name, inc ? 'o' : 'x', state.part.configured ? 'c' : 'd'].join('|');
    if (box.dataset.sig === sig && box.style.display !== 'none') return;
    box.dataset.sig = sig;
    box.style.display = 'block';
    box.innerHTML = `<div style="border:1.5px solid #d6c3ea; background:#faf5ff; border-radius:10px; padding:8px 12px; display:flex; align-items:center; justify-content:space-between; gap:10px;">
        <label style="display:flex; align-items:center; gap:9px; cursor:pointer; flex:1; min-width:0;">
            <input type="checkbox" id="part-toggle-cb" ${inc ? 'checked' : ''} onchange="Settle.partToggleBoss('${esc(key)}', this.checked)" style="${cbStyle} accent-color:#8e44ad;">
            <span style="min-width:0; line-height:1.4;"><b style="font-size:0.88rem; color:#2c3e50; word-break:break-all;">${esc(sch.name)}</b><br><span style="font-size:0.76rem; color:${inc ? '#27ae60' : '#c0392b'};">${inc ? '✅ 이 스케줄을 출석률에 포함' : '⛔ 이 스케줄은 출석률에서 제외'}</span></span>
        </label>
        <button onclick="Settle.openPartAdmin()" title="출석률 설정(관리 탭)" style="flex:none; padding:5px 9px; border:1px solid #d6c3ea; border-radius:8px; background:white; color:#8e44ad; font-size:0.74rem; font-weight:bold; cursor:pointer; white-space:nowrap;">⚙️ 설정</button>
    </div>`;
}
async function partToggleBoss(key, include) {                  // 체크 칸: 한 보스를 출석률에 넣거나 뺌 (기본값 상태에서 처음 바꾸면 기본 제외 목록 위에 반영해 저장)
    if (!(await requireAdmin())) { partToggleTick(); return; }
    const g = partBossGroups().find(x => x.key === key);
    const ex = Object.assign({}, partExcludeMap());
    if (include) delete ex[key]; else ex[key] = g ? g.name : key;
    const groups = partBossGroups();
    if (groups.length && groups.every(x => ex[x.key])) { alert('최소 한 개 보스는 출석률에 포함해야 합니다.'); const box = $('part-toggle-box'); if (box) box.dataset.sig = ''; partToggleTick(); return; }
    const rec = { bossesConfigured: true };
    if (Object.keys(ex).length) rec.excludeBosses = ex;
    try { await db.ref('hunter_config/participation').set(rec); }
    catch (e) { alert('❌ 저장 실패: ' + e.message); const box = $('part-toggle-box'); if (box) box.dataset.sig = ''; partToggleTick(); }
}

// ============================================================
// 🤝 지원조 규칙 + 통계 통일
//   · 통계 탭 · 내 출석 · 입찰 순서 · 분배가 모두 같은 출석률(calculateStats)을 쓰도록, 공용 계산에 아래 규칙을 끼워 넣음
//       1) 출석률 설정에서 "출석률에 넣지 않기"로 한 보스의 출석 기록은 뺌
//       2) 지원조는 서버가 항상 "지원"으로 고정 (출석은 다른 사람처럼 [출석하기]를 눌러야 함)
//   · 지원조가 아닌 사람은 진기르/판도라 중에서 서버를 골라야 함 (이름 카드에 적용). 지원조도 출석하기를 눌러야 출석됨
// ============================================================
const teamIds = () => new Set(state.supportTeam.map(Number));
const isTeamUser = (u) => !!u && teamIds().has(Number(u.id));
function excludedBossIds() {
    const ex = partExcludeMap(), ids = new Set();
    partBossGroups().forEach(g => { if (ex[g.key]) g.ids.forEach(id => ids.add(String(id))); });
    return ids;
}
function bossNameExcluded(name) {                              // 보스 이름이 출석률 제외 대상인지 (설정을 저장했으면 저장한 목록, 아니면 기본 제외 이름)
    if (!name) return false;
    if (state.part.configured) return !!(state.part.exclude || {})[tagKey(name)];
    return PART_DEFAULT_EXCLUDE_WORDS.some(w => normName(name).indexOf(w) >= 0);
}
function filterExcluded(data, from, to) {                      // 기간(from~to) 안의 기록에서 제외 보스를 뺌: 기록에 보스 이름이 저장돼 있으면 그 이름으로, 없으면 지금 스케줄 이름으로 판단 (원본은 건드리지 않고 복사)
    const skip = excludedBossIds(), out = {};
    Object.keys(data || {}).forEach(k => {
        const d = k.split('_')[0], rec = data[k];
        if (rec && rec.adhocNoStats) return;                                  // 관리자 임시 출석 체크 중 [통계에 포함하지 않음]으로 연 것
        if (d >= from && d <= to && !(rec && rec.adhocCount)) {            // (통계에 포함한 임시 출석 체크는 이름으로 제외하지 않음)
            const bn = rec && rec.bossName;
            if (bn ? bossNameExcluded(bn) : skip.has(k.split('_').slice(1).join('_'))) return;
        }
        out[k] = data[k];
    });
    return out;
}
function statsInput(data) {                                    // 이번 주 기록에서 제외 보스의 기록을 뺌
    const ws = getWeekStart(), we = new Date(ws);
    we.setDate(ws.getDate() + 6);
    return filterExcluded(data, formatLocalDate(ws), formatLocalDate(we));
}
function teamRulesRefresh() {                                  // 지원조 명단·출석률 설정이 바뀌면 화면의 출석 관련 숫자를 다시 그림
    try { if (typeof updateMyNameDisplay === 'function') updateMyNameDisplay(); } catch (e) { /* 무시 */ }
    try { if (typeof renderAttendanceTable === 'function') renderAttendanceTable(); } catch (e) { /* 무시 */ }
    try { renderMyAtt(); } catch (e) { /* 무시 */ }
    try { const t = $('tab-stats'); if (t && t.classList.contains('active') && typeof loadStats === 'function') loadStats(); } catch (e) { /* 무시 */ }
    if (state.partRaw) partCompute();
}
const SRV_OK = { jingir: 1, pandora: 1 };
function nameServerInfo(name) {                                // 이름 카드의 한 사람: 지원조인지, 진기르/판도라 중 고른 서버가 있는지
    const user = getUsers().find(u => u.name === name);
    if (!user) return null;
    let slotSrv = '';
    try { const sl = (typeof getMyNameSlots === 'function' ? getMyNameSlots() : []).find(x => x.name === name); slotSrv = (sl && sl.server) || ''; } catch (e) { slotSrv = ''; }
    const eff = slotSrv || user.server || 'jingir';
    const tm = isTeamUser(user);
    return { user: user, team: tm, eff: eff, valid: tm || !!SRV_OK[eff] };                  // 지원조는 서버 "지원"이 정상 (고정)
}
function adjustNameCards() {                                   // [내 이름] 카드: 지원조는 서버 "지원" 고정, 그 외는 진기르/판도라만 + 서버를 골라야 출석하기 가능
    const list = $('my-names-quick-list'), area = $('quick-attend-btn-area');
    if (!list || !area || typeof getMyNameSlots !== 'function') return;
    let slots = [];
    try { slots = getMyNameSlots(); } catch (e) { return; }
    if (!slots.length || list.children.length !== slots.length) return;
    const dim = 'flex:1; padding:6px 4px; border-radius:7px; border:1px solid #d0d0d0; background:#f0f0f0; color:#aaaaaa; font-weight:normal; font-size:0.78rem; cursor:pointer;';
    slots.forEach((slot, i) => {
        const info = nameServerInfo(slot.name), card = list.children[i], btn = (list.children[i] && list.children[i].querySelector('[data-attend-btn]')) || area.children[i];          // 출석 버튼은 이름 카드 안에 있음 (예전 구조면 별도 영역)
        if (!info || !card) return;
        const sbtns = Array.from(card.querySelectorAll('button[id^="quick-slot-"]')), keyOf = (b) => b.id.split('-').pop();
        if (info.team) {
            sbtns.forEach(b => {
                if (keyOf(b) === 'support') { b.disabled = true; b.title = '지원조는 서버가 지원으로 고정됩니다'; b.classList.add('quick-server-active'); b.style.cssText = 'flex:1; padding:8px 6px; border-radius:7px; border:2px solid #27ae60; background:#27ae60; color:white; font-weight:bold; font-size:0.9rem; cursor:default;'; }
                else b.style.display = 'none';
            });
            if (slot.server !== 'support') { try { slot.server = 'support'; setMyNames(slots); } catch (e) { /* 무시 */ } }
            const tb = card.querySelector('[data-srv-badge]');                                                   // 서버 표시: "지원 (고정)", 눌러도 변경칸은 열리지 않음
            if (tb) { tb.textContent = '지원 (고정)'; tb.disabled = true; tb.style.background = '#27ae60'; tb.style.cursor = 'default'; tb.title = '지원조는 서버가 지원으로 고정됩니다'; }
            const tbx = card.querySelector('[data-srv-box]'); if (tbx) tbx.style.display = 'none';
            if (!card.querySelector('[data-team-hint]')) { const h = document.createElement('div'); h.setAttribute('data-team-hint', '1'); h.style.cssText = 'font-size:0.74rem; color:#1e8449;'; h.textContent = '지원조는 서버가 지원으로 고정돼요. 출석하기를 눌러야 출석돼요.'; card.appendChild(h); }
            return;
        }
        if (!info.valid) {
            sbtns.forEach(b => { b.classList.remove('quick-server-active'); b.style.cssText = dim; });
            if (btn && btn.hasAttribute('data-quick-name')) { btn.disabled = true; btn.textContent = '⚠️ 서버를 먼저 선택하세요'; btn.style.background = '#e67e22'; btn.style.cursor = 'not-allowed'; }
            const ib = card.querySelector('[data-srv-badge]'), ibx = card.querySelector('[data-srv-box]');         // 서버를 골라야 하면 변경칸을 펼쳐서 바로 고를 수 있게
            if (ib) { ib.textContent = '서버 선택'; ib.style.background = '#e67e22'; }
            if (ibx) ibx.style.display = 'flex';
            if (!card.querySelector('[data-srv-hint]')) { const h = document.createElement('div'); h.setAttribute('data-srv-hint', '1'); h.style.cssText = 'font-size:0.76rem; color:#d35400; font-weight:bold;'; h.textContent = '진기르 / 판도라 중에서 서버를 선택해야 출석할 수 있어요.'; card.appendChild(h); }
        }
        sbtns.forEach(b => { if (keyOf(b) === 'support') b.style.display = 'none'; });                    // 지원조가 아니면 "지원"은 고를 수 없음 (스타일을 되돌린 뒤에 숨겨야 유지됨)
    });
}
// ============================================================
// 📈 출석률은 "그 사람 기준" — 서버를 중간에 바꿔도 다른 사람의 출석률이 흔들리지 않게
//   예전: 분모를 "지금 그 서버의 보스 수"로 잡아서, 한 명이 서버를 옮기면 같은 서버의 다른 사람 출석률까지 떨어졌음
//   지금: 출석한 보스마다 그때의 서버를 함께 저장(boss_attendance/{날짜_보스}/servers/{번호})하고, 사람마다 보스별로 따로 셈
//     · 분자 = 이 사람이 출석한 보스 (담당이 아닌 보스에 간 "쟁참여"도 포함)
//     · 분모 = 이 사람이 출석한 보스 + (그 시각 이 사람의 서버가 담당이거나 담당 지정이 없는 보스 중 출석 안 한 것)
//       → 다른 서버 담당 보스는 내가 가지 않았으면 분모에 넣지 않고, 같은 서버 사람이 갔더라도 내 분모에 넣지 않음
//     · "담당"은 관리자가 서버 배정 화면에서 고른 서버별 출석체크 보스(weekAssignCache) 기준 / 제외한 보스는 calculateStats 래퍼가 이미 뺌
//     · 이 서버에 배정된 보스가 이번 주에 하나도 없으면(아직 배정 전) 모든 보스를 기준으로 함 (예전과 같은 안전장치)
//   보스 시각의 서버: 그 보스에 저장된 서버 → 없으면 직전에 출석한 서버를 이어서 → 한 번도 없으면 처음 출석한 서버 → 기록이 아예 없으면 지금 서버
// ============================================================
const SNAP_SERVERS = { jingir: 1, pandora: 1, support: 1 };      // 출석 기록에 남길 수 있는 서버 (SRV_OK 는 일반 길드원이 고를 수 있는 진기르·판도라뿐이라 지원이 빠져 있음)
function recordServerSnapshot(res, key, userId, user, targetServer, sch) {
    if (!key || !res || typeof res.then !== 'function') return;
    const sv = (user && isTeamUser(user)) ? 'support' : (SNAP_SERVERS[targetServer] ? targetServer : (user ? user.server : ''));
    if (!SNAP_SERVERS[sv]) return;
    res.then(() => db.ref('boss_attendance/' + key + '/bossName').once('value')).then(snap => {
        const up = {};
        up['boss_attendance/' + key + '/servers/' + Number(userId)] = sv;                               // 그때의 서버
        if (!snap.val() && sch && sch.name) { up['boss_attendance/' + key + '/bossName'] = String(sch.name); if (sch.time) up['boss_attendance/' + key + '/bossTime'] = String(sch.time); }      // 보스 이름·시각은 처음 한 번만 (스케줄 이름을 나중에 바꿔도 지난 기록의 이름·제외 여부가 유지되도록, 이미 있으면 덮어쓰지 않음)
        return db.ref().update(up);
    }).catch(e => { try { console.warn('출석한 서버 기록 실패:', e && e.message); } catch (x) { /* 무시 */ } });        // 실패해도 출석 자체에는 영향 없음
}
// ── 서버 배정은 "그 보스가 속한 날짜의 일~토 주" 문서를 읽음 (출석 통계는 항상 수~화 기준 / 배정 문서는 일요일마다 새로 올리므로 한 주에 두 문서가 걸침) ──
function sunKeyOf(dateStr) {                                   // 날짜가 속한 일~토 주의 일요일 (서버 배정 문서 키, boss_schedule_assignments/{일요일})
    const d = new Date(dateStr + 'T00:00:00');
    d.setDate(d.getDate() - d.getDay());
    return formatLocalDate(d);
}
function assignedOf(date, bossId, docs) {                      // 그 날짜·보스의 담당 서버 목록 (배정이 없으면 빈 목록 = 모든 서버 대상, 예전과 같음)
    const key = sunKeyOf(date);
    let doc = docs ? docs[key] : undefined;
    if (doc === undefined && typeof weekAssignCacheKey !== 'undefined' && weekAssignCacheKey === key && typeof weekAssignCache === 'object') doc = weekAssignCache;     // 아직 못 읽었으면 앱이 읽어 둔 이번 주 문서
    const e = doc ? doc[bossId] : null, a = e ? e.assignedServers : null;
    return Array.isArray(a) ? a : (a && typeof a === 'object' ? Object.values(a) : []);
}
function ensureAssignDocs() {                                  // 지난 5주 · 이번 주 · 다음 주 서버 배정 문서를 실시간으로 읽어 둠 (수~화 한 주는 이 중 두 문서에 걸침 / 통계 탭에서 지난 3주를 볼 때도 필요)
    if (!depsOk() || typeof formatLocalDate !== 'function') return;
    const keys = [];
    [-35, -28, -21, -14, -7, 0, 7].forEach(n => { const d = new Date(nowD()); d.setDate(d.getDate() + n); const k = sunKeyOf(formatLocalDate(d)); if (!keys.includes(k)) keys.push(k); });
    Object.keys(state.assignRefs).forEach(k => {
        if (keys.includes(k)) return;
        try { state.assignRefs[k].ref.off('value', state.assignRefs[k].cb); } catch (e) { /* 이미 해제됨 */ }
        delete state.assignRefs[k]; delete state.assignDocs[k];
    });
    keys.forEach(k => {
        if (state.assignRefs[k]) return;
        const ref = db.ref('boss_schedule_assignments/' + k), cb = snap => { state.assignDocs[k] = snap.val() || {}; state.assignVer++; };
        state.assignRefs[k] = { ref: ref, cb: cb };
        ref.on('value', cb);
    });
}
// ── 운영진이 서버를 바꾼 시각 기록: 길드원이 출석하며 서버를 바꾼 것과 똑같이, 바꾼 시각 이후의 보스는 새 서버로 판단 ──
//   hunter_config/serverChanges/{키} = { userId, from, to, at }  (길드원 수정 창 · 지원조 명단 저장 · 이름 변경 창에서 서버가 바뀔 때)
function ensureServerChanges() {
    if (state.serverChOn || !depsOk()) return;
    state.serverChOn = true;
    db.ref('hunter_config/serverChanges').on('value', snap => {
        const v = snap.val() || {}, m = {};
        Object.keys(v).forEach(k => {
            const c = v[k], ms = c ? Date.parse(c.at) : NaN;
            if (!c || isNaN(ms) || !SNAP_SERVERS[c.to]) return;
            (m[String(c.userId)] = m[String(c.userId)] || []).push({ ms: ms, from: SNAP_SERVERS[c.from] ? c.from : '', to: c.to });
        });
        Object.keys(m).forEach(k => m[k].sort((a, b) => a.ms - b.ms));
        state.serverChanges = m;
        state.assignVer++;                                                                       // 기록이 바뀌면 출석률을 쓰는 화면을 다시 계산
    });
}
function addServerLog(updates, user, to) {                     // 서버가 실제로 바뀔 때만, 같은 쓰기에 기록을 함께 넣음
    if (!user || !SNAP_SERVERS[to] || to === user.server) return;
    updates['hunter_config/serverChanges/' + Number(user.id) + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)] = { userId: Number(user.id), from: user.server || '', to: to, at: nowIso() };
}

function afterAssignChange() {                                 // 서버 배정이 바뀌거나 늦게 도착하면 출석률을 쓰는 화면을 다시 계산
    try { if (state.partRaw) partCompute(); } catch (e) { /* 무시 */ }
    try { const t = $('tab-stats'); if (t && t.classList.contains('active') && typeof loadStats === 'function') loadStats(); } catch (e) { /* 무시 */ }
    try { if (myAtt.data) renderMyAtt(); } catch (e) { /* 무시 */ }
}
function buildRecs(data, from, to, docs, grpOf) {              // 기간 안의 출석 기록을 시각 순으로 (보스별 그 날짜의 담당 서버 · 서버 기록 포함)
    const timeOf = (bossId, rec) => { if (rec && rec.bossTime) return String(rec.bossTime); const sc = (typeof schedules !== 'undefined' && Array.isArray(schedules)) ? schedules.find(x => x.id === bossId) : null; return sc && sc.time ? String(sc.time) : '99:99'; };
    const recs = [], nowMs = nowD().getTime(), todayStr = ymd(nowD());
    Object.keys(data || {}).forEach(key => {
        const date = key.split('_')[0], bossId = key.split('_').slice(1).join('_'), rec = data[key] || {}, att = rec.attendees || {};
        if (date < from || date > to || !Object.keys(att).length) return;                       // 기간 안에 출석 기록이 있는 보스만
        if (rec.adhocNoStats) return;                                                              // 통계에 포함하지 않은 임시 출석 체크
        const scX = (typeof schedules !== 'undefined' && Array.isArray(schedules)) ? schedules.find(x => x.id === bossId) : null, attendAfter = scX && Number(scX.attendAfter) >= 0 ? Math.floor(Number(scX.attendAfter)) : 0;       // 이 보스의 출석 마감(시작 몇 분 뒤까지)
        const tm = timeOf(bossId, rec), unknownTime = tm === '99:99', startMs = new Date(date + 'T00:00:00').setHours(unknownTime ? 12 : Number(tm.slice(0, 2)), unknownTime ? 0 : Number(tm.slice(3, 5)), 0, 0);
        if (unknownTime) { if (date > todayStr) return; }                                       // 시각을 모르는 기록은 미래 날짜만 제외
        else if (nowMs < startMs + (1 + attendAfter) * 60000) return;                           // 아직 출석이 열려 있는 보스(보스별 마감 = 시작 시각 + 마감 분의 그 분이 끝날 때까지)는 계산하지 않음 — 먼저 누른 사람만 있고 나머지가 불참으로 셈되는 일을 막음
        recs.push({ ms: startMs, key: key, date: date, bossId: bossId, time: date + ' ' + timeOf(bossId, rec), att: att, srv: rec.servers || {}, assigned: assignedOf(date, bossId, docs), grp: grpOf(date) });
    });
    return recs.sort((a, b) => a.time.localeCompare(b.time) || a.key.localeCompare(b.key));
}
function personRatesCore(recs, us, ts) {                       // 사람마다 보스별로 따로 셈 → { 번호: { present, absent, total } }
    const out = {};
    (us || []).forEach(u => {
        const uid = String(u.id), fallback = (ts && ts.has(Number(u.id))) ? 'support' : (u.server || '');
        const snaps = recs.map(r => { const v = r.srv[uid] !== undefined ? r.srv[uid] : r.srv[u.id]; return SNAP_SERVERS[v] ? v : ''; });
        const evs = (state.serverChanges && state.serverChanges[uid]) || [];                      // 운영진이 이 사람의 서버를 바꾼 기록 (시각 순)
        const firstIdx = snaps.findIndex(Boolean), first = firstIdx >= 0 ? snaps[firstIdx] : '';
        let last = null;                                                                          // 직전에 출석한 서버 { sv, ms }
        const duty = recs.map((r, i) => {                                                         // 보스마다 "그 시각 내 서버 담당(또는 담당 지정 없음)"인지
            let sv;
            if (snaps[i]) { sv = snaps[i]; last = { sv: sv, ms: r.ms }; }                         // 그 보스에 출석하며 저장된 서버
            else {
                let best = last;                                                                  // 직전 출석 서버와, 그 보스 시각 이전에 운영진이 바꾼 서버 중 더 나중 것
                evs.forEach(e => { if (e.ms <= r.ms && (!best || e.ms >= best.ms)) best = { sv: e.to, ms: e.ms }; });
                if (best) sv = best.sv;
                else {                                                                            // 이전 기록이 전혀 없으면: 가장 이른 사건이 운영진의 변경이면 그 "바꾸기 전 서버", 아니면 처음 출석한 서버, 그것도 없으면 지금 서버
                    const nx = evs.find(e => e.ms > r.ms), fm = firstIdx >= 0 ? recs[firstIdx].ms : Infinity;
                    sv = (nx && nx.ms <= fm && SNAP_SERVERS[nx.from]) ? nx.from : (first || fallback);
                }
            }
            return r.assigned.length === 0 || r.assigned.includes(sv);
        });
        const none = {};                                                                         // 한 주(수~화) 안에서 이 서버에 배정된 보스가 하나도 없으면(아직 배정 전) 그 주는 모든 보스를 기준으로 함 (예전과 같은 안전장치)
        recs.forEach((r, i) => { const g = r.grp || ''; none[g] = (none[g] === undefined) ? !duty[i] : (none[g] && !duty[i]); });
        let present = 0, absent = 0, total = 0;
        const wk = {};                                                                           // 주(수~화)별 출석 횟수 (분배 창의 "사람별 주차 내역"용)
        recs.forEach((r, i) => {
            const raw = r.att[uid] !== undefined ? r.att[uid] : r.att[u.id], status = normalizeStatus(raw), g = r.grp || '', w = wk[g] || (wk[g] = { present: 0, total: 0 });
            if (status === 'present' || status === 'late') { present++; total++; w.present++; w.total++; }               // 출석한 보스는 담당이 아니어도(쟁참여) 분자·분모에 모두 포함
            else if (none[g] || duty[i]) { absent++; total++; w.total++; }                                              // 출석 안 한 보스는 내 서버 담당일 때만 분모에 포함
        });
        out[uid] = { present: present, absent: absent, total: total, weeks: wk };
    });
    return out;
}
function applyPersonRates(res, data, us, ts) {                 // 이번 주(수~화)의 출석률을 "그 사람 기준"으로 다시 계산해서 통계 결과에 덮어씀
    if (!res || !res.userStats || typeof getWeekStart !== 'function' || typeof formatLocalDate !== 'function') return;
    const ws = getWeekStart(), we = new Date(ws);
    we.setDate(ws.getDate() + 6);
    const recs = buildRecs(data, formatLocalDate(ws), formatLocalDate(we), state.assignDocs, () => 'w'), r = personRatesCore(recs, us, ts);
    (us || []).forEach(u => {
        const st = res.userStats[String(u.id)], x = r[String(u.id)];
        if (!st || !x) return;
        st.present = x.present; st.absent = x.absent; st.total = x.total; st.serverTotal = x.total;
        st.rate = x.total > 0 ? (x.present / x.total * 100).toFixed(1) : '0.0';
    });
}

// ============================================================
// ⭐ [내 이름 설정] 창의 서버 버튼: "지원"은 지원조만 · 지원조는 "지원"으로 고정 (이름을 입력하면 바로 바뀜)
// ============================================================
const MYNAME_SRV_COLORS = { jingir: '#3498db', pandora: '#9b59b6', support: '#27ae60' };
function myNameSlotUser(slotIdx) {                             // 그 슬롯에 적힌 이름의 길드원 (명단에 없으면 null)
    const inp = document.querySelector('.my-name-slot-input[data-slot="' + slotIdx + '"]'), name = inp ? inp.value.trim() : '';
    return name ? (getUsers().find(x => x.name === name) || null) : null;
}
function myNameSlotIsTeam(slotIdx) { const u = myNameSlotUser(slotIdx); return !!(u && isTeamUser(u)); }
function setMyNameBtn(btn, on) {
    const c = MYNAME_SRV_COLORS[btn.getAttribute('data-server')] || '#666';
    btn.classList.toggle('active-server', !!on);
    btn.style.background = on ? c : 'white';
    btn.style.color = on ? 'white' : c;
}
function applyMyNameServerRule() {
    document.querySelectorAll('.my-name-slot-input').forEach(inp => {
        const i = inp.getAttribute('data-slot'), team = myNameSlotIsTeam(i);
        const btns = Array.from(document.querySelectorAll('.my-server-btn[data-slot="' + i + '"]'));
        if (!btns.length) return;
        const row = btns[0].parentNode, hint = row ? row.querySelector('span[style*="italic"]') : null;
        let cleared = false;
        btns.forEach(b => {
            const sv = b.getAttribute('data-server');
            b.style.display = (team ? sv === 'support' : sv !== 'support') ? '' : 'none';             // 지원조는 "지원"만, 그 외는 "진기르·판도라"만 보임
            if (team) { setMyNameBtn(b, sv === 'support'); if (sv === 'support') b.dataset.forced = '1'; }       // 지원조는 지원으로 고정 (규칙이 고정한 것이라 표시해 둠)
            else if (sv === 'support' && b.classList.contains('active-server')) { setMyNameBtn(b, false); cleared = !b.dataset.forced; delete b.dataset.forced; }   // 지원조가 아니면 지원 선택을 해제 — 안내는 옛 데이터에 남은 지원 선택일 때만
        });
        if (hint) hint.style.display = (team || btns.some(b => b.classList.contains('active-server'))) ? 'none' : '';
        let note = row ? row.querySelector('[data-srv-note]') : null;
        if (!note && row) { note = document.createElement('span'); note.setAttribute('data-srv-note', '1'); row.appendChild(note); }
        if (!note) return;
        if (team) { note.style.cssText = 'font-size:0.76rem; color:#1e8449; font-weight:bold;'; note.textContent = '🤝 지원조는 서버가 지원으로 고정돼요'; }
        else if (cleared) { note.style.cssText = 'font-size:0.76rem; color:#d35400; font-weight:bold;'; note.textContent = '지원은 지원조만 쓸 수 있어요. 진기르 / 판도라 중에서 골라 주세요'; }
        else if (!btns.some(b => b.classList.contains('active-server') && b.style.display !== 'none')) { note.textContent = ''; }
        else if (note.textContent && !team) { note.textContent = ''; }
    });
}
function setupMyNameModalRules() {
    document.querySelectorAll('.my-name-slot-input').forEach(inp => inp.addEventListener('input', () => { try { applyMyNameServerRule(); } catch (e) { /* 무시 */ } }));      // 이름을 쓰는 대로 서버 버튼이 바뀜
    applyMyNameServerRule();
}

// ============================================================
// 🗓️ [내 이름]에서 서버를 바꾸면, 출석 탭 위쪽의 "이번 주 서버 스케줄" 이미지와 오늘 스케줄도 그 서버로 같이 바뀜
//   (서버 스케줄 이미지의 탭을 직접 누를 때는 앱이 이미 오늘 스케줄까지 맞춰 주는데, [내 이름] 카드의 서버 버튼은 오늘 스케줄만 바꿨음)
// ============================================================
function syncScheduleViewToServer(sv) {
    if (!SNAP_SERVERS[sv]) return;                                                       // 진기르 · 판도라 · 지원만
    if (typeof switchScheduleImageServer === 'function' && typeof currentScheduleImageServer !== 'undefined') {
        if (currentScheduleImageServer !== sv) switchScheduleImageServer(sv);             // 이미지 탭 전환 + 오늘 스케줄 동기화 (선택한 서버 이미지만 내려받음)
    } else if (window._viewServer !== sv && typeof renderTodaySchedules === 'function') {
        window._viewServer = sv;
        renderTodaySchedules();
    }
    if (window._viewServer !== sv && typeof renderTodaySchedules === 'function') { window._viewServer = sv; renderTodaySchedules(); }
}

// ── 스케줄을 지우거나 이름을 바꿔도 지난 출석률이 달라지지 않게: 그 전에 기존 출석 기록에 보스 이름·시각을 채워 둠 ──
async function backfillBossName(sch) {                         // 그 스케줄(번호)의 출석 기록 중 이름이 없는 것에 이름·시각을 저장
    if (!sch || !sch.id || !sch.name) return 0;
    const raw = (await db.ref('boss_attendance').once('value')).val() || {}, up = {};
    let n = 0;
    Object.keys(raw).forEach(k => {
        if (k.split('_').slice(1).join('_') !== String(sch.id)) return;
        const rec = raw[k] || {};
        if (!rec.bossName) { up['boss_attendance/' + k + '/bossName'] = String(sch.name); n++; }
        if (!rec.bossTime && sch.time) up['boss_attendance/' + k + '/bossTime'] = String(sch.time);
    });
    if (Object.keys(up).length) await db.ref().update(up);
    return n;
}

// ── 통계 탭: 이번 주 + 지난 3주 (모두 볼 수 있음) ──
const STATS_WEEKS = 4;                                           // 이번 주 포함 4주
function calcCurrentStats(data) {                                // 통계 탭에서 지난 주를 보고 있어도, 내 출석·입찰·분배는 항상 이번 주로 계산
    state.statsForceCur = true;
    try { return calculateStats(data); } finally { state.statsForceCur = false; }
}
function statsWeekRange(off) {
    const ws = getWeekStart(), st = new Date(ws), en = new Date(ws);
    st.setDate(ws.getDate() - 7 * off); en.setDate(st.getDate() + 6);
    return '수 ' + md(st) + ' ~ 화 ' + md(en);
}
function updateStatsWeekUi() {
    const sel = $('stats-week-select');
    if (!isAdmin && (state.statsPeriod || state.statsCustomOpen)) { state.statsPeriod = null; state.statsCustomOpen = false; }      // 관리자가 아니면 기간 보기는 없음
    if (sel) {
        const has = sel.querySelector('option[value="custom"]');
        if (isAdmin && !has) { const o = document.createElement('option'); o.value = 'custom'; o.textContent = '✏️ 기간 직접 설정 (관리자)'; sel.appendChild(o); }
        else if (!isAdmin && has) has.remove();
        const want = (state.statsPeriod || state.statsCustomOpen) ? 'custom' : String(state.statsOff);
        if (sel.value !== want) sel.value = want;
    }
    const pb = $('stats-period-box');
    if (pb) pb.style.display = (isAdmin && (state.statsPeriod || state.statsCustomOpen)) ? 'flex' : 'none';
    const sp = document.querySelector('#tab-stats h2 span');
    if (sp) sp.textContent = state.statsPeriod ? '(' + state.statsPeriod.label + ')' : '(' + (state.statsOff === 0 ? '이번 주 ' : state.statsOff === 1 ? '지난 주 ' : state.statsOff + '주 전 ') + statsWeekRange(state.statsOff) + ')';
}
function statsSetWeek(v) {                                       // 주 선택: 다시 계산해서 화면을 바꿈 ("기간 직접 설정"은 관리자만)
    if (v === 'custom') {
        if (!isAdmin) { updateStatsWeekUi(); return; }
        state.statsCustomOpen = true;
        const f = $('stats-period-from'), t = $('stats-period-to');
        if (f && !f.value) { const ws = getWeekStart(), a = new Date(ws); a.setDate(ws.getDate() - 21); const z = new Date(ws); z.setDate(ws.getDate() + 6); f.value = ymd(a); if (t) t.value = ymd(z); }          // 처음 열면 이번 주를 포함한 4주를 채워 둠
        updateStatsWeekUi();
        return;
    }
    const had = !!state.statsPeriod;
    state.statsPToken = (state.statsPToken || 0) + 1; state.statsPeriod = null; state.statsCustomOpen = false;
    state.statsOff = Math.max(0, Math.min(STATS_WEEKS - 1, Number(v) || 0));
    updateStatsWeekUi();
    if (typeof loadStats === 'function') loadStats();
}
async function statsApplyPeriod() {                              // [적용]: 시작일이 속한 주부터 종료일이 속한 주(수~화)까지의 평균 출석률 (관리자 전용)
    if (!isAdmin) return;
    const msg = $('stats-period-msg'), say = (t, bad) => { if (msg) { msg.textContent = t || ''; msg.style.color = bad ? '#c0392b' : '#7f8c8d'; } };
    const a = $('stats-period-from') ? $('stats-period-from').value : '', b = $('stats-period-to') ? $('stats-period-to').value : '';
    if (!a || !b) { say('시작일과 종료일을 모두 입력해 주세요.', true); return; }
    if (a > b) { say('시작일이 종료일보다 늦습니다.', true); return; }
    const key = 'custom|' + a + '|' + b, weeks = periodWeeks(key);
    if (!weeks.length) { say('기간이 올바르지 않습니다.', true); return; }
    if (weeks.length > 53) { say('기간이 너무 깁니다. (최대 53주, 약 1년)', true); return; }
    const token = state.statsPToken = (state.statsPToken || 0) + 1;
    say('불러오는 중…');
    try {
        const keys = [], docs = {}, to = weeks[weeks.length - 1].end;
        for (let d = new Date(weeks[0].s); ymd(d) <= to; d.setDate(d.getDate() + 1)) { const k = sunKeyOf(ymd(d)); if (!keys.includes(k)) keys.push(k); }
        await Promise.all(keys.map(async k => { docs[k] = (await db.ref('boss_schedule_assignments/' + k).once('value')).val() || {}; }));        // 그 기간이 걸치는 일~토 주의 서버 배정 (분배 정산과 같은 방식)
        if (token !== state.statsPToken || !isAdmin) return;
        const label = '직접 설정 수 ' + md(weeks[0].s) + ' ~ 화 ' + md(weeks[weeks.length - 1].e) + ' · ' + weeks.length + '주';
        state.statsPeriod = { key: key, from: weeks[0].start, to: to, weeks: weeks.map(w => ({ start: w.start, end: w.end })), docs: docs, label: label, unfinished: !periodDone(key) };
        state.statsOff = 0; state.statsCustomOpen = true;
        updateStatsWeekUi();
        say(label.replace('직접 설정 ', '') + (state.statsPeriod.unfinished ? ' (끝나지 않은 주가 있어요)' : '') + ' — 주별 출석률을 더해 주 수로 나눈 평균', false);
        if (typeof loadStats === 'function') loadStats();
    } catch (e) {
        if (token === state.statsPToken) say('❌ 불러오지 못했습니다: ' + (e && e.message ? e.message : '알 수 없는 오류'), true);
    }
}
function applyPeriodStats(res, data, us, ts, sp) {                // 관리자가 고른 기간: 주마다 구한 출석률(%)의 평균 (분배 정산과 같은 계산)
    const raw = filterExcluded(data, sp.from, sp.to);
    const recs = buildRecs(raw, sp.from, sp.to, sp.docs, (date) => ymd(getWeekStart(new Date(date + 'T00:00:00'))));
    const grp = {}, perWeek = {}, detail = {};
    recs.forEach(x => { (grp[x.grp] = grp[x.grp] || []).push(x); });
    Object.keys(grp).forEach(g => { perWeek[g] = personRatesCore(grp[g], us, ts); });
    (us || []).forEach(u => {
        const uid = String(u.id), st = res.userStats[uid];
        if (!st) return;
        const wk = {};
        let present = 0, total = 0, sum = 0, n = 0;
        Object.keys(perWeek).sort().forEach(g => { const x = perWeek[g][uid]; if (!x || !x.total) return; const rt = x.present / x.total * 100; wk[g] = { present: x.present, total: x.total, rate: rt }; present += x.present; total += x.total; sum += rt; n++; });
        st.present = present; st.absent = total - present; st.total = total; st.serverTotal = total;
        st.rate = (n ? sum / n : 0).toFixed(1);
        detail[st.userName] = { weeks: wk, weeksUsed: n, rate: n ? sum / n : 0 };
    });
    const m = {};
    ['jingir', 'pandora', 'support'].forEach(sv => { m[sv] = recs.filter(x => x.assigned.length === 0 || x.assigned.includes(sv)).length; });
    res.totalSchedules = recs.length; res.serverTotalMap = m;
    res.periodMeta = { label: sp.label, weekMeta: sp.weeks, unfinished: sp.unfinished };
    res.periodDetail = detail;
}
function renderPeriodDetail(stats) {                              // 표 아래에 접어 둔 "사람별 주차 내역" (분배 정산 창과 같은 모양) + 제목 표시
    const tb = $('stats-tbody'), card = tb ? tb.closest('.card') : null, m = stats && stats.periodMeta;
    const spans = document.querySelectorAll('#tab-stats h2 span'), sp2 = spans[1];
    let box = $('stats-period-detail');
    if (sp2 && sp2.dataset.orig === undefined) sp2.dataset.orig = sp2.textContent;
    if (!m || !isAdmin) {
        if (box) box.remove();
        if (sp2 && sp2.dataset.orig !== undefined) sp2.textContent = sp2.dataset.orig;
        return;
    }
    if (spans[0]) spans[0].textContent = '(' + m.label + ')';
    if (sp2) sp2.textContent = '(선택한 기간 평균 출석률, 총 출석 횟수 기준)';
    if (!card) return;
    const r1 = (x) => Math.round(Number(x) * 10) / 10;
    const names = Array.from(tb.querySelectorAll('tr')).map(tr => tr.children[1] ? tr.children[1].textContent.trim() : '').filter(Boolean);
    const lines = names.map(nm => {
        const d = (stats.periodDetail || {})[nm];
        if (!d) return '';
        const parts = m.weekMeta.map(w => { const c = d.weeks[w.start]; return c && c.total ? md(new Date(w.start + 'T00:00:00')) + '주 ' + r1(c.rate) + '% (' + c.present + '/' + c.total + ')' : ''; }).filter(Boolean).join(' · ');
        return '<div><b style="color:#2c3e50;">' + esc(nm) + '</b> ' + (d.weeksUsed ? r1(d.rate) + '% <span style="color:#95a5a6;">(' + d.weeksUsed + '주 평균)</span> <span style="color:#95a5a6;">— ' + parts + '</span>' : '<span style="color:#95a5a6;">기간 안에 대상 보스 기록이 없어요</span>') + '</div>';
    }).join('');
    if (!box) { box = document.createElement('div'); box.id = 'stats-period-detail'; card.appendChild(box); }
    box.innerHTML = '<details style="margin-top:10px; font-size:0.82rem; color:#7f8c8d;"><summary style="cursor:pointer; font-weight:bold;">📊 사람별 주차 내역 보기 (왜 이 출석률인지)</summary><div style="margin-top:6px; max-height:320px; overflow-y:auto; line-height:1.75;">' + (lines || '표시할 길드원이 없어요') + '</div></details>';
}
function initStatsWeek() {
    const tab = $('tab-stats'), card = tab ? tab.querySelector('.card') : null;
    if (!card || $('stats-week-select') || typeof getWeekStart !== 'function') return;
    const box = document.createElement('div');
    box.style.cssText = 'display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin:8px 0 2px;';
    let opts = '';
    for (let i = 0; i < STATS_WEEKS; i++) opts += '<option value="' + i + '">' + (i === 0 ? '이번 주' : i === 1 ? '지난 주' : i + '주 전') + ' (' + statsWeekRange(i) + ')</option>';
    box.innerHTML = '<span style="font-size:0.84rem; font-weight:bold; color:#555;">📅 주 선택</span><select id="stats-week-select" onchange="Settle.statsSetWeek(this.value)" style="width:auto; margin:0; padding:6px 8px; border:1.5px solid #5d6d7e; border-radius:6px; font-size:0.84rem;">' + opts + '</select><span style="font-size:0.74rem; color:#95a5a6;">지난 3주까지 볼 수 있어요</span>';
    const pbox = document.createElement('div');                    // 관리자 전용: 기간 직접 설정
    pbox.id = 'stats-period-box';
    pbox.style.cssText = 'display:none; align-items:center; gap:6px; flex-wrap:wrap; margin:4px 0 2px; font-size:0.82rem; color:#555;';
    pbox.innerHTML = '<span>시작일</span><input type="date" id="stats-period-from" style="width:auto; margin:0; padding:5px 7px; border:1.5px solid #5d6d7e; border-radius:6px; font-size:0.82rem;"><span>종료일</span><input type="date" id="stats-period-to" style="width:auto; margin:0; padding:5px 7px; border:1.5px solid #5d6d7e; border-radius:6px; font-size:0.82rem;"><button type="button" onclick="Settle.statsApplyPeriod()" style="padding:6px 12px; border:none; border-radius:6px; background:#5d6d7e; color:white; font-weight:bold; cursor:pointer; font-size:0.82rem;">적용</button><span id="stats-period-msg" style="font-size:0.76rem; color:#7f8c8d;">시작일이 속한 주부터 종료일이 속한 주까지(수~화) 모두 포함해요 · 최대 53주</span>';
    const head = card.firstElementChild;                           // 제목 줄 바로 아래
    if (head && head.nextSibling) { card.insertBefore(box, head.nextSibling); card.insertBefore(pbox, box.nextSibling); } else { card.appendChild(box); card.appendChild(pbox); }
    let was = tab.classList.contains('active');
    new MutationObserver(() => {                                   // 통계 탭을 새로 열 때마다 이번 주부터 보여 줌
        const now = tab.classList.contains('active');
        if (now && !was) { const had = state.statsOff > 0 || !!state.statsPeriod; state.statsOff = 0; state.statsPeriod = null; state.statsCustomOpen = false; state.statsPToken = (state.statsPToken || 0) + 1; updateStatsWeekUi(); if (had && typeof loadStats === 'function') loadStats(); }          // 지난 주를 보다가 나갔다 오면 이번 주로 되돌리고 표도 다시 계산 (표시와 숫자가 어긋나지 않게)
        was = now;
    }).observe(tab, { attributes: true, attributeFilter: ['class'] });
    updateStatsWeekUi();
}

function installTeamRules() {                                  // app.js 의 함수를 손대지 않고, 같은 이름으로 감싸서 규칙을 끼워 넣음 (한 번만)
    const wrap = (name, make) => { const f = window[name]; if (typeof f === 'function' && !f.__settle) { const w = make(f); w.__settle = true; window[name] = w; } };
    wrap('calculateStats', (orig) => function (data) {
        const tabS = $('tab-stats'), off = (!state.statsForceCur && state.statsOff > 0 && tabS && tabS.classList.contains('active')) ? state.statsOff : 0;     // 통계 탭이 열려 있고 지난 주를 골랐을 때만
        const ogWs = window.getWeekStart;
        if (off) window.getWeekStart = function (d) { const r = ogWs.apply(this, arguments); if (!d) r.setDate(r.getDate() - 7 * off); return r; };       // 이 계산 동안만 "이번 주"의 시작을 n주 앞으로
        try {
        let d = data;
        try { d = statsInput(data); } catch (e) { d = data; }
        const saved = (typeof users !== 'undefined' && Array.isArray(users)) ? users : null, ts = teamIds();
        let swapped = false;
        if (saved && ts.size && saved.some(u => ts.has(Number(u.id)) && u.server !== 'support')) {      // 지원조는 데이터의 서버가 달라도 지원으로 계산
            users = saved.map(u => (ts.has(Number(u.id)) && u.server !== 'support') ? Object.assign({}, u, { server: 'support' }) : u);
            swapped = true;
        }
        let res;
        try { res = orig.call(this, d); } finally { if (swapped) users = saved; }
        try { applyPersonRates(res, d, saved || getUsers(), ts); } catch (e) { /* 계산이 실패하면 앱의 원래 값을 그대로 씀 */ }
        const spx = state.statsPeriod;
        if (spx && isAdmin && !state.statsForceCur && tabS && tabS.classList.contains('active') && res) {           // 관리자가 기간을 골랐을 때만: 그 기간의 주별 출석률 평균으로 덮어씀
            try { applyPeriodStats(res, data, saved || getUsers(), ts, spx); } catch (e) { console.error('통계 기간 계산 실패', e); }
        }
        if (off && res) {                                                                          // 지난 주: 위쪽 "총 출석 횟수"도 그 주 기록과 그 주의 서버 배정으로 다시 셈 (앱 원래 값은 이번 주 배정 기준)
            try {
                const wsx = getWeekStart(), wex = new Date(wsx);
                wex.setDate(wsx.getDate() + 6);
                const rr = buildRecs(d, formatLocalDate(wsx), formatLocalDate(wex), state.assignDocs, () => 'w'), m = {};
                ['jingir', 'pandora', 'support'].forEach(sv => { m[sv] = rr.filter(x => x.assigned.length === 0 || x.assigned.includes(sv)).length; });
                res.totalSchedules = rr.length; res.serverTotalMap = m;
            } catch (e) { /* 무시 */ }
        }
        return res;
        } finally { if (off) window.getWeekStart = ogWs; }
    });
    wrap('renderStats', (orig) => function (stats) { const r = orig.apply(this, arguments); try { renderPeriodDetail(stats); } catch (e) { /* 무시 */ } return r; });
    wrap('applyMode', (orig) => function () { const r = orig.apply(this, arguments); try { updateStatsWeekUi(); } catch (e) { /* 무시 */ } return r; });
    wrap('updateMyNameDisplay', (orig) => function () { const r = orig.apply(this, arguments); try { adjustNameCards(); } catch (e) { /* 무시 */ } try { addRelicButtons(); } catch (e) { /* 무시 */ } return r; });
    wrap('selectQuickServer', (orig) => function (name, serverKey, slotId) {
        const r = orig.apply(this, arguments);
        try { syncScheduleViewToServer(serverKey); } catch (e) { /* 무시 */ }                  // 오늘 스케줄뿐 아니라 위의 "이번 주 서버 스케줄" 이미지도 같은 서버로
        return r;
    });
    wrap('deleteSchedule', (orig) => function (id) {                                                                  // 스케줄 삭제: 출석 기록은 남으므로, 지우기 전에 기록마다 보스 이름을 저장해 출석률 제외 설정이 유지되게 함
        const sch = (typeof schedules !== 'undefined' && Array.isArray(schedules)) ? schedules.find(x => x.id === id) : null;
        if (!sch) return orig.apply(this, arguments);
        if (!confirm('정말 삭제하시겠습니까?\n\n이 스케줄("' + sch.name + '")의 출석 기록은 지워지지 않고 남습니다.\n삭제하기 전에 기록마다 보스 이름을 저장해서, 출석률에서 뺀 보스는 삭제한 뒤에도 계속 빠지고 지난 출석률도 그대로 유지됩니다.')) return;
        return backfillBossName(sch).then(() => db.ref('boss_schedules/' + id).remove()).then(() => { alert('삭제되었습니다!'); })
            .catch(e => { alert('❌ 출석 기록에 보스 이름을 저장하지 못해서 삭제를 중단했습니다.\n(지난 출석률이 바뀌는 것을 막기 위해서입니다) ' + (e && e.message ? e.message : '')); });
    });
    wrap('saveSchedule', (orig) => function () {                                                                      // 스케줄 수정에서 이름·시간을 바꾸면, 바꾸기 전에 기존 기록에 옛 이름을 남김
        const idEl = $('schedule-id'), editingId = idEl ? idEl.value : '';
        const old = editingId && typeof schedules !== 'undefined' ? schedules.find(x => x.id === editingId) : null;
        const nm = $('schedule-name') ? $('schedule-name').value.trim() : '', tm = $('schedule-time') ? $('schedule-time').value : '';
        if (old && nm && tm && (old.name !== nm || old.time !== tm)) {
            const self = this, args = arguments;
            backfillBossName(old).then(() => orig.apply(self, args)).catch(e => { alert('❌ 기존 출석 기록에 보스 이름을 저장하지 못해서 수정을 중단했습니다.\n(지난 출석률이 바뀌는 것을 막기 위해서입니다) ' + (e && e.message ? e.message : '')); });
            return;
        }
        return orig.apply(this, arguments);
    });
    wrap('populateAssignWeekSelect', (orig) => function () {                                                          // 서버 배정 화면: 지난 8주까지 고칠 수 있게 (월 정산 전에 지난 배정을 바로잡을 수 있도록)
        orig.apply(this, arguments);
        const sel = $('assign-week-select');
        if (!sel || typeof getWeekStartSun !== 'function') return;
        const thisW = getWeekStartSun(new Date());
        sel.innerHTML = '';
        for (let i = -8; i <= 4; i++) {
            const st = new Date(thisW); st.setDate(thisW.getDate() + i * 7);
            const en = new Date(st); en.setDate(st.getDate() + 6);
            let label = formatMD(st) + ' ~ ' + formatMD(en);
            if (i === 0) label = '이번 주 (' + label + ')'; else if (i === -1) label = '지난 주 (' + label + ')'; else if (i === 1) label = '다음 주 (' + label + ')'; else if (i < -1) label = (-i) + '주 전 (' + label + ')';
            const opt = document.createElement('option');
            opt.value = formatDate2(st); opt.textContent = label;
            if (i === 0) opt.selected = true;
            sel.appendChild(opt);
        }
        if (typeof currentAssignWeek !== 'undefined') currentAssignWeek = sel.value;
    });
    wrap('showMyNameModal', (orig) => function () { const r = orig.apply(this, arguments); try { setupMyNameModalRules(); } catch (e) { /* 무시 */ } return r; });
    wrap('saveMyNames', (orig) => function () {
        try { applyMyNameServerRule(); } catch (e) { /* 무시 */ }
        const was = (typeof getMyServer === 'function') ? getMyServer() : '';
        const r = orig.apply(this, arguments);
        try { const now = getMyServer(); if (now && now !== was) syncScheduleViewToServer(now); } catch (e) { /* 무시 */ }      // 첫 번째 이름의 서버가 바뀐 경우에만 (그대로 저장하면 보던 화면 유지)
        return r;
    });
    wrap('selectMyServer', (orig) => function (slotIdx, serverKey) { if (serverKey === 'support' && !myNameSlotIsTeam(slotIdx)) return; return orig.apply(this, arguments); });       // 지원조가 아니면 지원을 고를 수 없음
    wrap('quickAttendanceByName', (orig) => function (name, slotId) {
        const info = nameServerInfo(name);
        if (info && !info.valid) { alert('진기르 또는 판도라 서버를 먼저 선택하세요. (지원은 지원조만 쓸 수 있어요)'); return; }
        return orig.apply(this, arguments);
    });
    wrap('updateAttendance', (orig) => function (userId, requestedStatus, targetServer) {
        const u = getUsers().find(x => Number(x.id) === Number(userId));
        if (u && requestedStatus === 'present' && !isAdmin) {
            if (targetServer === 'support' && !isTeamUser(u)) { alert('진기르 또는 판도라 서버를 먼저 선택하세요. (지원은 지원조만 쓸 수 있어요)'); return null; }
        }
        let key = '';
        try { if (typeof currentScheduleId !== 'undefined' && currentScheduleId) key = ((typeof currentScheduleDate !== 'undefined' && currentScheduleDate) ? currentScheduleDate : formatLocalDate(new Date())) + '_' + currentScheduleId; } catch (e) { key = ''; }
        let sch = null;
        try { sch = (typeof schedules !== 'undefined' && typeof currentScheduleId !== 'undefined') ? (schedules.find(x => x.id === currentScheduleId) || null) : null; } catch (e) { sch = null; }
        const res = orig.apply(this, arguments);
        try { recordServerSnapshot(res, key, userId, u, targetServer, sch); } catch (e) { /* 무시 */ }
        return res;
    });
}
// ============================================================
// 📖 성물 — [내 이름] 카드의 [📖 성물] 버튼: 본인이 직접 보유한 성물을 체크
//   관리자가 길드원 명단에서 쓰던 "성물 관리" 창(showRelicModal / saveRelics)을 그대로 열어 줌 (저장: boss_attendance_users/{번호}/missingRelics)
//   · [내 이름]에 등록한 이름(본인 캐릭터)에만 나타나고, 카드가 다시 그려질 때마다 한 번씩 붙음
// ============================================================
function addRelicButtons() {
    const list = $('my-names-quick-list');
    if (!list || typeof getMyNameSlots !== 'function') return;
    let slots = [];
    try { slots = getMyNameSlots(); } catch (e) { return; }
    if (!slots.length || list.children.length !== slots.length) return;
    slots.forEach((slot, i) => {
        const card = list.children[i];
        if (!card || card.querySelector('[data-relic-btn]')) return;
        const rm = card.querySelector('button[onclick^="removeMyName"]');                       // 이름 줄 오른쪽의 [해제] 버튼 — 그 옆에 나란히 둠
        if (!rm || !rm.parentNode) return;
        const box = document.createElement('span'), b = document.createElement('button');
        box.style.cssText = 'display:flex; align-items:center; gap:6px; flex-shrink:0; margin-left:auto;';          // 자리가 모자라면 이름 줄 아래로 내려가서 오른쪽에 붙음
        b.type = 'button';
        b.setAttribute('data-relic-btn', '1');
        b.setAttribute('data-name', slot.name);
        b.title = '내가 가진 성물을 직접 체크해요';
        b.textContent = '📖 성물';
        b.style.cssText = 'padding:3px 8px; background:transparent; border:1px solid #8e44ad; color:#8e44ad; border-radius:4px; cursor:pointer; font-size:0.75rem; font-weight:bold; white-space:nowrap;';
        b.onclick = () => openMyRelic(slot.name);
        const head = rm.parentNode;
        head.style.flexWrap = 'wrap';
        head.style.rowGap = '6px';
        rm.style.whiteSpace = 'nowrap';
        head.insertBefore(box, rm);
        box.appendChild(b);
        box.appendChild(rm);
    });
}
function openMyRelic(name) {
    const u = getUsers().find(x => x.name === name);
    if (!u) { alert('"' + name + '"은(는) 길드원 명단에 없는 이름이라 성물을 설정할 수 없어요.\n관리자에게 명단 등록을 요청하거나 내 이름을 다시 등록해 주세요.'); return; }
    if (typeof showRelicModal === 'function') showRelicModal(u.id);
}

// ============================================================
// ✏️ 길드원 이름 변경 (관리자 전용) — 관리 탭 > 길드원 명단 관리 > [수정] 창에서
//   이름은 여러 기록에 "글자"로 저장되어 있어서, 이름만 바꾸면 복구비 신청 · 분배금 · 입찰 · 아이템이 "내 것"으로 인식되지 않음
//   → 바꿀 때 이 길드원의 기존 기록(복구비 · 입찰 · 분배금 · 아이템 보관함 · 드랍 기록)의 이름도 함께 바꾸고,
//     변경 내역(hunter_config/nameChanges)을 남겨 길드원 기기의 [내 이름]이 다음 접속 때 자동으로 새 이름으로 바뀌게 함
//   · 기록은 "길드원 번호"로 찾아서 바꾸므로(번호가 없는 옛 기록만 옛 이름으로 찾음) 같은 이름으로 다시 눌러도 이어서 처리됨
//   · 출석 기록은 번호로 저장되어 있어 바꿀 것이 없음 / 구글 시트에 이미 백업된 줄은 옛 이름 그대로 남음
// ============================================================
let nameChOn = false;
function ensureNameChanges() {
    if (nameChOn || !depsOk()) return;
    nameChOn = true;
    db.ref('hunter_config/nameChanges').on('value', snap => {
        const v = snap.val() || {};
        state.nameChanges = Object.keys(v).map(k => v[k]).filter(c => c && c.from && c.to).sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
        migrateMyNames();
    });
}
function migrateMyNames() {                                    // 이 기기에 저장된 [내 이름]이 옛 이름이면 새 이름으로 바꿈
    if (!state.nameChanges.length || typeof getMyNameSlots !== 'function' || typeof setMyNames !== 'function') return;
    const us = getUsers();
    if (!us.length) return;                                                // 길드원 명단을 아직 못 받았으면 잠시 보류
    const exists = new Set(us.map(u => u.name)), slots = getMyNameSlots();
    let changed = false;
    const next = slots.map(sl => {
        let n = sl.name, guard = 0;
        while (n && !exists.has(n) && guard++ < 10) {                      // 지금 명단에 있는 이름이면 그대로 (옛 이름을 새 길드원이 쓰고 있어도 건드리지 않음)
            const hit = state.nameChanges.filter(c => c.from === n).pop();
            if (!hit) break;
            n = hit.to;
        }
        if (n !== sl.name) { changed = true; return { name: n, server: sl.server || '' }; }
        return sl;
    });
    if (!changed) return;
    setMyNames(next);
    try { if (typeof updateMyNameDisplay === 'function') updateMyNameDisplay(); } catch (e) { /* 화면이 아직 없음 */ }
    try { onModeChange(); } catch (e) { /* 무시 */ }
}
async function buildRenameUpdates(user, newName) {              // 이 길드원의 이름이 들어 있는 기록을 모아서 { 경로: 새 이름 } 로 만듦
    const id = Number(user.id), old = user.name, ups = {}, cnt = { reimburse: 0, bids: 0, settlement: 0, storage: 0, drops: 0 };
    const mine = (rid, rname) => (rid !== undefined && rid !== null && rid !== '') ? Number(rid) === id : rname === old;         // 번호가 있으면 번호로, 없는 옛 기록은 옛 이름으로
    const read = async (path) => (await db.ref(path).once('value')).val() || {};
    const rb = await read('boss_reimburse');
    Object.keys(rb).forEach(wk => Object.keys(rb[wk] || {}).forEach(k => { const r = rb[wk][k]; if (r && typeof r === 'object' && mine(r.userId, r.name) && r.name !== newName) { ups['boss_reimburse/' + wk + '/' + k + '/name'] = newName; cnt.reimburse++; } }));
    const bd = await read('boss_bids/' + id);
    Object.keys(bd).forEach(k => { const r = bd[k]; if (r && typeof r === 'object' && r.name !== newName) { ups['boss_bids/' + id + '/' + k + '/name'] = newName; cnt.bids++; } });
    const st = await read('boss_settlement');
    Object.keys(st).forEach(k => {
        const r = st[k] || {};
        Object.keys(r.recipients || {}).forEach(rk => { const x = r.recipients[rk]; if (x && typeof x === 'object' && mine(x.userId, x.name) && x.name !== newName) { ups['boss_settlement/' + k + '/recipients/' + rk + '/name'] = newName; cnt.settlement++; } });
        Object.keys(r.items || {}).forEach(ix => { const it = r.items[ix]; if (it && it.buyer === old && (it.buyerId === undefined || it.buyerId === null || Number(it.buyerId) === id)) ups['boss_settlement/' + k + '/items/' + ix + '/buyer'] = newName; });
    });
    const sg = await read('boss_storage');
    Object.keys(sg).forEach(k => {
        const it = sg[k];
        if (!it || typeof it !== 'object') return;
        let hit = false;
        if (it.winner && mine(it.winnerId, it.winner) && it.winner !== newName) { ups['boss_storage/' + k + '/winner'] = newName; hit = true; }
        if (it.buyer && ((it.buyerId !== undefined && it.buyerId !== null) ? Number(it.buyerId) === id : it.buyer === old) && it.buyer !== newName) { ups['boss_storage/' + k + '/buyer'] = newName; hit = true; }
        if (hit) cnt.storage++;
    });
    const dr = await read('boss_drops');
    Object.keys(dr).forEach(k => Object.keys((dr[k] || {}).items || {}).forEach(ik => { const it = dr[k].items[ik]; if (it && typeof it === 'object' && it.winner && mine(it.winnerId, it.winner) && it.winner !== newName) { ups['boss_drops/' + k + '/items/' + ik + '/winner'] = newName; cnt.drops++; } }));
    return { ups: ups, cnt: cnt };
}
async function applyRename(user, newName, server) {
    const { ups, cnt } = await buildRenameUpdates(user, newName);
    const keys = Object.keys(ups);
    for (let i = 0; i < keys.length; i += 400) {                                  // 기록 먼저(나눠서) — 중간에 멈춰도 같은 이름으로 다시 하면 이어서 처리됨
        const part = {};
        keys.slice(i, i + 400).forEach(k => { part[k] = ups[k]; });
        await db.ref().update(part);
    }
    const chKey = 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), fin = {};
    fin['hunter_config/nameChanges/' + chKey] = { userId: Number(user.id), from: user.name, to: newName, at: nowIso() };
    fin['boss_attendance_users/' + user.id + '/name'] = newName;              // 길드원 이름은 마지막에
    if (server && server !== user.server) { addServerLog(fin, user, server); fin['boss_attendance_users/' + user.id + '/server'] = server; }
    await db.ref().update(fin);
    return cnt;
}
async function renameUserFlow(user, newName) {
    const server = $('edit-user-server') ? $('edit-user-server').value : '';
    if (!server) { alert('서버를 선택해주세요.'); return; }
    if (newName.length > 20) { alert('이름은 20자 이하로 입력해주세요.'); return; }
    if (getUsers().some(u => Number(u.id) !== Number(user.id) && String(u.name).trim().toLowerCase() === newName.toLowerCase())) { alert('"' + newName + '"은(는) 이미 등록된 사용자입니다.'); return; }
    if (!(await requireAdmin())) return;
    if (!confirm('"' + user.name + '" 님의 이름을 "' + newName + '"(으)로 바꿀까요?\n\n· 이 길드원의 기존 기록(복구비 · 입찰 · 분배금 · 아이템 · 드랍)의 이름도 함께 바뀝니다.\n· 길드원 기기의 [내 이름]은 다음에 접속할 때 자동으로 바뀝니다.\n· 이전에 공유한 출석 링크는 새 이름으로 다시 복사해야 합니다.')) return;
    const btn = document.querySelector('#edit-user-modal button.btn-success'), label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '이름 바꾸는 중…'; }
    try {
        const c = await applyRename(user, newName, server);
        const total = c.reimburse + c.bids + c.settlement + c.storage + c.drops;
        alert('✅ "' + user.name + '" → "' + newName + '" 이름을 바꿨습니다.\n기록 ' + total + '건의 이름도 함께 바꿨어요. (복구비 ' + c.reimburse + ' · 입찰 ' + c.bids + ' · 분배금 ' + c.settlement + ' · 아이템 ' + c.storage + ' · 드랍 ' + c.drops + ')');
        if (typeof closeEditUserModal === 'function') closeEditUserModal();
    } catch (e) {
        alert('❌ 이름 변경 실패: ' + e.message + '\n같은 내용으로 다시 저장하면 이어서 처리됩니다.');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = label; }
    }
}
const NAME_FIELD_LOCKED = 'width:100%; padding:12px; font-size:1rem; border:2px solid #e0e0e0; border-radius:6px; background:#f5f5f5; color:#7f8c8d;';
const NAME_FIELD_OPEN = 'width:100%; padding:12px; font-size:1rem; border:2px solid #8e44ad; border-radius:6px; background:white; color:#2c3e50;';
function unlockNameField() {                                   // 수정 창의 이름 칸: 관리자에게만 풀어 줌
    const inp = $('edit-user-name');
    if (!inp) return;
    inp.readOnly = !isAdmin;
    inp.style.cssText = isAdmin ? NAME_FIELD_OPEN : NAME_FIELD_LOCKED;
    inp.maxLength = 20;
    const top = document.querySelector('#edit-user-modal .modal-content > p');             // 맨 위 설명
    if (top) top.textContent = isAdmin ? '사용자의 이름과 서버 정보를 변경합니다.' : '사용자의 서버 정보를 변경합니다.';
    const note = inp.parentElement ? inp.parentElement.querySelector('p') : null;
    if (note) note.innerHTML = isAdmin ? '✏️ 관리자만 이름을 바꿀 수 있어요. 바꾸면 이 길드원의 <b>기존 기록(복구비 · 입찰 · 분배금 · 아이템 · 드랍)의 이름도 함께 바뀌고</b>, 길드원 기기의 [내 이름]은 다음에 접속할 때 자동으로 바뀝니다.<br>이전에 공유한 출석 링크는 새 이름으로 다시 복사해야 해요.' : '* 이름은 변경할 수 없습니다';
}
function applyEditServerRule(userId) {                         // 길드원 수정 창의 서버 칸: 지원조는 "지원" 고정(잠금), 그 외는 진기르/판도라만
    const sel = $('edit-user-server');
    if (!sel) return;
    Array.from(sel.options).forEach(o => { if (o.value === 'support') o.remove(); });               // 일반 길드원에게는 "지원" 선택지가 없음 (지원은 지원조 명단 관리에서만)
    const u = getUsers().find(x => Number(x.id) === Number(userId));
    let note = $('edit-user-server-note');
    if (!note) {
        note = document.createElement('p');
        note.id = 'edit-user-server-note';
        note.style.cssText = 'font-size:0.78rem; line-height:1.5; margin:6px 0 0;';
        sel.insertAdjacentElement('afterend', note);
    }
    if (u && isTeamUser(u)) {
        const o = document.createElement('option');
        o.value = 'support'; o.textContent = '지원';
        sel.appendChild(o);
        sel.value = 'support';
        sel.disabled = true;
        note.style.color = '#1e8449';
        note.innerHTML = '🤝 지원조는 서버가 <b>지원으로 고정</b>돼요. 서버를 바꾸려면 관리 탭의 <b>지원조 명단 관리</b>에서 먼저 지원조에서 빼 주세요.';
    } else {
        sel.disabled = false;
        note.style.color = '#7f8c8d';
        note.innerHTML = '서버는 진기르 / 판도라 중에서 정해요. 지원조는 관리 탭의 <b>지원조 명단 관리</b>에서 정합니다.';
    }
}
function installRename() {
    const wrap = (name, make) => { const f = window[name]; if (typeof f === 'function' && !f.__settle) { const w = make(f); w.__settle = true; window[name] = w; } };
    wrap('showEditUserModal', (orig) => function (userId) {
        const r = orig.apply(this, arguments);
        try { unlockNameField(); } catch (e) { /* 무시 */ }
        try { applyEditServerRule(userId); } catch (e) { /* 무시 */ }
        return r;
    });
    wrap('updateUser', (orig) => function () {
        const idEl = $('edit-user-id'), nameEl = $('edit-user-name');
        const user = idEl ? getUsers().find(u => Number(u.id) === parseInt(idEl.value)) : null;
        const nn = nameEl ? String(nameEl.value || '').trim() : '';
        const srv = $('edit-user-server');
        if (user && srv && srv.disabled && (!nameEl || nameEl.readOnly || nn === user.name)) { alert('지원조는 서버가 지원으로 고정되어 있어 바꿀 내용이 없어요.\n서버를 바꾸려면 관리 탭의 지원조 명단 관리에서 먼저 지원조에서 빼 주세요.'); return; }      // 지원조의 서버는 여기서 바꿀 수 없음
        if (!user || !nameEl || nameEl.readOnly || nn === user.name) {                                              // 이름을 바꾸지 않았으면 기존대로(서버만 변경) — 서버가 바뀌면 바꾼 시각도 기록
            const to = srv ? srv.value : '', lg = {};
            if (user && SNAP_SERVERS[to] && to !== user.server) addServerLog(lg, user, to);
            const r = orig.apply(this, arguments);
            if (Object.keys(lg).length) { try { db.ref().update(lg).catch(() => { /* 기록 실패는 서버 변경에 영향 없음 */ }); } catch (e) { /* 무시 */ } }
            return r;
        }
        if (!nn) { alert('이름을 입력해주세요.'); return; }
        return renameUserFlow(user, nn);
    });
}
function initRename() {
    installRename();
    afterAuth(ensureNameChanges);
}

function initTeamRules() {
    installTeamRules();
    afterAuth(() => { ensureSupportTeam(); ensureParticipation(); ensureBidRule(); teamRulesRefresh(); });
}


// ── 관리 탭 [📊 출석률 설정] 카드: 출석률에 넣을 보스를 정함 ──
function partCardMsg(t) {
    const m = $('pa-msg');
    if (!m) return;
    m.textContent = t;
    clearTimeout(partCardMsg.t);
    partCardMsg.t = setTimeout(() => { const x = $('pa-msg'); if (x) x.textContent = ''; }, 3500);
}
function partCardSig() { return JSON.stringify([state.part, state.bidRule, partBossGroups().map(g => g.key + ':' + g.name), partExcludeMap()]); }
function renderPartCard(force) {
    const acc = $('acc-part'), body = $('pa-body'), badge = $('pa-badge');
    if (!acc || !body) return;
    if (!isAdmin) { acc.style.display = 'none'; return; }
    acc.style.display = '';
    ensureParticipation();
    const sig = state.part.ready ? partCardSig() : 'wait';
    if (!force && body.dataset.sig === sig) return;
    const act = document.activeElement;
    if (!force && act && body.contains(act)) return;                               // 입력 중에는 덮어쓰지 않음
    body.dataset.sig = sig;
    const n = Object.keys(partExcludeMap()).length;
    if (badge) badge.textContent = state.part.ready ? (n ? '출석률에서 제외한 보스 ' + n + '개' : '모든 보스 포함') : '';
    if (!state.part.ready) { body.innerHTML = '<div style="padding:14px 0; color:#95a5a6; font-size:0.85rem;">설정을 불러오는 중…</div>'; return; }
    body.innerHTML = `<div style="margin-top:12px;">${partFormHtml('pa')}
        <div style="display:flex; gap:8px; margin-top:14px; align-items:center; flex-wrap:wrap;">
            ${actBtn('저장', "Settle.savePartSettings('pa')", '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('기본값', "Settle.resetPartSettings('pa')", '#7f8c8d').replace('padding:6px 11px', 'padding:11px')}
        </div>
        <div id="pa-msg" style="margin-top:8px; font-size:0.8rem; color:#27ae60; min-height:1.1em;"></div>
        <div style="margin-top:2px; font-size:0.74rem; color:#95a5a6; line-height:1.5;">출석 체크 화면의 [출석하기] 아래 체크 칸에서도 지금 보고 있는 스케줄을 바로 넣거나 뺄 수 있어요.${state.part.configured ? '' : ' (지금은 기본값 상태)'}</div></div>`;
}
function initPartAdmin() {                                     // "아이템/정산 구글 백업" 카드 바로 아래(없으면 통계 내보내기 아래)에 만듦
    if ($('acc-part')) return;
    const anchor = $('acc-backup') || $('acc-export') || $('acc-items');
    if (!anchor) return;
    const acc = document.createElement('div');
    acc.className = 'accordion-card';
    acc.id = 'acc-part';
    acc.style.display = 'none';
    acc.innerHTML = `
        <div class="accordion-header" onclick="toggleAccordion('acc-part')">
            <h2>📊 출석률 설정 <span id="pa-badge" style="display:block; font-size:0.76rem; font-weight:normal; color:#8e44ad; margin-top:2px;"></span></h2>
            <span class="accordion-arrow">▼</span>
        </div>
        <div class="accordion-body"><div id="pa-body"></div></div>`;
    anchor.insertAdjacentElement('afterend', acc);
}
function openPartAdmin() {                                     // 출석 체크 화면의 [⚙️ 설정] → 관리 탭의 출석률 설정 카드를 펼쳐서 보여 줌
    if (typeof switchTab === 'function') switchTab('users');
    const acc = $('acc-part');
    if (!acc) return;
    acc.classList.add('open');
    renderPartCard(true);
    if (acc.scrollIntoView) acc.scrollIntoView({ behavior: 'smooth', block: 'start' });
}


// ============================================================
// 📖 사이트이용법 탭 — 길드원용 안내(같은 폴더의 guide.html)를 탭을 처음 열 때 한 번만 불러와 보여줌
//   · 안내는 iframe 으로 보여줘서 앱의 스타일과 섞이지 않고, 높이는 안내 내용에 맞춰 자동으로 늘림 (안쪽 스크롤 없음)
//   · guide.html 이 없거나 열리지 못하면 안내 문구와 [다시 시도] 버튼
//   · 하단 메뉴가 7개(관리자)일 때는 글자를 조금 줄여 겹치지 않게 함
// ============================================================
const guide = { loaded: false, loading: false };
function navFit() {                                            // 보이는 메뉴가 7개 이상이면 좁은 화면용 글자 크기
    const nav = document.querySelector('.bottom-nav');
    if (!nav) return;
    const n = Array.from(nav.children).filter(b => b.style.display !== 'none').length;
    nav.classList.toggle('nav-dense', n >= 7);
}
function guideLoad(retry) {
    const f = $('guide-frame'), m = $('guide-msg');
    if (!f || !m) return;
    guide.loading = true; guide.loaded = false;
    m.style.display = 'block'; m.textContent = '불러오는 중…';
    f.style.display = 'none';
    f.src = 'guide.html' + (retry ? '?r=' + Date.now() : '?v=' + encodeURIComponent(window.APP_VERSION || ''));
}
function guideLoaded() {
    const f = $('guide-frame'), m = $('guide-msg');
    if (!f || !m || !f.getAttribute('src')) return;            // 아직 주소를 넣기 전의 빈 프레임은 무시
    let doc = null;
    try { doc = f.contentDocument; } catch (e) { doc = null; }
    guide.loading = false;
    if (!doc || !doc.querySelector('[data-guide]')) {          // 안내 파일이 아니면(없거나 오류 페이지) 실패 처리
        guide.loaded = false;
        f.style.display = 'none';
        m.style.display = 'block';
        m.innerHTML = '사이트 이용 안내를 불러오지 못했습니다.<br><span style="font-size:0.8rem; color:#95a5a6;">잠시 뒤에 다시 시도해 주세요. 계속 안 되면 운영진에게 알려 주세요.</span><br><button class="btn btn-primary" onclick="Settle.guideRetry()" style="margin-top:12px; width:auto; padding:8px 18px;">다시 시도</button>';
        return;
    }
    guide.loaded = true;
    m.style.display = 'none';
    f.style.display = 'block';
    guideSize(); setTimeout(guideSize, 300); setTimeout(guideSize, 1200);
}
function guideSize() {                                         // 안내 내용의 실제 높이에 맞춰 칸을 늘림
    const f = $('guide-frame');
    if (!f || !guide.loaded || f.style.display === 'none') return;
    try {
        const d = f.contentDocument, h = Math.max(d.documentElement.scrollHeight, d.body ? d.body.scrollHeight : 0);
        if (h > 80) f.style.height = h + 'px';
    } catch (e) { /* 무시 */ }
}
function guideRetry() { guideLoad(true); }
function initGuide() {
    if (!document.getElementById('settle-nav-css')) {
        const st = document.createElement('style');
        st.id = 'settle-nav-css';
        st.textContent = '.bottom-nav-item{min-width:0;padding-left:1px;padding-right:1px;text-align:center;line-height:1.2;word-break:keep-all;}.bottom-nav.nav-dense .bottom-nav-item{font-size:0.6rem;}.bottom-nav.nav-dense .bottom-nav-item .nav-icon{font-size:1.1rem;}';
        document.head.appendChild(st);
    }
    navFit();
    const tab = $('tab-guide'), frame = $('guide-frame');
    if (!tab || !frame) return;
    const open = () => { if (guide.loaded) guideSize(); else if (!guide.loading) guideLoad(false); };
    let was = tab.classList.contains('active');
    new MutationObserver(() => { const now = tab.classList.contains('active'); if (now && !was) open(); was = now; }).observe(tab, { attributes: true, attributeFilter: ['class'] });
    frame.addEventListener('load', guideLoaded);
    window.addEventListener('resize', () => guideSize());
    if (was) open();
}


async function savePartSettings(pfx) {
    pfx = pfx || 'pa';
    const boxes = Array.from(document.querySelectorAll('#' + pfx + '-bosses input[type=checkbox]')), excl = {};
    boxes.forEach(c => { if (!c.checked) excl[c.dataset.pk] = c.dataset.pn; });
    if (boxes.length && Object.keys(excl).length === boxes.length) { alert('최소 한 개 보스는 출석률에 포함해야 합니다.'); return; }
    const bi = $(pfx + '-bidmin'), bm = bi ? Number(bi.value) : state.bidRule.minRate;
    if (bi && (bi.value.trim() === '' || isNaN(bm) || bm < 0 || bm > 100)) { alert('입찰 출석률 기준은 0~100 사이의 숫자로 입력하세요.'); return; }
    if (!(await requireAdmin())) return;
    const rec = { bossesConfigured: true };                                                              // 한 번 저장하면 기본 제외 목록 대신 여기서 고른 대로
    if (Object.keys(excl).length) rec.excludeBosses = excl;
    try { await db.ref().update({ 'hunter_config/participation': rec, 'hunter_config/bidRule': { minRate: bm } }); partCardMsg('✅ 저장했습니다.'); }
    catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
async function resetPartSettings(pfx) {
    if (!(await requireAdmin())) return;
    try { await db.ref().update({ 'hunter_config/participation': null, 'hunter_config/bidRule': null }); partCardMsg('✅ 기본값으로 되돌렸습니다.'); }
    catch (e) { alert('❌ 저장 실패: ' + e.message); }
}


// ── 관리자: 입찰 신청 확인 · 낙찰 확정 ──
async function openBidAdmin(k) {
    if (!(await requireAdmin())) return;
    state.bidAdmin = k ? String(k) : 'all';
    renderBidAdmin();
    partLoad(true);                                            // 순서에 쓸 이번 주 출석을 새로 읽음
    const a = $('settle-bids-area'); if (a && a.scrollIntoView) a.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function closeBidAdmin() { state.bidAdmin = ''; renderBidAdmin(); }
function bidAdminToggle() { if (state.bidAdmin === 'all' && areaOpen('settle-bids-area')) closeBidAdmin(); else openBidAdmin(); }
// 입찰 순위: 저장된 1·2·3순위. 순위가 없는 신청은 지금 출석률로 2·3순위를 정함
const bidPrio = (b, p) => Number(b.priority) || (p.loaded && p.raw >= state.bidRule.minRate ? 2 : 3);
let bidSort = 'prio';
function setBidSort(v) { bidSort = v; renderBidAdmin(); }
function bidRank(bids) {
    const t = (b) => String(b.updatedAt || b.createdAt || '');
    return bids.map(b => { const p = rateOf(b.userId); return { b: b, p: p, pr: bidPrio(b, p), amt: Number(b.amount) || 0 }; }).sort((x, y) =>
        bidSort === 'amt' ? y.amt - x.amt || x.pr - y.pr || y.p.raw - x.p.raw || t(x.b).localeCompare(t(y.b))
        : bidSort === 'rate' ? x.pr - y.pr || y.p.raw - x.p.raw || y.amt - x.amt || t(x.b).localeCompare(t(y.b))
        : x.pr - y.pr || y.amt - x.amt || y.p.raw - x.p.raw || t(x.b).localeCompare(t(y.b)));
}
function renderBidAdmin() {
    const box = $('settle-bids-area');
    if (!box) return;
    if (!state.bidAdmin || !isAdmin) { box.innerHTML = ''; return; }
    if (!state.partBusy && (!state.partAt || Date.now() - state.partAt >= 60000)) partLoad(false);       // 오래되면 출석을 다시 읽음 (읽은 뒤 다시 그려짐)
    const groups = {};
    pendingBids().forEach(x => {
        if (state.bidAdmin !== 'all' && sid(x.it.id) !== state.bidAdmin) return;
        (groups[x.it.id] = groups[x.it.id] || { it: x.it, bids: [] }).bids.push(x.b);
    });
    const gl = Object.keys(groups).map(id => groups[id]).sort((a, b) => Math.max.apply(null, b.bids.map(x => Date.parse(x.updatedAt) || 0)) - Math.max.apply(null, a.bids.map(x => Date.parse(x.updatedAt) || 0)));
    const when = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
    box.innerHTML = `
    <div style="border:2px solid #e67e22; border-radius:10px; overflow:hidden; margin-bottom:12px;">
        <div style="background:#e67e22; color:white; padding:10px 14px; display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;">
            <b style="font-size:0.95rem;">🙋 입찰 신청 ${state.bidAdmin === 'all' ? '' : '(아이템 하나)'}</b>
            <span style="display:flex; gap:6px;">${actBtn('🔄', 'Settle.partRefresh()', '#d35400')}${actBtn('닫기', 'Settle.closeBidAdmin()', '#d35400')}</span>
        </div>
        <div style="padding:8px 12px 12px;">
            <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin:4px 0 8px;"><span style="font-size:0.78rem; font-weight:bold; color:#555;">정렬</span>${[['prio', '순위 → 금액'], ['rate', '순위 → 출석률'], ['amt', '금액 높은 순']].map(([v, t]) => `<button type="button" class="st-tab${bidSort === v ? ' on' : ''}" onclick="Settle.setBidSort('${v}')">${t}</button>`).join('')}</div>
            <details style="font-size:0.76rem; color:#7f8c8d; margin:0 0 8px; line-height:1.6;"><summary style="cursor:pointer;">순위 기준 보기</summary><b>1순위</b> 아이템이 나온 당일, 그 보스 시간에 출석한 사람 · <b>2순위</b> 출석률 ${Math.round(state.bidRule.minRate * 10) / 10}% 이상 · <b>3순위</b> 그 외 (신청한 때 기준)<br>조건이 같으면 먼저 신청(금액을 고쳤으면 고친 때)한 사람이 앞입니다.<br>출석 기준: ${state.partWeek ? esc(state.partWeek) : (state.partBusy ? '불러오는 중…' : '-')}${state.partAt ? ' · ' + when(new Date(state.partAt).toISOString()) + ' 기준' : ''}${Object.keys(partExcludeMap()).length ? '<br>출석률에서 제외한 보스: <b>' + esc(Object.keys(partExcludeMap()).map(k => partExcludeMap()[k]).join(', ')) + '</b>' + (state.part.configured ? '' : ' <span style="color:#95a5a6;">(기본값)</span>') : ''}<br>[낙찰 확정]을 누르면 <b>그 사람이 적은 금액</b>이 낙찰가가 되고 쌓인 금액에 쌓입니다. 나머지 입찰은 낙찰 실패로 표시됩니다.</details>
            ${gl.length ? gl.map(g => {
                const bs = bidRank(g.bids), pr = priceOf(g.it.itemName), ls = lastSaleHtml(g.it.itemName), top = Math.max.apply(null, bs.map(x => x.amt));
                return `<div class="bid-item">
                    <div class="bid-item-h"><div><b>${esc(g.it.itemName)}</b> <span class="sub">신청 ${bs.length}명</span></div><div class="sub">📅 ${esc(g.it.date)} ⚔️ ${esc(g.it.bossName)} · 획득: ${esc(g.it.winner)}</div>
                        <div class="sub">${[top ? '최고 입찰가 <b style="color:#c0392b;">' + fmt(top) + '</b>' : '', ls ? '<span style="color:#2471a3;">' + ls + '</span>' : '', pr ? '💎 기준가 ' + fmt(pr) : ''].filter(Boolean).join(' · ')}</div></div>
                    ${bs.map((x, i) => { const b = x.b, p = x.p; return `<div class="bid-row${i === 0 ? ' first' : ''}"><span class="no">${i + 1}위</span>
                        <span class="who"><b>${esc(b.name)}</b>${serverBadge((userById(b.userId) || {}).server)}${p.team ? ' <span style="padding:1px 6px; background:#d5f5e3; color:#1e8449; border-radius:4px; font-size:0.7rem; font-weight:bold;">지원조</span>' : ''} <span class="pr p${x.pr}">${x.pr}순위</span><br><span class="sub">출석률 ${p.loaded ? p.rate + '%' : '계산 중…'} · 신청 ${when(b.createdAt)}${b.updatedAt && b.updatedAt !== b.createdAt && Date.parse(b.updatedAt) - Date.parse(b.createdAt) > 60000 ? ' · 수정 ' + when(b.updatedAt) : ''}</span></span>
                        <b class="amt">${x.amt ? fmt(x.amt) + (x.amt === top && bs.length > 1 ? ' <span class="top">최고</span>' : '') : '<span class="sub">금액 없음</span>'}</b>
                        <span class="bt">${actBtn('🏆 낙찰 확정', `Settle.confirmBid('${sid(g.it.id)}', ${Number(b.userId)})`, '#27ae60')}${actBtn('🗑️', `Settle.deleteBid('${sid(g.it.id)}', ${Number(b.userId)})`, '#e74c3c')}</span></div>`; }).join('')}
                </div>`;
            }).join('') : '<p style="color:#95a5a6; text-align:center; padding:14px; margin:0; font-size:0.88rem;">대기 중인 입찰 신청이 없습니다.</p>'}
        </div>
    </div>`;
}
function partRefresh() { partLoad(true); }
async function confirmBid(k, uid) {
    if (!(await requireAdmin())) return;
    const it = stById(k);
    if (!it) { alert('아이템을 찾을 수 없습니다. (삭제되었을 수 있습니다)'); return; }
    const b = bidsOfItem(it.id).find(x => Number(x.userId) === Number(uid));
    if (!b) { alert('입찰 신청을 찾을 수 없습니다. (취소되었을 수 있습니다)'); return; }
    let price = Number(b.amount) || priceOf(it.itemName) || 0;                    // 낙찰가 = 신청자가 적은 금액 (금액 없이 신청한 예전 기록은 기준가)
    if (!(price > 0)) {
        const raw = prompt('"' + it.itemName + '" 의 입찰 금액이 적혀 있지 않습니다.\n낙찰가(' + UNIT + ')를 입력하세요');
        if (raw === null) return;
        price = Number(String(raw).trim());
        if (!Number.isInteger(price) || price < 1 || price > BID_MAX) { alert('낙찰가는 1 이상의 정수(' + UNIT + ')로 입력하세요.'); return; }
    }
    const others = bidsOfItem(it.id).length - 1, p = rateOf(b.userId);
    if (!confirm('"' + it.itemName + '" 을(를)\n' + b.name + '님에게 ' + fmt(price) + ' ' + UNIT + '에 낙찰 확정할까요?' + (p.loaded ? '\n(이번 주 출석률 ' + p.rate + '%)' : '') + (others > 0 ? '\n(다른 입찰 ' + others + '건은 낙찰 실패로 표시됩니다)' : ''))) return;
    try {
        const res = await db.ref('boss_storage/' + it.id).transaction(cur => {        // 그 사이 다른 담당자가 먼저 판매했다면 중단
            if (!cur || cur.sold) return;
            cur.sold = true; cur.bidPrice = price; cur.buyer = b.name; cur.buyerId = Number(b.userId); cur.soldAt = nowIso();
            return cur;
        });
        if (!res.committed) { alert('이미 낙찰되었거나 삭제된 아이템입니다.'); return; }
        logAct('award', it.itemName + ' → ' + b.name + ' ' + fmt(price) + ' ' + UNIT + ' (입찰 신청)');
    } catch (err) { alert('❌ 확정 실패: ' + err.message); }
}
async function deleteBid(k, uid) {
    if (!(await requireAdmin())) return;
    const it = stById(k);
    const b = it ? bidsOfItem(it.id).find(x => Number(x.userId) === Number(uid)) : null;
    if (!b) return;
    if (!confirm(b.name + '님의 "' + it.itemName + '" 입찰(' + fmt(b.amount) + ' ' + UNIT + ')을 삭제할까요?')) return;
    try { await db.ref('boss_bids/' + b.userId + '/' + it.id).remove(); logAct('del', '입찰 신청 삭제: ' + it.itemName + ' · ' + b.name + ' ' + fmt(b.amount)); }
    catch (err) { alert('❌ 삭제 실패: ' + err.message); }
}




// ============================================================
// 📊 정산 (균등 배분 / 대상자 선택 / 중복 정산 방지)
// ============================================================
function unsettledItems() {
    return state.storage.filter(i => i.sold && !i.settledId && Number(i.bidPrice) > 0);
}
function calcItems() {
    const ids = state.calcItemIds.map(sid);
    const items = state.storage.filter(i => ids.includes(sid(i.id)) && i.sold && !i.settledId);
    return { items: items, total: items.reduce((s, i) => s + (Number(i.bidPrice) || 0), 0) };
}
// 총액을 n명에게 나누고 남는 금액은 이름순 앞 사람부터 1씩 (인원 간 차이는 최대 1)
// ── 정산 분배 계산 ──────────────────────────────────────────
// 1) 직접 지정한 금액(특정인에게 주는 금액)을 총액에서 먼저 뺌
// 2) 남은 금액을 방식대로 분배: 균등 / 서버별 비율(조건 = 서버, 비율 = %, 각 서버 몫 안에서는 균등)
// 3) 받을 사람이 없는 서버의 몫은 "미배분"(혈 귀속)으로 따로 표시. 정수(다이아) 단위, 남는 1은 이름순 앞사람부터
const RATIO_GROUPS = [['jingir', '진기르'], ['pandora', '판도라'], ['support', '지원'], ['other', '그 외']];
// 서버별 비율의 "지원" 몫 = 지원조 (서버 표시가 아니라 [지원조 명단 관리] 명단이 기준). 지원조는 서버와 상관없이 지원 몫을 받고,
// 지원조가 아닌 사람은 진기르/판도라 몫, 그 외(서버 없음 · 서버가 '지원'이어도 지원조가 아닌 사람)는 "그 외" 몫
const groupOf = (u, supportIds) => {
    if (supportIds && supportIds.has(Number(u.id))) return 'support';
    return (SERVERS[u.server] && u.server !== 'support') ? u.server : 'other';
};
const sumOf = (arr) => arr.reduce((a, b) => a + b, 0);

function computeSplit(total, recips, mode, ratios, fixed, opts) {
    const warnings = [], errors = [];
    const rows = recips.slice().sort((a, b) => koCmp(a.name, b.name))
        .map(u => ({ userId: Number(u.id), name: u.name, server: u.server || '', group: groupOf(u, opts && opts.supportIds), team: !!(opts && opts.supportIds && opts.supportIds.has(Number(u.id))), amount: 0, fixed: false }));
    let fixedSum = 0;
    rows.forEach(r => {
        const f = fixed ? fixed[r.userId] : undefined;
        if (f !== undefined && f !== null && f !== '' && !isNaN(Number(f))) { r.fixed = true; r.amount = Math.max(0, Math.floor(Number(f))); fixedSum += r.amount; }
    });
    const ratioSum = sumOf(RATIO_GROUPS.map(([g]) => Number(ratios && ratios[g]) || 0));
    let pool = total - fixedSum, unallocated = 0;
    if (!rows.length) errors.push('정산 대상자를 1명 이상 선택하세요.');
    if (pool < 0) { errors.push(`직접 지정한 금액 합계(${fmt(fixedSum)})가 총액(${fmt(total)})보다 큽니다.`); pool = 0; }
    const auto = rows.filter(r => !r.fixed);
    if (rows.length && !auto.length) {
        unallocated = pool;
        if (pool > 0) warnings.push(`전원 금액을 직접 지정해서 남은 ${fmt(pool)} ${UNIT}은 배분되지 않습니다. (미배분)`);
    } else if (auto.length && mode !== 'ratio' && mode !== 'support') {
        const base = Math.floor(pool / auto.length);
        let rem = pool - base * auto.length;
        auto.forEach(r => { r.amount = base + (rem-- > 0 ? 1 : 0); });
    } else if (auto.length && mode === 'ratio') {
        if (Math.abs(ratioSum - 100) > 0.01) errors.push(`서버별 비율의 합계가 ${Math.round(ratioSum * 100) / 100}%입니다. 100%로 맞춰주세요.`);
        const gs = RATIO_GROUPS.map(([g]) => g);
        const exact = gs.map(g => pool * (Number(ratios[g]) || 0) / 100);
        const pools = exact.map(Math.floor);
        let left = pool - sumOf(pools);                                      // 소수점 정리: 소수 부분이 큰 서버부터 1씩
        const order = gs.map((g, i) => ({ i: i, frac: exact[i] - pools[i] })).filter(o => exact[o.i] > 0).sort((a, b) => b.frac - a.frac || a.i - b.i);
        for (let k = 0; left > 0 && order.length && Math.abs(ratioSum - 100) <= 0.01; k++, left--) pools[order[k % order.length].i]++;
        gs.forEach((g, gi) => {
            const members = auto.filter(r => r.group === g);
            const share = pools[gi];
            if (!members.length) {
                if (share > 0) {
                    unallocated += share;
                    warnings.push(`${RATIO_GROUPS[gi][1]} 몫 ${fmt(share)} ${UNIT}은 받을 사람이 없어 미배분입니다.`);
                }
                return;
            }
            const base = Math.floor(share / members.length);
            let rem = share - base * members.length;
            members.forEach(r => { r.amount = base + (rem-- > 0 ? 1 : 0); });
            if (share === 0 && pool > 0 && members.length) warnings.push(`${RATIO_GROUPS[gi][1]} ${members.length}명은 비율이 0%라 받는 금액이 없습니다.`);
        });
    }
    if (auto.length && mode === 'support') {                        // 지원조 몫(%) / 나머지 인원은 나머지(100−%)에서 균등 — 직접 지정 금액을 뺀 뒤의 금액 기준
        const raw = Number(opts && opts.supportPct);
        if (isNaN(raw) || raw < 0 || raw > 100) errors.push('지원조 비율은 0~100% 사이로 입력하세요.');
        const tp = Math.min(100, Math.max(0, isNaN(raw) ? 0 : raw));
        const exact = [pool * tp / 100, pool * (100 - tp) / 100];
        const pools = exact.map(Math.floor);
        let left = pool - pools[0] - pools[1];                              // 소수점 정리: 소수 부분이 큰 쪽부터 1씩
        const ord = [0, 1].filter(i => exact[i] > 0).sort((a, b) => (exact[b] - pools[b]) - (exact[a] - pools[a]) || a - b);
        for (let k = 0; left > 0 && ord.length; k++, left--) pools[ord[k % ord.length]]++;
        [[0, '지원조', auto.filter(r => r.team)], [1, '나머지 인원', auto.filter(r => !r.team)]].forEach(([i, nm, members]) => {
            const share = pools[i];
            if (!members.length) {
                if (share > 0) { unallocated += share; warnings.push(`${nm} 몫 ${fmt(share)} ${UNIT}은 받을 사람이 없어 미배분입니다.`); }
                return;
            }
            const base = Math.floor(share / members.length);
            let rem = share - base * members.length;
            members.forEach(r => { r.amount = base + (rem-- > 0 ? 1 : 0); });
            if (share === 0 && pool > 0) warnings.push(`${nm} ${members.length}명은 비율이 0%라 받는 금액이 없습니다.`);
        });
    }
    const paid = sumOf(rows.map(r => r.amount));
    return { rows: rows, unallocated: unallocated, fixedSum: fixedSum, pool: pool, ratioSum: ratioSum, warnings: warnings, errors: errors, valid: errors.length === 0, paid: paid, balanced: paid + unallocated === total };
}

function calcCurrent() {
    const { items, total } = calcItems();
    const recips = getUsers().filter(u => state.recipients.has(Number(u.id)));
    const opts = { supportIds: new Set(state.supportTeam.map(Number)), supportPct: state.calcSupportPct };
    return Object.assign({ items: items, total: total, recips: recips }, computeSplit(total, recips, state.calcMode, state.calcRatios, state.calcFixed, opts));
}
const calcModeText = (mode, ratios, supportPct, rank) => mode === 'rank'
    ? '순위별 차등 분배 (출석률 ' + (Math.round(Number((rank || {}).minRate === undefined ? 50 : rank.minRate) * 10) / 10) + '% 이상 · ' + (rank && rank.tiers ? Object.values(rank.tiers).map((t, i) => (t.group || i + 1) + '그룹 ' + (Math.round(Number(t.pct) * 10) / 10) + '%').join(' / ') : '1그룹 50% / 2그룹 30% / 3그룹 20%') + (rank && rank.thirds ? ' · 3등분' : '') + ')'
    : mode === 'support'
    ? '지원조 비율 (지원조 ' + (Math.round(Number(supportPct) * 100) / 100) + '% · 나머지 ' + (Math.round((100 - Number(supportPct)) * 100) / 100) + '%)'
    : mode === 'ratio'
    ? '서버별 비율 (' + RATIO_GROUPS.filter(([g]) => Number((ratios || {})[g]) > 0).map(([g, n]) => n + ' ' + (Math.round(Number(ratios[g]) * 100) / 100) + '%').join(' · ') + ')'
    : '균등 배분';

// ── 날짜 묶음 도우미 (보관함 · 누적금 · 정산 내역) ──
const dayObj = (v) => { const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v + 'T12:00:00' : v); return v && !isNaN(d) ? d : null; };
const dayLab = (v) => { const d = dayObj(v); return d ? (d.getMonth() + 1) + '/' + d.getDate() + '(' + '일월화수목금토'[d.getDay()] + ')' : '날짜 모름'; };
const dayKey = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
function wedOf(v) { const d = dayObj(v); if (!d) return ''; d.setDate(d.getDate() - ((d.getDay() - 3 + 7) % 7)); return dayKey(d); }      // 그 날이 든 주(수~화)의 수요일
function wedLab(k) {
    if (!k) return '날짜 모름';
    const a = dayObj(k), b = new Date(a); b.setDate(a.getDate() + 6);
    const diff = Math.round((dayObj(wedOf(dayKey(new Date()))) - a) / 604800000);
    return (diff === 0 ? '이번 주' : diff === 1 ? '지난 주' : diff > 1 ? diff + '주 전' : '다음 주') + ' (수 ' + (a.getMonth() + 1) + '/' + a.getDate() + ' ~ 화 ' + (b.getMonth() + 1) + '/' + b.getDate() + ')';
}
function groupList(list, keyOf) { const m = {}; list.forEach(x => { const k = keyOf(x); (m[k] = m[k] || []).push(x); }); return m; }
const priceSum = (l) => l.reduce((t, i) => t + (Number(i.bidPrice) || 0), 0);
const soldDay = (i) => i.soldAt || i.addedAt || i.date;
const settledDay = (i) => {                                        // 정산한 날: 정산 번호(S + 시각)에서 알아냄. 형식이 다르면 정산 기록에서 찾음
    const m = /^S(\d{13})$/.exec(String(i.settledId || ''));
    if (m) return new Date(Number(m[1])).toISOString();
    const r = settlementOf(i.settledId);
    return r ? r.createdAt : '';
};
const settlementOf = (id) => [].concat(state.settlements || [], (state.mypay && state.mypay.list) || []).find(r => r && sid(r.id) === sid(id)) || null;

// 쌓인 금액이 어떤 아이템에서 나온 돈인지: [판매일순] 주차별로 묶은 목록 / [아이템별] 같은 아이템 합계
let accMode = 'day', accOpen = null;                               // null = 아직 안 건드림 → 관리자의 넓은 화면만 펼친 채로 시작
function accumMode(m) { accMode = m; if (canManage()) renderCalcActions(); else renderStorage(); }
function accumToggle(on) { accOpen = !!on; }
function accumListHtml(its) {
    if (!its.length) return '';
    const mg = canManage(), open = accOpen === null ? mg && window.innerWidth >= 1024 : accOpen;      // 혈원에게는 아이템 · 판매일 · 금액만 (낙찰자 · 보스는 만들지 않음)
    const line = (left, sub, val) => `<div class="st-acc-row"><span><b>${left}</b>${sub ? `<br><span class="sub">${sub}</span>` : ''}</span><b class="val">${fmt(val)}</b></div>`;
    let body;
    if (accMode === 'item') {
        const g = groupList(its, i => String(i.itemName || '').replace(/\s+/g, ''));
        body = Object.values(g).sort((a, b) => priceSum(b) - priceSum(a)).map(l => line(esc(l[0].itemName) + (l.length > 1 ? ' × ' + l.length : ''), l.map(i => dayLab(soldDay(i)) + (mg ? ' ' + esc(i.buyer || '') : '') + (l.length > 1 ? ' ' + fmt(i.bidPrice) : '')).join(' · '), priceSum(l))).join('');
    } else {
        const g = groupList(its, i => wedOf(soldDay(i)));
        body = Object.keys(g).sort().reverse().map(k => `<div class="st-acc-wk"><span>${esc(wedLab(k))} 판매 · ${g[k].length}건</span><b>+${fmt(priceSum(g[k]))}</b></div>`
            + g[k].sort((a, b) => String(soldDay(b)).localeCompare(String(soldDay(a)))).map(i => line(esc(i.itemName), dayLab(soldDay(i)) + ' 판매' + (mg ? ' → ' + esc(i.buyer || '') + (i.bossName ? ' · ' + esc(i.bossName) : '') : ''), i.bidPrice)).join('')).join('');
    }
    const tab = (m, t) => `<button onclick="Settle.accumMode('${m}')" class="st-tab${accMode === m ? ' on' : ''}">${t}</button>`;
    return `<details class="st-acc"${open ? ' open' : ''} ontoggle="Settle.accumToggle(this.open)"><summary>어떤 아이템이 팔려서 쌓였나요? <b>${its.length}건</b></summary>
        <div style="display:flex; gap:6px; padding:8px 12px;">${tab('day', '판매일순 (주차별)')}${tab('item', '아이템별 합계')}</div>
        <div style="max-height:360px; overflow-y:auto;">${body}</div></details>`;
}

// 정산 버튼 두 개: 닫혀 있으면 열고, 열려 있으면 닫음 (열려 있을 때는 버튼에 ▲ 표시)
const areaOpen = (id) => { const a = $(id); return !!(a && a.innerHTML.trim()); };
function calcToggle() { if (areaOpen('settle-calc-area')) closeCalc(); else openDist(); }
function historyToggle() { if (areaOpen('settle-history-area')) hideHistory(); else showHistory(); }
function renderCalcActions() {
    const box = $('settle-calc-actions');
    if (!box) return;
    const its = unsettledItems(), n = its.length, total = its.reduce((t, i) => t + (Number(i.bidPrice) || 0), 0);
    box.innerHTML = (canManage() ? actBtn('📊 이번 아이템 판매 금액 정산 진행' + (n ? ' (' + n + ')' : '') + (areaOpen('settle-calc-area') ? ' ▲' : ''), 'Settle.calcToggle()', '#27ae60') : '')
                  + actBtn('📋 지난 정산 내역' + (areaOpen('settle-history-area') ? ' ▲' : ''), 'Settle.historyToggle()', '#3498db');
    const acc = $('settle-accum');                                                  // 쌓인 금액: 판매는 끝났지만 아직 정산하지 않은 낙찰액의 합 (정산 완료하면 0)
    if (acc) acc.innerHTML = canManage()
        ? `<div style="background:#fff4e5; border:1px solid #f5cba7; border-radius:10px; padding:10px 14px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px;"><span style="font-size:0.85rem; color:#7f8c8d; line-height:1.4;">💰 지금 쌓인 금액<br><span style="font-size:0.72rem;">${n ? sinceText(settleHistory()) + '낙찰 완료 · 미정산 ' + n + '건' : '정산할 금액이 없습니다'}</span></span><b style="font-size:1.35rem; color:#e67e22; white-space:nowrap;">${fmt(total)} ${UNIT}</b></div>` + accumListHtml(its) : '';
}

function openCalc() {
    if (!canManage()) return;
    const items = unsettledItems();
    if (!items.length) { alert('정산할 아이템이 없습니다.\n(낙찰 완료 상태이고 아직 정산되지 않은 아이템만 대상입니다)'); return; }
    state.calcItemIds = items.map(i => String(i.id));
    state.recipients = new Set(getUsers().map(u => Number(u.id)));     // 기본: 전원
    state.calcMode = 'equal'; state.calcRatios = { jingir: 0, pandora: 0, support: 0, other: 0 }; state.calcFixed = {}; state.calcSupportPct = 50;
    renderCalc();
}
function closeCalc() { const b = $('settle-calc-area'); if (b) b.innerHTML = ''; renderCalcActions(); }

// ============================================================
// 📊 순위별 차등 분배 (분배 정산 → 분배 완료)
//   · 쌓인 금액(낙찰 완료 · 미정산 낙찰액)을, 출석률이 기준(minRate%) 이상인 사람을 3개 그룹으로 나눠 그룹별로 차등 분배
//     기본 비율: 1그룹 50% / 2그룹 30% / 3그룹 20% — 각 그룹의 몫은 그 그룹에 든 사람끼리 균등
//   · 그룹 나누기: 기준을 넘은 사람이 30명(= 그룹 인원 합계) 이상이면 상위 10·10·10명, 30명보다 적으면 전체 인원을 3등분(33%씩, 남는 사람은 앞 그룹부터)
//   · 순위는 출석률(통계 탭과 같은 값, 제외 보스 반영)이 높은 순. 점수가 같으면 공동 등수이고, 그룹 경계에 걸린 동점자는 모두 앞 그룹에 넣음
//     (예: 3그룹 경계인 30등에 동점자가 있어 3그룹이 13명이 되면, 그 13명이 3그룹 몫을 나눔)
//   · [분배 정산]을 누른 그때의 이번 주 출석률로 계산하고, [분배 완료]를 누르면 그 달의 개인별 금액으로 저장되며 누적금은 0이 됨
// ============================================================
const DIST_STEP = 10;                                              // 20명 이상 30명 미만일 때 지급 인원을 내림하는 단위 (24·25명 → 20명까지). 20명 미만은 내림 없이 전원
const DIST_DEFAULT = { minRate: 50, tiers: [{ size: 10, pct: 50 }, { size: 10, pct: 30 }, { size: 10, pct: 20 }] };
const monthKey = (d) => { d = d || new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
const rankTxt = (f, t) => f === t ? f + '등' : f + '~' + t + '등';                  // 한 명짜리 구간은 "3등"
const monthLabel = (k) => { const m = /^(\d{4})-(\d{2})/.exec(String(k || '')); return m ? m[1] + '년 ' + Number(m[2]) + '월' : ''; };
function distEntries() {
    const dm = state.distMonth;
    return getUsers().map(u => {
        const team = isTeamUser(u), st = dm && dm.stats ? dm.stats[String(u.id)] : null;
        const have = !!(st && st.total), rate = have ? Math.max(0, Math.min(100, Number(st.rate) || 0)) : 0;
        return { userId: Number(u.id), name: u.name, server: u.server || '', team: team, rate: rate };
    });
}
// 순위별 차등 분배 — 공동 순위를 "자리 값 평균"으로 계산 (같은 그룹은 균등 · 높은 그룹이 낮은 그룹보다 더 받음)
//   1) 1등~N등 "자리"마다 값을 정함: 그 그룹 몫 ÷ 그룹 정원 (비어 있는 그룹의 몫은 사람이 있는 그룹에 비율대로)
//   2) 아래 그룹이 위 그룹보다 더 받는 구조(인원이 아주 적을 때)면 이웃 자리끼리 평균을 내서 내려가기만 하게 함 (pav)
//   3) 공동 순위는 자리들을 같이 차지하므로 그 자리 값들의 평균을 똑같이 받음 → 경계에 걸린 동점도 역전·쏠림 없음
//   4) 1원 단위로 반올림하되 합계는 정확히 총액 (남는 1원은 소수 부분이 큰 사람부터, 같으면 높은 순위부터)
function pav(v) {                                              // 내려가기만 하도록: 올라가는 곳이 있으면 이웃 자리끼리 평균 (합계는 그대로)
    const blocks = [];
    v.forEach(x => {
        blocks.push({ s: x, n: 1 });
        while (blocks.length > 1 && blocks[blocks.length - 2].s / blocks[blocks.length - 2].n < blocks[blocks.length - 1].s / blocks[blocks.length - 1].n - 1e-9) {
            const b = blocks.pop(), a = blocks.pop();
            blocks.push({ s: a.s + b.s, n: a.n + b.n });
        }
    });
    const out = [];
    blocks.forEach(b => { for (let i = 0; i < b.n; i++) out.push(b.s / b.n); });
    return out;
}
function computeRank(total, entries, cfg) {
    const warnings = [], infos = [], errors = [];
    const minRate = Math.min(100, Math.max(0, Number(cfg.minRate)));
    const tiers = (cfg.tiers || DIST_DEFAULT.tiers).map(t => ({ size: Math.max(0, Math.floor(Number(t.size) || 0)), pct: Math.max(0, Number(t.pct) || 0) }));
    const pctSum = sumOf(tiers.map(t => t.pct)), cap = sumOf(tiers.map(t => t.size));
    if (Math.abs(pctSum - 100) > 0.01) errors.push(`그룹 비율의 합계가 ${Math.round(pctSum * 100) / 100}%입니다. 100%로 맞춰주세요.`);
    const disp = (a, b) => b.rate - a.rate || koCmp(a.name, b.name);                                        // 출석률 높은 순 (같은 점수 안에서의 순서는 이름순 — 표시용)
    const ranked = entries.filter(e => e.rate >= minRate).map(e => Object.assign({}, e)).sort(disp);
    const below = entries.filter(e => e.rate < minRate).sort(disp);
    ranked.forEach((e, i) => { e.rank = (i > 0 && ranked[i - 1].rate === e.rate) ? ranked[i - 1].rank : i + 1; });      // 같은 점수는 공동 등수 (예: 1, 1, 1, 4)
    const N = ranked.length, thirds = N < cap;
    const payN = !thirds ? cap : (N >= 2 * DIST_STEP ? Math.floor(N / DIST_STEP) * DIST_STEP : N);          // 지급 인원: 기준 인원(30명) 이상이면 30명까지 · 20명 이상 30명 미만이면 20명까지(24·25명 → 20명) · 20명 미만이면 전원(19명이면 19명)
    const bs = Math.floor(payN / 3), rm = payN % 3;
    const sizes = thirds ? tiers.map((t, i) => bs + (i < rm ? 1 : 0)) : tiers.map(t => t.size);               // 30명 미만이면 지급 인원을 3등분(남는 사람은 앞 그룹부터), 그 이상이면 정해 둔 그룹 인원
    const live = sizes.map(sz => sz > 0), liveSum = sumOf(tiers.map((t, i) => live[i] ? t.pct : 0));
    const usePct = tiers.map((t, i) => (live[i] && liveSum > 0) ? t.pct * 100 / liveSum : 0);                // 사람이 없는 그룹의 몫은 사람이 있는 그룹에 비율대로 (돈이 남지 않게)
    const posVal = [], posGrp = [];
    sizes.forEach((sz, g) => { for (let i = 0; i < sz && posVal.length < N; i++) { posVal.push(total * usePct[g] / 100 / sz); posGrp.push(g); } });
    while (posVal.length < N) { posVal.push(0); posGrp.push(-1); }                                           // 지급 인원(예: 30명·20명)을 넘는 자리는 0
    const val = pav(posVal), pavChanged = val.some((x, i) => Math.abs(x - posVal[i]) > 1e-6);
    const blocks = [];
    ranked.forEach((e, i) => { if (i > 0 && ranked[i - 1].rank === e.rank) blocks[blocks.length - 1].push(i); else blocks.push([i]); });
    const exact = Array(N).fill(0);
    blocks.forEach(b => { const avg = b.reduce((t, i) => t + val[i], 0) / b.length; b.forEach(i => { exact[i] = avg; }); });
    const ex6 = exact.map(x => Math.round(x * 1e6) / 1e6), amt = ex6.map(Math.floor);                       // 소수점 6자리 아래 계산 오차는 같은 값으로 취급
    if (N > 0 && Math.abs(sumOf(ex6) - total) < 1e-3) {
        let left = total - sumOf(amt);
        const ord = ex6.map((x, i) => ({ i: i, f: Math.round((x - Math.floor(x)) * 1e6) / 1e6 })).sort((a, b) => b.f - a.f || a.i - b.i);
        for (let k = 0; left > 0 && k < ord.length; k++, left--) amt[ord[k].i]++;
    }
    const rows = [], outside = [], blockOf = {};
    blocks.forEach(b => b.forEach(i => { blockOf[i] = b; }));
    ranked.forEach((e, i) => {
        const b = blockOf[i], g0 = posGrp[b[0]], g1 = posGrp[b[b.length - 1]];
        if (g0 < 0 && amt[i] === 0) { outside.push(e); return; }                                              // 정원 밖 (동점으로 정원에 걸친 사람은 평균 금액을 받으므로 지급 대상)
        rows.push({ userId: e.userId, name: e.name, server: e.server, team: e.team, rate: e.rate, score: e.score, rank: e.rank, tier: (g0 < 0 ? tiers.length : g0 + 1), tierEnd: (g1 < 0 ? tiers.length : g1 + 1), amount: amt[i] });
    });
    const exactPool = tiers.map((t, i) => total * usePct[i] / 100), pools = exactPool.map(Math.floor);
    let pl = total - sumOf(pools);                                                                            // 표시용 그룹 몫도 합계가 총액이 되게
    exactPool.map((x, i) => ({ i: i, f: x - pools[i] })).filter(o => exactPool[o.i] > 0).sort((a, b) => b.f - a.f || a.i - b.i).forEach(o => { if (pl > 0) { pools[o.i]++; pl--; } });
    const tierInfo = tiers.map((t, i) => {
        const mem = rows.filter(r => r.tier === i + 1);
        return { index: i, group: i + 1, pct: t.pct, size: sizes[i], pool: pools[i], members: mem, per: mem.map(r => r.amount), from: mem.length ? mem[0].rank : 0, to: mem.length ? mem[mem.length - 1].rank : 0 };
    });
    if (thirds && N > 0) {
        if (payN < N) infos.push(`출석률 기준을 넘은 ${N}명이 ${cap}명보다 적어서 ${DIST_STEP}명 단위로 내림해 상위 ${payN}명(동점 포함)에게 지급합니다. ${payN}명을 3등분해 1그룹 ${sizes[0]}명 · 2그룹 ${sizes[1]}명 · 3그룹 ${sizes[2]}명으로 나눴습니다.`);
        else infos.push(`출석률 기준을 넘은 ${N}명이 ${cap}명보다 적어서, 인원을 3등분해 1그룹 ${sizes[0]}명 · 2그룹 ${sizes[1]}명 · 3그룹 ${sizes[2]}명으로 나눴습니다.`);
    }
    sizes.forEach((sz, g) => { if (sz === 0 && tiers[g].pct > 0 && N > 0) infos.push(`${g + 1}그룹(${Math.round(tiers[g].pct * 10) / 10}%)에 들어갈 사람이 없어서, 그 몫은 사람이 있는 그룹에 비율대로 나눴습니다.`); });
    if (pavChanged) infos.push('인원이 적어서 아래 그룹이 위 그룹보다 많이 받게 되는 구조라, 해당 순위들은 같은 금액으로 묶었습니다. (높은 순위가 더 적게 받는 일이 없도록)');
    blocks.filter(b => b.length > 1 && posGrp[b[0]] !== posGrp[b[b.length - 1]]).forEach(b => {
        const r0 = ranked[b[0]], a = amt[b[0]];
        infos.push(`${r0.rank}등 공동 ${b.length}명은 ${posGrp[b[0]] + 1}그룹과 ${(posGrp[b[b.length - 1]] < 0 ? tiers.length : posGrp[b[b.length - 1]] + 1)}그룹 자리에 걸쳐 있어서, 걸친 자리들의 평균 금액(1인당 ${fmt(a)} ${UNIT})을 똑같이 받습니다.`);
    });
    const paid = sumOf(rows.map(r => r.amount)), unallocated = Math.max(0, total - paid);
    if (unallocated > 0 && N > 0 && !errors.length) warnings.push(`미배분 금액이 ${fmt(unallocated)} ${UNIT} 있습니다.`);
    return { rows: rows, tierInfo: tierInfo, ranked: ranked, below: below, outside: outside, cap: cap, payN: payN, N: N, thirds: thirds, sizes: sizes, minRate: minRate, tiers: tiers, unallocated: unallocated, warnings: warnings, infos: infos, errors: errors, valid: errors.length === 0 && paid > 0, paid: paid, balanced: paid + unallocated === total, eligibleN: N };
}
// ============================================================
// 📅 월 출석률 (분배 정산용) — 한 주(수~화)는 "시작하는 수요일이 속한 달"로 셈 (예: 11월 = 11/4 · 11/11 · 11/18 · 11/25 에 시작하는 주 → 11/4 ~ 12/1)
//   그 달 각 주의 출석률(%)을 더해서 주 수로 나눈 평균으로 계산 (주마다 이번 주 통계와 같은 기준: 사람 기준 · 그때의 서버 · 기록 날짜가 속한 주의 서버 배정 · 제외 보스 빠짐)
// ============================================================
function monthWeeks(mk) {                                      // 그 달에 시작하는 수~화 주들
    const m = /^(\d{4})-(\d{2})$/.exec(String(mk || ''));
    if (!m) return [];
    const y = Number(m[1]), mo = Number(m[2]), d = new Date(y, mo - 1, 1), weeks = [];
    while (d.getDay() !== 3) d.setDate(d.getDate() + 1);                              // 그 달의 첫 수요일
    while (d.getMonth() === mo - 1) {
        const st = new Date(d), en = new Date(d);
        en.setDate(st.getDate() + 6);
        weeks.push({ start: ymd(st), end: ymd(en), s: st, e: en });
        d.setDate(d.getDate() + 7);
    }
    return weeks;
}
function monthDone(mk) { const w = monthWeeks(mk); return w.length > 0 && ymd(nowD()) > w[w.length - 1].end; }          // 마지막 주(화요일)까지 끝났는지
// ── 기준 기간: 월('2026-11') 또는 관리자가 직접 정한 기간('custom|2026-11-04|2026-12-15') — 직접 정하면 시작일이 속한 주부터 종료일이 속한 주(수~화)까지 ──
function isCustomKey(k) { return typeof k === 'string' && k.indexOf('custom|') === 0; }
function customRange(k) {
    const m = /^custom\|(\d{4}-\d{2}-\d{2})\|(\d{4}-\d{2}-\d{2})$/.exec(String(k || ''));
    return m ? { start: m[1], end: m[2] } : null;
}
function periodWeeks(k) {                                      // 기준 기간에 들어가는 수~화 주들 (월 선택이면 그 달에 시작하는 주들)
    if (!isCustomKey(k)) return monthWeeks(k);
    const r = customRange(k);
    if (!r || r.start > r.end) return [];
    const a = getWeekStart(new Date(r.start + 'T00:00:00')), z = getWeekStart(new Date(r.end + 'T00:00:00')), weeks = [];
    for (const d = new Date(a); d <= z; d.setDate(d.getDate() + 7)) {
        const st = new Date(d), en = new Date(d);
        en.setDate(st.getDate() + 6);
        weeks.push({ start: ymd(st), end: ymd(en), s: st, e: en });
    }
    return weeks;
}
function periodDone(k) { const w = periodWeeks(k); return w.length > 0 && ymd(nowD()) > w[w.length - 1].end; }
function periodLabel(k) {
    if (!isCustomKey(k)) return monthLabel(k);
    const w = periodWeeks(k);
    return w.length ? '직접 설정 ' + md(w[0].s) + ' ~ ' + md(w[w.length - 1].e) : '직접 설정';
}
function periodMonthKey(k) {                                   // 월별 기록용 월: 월 선택이면 그 달, 직접 설정이면 마지막 주가 시작한 달
    if (!isCustomKey(k)) return k;
    const w = periodWeeks(k);
    return w.length ? monthKey(w[w.length - 1].s) : monthKey();
}
function distMonthOptions() {                                  // 최근 6개월(이번 달부터)
    const out = [], now = nowD();
    for (let i = 0; i < 6; i++) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1), k = monthKey(d), w = monthWeeks(k);
        if (w.length) out.push({ key: k, weeks: w, done: monthDone(k), range: w[0].start.slice(5).replace('-', '/') + ' ~ ' + w[w.length - 1].end.slice(5).replace('-', '/') });
    }
    return out;
}
function defaultDistMonth() { const o = distMonthOptions(), f = o.find(x => x.done); return (f || o[1] || o[0] || { key: monthKey() }).key; }       // 가장 최근에 "끝난" 달
async function loadDistMonth(mk) {                             // 그 달의 출석 기록과 서버 배정을 새로 읽어 사람별 월 출석률을 계산
    const token = ++state.distToken;
    state.distBusy = true; state.distSel = mk; state.distErr = '';
    renderAttendBox();
    try {
        const weeks = periodWeeks(mk);
        if (!weeks.length) throw new Error(isCustomKey(mk) ? '기간이 올바르지 않습니다. 시작일이 종료일보다 늦지 않게 입력해 주세요.' : '이 달에는 수~화 주가 없습니다.');
        if (weeks.length > 53) throw new Error('기간이 너무 깁니다. (최대 53주, 약 1년)');
        const from = weeks[0].start, to = weeks[weeks.length - 1].end;
        const raw = (await db.ref('boss_attendance').orderByKey().startAt(from).endAt(to + '\uf8ff').once('value')).val() || {};
        const keys = [];
        for (let d = new Date(weeks[0].s); ymd(d) <= to; d.setDate(d.getDate() + 1)) { const k = sunKeyOf(ymd(d)); if (!keys.includes(k)) keys.push(k); }
        const docs = {};
        await Promise.all(keys.map(async k => { docs[k] = (await db.ref('boss_schedule_assignments/' + k).once('value')).val() || {}; }));       // 그 기간이 걸치는 일~토 주의 서버 배정 (새로 읽음)
        if (token !== state.distToken) return;                                         // 그 사이 다른 달을 골랐으면 이 결과는 버림
        const data = filterExcluded(raw, from, to);
        const recs = buildRecs(data, from, to, docs, (date) => ymd(getWeekStart(new Date(date + 'T00:00:00'))));
        const us = getUsers(), ts = teamIds(), grp = {}, perWeek = {}, stats = {};
        recs.forEach(x => { (grp[x.grp] = grp[x.grp] || []).push(x); });
        Object.keys(grp).forEach(g => { perWeek[g] = personRatesCore(grp[g], us, ts); });         // 이번 주 통계와 똑같은 계산을 주마다 따로
        us.forEach(u => {                                                                         // 월 출석률 = 주별 출석률(%)을 더해서 주 수로 나눈 평균 (그 주에 대상 보스가 없던 사람은 그 주를 뺌)
            const uid = String(u.id), wk = {};
            let present = 0, total = 0, sum = 0, n = 0;
            Object.keys(perWeek).sort().forEach(g => { const x = perWeek[g][uid]; if (!x || !x.total) return; const rt = x.present / x.total * 100; wk[g] = { present: x.present, total: x.total, rate: rt }; present += x.present; total += x.total; sum += rt; n++; });
            stats[uid] = { present: present, absent: total - present, total: total, weeks: wk, weeksUsed: n, rate: n ? sum / n : 0 };
        });
        const used = new Set(recs.map(x => sunKeyOf(x.date)));
        const regCnt = (k) => Object.keys(docs[k] || {}).filter(x => String(x).indexOf('adhoc_') !== 0).length;        // 관리자 임시 출석 체크의 서버 배정(adhoc_…)은 세지 않음
        const inUse = keys.some(k => used.has(k) && regCnt(k) > 0);                // 이 달에 서버 배정이 하나라도 있으면(쓰다 만 상태) 빠진 주를 알리고, 하나도 없으면(서버 배정 대신 이미지 인식 팀 배정을 쓰는 경우) 알리지 않음
        const missing = !inUse ? [] : keys.filter(k => used.has(k) && regCnt(k) === 0).map(k => { const st = new Date(k + 'T00:00:00'), en = new Date(st); en.setDate(st.getDate() + 6); return md(st) + '~' + md(en); });
        state.distMonth = { key: mk, custom: isCustomKey(mk), label: periodLabel(mk), from: from, to: to, weeks: weeks.length, weekMeta: weeks.map(w => ({ start: w.start, end: w.end })), stats: stats, missing: missing, done: periodDone(mk), records: recs.length, at: Date.now() };
    } catch (e) {
        if (token !== state.distToken) return;
        state.distMonth = null; state.distErr = (e && e.message) ? e.message : '알 수 없는 오류';
    }
    state.distBusy = false;
    renderAttendBox();
}
function distPeriodPicker(dm) {                                  // [기준 기간] 선택(월 · 직접 설정) + 직접 설정 날짜 입력칸 — 정상 화면과 오류 화면이 같이 씀
    const mopts = distMonthOptions(), cur = dm && dm.custom ? customRange(dm.key) : null, curKey = dm ? dm.key : state.distSel;
    return '<div style="display:flex; gap:8px; align-items:center; margin-bottom:6px; flex-wrap:wrap;"><span style="font-size:0.84rem; font-weight:bold; color:#555;">📅 기준 기간</span><select id="settle-dist-month" onchange="Settle.distPickPeriod(this.value)" style="width:auto; margin:0; padding:6px 8px; border:1.5px solid #27ae60; border-radius:6px; font-size:0.84rem;">' + mopts.map(o => '<option value="' + o.key + '"' + (o.key === curKey ? ' selected' : '') + '>' + esc(monthLabel(o.key)) + ' (' + o.range + ' · ' + o.weeks.length + '주' + (o.done ? '' : ' · 진행 중') + ')</option>').join('') + '<option value="__custom"' + (dm && dm.custom ? ' selected' : '') + '>✏️ 기간 직접 설정' + (dm && dm.custom ? ' (' + esc(dm.label.replace('직접 설정 ', '')) + ')' : '') + '</option></select></div>'
        + '<div id="settle-dist-custom" style="display:' + (((dm && dm.custom) || isCustomKey(state.distSel)) ? 'flex' : 'none') + '; gap:6px; align-items:center; margin:0 0 8px; flex-wrap:wrap; font-size:0.82rem; color:#555;"><span>시작일</span><input type="date" id="settle-dist-from" value="' + (cur ? cur.start : '') + '" style="width:auto; margin:0; padding:5px 7px; border:1.5px solid #27ae60; border-radius:6px; font-size:0.82rem;"><span>종료일</span><input type="date" id="settle-dist-to" value="' + (cur ? cur.end : '') + '" style="width:auto; margin:0; padding:5px 7px; border:1.5px solid #27ae60; border-radius:6px; font-size:0.82rem;"><button type="button" onclick="Settle.distSetCustom()" style="padding:5px 12px; background:#27ae60; color:white; border:none; border-radius:6px; font-size:0.82rem; font-weight:bold; cursor:pointer;">적용</button><span style="flex-basis:100%; font-size:0.74rem; color:#95a5a6; line-height:1.5;">시작일이 속한 주(수~화)부터 종료일이 속한 주까지 모두 포함해서 계산합니다. 예) 11/4 ~ 12/15 → 수 11/4 ~ 화 12/15 (6주)</span></div>';
}
function distSetCustom() {                                     // [기간 직접 설정] 시작일·종료일을 입력하고 [적용]
    const a = $('settle-dist-from') ? $('settle-dist-from').value : '', b = $('settle-dist-to') ? $('settle-dist-to').value : '';
    if (!a || !b) { alert('시작일과 종료일을 모두 입력해 주세요.'); return; }
    if (a > b) { alert('시작일이 종료일보다 늦습니다.'); return; }
    loadDistMonth('custom|' + a + '|' + b);
}
function distPickPeriod(v) {                                   // 기준 월 선택: 월을 고르면 바로 계산, "직접 설정"을 고르면 날짜 입력칸을 보여 줌
    if (v === '__custom') {
        const box = $('settle-dist-custom');
        if (box) { box.style.display = 'flex'; const cur = state.distMonth && state.distMonth.custom ? customRange(state.distMonth.key) : null; if (!cur) { const w = state.distMonth ? [state.distMonth.from, state.distMonth.to] : ['', '']; if ($('settle-dist-from') && !$('settle-dist-from').value) $('settle-dist-from').value = w[0]; if ($('settle-dist-to') && !$('settle-dist-to').value) $('settle-dist-to').value = w[1]; } }
        return;
    }
    loadDistMonth(v);
}
function distSetMonth(mk) { loadDistMonth(mk); }

function rankCurrent() {
    const { items, total } = calcItems();
    return Object.assign({ items: items, total: total }, computeRank(total, distEntries(), state.dist));
}
async function openDist() {                                    // [분배 정산]: 모든 미정산 아이템을 한꺼번에 대상으로, 그 시점의 출석률을 새로 읽어 계산
    if (!canManage()) return;
    const items = unsettledItems();
    if (!items.length) { alert('정산할 아이템이 없습니다.\n(쌓인 금액이 0입니다. 낙찰 완료 상태이고 아직 정산되지 않은 아이템만 대상입니다)'); return; }
    ensureDist(); ensureParticipation(); ensureSupportTeam();
    state.calcItemIds = items.map(i => String(i.id));
    state.recipients = new Set(getUsers().map(u => Number(u.id)));
    state.calcMode = 'rank'; state.calcRatios = { jingir: 0, pandora: 0, support: 0, other: 0 }; state.calcFixed = {}; state.calcSupportPct = 50;
    renderCalc();
    state.distMonth = null;
    await loadDistMonth(defaultDistMonth());                   // 가장 최근에 끝난 달의 월 출석률을 지금 새로 읽음 (읽는 동안 "불러오는 중…")
}
function distRecalc() { loadDistMonth(state.distSel || defaultDistMonth()); }
function renderAttendBox() {
    const box = $('settle-attend-box');
    if (!box || state.calcMode !== 'rank') return;
    const sb = $('settle-save-btn'), setSave = (on) => { if (sb) { sb.disabled = !on; sb.style.opacity = on ? '' : '0.45'; } };
    if (state.distBusy || !state.distMonth) {
        const err = !state.distBusy && state.distErr;
        box.innerHTML = err ? '<div style="padding:12px 0;">' + distPeriodPicker(null) + '<div style="padding:6px 12px; text-align:center; color:#c0392b; font-size:0.88rem;">❌ 출석률을 불러오지 못했습니다: ' + esc(state.distErr) + '<div style="margin-top:6px;">' + actBtn('🔄 다시 시도', 'Settle.distRecalc()', '#5D6D7E') + '</div></div></div>' : '<div style="padding:12px; text-align:center; color:#7f8c8d; font-size:0.88rem;">⏳ ' + esc(monthLabel(state.distSel) || '선택한 달') + ' 출석률을 불러와서 계산하는 중…</div>';
        setSave(false);
        return;
    }
    const c = rankCurrent(), r1 = (x) => Math.round(Number(x) * 10) / 10;
    const range = (arr) => arr.length ? fmt(Math.min.apply(null, arr)) + (Math.min.apply(null, arr) !== Math.max.apply(null, arr) ? ' ~ ' + fmt(Math.max.apply(null, arr)) : '') : '-';
    const ex = partExcludeMap(), exNames = Object.keys(ex).map(k => ex[k]);
    const dm = state.distMonth, when = new Date(dm.at), hm = String(when.getHours()).padStart(2, '0') + ':' + String(when.getMinutes()).padStart(2, '0');
    const monthSel = distPeriodPicker(dm);
    const monthNote = (dm.done ? '' : '<div style="font-size:0.76rem; color:#d35400; margin-top:3px;">⚠️ 아직 끝나지 않은 기간입니다. 지금까지의 출석 기록으로 계산했어요. (정산은 마지막 주(화요일)가 끝난 뒤에 하는 것을 권장합니다)</div>') + (dm.missing.length ? '<div style="font-size:0.76rem; color:#d35400; margin-top:3px;">⚠️ 서버 배정이 올라와 있지 않은 주: ' + esc(dm.missing.join(', ')) + ' — 이 주의 보스는 모든 서버를 대상으로 계산했어요. 서버 배정 화면에서 배정을 올리면 자동으로 정확해집니다. (🔄 다시 계산)</div>' : '');
    const detRows = getUsers().map(u => ({ u: u, st: dm.stats[String(u.id)] })).filter(x => x.st && x.st.total > 0).sort((a, b) => b.st.rate - a.st.rate || koCmp(a.u.name, b.u.name));
    const weekDetail = detRows.length ? `<details style="margin-top:6px; font-size:0.78rem; color:#7f8c8d;"><summary style="cursor:pointer;">📊 사람별 주차 내역 보기 (왜 이 출석률인지)</summary><div style="margin-top:4px; max-height:260px; overflow-y:auto; line-height:1.75;">${detRows.map(x => { const parts = (dm.weekMeta || []).map(w => { const c = (x.st.weeks || {})[w.start]; return c && c.total ? md(new Date(w.start + 'T00:00:00')) + '주 ' + r1(c.rate) + '% (' + c.present + '/' + c.total + ')' : ''; }).filter(Boolean).join(' · '); return `<div><b style="color:#2c3e50;">${esc(x.u.name)}</b> ${r1(x.st.rate)}% <span style="color:#95a5a6;">(${x.st.weeksUsed}주 평균)</span> <span style="color:#95a5a6;">— ${parts}</span></div>`; }).join('')}</div></details>` : '';
    const medal = ['🥇', '🥈', '🥉'], tieCount = {};
    c.ranked.forEach(r => { tieCount[r.rank] = (tieCount[r.rank] || 0) + 1; });
    box.innerHTML = monthSel + `
        <div style="background:#f0fff4; border:1px solid #a9dfbf; border-radius:8px; padding:10px 12px; font-size:0.84rem; line-height:1.65;">
            <div>쌓인 금액 <b>${fmt(c.total)} ${UNIT}</b> → 출석률 <b>${r1(c.minRate)}% 이상</b> <b>${c.N}명</b>을 ${c.payN < c.N || !c.thirds ? '상위 <b>' + c.payN + '명(동점 포함)</b>을 3그룹으로 나눠' : '<b>3그룹</b>으로 나눠'} 그룹별로 차등 분배</div>
            ${c.tierInfo.map(t => `<div>${medal[t.index] || '▪️'} <b>${t.group}그룹</b>${t.members.length ? ' (' + (t.from === t.to ? t.from : t.from + '~' + t.to) + '등)' : ''} · ${r1(t.pct)}% (${fmt(t.pool)}) → ${t.members.length ? '<b>' + t.members.length + '명</b> · 1인당 <b style="color:#27ae60;">' + range(t.per) + '</b>' : '<span style="color:#c0392b;">해당 없음</span>'}</div>`).join('')}
            <div style="font-size:0.74rem; color:#7f8c8d; margin-top:3px;">출석률 기준: <b>${esc(dm.label)}</b> (수 ${esc(md(new Date(dm.from + 'T00:00:00')))} ~ 화 ${esc(md(new Date(dm.to + 'T00:00:00')))} · ${dm.weeks}주 평균) · ${hm} 계산${exNames.length ? ' · 출석률에서 제외한 보스: ' + esc(exNames.join(', ')) : ''}${monthNote}<br>기준 기간의 출석률은 그 기간 각 주의 출석률(%)을 더해서 주 수로 나눈 평균입니다 (그 주에 대상 보스가 없던 사람은 그 주를 뺍니다). 아직 진행하지 않은 보스는 계산하지 않습니다. 순위는 출석률이 높은 순입니다. 점수(출석률)가 같으면 공동 등수이고 같은 금액을 받습니다. 같은 그룹은 균등하게 나누고, 높은 그룹이 낮은 그룹보다 더 받습니다.</div>
            <div style="display:flex; gap:6px; margin-top:6px; flex-wrap:wrap;">${actBtn('🔄 다시 계산', 'Settle.distRecalc()', '#5D6D7E')}${isAdmin ? actBtn('⚙️ 분배 기준', 'Settle.openDistSettings()', '#8e44ad') : ''}</div>
        </div>
        ${c.rows.length ? `<div style="max-height:320px; overflow-y:auto; border:1px solid #eee; border-radius:8px; margin-top:8px;">
            <div style="display:flex; gap:6px; padding:6px 10px; background:#f8f9fa; font-size:0.74rem; color:#7f8c8d; font-weight:bold; position:sticky; top:0;"><span style="width:40px;">등수</span><span style="flex:1;">이름 · 출석률</span><span style="width:70px; text-align:right;">받을 금액</span></div>
            ${c.rows.map(r => `<div class="settle-attend-row" data-rank="${r.rank}" data-tier="${r.tier}" data-amt="${r.amount}" style="display:flex; align-items:center; gap:6px; padding:6px 10px; border-top:1px solid #f3f3f3; font-size:0.84rem;"><span style="width:40px; color:#2c3e50;"><b>${r.rank}</b>${tieCount[r.rank] > 1 ? '<br><span style="font-size:0.66rem; color:#d35400;">공동</span>' : ''}</span><span style="flex:1; min-width:0;"><span style="word-break:keep-all;">${esc(r.name)}</span><br><span style="font-size:0.72rem; color:#7f8c8d;">${r1(r.rate)}%${r.team ? ' <span style="padding:1px 6px; background:#d5f5e3; color:#1e8449; border-radius:4px; font-size:0.68rem; font-weight:bold;">지원조</span>' : ''} · ${r.tier}그룹</span></span><b style="width:70px; text-align:right; color:#27ae60;">${fmt(r.amount)}</b></div>`).join('')}
        </div>` : '<div style="margin-top:8px; padding:10px; color:#c0392b; font-size:0.85rem; text-align:center;">받을 사람이 없습니다. 출석률 기준을 낮춰 주세요.</div>'}
        ${c.outside.length ? `<details style="margin-top:6px; font-size:0.78rem; color:#7f8c8d;"><summary style="cursor:pointer;">출석률은 충족했지만 상위 ${c.payN}명(동점 포함) 밖인 ${c.outside.length}명</summary><div style="margin-top:4px; line-height:1.7;">${c.outside.map(r => esc(r.name) + ' <span style="color:#95a5a6;">' + r1(r.rate) + '%</span>').join(' · ')}</div></details>` : ''}
        ${c.below.length ? `<details style="margin-top:6px; font-size:0.78rem; color:#7f8c8d;"><summary style="cursor:pointer;">출석률 ${r1(c.minRate)}% 미만이라 제외된 ${c.below.length}명</summary><div style="margin-top:4px; line-height:1.7;">${c.below.map(r => esc(r.name) + ' <span style="color:#95a5a6;">' + r1(r.rate) + '%</span>').join(' · ')}</div></details>` : ''}
        ${weekDetail}
        <div style="margin-top:6px; font-size:0.8rem; color:#555;">총액 <b>${fmt(c.total)}</b> = 지급 <b>${fmt(c.paid)}</b> + 미배분 <b style="color:${c.unallocated ? '#c0392b' : '#555'};">${fmt(c.unallocated)}</b></div>
        ${c.errors.map(m => `<div style="color:#c0392b; font-size:0.8rem; margin-top:3px;">⛔ ${esc(m)}</div>`).join('')}
        ${c.infos.map(m => `<div style="color:#2471a3; font-size:0.8rem; margin-top:3px;">ℹ️ ${esc(m)}</div>`).join('')}
        ${c.warnings.map(m => `<div style="color:#d35400; font-size:0.8rem; margin-top:3px;">⚠️ ${esc(m)}</div>`).join('')}`;
    setSave(c.valid && c.balanced);
}
const DIST_LAB = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:12px 0 4px;';
function distFormHtml(pfx) {                                   // 분배 기준 폼: pfx = 입력칸 ID 머리말 (창: 'settle-dist', 관리 탭 카드: 'pd')
    const d = state.dist, sm = 'width:100%; margin:0; padding:7px 8px; border:2px solid #ddd; border-radius:6px; font-size:0.9rem; box-sizing:border-box; text-align:right;';
    return `
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0; line-height:1.55;">[이번 아이템 판매 금액 정산 진행]에서 <b>출석률에 따라 쌓인 금액을 나누는 방식</b>입니다. 출석률이 <b>기준 이상</b>인 사람을 출석률 순으로 줄 세워 <b>3개 그룹</b>으로 나누고, <b>그룹마다 정한 비율</b>로 나눕니다. 각 그룹의 몫은 그 그룹에 든 사람끼리 균등합니다.<br>기준을 넘은 사람이 <b>그룹 인원의 합계(기본 30명) 이상</b>이면 <b>상위 30명(동점 포함)까지</b> 정해 둔 인원대로(1그룹 10명·2그룹 10명·3그룹 10명) 지급하고, <b>20명 이상 30명 미만이면 상위 20명까지</b>(예: 24·25명이면 20등까지) 지급하고 그 20명을 3등분합니다(7/7/6). <b>20명 미만이면 전원</b>에게 지급하고 그 인원을 3등분합니다(남는 인원은 1그룹부터 한 명씩, 예: 19명이면 7/6/6).<br><b>출석률이 같은 사람은 같은 등수</b>이고, 같이 차지한 자리의 금액을 합쳐서 똑같이 나눕니다. 그룹 경계에 걸린 동점은 걸친 자리들의 평균 금액을 받습니다.</p>
        <label style="${DIST_LAB}">출석률 기준 (% 이상)</label>
        <input type="number" id="${pfx}-min" min="0" max="100" step="1" value="${d.minRate}" oninput="Settle.distDemo('${pfx}')" style="${inputStyle}">
        <label style="${DIST_LAB}">그룹별 인원과 분배 비율</label>
        <div style="display:grid; grid-template-columns:44px 1fr 1fr; gap:6px 10px; font-size:0.8rem; color:#7f8c8d; align-items:center;">
            <span></span><span>그룹 인원 (명)</span><span>분배 비율 (%)</span>
            ${d.tiers.map((t, i) => `<b style="color:#2c3e50;">${i + 1}그룹</b><input type="number" id="${pfx}-size-${i}" min="1" max="200" step="1" value="${t.size}" oninput="Settle.distDemo('${pfx}')" style="${sm}"><input type="number" id="${pfx}-pct-${i}" min="0" max="100" step="0.5" value="${t.pct}" oninput="Settle.distDemo('${pfx}')" style="${sm}">`).join('')}
        </div>
        <div id="${pfx}-demo" style="margin-top:10px; font-size:0.8rem; color:#555; line-height:1.6;"></div>`;
}
async function openDistSettings() {
    if (!(await requireAdmin())) return;
    showModal(`
        <h3 style="margin:0 0 6px; color:#2c3e50;">⚙️ 분배 기준</h3>
        ${distFormHtml('settle-dist')}
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('저장', "Settle.saveDistSettings('settle-dist')", '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('기본값', "Settle.resetDistSettings('settle-dist')", '#7f8c8d').replace('padding:6px 11px', 'padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'padding:11px')}
        </div>`);
    distDemo('settle-dist');
}
function distFormRead(pfx) {                                   // 입력값 읽기 (잘못되면 { error })
    pfx = pfx || 'settle-dist';
    const m = $(pfx + '-min');
    if (!m) return null;
    const minRate = Number(m.value), tiers = [];
    if (m.value.trim() === '' || isNaN(minRate) || minRate < 0 || minRate > 100) return { error: '출석률 기준은 0~100 사이의 숫자로 입력하세요.' };
    for (let i = 0; i < DIST_DEFAULT.tiers.length; i++) {
        const sz = $(pfx + '-size-' + i), pc = $(pfx + '-pct-' + i);
        if (!sz || !pc) return null;
        const size = Number(sz.value), pct = Number(pc.value);
        if (sz.value.trim() === '' || !Number.isInteger(size) || size < 1 || size > 200) return { error: '그룹 인원은 1 이상의 정수로 입력하세요.' };
        if (pc.value.trim() === '' || isNaN(pct) || pct < 0 || pct > 100) return { error: '분배 비율은 0~100 사이의 숫자로 입력하세요.' };
        tiers.push({ size: size, pct: pct });
    }
    const sum = sumOf(tiers.map(t => t.pct));
    if (Math.abs(sum - 100) > 0.01) return { error: '그룹 비율의 합계가 ' + (Math.round(sum * 100) / 100) + '%입니다. 100%로 맞춰주세요.' };
    return { minRate: minRate, tiers: tiers };
}
function distDemo(pfx) {
    pfx = pfx || 'settle-dist';
    const el = $(pfx + '-demo'), f = distFormRead(pfx);
    if (!el) return;
    if (!f || f.error) { el.innerHTML = f && f.error ? '<span style="color:#c0392b;">⛔ ' + esc(f.error) + '</span>' : ''; return; }
    el.innerHTML = '예) 1,000 ' + UNIT + ' → ' + f.tiers.map((t, i) => (i + 1) + '그룹 <b>' + fmt(Math.round(1000 * t.pct / 100)) + '</b>').join(' · ') + '<br>(출석률 ' + f.minRate + '% 이상인 사람만 · 기준 인원 ' + f.tiers.map(t => t.size).join('·') + '명까지 · 20명 이상 30명 미만이면 20명까지 · 20명 미만이면 전원 3등분 · 그룹 안에서는 균등)';
}
async function saveDistSettings(pfx) {
    pfx = pfx || 'settle-dist';
    const f = distFormRead(pfx);
    if (!f) return;
    if (f.error) { alert(f.error); return; }
    if (!(await requireAdmin())) return;
    try { await db.ref('hunter_config/distribution').set({ minRate: f.minRate, tiers: f.tiers }); if (pfx === 'settle-dist') closeModal(); else distCardMsg('✅ 저장했습니다.'); }
    catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
async function resetDistSettings(pfx) {
    pfx = pfx || 'settle-dist';
    if (!(await requireAdmin())) return;
    try { await db.ref('hunter_config/distribution').remove(); if (pfx === 'settle-dist') closeModal(); else distCardMsg('✅ 기본값으로 되돌렸습니다.'); }
    catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
// ── 관리 탭 [💰 분배 비율] 카드: 출석률에 따른 분배 비율을 언제든 조절 (분배 정산 화면의 ⚙️ 분배 기준과 같은 설정) ──
function distCardMsg(t) {
    const m = $('pd-msg');
    if (!m) return;
    m.textContent = t;
    clearTimeout(distCardMsg.t);
    distCardMsg.t = setTimeout(() => { const x = $('pd-msg'); if (x) x.textContent = ''; }, 3500);
}
function renderDistCard(force) {
    const acc = $('acc-dist'), body = $('pd-body'), badge = $('pd-badge');
    if (!acc || !body) return;
    if (!isAdmin) { acc.style.display = 'none'; return; }
    acc.style.display = '';
    ensureDist();
    const sig = JSON.stringify(state.dist);
    if (!force && body.dataset.sig === sig) return;
    const act = document.activeElement;
    if (!force && act && body.contains(act)) return;                               // 입력 중에는 덮어쓰지 않음
    body.dataset.sig = sig;
    const d = state.dist;
    if (badge) badge.textContent = '출석률 ' + (Math.round(d.minRate * 10) / 10) + '% 이상 · ' + d.tiers.map(t => (Math.round(t.pct * 10) / 10)).join(' / ') + '%';
    body.innerHTML = `<div style="margin-top:12px;">${distFormHtml('pd')}
        <div style="display:flex; gap:8px; margin-top:14px; align-items:center; flex-wrap:wrap;">
            ${actBtn('저장', "Settle.saveDistSettings('pd')", '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('기본값', "Settle.resetDistSettings('pd')", '#7f8c8d').replace('padding:6px 11px', 'padding:11px')}
        </div>
        <div id="pd-msg" style="margin-top:8px; font-size:0.8rem; color:#27ae60; min-height:1.1em;"></div>
        <div style="margin-top:2px; font-size:0.74rem; color:#95a5a6; line-height:1.5;">여기서 바꾼 값은 아이템/정산 탭의 [이번 아이템 판매 금액 정산 진행]에 바로 적용됩니다. (정산 화면의 [⚙️ 분배 기준]에서도 같은 설정을 바꿀 수 있어요)</div></div>`;
    distDemo('pd');
}
function initDistAdmin() {                                     // "출석률 설정" 카드 바로 아래에 만듦
    if ($('acc-dist')) return;
    const anchor = $('acc-part') || $('acc-backup') || $('acc-export') || $('acc-items');
    if (!anchor) return;
    const acc = document.createElement('div');
    acc.className = 'accordion-card';
    acc.id = 'acc-dist';
    acc.style.display = 'none';
    acc.innerHTML = `
        <div class="accordion-header" onclick="toggleAccordion('acc-dist')">
            <h2>💰 분배 비율 (출석률 기준) <span id="pd-badge" style="display:block; font-size:0.76rem; font-weight:normal; color:#8e44ad; margin-top:2px;"></span></h2>
            <span class="accordion-arrow">▼</span>
        </div>
        <div class="accordion-body"><div id="pd-body"></div></div>`;
    anchor.insertAdjacentElement('afterend', acc);
}
async function saveRankSettlement() {                          // [분배 완료]
    if (!(await requireManage())) return;
    if (state.distBusy || !state.distMonth) { alert('출석률을 불러오는 중입니다. 잠시 뒤에 다시 눌러 주세요.'); return; }
    const dm = state.distMonth, c = rankCurrent(), items = c.items, total = c.total, pays = c.rows.filter(r => r.amount > 0), month = periodMonthKey(dm.key);          // 분배 기준 월 = 출석률을 계산한 달 (예: 12월 2일에 11월분을 정산하면 11월 분배)
    if (!items.length) { alert('정산할 아이템이 없습니다. (이미 정산되었을 수 있습니다)'); return; }
    if (c.errors.length) { alert(c.errors[0]); return; }
    if (!pays.length) { alert('받을 사람이 없습니다. 출석률 기준을 낮춰 주세요.'); return; }
    if (!c.balanced) { alert('금액 계산이 맞지 않습니다. (배분 합계 ' + fmt(c.paid) + ' + 미배분 ' + fmt(c.unallocated) + ' ≠ 총액 ' + fmt(total) + ')'); return; }
    if (c.unallocated > 0 && !confirm(`미배분 금액이 ${fmt(c.unallocated)} ${UNIT} 있습니다. (해당하는 사람이 없는 그룹의 몫)\n이 금액은 누구에게도 지급되지 않습니다. 그대로 분배를 완료할까요?`)) return;
    if (!dm.done && !confirm(`${dm.label}은(는) 아직 끝나지 않은 기간입니다. (마지막 주가 ${md(new Date(dm.to + 'T00:00:00'))} 화요일에 끝납니다)\n지금까지의 기록으로 분배를 완료할까요?`)) return;
    if (!confirm(`${dm.custom ? dm.label : monthLabel(month)} 분배를 완료할까요?\n출석률은 ${dm.custom ? dm.label : monthLabel(month)}(${dm.weeks}주, 수 ${md(new Date(dm.from + 'T00:00:00'))} ~ 화 ${md(new Date(dm.to + 'T00:00:00'))}) 각 주 출석률의 평균 기준입니다.\n쌓인 금액 ${fmt(total)} ${UNIT}을(를) 출석률 ${Math.round(c.minRate * 10) / 10}% 이상 ${pays.length}명에게 그룹별로 나눕니다.\n${c.tierInfo.filter(t => t.members.length).map(t => '· ' + t.group + '그룹 ' + (Math.round(t.pct * 10) / 10) + '% (' + fmt(t.pool) + ') → ' + t.members.length + '명').join('\n')}\n(분배 완료 후 쌓인 금액은 0이 되고, 같은 아이템은 다시 정산되지 않습니다)`)) return;
    try {
        const fresh = await Promise.all(items.map(i => db.ref('boss_storage/' + i.id + '/settledId').once('value')));       // 다른 사람이 먼저 정산했는지 서버 값으로 재확인
        if (fresh.some(x => x.val())) { alert('다른 사람이 이미 정산한 아이템이 포함되어 있습니다. 화면을 새로 연 뒤 다시 시도하세요.'); return; }
        const sidv = 'S' + Date.now(), recMap = {};
        pays.forEach(d => {
            recMap['u' + d.userId] = { userId: d.userId, name: d.name, server: d.server, amount: d.amount, received: false, rate: Math.round(d.rate * 10) / 10, rank: d.rank, tier: d.tier };
            if (d.team) recMap['u' + d.userId].team = true;                                                                  // 정산 당시 지원조 (이후 명단이 바뀌어도 기록 유지)
        });
        const record = {
            id: sidv, createdAt: nowIso(), month: month, totalAmount: total, count: pays.length, mode: 'rank',
            items: items.map(i => ({ id: String(i.id), itemName: i.itemName, bossName: i.bossName, bossServer: i.bossServer || '', bossVariant: i.bossVariant || '', date: i.date, buyer: i.buyer, bidPrice: i.bidPrice })),
            recipients: recMap,
            rank: { minRate: c.minRate, eligible: c.eligibleN, paidCap: c.payN, thirds: c.thirds, week: dm.label + ' (수 ' + md(new Date(dm.from + 'T00:00:00')) + ' ~ 화 ' + md(new Date(dm.to + 'T00:00:00')) + ' · ' + dm.weeks + '주)', basis: { type: dm.custom ? 'custom' : 'month', avg: 'weekly', month: month, from: dm.from, to: dm.to, weeks: dm.weeks }, method: 'tieAvg', tiers: c.tierInfo.map(t => ({ group: t.group, from: t.from, to: t.to, pct: t.pct, pool: t.pool, count: t.members.length })) }
        };
        if (c.unallocated) record.unallocated = c.unallocated;
        const updates = {};
        updates['boss_settlement/' + sidv] = record;
        items.forEach(i => { updates['boss_storage/' + i.id + '/settledId'] = sidv; });
        await db.ref().update(updates);
        logAct('settle', monthLabel(month) + ' 분배: 아이템 ' + items.length + '개 ' + fmt(total) + ' ' + UNIT + ' → ' + pays.length + '명');
        closeCalc();
        renderCalcActions();
        alert('✅ ' + (dm.custom ? dm.label : monthLabel(month)) + ' 분배가 완료되었습니다.\n쌓인 금액이 0으로 바뀌었어요.');
        showHistory();
    } catch (e) {
        alert('❌ 분배 저장 실패: ' + e.message);
    }
}



function renderCalc() {
    const box = $('settle-calc-area');
    if (!box) return;
    const { items, total } = calcItems();
    const us = getUsers().slice().sort((a, b) => koCmp(a.name, b.name));
    const ts = new Set(state.supportTeam.map(Number));
    const showOther = us.some(u => groupOf(u, ts) === 'other');
    const inp = 'width:70px; margin:0; padding:5px 7px; border:2px solid #ddd; border-radius:6px; font-size:0.85rem; text-align:right; box-sizing:border-box;';
    box.innerHTML = `
    <div style="border:2px solid #27ae60; border-radius:10px; overflow:hidden; margin-bottom:12px;">
        <div style="background:#2c3e50; color:white; padding:10px 14px; display:flex; justify-content:space-between; align-items:center;">
            <span style="font-size:0.88rem;">정산 대상 ${items.length}개 · 총 낙찰액</span>
            <b style="font-size:1.1rem;">${fmt(total)} ${UNIT}</b>
        </div>
        <div style="padding:8px 14px; font-size:0.82rem;">
            ${items.map(i => `<div style="display:flex; justify-content:space-between; gap:8px; padding:3px 0; border-bottom:1px dashed #eee;"><span>${esc(i.itemName)}${i.bossVariant ? ' (' + esc(i.bossVariant) + ')' : ''} → ${esc(i.buyer)}</span><b style="color:#2980b9;">${fmt(i.bidPrice)}</b></div>`).join('')}
        </div>
        <div style="padding:0 14px 10px;">
            <div style="font-size:0.85rem; font-weight:bold; margin:6px 0;">⚖️ 분배 방식</div>
            <div style="display:flex; gap:6px; margin-bottom:6px;">
                <button id="settle-mode-rank" onclick="Settle.setCalcMode('rank')" style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-weight:bold; font-size:0.8rem;">순위 분배</button>
                <button id="settle-mode-equal" onclick="Settle.setCalcMode('equal')" style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-weight:bold; font-size:0.85rem;">균등 배분</button>
                <button id="settle-mode-support" onclick="Settle.setCalcMode('support')" style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-weight:bold; font-size:0.85rem;">지원조 비율</button>
                <button id="settle-mode-ratio" onclick="Settle.setCalcMode('ratio')" style="flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-weight:bold; font-size:0.85rem;">서버별 비율</button>
            </div>
            <div id="settle-support-box" style="display:none; background:#f8f9fa; border-radius:8px; padding:8px 10px; margin-bottom:6px;">
                <div style="font-size:0.78rem; color:#7f8c8d; margin-bottom:6px; line-height:1.5;">지원조는 정산 금액의 아래 비율만큼 받고, 나머지 인원은 그 비율을 뺀 나머지를 나눠 받습니다. (각 몫 안에서는 균등)</div>
                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; font-size:0.85rem;"><span>🤝 지원조 몫</span><span><input type="number" id="settle-support-pct" min="0" max="100" step="0.5" value="${Number(state.calcSupportPct) || 0}" oninput="Settle.setSupportPct(this.value)" style="${inp}"> %</span></div>
                <div id="settle-support-info" style="font-size:0.8rem; color:#555; margin-top:6px; line-height:1.6;"></div>
                <div style="font-size:0.74rem; color:#95a5a6; margin-top:4px;">지원조 명단은 관리 탭의 <b>[지원조 명단 관리]</b>에서 관리자만 설정할 수 있습니다.${isAdmin ? ' ' + actBtn('🤝 지원조 명단 관리 열기', 'Settle.openSupportAdmin()', '#8e44ad') : ''}</div>
            </div>
            <div id="settle-ratio-box" style="display:none; background:#f8f9fa; border-radius:8px; padding:8px 10px; margin-bottom:6px;">
                <div style="font-size:0.78rem; color:#7f8c8d; margin-bottom:6px; line-height:1.5;">서버마다 몫(%)을 정하면, 각 몫을 그 서버 대상자끼리 균등하게 나눕니다.<br><b style="color:#1e8449;">지원 몫은 서버가 아니라 [지원조 명단 관리] 명단 기준</b>입니다. 지원조는 서버와 상관없이 지원 몫을 받고, 진기르·판도라 몫에서는 빠집니다.</div>
                <div id="settle-ratio-info" style="font-size:0.78rem; color:#555; margin-bottom:6px; line-height:1.6;"></div>
                ${RATIO_GROUPS.filter(([g]) => g !== 'other' || showOther).map(([g, n]) => `<div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:3px 0; font-size:0.85rem;"><span>${g === 'support' ? '지원 <small style="color:#1e8449; font-weight:bold;">(지원조)</small>' : n}</span><span><input type="number" id="settle-ratio-${g}" min="0" max="100" step="0.5" value="${Number(state.calcRatios[g]) || 0}" oninput="Settle.setRatio('${g}', this.value)" style="${inp}"> %</span></div>`).join('')}
                <div style="display:flex; justify-content:space-between; align-items:center; margin-top:6px; font-size:0.82rem;"><span id="settle-ratio-sum"></span>${actBtn('대상 인원 비례로 채우기', 'Settle.fillRatioByHeadcount()', '#5D6D7E')}</div>
            </div>
            <div id="settle-attend-box" style="display:none; margin-bottom:6px;"></div>
            <div id="settle-rcpt-wrap">
            <div style="font-size:0.85rem; font-weight:bold; margin:8px 0 6px;">👥 정산 대상자 <span id="settle-rcpt-count" style="color:#27ae60;"></span></div>
            <div style="font-size:0.76rem; color:#7f8c8d; margin-bottom:6px; line-height:1.5;">오른쪽 칸에 금액을 입력하면 그 사람에게는 <b>그 금액</b>을 줍니다. (직접 지정한 금액을 먼저 빼고 남은 금액을 위 방식으로 나눕니다. 비워두면 자동)</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
                ${actBtn('전체 선택', 'Settle.setRecipientsAll(true)', '#5D6D7E')}
                ${actBtn('전체 해제', 'Settle.setRecipientsAll(false)', '#95a5a6')}
                ${Object.keys(SERVERS).map(k => actBtn((k === 'support' ? '지원조' : SERVERS[k].name) + '만', `Settle.setRecipientsServer('${k}')`, SERVERS[k].color)).join('')}
            </div>
            <div id="settle-rcpt-list" style="max-height:240px; overflow-y:auto; border:1px solid #eee; border-radius:8px;">
                ${us.map(u => `<div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:5px 10px; border-bottom:1px solid #f5f5f5;">
                    <label style="display:flex; align-items:center; gap:8px; cursor:pointer; flex:1; min-width:0;">
                        <input type="checkbox" style="${cbStyle}" data-uid="${Number(u.id)}" ${state.recipients.has(Number(u.id)) ? 'checked' : ''} onchange="Settle.toggleRecipient(${Number(u.id)}, this.checked)"> <span>${esc(u.name)}${serverBadge(u.server)}${state.supportTeam.includes(Number(u.id)) ? ' <span class="settle-team-badge" style="display:none; padding:1px 6px; background:#d5f5e3; color:#1e8449; border-radius:4px; font-size:0.7rem; font-weight:bold;">지원조</span>' : ''}</span></label>
                    <input type="number" data-fix="${Number(u.id)}" min="0" step="1" oninput="Settle.setFixed(${Number(u.id)}, this.value)" style="${inp} width:96px;" title="이 사람에게 줄 금액을 직접 지정">
                </div>`).join('')}
            </div>
            </div>
            <div id="settle-calc-preview" style="margin-top:10px;"></div>
        </div>
        <div style="padding:10px 14px; border-top:1px solid #eee; display:flex; gap:8px;">
            ${actBtn('✅ 분배 완료', 'Settle.saveSettlement()', '#27ae60').replace('<button', '<button id="settle-save-btn"')}
            ${actBtn('닫기', 'Settle.closeCalc()', '#95a5a6')}
        </div>
    </div>`;
    renderCalcModeUi();
    renderCalcPreview();
    renderCalcActions();
}

function renderCalcModeUi() {
    const on = 'background:#2c3e50; color:white; border:2px solid #2c3e50;', off = 'background:white; color:#2c3e50; border:2px solid #d5d8dc;';
    const css = ' flex:1; padding:8px 4px; border-radius:8px; cursor:pointer; font-weight:bold; font-size:0.8rem;';
    ['rank', 'equal', 'support', 'ratio'].forEach(m => { const b = $('settle-mode-' + m); if (b) b.style.cssText = (state.calcMode === m ? on : off) + css; });
    const rb2 = $('settle-ratio-box'), sb = $('settle-support-box'), ab = $('settle-attend-box'), rw = $('settle-rcpt-wrap'), pv = $('settle-calc-preview');
    if (rb2) rb2.style.display = state.calcMode === 'ratio' ? 'block' : 'none';
    if (sb) sb.style.display = state.calcMode === 'support' ? 'block' : 'none';
    if (ab) ab.style.display = state.calcMode === 'rank' ? 'block' : 'none';
    if (rw) rw.style.display = state.calcMode === 'rank' ? 'none' : 'block';                       // 출석 기준은 대상자를 출석률로 자동 결정 (직접 고르지 않음)
    if (pv) pv.style.display = state.calcMode === 'rank' ? 'none' : 'block';
    document.querySelectorAll('.settle-team-badge').forEach(b => { b.style.display = (state.calcMode === 'support' || state.calcMode === 'ratio') ? 'inline' : 'none'; });
    RATIO_GROUPS.forEach(([g]) => { const el = $('settle-ratio-' + g); if (el && document.activeElement !== el) el.value = Number(state.calcRatios[g]) || 0; });
    const sp = $('settle-support-pct'); if (sp && document.activeElement !== sp) sp.value = Number(state.calcSupportPct) || 0;
}
function setCalcMode(m) {
    state.calcMode = (m === 'ratio' || m === 'support' || m === 'rank') ? m : 'equal';
    if (state.calcMode === 'ratio' && RATIO_GROUPS.every(([g]) => !Number(state.calcRatios[g]))) fillRatioByHeadcount();
    renderCalcModeUi();
    if (state.calcMode === 'rank') {                                                               // 출석 기준으로 바꾸면 그때의 출석을 새로 읽어서 계산
        if (!state.partStats || !state.partAt || Date.now() - state.partAt > 60000) partLoad(true);
        renderAttendBox();
    } else renderCalcPreview();
}
function setSupportPct(v) {
    state.calcSupportPct = (v === '' || v === null) ? 0 : Math.max(0, Number(v) || 0);
    renderCalcPreview();
}
function fillRatioByHeadcount() {                              // 선택된 대상자 수에 비례 (결과는 균등 배분과 같아짐) → 여기서 숫자만 고쳐 쓰면 됨
    const recips = getUsers().filter(u => state.recipients.has(Number(u.id)));
    const n = recips.length;
    if (!n) return;
    const ts = new Set(state.supportTeam.map(Number));
    const cnt = {}; RATIO_GROUPS.forEach(([g]) => { cnt[g] = recips.filter(u => groupOf(u, ts) === g).length; });
    const pct = {}; let used = 0, big = 'jingir';
    RATIO_GROUPS.forEach(([g]) => { pct[g] = Math.floor(cnt[g] / n * 1000) / 10; used += pct[g]; if (cnt[g] > cnt[big]) big = g; });
    pct[big] = Math.round((pct[big] + (100 - used)) * 10) / 10;       // 합계가 정확히 100이 되도록 가장 큰 서버에 맞춤
    state.calcRatios = pct;
    renderCalcModeUi();
    renderCalcPreview();
}
function setRatio(g, v) {
    state.calcRatios[g] = (v === '' || v === null) ? 0 : Math.max(0, Number(v) || 0);
    renderCalcPreview();
}
function setFixed(uid, v) {
    if (v === '' || v === null || v === undefined) delete state.calcFixed[Number(uid)];
    else state.calcFixed[Number(uid)] = Math.max(0, Math.floor(Number(v) || 0));
    renderCalcPreview();
}

function renderCalcPreview() {
    if (state.calcMode === 'rank') { renderAttendBox(); return; }
    const el = $('settle-calc-preview'), cnt = $('settle-rcpt-count');
    if (!el) return;
    const c = calcCurrent();
    if (cnt) cnt.textContent = '(' + c.recips.length + '명 선택)';
    // 대상자가 아닌 사람의 직접 지정은 버리고, 행마다 "자동 금액"을 입력칸 안내문구로 표시
    const byId = {}; c.rows.forEach(r => { byId[r.userId] = r; });
    document.querySelectorAll('#settle-rcpt-list input[data-fix]').forEach(i => {
        const uid = Number(i.dataset.fix), r = byId[uid];
        if (!r) { delete state.calcFixed[uid]; i.value = ''; i.disabled = true; i.placeholder = '-'; i.style.borderColor = '#ddd'; return; }
        i.disabled = false;
        i.placeholder = r.fixed ? '' : '자동 ' + fmt(r.amount);
        i.style.borderColor = r.fixed ? '#e67e22' : '#ddd';
        if (document.activeElement !== i) i.value = r.fixed ? String(r.amount) : '';     // 입력 중이 아닐 때는 칸 표시를 실제 계산과 항상 일치시킴
    });
    RATIO_GROUPS.forEach(([g]) => { const el = $('settle-ratio-' + g); if (el && document.activeElement !== el) el.value = Number(state.calcRatios[g]) || 0; });
    const inf = $('settle-support-info');
    if (inf) {
        const tn = c.rows.filter(r => r.team).length, rn = c.rows.length - tn, p = Math.min(100, Math.max(0, Number(state.calcSupportPct) || 0));
        inf.innerHTML = `지원조 <b>${p}%</b> · 나머지 인원 <b>${Math.round((100 - p) * 100) / 100}%</b><br>선택한 대상자 중 지원조 <b>${tn}명</b> · 나머지 <b>${rn}명</b>${state.supportTeam.length === 0 ? '<br><span style="color:#c0392b;">⚠️ 지원조 명단이 비어 있습니다. 관리자가 먼저 설정해야 합니다.</span>' : ''}`;
    }
    const rinf = $('settle-ratio-info');
    if (rinf) {
        const cntBy = {}; c.rows.forEach(r => { cntBy[r.group] = (cntBy[r.group] || 0) + 1; });
        rinf.innerHTML = '선택한 대상자: ' + RATIO_GROUPS.filter(([g]) => g !== 'other' || cntBy.other).map(([g, n]) => (g === 'support' ? '지원(지원조)' : n) + ' <b>' + (cntBy[g] || 0) + '명</b>').join(' · ')
            + (state.supportTeam.length === 0 ? '<br><span style="color:#c0392b;">지원조 명단이 비어 있어 지원 몫은 받을 사람이 없습니다.</span>' : '');
    }
    const sumEl = $('settle-ratio-sum');
    if (sumEl) {
        const okSum = Math.abs(c.ratioSum - 100) <= 0.01;
        sumEl.innerHTML = `합계 <b style="color:${okSum ? '#27ae60' : '#c0392b'};">${Math.round(c.ratioSum * 100) / 100}%</b> ${okSum ? '✓' : '(100%로 맞춰주세요)'}`;
    }
    const sb = $('settle-save-btn');
    if (sb) { sb.disabled = !c.valid; sb.style.opacity = c.valid ? '' : '0.45'; }
    if (!c.recips.length) { el.innerHTML = '<div style="color:#c0392b; font-size:0.85rem;">대상자를 1명 이상 선택하세요.</div>'; return; }
    const auto = c.rows.filter(r => !r.fixed);
    let line;
    if (!auto.length) line = '직접 지정한 금액만 지급합니다.';
    else if (state.calcMode === 'equal') {
        const base = Math.floor(c.pool / auto.length), rem = c.pool - base * auto.length;
        line = `1인당 <b style="color:#27ae60;">${fmt(base)} ${UNIT}</b>${rem ? `<span style="color:#7f8c8d; font-size:0.8rem;"> (남는 ${rem} ${UNIT}은 이름순 앞 ${rem}명에게 1씩)</span>` : ''}${c.fixedSum ? ` <span style="color:#7f8c8d; font-size:0.8rem;">· 자동 분배 ${auto.length}명</span>` : ''}`;
    } else if (state.calcMode === 'support') {
        const range = (arr) => arr.length ? fmt(Math.min.apply(null, arr)) + (Math.min.apply(null, arr) !== Math.max.apply(null, arr) ? ' ~ ' + fmt(Math.max.apply(null, arr)) : '') : '-';
        const tm = auto.filter(r => r.team), rs = auto.filter(r => !r.team);
        line = `🤝 지원조 ${tm.length}명: 1인당 <b style="color:#27ae60;">${range(tm.map(r => r.amount))}</b> · 나머지 ${rs.length}명: 1인당 <b style="color:#27ae60;">${range(rs.map(r => r.amount))}</b> ${UNIT}`;
    } else {
        const amts = auto.map(r => r.amount);
        line = `자동 분배 ${auto.length}명: 1인당 <b style="color:#27ae60;">${fmt(Math.min.apply(null, amts))}${Math.min.apply(null, amts) !== Math.max.apply(null, amts) ? ' ~ ' + fmt(Math.max.apply(null, amts)) : ''} ${UNIT}</b>`;
    }
    el.innerHTML = `<div style="background:#f0fff4; border:1px solid #a9dfbf; border-radius:8px; padding:10px 12px; font-size:0.88rem; line-height:1.6;">
        <div>${line}</div>
        <div style="font-size:0.8rem; color:#555; margin-top:2px;">총액 <b>${fmt(c.total)}</b> = 직접 지정 <b style="color:#e67e22;">${fmt(c.fixedSum)}</b> + 자동 분배 <b>${fmt(c.paid - c.fixedSum)}</b> + 미배분 <b style="color:${c.unallocated ? '#c0392b' : '#555'};">${fmt(c.unallocated)}</b></div>
        ${c.errors.map(m => `<div style="color:#c0392b; font-size:0.8rem; margin-top:3px;">⛔ ${esc(m)}</div>`).join('')}
        ${c.warnings.map(m => `<div style="color:#d35400; font-size:0.8rem; margin-top:3px;">⚠️ ${esc(m)}</div>`).join('')}
    </div>`;
}

function syncRecipientChecks() {
    document.querySelectorAll('#settle-rcpt-list input[data-uid]').forEach(c => { c.checked = state.recipients.has(Number(c.dataset.uid)); });
    renderCalcPreview();
}
function toggleRecipient(uid, checked) {
    if (checked) state.recipients.add(Number(uid)); else state.recipients.delete(Number(uid));
    renderCalcPreview();
}
function setRecipientsAll(on) {
    state.recipients = on ? new Set(getUsers().map(u => Number(u.id))) : new Set();
    syncRecipientChecks();
}
function setRecipientsServer(sv) {
    const ts = new Set(state.supportTeam.map(Number));
    state.recipients = new Set(getUsers().filter(u => groupOf(u, ts) === sv).map(u => Number(u.id)));       // 지원 = 지원조
    syncRecipientChecks();
}

async function saveSettlement() {
    if (state.calcMode === 'rank') return saveRankSettlement();
    if (!(await requireManage())) return;
    const c = calcCurrent();
    const items = c.items, total = c.total;
    if (!items.length) { alert('정산할 아이템이 없습니다. (이미 정산되었을 수 있습니다)'); return; }
    if (!c.recips.length) { alert('정산 대상자를 1명 이상 선택하세요.'); return; }
    if (c.errors.length) { alert(c.errors[0]); return; }
    if (!c.balanced) { alert('금액 계산이 맞지 않습니다. (배분 합계 ' + fmt(c.paid) + ' + 미배분 ' + fmt(c.unallocated) + ' ≠ 총액 ' + fmt(total) + ')\n분배 설정을 확인하세요.'); return; }
    const dist = c.rows;
    const fixedN = dist.filter(d => d.fixed).length;
    if (c.unallocated > 0 && !confirm(`미배분 금액이 ${fmt(c.unallocated)} ${UNIT} 있습니다. (받을 사람이 없는 몫)\n이 금액은 누구에게도 지급되지 않습니다. 그대로 저장할까요?`)) return;
    if (!confirm(`아이템 ${items.length}개, 총 ${fmt(total)} ${UNIT}을(를) ${dist.length}명에게 배분하고 정산을 확정할까요?\n방식: ${calcModeText(state.calcMode, state.calcRatios, state.calcSupportPct)}${fixedN ? ' · 직접 지정 ' + fixedN + '명' : ''}\n(확정 후에는 같은 아이템이 다시 정산되지 않습니다)`)) return;

    try {
        // 다른 사람이 먼저 정산했는지 서버 값으로 재확인
        const fresh = await Promise.all(items.map(i => db.ref('boss_storage/' + i.id + '/settledId').once('value')));
        if (fresh.some(s => s.val())) { alert('다른 사람이 이미 정산한 아이템이 포함되어 있습니다. 화면을 새로 연 뒤 다시 시도하세요.'); return; }

        const sidv = 'S' + Date.now();
        const recMap = {};
        dist.forEach(d => {
            recMap['u' + d.userId] = { userId: d.userId, name: d.name, server: d.server, amount: d.amount, received: false };
            if (d.fixed) recMap['u' + d.userId].fixed = true;                       // 운영진이 금액을 직접 지정한 사람
            if ((state.calcMode === 'support' || state.calcMode === 'ratio') && d.team) recMap['u' + d.userId].team = true;   // 정산 당시 지원조였던 사람 (이후 명단이 바뀌어도 기록 유지)
        });
        const record = {
            id: sidv, createdAt: nowIso(), totalAmount: total, count: dist.length,
            mode: state.calcMode === 'ratio' ? 'ratio' : (state.calcMode === 'support' ? 'support' : 'equal'),
            items: items.map(i => ({ id: String(i.id), itemName: i.itemName, bossName: i.bossName, bossServer: i.bossServer || '', bossVariant: i.bossVariant || '', date: i.date, buyer: i.buyer, bidPrice: i.bidPrice })),
            recipients: recMap
        };
        if (state.calcMode === 'ratio') { record.ratios = {}; RATIO_GROUPS.forEach(([g]) => { record.ratios[g] = Number(state.calcRatios[g]) || 0; }); }
        if (state.calcMode === 'support') record.supportPct = Number(state.calcSupportPct) || 0;
        if (c.fixedSum) record.fixedTotal = c.fixedSum;
        if (c.unallocated) record.unallocated = c.unallocated;
        const updates = {};
        updates['boss_settlement/' + sidv] = record;
        items.forEach(i => { updates['boss_storage/' + i.id + '/settledId'] = sidv; });
        await db.ref().update(updates);
        logAct('settle', '아이템 ' + items.length + '개 ' + fmt(total) + ' ' + UNIT + ' → ' + dist.length + '명');
        closeCalc();
        alert('✅ 정산이 저장되었습니다.');
        showHistory();
    } catch (e) {
        alert('❌ 정산 저장 실패: ' + e.message);
    }
}

// ── 정산 내역 ─────────────────────────────────────────────
let histToken = 0;
async function showHistory() {
    if (!canManage()) return;
    const area = $('settle-history-area');
    if (!area) return;
    if (!area.innerHTML.trim()) area.innerHTML = '<p style="color:#95a5a6; text-align:center; padding:10px; margin:0;">불러오는 중...</p>';
    renderCalcActions();
    const token = ++histToken;                                  // 불러오는 사이에 닫았으면 다시 펼치지 않음
    try {
        const snap = await db.ref('boss_settlement').limitToLast(30).once('value');
        const list = [];
        snap.forEach(ch => { const v = ch.val(); if (v && typeof v === 'object') list.push(v); });
        state.settlements = list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        if (token !== histToken || !area.innerHTML.trim()) return;
        renderHistory();
    } catch (e) {
        area.innerHTML = '<p style="color:#c0392b;">정산 내역을 불러오지 못했습니다: ' + esc(e.message) + '</p>';
    }
}
function hideHistory() { const a = $('settle-history-area'); if (a) a.innerHTML = ''; renderCalcActions(); }

const recipientsOf = (r) => Object.entries(r.recipients || {})
    .filter(([k, v]) => v && typeof v === 'object')
    .map(([k, v]) => Object.assign({ _key: k }, v))
    .sort((a, b) => koCmp(a.name, b.name));

function monthSummaryHtml() {                                  // 해당 월에 개인별로 받을 금액: 그 달의 분배 완료 기록을 사람별로 합산 (최근 2개월)
    const groups = {};
    state.settlements.forEach(r => { const k = r.month || monthKey(new Date(r.createdAt)); (groups[k] = groups[k] || []).push(r); });
    const keys = Object.keys(groups).sort().reverse().slice(0, 2);
    return keys.map((k) => {
        const per = {};
        let tot = 0;
        groups[k].forEach(r => recipientsOf(r).forEach(x => {
            const id = String(x.userId !== undefined ? x.userId : x.name);
            per[id] = per[id] || { name: x.name, amount: 0, got: 0 };
            per[id].amount += Number(x.amount) || 0; if (x.received) per[id].got += Number(x.amount) || 0; tot += Number(x.amount) || 0;
        }));
        const list = Object.values(per).sort((a, b) => b.amount - a.amount || koCmp(a.name, b.name));
        return `<details class="settle-month-sum" style="border:1.5px solid #f5cba7; background:#fff8ee; border-radius:8px; padding:8px 12px; margin-bottom:8px;">
            <summary style="cursor:pointer; font-size:0.88rem;"><b>📅 ${esc(monthLabel(k))} 개인별 받을 금액</b> <span style="font-size:0.78rem; color:#7f8c8d;">분배 ${groups[k].length}건 · ${list.length}명 · 총 ${fmt(tot)} ${UNIT}</span></summary>
            <div style="margin-top:6px; max-height:240px; overflow-y:auto;">${list.map(x => `<div style="display:flex; justify-content:space-between; gap:8px; padding:4px 0; border-top:1px dashed #f0e0cc; font-size:0.85rem;"><span>${esc(x.name)}</span><span><b style="color:#27ae60;">${fmt(x.amount)}</b>${x.got ? ' <span style="font-size:0.72rem; color:#7f8c8d;">(수령 ' + fmt(x.got) + ')</span>' : ''}</span></div>`).join('')}</div>
        </details>`;
    }).join('');
}

// ============================================================
// 💰 내 분배금 — 아이템/정산 탭 맨 위. [내 이름]으로 등록한 캐릭터가 받을 분배금만 보여 줌 (다른 사람의 이름·금액은 화면에 만들지 않음)
//   · 정산 기록(boss_settlement)의 최근 40건을 읽어 recipients 중 내 캐릭터의 몫만 골라서 월별로 표시
//   · 수령 여부는 정산 내역에서 관리자·담당자가 [수령 확인]하면 "수령 완료"로 바뀜
//   · 화면에서 거르는 방식이라, 개발자 도구로 정산 기록을 직접 읽는 것까지 막지는 못함 (Firebase 규칙으로는 본인 몫만 읽도록 제한하기 어려움)
// ============================================================
let myPayOn = false;
function ensureMyPay() {
    if (myPayOn || !depsOk()) return;
    myPayOn = true;
    db.ref('boss_settlement').limitToLast(40).on('value', snap => {
        const list = [];
        snap.forEach(ch => { const v = ch.val(); if (v && typeof v === 'object') list.push(v); });
        state.mypay = Object.assign({}, state.mypay, { list: list, loaded: true, err: false });
        renderMyPay();
    }, () => { state.mypay = Object.assign({}, state.mypay, { list: [], loaded: true, err: true }); renderMyPay(); });
}
function myPayMatches() {                                      // 정산 기록 중 내 캐릭터의 몫
    const mine = myUsers(), ids = new Set(mine.map(u => Number(u.id))), names = new Set(mine.map(u => u.name)), out = [];
    state.mypay.list.forEach(r => {
        recipientsOf(r).forEach(x => {
            const hit = (x.userId !== undefined && x.userId !== null) ? ids.has(Number(x.userId)) : names.has(x.name);
            if (hit && Number(x.amount) > 0) out.push({ r: r, x: x });
        });
    });
    return out.sort((a, b) => String(b.r.createdAt || '').localeCompare(String(a.r.createdAt || '')));
}
// ============================================================
// 📜 지난 정산 내역 (혈원용) — 정산을 고르면(정산 한 번 = 목록 한 줄): 언제 정산했고 · 어떤 아이템이 얼마에 팔렸고 · 누가 분배 받았는지
//   낙찰자와 다른 사람이 받은 금액은 화면에 만들지 않음 (내 금액은 [내 분배금]에서)
// ============================================================
let pastCardOpen = false, pastSel = '';
function pastCardToggle(on) { pastCardOpen = !!on; }
function pastPick(v) { pastSel = v; renderPastCard(); }
function renderPastCard() {
    const card = $('settle-past-card');
    if (!card) return;
    if (canManage()) { card.style.display = 'none'; card.innerHTML = ''; return; }
    card.style.display = '';
    ensureMyPay();
    const msg = (t, c) => { card.innerHTML = `<h2 style="font-size:1.05rem; margin:0 0 6px;">📜 지난 정산 내역</h2><div style="font-size:0.84rem; color:${c || '#95a5a6'};">${t}</div>`; };
    if (!state.mypay.loaded) { msg('불러오는 중…'); return; }
    if (state.mypay.err) { msg('정산 내역을 불러오지 못했어요. 잠시 뒤에 다시 열어 주세요.', '#c0392b'); return; }
    const list = state.mypay.list.filter(r => r.createdAt).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    if (!list.length) { msg('아직 정산한 내역이 없어요.'); return; }
    if (!list.some(r => sid(r.id) === pastSel)) pastSel = sid(list[0].id);
    const sel = list.find(r => sid(r.id) === pastSel);
    const soldOf = (r) => {                                        // 그때 정산한 아이템이 실제로 팔린 날짜 범위 (보관함의 판매일)
        const a = Object.values(r.items || {}).map(i => i && stById(i.id)).filter(i => i && dayObj(i.soldAt)).map(i => i.soldAt).sort(), sh = (v) => dayLab(v).replace(/\(.\)$/, '');
        return !a.length ? '' : '판매 ' + (sh(a[0]) === sh(a[a.length - 1]) ? sh(a[0]) : sh(a[0]) + ' ~ ' + sh(a[a.length - 1]));
    };
    const yr = (r) => Date.now() - dayObj(r.createdAt) > 150 * 86400000 ? dayObj(r.createdAt).getFullYear() + '. ' : '';      // 오래된 것만 연도 표시
    const optText = (r) => [yr(r) + dayLab(r.createdAt) + ' 정산', r.month ? Number(String(r.month).slice(5, 7)) + '월 분배' : '', soldOf(r)].filter(Boolean).join(' · ');
    const mine = myUsers(), ids = new Set(mine.map(u => Number(u.id))), names = new Set(mine.map(u => u.name));
    const isMe = (x) => (x.userId !== undefined && x.userId !== null) ? ids.has(Number(x.userId)) : names.has(x.name);
    const one = (r) => {
        const its = Object.values(r.items || {}).filter(Boolean).sort((a, b) => (Number(b.bidPrice) || 0) - (Number(a.bidPrice) || 0)), rc = recipientsOf(r).filter(x => Number(x.amount) > 0);
        return `<div class="past-one">
            <div class="past-h"><span><b>📊 ${dayLab(r.createdAt)} 정산</b>${r.month ? ` <span style="color:#e67e22; font-size:0.78rem;">${esc(monthLabel(r.month))} 분배</span>` : ''}</span><b style="color:#16a085;">총 ${fmt(r.totalAmount)} ${UNIT}</b></div>
            <div class="past-t">🏷️ 팔린 아이템 ${its.length}개${soldOf(r) ? ' <span style="font-weight:normal;">· ' + soldOf(r) + '</span>' : ''}</div>
            <div class="past-items">${its.map(i => `<div><span>${esc(i.itemName)}${i.bossVariant ? ' <span class="sub">(' + esc(i.bossVariant) + ')</span>' : ''}</span><b>${fmt(i.bidPrice)}</b></div>`).join('')}</div>
            <div class="past-t">👥 분배 받은 사람 ${rc.length}명</div>
            <div class="past-names">${rc.map(x => `<span${isMe(x) ? ' class="me"' : ''}>${isMe(x) ? '⭐ ' : ''}${esc(x.name)}</span>`).join('')}</div>
        </div>`;
    };
    card.innerHTML = `<details${pastCardOpen ? ' open' : ''} ontoggle="Settle.pastCardToggle(this.open)">
        <summary style="cursor:pointer;"><span style="font-size:1.05rem; font-weight:bold; color:#2c3e50;">📜 지난 정산 내역</span> <span style="font-size:0.78rem; color:#7f8c8d;">최근 ${dayLab(list[0].createdAt)} · ${fmt(list[0].totalAmount)} ${UNIT}</span></summary>
        <div style="display:flex; align-items:center; gap:8px; margin:12px 0 8px;"><select id="settle-past-sel" aria-label="볼 정산 고르기" onchange="Settle.pastPick(this.value)" style="flex:1; min-width:0; margin:0; padding:9px 4px; border:2px solid #5D6D7E; border-radius:8px; font-size:0.8rem; letter-spacing:-0.02em; font-weight:bold;">${list.map(r => `<option value="${esc(sid(r.id))}"${r === sel ? ' selected' : ''}>${esc(optText(r))}</option>`).join('')}</select></div>
        ${one(sel)}
        <div style="font-size:0.74rem; color:#95a5a6; line-height:1.5;">내가 받은 금액은 [💰 내 분배금]에서 볼 수 있어요.</div></details>`;
}
function renderMyPay() {
    renderPastCard();
    const card = $('settle-mypay-card'), box = $('settle-mypay');
    if (!card || !box) return;
    const mine = myUsers();
    card.style.display = '';
    state.mypay.sig = mine.map(u => u.id).join(',');
    if (!mine.length) {
        box.innerHTML = '<div style="font-size:0.84rem; color:#7f8c8d; line-height:1.55;">출석 체크 탭의 <b>[⭐ 내 이름]</b>에서 내 이름을 등록하면, 이곳에서 <b>내가 받을 분배금</b>을 볼 수 있어요.</div>';
        return;
    }
    ensureMyPay();
    if (!state.mypay.loaded) { box.innerHTML = '<div style="font-size:0.84rem; color:#95a5a6;">불러오는 중…</div>'; return; }
    if (state.mypay.err) { box.innerHTML = '<div style="font-size:0.84rem; color:#c0392b;">분배금을 불러오지 못했어요. 잠시 뒤에 다시 열어 주세요.</div>'; return; }
    const ms = myPayMatches();
    if (!ms.length) {
        box.innerHTML = '<div style="font-size:0.86rem; color:#7f8c8d; line-height:1.55;">아직 받을 분배금이 없어요.<br><span style="font-size:0.78rem; color:#95a5a6;">분배가 완료되면 이곳에 내 몫이 표시돼요. (' + mine.map(u => esc(u.name)).join(', ') + ')</span></div>';
        return;
    }
    const groups = {};
    ms.forEach(m => { const k = m.r.month || monthKey(new Date(m.r.createdAt)); (groups[k] = groups[k] || []).push(m); });
    const keys = Object.keys(groups).sort().reverse().slice(0, 3);
    const shown = [].concat.apply([], keys.map(k => groups[k])), pending = shown.filter(m => !m.x.received).reduce((t, m) => t + (Number(m.x.amount) || 0), 0);
    const modeLabel = (m) => m === 'rank' ? '순위별 분배' : (m === 'support' ? '지원조 비율' : (m === 'ratio' ? '서버별 비율' : '균등 배분'));
    const day = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : (d.getMonth() + 1) + '/' + d.getDate(); };
    box.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px 12px; background:#fff1dc; border-radius:8px; margin-bottom:8px;">
            <span style="font-size:0.82rem; color:#7f8c8d; line-height:1.4;">받을 분배금<br><span style="font-size:0.72rem;">수령 대기 중인 금액</span></span>
            <b style="font-size:1.3rem; color:${pending ? '#e67e22' : '#95a5a6'}; white-space:nowrap;">${fmt(pending)} ${UNIT}</b>
        </div>
        ${keys.map(k => {
            const list = groups[k], tot = list.reduce((t, m) => t + (Number(m.x.amount) || 0), 0), got = list.filter(m => m.x.received).reduce((t, m) => t + (Number(m.x.amount) || 0), 0);
            return `<div class="settle-mypay-month" style="margin-bottom:6px;">
                <div style="display:flex; justify-content:space-between; gap:8px; font-size:0.86rem; padding:4px 0;"><b>📅 ${esc(monthLabel(k))}</b><span>합계 <b>${fmt(tot)}</b> ${UNIT}${got ? ' <span style="font-size:0.72rem; color:#27ae60;">(수령 ' + fmt(got) + ')</span>' : ''}</span></div>
                ${list.map(m => { const x = m.x; return `<div class="settle-mypay-row" style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 0; border-top:1px dashed #f0e0cc;">
                    <span style="min-width:0; line-height:1.45;"><b>${esc(x.name)}</b><br><span style="font-size:0.74rem; color:#7f8c8d;">${esc(day(m.r.createdAt))} 분배 · ${x.tier ? esc(x.tier) + '그룹 · ' : ''}${x.rank ? esc(x.rank) + '등 · ' : ''}${x.rate !== undefined && x.rate !== null ? '출석률 ' + esc(Math.round(Number(x.rate) * 10) / 10) + '%' : esc(modeLabel(m.r.mode))}</span></span>
                    <span style="text-align:right; white-space:nowrap; line-height:1.45;"><b style="color:#27ae60; font-size:1.02rem;">${fmt(x.amount)}</b> ${UNIT}<br><span style="font-size:0.72rem; font-weight:bold; color:${x.received ? '#27ae60' : '#e67e22'};">${x.received ? (x.receivedAt ? '✅ ' + esc(dayLab(x.receivedAt)) + ' 수령' : '✅ 수령 완료') : '⏳ 수령 대기'}</span></span>
                </div>`; }).join('')}
            </div>`;
        }).join('')}
        <div style="font-size:0.72rem; color:#95a5a6; line-height:1.5; margin-top:2px;">내 이름으로 등록한 캐릭터의 몫만 보여요. 분배금을 전달받으면 관리자가 [수령 확인]으로 "수령 완료"로 바꿉니다.</div>`;
}


function renderHistory() {
    const area = $('settle-history-area');
    if (!area) return;
    const mg = canManage();
    const head = `<div style="display:flex; justify-content:space-between; align-items:center; margin:10px 0 8px;"><b style="font-size:0.9rem;">📋 지난 정산 내역 (최근 ${state.settlements.length}건)</b>${actBtn('닫기', 'Settle.hideHistory()', '#95a5a6')}</div>`;
    if (!state.settlements.length) { area.innerHTML = head + '<p style="color:#95a5a6; text-align:center; padding:12px; margin:0; font-size:0.88rem;">저장된 정산 내역이 없습니다.</p>'; return; }
    const soldTxt = (its) => { const l = its.map(i => i && stById(i.id)).filter(i => i && dayObj(i.soldAt)); return l.length ? ' (' + soldRange(l) + ' 판매)' : ''; };
    const cardOf = (r) => {
        const rid = sid(r.id);
        const rc = recipientsOf(r);
        const done = rc.filter(x => x.received).length;
        const its = Object.values(r.items || {});
        return `
        <div id="settle-hist-${rid}" style="border:1px solid #dee2e6; border-radius:8px; padding:10px 12px; margin-bottom:8px; background:white;">
            <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px;">
                <div><b>${dayObj(r.createdAt) ? dayObj(r.createdAt).getFullYear() + '. ' + dayLab(r.createdAt) : ''} 정산</b>${r.month ? ' <span style="font-size:0.75rem; color:#e67e22; font-weight:bold;">' + esc(monthLabel(r.month)) + ' 분배</span>' : ''}
                    <span style="font-size:0.8rem; color:#7f8c8d;"> 아이템 ${its.length}개${soldTxt(its)} · ${rc.length}명</span></div>
                <b style="color:#2980b9;">${fmt(r.totalAmount)} ${UNIT}</b>
            </div>
            <div style="font-size:0.78rem; color:#7f8c8d; margin-top:3px;">분배: ${esc(calcModeText(r.mode, r.ratios, r.supportPct, r.rank))}${rc.filter(x => x.fixed).length ? ' · 직접 지정 ' + rc.filter(x => x.fixed).length + '명' : ''}${Number(r.unallocated) ? ' · <span style="color:#c0392b;">미배분 ' + fmt(r.unallocated) + '</span>' : ''}</div>
            <div id="settle-hist-prog-${rid}" style="font-size:0.8rem; margin-top:5px;">${histProgHtml(rc)}</div>
            <details style="margin-top:8px;"${histOpen.has(rid) ? ' open' : ''} ontoggle="if (event.target === this) Settle.histToggle('${rid}', this.open)">
                <summary style="cursor:pointer; font-size:0.88rem; font-weight:bold; color:#2c3e50; padding:7px 10px; background:#f1f4f6; border-radius:8px;">🔍 낙찰 아이템 · 대상자 ${rc.length}명 보기</summary>
                <div style="font-size:0.78rem; font-weight:bold; color:#5D6D7E; margin:10px 0 4px;">🏷️ 낙찰 아이템 (${its.length}개)</div>
                <div style="font-size:0.82rem; padding:6px 10px; background:#f8f9fa; border-radius:8px;">
                    ${its.map(i => `<div style="display:flex; justify-content:space-between; gap:8px; padding:3px 0;"><span>${esc(i.itemName)}${i.bossVariant ? ' (' + esc(i.bossVariant) + ')' : ''} → ${esc(i.buyer)}</span><b>${fmt(i.bidPrice)}</b></div>`).join('')}
                </div>
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin:12px 0 4px;">
                    <span style="font-size:0.78rem; font-weight:bold; color:#5D6D7E;">👥 대상자 (${rc.length}명 · 금액 높은 순)</span>
                    <span id="hflt-${rid}" style="display:flex; gap:4px;">
                        <button onclick="Settle.histFilter('${rid}','all')" data-m="all" style="padding:3px 10px; border-radius:12px; font-size:0.76rem; font-weight:bold; cursor:pointer; background:#2c3e50; color:white; border:1px solid #2c3e50;">전체</button>
                        <button onclick="Settle.histFilter('${rid}','todo')" data-m="todo" style="padding:3px 10px; border-radius:12px; font-size:0.76rem; font-weight:bold; cursor:pointer; background:white; color:#2c3e50; border:1px solid #bdc3c7;">미수령만</button>
                    </span>
                </div>
                ${mg && done < rc.length ? `<div style="margin-bottom:6px;">${actBtn('☑️ 남은 ' + (rc.length - done) + '명 모두 수령 처리', `Settle.receiveAll('${rid}')`, '#27ae60')}</div>` : ''}
                <div id="hlist-${rid}" style="max-height:340px; overflow-y:auto; border:1px solid #e5e8ea; border-radius:8px;">
                    ${rc.slice().sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0)).map((x, n) => `<div data-hrow="${rid}" data-recv="${x.received ? 1 : 0}" style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px 10px; border-bottom:1px solid #f0f2f3; font-size:0.88rem; background:${n % 2 ? '#fbfcfc' : 'white'};">
                        <span style="min-width:0;">${esc(x.name)}${serverBadge(x.server)}${x.team ? ' <span style="padding:1px 6px; background:#d5f5e3; color:#1e8449; border-radius:4px; font-size:0.7rem;">지원조</span>' : ''}${x.fixed ? ' <span style="padding:1px 6px; background:#fdebd0; color:#d35400; border-radius:4px; font-size:0.7rem;">직접 지정</span>' : ''}</span>
                        <span style="display:flex; align-items:center; gap:10px; flex-shrink:0;"><b style="color:#27ae60;">${fmt(x.amount)}</b>
                        ${mg ? `<label class="hist-ck"><span class="when">${x.received && x.receivedAt ? esc(dayLab(x.receivedAt)) : ''}</span><input type="checkbox" data-hk="${esc(sid(x._key))}" style="${cbStyle}" ${x.received ? 'checked' : ''} onchange="Settle.toggleReceived('${rid}', '${sid(x._key)}', this.checked)" title="수령 확인"><span>수령</span></label>`
                             : (x.received ? '<span style="color:#27ae60; font-size:0.78rem; font-weight:bold;">수령 ✔</span>' : '<span style="color:#95a5a6; font-size:0.78rem;">미수령</span>')}</span>
                    </div>`).join('')}
                </div>
                ${isAdmin ? `<details style="margin-top:14px; padding-top:10px; border-top:1px dashed #e0b4af;">
                    <summary style="cursor:pointer; font-size:0.76rem; color:#b0b7bd;">⚠️ 위험한 작업 (정산 되돌리기)</summary>
                    <div style="margin-top:8px; padding:10px; background:#fdf2f0; border-radius:8px; font-size:0.78rem; color:#7f8c8d; line-height:1.5;">이 정산을 없애고 포함된 아이템을 다시 [정산 대기]로 되돌립니다. 이미 확인한 수령 기록도 함께 사라져요.
                        <div style="margin-top:8px; text-align:right;"><button onclick="Settle.cancelSettlement('${rid}')" style="padding:5px 12px; border:1px solid #c0392b; border-radius:6px; background:white; color:#c0392b; font-size:0.76rem; cursor:pointer;">↩️ 이 정산 취소하기</button></div>
                    </div>
                </details>` : ''}
            </details>
        </div>`;
    };
    const isDone = (r) => recipientsOf(r).every(x => x.received || !(Number(x.amount) > 0));
    const doing = state.settlements.filter(r => !isDone(r)), fin = state.settlements.filter(isDone);
    const sec = (t, n, c) => `<div style="margin:14px 0 8px; font-size:0.88rem; font-weight:bold; color:${c};">${t} ${n}건</div>`;
    area.innerHTML = head + '<div id="settle-todo"></div>' + monthSummaryHtml()
        + (doing.length ? sec('⏳ 수령 진행 중인 정산', doing.length, '#d35400') + doing.map(cardOf).join('') : '')
        + (fin.length ? `<details class="st-fin"${histFinOpen ? ' open' : ''} ontoggle="if (event.target === this) Settle.histFinToggle(this.open)"><summary>✅ 모두 수령한 정산 <b>${fin.length}건</b></summary><div style="padding-top:8px;">${fin.map(cardOf).join('')}</div></details>` : '');
    renderTodo();
}
const histOpen = new Set(); let histFinOpen = false;                 // 펼친 상태 (다시 그려도 유지)
function histToggle(rid, on) { if (on) histOpen.add(rid); else histOpen.delete(rid); }
function histFinToggle(on) { histFinOpen = !!on; }
function histProgHtml(rc) {
    const done = rc.filter(x => x.received).length, left = rc.filter(x => !x.received).reduce((t, x) => t + (Number(x.amount) || 0), 0);
    return `<div style="display:flex; justify-content:space-between; gap:8px;"><span style="color:${left ? '#7f8c8d' : '#27ae60'};">수령 확인 ${done}/${rc.length}</span><span style="color:${left ? '#d35400' : '#27ae60'}; font-weight:bold;">${left ? '남은 금액 ' + fmt(left) : '✅ 전원 수령'}</span></div><div class="hist-bar"><i style="width:${rc.length ? Math.round(done / rc.length * 100) : 0}%"></i></div>`;
}

// ── 아직 안 받은 사람: 여러 정산의 미수령 금액을 사람별로 합쳐서 보여주고, [수령] 한 번으로 모두 처리 ──
let todoQ = '', todoLast = null;                                      // 검색어 / 방금 처리한 것 (되돌리기용)
function todoPeople() {
    const m = {};
    (state.settlements || []).forEach(r => recipientsOf(r).forEach(x => {
        if (x.received || !(Number(x.amount) > 0)) return;
        const k = sid(x.userId !== undefined && x.userId !== null ? 'u' + x.userId : 'n' + x.name);
        (m[k] = m[k] || { k: k, name: x.name, server: x.server, sum: 0, list: [] });
        m[k].sum += Number(x.amount); m[k].list.push({ r: r, key: x._key, amount: Number(x.amount) });
    }));
    return Object.values(m).sort((a, b) => koCmp(a.name, b.name));
}
function renderTodo() {
    const box = $('settle-todo');
    if (!box) return;
    const all = todoPeople(), total = all.reduce((t, p) => t + p.sum, 0);
    const undo = todoLast ? `<div class="todo-undo"><span>✅ ${esc(todoLast.text)}</span><button onclick="Settle.todoUndo()">되돌리기</button></div>` : '';
    if (!all.length) { box.innerHTML = undo + '<div style="padding:12px; text-align:center; background:#eafaf1; border:1px solid #a9dfbf; border-radius:8px; color:#1e8449; font-weight:bold; font-size:0.88rem; margin-bottom:8px;">✅ 모두 수령했습니다</div>'; return; }
    const had = document.activeElement && document.activeElement.id === 'settle-todo-q';
    box.innerHTML = undo + `<div class="todo"><div class="todo-h"><span>⏳ 아직 안 받은 사람 <b>${all.length}명</b></span><b>${fmt(total)} ${UNIT}</b></div>
        <input type="search" id="settle-todo-q" value="${esc(todoQ)}" placeholder="🔎 이름 찾기" oninput="Settle.todoSearch(this.value)">
        <div id="settle-todo-list">${todoRows(all)}</div></div>`;
    if (had) { const q = $('settle-todo-q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}
function todoRows(all) {
    const q = todoQ.replace(/\s+/g, '').toLowerCase(), l = all.filter(p => !q || String(p.name).replace(/\s+/g, '').toLowerCase().includes(q));
    if (!l.length) return '<p style="padding:12px; margin:0; text-align:center; color:#95a5a6; font-size:0.84rem;">찾는 이름이 미수령 목록에 없습니다.</p>';
    return l.map(p => `<div class="todo-row"><span class="n"><b>${esc(p.name)}</b>${serverBadge(p.server)}<br><span class="sub">${p.list.map(i => dayLab(i.r.createdAt) + ' 정산' + (p.list.length > 1 ? ' ' + fmt(i.amount) : '')).join(' + ')}</span></span><b class="amt">${fmt(p.sum)}</b><button onclick="Settle.receivePerson('${p.k}')">수령</button></div>`).join('');
}
function todoSearch(v) { todoQ = String(v || ''); const l = $('settle-todo-list'); if (l) l.innerHTML = todoRows(todoPeople()); }

// 수령 저장 (여러 명을 한 번에). 그 사이 취소된 정산에는 쓰지 않음
let recvBusy = false;
async function saveReceived(targets, on) {                            // targets: [{ r, key }]
    if (recvBusy) return false;
    recvBusy = true;
    try {
        const rs = Array.from(new Set(targets.map(t => t.r))), alive = {};
        await Promise.all(rs.map(async r => { alive[r.id] = (await db.ref('boss_settlement/' + r.id + '/createdAt').once('value')).val() != null; }));
        if (rs.some(r => !alive[r.id])) { alert('다른 관리자가 취소한 정산이 포함되어 있습니다. 목록을 새로 불러옵니다.'); recvBusy = false; await showHistory(); return false; }
        const at = on ? nowIso() : null, up = {};
        targets.forEach(t => { const b = 'boss_settlement/' + t.r.id + '/recipients/' + t.key; up[b + '/received'] = !!on; up[b + '/receivedAt'] = at; });
        await db.ref().update(up);
        targets.forEach(t => { const x = t.r.recipients[t.key]; x.received = !!on; if (at) x.receivedAt = at; else delete x.receivedAt; });
        const nm = Array.from(new Set(targets.map(t => t.r.recipients[t.key].name))), sum = targets.reduce((t, i) => t + (Number(i.r.recipients[i.key].amount) || 0), 0);
        logAct(on ? 'recv' : 'undo', (on ? '' : '수령 취소: ') + (nm.length > 3 ? nm.slice(0, 3).join(' · ') + ' 외 ' + (nm.length - 3) + '명' : nm.join(' · ')) + ' ' + fmt(sum) + ' ' + UNIT);
        return true;
    } catch (e) { alert('❌ 저장 실패: ' + e.message); return false; } finally { recvBusy = false; }
}
async function receivePerson(k) {
    if (recvBusy || !(await requireManage())) return;
    const p = todoPeople().find(x => x.k === k);
    if (!p) return;
    const ts = p.list.map(i => ({ r: i.r, key: i.key }));
    if (await saveReceived(ts, true)) { todoLast = { text: p.name + ' ' + fmt(p.sum) + ' ' + UNIT + ' 수령 처리', ts: ts }; renderHistory(); }
}
async function receiveAll(rid) {
    if (recvBusy || !(await requireManage())) return;
    const r = state.settlements.find(x => sid(x.id) === rid);
    if (!r) return;
    const left = recipientsOf(r).filter(x => !x.received), sum = left.reduce((t, x) => t + (Number(x.amount) || 0), 0);
    if (!left.length || !confirm(`${new Date(r.createdAt).toLocaleDateString('ko-KR')} 정산에서 아직 안 받은 ${left.length}명 (${fmt(sum)} ${UNIT})을 모두 "수령"으로 처리할까요?`)) return;
    const ts = left.map(x => ({ r: r, key: x._key }));
    if (await saveReceived(ts, true)) { todoLast = { text: left.length + '명 ' + fmt(sum) + ' ' + UNIT + ' 수령 처리', ts: ts }; renderHistory(); }
}
async function todoUndo() {
    if (!todoLast || recvBusy || !(await requireManage())) return;
    if (await saveReceived(todoLast.ts, false)) { todoLast = null; renderHistory(); }
}
async function openSettlement(rid) {                                  // 보관함의 정산 완료 묶음 → 그 정산의 수령 현황으로 이동
    if (!canManage()) return;
    histOpen.add(rid); histFinOpen = true;
    await showHistory();
    const el = $('settle-hist-' + rid);
    if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else if (!el) alert('최근 30건보다 오래된 정산이라 목록에 없습니다.');
}

async function toggleReceived(rid, key, checked) {
    if (!(await requireManage())) { renderHistory(); return; }
    const r = state.settlements.find(x => sid(x.id) === rid);
    if (!r || !r.recipients) return;
    const realKey = Object.keys(r.recipients).find(k => sid(k) === key);
    if (!realKey) return;
    try {
        if (!(await saveReceived([{ r: r, key: realKey }], checked))) { renderHistory(); return; }
        todoLast = null;
        const rc = recipientsOf(r);
        const el = $('settle-hist-prog-' + rid);
        if (el) el.innerHTML = histProgHtml(rc);
        renderTodo();
        const row = ((cb) => cb && cb.closest && cb.closest('[data-hrow]'))(Array.from(document.querySelectorAll('[data-hrow="' + rid + '"] input[data-hk]')).find(e => e.dataset.hk === key));
        if (row) { row.dataset.recv = checked ? '1' : '0'; const wh = row.querySelector('.when'); if (wh) wh.textContent = checked ? dayLab(nowIso()) : ''; }
        histFilter(rid, (document.getElementById('hflt-' + rid) || {}).dataset ? document.getElementById('hflt-' + rid).dataset.mode || 'all' : 'all');
    } catch (e) { alert('❌ 저장 실패: ' + e.message); renderHistory(); }
}

function histFilter(rid, mode) {                                  // 정산 내역: [전체] / [미수령만]
    const bar = document.getElementById('hflt-' + rid);
    if (bar) { bar.dataset.mode = mode; bar.querySelectorAll('button').forEach(b => { const on = b.dataset.m === mode; b.style.background = on ? '#2c3e50' : 'white'; b.style.color = on ? 'white' : '#2c3e50'; b.style.borderColor = on ? '#2c3e50' : '#bdc3c7'; }); }
    document.querySelectorAll('[data-hrow="' + rid + '"]').forEach(row => { row.style.display = (mode === 'todo' && row.dataset.recv === '1') ? 'none' : 'flex'; });
}

async function cancelSettlement(rid) {
    const r = state.settlements.find(x => sid(x.id) === rid);
    if (!r) return;
    if (!(await requireAdmin())) return;
    const dn = recipientsOf(r).filter(x => x.received).length;
    if (!confirm(`⚠️ 정산을 취소합니다\n\n${new Date(r.createdAt).toLocaleDateString('ko-KR')} · ${fmt(r.totalAmount)} ${UNIT} · ${recipientsOf(r).length}명\n포함된 아이템은 다시 '정산 대기' 상태가 됩니다.${dn ? '\n\n❗ 이미 수령 확인한 ' + dn + '명의 기록도 함께 사라져요.' : ''}\n\n정말 취소할까요?`)) return;
    if (dn && prompt('이미 수령 확인이 진행된 정산이에요.\n계속하려면 "취소"라고 입력하세요.') !== '취소') return;
    const updates = {};
    updates['boss_settlement/' + r.id] = null;
    Object.values(r.items || {}).forEach(i => { updates['boss_storage/' + i.id + '/settledId'] = null; });
    try {
        await db.ref().update(updates);
        logAct('undo', '정산 취소: ' + dayLab(r.createdAt) + ' 정산 ' + fmt(r.totalAmount) + ' ' + UNIT + ' · ' + recipientsOf(r).length + '명' + (dn ? ' (수령 확인 ' + dn + '명 포함)' : ''));
        showHistory();
    } catch (e) { alert('❌ 취소 실패: ' + e.message); }
}

// ============================================================
// 💸 복구·축복 지원비 (주 단위 신청 → 운영진 확정 → 지급)
// ============================================================
const RB_MAX_IMAGES = 3;
const rb = {
    inited: false, pane: 'user', windowSig: '', week: '', requests: [], prices: { recovery: 0, blessing: 0, transfer: 0 },        // pane: 복구비 탭에서 보는 화면 ('user' 신청 · 내 복구비 / 'admin' 복구비 관리)
    shots: [], shotSeq: 0, ocrQ: Promise.resolve(), workerP: null,
    uInited: false, userData: {}, userRefs: {}, weekCb: null,
    userOld: [], oldKey: '', oldAt: 0, oldBusy: false,                                  // 3주보다 오래된 "미지급 · 확인 대기" 신청 (지급되기 전까지 계속 보여 줌)
    openAll: { weeks: {}, at: 0, busy: false, err: '' },                                // 운영진: 모든 주의 미지급 · 확인 대기          // 사용자 탭: 최근 3주 데이터
    weekRef: null, priceBound: false, imgCache: {}, open: new Set()
};
const RB_MAX_SHOTS = 10;                                     // 사진은 종류 구분 없이 합쳐서 최대 10장 (캐릭터가 여러 개여도 OK)
const RB_KIND = { recovery: '복구', blessing: '축복', inquiry: '문의 답변(복구+축복)' };   // inquiry = 고객센터 문의 답변 캡처 한 장에 복구·축복 횟수가 같이 적힌 경우

// 날짜 도우미 (app.js 에 의존하지 않도록 자체 구현)
// 게임의 주간 호칭 랭킹은 매주 수요일 05시에 초기화됨 → 한 주 = 수요일 05:00 ~ 다음 수요일 05:00 (키는 시작하는 수요일 날짜)
function weekStartWed(d) {
    const x = new Date(d);
    x.setHours(x.getHours() - 5);
    x.setDate(x.getDate() - ((x.getDay() - 3 + 7) % 7));
    x.setHours(0, 0, 0, 0);
    return x;
}
function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function md(d) { return (d.getMonth() + 1) + '/' + d.getDate(); }

const rbSafeSrc = (d) => (typeof d === 'string' && /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+\/=]+$/.test(d)) ? d : '';
// 이 기기를 구분하는 값 — 신청 기록(by)에 남기기만 하고, "내 신청" 판단에는 쓰지 않음 (내 이름으로 등록한 캐릭터의 신청만 내 것)
function deviceId() {
    try {
        let v = localStorage.getItem('settleDeviceId');
        if (!v) { v = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); localStorage.setItem('settleDeviceId', v); }
        return v;
    } catch (e) { return 'd-nolocal'; }
}
const rbIsMine = (r) => myNameList().includes(r.name);          // 내 이름으로 등록한 캐릭터의 신청만 "내 것" (기기로는 판단하지 않음)
const rbWeekOf = (r) => r._week || rb.week;
function rbWeekRange(key) {
    const st = new Date(key + 'T00:00:00'), en = new Date(st);
    en.setDate(st.getDate() + 7);
    return '수 ' + md(st) + ' 05시 ~ 수 ' + md(en) + ' 05시';
}
function rbWeekName(key) {
    const cur = ymd(weekStartWed(nowD()));
    const diff = Math.round((new Date(cur + 'T00:00:00') - new Date(key + 'T00:00:00')) / (7 * 86400000));
    const p = diff === 0 ? '이번 주' : (diff === 1 ? '지난 주' : (diff > 1 ? diff + '주 전' : ''));
    return (p ? p + ' ' : '') + '(' + rbWeekRange(key) + ')';
}

// ── 복구비 신청 기간 ──
//   한 주(수 05:00 ~ 다음 수 05:00)의 사용분을, 그 주의 마지막 날(화요일 00:00)부터 금요일 24:00까지만 신청받음.
//   예) 11/4(수)~11/10(화) 사용분 → 11/10(화) ~ 11/13(금). 놓치면 신청 불가, 이전 주는 받지 않음. (한 번에 신청받는 주는 하나뿐)
function rbOpenWeek() {                                        // 지금 신청받는 주(시작 수요일 날짜 키). 신청 기간이 아니면 null
    const n = nowD(), cur = weekStartWed(n), prev = new Date(cur);
    prev.setDate(cur.getDate() - 7);
    for (const st of [cur, prev]) {
        const open = new Date(st), close = new Date(st);
        open.setDate(st.getDate() + 6);                        // 그 주의 화요일 00:00
        close.setDate(st.getDate() + 10);                      // 토요일 00:00 (= 금요일이 끝나는 시각)
        if (n >= open && n < close) return ymd(st);
    }
    return null;
}
function rbNextWindowKey() { return ymd(weekStartWed(nowD())); }          // 신청 기간이 아닐 때, 다음에 신청받는 주(= 지금 진행 중인 주)
function rbPeriodText(key) {                                   // "수 11/4 ~ 화 11/10 사용분"
    const st = new Date(key + 'T00:00:00'), en = new Date(st);
    en.setDate(st.getDate() + 6);
    return '수 ' + md(st) + ' ~ 화 ' + md(en) + ' 사용분';
}
function rbWindowText(key) {                                   // "화 11/10 ~ 금 11/13"
    const st = new Date(key + 'T00:00:00'), a = new Date(st), b = new Date(st);
    a.setDate(st.getDate() + 6); b.setDate(st.getDate() + 9);
    return '화 ' + md(a) + ' ~ 금 ' + md(b);
}
const RB_CLOSED_MSG = '지금은 복구비 신청 기간이 아닙니다.\n신청은 지난 수요일~화요일 사용분을 화요일~금요일에만 받아요.';
function rbRenderWindow() {                                    // 신청 카드 위의 기간 안내
    const el = $('rbu-window');
    if (!el) return;
    const k = rbOpenWeek(), form = $('rbu-form');
    if (form) form.style.display = k ? '' : 'none';                // 신청 기간이 아니면 쓸 수 없는 신청 칸은 접어 둠 (적어 둔 내용은 그대로 남음)
    if (k) {
        el.style.cssText = 'margin-bottom:10px; padding:9px 12px; border-radius:8px; font-size:0.84rem; line-height:1.55; background:#eafaf1; color:#1e8449; border:1px solid #a9dfbf;';
        el.innerHTML = '✅ <b>지금 신청할 수 있어요</b> — ' + esc(rbPeriodText(k)) + '<br><span style="font-size:0.78rem;">' + esc(rbWindowText(k)) + ' 사이에만 받아요. 금요일 24시가 지나면 신청할 수 없습니다.</span>';
    } else {
        const nk = rbNextWindowKey();
        el.style.cssText = 'margin-bottom:10px; padding:9px 12px; border-radius:8px; font-size:0.84rem; line-height:1.55; background:#fdf2e9; color:#a04000; border:1px solid #f5cba7;';
        el.innerHTML = '⛔ <b>지금은 신청 기간이 아니에요</b><br><span style="font-size:0.78rem;">다음 신청: ' + esc(rbWindowText(nk)) + ' (' + esc(rbPeriodText(nk)) + ')<br>신청 기간이 되면 여기에 신청 칸이 열려요.</span>';
    }
}

function rbRecentWeeks(n) {                              // 이번 주부터 n주 (시작 수요일 날짜 키)
    const cur = weekStartWed(nowD()), out = [];
    for (let i = 0; i < n; i++) { const st = new Date(cur); st.setDate(cur.getDate() - i * 7); out.push(ymd(st)); }
    return out;
}
// ── 3주가 지나도 지급되지 않은 복구비는 사라지지 않고 계속 합산 ──
//   최근 3주는 지금처럼 실시간으로 읽고, 그보다 오래된 주(최대 156주=3년)는 "확정됐지만 미지급" · "확인 대기"인 신청만 따로 읽어서 합산에 더함 (지급 완료·반려된 옛 신청은 읽어도 쓰지 않음)
const RB_OLD_WEEKS = 156;
const rbUnresolved = (r) => !!r && !!r.id && (r.status === 'pending' || (r.status === 'approved' && !r.paid));
const rbIsOldWeek = (wk) => !rbRecentWeeks(3).includes(wk);
async function rbLoadOld(force) {
    if (rb.oldBusy || !depsOk()) return;
    const edge = rbRecentWeeks(4)[3];                                                  // 최근 3주 바로 앞 주까지가 "오래된 것"
    if (!force && rb.oldKey === edge && rb.oldAt && Date.now() - rb.oldAt < 180000) return;          // 3분 안에는 다시 읽지 않음
    rb.oldBusy = true;
    try {
        const snap = await db.ref('boss_reimburse').orderByKey().endAt(edge).limitToLast(RB_OLD_WEEKS).once('value'), out = [];
        snap.forEach(wk => { const data = wk.val() || {}; Object.keys(data).forEach(id => { if (rbUnresolved(data[id])) out.push(Object.assign({}, data[id], { _week: wk.key })); }); });
        rb.userOld = out; rb.oldKey = edge; rb.oldAt = Date.now();
    } catch (e) { /* 이번에는 못 읽음 — 이전에 읽은 값을 그대로 쓰고 다음 기회에 다시 시도 */ }
    rb.oldBusy = false;
    rbRenderUser();
}
function rbUserAll() {
    const out = [];
    Object.keys(rb.userData).forEach(k => rb.userData[k].forEach(r => out.push(r)));
    (rb.userOld || []).forEach(r => { if (!rb.userData[r._week]) out.push(r); });                // 3주보다 오래된 미지급 · 확인 대기
    return out;
}
const rbMine = () => rbUserAll().filter(rbIsMine).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
const rbFind = (k) => rb.requests.find(r => sid(r.id) === k) || rbUserAll().find(r => sid(r.id) === k) || null;
// 신청 금액 = 복구 횟수×단가 + 축복 횟수×단가 + 이전 횟수×단가 + (운영진이 직접 기입한) 추가비용. 확정된 신청은 확정 당시 단가(priceSnap) 기준
function rbParts(r) {
    const p = r.priceSnap || rb.prices;
    const base = (Number(r.recoveryCnt) || 0) * (Number(p.recovery) || 0) + (Number(r.blessingCnt) || 0) * (Number(p.blessing) || 0);
    const tr = (Number(r.transferCnt) || 0) * (Number(p.transfer) || 0);
    const ex = Number(r.extraAmount) || 0;
    return { base: base, transfer: tr, extra: ex, total: base + tr + ex };
}
function rbAmount(r) { return rbParts(r).total; }
const rbCntText = (o) => '복구 ' + fmt(o.recoveryCnt) + '회 · 축복 ' + fmt(o.blessingCnt) + '회' + (Number(o.transferCnt) > 0 ? ' · 이전 ' + fmt(o.transferCnt) + '회' : '');

// 관리자 화면 (복구비 탭 > [복구비 관리]): 전체 신청 목록 · 확정/반려/지급 · 단가 · 주간 지급 요약
function rbBuildAdmin() {
    const acc = (id, title, body, open) => `<details class="card rb-acc" id="${id}"${open ? ' open' : ''}><summary><span class="rb-acc-t">${title}</span><span class="rb-acc-sub" id="${id}-sub"></span></summary><div style="padding-top:12px;">${body}</div></details>`;
    $('reimb-pane-admin').innerHTML = `
    <div class="card" id="rb-check-card">
        <h2 style="font-size:1.05rem; margin:0 0 8px;">📬 누가 신청했나 · 확인할 신청</h2>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:6px;">
            <label style="font-weight:bold; color:#2c3e50;">주차:</label>
            <select id="rb-week" onchange="Settle.rbLoadWeek()" style="width:auto; max-width:100%; margin:0; padding:9px 12px; border:2px solid #5D6D7E; border-radius:8px; font-size:0.88rem; font-weight:bold;"></select>
            <span id="rb-week-state" style="font-size:0.78rem;"></span>
        </div>
        <div id="rb-other-pending"></div>
        <div id="rb-list"></div>
        <div id="rb-price-line" style="font-size:0.82rem; color:#7f8c8d; margin-top:10px;"></div>
        <p style="font-size:0.76rem; color:#95a5a6; margin:4px 0 0; line-height:1.5;">이름을 누르면 증빙 사진과 [확정]·[반려] 버튼이 펼쳐집니다. 확정하면 횟수 수정이 잠기고 증빙 사진은 삭제됩니다.</p>
    </div>
    ${acc('rb-acc-open', '📌 지급을 기다리는 신청 (모든 주)', `<p style="font-size:0.78rem; color:#7f8c8d; margin:0 0 10px; line-height:1.5;">확정됐지만 아직 지급하지 않은 신청과 확인 대기 신청을 주차와 상관없이 모아서 보여줍니다. [이 주 열기]를 누르면 그 주의 신청 내역으로 이동해서 지급 처리할 수 있어요.</p><div id="rb-open-all"></div>`)}
    ${acc('rb-acc-sum', '🧾 이 주차 지급 요약', '<div id="rb-summary"></div>')}
    ${acc('rb-rank-card', '🏆 누가 얼마 받았나 · 순위 · 못 받은 사람', `<p style="font-size:0.78rem; color:#7f8c8d; margin:0 0 10px; line-height:1.5;">확정된 복구비 기준이에요. 주차 선택과 상관없이 기간을 따로 고릅니다. (보기만 하는 화면이라 여기서 바꾸는 건 없어요)</p>
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;" id="rb-rank-tabs"></div>
        <div id="rb-rank-body"></div>
        <div id="rb-person" style="margin-top:14px; padding-top:12px; border-top:2px dashed #d5d8dc;">
            <h4 style="margin:0 0 6px; color:#2c3e50; font-size:0.95rem;">👤 사람별 지급 이력</h4>
            <select id="rb-person-sel" onchange="Settle.rbPersonPick(this.value)" style="width:100%; margin:0 0 8px; padding:9px 12px; border:2px solid #5D6D7E; border-radius:8px; font-size:0.9rem; font-weight:bold;"></select>
            <div id="rb-person-body"></div>
        </div>`)}`;
}

// 사용자 화면 (복구비 탭): 내가 받을 돈 · 신청하기 · 내 신청 내역
function rbBuildUser() {
    const lab = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin-bottom:4px;';
    $('reimb-root').innerHTML = `
    <div class="card" id="reimb-seg-bar" style="padding:10px 18px; display:none;">
        <div style="display:flex; gap:8px;">
            <button id="reimb-seg-user" onclick="Settle.showReimbPane('user')" style="flex:1; padding:10px 6px; border-radius:8px; font-weight:bold; font-size:0.9rem; cursor:pointer;">💸 신청 · 내 복구비</button>
            <button id="reimb-seg-admin" onclick="Settle.showReimbPane('admin')" style="flex:1; padding:10px 6px; border-radius:8px; font-weight:bold; font-size:0.9rem; cursor:pointer;">🧾 복구비 관리</button>
        </div>
    </div>
    <div id="reimb-pane-user">
    <div class="card" style="background:#f4faff;">
        <h2 style="font-size:1.05rem; margin:0 0 6px;">💰 내가 받을 돈</h2>
        <div id="rbu-money"></div>
    </div>

    <div class="card">
        <h2 style="font-size:1.05rem; margin:0 0 4px;">💸 복구비 신청</h2>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0 0 12px; line-height:1.5;">게임의 <b>[호칭 → 호칭 리스트]</b> 화면 사진을 올리면 종류(복구·축복)와 점수(= 사용 횟수)를 자동으로 읽습니다. 운영진이 확정하면 혈에서 비용을 지급합니다.<br>📅 <b>지난 수요일~화요일 사용분</b>을 <b>화요일~금요일에만</b> 신청받아요. 놓치면 신청할 수 없고, 그 이전 주는 받지 않습니다.<br>⏰ 주간 호칭 랭킹은 <b>매주 수요일 05시</b>에 초기화되니, 초기화 전에 화면을 찍어 두세요.</p>
        <div id="rbu-window"></div>
        <div id="rbu-form">
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:6px;">
            <label style="font-weight:bold; color:#2c3e50;">신청 대상:</label>
            <select id="rbu-week" onchange="Settle.rbSubmitState()" style="width:auto; margin:0; padding:9px 12px; border:2px solid #5D6D7E; border-radius:8px; font-size:0.86rem; font-weight:bold;"></select>
        </div>
        <div id="rbu-price-line" style="font-size:0.82rem; color:#7f8c8d; margin-bottom:12px;"></div>
        <div style="margin-bottom:12px;"><label style="${lab}">신청자</label><select id="rb-user" onchange="Settle.rbSubmitState()" style="${inputStyle}"></select></div>
        <div id="rbu-state" style="display:none; margin:-4px 0 12px; padding:9px 12px; border-radius:8px; font-size:0.84rem; line-height:1.5;"></div>
        <div style="margin-bottom:10px;">
            <label style="${lab}">호칭 화면 사진 <span style="font-weight:normal; color:#7f8c8d;">(최대 10장 · 복구만/축복만 올려도 됩니다)</span></label>
            <p style="font-size:0.76rem; color:#7f8c8d; margin:0 0 8px; line-height:1.5;">"두려움없이"는 복구, "축복의기사"는 축복 화면입니다. 캐릭터가 여러 개면 캐릭터마다 올리세요(합산됩니다). 게임 화면을 못 찍어 고객센터에 문의한 경우, <b>문의 답변 캡처 한 장</b>(복구·축복이 같이 적힌 것)도 올릴 수 있어요. 읽은 값이 틀리면 직접 고치세요.</p>
            <label for="rb-files" style="display:inline-block; padding:9px 16px; border:2px solid #3498db; border-radius:8px; color:#3498db; font-weight:bold; cursor:pointer; font-size:0.9rem;">🖼️ 사진 선택</label>
            <input type="file" id="rb-files" accept="image/*" multiple style="display:none;" onchange="Settle.rbHandleFiles(this)">
            <div id="rb-shots" style="margin-top:10px;"></div>
            <div id="rb-totals" style="font-size:0.9rem; color:#2c3e50; margin-top:2px;"></div>
        </div>
        <div style="margin-bottom:12px;">
            <label style="${lab}">🚚 이전 횟수 <span id="rbu-transfer-price" style="font-weight:normal; color:#7f8c8d;"></span></label>
            <input type="number" id="rb-transfer" min="0" step="1" placeholder="0" oninput="Settle.rbTransferInput()" style="${inputStyle} margin-bottom:4px;">
            <div style="font-size:0.76rem; color:#7f8c8d; line-height:1.5;">이전한 횟수를 직접 입력하세요. (사진은 필요 없습니다) 금액 = 횟수 × 이전 단가</div>
            <div id="rb-transfer-amt" style="font-size:0.82rem; color:#2980b9; font-weight:bold; margin-top:2px;"></div>
        </div>
        <div style="margin-bottom:12px;"><label style="${lab}">메모 (선택)</label><input type="text" id="rb-memo" maxlength="100" placeholder="예: 본캐·부캐 합산" style="${inputStyle}"></div>
        <button class="btn btn-primary" id="rb-submit-btn" onclick="Settle.rbSubmit()" style="width:100%; padding:12px; font-size:1rem;">📤 제출</button>
        </div>
    </div>

    <div class="card">
        <h3 style="margin:0 0 12px; color:#2c3e50; font-size:1rem;">📋 내 신청 내역 <span style="font-weight:normal; color:#95a5a6; font-size:0.78rem;">(최근 3주 + 지급 전 신청 전부)</span></h3>
        <div id="rbu-list"></div>
    </div>
    </div>
    <div id="reimb-pane-admin" style="display:none;"></div>`;
}

// 복구비 탭: 관리자는 [신청 · 내 복구비] / [복구비 관리]를 전환 (복구비 관리는 관리자 전용)
function showReimbPane(p) {
    if (!$('reimb-pane-user') && typeof rbUserOpen === 'function') rbUserOpen();               // 아직 화면을 만들기 전이면 먼저 만듦
    if (p === 'admin' && !isAdmin) p = 'user';
    rb.pane = p;
    const on = 'background:#2c3e50; color:white; border:2px solid #2c3e50;', off = 'background:white; color:#2c3e50; border:2px solid #d5d8dc;';
    const css = ' flex:1; padding:10px 6px; border-radius:8px; font-weight:bold; font-size:0.9rem; cursor:pointer;';
    const bu = $('reimb-seg-user'), ba = $('reimb-seg-admin'), pu = $('reimb-pane-user'), pa = $('reimb-pane-admin');
    if (!pu || !pa) return;
    if (bu) bu.style.cssText = (p === 'user' ? on : off) + css;
    if (ba) ba.style.cssText = (p === 'admin' ? on : off) + css;
    pu.style.display = p === 'user' ? 'block' : 'none';
    pa.style.display = p === 'admin' ? 'block' : 'none';
    if (p === 'admin') rbAdminInit();
}
function reimbSegSync() {                                          // 관리자 모드에 맞게 전환 막대를 보이거나 숨김
    const bar = $('reimb-seg-bar');
    if (!bar) return;
    bar.style.display = isAdmin ? '' : 'none';
    if (isAdmin) rbLoadOpenAll(false);                      // [복구비 관리] 버튼에 확인 안 한 신청 개수를 보여 주려고 미리 읽음 (1분 안에는 다시 읽지 않음)
    if (!isAdmin && rb.pane === 'admin') showReimbPane('user');
    else if (isAdmin && rb.pane === 'admin') { rbRenderPriceLine(); rbRender(); }
}

// 단가는 사용자·관리자 화면이 함께 사용
function rbEnsurePrices() {
    if (rb.priceBound) return;
    rb.priceBound = true;
    db.ref('hunter_config/reimbursePrices').on('value', snap => {
        const v = snap.val() || {};
        rb.prices = { recovery: Number(v.recovery) || 0, blessing: Number(v.blessing) || 0, transfer: Number(v.transfer) || 0 };
        rbRenderPriceLine(); rbRender(); rbRenderUser();
    });
}

function rbAdminInit() {
    if (!rb.inited) { rbBuildAdmin(); rbPopulateWeeks(); rb.inited = true; }
    else rbPopulateWeeks();
    rbEnsurePrices();
    if (!rb.weekRef) rbLoadWeek();
    rbRenderPriceLine();
    rbRender();
    rbLoadOpenAll(false);                                   // 모든 주의 미지급 · 확인 대기 (1분 안에는 다시 읽지 않음)
    rbRankLoad(false);
}

// 사용자 탭을 열 때: 화면 만들기 + 최근 3주 신청 구독
function rbUserOpen() {
    if (!depsOk()) return;
    if (!rb.uInited) { rbBuildUser(); rb.uInited = true; }
    rbPopulateUserWeeks();
    rbPopulateUsers();
    rbEnsurePrices();
    rbUserAttach();
    rbRenderUser();
    reimbSegSync();
    showReimbPane(rb.pane || 'user');                       // 마지막으로 보던 화면(신청 / 관리)을 유지
}
function rbUserAttach() {
    const keys = rbRecentWeeks(3);
    Object.keys(rb.userRefs).forEach(k => {                  // 새 주가 시작되어 범위를 벗어난 주차는 구독 해제
        if (keys.includes(k)) return;
        try { rb.userRefs[k].ref.off('value', rb.userRefs[k].cb); } catch (e) { /* 이미 해제됨 */ }
        delete rb.userRefs[k]; delete rb.userData[k];
    });
    keys.forEach(key => {
        if (rb.userRefs[key]) return;
        const ref = db.ref('boss_reimburse/' + key);
        const cb = snap => {
            const data = snap.val() || {};
            rb.userData[key] = Object.values(data).filter(r => r && r.id).map(r => Object.assign({}, r, { _week: key }));
            rbRenderUser();
        };
        rb.userRefs[key] = { ref: ref, cb: cb };
        ref.on('value', cb);
    });
    rbLoadOld(false);                                       // 3주보다 오래된 미지급 · 확인 대기도 함께 (새 주가 시작되어 범위를 벗어난 주도 여기서 이어짐)
}
function initUserReimb() {                               // 복구비 탭이 열릴 때마다 (app.js 수정 없이 감지)
    const tab = $('tab-reimb');
    if (!tab) return;
    let was = tab.classList.contains('active');
    new MutationObserver(() => {
        const now = tab.classList.contains('active');
        if (now && !was) afterAuth(rbUserOpen);
        was = now;
    }).observe(tab, { attributes: true, attributeFilter: ['class'] });
    if (was) afterAuth(rbUserOpen);
}

// ── 운영진: 모든 주의 "확정됐지만 미지급" · "확인 대기"를 한눈에 (주차 선택에 없는 오래된 주도 여기서 바로 열 수 있음) ──
async function rbLoadOpenAll(force) {
    const o = rb.openAll;
    if (o.busy || !depsOk()) return;
    if (!force && o.at && Date.now() - o.at < 60000) { rbRenderOpenAll(); return; }
    o.busy = true; o.err = ''; rbRenderOpenAll();
    try {
        const snap = await db.ref('boss_reimburse').orderByKey().limitToLast(RB_OLD_WEEKS).once('value'), weeks = {};
        snap.forEach(wk => { weeks[wk.key] = Object.keys(wk.val() || {}).map(id => Object.assign({}, wk.val()[id], { _week: wk.key })).filter(r => r && r.id); });
        o.weeks = weeks; o.at = Date.now();
    } catch (e) { o.err = (e && e.message) ? e.message : '알 수 없는 오류'; }
    o.busy = false;
    rbRenderOpenAll();
    if (rb.rank && rb.rank.loaded) rbRankRender();
}
function rbRenderOpenAll() {
    const box = $('rb-open-all');
    const o = rb.openAll;
    if (o.at) rbRenderPendingAlert(Object.assign({}, o.weeks, rb.week && rb.inited ? { [rb.week]: rb.requests } : {}));
    if (!box) return;
    if (o.busy && !o.at) { box.innerHTML = '<div style="padding:10px; text-align:center; color:#7f8c8d; font-size:0.86rem;">⏳ 모든 주의 신청을 불러오는 중…</div>'; return; }
    if (o.err && !o.at) { box.innerHTML = `<div style="padding:10px; text-align:center; color:#c0392b; font-size:0.86rem;">❌ 불러오지 못했습니다: ${esc(o.err)} ${actBtn('🔄 다시 시도', 'Settle.rbLoadOpenAll(true)', '#5D6D7E')}</div>`; return; }
    const weeks = Object.assign({}, o.weeks);
    if (rb.week && rb.inited) weeks[rb.week] = rb.requests;                                  // 지금 열어 둔 주는 실시간 값으로
    const rows = [];
    Object.keys(weeks).sort().reverse().forEach(wk => {
        const list = (weeks[wk] || []).filter(rbUnresolved), unpaid = list.filter(r => r.status === 'approved'), pend = list.filter(r => r.status === 'pending');
        if (list.length) rows.push({ wk: wk, unpaidCnt: unpaid.length, unpaid: unpaid.reduce((t, r) => t + rbAmount(r), 0), pendCnt: pend.length, pend: pend.reduce((t, r) => t + rbAmount(r), 0), names: Array.from(new Set(list.map(r => r.name))) });
    });
    const tU = rows.reduce((t, x) => t + x.unpaid, 0), cU = rows.reduce((t, x) => t + x.unpaidCnt, 0), tP = rows.reduce((t, x) => t + x.pend, 0), cP = rows.reduce((t, x) => t + x.pendCnt, 0);
    const subO = $('rb-acc-open-sub');
    if (subO) subO.textContent = cU || cP ? `미지급 ${cU}건 · 확인 대기 ${cP}건` : '없음';
    const byUser = {};
    Object.keys(weeks).forEach(wk => (weeks[wk] || []).filter(r => rbUnresolved(r) && r.status === 'approved').forEach(r => { byUser[r.name] = (byUser[r.name] || 0) + rbAmount(r); }));
    const users = Object.keys(byUser).sort((a, b) => byUser[b] - byUser[a]);
    const tile = (label, val, bg, color) => `<div style="flex:1; min-width:100px; background:${bg}; border-radius:8px; padding:10px; text-align:center;"><div style="font-size:0.74rem; color:#7f8c8d;">${label}</div><div style="font-size:1rem; font-weight:bold; color:${color};">${val}</div></div>`;
    box.innerHTML = `<div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
            ${tile('미지급 (확정됨) 전체', fmt(tU) + ' ' + UNIT + ' · ' + cU + '건', '#fef9e7', '#d35400')}
            ${tile('확인 대기 전체', cP + '건 · ' + fmt(tP) + ' ' + UNIT, '#e8f4fd', '#2980b9')}
        </div>
        ${rows.length ? rows.map(x => `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:8px 10px; border:1px solid #e5e8ea; border-radius:8px; margin-bottom:6px; background:white;">
            <div style="font-size:0.84rem; color:#2c3e50; min-width:0;"><b>${esc(rbWeekName(x.wk))}</b><div style="font-size:0.78rem; color:#7f8c8d;">${x.unpaidCnt ? '미지급 ' + x.unpaidCnt + '건 ' + fmt(x.unpaid) + ' ' + UNIT : ''}${x.unpaidCnt && x.pendCnt ? ' · ' : ''}${x.pendCnt ? '확인 대기 ' + x.pendCnt + '건 ' + fmt(x.pend) + ' ' + UNIT : ''}<br>${esc(x.names.join(' · '))}</div></div>
            ${actBtn('📂 이 주 열기', `Settle.rbOpenWeekFor('${x.wk}')`, '#5D6D7E')}
        </div>`).join('') : '<p style="color:#27ae60; text-align:center; padding:10px; margin:0; font-size:0.9rem;">✅ 지급을 기다리는 신청이 없습니다.</p>'}
        ${users.length ? `<div style="margin-top:8px; font-size:0.8rem; color:#7f8c8d; line-height:1.7;"><b>사람별 미지급(확정) 합계</b><br>${users.map(n => esc(n) + ' <b style="color:#d35400;">' + fmt(byUser[n]) + '</b>').join(' · ')}</div>` : ''}
        <div style="margin-top:8px; display:flex; gap:6px; align-items:center; flex-wrap:wrap;">${actBtn('🔄 새로 불러오기', 'Settle.rbLoadOpenAll(true)', '#5D6D7E')}<span style="font-size:0.74rem; color:#95a5a6;">최근 ${RB_OLD_WEEKS}주 · ${o.at ? new Date(o.at).toLocaleTimeString('ko-KR') + ' 기준' : ''}${o.busy ? ' · 갱신 중…' : ''}</span></div>`;
}
function rbOpenWeekFor(key) {                                  // 주차 선택에 없는 오래된 주도 열 수 있게 선택지를 더해서 그 주를 엶
    const sel = $('rb-week');
    if (!sel) return;
    if (!Array.from(sel.options).some(o => o.value === key)) {
        const opt = document.createElement('option');
        opt.value = key; opt.textContent = rbWeekName(key);
        opt.dataset.extra = '1';
        const after = Array.from(sel.options).find(o => o.value < key);                                  // 날짜 내림차순 자리
        sel.insertBefore(opt, after || null);
    }
    sel.value = key;
    rbLoadWeek();
    const list = $('rb-check-card');
    if (list && list.scrollIntoView) list.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// 이번 주(진행 중인 주)는 화·금 신청 기간(화요일 00:00~)이 되기 전에는 신청도 지급도 없으므로 관리 화면에서 숨김.
//   (화요일에 미리 들어온 신청은 [지급을 기다리는 신청 (모든 주)]에는 보이고, 수요일부터 [지난 주]로 나옴)
const rbCurWeekShown = () => false;                       // 수요일 0시에 주가 바뀌면 그 주가 [지난 주]로 나타남 (진행 중인 주는 항상 숨김)
const rbAdminWeeks = (n) => rbRecentWeeks(n + 1).slice(rbCurWeekShown() ? 0 : 1, rbCurWeekShown() ? n : n + 1);
function rbPopulateWeeks() {                              // 관리자: 최근 26주 (그보다 오래된 주는 [이 주 열기]로)
    const sel = $('rb-week');
    if (!sel) return;
    const prev = sel.value, keys = rbAdminWeeks(26);
    Array.from(sel.options).forEach(o => { if (!keys.includes(o.value) && o.dataset.extra !== '1') o.remove(); });
    keys.forEach(k => { if (!Array.from(sel.options).some(o => o.value === k)) { const o = document.createElement('option'); o.value = k; o.textContent = rbWeekName(k); const after = Array.from(sel.options).find(x => x.value < k); sel.insertBefore(o, after || null); } });
    sel.value = prev && Array.from(sel.options).some(o => o.value === prev) ? prev : (keys[0] || '');
}
function rbPopulateUserWeeks() {                          // 사용자: 지금 신청받는 주 하나만 (신청 기간이 아니면 비어 있음)
    const sel = $('rbu-week');
    if (!sel) return;
    const k = rbOpenWeek();
    sel.innerHTML = k ? `<option value="${k}">${esc(rbPeriodText(k))}</option>` : '<option value="">(신청 기간 아님)</option>';
    sel.value = k || '';
    sel.disabled = true;                                    // 고를 수 있는 주가 하나뿐이라 바꿀 수 없음
}

function rbPopulateUsers() {
    const sel = $('rb-user');
    if (!sel) return;
    const prev = sel.value;
    const sorted = getUsers().slice().sort((a, b) => koCmp(a.name, b.name));
    const names = myNameList();
    const mine = sorted.find(u => names.includes(u.name));
    sel.innerHTML = '<option value="">신청자 선택</option>' + sorted.map(u => `<option value="${Number(u.id)}">${esc(u.name)}</option>`).join('');
    if (prev && sorted.some(u => String(u.id) === prev)) sel.value = prev;
    else if (mine) sel.value = String(mine.id);
}

// ── 호칭 화면 사진에서 종류/점수 읽기 ─────────────────────────────
// 종류: "두려움없이 / 사망 패널티 복구 횟수" → 복구, "축복의기사 / 신녀의 축복 사용 횟수" → 축복 (옵션 문구의 "축복 소모량"과 헷갈리지 않게 고유 문구만 사용)
// 점수: "점수/도달률" 바로 뒤, 또는 "내순위 N위" 바로 뒤의 "숫자+점" ("점"은 %로 읽히기도 함, +15% 같은 옵션 수치는 제외)
// 못 읽으면 틀린 값을 내지 않고 비워 둠 → 직접 입력
// 고객센터 문의 답변 캡처: "사망 패널티 복구 : 33회 / 신녀의 축복 사용 : 25회" — 한 장에 두 횟수가 같이 있음
function rbParseInquiry(flat) {
    const num = (re) => { const m = re.exec(flat); return m ? Number(m[1]) : null; };
    const rec = num(/사망패널티복구[:：;.,]?(\d{1,4})[회호]/);
    const bless = num(/신녀의?축복사용[:：;.,]?(\d{1,4})[회호]/);
    if (rec === null && bless === null) return null;
    return { kind: 'inquiry', value: rec, value2: bless, conf: (rec !== null && bless !== null) ? 'high' : 'mid' };
}
function rbParseShot(raw) {
    const flat = String(raw || '').replace(/\s+/g, '');
    const inq = rbParseInquiry(flat);
    if (inq) return inq;                                       // 문의 답변은 "사망 패널티"·"신녀의 축복" 문구가 들어 있어 호칭 화면보다 먼저 확인
    let kind = '';
    if (/두려움|사망패널티|복구횟수/.test(flat)) kind = 'recovery';
    else if (/축복의기사|신녀의축복|축복사용횟수/.test(flat)) kind = 'blessing';
    const after = (re, span) => {
        const m = re.exec(flat);
        if (!m) return null;
        const seg = flat.slice(m.index + m[0].length, m.index + m[0].length + span);
        const g = /([+\-]?)(\d{1,4})[점%]/g;
        let c;
        while ((c = g.exec(seg))) { if (!c[1]) return Number(c[2]); }
        return null;
    };
    const score = after(/점수\/?도달률/, 10);
    const header = after(/내순위\d{1,3}위/, 6);
    let value = null, conf = '';
    if (score !== null && header !== null) { value = score; conf = score === header ? 'high' : 'low'; }
    else if (score !== null || header !== null) { value = score !== null ? score : header; conf = 'mid'; }
    return { kind: kind, value: value, conf: conf };
}
function rbMergeReads(a, b) {                       // a: 1차(대비 보정), b: 2차(원본)
    if (a.kind === 'inquiry' || b.kind === 'inquiry') {
        const v1 = a.value !== null && a.value !== undefined ? a.value : (b.value !== undefined ? b.value : null);
        const v2 = a.value2 !== null && a.value2 !== undefined ? a.value2 : (b.value2 !== undefined ? b.value2 : null);
        const agree = a.kind === 'inquiry' && b.kind === 'inquiry' && a.value === b.value && a.value2 === b.value2;
        return { kind: 'inquiry', value: v1, value2: v2, conf: (v1 !== null && v2 !== null && (agree || a.conf === 'high')) ? 'high' : 'mid' };
    }
    const kind = a.kind || b.kind;
    if (a.value !== null && b.value !== null) return { kind: kind, value: a.value, conf: a.value === b.value ? 'high' : 'low' };
    if (a.value !== null) return { kind: kind, value: a.value, conf: a.conf };
    if (b.value !== null) return { kind: kind, value: b.value, conf: b.conf === 'high' ? 'mid' : b.conf };
    return { kind: kind, value: null, conf: '' };
}

// 글자가 잘 읽히도록 확대 + 흑백 + 대비 보정 (밝기 분포 기준이라 화면마다 밝기가 달라도 동작)
function rbEnhance(src) {
    const scale = Math.max(1, Math.min(2, 2800 / src.width));
    const c = document.createElement('canvas');
    c.width = Math.round(src.width * scale); c.height = Math.round(src.height * scale);
    const g = c.getContext('2d');
    g.drawImage(src, 0, 0, c.width, c.height);
    const d = g.getImageData(0, 0, c.width, c.height), px = d.data, n = px.length / 4;
    const lum = new Uint8Array(n), hist = new Array(256).fill(0);
    for (let i = 0; i < n; i++) { const y = (0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]) | 0; lum[i] = y; hist[y]++; }
    const pick = (p) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * p) return v; } return 255; };
    const lo = pick(0.05), hi = Math.max(lo + 30, pick(0.995));
    for (let i = 0; i < n; i++) { const v = Math.max(0, Math.min(255, (lum[i] - lo) * 255 / (hi - lo))); px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = v; }
    g.putImageData(d, 0, 0);
    return c;
}

async function rbGetWorker() {
    if (typeof Tesseract === 'undefined' && typeof loadLib === 'function') { try { await loadLib('Tesseract'); } catch (e) { /* 아래에서 처리 */ } }      // 사진을 올릴 때 처음 내려받음
    if (typeof Tesseract === 'undefined' || !Tesseract || typeof Tesseract.createWorker !== 'function') throw new Error('ocr-unavailable');
    if (!rb.workerP) rb.workerP = Promise.resolve(Tesseract.createWorker('kor+eng')).catch(e => { rb.workerP = null; throw e; });
    return rb.workerP;
}
function rbWithTimeout(p, ms) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), ms);
        p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
    });
}
async function rbReadCanvas(src) {
    const worker = await rbGetWorker();
    const first = rbParseShot((await rbWithTimeout(worker.recognize(rbEnhance(src)), 90000)).data.text);
    if (first.conf === 'high') return first;                               // 두 곳에서 같은 값 → 확실
    let second = { kind: '', value: null, conf: '' };
    try { second = rbParseShot((await rbWithTimeout(worker.recognize(src), 90000)).data.text); } catch (e) { /* 1차 결과만 사용 */ }
    return rbMergeReads(first, second);
}

// ── 사진 올리기: 사진마다 [종류 · 횟수] 행이 생기고, 자동으로 읽은 값이 미리 채워짐 (모두 수정 가능) ──
const rbCountKind = (kind, except) => rb.shots.filter(x => x.kind === kind && x !== except).length;
function rbTotals() {
    const t = { recovery: 0, blessing: 0 };
    rb.shots.forEach(x => {
        if (x.kind === 'inquiry') { t.recovery += Number(x.cnt) || 0; t.blessing += Number(x.cnt2) || 0; }     // 문의 답변 한 장 = 복구 + 축복
        else if (t[x.kind] !== undefined) t[x.kind] += Number(x.cnt) || 0;
    });
    return t;
}
function rbDefaultKind() {                                      // 사진을 읽으면 종류가 자동으로 바뀌므로 여기서는 임시값
    if (rbCountKind('recovery') === 0) return 'recovery';
    if (rbCountKind('blessing') === 0) return 'blessing';
    return 'recovery';
}

// 파일 → {원본 캔버스(글자 읽기용), 압축한 사진(저장용)}. 저장용은 증빙 확인만 되면 되므로 작게 (사진 한 장 약 50~100KB)
function rbPrepare(file) {
    return new Promise(resolve => {
        if (!file || !file.type || file.type.indexOf('image/') !== 0) { resolve(null); return; }
        const reader = new FileReader();
        reader.onerror = () => resolve(null);
        reader.onload = e => {
            const img = new Image();
            img.onerror = () => resolve(null);
            img.onload = () => {
                const full = document.createElement('canvas');
                full.width = img.width; full.height = img.height;
                full.getContext('2d').drawImage(img, 0, 0);
                const draw = (maxSide, q) => {
                    const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
                    const c = document.createElement('canvas');
                    c.width = Math.max(1, Math.round(img.width * scale));
                    c.height = Math.max(1, Math.round(img.height * scale));
                    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                    return c.toDataURL('image/jpeg', q);
                };
                let out = draw(1280, 0.55);
                if (out.length > 250000) out = draw(1000, 0.5);
                resolve({ data: out, canvas: full });
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(file);
    });
}

async function rbHandleFiles(input) {
    const files = Array.from(input.files || []);
    input.value = '';
    if (!files.length) return;
    const room = RB_MAX_SHOTS - rb.shots.length;
    if (room <= 0) { alert('사진은 최대 ' + RB_MAX_SHOTS + '장까지 올릴 수 있습니다.'); return; }
    if (files.length > room) alert('최대 ' + RB_MAX_SHOTS + '장까지라서 앞의 ' + room + '장만 사용합니다.');
    for (const f of files.slice(0, room)) {
        const prep = await rbPrepare(f);
        if (!prep) { alert('이미지를 읽을 수 없습니다: ' + (f.name || '')); continue; }
        const shot = { id: ++rb.shotSeq, data: prep.data, kind: rbDefaultKind(), detKind: '', cnt: '', cnt2: '', auto: null, auto2: null, conf: '', status: 'reading', manual: false, kindManual: false, _canvas: prep.canvas };
        rb.shots.push(shot);
        rbRenderShots();
        rb.ocrQ = rb.ocrQ.then(() => rbOcrShot(shot)).catch(() => {});
    }
}

async function rbOcrShot(shot) {
    if (!rb.shots.includes(shot)) { shot._canvas = null; return; }          // 읽기 전에 지운 사진
    try {
        const res = await rbReadCanvas(shot._canvas);
        if (!rb.shots.includes(shot)) return;
        shot.status = 'done';
        shot.detKind = res.kind || '';
        shot.auto = res.value;
        shot.conf = res.conf;
        if (res.kind && !shot.kindManual && res.kind !== shot.kind) shot.kind = res.kind;
        if (res.value !== null && !shot.manual) shot.cnt = res.value;        // 사용자가 직접 입력했다면 덮어쓰지 않음
        shot.auto2 = (res.value2 === undefined) ? null : res.value2;
        if (res.kind === 'inquiry' && res.value2 !== null && res.value2 !== undefined && !shot.manual2) shot.cnt2 = res.value2;
    } catch (e) {
        shot.status = 'fail';
    } finally {
        shot._canvas = null;
        rbRenderShots();
    }
}

function rbShotNote(x) {
    if (x.status === 'reading') return '🔍 사진을 읽는 중... (직접 입력해도 됩니다)';
    const parts = [];
    const edited = x.auto !== null && Number(x.cnt) !== x.auto;
    if (x.kind === 'inquiry') {                                      // 문의 답변 캡처 — 복구·축복 두 값
        if (x.status === 'fail') return '⚠️ 자동 인식을 사용할 수 없습니다 — 복구·축복 횟수를 직접 입력하세요 (없으면 0)';
        const e1 = x.auto !== null && Number(x.cnt) !== x.auto, e2 = x.auto2 !== null && Number(x.cnt2) !== x.auto2;
        if (x.auto === null && x.auto2 === null) parts.push('❌ 횟수를 읽지 못했습니다 — 직접 입력하세요 (없으면 0)');
        else if (e1 || e2) parts.push('✏️ 직접 수정함 (자동 인식: 복구 ' + (x.auto === null ? '-' : x.auto) + ' · 축복 ' + (x.auto2 === null ? '-' : x.auto2) + ')');
        else if (x.conf === 'high') parts.push('✅ 자동 인식 (복구 ' + x.auto + ' · 축복 ' + x.auto2 + ')');
        else parts.push('⚠️ 한쪽만 읽었습니다 (복구 ' + (x.auto === null ? '?' : x.auto) + ' · 축복 ' + (x.auto2 === null ? '?' : x.auto2) + ') — 사진과 맞는지 확인하세요');
        return parts.join(' · ');
    }
    if (x.status === 'fail') parts.push('⚠️ 자동 인식을 사용할 수 없습니다 — 횟수를 직접 입력하세요');
    else if (x.auto === null) parts.push('❌ 점수를 읽지 못했습니다 — 횟수를 직접 입력하세요');
    else if (edited) parts.push('✏️ 직접 수정함 (자동 인식: ' + x.auto + ')');
    else if (x.conf === 'high') parts.push('✅ 자동 인식 (' + x.auto + '점)');
    else parts.push('⚠️ ' + x.auto + '점으로 읽었습니다 — 사진과 맞는지 확인하세요');
    if (x.detKind && x.detKind !== x.kind) parts.push('⚠️ 사진은 ' + RB_KIND[x.detKind] + ' 화면으로 보입니다');
    if (!x.kind) parts.push('⚠️ 종류를 선택하세요');
    return parts.join(' · ');
}

function rbRenderShots() {
    const box = $('rb-shots');
    if (!box) return;
    box.innerHTML = rb.shots.map(x => `
        <div style="display:flex; gap:10px; align-items:flex-start; padding:8px; border:1px solid #e5e8ea; border-radius:8px; margin-bottom:8px; background:#fafbfc;">
            <img src="${rbSafeSrc(x.data)}" style="width:64px; height:64px; object-fit:cover; border-radius:6px; border:1px solid #ddd; flex:none;">
            <div style="flex:1; min-width:0;">
                <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
                    <select onchange="Settle.rbShotKind(${x.id}, this.value)" style="width:auto; margin:0; padding:6px 8px; border:2px solid #ddd; border-radius:6px; font-size:0.88rem; font-weight:bold;">
                        <option value=""${x.kind === '' ? ' selected' : ''}>종류</option>
                        <option value="recovery"${x.kind === 'recovery' ? ' selected' : ''}>복구</option>
                        <option value="blessing"${x.kind === 'blessing' ? ' selected' : ''}>축복</option>
                        <option value="inquiry"${x.kind === 'inquiry' ? ' selected' : ''}>문의 답변(복구+축복)</option>
                    </select>
                    ${x.kind === 'inquiry' ? `<span style="font-size:0.85rem; color:#555;">복구</span>` : ''}
                    <input type="number" id="rb-shot-cnt-${x.id}" min="0" step="1" value="${esc(x.cnt)}" oninput="Settle.rbShotCount(${x.id}, this.value)" placeholder="${x.kind === 'inquiry' ? '복구' : '횟수'}" style="width:84px; margin:0; padding:6px 8px; border:2px solid #ddd; border-radius:6px; font-size:0.95rem;">
                    <span style="font-size:0.85rem; color:#555;">회</span>
                    ${x.kind === 'inquiry' ? `<span style="font-size:0.85rem; color:#555;">· 축복</span>
                    <input type="number" id="rb-shot-cnt2-${x.id}" min="0" step="1" value="${esc(x.cnt2)}" oninput="Settle.rbShotCount2(${x.id}, this.value)" placeholder="축복" style="width:84px; margin:0; padding:6px 8px; border:2px solid #ddd; border-radius:6px; font-size:0.95rem;">
                    <span style="font-size:0.85rem; color:#555;">회</span>` : ''}
                </div>
                <div id="rb-shot-note-${x.id}" style="font-size:0.74rem; color:#7f8c8d; margin-top:4px; line-height:1.4;">${esc(rbShotNote(x))}</div>
            </div>
            <button onclick="Settle.rbRemoveShot(${x.id})" style="width:26px; height:26px; border-radius:50%; border:none; background:#e74c3c; color:white; cursor:pointer; font-size:12px; line-height:1; flex:none;">✕</button>
        </div>`).join('');
    rbRenderTotals();
}
function rbRenderTotals() {
    const el = $('rb-totals');
    if (!el) return;
    const t = rbTotals();
    el.innerHTML = rb.shots.length ? `복구 횟수 <b style="color:#2980b9;">${fmt(t.recovery)}</b>회 · 축복 횟수 <b style="color:#2980b9;">${fmt(t.blessing)}</b>회 <span style="color:#95a5a6; font-size:0.76rem;">(사진별 횟수의 합계)</span>` : '';
}
function rbShotFind(id) { return rb.shots.find(x => x.id === Number(id)); }
function rbShotCount(id, v) {
    const x = rbShotFind(id);
    if (!x) return;
    x.cnt = (v === '' || v === null) ? '' : Math.max(0, parseInt(v) || 0);
    x.manual = true;
    const note = $('rb-shot-note-' + x.id);
    if (note) note.textContent = rbShotNote(x);
    rbRenderTotals();
}
function rbShotCount2(id, v) {                                   // 문의 답변 캡처의 축복 횟수
    const x = rbShotFind(id);
    if (!x) return;
    x.cnt2 = (v === '' || v === null) ? '' : Math.max(0, parseInt(v) || 0);
    x.manual2 = true;
    const note = $('rb-shot-note-' + x.id);
    if (note) note.textContent = rbShotNote(x);
    rbRenderTotals();
}
function rbShotKind(id, v) {
    const x = rbShotFind(id);
    if (!x) return;
    x.kind = v;
    x.kindManual = true;
    rbRenderShots();
}
function rbRemoveShot(id) {
    const x = rbShotFind(id);
    if (!x) return;
    rb.shots = rb.shots.filter(y => y !== x);
    x._canvas = null;
    rbRenderShots();
}


function rbLoadWeek() {
    rb.week = $('rb-week').value;
    rb.open.clear(); rbRowOpen.clear();
    if (rb.weekRef && rb.weekCb) rb.weekRef.off('value', rb.weekCb);      // 내 구독만 해제 (같은 주차를 보는 사용자 탭 구독은 유지)
    const key = rb.week;
    const ref = db.ref('boss_reimburse/' + key);
    const cb = snap => {
        if (rb.weekRef !== ref) return;
        const data = snap.val() || {};
        rb.requests = Object.values(data).filter(r => r && r.id).map(r => Object.assign({}, r, { _week: key }))
            .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        rbRender();
    };
    rb.weekRef = ref; rb.weekCb = cb;
    ref.on('value', cb);
}

function rbRenderPriceLine() {
    const p = rb.prices;
    const has = p.recovery || p.blessing || p.transfer;
    const txt = has
        ? `지급 단가(회당): 복구 ${fmt(p.recovery)} · 축복 ${fmt(p.blessing)} · 이전 ${fmt(p.transfer)} ${UNIT}`
        : '지급 단가가 아직 설정되지 않았습니다. (운영진이 복구·축복·이전 단가를 각각 설정하면 금액이 계산됩니다)';
    const adm = $('rb-price-line');
    if (adm) adm.innerHTML = esc(txt) + (isAdmin ? ' <button onclick="Settle.rbSetPrices()" style="margin-left:6px; padding:4px 10px; border:none; border-radius:6px; background:#8e44ad; color:white; font-size:0.78rem; font-weight:bold; cursor:pointer;">⚙️ 단가 설정</button>' : '');
    const usr = $('rbu-price-line');
    if (usr) usr.textContent = txt;
    const tp = $('rbu-transfer-price');
    if (tp) tp.textContent = p.transfer ? '(1회당 ' + fmt(p.transfer) + ' ' + UNIT + ')' : '(단가 미설정)';
    rbRenderTransferPreview();
}
function rbRenderTransferPreview() {
    const el = $('rb-transfer-amt'), inp = $('rb-transfer');
    if (!el || !inp) return;
    const n = Number(inp.value) || 0;
    el.textContent = n > 0 ? '예상 이전비: ' + fmt(n) + ' × ' + fmt(rb.prices.transfer) + ' = ' + fmt(n * (Number(rb.prices.transfer) || 0)) + ' ' + UNIT : '';
}

// ── 이미지 선택/압축 ──
// ── 제출 ──
async function rbSubmit() {
    const user = userById(parseInt($('rb-user').value));
    const memo = $('rb-memo').value.trim();
    const week = $('rbu-week') ? $('rbu-week').value : rb.week;
    const openKey = rbOpenWeek();                                              // 신청 기간(화~금)인지, 그 주가 맞는지 제출하는 지금 다시 확인
    if (!openKey) { alert(RB_CLOSED_MSG); rbPopulateUserWeeks(); rbRenderUser(); return; }
    if (week !== openKey) { alert('신청 대상 주가 바뀌었습니다. 화면을 새로고침해서 다시 확인하세요.'); rbPopulateUserWeeks(); rbRenderUser(); return; }
    if (!user)    { alert('신청자를 선택하세요.'); return; }
    const localMine = (rb.userData[week] || []).filter(r => Number(r.userId) === Number(user.id));
    if (localMine.some(r => r.status === 'approved')) { alert(rbLockMsg(user.name)); return; }          // 확정된 주차는 제출 불가
    const trRaw = ($('rb-transfer') ? $('rb-transfer').value : '').trim();
    const transfer = trRaw === '' ? 0 : Number(trRaw);
    if (!Number.isInteger(transfer) || transfer < 0) { alert('이전 횟수는 0 이상의 정수로 입력하세요.'); return; }
    if (rb.shots.length === 0 && transfer <= 0) { alert('호칭 화면 사진을 1장 이상 올려주세요. (이전 횟수만 신청하는 경우에는 이전 횟수를 입력하세요)'); return; }
    if (rb.shots.some(x => x.status === 'reading' && !x.manual)) { alert('사진을 읽는 중입니다. 잠시 뒤에 다시 눌러주세요. (횟수를 직접 입력해도 됩니다)'); return; }
    for (let i = 0; i < rb.shots.length; i++) {
        const x = rb.shots[i];
        if (!x.kind) { alert((i + 1) + '번째 사진의 종류(복구/축복/문의 답변)를 선택하세요.'); return; }
        if (x.kind === 'inquiry') {                                                 // 문의 답변: 복구·축복 중 적힌 것만 있어도 됨 (비워 두면 0회)
            const a = x.cnt === '' ? 0 : Number(x.cnt), b = x.cnt2 === '' ? 0 : Number(x.cnt2);
            if (isNaN(a) || isNaN(b) || a < 0 || b < 0) { alert((i + 1) + '번째 사진(문의 답변)의 복구·축복 횟수를 확인하세요.'); return; }
            if (a + b <= 0) { alert((i + 1) + '번째 사진(문의 답변)의 복구 또는 축복 횟수를 입력하세요.'); return; }
        } else if (x.cnt === '' || isNaN(Number(x.cnt)) || Number(x.cnt) < 0) { alert((i + 1) + '번째 사진의 횟수를 입력하세요.'); return; }
    }
    if (rb.shots.length > RB_MAX_SHOTS) { alert('사진은 최대 ' + RB_MAX_SHOTS + '장까지입니다.'); return; }
    const t = rbTotals();
    if (t.recovery + t.blessing + transfer <= 0) { alert('복구·축복·이전 횟수가 모두 0입니다. 횟수를 확인하세요.'); return; }
    // 같은 사진을 두 번 올렸는지 / 같은 종류에서 횟수가 똑같은 사진이 있는지 (서로 다른 캐릭터 사진이 맞는지 확인)
    for (let i = 0; i < rb.shots.length; i++) {
        for (let j = i + 1; j < rb.shots.length; j++) {
            if (rb.shots[i].data === rb.shots[j].data) { alert((i + 1) + '번째와 ' + (j + 1) + '번째 사진이 같은 사진입니다. 하나를 지워주세요.'); return; }
        }
    }
    const sameCnt = [];
    for (let i = 0; i < rb.shots.length; i++) {
        for (let j = i + 1; j < rb.shots.length; j++) {
            const p = rb.shots[i], q = rb.shots[j];
            if (p.kind !== q.kind) continue;
            const eq = p.kind === 'inquiry' ? (Number(p.cnt) || 0) === (Number(q.cnt) || 0) && (Number(p.cnt2) || 0) === (Number(q.cnt2) || 0) : Number(p.cnt) === Number(q.cnt);
            if (eq) sameCnt.push((i + 1) + '번·' + (j + 1) + '번 (' + RB_KIND[p.kind] + ' ' + (Number(p.cnt) || 0) + (p.kind === 'inquiry' ? '/' + (Number(p.cnt2) || 0) : '') + '회)');
        }
    }
    if (sameCnt.length && !confirm('횟수가 똑같은 사진이 있습니다: ' + sameCnt.join(', ') + '\n서로 다른 캐릭터 사진이 맞나요? 모두 합산해서 신청합니다.')) return;
    // 점수는 한 주 누적값이라 한 사람당 한 건만 유지: 확정 전 신청은 새 내용으로 교체(재신청), 확정되면 불가 — 서버 값으로 확인
    let existing = localMine;
    try { existing = Object.values((await db.ref('boss_reimburse/' + week).once('value')).val() || {}).filter(r => r && Number(r.userId) === Number(user.id)); } catch (e) { /* 화면에 있는 값으로 확인 */ }
    if (existing.some(r => r.status === 'approved')) { alert(rbLockMsg(user.name)); return; }
    const old = existing;
    if (old.length && !confirm(`${user.name}님의 이 주차 신청이 이미 있습니다.\n(${old[0].status === 'rejected' ? '반려' : '확인 대기'}: ${rbCntText(old[0])})\n\n새 내용으로 재신청하면 기존 신청과 증빙 사진은 삭제됩니다. 계속할까요?`)) return;
    try {
        for (const o of old) {                                                    // 교체 직전, 그 사이 운영진이 확정하지 않았는지 한 번 더 확인
            const res = await db.ref('boss_reimburse/' + week + '/' + o.id).transaction(cur => (cur && cur.status === 'approved') ? undefined : cur);
            if (res && res.committed === false) { alert('방금 운영진이 확정했습니다. ' + rbLockMsg(user.name)); return; }
        }
    } catch (e) { alert('❌ 확인 실패: ' + e.message); return; }

    const btn = $('rb-submit-btn');
    btn.disabled = true; btn.textContent = '제출 중...';
    const id = Date.now() + '_' + Number(user.id);
    const req = {
        id: id, userId: Number(user.id), name: user.name,
        recoveryCnt: t.recovery, blessingCnt: t.blessing, transferCnt: transfer,
        shots: rb.shots.map(x => x.kind === 'inquiry'
            ? { kind: 'inquiry', cnt: Number(x.cnt) || 0, cnt2: Number(x.cnt2) || 0, auto: x.auto === null ? null : x.auto, auto2: x.auto2 === null || x.auto2 === undefined ? null : x.auto2 }
            : { kind: x.kind, cnt: Number(x.cnt) || 0, auto: x.auto === null ? null : x.auto }),   // 사진별 횟수 + 자동 인식값(수정 여부 확인용)
        memo: memo, imgCount: rb.shots.length, status: 'pending', paid: false, by: deviceId(), createdAt: nowIso()
    };
    const keep = old.find(o => Number(o.extraAmount) > 0);                  // 운영진이 넣어 둔 추가비용은 재신청해도 유지
    if (keep) { req.extraAmount = Number(keep.extraAmount); if (keep.extraNote) req.extraNote = keep.extraNote; }
    const updates = {};
    old.forEach(o => { updates['boss_reimburse/' + week + '/' + o.id] = null; updates['boss_reimburse_img/' + o.id] = null; });
    updates['boss_reimburse/' + week + '/' + id] = req;
    if (rb.shots.length) updates['boss_reimburse_img/' + id] = rb.shots.map(x => x.data);          // 사진이 없는 신청(이전만)은 사진 경로를 만들지 않음
    try {
        await db.ref().update(updates);
        old.forEach(o => { delete rb.imgCache[o.id]; rb.open.delete(sid(o.id)); });
        rb.shots = [];
        rbRenderShots();
        $('rb-memo').value = '';
        if ($('rb-transfer')) { $('rb-transfer').value = ''; rbRenderTransferPreview(); }
        alert(old.length ? '✅ 재신청이 완료되었습니다. 기존 신청이 새 내용으로 바뀌었습니다.' : '✅ 제출되었습니다. 운영진 확인 후 확정되면 지급됩니다.');
    } catch (e) {
        alert('❌ 제출 실패: ' + e.message);
    } finally {
        btn.disabled = false;
        rbRenderSubmitState();
    }
}

// ── 목록 ──
function rbStatusBadge(r) {
    if (r.status === 'approved') return r.paid ? badge('💵 지급완료', '#27ae60') : badge('✅ 확정', '#2980b9');
    if (r.status === 'rejected') return badge('❌ 반려', '#c0392b');
    return badge('⏳ 확인 대기', '#e67e22');
}

function rbCardHtml(r, mode, bare) {                       // bare: 접이식 줄 안에 넣을 때 (이름·상태는 줄에 이미 있으므로 생략)
    const adminView = mode === 'admin';
    const k = sid(r.id);
    const amount = rbAmount(r);
    const pr = r.priceSnap || rb.prices;
    const isMine = rbIsMine(r);
    const locked = r.status === 'approved';                          // 확정되면 수정 불가
    const canEdit = !locked && ((adminView && isAdmin) || isMine);
    const canDelete = (adminView && isAdmin) || (isMine && (r.status === 'pending' || r.status === 'rejected'));
    const border = r.status === 'approved' ? (r.paid ? '#a9dfbf' : '#aed6f1') : (r.status === 'rejected' ? '#f5b7b1' : '#f0e6cc');
    const btns = [];
    if (r.imgCount > 0) btns.push(actBtn('🖼️ 증빙 ' + r.imgCount + '장', `Settle.rbShowImages('${k}')`, '#5D6D7E'));
    if (canEdit) btns.push(actBtn('✏️ 횟수 수정', `Settle.rbEdit('${k}')`, '#8e44ad'));
    if (adminView && isAdmin) {
        if (!locked) btns.push(actBtn('✅ 확정', `Settle.rbApprove('${k}')`, '#2980b9'));
        if (r.status === 'pending') btns.push(actBtn('❌ 반려', `Settle.rbReject('${k}')`, '#c0392b'));
        if (!r.paid && (r.status === 'pending' || locked)) btns.push(actBtn(Number(r.extraAmount) > 0 ? '➕ 추가비용 수정' : '➕ 추가비용', `Settle.rbExtra('${k}')`, '#d35400'));
        if (locked) btns.push(actBtn(r.paid ? '↩️ 지급 취소' : '💵 지급완료', `Settle.rbTogglePaid('${k}')`, '#27ae60'));
        if (locked && !r.paid) btns.push(actBtn('↩️ 확정 취소', `Settle.rbUnconfirm('${k}')`, '#7f8c8d'));
        if (r.paid && r.imgCount > 0) btns.push(actBtn('🧹 증빙 삭제', `Settle.rbDeleteImages('${k}')`, '#95a5a6'));
    }
    if (canDelete) btns.push(actBtn('🗑️', `Settle.rbDelete('${k}')`, '#e74c3c'));
    const shotsLine = adminView ? rbShotsLine(r) : '';
    const weekTag = adminView ? '' : `<div style="font-size:0.74rem; color:#7f8c8d; margin-bottom:4px;">📅 ${esc(rbWeekName(r._week || ''))}</div>`;
    return `
    <div style="${bare ? 'padding:0 12px 12px;' : `background:white; border:2px solid ${border}; border-radius:10px; padding:12px; margin-bottom:10px;`}">
        ${weekTag}
        <div style="display:${bare ? 'none' : 'flex'}; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <div style="font-weight:bold; color:#2c3e50;">${esc(r.name)}${isMine && adminView ? ' <span style="padding:1px 6px; background:#ffc107; color:#333; border-radius:4px; font-size:0.72rem;">⭐ 나</span>' : ''}</div>
            ${rbStatusBadge(r)}
        </div>
        <div style="margin-top:6px; font-size:0.92rem; color:#555;">
            복구 <b>${fmt(r.recoveryCnt)}</b>회 · 축복 <b>${fmt(r.blessingCnt)}</b>회${Number(r.transferCnt) > 0 ? ` · 이전 <b>${fmt(r.transferCnt)}</b>회` : ''}
            <span style="color:#2980b9; font-weight:bold;"> = ${fmt(amount)} ${UNIT}</span>${r.edited ? ' <span style="color:#8e44ad; font-size:0.76rem;">✏️수정됨</span>' : ''}
        </div>
        <div style="margin-top:2px; font-size:0.76rem; color:#95a5a6;">복구 ${fmt(r.recoveryCnt)}×${fmt(pr.recovery)} + 축복 ${fmt(r.blessingCnt)}×${fmt(pr.blessing)}${Number(r.transferCnt) > 0 ? ` + 이전 ${fmt(r.transferCnt)}×${fmt(pr.transfer)}` : ''}${Number(r.extraAmount) > 0 ? ` + 추가 ${fmt(r.extraAmount)}` : ''}${r.status === 'pending' && (pr.recovery || pr.blessing) ? ' (예상 · 확정 때 단가로 정해짐)' : ''}</div>
        ${Number(r.extraAmount) > 0 ? `<div style="margin-top:4px; font-size:0.85rem; color:#d35400; font-weight:bold;">➕ 추가비용 +${fmt(r.extraAmount)} ${UNIT}${r.extraNote ? ' <span style="font-weight:normal;">(' + esc(r.extraNote) + ')</span>' : ''}</div>` : ''}
        ${shotsLine ? `<div style="margin-top:2px; font-size:0.76rem; color:#7f8c8d;">${esc(shotsLine)}</div>` : ''}
        ${r.memo ? `<div style="margin-top:4px; font-size:0.85rem; color:#7f8c8d;">📝 ${esc(r.memo)}</div>` : ''}
        ${r.status === 'rejected' && r.rejectReason ? `<div style="margin-top:4px; font-size:0.85rem; color:#c0392b;">반려 사유: ${esc(r.rejectReason)}</div>` : ''}
        ${locked ? '<div style="margin-top:4px; font-size:0.76rem; color:#2980b9;">🔒 확정됨 — 횟수 수정 불가 · 증빙 사진 삭제됨</div>' : ''}
        <div style="margin-top:3px; font-size:0.76rem; color:#aaa;">${esc(new Date(r.createdAt).toLocaleString('ko-KR'))}</div>
        <div class="rb-imgs" data-k="${k}" style="display:flex; gap:6px; flex-wrap:wrap; margin-top:8px;"></div>
        ${btns.length ? `<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:10px;">${btns.join('')}</div>` : ''}
    </div>`;
}

// 관리자: 이 주차 신청을 "할 일" 순서로 묶어 보여줌 — 확인 안 한 신청 → 확정했지만 지급 전 → 지급 완료 → 반려 → 아직 신청 안 한 사람
const rbGrpOpen = { pending: true, unpaid: true, paid: false, rejected: false, none: false };      // 묶음을 펼친 상태 (다시 그려도 유지)
const rbRowOpen = new Set();                                                                       // 펼친 신청 줄
function rbGrpToggle(g, on) { rbGrpOpen[g] = !!on; }
function rbRowToggle(k, on) {
    if (!on) { rbRowOpen.delete(k); return; }
    if (rbRowOpen.has(k)) return;                          // 다시 그리면서 생긴 이벤트는 무시
    rbRowOpen.add(k);
    const r = rbFind(k);
    if (r && r.status === 'pending' && r.imgCount > 0 && !rb.open.has(k)) rbShowImages(k);      // 확인할 신청은 펼치자마자 증빙 사진까지
}
function rbRowHtml(r) {
    const k = sid(r.id), at = new Date(r.createdAt);
    const when = isNaN(at) ? '' : md(at) + ' ' + String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0');
    return `<details class="rb-row"${rbRowOpen.has(k) ? ' open' : ''} ontoggle="Settle.rbRowToggle('${k}', this.open)">
        <summary><span class="rb-row-main"><b>${esc(r.name)}</b><span class="rb-row-cnt">복구 ${fmt(r.recoveryCnt)} · 축복 ${fmt(r.blessingCnt)}${Number(r.transferCnt) > 0 ? ' · 이전 ' + fmt(r.transferCnt) : ''}${r.imgCount > 0 && r.status === 'pending' ? ' · 🖼️' + Number(r.imgCount) : ''}${r.memo ? ' · 📝' : ''}</span></span>
        <span class="rb-row-side"><b>${fmt(rbAmount(r))}</b><span class="rb-row-when">${esc(when)}</span></span></summary>
        ${rbCardHtml(r, 'admin', true)}</details>`;
}
function rbRender() {
    const box = $('rb-list');
    if (!box) return;
    const byTime = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''));      // 먼저 신청한 사람부터
    const g = { pending: [], unpaid: [], paid: [], rejected: [] };
    rb.requests.forEach(r => { (r.status === 'pending' ? g.pending : r.status === 'rejected' ? g.rejected : r.paid ? g.paid : g.unpaid).push(r); });
    Object.keys(g).forEach(k => g[k].sort(byTime));
    const did = new Set(rb.requests.map(r => Number(r.userId)));
    const none = getUsers().filter(u => !did.has(Number(u.id))).map(u => u.name).sort(koCmp);
    const sum = (l) => fmt(l.reduce((t, r) => t + rbAmount(r), 0)) + ' ' + UNIT;
    const grp = (key, title, color, list, body) => `<details class="rb-grp" style="--c:${color};"${rbGrpOpen[key] ? ' open' : ''} ontoggle="Settle.rbGrpToggle('${key}', this.open)"><summary><span>${title} <b>${list.length}명</b></span>${body ? '' : `<span class="rb-grp-sum">${sum(list)}</span>`}</summary><div>${body || list.map(rbRowHtml).join('')}</div></details>`;
    const names = (l) => l.length ? l.map(r => esc(r.name)).join(' · ') : '';
    const head = rb.requests.length === 0
        ? '<p style="color:#95a5a6; text-align:center; padding:16px; margin:0;">이 주차에 접수된 신청이 없습니다.</p>'
        : `<div class="rb-now ${g.pending.length ? 'todo' : 'done'}"><div><b>${g.pending.length ? '🔴 확인 안 한 신청 ' + g.pending.length + '명' : '✅ 확인 안 한 신청이 없습니다'}</b><span>이 주 신청 ${rb.requests.length}명 / 전체 ${getUsers().length}명</span></div>${g.pending.length ? '<div class="rb-now-names">' + names(g.pending) + '</div>' : ''}</div>`;
    box.innerHTML = head
        + (g.pending.length ? grp('pending', '⏳ 확인 안 함', '#e67e22', g.pending) : '')
        + (g.unpaid.length ? grp('unpaid', '💙 확정 · 지급 전', '#2980b9', g.unpaid) : '')
        + (g.paid.length ? grp('paid', '💵 지급 완료', '#27ae60', g.paid) : '')
        + (g.rejected.length ? grp('rejected', '❌ 반려', '#c0392b', g.rejected) : '')
        + (none.length ? grp('none', '⚪ 신청 안 한 사람', '#95a5a6', none, `<div style="padding:10px 12px; font-size:0.84rem; color:#7f8c8d; line-height:1.8;">${none.map(esc).join(' · ')}</div>`) : '');
    const ws = $('rb-week-state');
    if (ws) { const on = rbOpenWeek() === rb.week; ws.textContent = on ? '🟢 지금 신청받는 주 (금요일까지)' : '⚫ 신청 마감된 주'; ws.style.color = on ? '#1e8449' : '#95a5a6'; }
    rb.open.forEach(k => rbPaintImages(k));
    rbRenderSummary();
    rbRenderOpenAll();                                 // 열어 둔 주의 변경(확정·지급 등)을 모든 주 요약에도 바로 반영
    rbRankSoon();
}
// 지금 보고 있지 않은 주에 확인 안 한 신청이 있으면 맨 위에서 알려 줌 (화요일에 막 들어온 이번 주 신청 포함) + 전환 버튼에 전체 개수
function rbRenderPendingAlert(weeks) {
    const wk = Object.keys(weeks).sort().reverse().map(k => ({ k: k, l: (weeks[k] || []).filter(r => r && r.status === 'pending') })).filter(x => x.l.length);
    const total = wk.reduce((t, x) => t + x.l.length, 0), btn = $('reimb-seg-admin');
    if (btn) btn.innerHTML = '🧾 복구비 관리' + (total ? ` <span style="display:inline-block; min-width:20px; padding:1px 6px; border-radius:10px; background:#e74c3c; color:white; font-size:0.76rem;">${total}</span>` : '');
    const box = $('rb-other-pending');
    if (!box) return;
    const other = wk.filter(x => x.k !== rb.week);
    const wasOpen = !!box.querySelector('details[open]'), cnt = other.reduce((t, x) => t + x.l.length, 0);
    box.innerHTML = !other.length ? '' : `<details class="rb-grp" style="--c:#d35400; margin:8px 0 0;"${wasOpen ? ' open' : ''}><summary style="background:#fff4e5;"><span>⚠️ 다른 주에도 확인 안 한 신청 <b>${cnt}명</b></span></summary><div>${other.map(x => `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:9px 12px; border-top:1px solid #f0f0f0;">
        <span style="font-size:0.84rem; color:#2c3e50; min-width:0;"><b>${esc(rbWeekName(x.k))}</b> · ${x.l.length}명<br><span style="color:#7f8c8d;">${x.l.map(r => esc(r.name)).join(' · ')}</span></span><span style="flex:none;">${actBtn('📂 열기', `Settle.rbOpenWeekFor('${x.k}')`, '#d35400')}</span></div>`).join('')}</div></details>`;
}

// ── 사용자 화면: 내가 받을 돈 / 내 신청 내역 ──
function rbRenderUser() {
    rbRenderWindow();
    rbRenderPriceLine();
    rbRenderMoney();
    rbRenderMine();
    rbRenderSubmitState();
}
// 신청자·주차에 따라 제출 버튼 상태: 신청 없음 → [제출] / 확정 전 신청 있음 → [재신청] / 확정됨 → 제출 불가
const rbLockMsg = (name) => name + '님의 이 주차 신청은 이미 확정되어 이번 주는 더 이상 제출할 수 없습니다.';
function rbRenderSubmitState() {
    const btn = $('rb-submit-btn'), note = $('rbu-state');
    if (!btn || !note) return;
    const lock = (on) => {
        btn.disabled = on; btn.style.opacity = on ? '0.5' : '';
        const f = $('rb-files'); if (f) f.disabled = on;
        const lbl = document.querySelector('label[for="rb-files"]');
        if (lbl) { lbl.style.opacity = on ? '0.4' : ''; lbl.style.pointerEvents = on ? 'none' : ''; }
    };
    if (!rbOpenWeek()) {                                                          // 신청 기간이 아니면 제출 불가 (진행 중인 신청 확인·수정은 아래 [내 신청 내역]에서)
        note.style.display = 'none'; note.innerHTML = '';                              // 위쪽 기간 안내(#rbu-window)가 이미 알려 줌
        btn.textContent = '⛔ 신청 기간이 아니에요'; lock(true);
        return;
    }
    const user = userById(parseInt($('rb-user').value));
    const week = $('rbu-week') ? $('rbu-week').value : '';
    const mine = (user && week) ? (rb.userData[week] || []).filter(r => Number(r.userId) === Number(user.id)) : [];
    const done = mine.find(r => r.status === 'approved');
    if (done) {
        note.style.cssText = 'display:block; margin:-4px 0 12px; padding:9px 12px; border-radius:8px; font-size:0.84rem; line-height:1.5; background:#eaf2f8; color:#1f618d; border:1px solid #aed6f1;';
        note.innerHTML = '🔒 ' + esc(rbLockMsg(user.name)) + '<br><span style="font-size:0.78rem;">확정 내용: ' + rbCntText(done) + '</span>';
        btn.textContent = '🔒 확정됨 — 제출 불가'; lock(true);
    } else if (mine.length) {
        const o = mine[0];
        note.style.cssText = 'display:block; margin:-4px 0 12px; padding:9px 12px; border-radius:8px; font-size:0.84rem; line-height:1.5; background:#fef5e7; color:#a04000; border:1px solid #f5cba7;';
        note.innerHTML = '🔄 이 주차에 이미 신청이 있습니다 (' + (o.status === 'rejected' ? '반려' : '확인 대기') + ': ' + rbCntText(o) + ').<br><span style="font-size:0.78rem;">다시 제출하면 기존 신청이 새 내용으로 바뀝니다. 확정되기 전까지 몇 번이든 재신청할 수 있습니다.</span>';
        btn.textContent = '🔄 재신청'; lock(false);
    } else {
        note.style.display = 'none'; note.innerHTML = '';
        btn.textContent = '📤 제출'; lock(false);
    }
}

function rbRenderMoney() {
    const el = $('rbu-money');
    if (!el) return;
    const has = myNameList().length > 0, card = el.closest('.card');
    if (card) card.style.display = has ? '' : 'none';                  // 내 이름을 등록하지 않았으면 아무것도 보여주지 않음
    if (!has) { el.innerHTML = ''; return; }
    const mine = rbMine();
    const sum = (f) => mine.filter(f).reduce((t, r) => t + rbAmount(r), 0);
    const waiting = sum(r => r.status === 'approved' && !r.paid);
    const paid = sum(r => r.status === 'approved' && r.paid);
    const est = sum(r => r.status === 'pending');
    const oldWait = sum(r => r.status === 'approved' && !r.paid && rbIsOldWeek(r._week)), oldEst = sum(r => r.status === 'pending' && rbIsOldWeek(r._week));
    const wp = mine.filter(r => r.status === 'approved' && !r.paid).reduce((a, r) => { const q = rbParts(r); a.base += q.base; a.tr += q.transfer; a.ex += q.extra; return a; }, { base: 0, tr: 0, ex: 0 });
    const detail = (wp.tr || wp.ex) ? `<div style="font-size:0.78rem; color:#555; margin-top:4px;">복구·축복 ${fmt(wp.base)} + 이전 ${fmt(wp.tr)}${wp.ex ? ' + 추가비용 ' + fmt(wp.ex) : ''}</div>` : '';
    const tile = (label, val, bg, color) => `<div style="flex:1; background:${bg}; border-radius:8px; padding:8px; text-align:center;"><div style="font-size:0.72rem; color:#7f8c8d;">${label}</div><div style="font-size:0.98rem; font-weight:bold; color:${color};">${fmt(val)} ${UNIT}</div></div>`;
    el.innerHTML = `
        <div style="text-align:center; padding:4px 0 10px;">
            <div style="font-size:0.8rem; color:#7f8c8d;">지급 대기 (확정됨)</div>
            <div style="font-size:1.8rem; font-weight:bold; color:#2980b9;">${fmt(waiting)} <span style="font-size:1rem;">${UNIT}</span></div>
            ${detail}
            ${oldWait ? `<div style="font-size:0.78rem; color:#d35400; font-weight:bold; margin-top:3px;">🕒 3주 넘은 미지급 ${fmt(oldWait)} ${UNIT} 포함</div>` : ''}
            <div style="font-size:0.76rem; color:#7f8c8d;">${waiting ? '운영진이 확정한 금액입니다. 곧 지급됩니다.' : (est ? '운영진이 확정하면 이곳에 표시됩니다.' : '확정된 금액이 없습니다.')}</div>
        </div>
        <div style="display:flex; gap:8px;">${tile('확인 대기 (예상)' + (oldEst ? ' · 3주 넘은 건 포함' : ''), est, '#fef9e7', '#d35400')}${tile('지급 완료', paid, '#d5f4e6', '#27ae60')}</div>
        <div style="font-size:0.74rem; color:#95a5a6; margin-top:8px; line-height:1.5;">지급 대기·확인 대기는 오래된 신청도 지급되기 전까지 모두 합산합니다. 지급 완료는 최근 3주만 보여요.</div>`;
}
function rbRenderMine() {
    const box = $('rbu-list');
    if (!box) return;
    const has = myNameList().length > 0, card = box.closest('.card');
    if (card) card.style.display = has ? '' : 'none';                  // 내 이름을 등록하지 않았으면 아무것도 보여주지 않음
    if (!has) { box.innerHTML = ''; return; }
    const mine = rbMine();
    if (!mine.length) { box.innerHTML = '<p style="color:#95a5a6; text-align:center; padding:16px; margin:0; font-size:0.9rem;">최근 3주 동안 신청한 내역이 없고, 지급을 기다리는 오래된 신청도 없습니다.</p>'; return; }
    box.innerHTML = mine.map(r => rbCardHtml(r, 'user')).join('');
    rb.open.forEach(k => rbPaintImages(k));
}

function rbShotsLine(r) {
    if (!Array.isArray(r.shots) || !r.shots.length) return '';
    const parts = r.shots.map(x => {
        if (x.kind === 'inquiry') return '문의 답변 복구 ' + fmt(x.cnt) + '회 · 축복 ' + fmt(x.cnt2) + '회' + ((x.auto === null || x.auto === undefined) && (x.auto2 === null || x.auto2 === undefined) ? ' (직접 입력)' : '');
        const k = RB_KIND[x.kind] || '?';
        const auto = (x.auto === undefined || x.auto === null) ? ' (직접 입력)' : (Number(x.auto) !== Number(x.cnt) ? ' ✏️수정(자동 인식 ' + x.auto + ')' : '');
        return k + ' ' + fmt(x.cnt) + '회' + auto;
    });
    return '사진 ' + r.shots.length + '장: ' + parts.join(' · ');
}
// ── 증빙 이미지 보기 ──
const rbImgBoxes = (k) => Array.from(document.querySelectorAll('.rb-imgs[data-k="' + k + '"]'));
function rbShowImages(k) {
    if (rb.open.has(k)) {
        rb.open.delete(k);
        rbImgBoxes(k).forEach(b => { b.innerHTML = ''; });
        return;
    }
    rb.open.add(k);
    rbPaintImages(k);
}

async function rbPaintImages(k) {
    const r = rbFind(k);
    if (!r || !rbImgBoxes(k).length) return;
    try {
        if (!rb.imgCache[r.id]) {
            rbImgBoxes(k).forEach(b => { b.innerHTML = '<span style="color:#aaa; font-size:0.85rem;">불러오는 중...</span>'; });
            const snap = await db.ref('boss_reimburse_img/' + r.id).once('value');
            rb.imgCache[r.id] = Object.values(snap.val() || {});
        }
        const imgs = rb.imgCache[r.id];
        if (!rb.open.has(k)) return;
        const html = imgs.length
            ? imgs.map((d, i) => `<img src="${rbSafeSrc(d)}" onclick="Settle.rbOpenImage('${k}', ${i})" style="width:96px; height:96px; object-fit:cover; border-radius:8px; border:1px solid #ddd; cursor:pointer;">`).join('')
            : '<span style="color:#aaa; font-size:0.85rem;">증빙 이미지가 없습니다 (삭제됨)</span>';
        rbImgBoxes(k).forEach(b => { b.innerHTML = html; });
    } catch (e) {
        rbImgBoxes(k).forEach(b => { b.innerHTML = '<span style="color:#c0392b; font-size:0.85rem;">이미지를 불러오지 못했습니다.</span>'; });
    }
}

function rbOpenImage(k, idx) {
    const r = rbFind(k);
    const imgs = r ? rb.imgCache[r.id] : null;
    if (!imgs || !imgs[idx]) return;
    let ov = $('rb-overlay');
    if (!ov) {
        ov = document.createElement('div');
        ov.id = 'rb-overlay';
        ov.style.cssText = 'position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(0,0,0,0.85); z-index:6000; display:none; justify-content:center; align-items:center; cursor:pointer;';
        ov.onclick = () => { ov.style.display = 'none'; ov.innerHTML = ''; };
        document.body.appendChild(ov);
    }
    ov.innerHTML = `<img src="${rbSafeSrc(imgs[idx])}" style="max-width:96vw; max-height:92vh; border-radius:8px;">`;
    ov.style.display = 'flex';
}

// ── 운영진 처리 ──
function rbUpdate(r, patch) {
    const updates = {};
    Object.keys(patch).forEach(key => { updates['boss_reimburse/' + rbWeekOf(r) + '/' + r.id + '/' + key] = patch[key]; });
    return db.ref().update(updates).then(() => true, e => { alert('❌ 저장 실패: ' + e.message); return false; });      // 저장됐는지 알려 줌
}

// 확정: 횟수를 더 이상 수정할 수 없게 잠그고, 증빙 사진은 삭제 (횟수와 단가 기록만 남김)
async function rbApprove(k) {
    const r = rbFind(k);
    if (!r || !(await requireAdmin())) return;
    const missing = [];
    if ((Number(r.recoveryCnt) || 0) > 0 && !rb.prices.recovery) missing.push('복구');
    if ((Number(r.blessingCnt) || 0) > 0 && !rb.prices.blessing) missing.push('축복');
    if ((Number(r.transferCnt) || 0) > 0 && !rb.prices.transfer) missing.push('이전');
    if (missing.length && !confirm(missing.join('·') + ' 단가가 설정되지 않아 해당 금액이 0으로 계산됩니다. 계속 확정할까요?')) return;
    const imgN = Number(r.imgCount) || 0;
    if (!confirm(`${r.name}님 신청을 확정할까요?\n${rbCntText(r)}${Number(r.extraAmount) > 0 ? ' · 추가비용 ' + fmt(r.extraAmount) : ''}\n\n확정하면 횟수를 수정할 수 없고${imgN ? ', 증빙 사진 ' + imgN + '장은 삭제됩니다.' : '.'}`)) return;
    const base = 'boss_reimburse/' + rbWeekOf(r) + '/' + r.id;
    const updates = {};
    updates[base + '/status'] = 'approved';
    updates[base + '/priceSnap'] = { recovery: rb.prices.recovery, blessing: rb.prices.blessing, transfer: rb.prices.transfer };
    updates[base + '/reviewedAt'] = nowIso();
    updates[base + '/rejectReason'] = null;
    updates[base + '/imgCount'] = 0;
    updates['boss_reimburse_img/' + r.id] = null;
    try {
        await db.ref().update(updates);
        logAct('rb', '확정: ' + r.name + ' ' + rbCntText(r));
        delete rb.imgCache[r.id];
        rb.open.delete(k);
    } catch (e) { alert('❌ 확정 실패: ' + e.message); }
}

async function rbUnconfirm(k) {
    const r = rbFind(k);
    if (!r || r.status !== 'approved' || r.paid || !(await requireAdmin())) return;
    if (!confirm('확정을 취소할까요?\n다시 횟수를 수정할 수 있게 되지만, 이미 삭제된 증빙 사진은 되돌릴 수 없습니다.')) return;
    if (await rbUpdate(r, { status: 'pending', priceSnap: null, reviewedAt: null })) logAct('undo', '복구비 확정 취소: ' + r.name);
}

// 횟수 수정: 확정 전에는 본인(또는 운영진)이 수정 가능, 확정되면 불가
async function rbEdit(k) {
    const r = rbFind(k);
    if (!r) return;
    const mine = rbIsMine(r);
    if (r.status === 'approved') { alert('확정된 신청은 수정할 수 없습니다.'); return; }
    if (!isAdmin && !mine) { if (!(await requireAdmin())) return; }
    const lab = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:12px 0 4px;';
    showModal(`
        <h3 style="margin:0 0 4px; color:#2c3e50;">✏️ 횟수 수정</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0;"><b>${esc(r.name)}</b>님의 이번 주 사용 횟수</p>
        <label style="${lab}">복구 횟수</label>
        <input type="number" id="rb-edit-rec" min="0" step="1" value="${Number(r.recoveryCnt) || 0}" style="${inputStyle}">
        <label style="${lab}">축복 횟수</label>
        <input type="number" id="rb-edit-bls" min="0" step="1" value="${Number(r.blessingCnt) || 0}" style="${inputStyle}">
        <label style="${lab}">이전 횟수</label>
        <input type="number" id="rb-edit-trf" min="0" step="1" value="${Number(r.transferCnt) || 0}" style="${inputStyle}">
        <p style="font-size:0.76rem; color:#95a5a6; margin:10px 0 0;">운영진이 확정하면 더 이상 수정할 수 없습니다.${r.status === 'rejected' ? ' 수정하면 다시 "확인 대기"로 돌아갑니다.' : ''}</p>
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('저장', `Settle.rbSaveEdit('${sid(r.id)}')`, '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'flex:1; padding:11px')}
        </div>`);
}
async function rbSaveEdit(k) {
    const r = rbFind(k);
    if (!r) return;
    const rn = parseInt($('rb-edit-rec').value), bn = parseInt($('rb-edit-bls').value), tn = $('rb-edit-trf').value === '' ? 0 : parseInt($('rb-edit-trf').value);
    if (isNaN(rn) || isNaN(bn) || isNaN(tn) || rn < 0 || bn < 0 || tn < 0) { alert('횟수는 0 이상의 숫자여야 합니다. (복구/축복/이전)'); return; }
    if (!isAdmin && !rbIsMine(r)) { if (!(await requireAdmin())) return; }
    try {
        // 그 사이 운영진이 확정했다면 저장하지 않도록 서버 값으로 한 번 더 확인
        const res = await db.ref('boss_reimburse/' + rbWeekOf(r) + '/' + r.id).transaction(cur => {
            if (cur === null) return cur;
            if (cur.status === 'approved') return;                         // 중단
            cur.recoveryCnt = rn; cur.blessingCnt = bn; cur.transferCnt = tn;
            cur.status = 'pending'; delete cur.rejectReason;
            cur.edited = true; cur.editedAt = nowIso();
            return cur;
        });
        closeModal();
        if (res && res.committed === false) alert('이미 확정되어 수정할 수 없습니다.');
        if (rbIsOldWeek(rbWeekOf(r))) rbLoadOld(true);
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

// 운영진이 직접 기입하는 추가비용 (지급 전까지 수정 가능, 0으로 두면 삭제). 단가와 무관한 금액이라 확정 후에도 지급 전에는 바꿀 수 있음
async function rbExtra(k) {
    const r = rbFind(k);
    if (!r) return;
    if (!(await requireAdmin())) return;
    if (r.paid) { alert('이미 지급 완료된 신청은 추가비용을 바꿀 수 없습니다. (지급 취소 후 수정하세요)'); return; }
    const lab = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:12px 0 4px;';
    showModal(`
        <h3 style="margin:0 0 4px; color:#2c3e50;">➕ 추가비용</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0;"><b>${esc(r.name)}</b>님의 이번 신청에 더해 줄 금액을 직접 기입합니다.</p>
        <label style="${lab}">추가비용 (${UNIT})</label>
        <input type="number" id="rb-extra-amt" min="0" step="1" value="${Number(r.extraAmount) || ''}" placeholder="0" style="${inputStyle}">
        <label style="${lab}">사유 (선택)</label>
        <input type="text" id="rb-extra-note" maxlength="40" value="${esc(r.extraNote || '')}" placeholder="예: 이벤트 보상" style="${inputStyle}">
        <p style="font-size:0.76rem; color:#95a5a6; margin:10px 0 0;">내 신청 금액과 [내가 받을 돈]에 그대로 더해집니다. 0으로 저장하면 삭제됩니다.</p>
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('저장', `Settle.rbSaveExtra('${sid(r.id)}')`, '#d35400').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'flex:1; padding:11px')}
        </div>`);
}
async function rbSaveExtra(k) {
    const r = rbFind(k);
    if (!r) return;
    if (!(await requireAdmin())) return;                       // 저장 시점에도 관리자 확인
    const raw = $('rb-extra-amt').value.trim();
    const amt = raw === '' ? 0 : Number(raw);
    if (!Number.isInteger(amt) || amt < 0) { alert('추가비용은 0 이상의 정수로 입력하세요.'); return; }
    try {
        const res = await db.ref('boss_reimburse/' + rbWeekOf(r) + '/' + r.id).transaction(cur => {
            if (cur === null) return cur;
            if (cur.paid) return;                              // 그 사이 지급 완료되었다면 중단
            if (amt > 0) { cur.extraAmount = amt; const nt = $('rb-extra-note').value.trim(); if (nt) cur.extraNote = nt; else delete cur.extraNote; }
            else { delete cur.extraAmount; delete cur.extraNote; }
            return cur;
        });
        closeModal();
        if (res && res.committed === false) alert('이미 지급 완료되어 추가비용을 바꿀 수 없습니다.');
        else logAct('rb', '추가비용: ' + r.name + ' ' + fmt(amt) + ' ' + UNIT);
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

async function rbReject(k) {
    const r = rbFind(k);
    if (!r || !(await requireAdmin())) return;
    const reason = prompt('반려 사유 (선택)', '');
    if (reason === null) return;
    if (await rbUpdate(r, { status: 'rejected', rejectReason: reason.trim() || null, paid: false, paidAt: null, priceSnap: null, reviewedAt: nowIso() })) logAct('rb', '반려: ' + r.name + (reason.trim() ? ' (' + reason.trim() + ')' : ''));
}
async function rbTogglePaid(k) {
    const r = rbFind(k);
    if (!r || r.status !== 'approved' || !(await requireAdmin())) return;
    const next = !r.paid;
    const amt = rbAmount(r);
    if (await rbUpdate(r, { paid: next, paidAt: next ? nowIso() : null })) logAct(next ? 'rb' : 'undo', (next ? '지급: ' : '복구비 지급 취소: ') + r.name + ' ' + fmt(amt) + ' ' + UNIT);
}
async function rbPayUser(userId) {
    if (!(await requireAdmin())) return;
    const targets = rb.requests.filter(r => Number(r.userId) === Number(userId) && r.status === 'approved' && !r.paid);
    if (targets.length === 0) return;
    const total = targets.reduce((s, r) => s + rbAmount(r), 0);
    if (!confirm(`${targets[0].name}님에게 ${fmt(total)} ${UNIT} 지급 완료 처리할까요?`)) return;
    const now = nowIso();
    const updates = {};
    targets.forEach(r => {
        updates['boss_reimburse/' + rbWeekOf(r) + '/' + r.id + '/paid'] = true;
        updates['boss_reimburse/' + rbWeekOf(r) + '/' + r.id + '/paidAt'] = now;
    });
    try { await db.ref().update(updates); logAct('rb', '지급: ' + targets[0].name + ' ' + fmt(total) + ' ' + UNIT); } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}
async function rbDelete(k) {
    const r = rbFind(k);
    if (!r) return;
    const mine = rbIsMine(r) && (r.status === 'pending' || r.status === 'rejected');
    if (!(isAdmin || mine)) { alert('삭제 권한이 없습니다.'); return; }
    if (!confirm('이 신청을 삭제할까요? (증빙 이미지도 함께 삭제됩니다)')) return;
    const updates = {};
    updates['boss_reimburse/' + rbWeekOf(r) + '/' + r.id] = null;
    updates['boss_reimburse_img/' + r.id] = null;
    try { await db.ref().update(updates); logAct('del', '복구비 신청 삭제: ' + r.name + ' ' + rbCntText(r)); } catch (e) { alert('❌ 삭제 실패: ' + e.message); }
    delete rb.imgCache[r.id];
    rb.open.delete(k);
    if (rbIsOldWeek(rbWeekOf(r))) rbLoadOld(true);                       // 3주보다 오래된 신청을 지웠다면 오래된 목록도 바로 갱신
}
async function rbDeleteImages(k) {
    const r = rbFind(k);
    if (!r || !(await requireAdmin())) return;
    if (!confirm('지급이 끝난 신청의 증빙 이미지를 삭제할까요? (DB 용량 절약, 되돌릴 수 없음)')) return;
    const updates = {};
    updates['boss_reimburse_img/' + r.id] = null;
    updates['boss_reimburse/' + rbWeekOf(r) + '/' + r.id + '/imgCount'] = 0;
    await db.ref().update(updates).catch(e => alert('❌ 삭제 실패: ' + e.message));
    delete rb.imgCache[r.id];
    rb.open.delete(k);
}
async function rbSetPrices() {
    if (!(await requireAdmin())) return;
    const lab = 'font-size:0.85rem; font-weight:bold; color:#555; display:block; margin:12px 0 4px;';
    showModal(`
        <h3 style="margin:0 0 4px; color:#2c3e50;">⚙️ 지원비 단가 설정</h3>
        <p style="font-size:0.8rem; color:#7f8c8d; margin:0 0 4px;">복구비·축복비·이전비는 단가가 달라서 각각 설정합니다. 신청 금액 = 횟수 × 단가.</p>
        <label style="${lab}">🩹 복구 1회당 지급액 (${UNIT})</label>
        <input type="number" id="rb-price-recovery" min="0" step="1" value="${Number(rb.prices.recovery) || 0}" style="${inputStyle}">
        <label style="${lab}">✨ 축복 1회당 지급액 (${UNIT})</label>
        <input type="number" id="rb-price-blessing" min="0" step="1" value="${Number(rb.prices.blessing) || 0}" style="${inputStyle}">
        <label style="${lab}">🚚 이전 1회당 지급액 (${UNIT})</label>
        <input type="number" id="rb-price-transfer" min="0" step="1" value="${Number(rb.prices.transfer) || 0}" style="${inputStyle}">
        <p style="font-size:0.76rem; color:#95a5a6; margin:10px 0 0;">이미 확정된 신청은 확정 당시 단가가 유지됩니다.</p>
        <div style="display:flex; gap:8px; margin-top:14px;">
            ${actBtn('저장', 'Settle.rbSavePrices()', '#8e44ad').replace('padding:6px 11px', 'flex:1; padding:11px')}
            ${actBtn('취소', 'Settle.closeModal()', '#95a5a6').replace('padding:6px 11px', 'flex:1; padding:11px')}
        </div>`);
}
async function rbSavePrices() {
    if (!(await requireAdmin())) return;                       // 저장 시점에도 관리자 확인
    const ra = parseInt($('rb-price-recovery').value), rbv = parseInt($('rb-price-blessing').value), rt = parseInt($('rb-price-transfer').value);
    if (isNaN(ra) || isNaN(rbv) || isNaN(rt) || ra < 0 || rbv < 0 || rt < 0) { alert('단가는 0 이상의 숫자로 입력하세요. (복구/축복/이전 모두)'); return; }
    try {
        await db.ref('hunter_config/reimbursePrices').set({ recovery: ra, blessing: rbv, transfer: rt });
        closeModal();
        alert('✅ 단가가 저장되었습니다.\n복구 ' + fmt(ra) + ' · 축복 ' + fmt(rbv) + ' · 이전 ' + fmt(rt) + ' ' + UNIT);
    } catch (e) { alert('❌ 저장 실패: ' + e.message); }
}

// ── 주간 지급 요약 ──
function rbRenderSummary() {
    const box = $('rb-summary');
    if (!box) return;
    const approved = rb.requests.filter(r => r.status === 'approved');
    const pendingCnt = rb.requests.filter(r => r.status === 'pending').length;
    const byUser = {};
    approved.forEach(r => {
        const u = byUser[r.userId] || (byUser[r.userId] = { userId: r.userId, name: r.name, rec: 0, bless: 0, trf: 0, extra: 0, amount: 0, unpaid: 0 });
        const a = rbAmount(r);
        u.rec += Number(r.recoveryCnt) || 0;
        u.bless += Number(r.blessingCnt) || 0;
        u.trf += Number(r.transferCnt) || 0;
        u.extra += Number(r.extraAmount) || 0;
        u.amount += a;
        if (!r.paid) u.unpaid += a;
    });
    const rows = Object.values(byUser).sort((a, b) => b.amount - a.amount);
    const total = rows.reduce((s, u) => s + u.amount, 0);
    const unpaid = rows.reduce((s, u) => s + u.unpaid, 0);
    const subS = $('rb-acc-sum-sub');
    if (subS) subS.textContent = rows.length ? '확정 ' + fmt(total) + ' · 미지급 ' + fmt(unpaid) + ' ' + UNIT : '확정된 신청 없음';
    const tile = (label, val, bg, color) => `<div style="flex:1; min-width:90px; background:${bg}; border-radius:8px; padding:10px; text-align:center;"><div style="font-size:0.74rem; color:#7f8c8d;">${label}</div><div style="font-size:1rem; font-weight:bold; color:${color};">${val}</div></div>`;
    let html = `<div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
        ${tile('확정 총액', fmt(total) + ' ' + UNIT, '#e8f4fd', '#2980b9')}
        ${tile('지급 완료', fmt(total - unpaid), '#d5f4e6', '#27ae60')}
        ${tile('미지급', fmt(unpaid), '#fef9e7', '#d35400')}
    </div>`;
    if (pendingCnt > 0) html += `<div style="margin-bottom:10px; padding:8px 12px; background:#fef9e7; border-radius:8px; font-size:0.85rem; color:#d35400;">⏳ 확인 대기 ${pendingCnt}건은 확정 후 요약에 반영됩니다.</div>`;
    if (rows.length === 0) {
        html += '<p style="color:#95a5a6; text-align:center; padding:12px; margin:0;">확정된 신청이 없습니다.</p>';
    } else {
        html += rows.map(u => `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:10px 12px; border:1px solid #e5e8ea; border-radius:8px; margin-bottom:6px; background:white;">
            <div><div style="font-weight:bold; color:#2c3e50;">${esc(u.name)}</div>
                 <div style="font-size:0.8rem; color:#7f8c8d;">복구 ${fmt(u.rec)} · 축복 ${fmt(u.bless)}${u.trf ? ' · 이전 ' + fmt(u.trf) : ''}${u.extra ? ' · 추가 ' + fmt(u.extra) : ''}</div></div>
            <div style="text-align:right;">
                <div style="font-weight:bold; color:#2980b9;">${fmt(u.amount)} ${UNIT}</div>
                ${u.unpaid === 0
                    ? '<span style="font-size:0.78rem; color:#27ae60; font-weight:bold;">💵 지급완료</span>'
                    : (isAdmin
                        ? `<button onclick="Settle.rbPayUser(${Number(u.userId)})" style="margin-top:4px; padding:5px 12px; border:none; border-radius:6px; background:#27ae60; color:white; font-size:0.8rem; font-weight:bold; cursor:pointer;">💵 ${fmt(u.unpaid)} 지급완료 처리</button>`
                        : `<span style="font-size:0.78rem; color:#d35400; font-weight:bold;">미지급 ${fmt(u.unpaid)}</span>`)}
            </div>
        </div>`).join('');
    }
    box.innerHTML = html;
}


// ── 🏆 지급 현황 · 순위 · 못 받은 사람 (관리자, 읽기 전용) ──
//   확정(approved)된 신청만 금액으로 셈. 기간: 지난 주 / 이번 주 / 최근 4주 / 최근 8주 (지난 주 = 이번 주 바로 앞 완료된 주)
const RB_RANK_RANGES = [
    { k: 'last', label: '지난 주', weeks: () => [rbRecentWeeks(2)[1]] },
    { k: 'cur', label: '이번 주', weeks: () => [rbRecentWeeks(1)[0]], onlyOpen: true },
    { k: 'w4', label: '최근 4주', weeks: () => rbRecentWeeks(5).slice(1) },
    { k: 'w8', label: '최근 8주', weeks: () => rbRecentWeeks(9).slice(1) }
];
rb.rank = { range: 'last', data: {}, at: 0, busy: false, err: '', timer: null, loaded: false, show: 'all' };
// 전체 기간 누적 미지급 (확정됐지만 아직 지급 안 한 금액, 주차 상관없이 모두 합산) — [지급을 기다리는 신청 (모든 주)]와 같은 데이터
function rbUnpaidAll() {                                  // 사람별 누적 미지급 (확정됐지만 지급 전, 모든 주 합산). 아직 못 읽었으면 null
    const o = rb.openAll;
    if (!o.at) return null;
    const weeks = Object.assign({}, o.weeks);
    if (rb.week && rb.inited) weeks[rb.week] = rb.requests;                                  // 지금 열어 둔 주는 실시간 값으로
    const by = {}; let total = 0, cnt = 0, oldest = '';
    Object.keys(weeks).forEach(wk => (weeks[wk] || []).forEach(q => {
        if (!q || q.status !== 'approved' || q.paid) return;
        const a = rbAmount(q);
        if (a <= 0) return;
        const u = by[String(q.userId)] || (by[String(q.userId)] = { amount: 0, cnt: 0, oldest: '' });
        u.amount += a; u.cnt++; if (!u.oldest || wk < u.oldest) u.oldest = wk;
        total += a; cnt++; if (!oldest || wk < oldest) oldest = wk;
    }));
    return { by, total, cnt, oldest, people: Object.keys(by).length };
}
function rbTotalUnpaidHtml() {
    const o = rb.openAll, all = rbUnpaidAll();
    if (!all) return `<div style="margin-bottom:10px; padding:10px 12px; background:#fff8e1; border:1px solid #f5d98b; border-radius:8px; font-size:0.84rem; color:#a04000;">💸 전체 기간 누적 미지급: ${o.err ? '불러오지 못했어요' : '계산 중…'}</div>`;
    if (!all.total) return '<div style="margin-bottom:10px; padding:10px 12px; background:#eafaf1; border:1px solid #a9dfbf; border-radius:8px; font-size:0.86rem; color:#1e8449; font-weight:bold;">✅ 전체 기간 누적 미지급 없음 — 확정된 복구비를 모두 지급했어요</div>';
    return `<div style="margin-bottom:10px; padding:10px 14px; background:#fff3cd; border:1px solid #f0c36d; border-radius:8px;">
        <div style="font-size:0.78rem; color:#7f6000;">💸 전체 기간 누적 미지급 <span style="color:#a68a3a;">(위 기간과 상관없이 지금까지 못 준 확정 금액)</span></div>
        <div style="font-size:1.25rem; font-weight:bold; color:#c0392b; margin:2px 0;">${fmt(all.total)} ${UNIT}</div>
        <div style="font-size:0.78rem; color:#7f6000;">${all.people}명 · ${all.cnt}건 · 가장 오래된 건: ${esc(rbWeekName(all.oldest))}</div>
    </div>`;
}
const rbRankRanges = () => RB_RANK_RANGES.filter(x => !x.onlyOpen || rbCurWeekShown());
function rbRankSoon() {                                    // 신청·확정·지급이 바뀌면 잠깐 뒤에 다시 읽음
    const r = rb.rank;
    if (!r.loaded) return;
    clearTimeout(r.timer);
    r.timer = setTimeout(() => rbRankLoad(true), 1500);
}
async function rbRankLoad(force) {
    const r = rb.rank;
    if (!isAdmin || r.busy || !depsOk() || !$('rb-rank-body')) return;
    if (!force && r.loaded && Date.now() - r.at < 60000) { rbRankRender(); return; }
    r.busy = true; r.err = '';
    try {
        const keys = rbRecentWeeks(9);                                                    // 이번 주 + 지난 8주
        const snap = await db.ref('boss_reimburse').orderByKey().startAt(keys[keys.length - 1]).endAt(keys[0]).once('value'), out = {};
        snap.forEach(wk => { out[wk.key] = Object.values(wk.val() || {}).filter(x => x && x.id); });
        r.data = out; r.at = Date.now(); r.loaded = true;
        if (rb.person.id) { rb.person.cache = null; rbPersonLoad(true); }
    } catch (e) { r.err = e && e.message ? e.message : String(e); }
    r.busy = false;
    rbRankRender();
}
function rbRankNoReq(open) { rb.rank.noReqOpen = !!open; }                  // 새로 그려도 펼침 상태 유지
function rbRankSet(k) { rb.rank.range = k; rbRankRender(); }
function rbRankShow(v) { rb.rank.show = v; rbRankRender(); }
function rbRankCalc() {                                    // 선택한 기간의 사람별 집계
    const rg = rbRankRanges().find(x => x.k === rb.rank.range) || RB_RANK_RANGES[0];
    const weeks = rg.weeks(), by = {}, pend = {};
    weeks.forEach(wk => (rb.rank.data[wk] || []).forEach(q => {
        const uid = String(q.userId);
        if (q.status === 'approved') {
            const u = by[uid] || (by[uid] = { userId: q.userId, name: q.name, rec: 0, bless: 0, trf: 0, amount: 0, unpaid: 0, paidAt: '' });
            u.name = q.name || u.name;
            u.rec += Number(q.recoveryCnt) || 0; u.bless += Number(q.blessingCnt) || 0; u.trf += Number(q.transferCnt) || 0;
            const a = rbAmount(q);
            u.amount += a;
            if (!q.paid) u.unpaid += a; else if (q.paidAt && String(q.paidAt) > u.paidAt) u.paidAt = String(q.paidAt);
        } else if (q.status === 'pending') {
            pend[uid] = q.name;
        }
    }));
    const rows = Object.values(by).sort((a, b) => b.amount - a.amount || koCmp(a.name, b.name));
    let rank = 0;                                          // 같은 금액은 같은 순위 (1,2,2,4)
    rows.forEach((u, i) => { if (i === 0 || u.amount !== rows[i - 1].amount) rank = i + 1; u.rank = rank; });
    // 사람마다 한 가지로 분류: 못 받은 사람(신청했지만 확정 대기 · 확정됐지만 미지급) / 받은 사람(전부 지급 완료) / 안 받은 사람(신청 자체가 없음)
    const rejected = {};
    weeks.forEach(wk => (rb.rank.data[wk] || []).forEach(q => { if (q.status === 'rejected') rejected[String(q.userId)] = true; }));
    const waiting = [], received = [], none = [], seen = new Set();
    rows.forEach(u => {
        const uid = String(u.userId); seen.add(uid);
        const isPend = Object.prototype.hasOwnProperty.call(pend, uid);
        if (u.unpaid > 0 || isPend) waiting.push({ id: u.userId, name: u.name, pending: isPend, unpaid: u.unpaid });
        else received.push(u);
    });
    Object.keys(pend).forEach(uid => { if (!seen.has(uid)) { seen.add(uid); waiting.push({ id: Number(uid), name: pend[uid], pending: true, unpaid: 0 }); } });
    getUsers().filter(u => u && u.isActive !== false && !seen.has(String(u.id))).forEach(u => none.push({ id: u.id, name: u.name, rejected: !!rejected[String(u.id)] }));
    waiting.sort((a, b) => (b.pending - a.pending) || (b.unpaid - a.unpaid) || koCmp(a.name, b.name));
    none.sort((a, b) => koCmp(a.name, b.name));
    return { rg, weeks, rows, waiting, received, none, total: rows.reduce((s, u) => s + u.amount, 0), unpaid: rows.reduce((s, u) => s + u.unpaid, 0) };
}
function rbRankRender() {
    const tabs = $('rb-rank-tabs'), body = $('rb-rank-body');
    if (!tabs || !body) return;
    const r = rb.rank;
    if (!rbRankRanges().some(v => v.k === r.range)) r.range = 'last';
    rbPersonFillSel();
    tabs.innerHTML = rbRankRanges().map(x => `<button onclick="Settle.rbRankSet('${x.k}')" style="padding:7px 14px; border-radius:16px; font-size:0.84rem; font-weight:bold; cursor:pointer; ${r.range === x.k ? 'background:#2c3e50; color:white; border:2px solid #2c3e50;' : 'background:white; color:#2c3e50; border:2px solid #d5d8dc;'}">${x.label}</button>`).join('')
        + `<button onclick="Settle.rbRankLoad(true)" style="padding:7px 12px; border-radius:16px; font-size:0.8rem; cursor:pointer; background:white; color:#5D6D7E; border:2px solid #d5d8dc;">🔄</button>`;
    if (!r.loaded) { body.innerHTML = r.err ? `<p style="color:#c0392b; font-size:0.85rem; margin:0;">불러오지 못했어요: ${esc(r.err)}</p>` : '<p style="color:#95a5a6; text-align:center; padding:12px; margin:0;">불러오는 중…</p>'; return; }
    const c = rbRankCalc();
    const range = c.weeks.length === 1 ? rbWeekName(c.weeks[0]) : rbPeriodText(c.weeks[c.weeks.length - 1]).split('~')[0].trim() + ' ~ ' + rbPeriodText(c.weeks[0]).split('~')[1].replace('사용분', '').trim() + ' (' + c.weeks.length + '주)';
    const tile = (label, val, bg, color) => `<div style="flex:1; min-width:90px; background:${bg}; border-radius:8px; padding:10px; text-align:center;"><div style="font-size:0.74rem; color:#7f8c8d;">${label}</div><div style="font-size:1rem; font-weight:bold; color:${color};">${val}</div></div>`;
    let h = `<div style="font-size:0.8rem; color:#7f8c8d; margin-bottom:8px;">📅 ${esc(range)}</div>
    <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
        ${tile('받은 사람', c.received.length + '명', '#d5f4e6', '#27ae60')}
        ${tile('못 받은 사람', c.waiting.length + '명', '#fdedec', '#c0392b')}
        ${tile('안 받은 사람', c.none.length + '명', '#f4f6f7', '#7f8c8d')}
        ${tile('확정 총액', fmt(c.total), '#e8f4fd', '#2980b9')}
        ${tile('이 기간 미지급', fmt(c.unpaid), '#fef9e7', '#d35400')}
    </div>
    ${rbTotalUnpaidHtml()}
    <div style="font-size:0.74rem; color:#95a5a6; margin:-4px 0 10px; line-height:1.5;">받은 사람 = 신청한 복구비를 모두 받음 · 못 받은 사람 = 신청했지만 아직 못 받음 · 안 받은 사람 = 신청할 게 없어서 신청도 안 함</div>`;
    const cum = rbUnpaidAll();
    const medal = (n) => n === 1 ? '🥇' : n === 2 ? '🥈' : n === 3 ? '🥉' : n + '위';
    if (c.rows.length === 0) h += '<p style="color:#95a5a6; text-align:center; padding:12px; margin:0 0 10px;">이 기간에 확정된 복구비가 없습니다.</p>';
    else h += c.rows.map(u => `
        <div style="display:flex; align-items:center; gap:10px; padding:9px 12px; border:1px solid #e5e8ea; border-radius:8px; margin-bottom:5px; background:white;">
            <div style="min-width:38px; text-align:center; font-weight:bold; color:#5D6D7E;">${medal(u.rank)}</div>
            <div style="flex:1; min-width:0; cursor:pointer;" onclick="Settle.rbPersonPick('${Number(u.userId)}', true)"><div style="font-weight:bold; color:#2c3e50;">${esc(u.name)} <span style="font-size:0.72rem; color:#2980b9; font-weight:normal;">이력 ›</span></div>
                <div style="font-size:0.78rem; color:#7f8c8d;">복구 ${fmt(u.rec)} · 축복 ${fmt(u.bless)}${u.trf ? ' · 이전 ' + fmt(u.trf) : ''}</div></div>
            <div style="text-align:right;"><div style="font-weight:bold; color:#2980b9;">${fmt(u.amount)} ${UNIT}</div>
                ${(() => { const cu = cum ? (cum.by[String(u.userId)] ? cum.by[String(u.userId)].amount : 0) : u.unpaid;
                    if (cu === 0) return '<span style="font-size:0.76rem; color:#27ae60; font-weight:bold;">💵 지급완료</span>';
                    return `<span style="font-size:0.76rem; color:#d35400; font-weight:bold;">💸 ${cum ? '누적 ' : ''}미지급 ${fmt(cu)}</span>` + (cum && u.unpaid !== cu ? `<div style="font-size:0.7rem; color:#95a5a6;">이 기간 ${fmt(u.unpaid)}</div>` : ''); })()}</div>
        </div>`).join('');
    const cumOf = (m) => cum ? ((cum.by[String(m.id)] || {}).amount || 0) : (m.unpaid || 0);
    const chip = (m, pre, post, bg, bd, col) => `<span onclick="Settle.rbPersonPick('${Number(m.id)}', true)" style="cursor:pointer; padding:3px 9px; background:${bg}; border:1px solid ${bd}; border-radius:12px; font-size:0.82rem; color:${col};">${pre}${esc(m.name)}${post}</span>`;
    h += `<div style="margin-top:12px; padding:10px 12px; background:#fdf6f5; border:1px solid #f5c6c0; border-radius:8px;">
        <div style="font-weight:bold; color:#c0392b; font-size:0.9rem; margin-bottom:2px;">🙅 못 받은 사람 ${c.waiting.length}명</div>
        <div style="font-size:0.74rem; color:#95a5a6; margin-bottom:8px;">신청은 했는데 아직 못 받았어요 (⏳ 확정 대기 · 💸 확정됐지만 미지급 — 금액은 지난 이력까지 합친 누적)</div>
        ${c.waiting.length ? `<div style="display:flex; gap:5px; flex-wrap:wrap;">${c.waiting.map(m => chip(m, (m.pending ? '⏳ ' : '') + (cumOf(m) ? '💸 ' : ''), cumOf(m) ? ' <b>' + fmt(cumOf(m)) + '</b>' : '', m.pending ? '#fef9e7' : 'white', m.pending ? '#f0d98c' : '#e5c6c2', '#a04000')).join('')}</div>` : '<div style="font-size:0.85rem; color:#27ae60;">✅ 기다리는 사람이 없어요.</div>'}
    </div>
    ${c.none.length ? `<details ${r.noReqOpen ? 'open' : ''} ontoggle="Settle.rbRankNoReq(this.open)" style="margin-top:8px; padding:8px 12px; background:#f8f9fa; border:1px solid #e5e8ea; border-radius:8px;"><summary style="cursor:pointer; font-size:0.86rem; font-weight:bold; color:#7f8c8d;">💤 안 받은 사람 ${c.none.length}명 <span style="font-weight:normal; font-size:0.76rem;">· 신청할 게 없어서 신청 안 함 · 눌러서 펼치기</span></summary><div style="display:flex; gap:5px; flex-wrap:wrap; margin-top:8px;">${c.none.map(m => chip(m, '', m.rejected ? ' <span style="font-size:0.7rem; color:#c0392b;">(반려)</span>' : '', 'white', '#dfe3e6', '#2c3e50')).join('')}</div></details>` : ''}`;
    body.innerHTML = h;
}


// ── 👤 사람별 지급 이력 (관리자, 읽기 전용): 최근 26주에서 그 사람의 신청을 모두 모아 보여줌 ──
rb.person = { id: '', rows: [], busy: false, err: '', seq: 0, cache: null, at: 0 };
function rbPersonFillSel() {
    const sel = $('rb-person-sel');
    if (!sel) return;
    const prev = rb.person.id, us = getUsers().filter(u => u && u.isActive !== false).sort((a, b) => koCmp(a.name, b.name));
    const sig = us.map(u => u.id + ':' + u.name).join('|');
    if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig;
        sel.innerHTML = '<option value="">길드원을 선택하세요</option>' + us.map(u => `<option value="${Number(u.id)}">${esc(u.name)}</option>`).join('');
    }
    sel.value = prev;
    if (!prev) { const b = $('rb-person-body'); if (b && !b.innerHTML) b.innerHTML = '<p style="color:#95a5a6; font-size:0.82rem; margin:0;">위 목록에서 고르거나, 순위의 이름을 눌러 보세요. 최근 26주의 신청·확정·지급 이력이 나와요.</p>'; }
}
async function rbPersonPick(id, scroll) {
    if (!isAdmin) return;
    rb.person.id = String(id || '');
    const sel = $('rb-person-sel'); if (sel) sel.value = rb.person.id;
    const body = $('rb-person-body');
    if (!rb.person.id) { if (body) body.innerHTML = ''; rbPersonFillSel(); return; }
    if (scroll && $('rb-person') && $('rb-person').scrollIntoView) $('rb-person').scrollIntoView({ behavior: 'smooth', block: 'start' });
    await rbPersonLoad(false);
}
async function rbPersonLoad(force) {
    const P = rb.person, body = $('rb-person-body');
    if (!body || !depsOk()) return;
    const my = ++P.seq;
    if (!P.cache || force || Date.now() - P.at > 60000) {
        body.innerHTML = '<p style="color:#95a5a6; text-align:center; padding:10px; margin:0;">불러오는 중…</p>';
        try {
            const keys = rbRecentWeeks(26);
            const snap = await db.ref('boss_reimburse').orderByKey().startAt(keys[keys.length - 1]).endAt(keys[0]).once('value'), out = [];
            snap.forEach(wk => { Object.values(wk.val() || {}).forEach(q => { if (q && q.id) out.push(Object.assign({}, q, { _week: wk.key })); }); });
            P.cache = out; P.at = Date.now(); P.err = '';
        } catch (e) { P.err = e && e.message ? e.message : String(e); }
    }
    if (my !== P.seq) return;                                                // 그 사이 다른 사람을 골랐으면 이번 결과는 버림
    if (P.err && !P.cache) { body.innerHTML = `<p style="color:#c0392b; font-size:0.85rem; margin:0;">불러오지 못했어요: ${esc(P.err)}</p>`; return; }
    rbPersonRender();
}
function rbPersonRender() {
    const P = rb.person, body = $('rb-person-body');
    if (!body || !P.id || !P.cache) return;
    const user = getUsers().find(u => String(u.id) === P.id);
    const curKey = ymd(weekStartWed(nowD())), hideCur = !rbCurWeekShown();
    const list = P.cache.filter(q => String(q.userId) === P.id && !(hideCur && q._week === curKey)).sort((a, b) => String(b._week).localeCompare(String(a._week)) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const ok = list.filter(q => q.status === 'approved');
    const total = ok.reduce((s, q) => s + rbAmount(q), 0), unpaid = ok.filter(q => !q.paid).reduce((s, q) => s + rbAmount(q), 0);
    const pend = list.filter(q => q.status === 'pending').length;
    const tile = (label, val, bg, color) => `<div style="flex:1; min-width:84px; background:${bg}; border-radius:8px; padding:9px; text-align:center;"><div style="font-size:0.72rem; color:#7f8c8d;">${label}</div><div style="font-size:0.95rem; font-weight:bold; color:${color};">${val}</div></div>`;
    let h = `<div style="font-weight:bold; color:#2c3e50; margin-bottom:6px;">${esc(user ? user.name : (list[0] && list[0].name) || '')} <span style="font-weight:normal; font-size:0.76rem; color:#7f8c8d;">최근 26주</span></div>
    <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">
        ${tile('신청', list.length + '건', '#f4f6f7', '#5D6D7E')}
        ${tile('확정 합계', fmt(total), '#e8f4fd', '#2980b9')}
        ${tile('지급 완료', fmt(total - unpaid), '#d5f4e6', '#27ae60')}
        ${tile('미지급', fmt(unpaid), unpaid ? '#fef9e7' : '#f4f6f7', unpaid ? '#d35400' : '#95a5a6')}
    </div>`;
    if (pend) h += `<div style="margin-bottom:8px; padding:7px 10px; background:#fef9e7; border-radius:8px; font-size:0.82rem; color:#d35400;">⏳ 확인 대기 ${pend}건 (확정 전이라 합계에 안 들어가요)</div>`;
    if (!list.length) h += '<p style="color:#95a5a6; text-align:center; padding:12px; margin:0;">최근 26주 동안 신청 기록이 없습니다.</p>';
    else h += list.map(q => {
        const st = q.status === 'approved' ? (q.paid ? ['💵 지급완료' + (q.paidAt ? ' ' + md(new Date(q.paidAt)) : ''), '#27ae60', '#eafaf1'] : ['✅ 확정 · 미지급', '#d35400', '#fef9e7'])
            : q.status === 'pending' ? ['⏳ 확인 대기', '#a04000', '#fef9e7'] : ['❌ 반려', '#c0392b', '#fdedec'];
        const amt = q.status === 'approved' ? fmt(rbAmount(q)) + ' ' + UNIT : (q.status === 'pending' ? '(예상 ' + fmt(rbAmount(q)) + ')' : '-');
        return `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:9px 12px; border:1px solid #e5e8ea; border-radius:8px; margin-bottom:5px; background:white;">
            <div><div style="font-weight:bold; color:#2c3e50; font-size:0.88rem;">${esc(rbWeekName(q._week))}</div>
                <div style="font-size:0.78rem; color:#7f8c8d;">${esc(rbCntText(q))}${Number(q.extraAmount) ? ' · 추가 ' + fmt(q.extraAmount) : ''}</div></div>
            <div style="text-align:right;"><div style="font-weight:bold; color:#2980b9;">${amt}</div>
                <span style="display:inline-block; margin-top:2px; padding:2px 8px; border-radius:10px; font-size:0.74rem; font-weight:bold; color:${st[1]}; background:${st[2]};">${st[0]}</span></div>
        </div>`;
    }).join('');
    body.innerHTML = h;
}


// ============================================================
// 🚨 관리자 임시 출석 체크 — 정해진 스케줄 말고 급하게 출석을 받고 싶을 때 (출석 탭 맨 위, 관리자에게만 보임)
//   · 서버 · 출석 가능 시간(5/10/15/30분) · [통계에 포함 / 포함하지 않음]을 정해서 "지금" 바로 엽니다 (정규 보스 출석 시간 중에는 열 수 없음)
//   · 열려 있는 동안만 오늘의 보스처럼 끼어들어(schedules 에 adhoc:true 로 잠깐 추가) 길드원 화면에 현재 보스로 나오고, 이름 카드의 [출석하기]로 출석함
//     → 정규 스케줄 목록 · 서버 배정 · 출석률 설정 같은 화면에는 나오지 않음 (그 화면들은 정규 일정만 봄)
//   · 저장: boss_adhoc/{id} (정의) + boss_attendance/{날짜}_{id} (출석 기록, 다른 보스와 같은 형식)
//       통계에 포함하지 않음 → 기록에 adhocNoStats:true → 통계 · 내 출석 · 분배 계산이 이 기록을 건너뜀
//       통계에 포함 → 다른 보스처럼 세어짐. 서버를 골랐으면 그 서버 사람만 분모에 들어가도록 서버 배정(boss_schedule_assignments)에 담당 서버로 기록
//   · 일반 길드원도 열 수 있음 (내 이름이 등록된 사람 · 통계에는 들어가지 않는 상태로만 열림). 관리자가 [최근 임시 출석 체크]에서 확인하고 [통계에 넣기]로 바꿈
//   · 마감 · 시간 연장 · 통계 포함 여부는 나중에도 바꿀 수 있음 (관리자) (출석 기록은 그대로 두고 계산에서만 넣고 뺌)
// ============================================================
const ADHOC_SERVERS = { all: '전체', jingir: '진기르', pandora: '판도라', support: '지원' };
state.adhoc = { defs: {}, cnt: {}, cntAt: {}, formOpen: false, form: { name: '', server: 'all', after: 10, count: false }, on: false };
const adhocTimeMin = (t) => { const p = String(t || '0:0').split(':').map(Number); return (p[0] || 0) * 60 + (p[1] || 0); };
const adhocKey = (d) => d.date + '_' + d.id;
const adhocLabel = (d) => '[임시' + (d.server && d.server !== 'all' ? '·' + (ADHOC_SERVERS[d.server] || d.server) : '') + '] ' + (d.name || '임시 출석 체크');
function adhocActive() {                                          // 지금 출석을 받고 있는 임시 출석 체크 (오늘 · 마감 안 함 · 출석 가능 시간 안)
    const now = nowD(), today = ymd(now), nm = now.getHours() * 60 + now.getMinutes();
    return Object.values(state.adhoc.defs).filter(d => d && d.id && d.date === today && !d.closedAt && nm >= adhocTimeMin(d.time) && nm <= adhocTimeMin(d.time) + (Number(d.after) || 10))
        .sort((a, b) => adhocTimeMin(a.time) - adhocTimeMin(b.time));
}
function adhocToSchedule(d) {
    return { id: d.id, name: adhocLabel(d), dayOfWeek: new Date(d.date + 'T00:00:00').getDay(), time: d.time, attendBefore: 0, attendAfter: Number(d.after) || 10, isActive: true, adhoc: true, adhocServer: d.server || 'all', adhocCount: !!d.countStats };
}
function adhocSync() {                                             // 열려 있는 임시 출석 체크를 schedules 에 끼워 넣거나 뺌. 바뀌었으면 true
    if (typeof schedules === 'undefined' || !Array.isArray(schedules)) return false;
    const act = adhocActive().map(adhocToSchedule), cur = schedules.filter(x => x.adhoc);
    const sig = (a) => a.map(x => x.id + ':' + x.attendAfter + ':' + x.name).join('|');
    if (sig(act) === sig(cur)) return false;
    schedules = schedules.filter(x => !x.adhoc).concat(act);
    return true;
}
async function adhocLoadCounts(force) {                            // 최근 임시 출석 체크마다 출석자 수 · 이름 (진행 중인 것은 자주, 지난 것은 한 번만)
    if (!depsOk()) return;
    const act = new Set(adhocActive().map(d => d.id));
    const list = adhocRecent(8).filter(d => force || act.has(d.id) || !state.adhoc.cnt[d.id] || (act.has(d.id) && Date.now() - (state.adhoc.cntAt[d.id] || 0) > 8000));
    await Promise.all(list.map(async d => {
        try {
            const v = (await db.ref('boss_attendance/' + adhocKey(d) + '/attendees').once('value')).val() || {}, names = [];
            Object.keys(v).forEach(uid => { const st = normalizeStatus(v[uid]); if (st === 'present' || st === 'late') { const u = userById(uid); names.push(u ? u.name : '#' + uid); } });
            state.adhoc.cnt[d.id] = { n: names.length, names: names.sort(koCmp) }; state.adhoc.cntAt[d.id] = Date.now();
        } catch (e) { /* 다음에 다시 */ }
    }));
}
function adhocRecent(n) { return Object.values(state.adhoc.defs).filter(d => d && d.id).sort((a, b) => String(b.createdAt || b.id).localeCompare(String(a.createdAt || a.id))).slice(0, n); }
function ensureAdhoc() {
    if (state.adhoc.on || !depsOk()) return;
    state.adhoc.on = true;
    const ref = db.ref('boss_adhoc'), q = (ref.orderByKey && ref.orderByKey().limitToLast) ? ref.orderByKey().limitToLast(40) : ref;
    q.on('value', snap => {
        state.adhoc.defs = snap.val() || {};
        const changed = adhocSync();
        adhocWatch();
        if (changed && typeof refreshTimeBasedUI === 'function') { try { refreshTimeBasedUI(); } catch (e) { /* 무시 */ } }
        renderAdhocBar(true);
        if (isAdmin) adhocLoadCounts(false).then(() => renderAdhocBar(true));        // 출석 인원은 관리자만 읽음
    });
    setInterval(() => { adhocWatch(); if (isAdmin && adhocActive().length) renderAdhocBar(false); }, 10000);          // 진행 중에는 남은 시간을 10초마다 (출석 인원은 실시간)
}
function adhocWatch() {                                            // 진행 중인 임시 출석 체크의 출석 인원을 실시간으로 (출석하는 즉시 관리자 줄의 인원이 올라감)
    const A = state.adhoc, act = isAdmin ? adhocActive()[0] : null, want = act ? act.id : '';
    if (A.watchId === want) return;
    if (A.watchRef) { try { A.watchRef.off('value', A.watchCb); } catch (e) { /* 무시 */ } }
    A.watchId = want; A.watchRef = null; A.watchCb = null;
    if (!want || !depsOk()) return;
    const ref = db.ref('boss_attendance/' + adhocKey(act) + '/attendees'), id = want;
    const cb = (snap) => {
        const v = snap.val() || {}, names = [];
        Object.keys(v).forEach(uid => { const st = normalizeStatus(v[uid]); if (st === 'present' || st === 'late') { const u = userById(uid); names.push(u ? u.name : '#' + uid); } });
        A.cnt[id] = { n: names.length, names: names.sort(koCmp) }; A.cntAt[id] = Date.now();
        renderAdhocBar(false);
    };
    A.watchRef = ref; A.watchCb = cb; ref.on('value', cb);
}
function adhocRemain(d) {
    const now = nowD(), nm = now.getHours() * 60 + now.getMinutes(), end = adhocTimeMin(d.time) + (Number(d.after) || 10);
    return Math.max(0, end - nm);
}
function adhocStatsBadge(d) {
    return d.countStats ? '<span style="padding:2px 8px; background:#d5f4e6; color:#1e8449; border-radius:10px; font-size:0.72rem; font-weight:bold;">📊 통계 포함</span>'
        : '<span style="padding:2px 8px; background:#ecf0f1; color:#7f8c8d; border-radius:10px; font-size:0.72rem; font-weight:bold;">통계 미포함</span>';
}
const adhocMyName = () => { const n = myNameList(); return n.length ? String(n[0]) : ''; };
const adhocMine = (d) => !!d && d.createdBy === 'member' && !!d.creatorName && myNameList().map(String).indexOf(String(d.creatorName)) >= 0;
function renderAdhocMember(box, force) {                          // 일반 길드원 화면: 열기 · (자기가 연 것) 마감. 통계에는 들어가지 않음
    const A = state.adhoc, me = adhocMyName(), act = adhocActive()[0];
    if (!me) { if (box.innerHTML) box.innerHTML = ''; return; }
    if (!act && A.formOpen && !force) return;
    const btn = (on, color) => `padding:7px 14px; border-radius:16px; font-size:0.84rem; font-weight:bold; cursor:pointer; ${on ? 'background:' + color + '; color:white; border:2px solid ' + color + ';' : 'background:white; color:' + color + '; border:2px solid #d5d8dc;'}`;
    let h = '';
    if (act) {
        const mine = adhocMine(act);
        h = `<div style="border:2px solid #e74c3c; background:#fff5f4; border-radius:10px; padding:9px 14px; margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <div><div style="font-weight:bold; color:#c0392b; font-size:0.9rem;">🚨 임시 출석 체크 진행 중 · ${esc(act.name || '임시 출석 체크')}</div>
            <div style="font-size:0.78rem; color:#7f8c8d;">약 <b style="color:#c0392b;">${adhocRemain(act)}분</b> 남음 · 아래 이름 카드의 [출석하기]를 눌러 주세요 <span style="color:#95a5a6;">(통계 반영은 운영진이 확인해요)</span></div></div>
            ${mine ? `<button onclick="Settle.adhocClose('${act.id}')" style="padding:6px 12px; border:1px solid #c0392b; border-radius:8px; background:white; color:#c0392b; font-size:0.8rem; font-weight:bold; cursor:pointer;">⏹ 마감</button>` : ''}</div>`;
    } else {
        const f = A.form, open = !!A.formOpen;
        const formHtml = `<div style="padding:2px 14px 14px;">
            <div style="font-size:0.76rem; color:#95a5a6; margin-bottom:8px; line-height:1.5;">정해진 보스 스케줄이 아닌 급한 상황에서 출석을 받아요. 출석은 기록되고, 통계에 넣을지는 운영진이 확인한 뒤 정해요.</div>
            <input id="adhoc-name" type="text" maxlength="30" value="${esc(f.name)}" oninput="Settle.adhocForm('name', this.value)" placeholder="어떤 일정인지 (선택) 예: 성혈 방어" style="width:100%; box-sizing:border-box; padding:9px 12px; border:1.5px solid #d0d0d0; border-radius:8px; font-size:0.9rem; margin-bottom:10px;">
            <div style="font-size:0.78rem; font-weight:bold; color:#5D6D7E; margin-bottom:4px;">대상 서버</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">${Object.keys(ADHOC_SERVERS).map(k => `<button onclick="Settle.adhocForm('server', '${k}')" style="${btn(f.server === k, '#2c3e50')}">${ADHOC_SERVERS[k]}</button>`).join('')}</div>
            <div style="font-size:0.78rem; font-weight:bold; color:#5D6D7E; margin-bottom:4px;">출석 받는 시간 (지금부터)</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:12px;">${[5, 10, 15, 30].map(m => `<button onclick="Settle.adhocForm('after', ${m})" style="${btn(f.after === m, '#2980b9')}">${m}분</button>`).join('')}</div>
            <div style="display:flex; gap:6px;">
                <button onclick="Settle.adhocCreate()" style="flex:1; padding:10px; border:none; border-radius:8px; background:#e74c3c; color:white; font-size:0.95rem; font-weight:bold; cursor:pointer;">🚨 지금 열기</button>
                <button onclick="Settle.adhocToggleForm(false)" style="padding:10px 16px; border:1px solid #bdc3c7; border-radius:8px; background:white; color:#7f8c8d; font-size:0.9rem; cursor:pointer;">취소</button>
            </div></div>`;
        h = `<div style="border:1px solid #e0e0e0; border-radius:10px; background:white;"><div onclick="Settle.adhocToggleForm(${!open})" style="cursor:pointer; user-select:none; padding:11px 14px; display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-weight:bold; color:#2c3e50; font-size:0.92rem;"><span style="font-size:0.75rem;">${open ? '▼' : '▶'}</span> 🚨 임시 출석 체크</div>${open ? formHtml : ''}</div>`;
    }
    box.innerHTML = h;
}
function renderAdhocBar(force) {
    const box = $('adhoc-bar');
    if (!box) return;
    if (!isAdmin) { renderAdhocMember(box, force); return; }
    const A = state.adhoc, act = adhocActive()[0];
    if (!act && A.formOpen && !force) return;                                       // 입력 중에는 주기적으로 다시 그리지 않음
    const btn = (on, color) => `padding:7px 14px; border-radius:16px; font-size:0.84rem; font-weight:bold; cursor:pointer; ${on ? 'background:' + color + '; color:white; border:2px solid ' + color + ';' : 'background:white; color:' + color + '; border:2px solid #d5d8dc;'}`;
    let h = '';
    const rec = adhocRecent(6), pendN = Object.values(state.adhoc.defs).filter(x => x && x.createdBy === 'member' && !x.reviewed).length;
    if (act) {
        const c = state.adhoc.cnt[act.id], left = adhocRemain(act);
        h += `<div style="border:2px solid #e74c3c; background:#fff5f4; border-radius:10px; padding:10px 14px; margin-bottom:8px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                <div style="font-weight:bold; color:#c0392b; font-size:0.95rem;">🚨 임시 출석 체크 진행 중 · ${esc(act.name || '임시 출석 체크')}</div>
                ${adhocStatsBadge(act)}
            </div>
            <div style="font-size:0.82rem; color:#7f8c8d; margin:4px 0 8px;">대상 서버 <b>${esc(ADHOC_SERVERS[act.server] || '전체')}</b> · ${esc(act.time)} 시작 · 약 <b style="color:#c0392b;">${left}분</b> 남음 · 출석 <b style="color:#2c3e50;">${c ? c.n : 0}명</b></div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button onclick="Settle.adhocExtend('${act.id}', 5)" style="padding:6px 12px; border:1px solid #2980b9; border-radius:8px; background:white; color:#2980b9; font-size:0.8rem; font-weight:bold; cursor:pointer;">⏱ +5분</button>
                <button onclick="Settle.adhocClose('${act.id}')" style="padding:6px 12px; border:1px solid #c0392b; border-radius:8px; background:#c0392b; color:white; font-size:0.8rem; font-weight:bold; cursor:pointer;">⏹ 지금 마감</button>
                <button onclick="Settle.adhocSetStats('${act.id}', ${act.countStats ? 'false' : 'true'})" style="padding:6px 12px; border:1px solid #7f8c8d; border-radius:8px; background:white; color:#5D6D7E; font-size:0.8rem; cursor:pointer;">${act.countStats ? '통계에서 빼기' : '통계에 넣기'}</button>
            </div></div>`;
    }
    let recHtml = '';
    const formHtmlA = !act && A.formOpen ? (() => { const f = A.form; return `<div style="padding:2px 14px 14px;">
            <input id="adhoc-name" type="text" maxlength="30" value="${esc(f.name)}" oninput="Settle.adhocForm('name', this.value)" placeholder="이름 (선택) 예: 급하게 잡은 보스" style="width:100%; box-sizing:border-box; padding:9px 12px; border:1.5px solid #d0d0d0; border-radius:8px; font-size:0.9rem; margin-bottom:10px;">
            <div style="font-size:0.78rem; font-weight:bold; color:#5D6D7E; margin-bottom:4px;">대상 서버</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">${Object.keys(ADHOC_SERVERS).map(k => `<button onclick="Settle.adhocForm('server', '${k}')" style="${btn(f.server === k, '#2c3e50')}">${ADHOC_SERVERS[k]}</button>`).join('')}</div>
            <div style="font-size:0.78rem; font-weight:bold; color:#5D6D7E; margin-bottom:4px;">출석 받는 시간 (지금부터)</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">${[5, 10, 15, 30].map(m => `<button onclick="Settle.adhocForm('after', ${m})" style="${btn(f.after === m, '#2980b9')}">${m}분</button>`).join('')}</div>
            <div style="font-size:0.78rem; font-weight:bold; color:#5D6D7E; margin-bottom:4px;">출석 통계</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                <button onclick="Settle.adhocForm('count', false)" style="${btn(!f.count, '#7f8c8d')}">통계에 포함하지 않음</button>
                <button onclick="Settle.adhocForm('count', true)" style="${btn(f.count, '#27ae60')}">📊 통계에 포함</button>
            </div>
            <div style="font-size:0.76rem; color:#95a5a6; line-height:1.5; margin-bottom:10px;">${f.count ? '출석률 계산(통계 · 내 출석 · 분배)에 다른 보스처럼 들어가요. ' + (f.server === 'all' ? '모든 서버 사람이 대상이라 못 한 사람은 불참으로 계산돼요.' : (ADHOC_SERVERS[f.server]) + ' 서버 사람만 대상이라 못 한 사람은 불참으로 계산돼요 (다른 서버 사람이 출석하면 쟁 참여로 인정).') : '출석은 기록되지만 출석률 계산에는 들어가지 않아요. 나중에 [통계에 넣기]로 바꿀 수 있어요.'}</div>
            <div style="display:flex; gap:6px;">
                <button onclick="Settle.adhocCreate()" style="flex:1; padding:10px; border:none; border-radius:8px; background:#e74c3c; color:white; font-size:0.95rem; font-weight:bold; cursor:pointer;">🚨 지금 열기</button>
                <button onclick="Settle.adhocToggleForm(false)" style="padding:10px 16px; border:1px solid #bdc3c7; border-radius:8px; background:white; color:#7f8c8d; font-size:0.9rem; cursor:pointer;">취소</button>
            </div></div>`; })() : '';
    if (rec.length) {
        const chipTxt = `최근 ${rec.length}건${pendN ? ' · 👀 길드원이 연 것 ' + pendN + '건 확인 필요' : ''} ▾`;
        recHtml = `<details ${pendN ? 'open' : ''} style="${act ? 'margin-bottom:8px;' : 'margin:4px 14px 12px;'}"><summary style="cursor:pointer; display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; font-size:0.78rem; color:${pendN ? '#d35400' : '#95a5a6'}; ${pendN ? 'font-weight:bold;' : ''}"><span>🗂 ${chipTxt}</span></summary><div style="margin-top:6px;">${rec.map(d => {
            const c = state.adhoc.cnt[d.id], open = act && act.id === d.id;
            return `<div style="padding:8px 12px; border:1px solid #e5e8ea; border-radius:8px; margin-bottom:5px; background:white; font-size:0.84rem;">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                    <div><b style="color:#2c3e50;">${esc(d.name || '임시 출석 체크')}</b>${d.createdBy === 'member' ? ` <span style="padding:1px 7px; background:#e8f4fd; color:#2980b9; border-radius:9px; font-size:0.7rem; font-weight:bold;">👤 ${esc(d.creatorName || '길드원')}</span>${d.reviewed ? '' : ' <span style="padding:1px 7px; background:#fdebd0; color:#d35400; border-radius:9px; font-size:0.7rem; font-weight:bold;">확인 필요</span>'}` : ''} <span style="color:#95a5a6; font-size:0.76rem;">${esc(d.date.slice(5))} ${esc(d.time)} · ${esc(ADHOC_SERVERS[d.server] || '전체')} · ${Number(d.after) || 10}분${open ? ' · 진행 중' : (d.closedAt ? ' · 마감함' : '')}</span></div>
                    <div style="display:flex; align-items:center; gap:6px;">${adhocStatsBadge(d)}<b style="color:#2980b9;">${c ? c.n : '…'}명</b></div>
                </div>
                ${c && c.n ? `<div style="font-size:0.76rem; color:#7f8c8d; margin-top:4px; line-height:1.5;">${c.names.map(esc).join(', ')}</div>` : ''}
                ${open ? '' : `<div style="display:flex; gap:6px; margin-top:6px;">
                    <button onclick="Settle.adhocSetStats('${d.id}', ${d.countStats ? 'false' : 'true'})" style="padding:3px 10px; border:1px solid #7f8c8d; border-radius:6px; background:white; color:#5D6D7E; font-size:0.74rem; cursor:pointer;">${d.countStats ? '통계에서 빼기' : '통계에 넣기'}</button>
                    ${d.createdBy === 'member' && !d.reviewed ? `<button onclick="Settle.adhocReview('${d.id}')" style="padding:3px 10px; border:1px solid #d35400; border-radius:6px; background:white; color:#d35400; font-size:0.74rem; cursor:pointer;">확인 완료 (통계 제외 유지)</button>` : ''}
                    ${c && c.n === 0 ? `<button onclick="Settle.adhocDelete('${d.id}')" style="padding:3px 10px; border:1px solid #e0b4af; border-radius:6px; background:white; color:#c0392b; font-size:0.74rem; cursor:pointer;">기록 삭제</button>` : ''}</div>`}
            </div>`;
        }).join('')}</div></details>`;
    }
    if (act) h += recHtml;
    else {
        const open = !!A.formOpen;
        const chip = rec.length ? `<span style="margin-left:4px; font-size:0.75rem; font-weight:${pendN ? 'bold' : 'normal'}; color:${pendN ? '#d35400' : '#95a5a6'};">최근 ${rec.length}건${pendN ? ' · 👀 길드원이 연 것 ' + pendN + '건 확인 필요' : ''}</span>` : '';
        h += `<div style="border:1px solid #e0e0e0; border-radius:10px; background:white;"><div onclick="Settle.adhocToggleForm(${!open})" style="cursor:pointer; user-select:none; padding:11px 14px; display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-weight:bold; color:#2c3e50; font-size:0.92rem;"><span style="font-size:0.75rem;">${open ? '▼' : '▶'}</span> 🚨 임시 출석 체크 ${chip}</div>${open ? formHtmlA + recHtml : ''}</div>`;
    }
    box.innerHTML = h;
}
function adhocForm(k, v) { state.adhoc.form[k] = v; if (k !== 'name') renderAdhocBar(true); }
function adhocToggleForm(open) { state.adhoc.formOpen = !!open; if (open) state.adhoc.form = { name: '', server: (!isAdmin && typeof getMyServer === 'function' && getMyServer() && ADHOC_SERVERS[getMyServer()]) ? getMyServer() : 'all', after: 10, count: false }; renderAdhocBar(true); }
async function adhocCreate() {
    if (!depsOk()) return;
    const me = isAdmin ? '' : adhocMyName();
    if (!isAdmin && !me) { alert('[내 이름]을 먼저 등록해 주세요.'); return; }
    if (!isAdmin) {                                                                                // 길드원이 하루에 너무 많이 열지 못하게 (하루 3번)
        const today0 = ymd(nowD());
        if (Object.values(state.adhoc.defs).filter(x => x && x.date === today0 && x.createdBy === 'member').length >= 3) { alert('길드원이 연 임시 출석 체크는 하루 3번까지예요.\n더 필요하면 운영진에게 요청해 주세요.'); return; }
    }
    if (adhocActive().length) { alert('이미 진행 중인 임시 출석 체크가 있어요. 먼저 마감해 주세요.'); return; }
    const reg = (typeof getCurrentBoss === 'function') ? getCurrentBoss() : null;
    if (reg && !reg.adhoc) { alert('지금은 정규 보스 출석 시간이에요.\n\n' + reg.time + ' ' + reg.name + '\n\n그 보스의 출석 시간이 끝난 뒤에 열어 주세요.'); return; }
    const f = state.adhoc.form, now = nowD(), date = ymd(now), time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    const name = String(f.name || '').trim().slice(0, 30) || '임시 출석 체크';
    const id = 'adhoc_' + date.replace(/-/g, '') + '_' + time.replace(':', '') + '_' + Math.random().toString(36).slice(2, 6);
    const def = { id: id, name: name, date: date, time: time, after: Number(f.after) || 10, server: f.server || 'all', countStats: isAdmin && !!f.count, createdAt: new Date().toISOString() };
    if (!isAdmin) { def.createdBy = 'member'; def.creatorName = me; def.reviewed = false; }
    const key = date + '_' + id, up = {};
    up['boss_adhoc/' + id] = def;
    up['boss_attendance/' + key + '/bossName'] = adhocLabel(def);
    up['boss_attendance/' + key + '/bossTime'] = time;
    if (def.countStats) { up['boss_attendance/' + key + '/adhocCount'] = true; if (def.server !== 'all') up['boss_schedule_assignments/' + sunKeyOf(date) + '/' + id + '/assignedServers'] = [def.server]; }
    else up['boss_attendance/' + key + '/adhocNoStats'] = true;
    try { await db.ref().update(up); } catch (e) { alert('❌ 열지 못했어요: ' + e.message); return; }
    state.adhoc.formOpen = false;
    if (def.countStats && def.server !== 'all' && typeof weekAssignCache !== 'undefined' && typeof weekAssignCacheKey !== 'undefined' && weekAssignCacheKey === sunKeyOf(date)) weekAssignCache[id] = { assignedServers: [def.server] };
    state.adhoc.defs[id] = def;                                                            // 실시간 알림이 오기 전에 바로 반영
    if (adhocSync() && typeof refreshTimeBasedUI === 'function') { try { refreshTimeBasedUI(); } catch (e) { /* 무시 */ } }
    adhocWatch();
    renderAdhocBar(true);
}
async function adhocClose(id) {
    const d = state.adhoc.defs[id];
    if (!d || !(isAdmin || adhocMine(d))) return;
    if (!confirm('임시 출석 체크를 지금 마감할까요?\n\n지금까지 출석한 사람은 그대로 기록돼요.')) return;
    try { await db.ref('boss_adhoc/' + id + '/closedAt').set(new Date().toISOString()); } catch (e) { alert('❌ 마감하지 못했어요: ' + e.message); }
}
async function adhocExtend(id, m) {
    const d = state.adhoc.defs[id];
    if (!isAdmin || !d) return;
    const next = Math.min(120, (Number(d.after) || 10) + m);
    try { await db.ref('boss_adhoc/' + id + '/after').set(next); } catch (e) { alert('❌ 시간을 늘리지 못했어요: ' + e.message); }
}
async function adhocSetStats(id, count) {
    const d = state.adhoc.defs[id];
    if (!isAdmin || !d) return;
    const label = esc(d.name || '임시 출석 체크');
    const msg = count
        ? '"' + (d.name || '임시 출석 체크') + '"을(를) 출석 통계에 넣을까요?\n\n· ' + (d.server && d.server !== 'all' ? ADHOC_SERVERS[d.server] + ' 서버 사람' : '모든 길드원') + '이 대상이 돼요.\n· 출석하지 않은 사람은 불참으로 계산돼요.\n· 통계 · 내 출석 · 분배에 바로 반영돼요.'
        : '"' + (d.name || '임시 출석 체크') + '"을(를) 출석 통계에서 뺄까요?\n\n출석 기록은 남고, 출석률 계산에서만 빠져요.';
    if (!confirm(msg)) return;
    const key = adhocKey(d), up = {};
    up['boss_adhoc/' + id + '/countStats'] = !!count;
    up['boss_adhoc/' + id + '/reviewed'] = true;
    up['boss_attendance/' + key + '/adhocNoStats'] = count ? null : true;
    up['boss_attendance/' + key + '/adhocCount'] = count ? true : null;
    up['boss_schedule_assignments/' + sunKeyOf(d.date) + '/' + id] = (count && d.server && d.server !== 'all') ? { assignedServers: [d.server] } : null;
    try {
        await db.ref().update(up);
        d.countStats = !!count;
        if (typeof weekAssignCache !== 'undefined' && typeof weekAssignCacheKey !== 'undefined' && weekAssignCacheKey === sunKeyOf(d.date)) { if (count && d.server !== 'all') weekAssignCache[id] = { assignedServers: [d.server] }; else delete weekAssignCache[id]; }
        state.partAt = 0;
        if (adhocSync()) { /* 이름 · 상태가 바뀌었으면 반영 */ }
        renderAdhocBar(true);
        try { teamRulesRefresh(); } catch (e) { /* 무시 */ }
    } catch (e) { alert('❌ 바꾸지 못했어요: ' + e.message); }
}
async function adhocReview(id) {                                  // 길드원이 연 것을 확인했고 통계에는 넣지 않기로 함
    const d = state.adhoc.defs[id];
    if (!isAdmin || !d) return;
    try { await db.ref('boss_adhoc/' + id + '/reviewed').set(true); } catch (e) { alert('❌ 확인 표시를 하지 못했어요: ' + e.message); }
}
async function adhocDelete(id) {
    const d = state.adhoc.defs[id], c = state.adhoc.cnt[id];
    if (!isAdmin || !d) return;
    if (c && c.n > 0) { alert('출석한 사람이 있는 기록은 지울 수 없어요. 통계에서 빼는 방식을 써 주세요.'); return; }
    if (!confirm('"' + (d.name || '임시 출석 체크') + '" 기록을 지울까요?\n\n출석한 사람이 없는 임시 출석 체크라 지워도 통계에는 영향이 없어요.')) return;
    const up = {};
    up['boss_adhoc/' + id] = null; up['boss_attendance/' + adhocKey(d)] = null; up['boss_schedule_assignments/' + sunKeyOf(d.date) + '/' + id] = null;
    try { await db.ref().update(up); delete state.adhoc.defs[id]; delete state.adhoc.cnt[id]; adhocSync(); renderAdhocBar(true); } catch (e) { alert('❌ 지우지 못했어요: ' + e.message); }
}
function initAdhoc() {
    const wrap = (name, make) => { const f = window[name]; if (typeof f === 'function' && !f.__adhoc) { const w = make(f); w.__adhoc = true; w.__settle = f.__settle; window[name] = w; } };
    wrap('renderTodaySchedules', (orig) => function () { try { adhocSync(); } catch (e) { /* 무시 */ } return orig.apply(this, arguments); });
    wrap('refreshTimeBasedUI', (orig) => function () { try { adhocSync(); } catch (e) { /* 무시 */ } const r = orig.apply(this, arguments); try { renderAdhocBar(false); } catch (e) { /* 무시 */ } return r; });
    wrap('applyMode', (orig) => function () { const r = orig.apply(this, arguments); try { adhocWatch(); renderAdhocBar(true); } catch (e) { /* 무시 */ } return r; });
    afterAuth(() => { ensureAdhoc(); renderAdhocBar(true); });
}

// ============================================================
// 🛎️ 할 일 모아보기 — 출석 체크 탭 맨 위. 관리자(담당자는 미전달 · 분배금만)가 처리할 것을 건수로 모아 보여주고, 누르면 그 화면으로 이동
// ============================================================
let admTodoSig = null, admTodoUndAt = 0, admTodoBoot = '';
function admTodoLoad() {                                              // 건수에 필요한 기록 구독 (관리자·담당자 기기에서만)
    const who = isAdmin ? 'a' : 'm';
    if (admTodoBoot !== who) {
        admTodoBoot = who;
        ensureListeners(); ensureMyPay();
        if (isAdmin) rbUserAttach();
    }
    if ((!state.undelivLoaded || state.undelivStale || Date.now() - admTodoUndAt > 600000) && !state.undelivLoading && Date.now() - admTodoUndAt > 60000) { admTodoUndAt = Date.now(); loadUndelivered(true); }
}
function admTodoItems() {
    const out = [], add = (ic, t, n, go, ready) => out.push({ ic: ic, t: t, n: n, go: go, ready: ready });
    if (isAdmin) {
        const live = rb.week && rb.inited ? rb.requests.map(r => Object.assign({ _week: rb.week }, r)) : null;
        const all = rbUserAll().filter(r => !live || r._week !== rb.week).concat(live || []), ok = Object.keys(rb.userData).length > 0;
        add('📬', '복구비 확인', all.filter(r => r.status === 'pending').length, 'rb', ok);
        add('💸', '복구비 지급', all.filter(r => r.status === 'approved' && !r.paid).length, 'pay', ok);
        add('🙋', '입찰 신청', pendingBids().length, 'bid', state.storageLoaded);
    }
    add('📭', '미전달', notInStorage().length, 'und', state.undelivLoaded && state.storageLoaded);
    const ppl = new Set();
    state.mypay.list.forEach(r => recipientsOf(r).forEach(x => { if (!x.received && Number(x.amount) > 0) ppl.add(String(x.userId !== undefined && x.userId !== null ? x.userId : x.name)); }));
    add('💰', '분배금 지급', ppl.size, 'recv', state.mypay.loaded && !state.mypay.err);
    return out;
}
function renderAdmTodo() {
    const box = $('adm-todo');
    if (!box || !depsOk()) return;
    if (!canManage()) { if (admTodoSig !== '') { admTodoSig = ''; box.style.display = 'none'; box.innerHTML = ''; } return; }
    admTodoLoad();
    const l = admTodoItems(), sig = JSON.stringify([isAdmin, l.map(x => [x.go, x.n, x.ready])]);
    if (sig === admTodoSig) return;
    admTodoSig = sig;
    const wait = l.some(x => !x.ready), on = l.filter(x => x.ready && x.n > 0);
    box.style.display = '';
    box.innerHTML = `<div class="adm-todo"><div class="t">🛎️ ${isAdmin ? '관리자' : '담당자'} 할 일${wait ? ' <span class="s">확인하는 중…</span>' : ''}</div>${on.length
        ? `<div class="g">${on.map(x => `<button type="button" onclick="Settle.admTodoGo('${x.go}')"><span>${x.ic} ${x.t}</span><b>${x.n}${x.go === 'recv' ? '명' : '건'}</b></button>`).join('')}</div>`
        : (wait ? '' : '<div class="ok">✅ 처리할 일이 없습니다</div>')}</div>`;
}
function admTodoGo(go) {
    const show = (id) => { const e = $(id); if (e && e.scrollIntoView) e.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    if (go === 'rb' || go === 'pay') {
        switchTab('reimb'); rbUserOpen(); showReimbPane('admin');
        if (go === 'pay') { const d = $('rb-acc-open'); if (d) d.open = true; }
        const target = go === 'pay' ? 'rb-acc-open' : 'rb-check-card';
        if (go === 'rb') {                                             // 지금 고른 주에 확인할 것이 없으면, 확인할 신청이 있는 가장 오래된 주를 열어 줌
            const wks = Array.from(new Set(rbUserAll().filter(r => r.status === 'pending').map(r => r._week))).sort();
            if (wks.length && !wks.includes(rb.week)) rbOpenWeekFor(wks[0]);
        }
        setTimeout(() => show(target), 150);
        return;
    }
    switchTab('settle');
    if (go === 'bid') { state.bidAdmin === 'all' && areaOpen('settle-bids-area') || openBidAdmin(); setTimeout(() => show('settle-bids-area'), 150); }
    else if (go === 'und') { setStorageFilter('undelivered'); setTimeout(() => show('settle-storage-filters'), 150); }
    else { showHistory().then(() => show('settle-history-area')); }
}
function initAdmTodo() { afterAuth(() => { renderAdmTodo(); setInterval(() => { try { renderAdmTodo(); } catch (e) { /* 다음에 다시 */ } }, 1500); }); }

// ============================================================
// 🧾 처리 기록 — 돈이 걸린 일과 삭제를 누가 · 언제 · 무엇을 했는지 남김: hunter_config/actionLog/{L시각_난수} = { at, type, text, by, role }
//   · by = 그 기기에 [내 이름]으로 등록된 첫 번째 이름 (관리자 비밀번호를 같이 쓰기 때문에 이름으로 구분)
//   · 기록 저장은 본래 작업이 끝난 뒤 따로 하므로, 기록에 실패해도 낙찰·정산 등은 영향이 없음
// ============================================================
const LOG_N = 100;
function logAct(type, text) {
    try {
        const id = 'L' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const p = db.ref('hunter_config/actionLog/' + id).set({ at: nowIso(), type: String(type), text: String(text).slice(0, 300), by: String(myNameList()[0] || ''), role: isAdmin ? '관리자' : (isMyManager() ? '담당자' : '본인') });
        if (p && p.catch) p.catch(e => { state.logErr = (e && e.message) || '저장 실패'; });
    } catch (e) { /* 기록 실패가 본래 작업을 막지 않게 */ }
}
const LOG_KIND = { award: ['낙찰', '#e67e22'], settle: ['정산', '#16a085'], recv: ['수령', '#27ae60'], rb: ['복구비', '#2980b9'], del: ['삭제', '#c0392b'], undo: ['취소', '#8e44ad'] };
let logKind = '', logRows = null;
async function logLoad() {
    const body = $('log-body');
    if (!body || !isAdmin) return;
    if (!logRows) body.innerHTML = '<p style="color:#95a5a6; text-align:center; padding:14px 0; margin:0;">불러오는 중…</p>';
    try {
        const snap = await db.ref('hunter_config/actionLog').orderByKey().limitToLast(LOG_N).once('value'), l = [];
        snap.forEach(ch => { const v = ch.val(); if (v && v.at) l.push(v); });
        logRows = l.sort((a, b) => String(b.at).localeCompare(String(a.at)));
        logRender();
    } catch (e) { body.innerHTML = '<p style="color:#c0392b; padding:14px 0; margin:0;">처리 기록을 불러오지 못했습니다: ' + esc(e.message) + '</p>'; }
}
function logPick(k) { logKind = k; logRender(); }
function logRender() {
    const body = $('log-body');
    if (!body || !logRows) return;
    const l = logRows.filter(r => !logKind || r.type === logKind), g = groupList(l, r => dayKey(dayObj(r.at)));
    const tab = (k, t) => `<button onclick="Settle.logPick('${k}')" class="st-tab${logKind === k ? ' on' : ''}">${t}</button>`;
    body.innerHTML = `<p style="font-size:0.8rem; color:#7f8c8d; margin:12px 0 8px; line-height:1.55;">낙찰 · 정산 · 수령 · 복구비 처리와 삭제를 누가 언제 했는지 남긴 기록입니다. (최근 ${LOG_N}건) 이름은 그 기기에 <b>[내 이름]</b>으로 등록된 이름이에요.</p>
        ${state.logErr ? '<p style="font-size:0.8rem; color:#c0392b; margin:0 0 8px;">⚠️ 이 기기에서 기록을 저장하지 못했습니다: ' + esc(state.logErr) + '</p>' : ''}
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">${tab('', '전체')}${Object.keys(LOG_KIND).map(k => tab(k, LOG_KIND[k][0])).join('')}${actBtn('🔄 새로고침', 'Settle.logLoad()', '#5D6D7E')}</div>
        ${l.length ? Object.keys(g).sort().reverse().map(d => `<div class="log-d">${dayLab(d)}</div>` + g[d].map(r => { const t = new Date(r.at), kd = LOG_KIND[r.type] || ['기타', '#7f8c8d']; return `<div class="log-r"><span class="tm">${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}</span><span class="tx">${badge(kd[0], kd[1])} ${esc(r.text)}<br><span class="by">${esc(r.by || '이름 미등록')} · ${esc(r.role || '')}</span></span></div>`; }).join('')).join('') : '<p style="color:#95a5a6; text-align:center; padding:14px 0; margin:0;">' + (logKind ? '이 종류의 기록이 없습니다.' : '아직 기록이 없습니다. 지금부터 처리한 것이 여기에 쌓입니다.') + '</p>'}`;
}

// ── 관리 탭: 카드 순서와 묶음 (각 카드가 만들어진 뒤 자리만 옮김) ──
const ADM_GROUPS = [
    ['📅 매주 하는 일', ['acc-schedules']],
    ['👥 명단', ['acc-users', 'acc-support']],
    ['💰 아이템 · 정산', ['acc-items', 'acc-stset', 'acc-dist', 'acc-part', 'acc-backup']],
    ['📊 기록 · 내보내기', ['acc-log', 'acc-export']],
    ['⚙️ 사이트 설정', ['acc-password', 'acc-sound', 'acc-testmode', 'acc-data']]
];
function initAdminLayout() {
    const tab = $('tab-users');
    if (!tab || $('acc-log')) return;
    const mk = (id, title, body, open) => { const e = document.createElement('div'); e.className = 'accordion-card'; e.id = id; e.innerHTML = `<div class="accordion-header" onclick="toggleAccordion('${id}');${open || ''}"><h2>${title}</h2><span class="accordion-arrow">▼</span></div><div class="accordion-body">${body}</div>`; tab.appendChild(e); };
    mk('acc-stset', '🏪 보관함 설정 <span style="display:block; font-size:0.76rem; font-weight:normal; color:#8e44ad; margin-top:2px;">담당자 · 아이템 분류</span>', `<div class="stset"><button type="button" onclick="Settle.openManagers()"><b>👤 담당자 설정</b><span>전달 확인 · 낙찰 · 정산을 맡을 사람</span></button><button type="button" onclick="Settle.openCatSettings()"><b>🏷️ 분류 설정</b><span>아이템 이름으로 종류 · 직업을 나누는 규칙</span></button></div>`);
    mk('acc-log', '🧾 처리 기록 <span style="display:block; font-size:0.76rem; font-weight:normal; color:#8e44ad; margin-top:2px;">누가 · 언제 · 무엇을 처리했나</span>', '<div id="log-body"></div>', "if (document.getElementById('acc-log').classList.contains('open')) Settle.logLoad();");
    const known = new Set();
    ADM_GROUPS.forEach(([t, ids]) => {
        const h = document.createElement('div'); h.className = 'adm-gh'; h.textContent = t; tab.appendChild(h);
        ids.forEach(id => { const e = $(id); if (e) { tab.appendChild(e); known.add(id); } });
    });
    Array.from(tab.querySelectorAll(':scope > .accordion-card')).forEach(e => { if (!known.has(e.id)) tab.appendChild(e); });      // 목록에 없는 카드는 맨 아래에 그대로
}

// ============================================================
// 바깥(inline onclick 등)에 노출하는 함수 — 이 목록 밖의 것은 모두 내부 전용
// ============================================================
window.Settle = {
    onOpen, onModeChange, showPane, showReimbPane, closeModal,
    onDropTargetChange, refreshDropBox: () => syncDropBox(true), onVariantChange, openVariants, addVariantRow, removeVariantRow, saveVariants, resetVariants, onItemSelect, addDrop, toggleDelivered, deleteDrop, confirmDelivery, deleteUndelivered, reloadUndelivered, adminOnBossChange, adminAddItems, adminDeleteItem, adminMoveSlot, adminDeleteSlot,
    setStorageFilter, setStorageServer, openAuction, confirmAuction, unsell, deleteStorage,
    openManagers, filterManagerRows, saveManagers,
    openCalc, closeCalc, openBackupSettings, saveBackupSettings, clearBackupSettings, backupNowRequest, toggleBidSel, clearBidSel, openBidModal, bidCharChange, submitBids, cancelMyBid, openBidAdmin, closeBidAdmin, confirmBid, deleteBid, partBossAll, partToggleBoss, openPartAdmin, guideRetry, supRowChange, supBulk, openDist, distRecalc, openDistSettings, distDemo, saveDistSettings, resetDistSettings, savePartSettings, resetPartSettings, partRefresh, adminSetPrice, adminSetTag, setStQuery, setStCat, setStSort, toggleCatPanel, moreStorage, clearStFilters, openCatSettings, catRowCount, catAddRow, catDelRow, saveCatSettings, resetCatSettings, toggleRecipient, setCalcMode, setSupportPct, openSupportAdmin, supDirty, supReset, distSetMonth, distSetCustom, distPickPeriod, statsSetWeek, statsApplyPeriod, rbLoadOpenAll, rbOpenWeekFor, monthWeeks, monthDone, defaultDistMonth, saveSupportTeam, filterSupportRows, setRatio, setFixed, fillRatioByHeadcount, setRecipientsAll, setRecipientsServer, saveSettlement,
    showHistory, hideHistory, toggleReceived, histFilter, cancelSettlement,
statsPeriodRange: () => (isAdmin && state.statsPeriod) ? { from: state.statsPeriod.from, to: state.statsPeriod.to } : null,
    _rbTest: { get rb() { return rb; }, rbParseShot, rbMergeReads, rbRenderShots },   // 점검용 (화면에서는 쓰지 않음)
    rbLoadWeek, rbUserOpen, rbSubmitState: rbRenderSubmitState, rbTransferInput: rbRenderTransferPreview, rbExtra, rbSaveExtra, pastCardToggle, pastPick, accumMode, accumToggle, setStGroup, stGroupToggle, histToggle, histFinToggle, todoSearch, todoUndo, receivePerson, receiveAll, openSettlement,
    admTodoGo, logAct, logLoad, logPick,
    auRef, auUse, bidCardTap, calcToggle, historyToggle, bidAdminToggle, bidUse, bidSum, setBidSort,
    rbHandleFiles, rbGrpToggle, rbRowToggle, rbShotKind, rbShotCount, rbShotCount2, rbRemoveShot, rbSubmit, rbShowImages, rbOpenImage, rbSaveEdit, rbUnconfirm,
    adhocForm, adhocToggleForm, adhocCreate, adhocReview, adhocClose, adhocExtend, adhocSetStats, adhocDelete,
    rbRankSet, rbRankNoReq, rbRankLoad, rbPersonPick,     rbApprove, rbReject, rbEdit, rbTogglePaid, rbPayUser, rbDelete, rbDeleteImages, rbSetPrices, rbSavePrices
};

initDropBox();   // 출석 탭의 드랍 칸 시작
initAdminItems(); // 관리 탭의 [보스 아이템 설정] 편집기
initUserReimb();  // 사용자용 [복구비] 탭
initMyAtt();      // 출석 탭의 [내 출석]
initBackupAdmin(); // 관리 탭의 [아이템/정산 구글 백업]
initPartAdmin();   // 관리 탭의 [📊 출석률 설정] 카드
initDistAdmin();   // 관리 탭의 [💰 분배 비율] 카드
initSupportAdmin(); // 관리 탭의 [🤝 지원조 명단 관리] 카드 (길드원 명단 관리 바로 아래)
initPartToggle();  // 출석 탭 [출석하기]와 [내 출석] 사이의 "이 스케줄을 출석률에 포함" 체크 칸 (관리자)
initGuide();       // 하단 메뉴 [사이트이용법] 탭
initAdhoc();       // 출석 탭 맨 위 [🚨 임시 출석 체크] (관리자)
initTeamRules();   // 지원조 규칙 + 통계 통일
initAdminLayout(); // 관리 탭 카드 묶기 + [🏪 보관함 설정] · [🧾 처리 기록]
initAdmTodo();     // 출석 탭 맨 위 [🛎️ 관리자 할 일]
initStatsWeek();     // 통계 탭: 이번 주 + 지난 3주 선택
initRename();      // 관리 탭 길드원 수정 창: 관리자 전용 이름 변경 + 기기의 [내 이름] 자동 이전
updateNav();      // 정산 메뉴는 관리자·담당자에게만
})();
