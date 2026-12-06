// 급여 계산 (‘급여 정보’ 권한자 전용 — 기본: 최고관리자)
//  엑셀 ‘통합 급여 계산’ 양식을 웹으로 옮김. 달마다 직원별로 학생 수·time·기타 항목을 넣으면 인센티브·총급여·4대보험 적용금액을 계산한다.
//  저장: payrollMonths/{YYYY-MM} 문서 하나 (rows.{사번} = 그 직원의 그 달 계산). 고치면 잠시 뒤 저절로 저장된다.
//  새 달은 지난달 행(규칙·매달 항목)을 이어받고, 지난달이 없으면 직원 상세의 급여 정보(기본급·인센티브 기준·금액·추가급여)로 시작한다.
import { db } from "./firebase.js";
import { doc, getDoc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { $, state, esc, toast, errMsg, audit, orgName } from "./core.js";
import { today } from "./dates.js";
import { num } from "./payroll-calc.js";
import { corpName } from "./company.js";
import { PAY_MODES, calcRow, incFormula, seedRow } from "./payrun-calc.js";

const W = (v) => Math.round(num(v)).toLocaleString("ko-KR");
const ymAdd = (ym, d) => { const [y, m] = ym.split("-").map(Number), t = new Date(y, m - 1 + d, 1); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}`; };
const ymLabel = (ym) => `${ym.slice(0, 4)}년 ${Number(ym.slice(5))}월`;
const ref = (ym) => doc(db, "payrollMonths", ym);
const P = {
  ym: ymAdd(today().slice(0, 7), -1),   // 급여는 보통 지난달 것을 계산한다
  org: "", open: "", rows: null, prev: null, comps: new Map(), loading: false, dirty: new Set(), timer: 0, saving: false, err: "", savedAt: 0,
};
const branches = () => state.orgs.filter((o) => o.type !== "hq" && o.active !== false);
const empOf = (id) => state.employees.find((e) => e.id === id);
const orgOf = (r, id) => r?.org || empOf(id)?.orgId || "";

async function loadComp(id) {
  if (P.comps.has(id)) return P.comps.get(id);
  let c = {}; try { const d = await getDoc(doc(db, "employees", id, "private", "compensation")); if (d.exists()) c = d.data(); } catch (e) { console.warn("급여 정보", id, e.code || e); }
  P.comps.set(id, c); return c;
}

// 그 달에 보여 줄 직원: 저장된 행 + 재직·휴직 직원 (퇴직자는 그 달 행이 있을 때만)
function rowIds() {
  const ids = new Set(Object.keys(P.rows || {}));
  for (const e of state.employees) if (e.status !== "resigned") ids.add(e.id);
  return [...ids].filter((id) => P.rows[id] || empOf(id));
}

async function loadMonth() {
  P.loading = true; P.err = ""; P.rows = null; P.open = ""; draw();
  try {
    const [cur, prev] = await Promise.all([getDoc(ref(P.ym)), getDoc(ref(ymAdd(P.ym, -1)))]);
    P.rows = { ...(cur.exists() ? cur.data().rows || {} : {}) }; P.prev = prev.exists() ? prev.data().rows || {} : {};
    P.savedAt = cur.exists() ? cur.data().updatedAt?.toMillis?.() || 0 : 0;
    // 아직 행이 없는 직원은 지난달 → 급여 정보 순으로 채운다 (저장은 고칠 때)
    const need = rowIds().filter((id) => !P.rows[id]);
    for (let k = 0; k < need.length; k += 8) await Promise.all(need.slice(k, k + 8).map(async (id) => {
      const e = empOf(id); P.rows[id] = { ...seedRow(e, P.prev[id] ? {} : await loadComp(id), P.prev[id] || null), _new: true };
    }));
    audit("payroll_view", { detail: ymLabel(P.ym) });
  } catch (e) { console.error(e); P.err = errMsg(e); }
  P.loading = false; draw();
}

function queueSave(id) {
  P.dirty.add(id); P.rows[id]._new = false;
  clearTimeout(P.timer); P.timer = setTimeout(saveNow, 900); drawStatus();
}
async function saveNow() {
  if (!P.dirty.size || P.saving) return;
  const ids = [...P.dirty]; P.dirty.clear(); P.saving = true; drawStatus();
  const rows = {}; for (const id of ids) { const { _new, ...r } = P.rows[id]; rows[id] = { ...r, calc: calcRow(r).total }; }
  try {
    await setDoc(ref(P.ym), { ym: P.ym, rows, updatedAt: serverTimestamp(), updatedBy: state.user?.email || "" }, { merge: true });
    P.savedAt = Date.now(); audit("payroll_save", { detail: `${ymLabel(P.ym)} ${ids.map((id) => P.rows[id]?.name || id).join(", ")}` });
  } catch (e) { console.error(e); ids.forEach((id) => P.dirty.add(id)); toast("저장하지 못했습니다: " + errMsg(e), true); }
  P.saving = false; drawStatus();
  if (P.dirty.size) { clearTimeout(P.timer); P.timer = setTimeout(saveNow, 900); }
}
window.addEventListener("beforeunload", (ev) => { if (P.dirty.size || P.saving) { ev.preventDefault(); ev.returnValue = ""; } });

function drawStatus() {
  const el = $("prStatus"); if (!el) return;
  el.textContent = P.saving ? "저장 중…" : P.dirty.size ? "고친 내용 저장 대기" : P.savedAt ? `저장됨 ${new Date(P.savedAt).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })}` : "";
}

// ---------- 화면 ----------
export function renderPayrun() { if (P.rows === null && !P.loading) loadMonth(); else draw(); }

function visibleIds() {
  const ids = rowIds().filter((id) => !P.org || orgOf(P.rows[id], id) === P.org);
  const bi = (id) => branches().findIndex((o) => o.id === orgOf(P.rows[id], id));
  return ids.sort((a, b) => bi(a) - bi(b) || (P.rows[a].skip - P.rows[b].skip) || a.localeCompare(b));
}

function draw() {
  const root = $("payrunRoot"); if (!root) return;
  const head = `<div class="pr-bar">
      <div class="pr-month"><button class="btn btn-secondary btn-sm" data-pr="prev" aria-label="이전 달">◀</button><b>${ymLabel(P.ym)}</b><button class="btn btn-secondary btn-sm" data-pr="next" aria-label="다음 달">▶</button></div>
      <div class="subtabs pr-orgs">${[["", "전체"], ...branches().map((o) => [o.id, o.name])].map(([id, l]) => `<button class="subtab ${P.org === id ? "active" : ""}" data-pr-org="${esc(id)}">${esc(l)}</button>`).join("")}</div>
      <span class="sub" id="prStatus"></span>
      <button class="btn btn-secondary" data-pr="xlsx" ${P.rows ? "" : "disabled"}>엑셀 받기</button></div>`;
  if (P.loading || P.rows === null) { root.innerHTML = head + `<div class="card"><div class="msg">${P.err ? `불러오지 못했습니다: ${esc(P.err)}` : "불러오는 중… (직원마다 급여 정보를 한 번씩 읽어요)"}</div></div>`; bind(root); return; }
  const ids = visibleIds(), C = Object.fromEntries(ids.map((id) => [id, calcRow(P.rows[id])]));
  const live = ids.filter((id) => !P.rows[id].skip);
  const sum = (k) => live.reduce((s, id) => s + C[id][k], 0);
  // 원별 합계 (다른 원으로 나눈 금액은 그 원에)
  const byOrg = new Map();
  for (const id of live) { const c = C[id], o = orgOf(P.rows[id], id); byOrg.set(o, (byOrg.get(o) || 0) + c.own); for (const s of c.split) byOrg.set(s.org, (byOrg.get(s.org) || 0) + num(s.a)); }
  // 법인은 원마다 그 원 직원들이 가장 많이 속한 법인 (평촌원 = 피크코퍼레이션, 반포·대치 = 제이드에듀)
  const corpOfOrg = (o) => { const cnt = new Map(); for (const e of state.employees) if (e.orgId === o && e.corp) cnt.set(e.corp, (cnt.get(e.corp) || 0) + 1); return [...cnt].sort((a, b) => b[1] - a[1])[0]?.[0] || ""; };
  const byCorp = new Map(); for (const [o, v] of byOrg) { const cp = corpName(corpOfOrg(o)) || "법인 미지정"; byCorp.set(cp, (byCorp.get(cp) || 0) + v); }
  const has33 = live.some((id) => C[id].insFixed);
  const rowHTML = (id) => {
    const r = P.rows[id], c = C[id], e = empOf(id), open = P.open === id;
    return `<tr class="click ${open ? "pr-open" : ""} ${r.skip ? "pr-skip" : ""}" data-pr-row="${esc(id)}">
      <td><b>${esc(r.name || e?.name || id)}</b> <span class="sub">${esc(r.pos || e?.position || "")}</span>${r._new ? ` <span class="badge o-hq" title="아직 저장 안 함 — 고치면 저장돼요">새로</span>` : ""}${r.skip ? ` <span class="badge s-resigned">이번 달 제외</span>` : ""}</td>
      <td class="sub">${esc(orgName(orgOf(r, id)))}</td><td class="sub">${esc(PAY_MODES[c.mode])}</td>
      <td class="num">${W(c.base)}</td><td class="num">${W(c.inc)}</td><td class="num">${W(c.sample)}</td><td class="num">${W(c.extraSum)}</td>
      <td class="num strong">${W(c.total)}</td><td class="num">${W(c.insured)}</td>${has33 ? `<td class="num">${c.rest33 ? W(c.rest33) : ""}</td>` : ""}</tr>
      ${open ? `<tr class="pr-edit-row"><td colspan="${has33 ? 10 : 9}">${editorHTML(id)}</td></tr>` : ""}`;
  };
  root.innerHTML = head + `<div class="card flush"><div class="tbl-wrap"><table class="tbl pr-tbl">
    <thead><tr><th>직원</th><th>원</th><th>계산 방식</th><th class="num">기본급</th><th class="num">인센티브</th><th class="num">샘플</th><th class="num">기타</th><th class="num">총급여</th><th class="num">4대보험 적용</th>${has33 ? `<th class="num">3.3%</th>` : ""}</tr></thead>
    <tbody>${ids.map(rowHTML).join("") || `<tr><td colspan="9" class="sub">직원이 없습니다.</td></tr>`}</tbody>
    <tfoot><tr><td colspan="3">합계 (${live.length}명)</td><td class="num">${W(sum("base"))}</td><td class="num">${W(sum("inc"))}</td><td class="num">${W(sum("sample"))}</td><td class="num">${W(sum("extraSum"))}</td><td class="num">${W(sum("total"))}</td><td class="num">${W(sum("insured"))}</td>${has33 ? `<td class="num">${W(sum("rest33"))}</td>` : ""}</tr></tfoot>
    </table></div></div>
    <div class="pr-sums">${[...byOrg].sort((a, b) => b[1] - a[1]).map(([o, v]) => `<div class="kpi"><div class="label">${esc(orgName(o))}</div><div class="value">${W(v)}</div></div>`).join("")}
      ${[...byCorp].map(([cp, v]) => `<div class="kpi accent"><div class="label">${esc(cp)}</div><div class="value">${W(v)}</div></div>`).join("")}</div>
    <p class="sub">줄을 누르면 엑셀 양식처럼 학생 수·time·기타 항목을 넣는 칸이 열려요. 고치면 잠시 뒤 저절로 저장돼요. 원별 합계는 ‘원별 나눔’에 적은 금액을 그 원으로 옮겨서 더해요.</p>`;
  bind(root); drawStatus();
}

function editorHTML(id) {
  const r = P.rows[id], c = calcRow(r), fm = incFormula(r), n = r.n || {}, t = r.t || {};
  const inp = (path, v, extra = "") => `<input class="input pr-in" data-f="${path}" value="${esc(v ?? "")}" inputmode="numeric" ${extra}>`;
  const txt = (path, v, extra = "") => `<input class="input" data-f="${path}" value="${esc(v ?? "")}" ${extra}>`;
  const thrTxt = c.mode === "inc" ? `총인원 (총원 − ${num(r.thr)} − 신규)` : c.mode === "head" ? "인원 (총원 − 신규)" : "";
  const otherOrgs = branches().filter((o) => o.id !== orgOf(r, id));
  return `<div class="pr-edit">
    <div class="pr-col">
      <h3>계산 방식</h3>
      <div class="pr-grid">
        <label class="field"><span>방식</span><select class="input" data-f="mode">${Object.entries(PAY_MODES).map(([k, l]) => `<option value="${k}" ${c.mode === k ? "selected" : ""}>${l}</option>`).join("")}</select></label>
        ${c.mode !== "head" ? `<label class="field"><span>기본급</span>${inp("base", r.base)}</label>` : ""}
        ${c.mode === "inc" ? `<label class="field"><span>기준 인원</span>${inp("thr", r.thr)}</label>` : ""}
        ${c.mode !== "fixed" ? `<label class="field"><span>${c.mode === "head" ? "1명당 금액" : "인센티브 1명당"}</span>${inp("unit", r.unit)}</label>
        <label class="field"><span>time 1회 금액</span>${inp("tunit", r.tunit, `placeholder="${W(num(r.unit) / 4)} (1명당 ÷ 4)"`)}</label>` : ""}
        <label class="field"><span>샘플 1회 금액</span>${inp("sunit", r.sunit)}</label>
      </div>
      <h3>학생 수</h3>
      <div class="pr-grid">
        <label class="field"><span>총인원</span>${inp("n.tot", n.tot)}</label><label class="field"><span>신규생</span>${inp("n.new", n.new)}</label>
        <label class="field"><span>휴원생</span>${inp("n.rest", n.rest)}</label><label class="field"><span>샘플수업 (횟수)</span>${inp("n.smp", n.smp)}</label>
      </div>
      ${c.mode !== "fixed" ? `<h3>인센티브 상세 (time)</h3>
      <div class="pr-grid">
        <label class="field"><span>신규 명단 (추가)</span>${inp("t.new", t.new)}</label><label class="field"><span>휴원생 명단 (추가)</span>${inp("t.rest", t.rest)}</label>
        <label class="field"><span>이동나간 명단 (추가)</span>${inp("t.out", t.out)}</label><label class="field"><span>연장·휴원 후 등록·이동해온 (제외)</span>${inp("t.ex", t.ex)}</label>
      </div>
      <div class="pr-formula">${thrTxt ? `<div>${esc(thrTxt)} = <b>${c.mode === "head" ? c.headN : c.incN}명</b> · 추가 time <b>${c.plus}</b> · 제외 time <b>${c.minus}</b></div>` : ""}
        ${fm.base ? `<div>기본급 = ${esc(fm.base)} = <b>${W(c.base)}</b></div>` : ""}
        <div>인센티브 = ${esc(fm.inc)} = <b>${W(c.inc)}</b></div>${c.sample ? `<div>샘플수업 = ${num(n.smp)} × ${W(c.sunit)} = <b>${W(c.sample)}</b></div>` : ""}</div>` : ""}
    </div>
    <div class="pr-col">
      <h3>기타 항목 <span class="sub">상여금·추가근무·성과급·품위유지비·특강비·튜터링·자기계발비 등</span></h3>
      <table class="pr-ex"><thead><tr><th>항목</th><th class="num">금액</th><th title="다음 달에도 같은 금액">매달</th><th title="4대보험 적용금액에서 뺌 (예: 자기계발비)">4대보험 제외</th><th></th></tr></thead><tbody>
        ${(r.ex || []).map((x, i) => `<tr><td>${txt(`ex.${i}.l`, x.l, `placeholder="항목"`)}</td><td>${inp(`ex.${i}.a`, x.a)}</td>
          <td class="c"><input type="checkbox" data-f="ex.${i}.m" ${x.m ? "checked" : ""}></td><td class="c"><input type="checkbox" data-f="ex.${i}.ni" ${x.ni ? "checked" : ""}></td>
          <td><button class="btn btn-ghost btn-sm" data-pr="ex-del" data-i="${i}" aria-label="삭제">✕</button></td></tr>`).join("")}
      </tbody></table>
      <div class="pr-actions"><button class="btn btn-secondary btn-sm" data-pr="ex-add">+ 항목 추가</button>
        <button class="btn btn-secondary btn-sm" data-pr="xday">+ 추가 근무일 계산</button></div>
      <div class="pr-xday hidden" id="prXday">
        <p class="sub">휴일에 하루 더 일한 날: 기본급 ÷ 4.345 × (그날 근무시간 ÷ 주 근무시간) + 인센티브 ÷ 4.345 × (그날 수업시간 ÷ 주 수업시간)</p>
        <div class="pr-grid">
          <label class="field"><span>그날 근무시간</span><input class="input pr-in" id="xdH" value="8.2"></label><label class="field"><span>주 근무시간</span><input class="input pr-in" id="xdHW" value="40"></label>
          <label class="field"><span>그날 수업시간</span><input class="input pr-in" id="xdC" value="3"></label><label class="field"><span>주 수업시간</span><input class="input pr-in" id="xdCW" value="16"></label>
          <label class="field"><span>일수</span><input class="input pr-in" id="xdN" value="1"></label>
        </div>
        <div class="pr-actions"><span id="xdOut" class="sub"></span><button class="btn btn-primary btn-sm" data-pr="xday-add">기타 항목에 넣기</button></div>
      </div>
      <h3>4대보험 · 원별 나눔</h3>
      <div class="pr-grid">
        <label class="field"><span>4대보험 적용금액 (비우면 자동)</span>${inp("ins", r.ins, `placeholder="${W(c.total - c.noIns)}"`)}</label>
        <label class="chk pr-chk"><input type="checkbox" data-f="insKeep" ${r.insKeep ? "checked" : ""}> 다음 달에도 같은 금액</label>
      </div>
      ${c.insFixed ? `<p class="sub">4대보험 ${W(c.insured)} · 나머지 3.3% ${W(c.rest33)}</p>` : ""}
      ${otherOrgs.length ? `<div class="pr-grid">${otherOrgs.map((o) => { const i = (r.split || []).findIndex((s) => s.org === o.id), s = (r.split || [])[i] || {};
        return `<label class="field"><span>${esc(o.name)}으로 나눌 금액</span><input class="input pr-in" data-split="${esc(o.id)}" value="${esc(s.a ?? "")}" inputmode="numeric"></label>`; }).join("")}
        <label class="field"><span>${esc(orgName(orgOf(r, id)))} 몫</span><input class="input" value="${W(c.own)}" disabled></label></div>` : ""}
      <h3>메모</h3>
      <textarea class="input" rows="2" data-f="memo" placeholder="명단·특이사항">${esc(r.memo || "")}</textarea>
      <div class="pr-actions"><label class="chk"><input type="checkbox" data-f="skip" ${r.skip ? "checked" : ""}> 이번 달 급여 계산에서 제외</label>
        <button class="btn btn-secondary btn-sm" data-pr="reseed">급여 정보로 다시 채우기</button></div>
      <div class="pr-total">총급여 <b>${W(c.total)}</b>원 <span class="sub">기본급 ${W(c.base)} + 인센티브 ${W(c.inc)} + 샘플 ${W(c.sample)} + 기타 ${W(c.extraSum)}</span></div>
    </div></div>`;
}

function setPath(o, path, v) { const k = path.split("."); let x = o; for (let i = 0; i < k.length - 1; i++) x = x[k[i]] ??= /^\d+$/.test(k[i + 1]) ? [] : {}; x[k.at(-1)] = v; }

function refreshOpen() {   // 입력 중인 칸을 잃지 않게: 편집칸은 그대로 두고 숫자만 다시 그림
  const a = document.activeElement, key = a?.dataset?.f || (a?.dataset?.split ? "split:" + a.dataset.split : a?.id), pos = a?.selectionStart;
  draw();
  if (!key) return;
  const el = key.startsWith("split:") ? document.querySelector(`[data-split="${key.slice(6)}"]`) : document.querySelector(`[data-f="${key}"]`) || $(key);
  if (el) { el.focus(); try { if (pos != null) el.setSelectionRange(pos, pos); } catch {} }
}

function bind(root) {
  root.onclick = async (ev) => {
    const b = ev.target.closest("[data-pr],[data-pr-org],[data-pr-row]");
    if (!b) return;
    if (b.dataset.prOrg != null) { P.org = b.dataset.prOrg; draw(); return; }
    if (b.dataset.prRow != null) { if (ev.target.closest(".pr-edit")) return; P.open = P.open === b.dataset.prRow ? "" : b.dataset.prRow; draw(); return; }
    const a = b.dataset.pr, id = P.open, r = P.rows?.[id];
    if (a === "prev" || a === "next") { await saveNow(); P.ym = ymAdd(P.ym, a === "prev" ? -1 : 1); loadMonth(); }
    else if (a === "xlsx") exportXlsx();
    else if (a === "ex-add" && r) { (r.ex ||= []).push({ l: "", a: "", m: false, ni: false }); queueSave(id); draw(); document.querySelector(`[data-f="ex.${r.ex.length - 1}.l"]`)?.focus(); }
    else if (a === "ex-del" && r) { r.ex.splice(+b.dataset.i, 1); queueSave(id); draw(); }
    else if (a === "xday") { $("prXday").classList.toggle("hidden"); xdayCalc(); }
    else if (a === "xday-add" && r) { const v = xdayCalc(); if (!v) return; (r.ex ||= []).push({ l: `추가 근무 (${$("xdN").value}일)`, a: v, m: false, ni: false }); queueSave(id); draw(); }
    else if (a === "reseed" && r) {
      if (!confirm("직원 상세의 급여 정보(기본급·인센티브 기준·금액·추가급여)로 계산 방식과 기타 항목을 다시 채울까요? 학생 수·time·메모는 그대로 둡니다.")) return;
      P.comps.delete(id); const s = seedRow(empOf(id) || r, await loadComp(id), null);
      Object.assign(r, { mode: s.mode, base: s.base, thr: s.thr, unit: s.unit, tunit: s.tunit, sunit: s.sunit, ex: s.ex }); queueSave(id); draw();
    }
  };
  root.oninput = (ev) => {
    const el = ev.target, id = P.open, r = P.rows?.[id]; if (!r) return;
    if (el.id?.startsWith("xd")) { xdayCalc(); return; }
    if (el.dataset.split) {
      const v = el.value.replace(/[^\d.-]/g, ""); r.split ||= []; const s = r.split.find((x) => x.org === el.dataset.split);
      if (s) s.a = v; else r.split.push({ org: el.dataset.split, a: v, keep: false });
      queueSave(id); refreshOpen(); return;
    }
    const f = el.dataset.f; if (!f) return;
    let v = el.type === "checkbox" ? el.checked : el.value;
    if (el.classList.contains("pr-in")) v = String(v).replace(/[^\d.-]/g, "");
    setPath(r, f, v); queueSave(id);
    if (el.tagName === "SELECT" || el.type === "checkbox") draw(); else if (el.tagName !== "TEXTAREA" && !/\.l$/.test(f)) refreshOpen();
  };
  root.onchange = root.oninput;
}

function xdayCalc() {
  const r = P.rows?.[P.open], out = $("xdOut"); if (!r || !out) return 0;
  const c = calcRow(r), g = (k) => num($(k)?.value);
  const per = (g("xdHW") ? c.base / 4.345 * (g("xdH") / g("xdHW")) : 0) + (g("xdCW") ? c.inc / 4.345 * (g("xdC") / g("xdCW")) : 0);
  const v = Math.round(per * (g("xdN") || 1));
  out.textContent = `하루 ${W(per)}원 × ${g("xdN") || 1}일 = ${W(v)}원`;
  return v;
}

// ---------- 엑셀: 첫 시트 요약 + 직원마다 시트 하나 (지금 쓰는 양식 모양) ----------
let sheetJs = null;
const loadX = () => globalThis.XLSX ? Promise.resolve(globalThis.XLSX) : (sheetJs ||= new Promise((ok, no) => {
  const s = document.createElement("script"); s.src = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
  s.onload = () => ok(globalThis.XLSX); s.onerror = () => { sheetJs = null; no(new Error("엑셀 도구를 불러오지 못했습니다")); }; document.head.appendChild(s);
}));
async function exportXlsx() {
  try {
    await saveNow();
    const X = await loadX(), wb = X.utils.book_new(), ids = visibleIds().filter((id) => !P.rows[id].skip), mo = `${ymLabel(P.ym).replace(" ", "")}`;
    const sum = [["원", "이름", "직책", "계산 방식", "기본급", "인센티브", "샘플수업", "기타", "총급여", "4대보험 적용금액", "3.3%", "메모"]];
    for (const id of ids) { const r = P.rows[id], c = calcRow(r); sum.push([orgName(orgOf(r, id)), r.name, r.pos, PAY_MODES[c.mode], c.base, c.inc, c.sample, c.extraSum, c.total, c.insured, c.rest33 || "", r.memo || ""]); }
    const tot = (i) => sum.slice(1).reduce((s, x) => s + (num(x[i]) || 0), 0);
    sum.push(["합계", "", "", "", tot(4), tot(5), tot(6), tot(7), tot(8), tot(9), tot(10), ""]);
    const ws0 = X.utils.aoa_to_sheet(sum); ws0["!cols"] = [10, 10, 8, 16, 12, 12, 10, 10, 12, 14, 10, 30].map((wch) => ({ wch }));
    X.utils.book_append_sheet(wb, ws0, "요약");
    const used = new Set(["요약"]);
    for (const id of ids) {
      const r = P.rows[id], c = calcRow(r), fm = incFormula(r), n = r.n || {}, t = r.t || {};
      const A = [[`${r.name}_${r.pos || ""}_${mo}`], [1, "총인원", num(n.tot)], [2, "신규생", num(n.new)], [3, "휴원생", num(n.rest)], [4, "샘플수업", num(n.smp)], ["급여 상세 내역"]];
      const items = [[c.mode === "head" ? "총급여(인원제)" : "기본급", c.base], ["인센티브", c.inc], ["샘플수업", c.sample], ...(r.ex || []).filter((x) => x.l || num(x.a)).map((x) => [x.l + (x.ni ? " (4대보험 제외)" : ""), num(x.a)])];
      items.forEach((x, i) => A.push([i + 1, ...x]));
      A.push(["", "총급여", c.total], ["", "4대보험 적용금액", c.insured]); if (c.rest33) A.push(["", "3.3% 금액", c.rest33]);
      for (const s of c.split) A.push(["", `${orgName(s.org)} 몫`, num(s.a)]);
      if (c.split.length) A.push(["", `${orgName(orgOf(r, id))} 몫`, c.own]);
      if (c.mode !== "fixed") A.push([], ["인센티브 상세내역"], [1, c.mode === "inc" ? `총인원 (총원-${num(r.thr)}-신규)` : "인원 (총원-신규)", c.mode === "inc" ? c.incN : c.headN],
        [2, "추가 time", c.plus], [3, "제외 time", c.minus], ["", `인센티브 계산: ${fm.inc}`],
        ["", "신규 명단 - 추가", num(t.new)], ["", "휴원생 명단 - 추가", num(t.rest)], ["", "이동나간 명단 - 추가", num(t.out)], ["", "연장 / 휴원 후 등록 / 이동해온 명단 (제외)", num(t.ex)]);
      if (r.memo) A.push([], ["메모", r.memo]);
      const ws = X.utils.aoa_to_sheet(A); ws["!cols"] = [{ wch: 6 }, { wch: 30 }, { wch: 14 }];
      let nm = `${orgName(orgOf(r, id)).slice(0, 1)}${r.name || id}`.replace(/[\\/?*[\]:]/g, "").slice(0, 31); while (used.has(nm)) nm = nm.slice(0, 29) + "_" + used.size;
      used.add(nm); X.utils.book_append_sheet(wb, ws, nm);
    }
    X.writeFile(wb, `${P.ym.slice(2, 4)}년_${Number(P.ym.slice(5))}월_급여계산${P.org ? "_" + orgName(P.org) : ""}.xlsx`);
    audit("export", { detail: `${ymLabel(P.ym)} 급여 계산 엑셀` });
  } catch (e) { console.error(e); toast(errMsg(e), true); }
}
