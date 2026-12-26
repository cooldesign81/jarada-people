// 직원 상세 화면: 기본/지점, 주민등록번호, 개인정보, 급여(최고관리자), 서류 업로드, 증명서 발급
import { db, storage, auth } from "./firebase.js";
import {
  collection, doc, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc, query, where, runTransaction, serverTimestamp, Timestamp, deleteField
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import {
  ref, uploadBytes, listAll, getMetadata, getDownloadURL, deleteObject
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-storage.js";
import {
  $, state, can, isSuper, isHR, isAdmin, canManage, esc, toast, errMsg, orgNames, orgName,
  statusBadge, levelBadge, toEmp, todayStr, renderOrgChecks, readOrgChecks, syncRoles, audit, tsMillis, revokeLinkRoles
} from "./core.js";
import { PERSONAL_FIELDS, COMP_FIELDS, PUBLIC_DOCS, SECRET_DOCS } from "./schema.js";
import { mountEmployeeSlips } from "./payslips.js";
import { mountContracts, mountMySignatures, countPendingSign } from "./contracts.js";
import { requirePayPassword } from "./paylock.js";
import { birthFromRrn } from "./rrn.js";
import { openPayslip, openContract, bindPayroll, severanceLine } from "./payroll.js";
import { mountRecords, initRecords, addAssignments, compHistoryHtml, addCompHistory } from "./records.js";
import { STAMP_IMAGES, COMPANY_INFO, corpName } from "./company.js";

// 서류/파일 규칙 — storage.rules 와 반드시 같이 바꿀 것
const PUB_KEYS = PUBLIC_DOCS.map((d) => d.key);
const SEC_KEYS = SECRET_DOCS.map((d) => d.key);

let ctx = { openEdit: () => {}, reload: async () => {}, rerender: () => {} };
export function initDetail(c) { ctx = { ...ctx, ...c }; }

const cur = {
  id: "", emp: null, pi: {}, flags: {}, front: "", back: "", comp: {}, severance: [],
  files: { pub: [], sec: [] }, filesLoaded: false, unlock: null,
  token: 0, // 비동기 로딩 중 다른 직원으로 이동했는지 구분
};

// ---------- 권한 ----------
const isOwnPage = () => !!cur.emp && state.role?.employeeId === cur.id;
const mgrView   = () => canManage() && !state.selfMode;      // 관리 버튼 표시
const canSeeBack = () => can("rrnBack");
const backOff = () => state.settings?.rrnBackEnabled === false;     // 설정에서 뒷자리 수집을 껐는지
const canSeeFront = () => isOwnPage() || canManage();
const canViewKey = (key) => (PUB_KEYS.includes(key) ? (isHR() || isAdmin()) : can("secDocs"));
// 본인 페이지(내 정보)에서는 서류를 ‘내 서류’ 메뉴로 뺀다. 다른 직원 상세와 등록 링크 화면에서는 그대로 둔다
// 개인정보 잠금 (firestore.rules 와 같은 기준): 날짜 칸은 최고관리자만 입력, 주소·계좌·보호자는 자유롭게 저장,
// 주민번호는 직원 본인이 한 번 저장하면 잠기고 최고관리자가 ‘수정 허용’(private/piUnlock, 기한 있음)을 열어 준 동안만 다시 쓸 수 있다.
const unlockMs = () => { const t = cur.unlock?.until; return t?.toMillis ? t.toMillis() : (t?.seconds ? t.seconds * 1000 : 0); };
const piOpen = () => unlockMs() > Date.now();
const selfEditor = () => state.selfMode || (isOwnPage() && !canManage());   // 규칙상 ‘본인으로서’ 쓰는 사람(관리자는 해당 없음)
const PI_DATE_KEYS = ["eduStartDate", "workStartDate", "insuranceRegDate", "resignDate"];   // 날짜는 회사 기록
const piFieldLocked = (k) => PI_DATE_KEYS.includes(k) && !isSuper();   // 날짜 칸은 최고관리자만 입력한다. 주소·계좌·보호자 정보는 자유롭게
const frontLocked = () => selfEditor() && !piOpen() && !!(cur.flags.residentFront || cur.front);
const backLocked = () => selfEditor() && !piOpen() && !!cur.flags.residentBack;
const fmtUntil = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}월 ${d.getDate()}일 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const docsInDetail = () => state.selfMode || !isOwnPage();
const canUploadKey = (key) => isOwnPage() || (PUB_KEYS.includes(key) ? (isHR() || isAdmin()) : can("secDocs"));

// ---------- 유틸 ----------
const get = async (...path) => {
  try { const s = await getDoc(doc(db, ...path)); return s.exists() ? s.data() : null; }
  catch (e) { console.warn("읽기 실패", path.join("/"), e.code || e); return null; }
};
const priv = (name) => ["employees", cur.id, "private", name];
const who = () => auth.currentUser?.email || (auth.currentUser?.isAnonymous ? "등록 링크" : "");
const fileParts = (name) => {
  const m = /^([A-Za-z0-9]+)__(\d+)__(.*)$/.exec(name);
  return m ? { key: m[1], ts: Number(m[2]), orig: m[3] } : { key: "", ts: 0, orig: name };
};
function randomToken() {
  const a = new Uint8Array(16); crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- 불러오기 ----------
async function listFolder(folder) {
  try {
    const res = await listAll(ref(storage, `hr/${cur.id}/${folder}`));
    const items = await Promise.all(res.items.map(async (it) => {
      const p = fileParts(it.name);
      let meta = {};
      if (p.key === "etc") { try { meta = (await getMetadata(it)).customMetadata || {}; } catch {} }
      return { path: it.fullPath, name: it.name, ...p, label: meta.label || "", description: meta.description || "" };
    }));
    return items.sort((a, b) => b.ts - a.ts);
  } catch (e) { console.warn("목록 실패", folder, e.code || e); return []; }
}

export async function renderDetail(empId) {
  const root = $("detailRoot");
  const token = ++cur.token;
  cur.id = empId;
  $("docsRoot").innerHTML = "";   // 같은 요소 id 가 두 화면에 겹치지 않게
  root.innerHTML = `<div class="card"><p class="msg" style="margin:0">불러오는 중…</p></div>`;
  const cached = state.employees.find((e) => e.id === empId);
  let emp = null;
  try { const s = await getDoc(doc(db, "employees", empId)); if (s.exists()) emp = toEmp(s); } catch (e) { console.warn(e); }
  emp = emp || cached;
  if (token !== cur.token) return;
  if (!emp) {
    root.innerHTML = state.selfMode
      ? `<div class="card"><h2>등록 링크를 사용할 수 없습니다</h2><p>링크가 만료됐거나 폐기됐습니다. 담당 관리자에게 새 링크를 요청하세요.</p></div>`
      : `<div class="card"><h2>직원 정보를 찾을 수 없습니다</h2><p>삭제됐거나 볼 수 있는 권한이 없는 직원입니다.</p><a class="btn btn-secondary" href="#employees">목록으로</a></div>`;
    return;
  }
  cur.emp = emp;
  if (!state.selfMode && empId !== state.role?.employeeId && !canManage()) {   // 실장·팀장: 제한 보기 (개인정보는 읽지 않는다)
    Object.assign(cur, { pi: {}, flags: {}, front: "", back: "", unlock: null, comp: {}, severance: [], files: { pub: [], sec: [] }, filesLoaded: false });
    drawLimited();
    if (can("evalFiles")) { const sec = await listFolder("sec"); if (token !== cur.token) return; cur.files.sec = sec; cur.filesLoaded = true; drawEval(); }
    return;
  }
  const [pi, flags, front, back, comp, unlock] = await Promise.all([
    get(...priv("personalInfo")), get(...priv("flags")),
    canSeeFront() ? get(...priv("residentFront")) : null,
    canSeeBack() ? get(...priv("residentBack")) : null,
    can("comp") ? get(...priv("compensation")) : null,
    get(...priv("piUnlock")),
  ]);
  if (token !== cur.token) return;
  Object.assign(cur, {
    pi: pi || {}, flags: flags || {}, front: front?.value || "", back: back?.value || "", unlock: unlock || null,
    comp: comp || {}, severance: Array.isArray(comp?.severanceSettlements) ? comp.severanceSettlements.map((x) => ({ ...x })) : [],
    files: { pub: [], sec: [] }, filesLoaded: false,
  });
  draw();
  const seen = [back && "주민번호 뒷자리", comp && "급여"].filter(Boolean);
  if (seen.length && !isOwnPage()) audit("view_sensitive", { targetEmployeeId: empId, detail: seen.join(", ") });
  if (docsInDetail()) await loadFiles(token);
}
async function loadFiles(token) {
  if (!(isHR() || isAdmin())) return;
  const [pub, sec] = await Promise.all([listFolder("pub"), can("secDocs") || can("evalFiles") ? listFolder("sec") : []]);
  if (token !== cur.token) return;
  cur.files = { pub, sec }; cur.filesLoaded = true;
  drawFiles();
}

// ---------- 내 서류 (내 정보와 따로 둔 메뉴) ----------
// ‘내 서류’는 내 급여와 같은 비밀번호로 한 번 더 확인한 뒤 열린다. 화면을 벗어나거나 10분이 지나면 다시 잠긴다 (자리를 비운 사이 다른 사람이 못 보게 하는 화면 잠금)
const docsGate = { ok: false, at: 0 };
export const lockDocs = () => { docsGate.ok = false; };
const DOCS_OPEN_MS = 10 * 60 * 1000;
export async function renderMyDocs(empId) {
  const root = $("docsRoot");
  $("detailRoot").innerHTML = "";
  if (!state.selfMode && !(docsGate.ok && Date.now() - docsGate.at < DOCS_OPEN_MS)) {
    docsGate.ok = false; ++cur.token;
    root.innerHTML = `<div class="card" id="docsLocked"><h2 style="margin:0 0 8px">🔒 내 서류</h2>
      <p class="msg" style="margin:0 0 12px">내 서류는 <b>내 급여와 같은 비밀번호</b>를 확인한 뒤 열 수 있습니다. 처음이면 비밀번호를 정합니다.</p>
      <button class="btn btn-primary" id="btnDocsUnlock">비밀번호 입력</button></div>`;
    const go = async () => { if (await requirePayPassword(empId, "서류")) { docsGate.ok = true; docsGate.at = Date.now(); renderMyDocs(empId); } };
    $("btnDocsUnlock").onclick = go;
    go();
    return;
  }
  const token = ++cur.token;
  cur.id = empId;
  root.innerHTML = `<div class="card"><p class="msg" style="margin:0">불러오는 중…</p></div>`;
  let emp = null;
  try { const s = await getDoc(doc(db, "employees", empId)); if (s.exists()) emp = toEmp(s); } catch (e) { console.warn(e); }
  emp = emp || state.employees.find((e) => e.id === empId);
  if (token !== cur.token) return;
  if (!emp) { root.innerHTML = `<div class="card"><h2>직원 정보를 찾을 수 없습니다</h2></div>`; return; }
  cur.emp = emp;
  const flags = await get(...priv("flags"));
  if (token !== cur.token) return;
  Object.assign(cur, { flags: flags || {}, files: { pub: [], sec: [] }, filesLoaded: false });
  root.innerHTML = `<div class="card" id="mySignCard"><h3 class="sec-title">서명할 계약서·동의서</h3><div id="mySign"></div></div>
    <div class="notice" style="margin-bottom:16px">올린 서류는 담당 관리자(비공개서류는 최고관리자)만 열람할 수 있습니다. 파일은 30MB 이하로 올려 주세요.</div>${docsHtml()}`;
  mountMySignatures($("mySign"), { empId, emp });
  if (can("evalFiles")) bindEval();
  if (etcOn()) bindEtc();
  drawFiles();
  await loadFiles(token);
}

// ---------- 그리기 ----------
function draw() {
  const e = cur.emp, root = $("detailRoot"), mgr = mgrView();
  const showBack = !state.selfMode && !(isOwnPage() && !canManage());
  root.innerHTML = `
    ${showBack ? `<a class="back-link" href="#employees">← 목록으로</a>` : ""}
    <div id="dSignNotice"></div>
    ${state.selfMode ? `<div class="notice" style="margin-bottom:16px">내 정보를 직접 입력하는 페이지입니다. 저장한 내용은 담당 관리자에게 전달됩니다. 이미 등록한 주민등록번호 뒷자리와 서류는 본인도 다시 볼 수 없습니다.</div>` : ""}
    <div class="card">
      <div class="head-top">
        <div class="name-row"><div class="avatar avatar-lg" id="dAvatar">${esc((e.name || "?").slice(0, 1))}</div>
          <div><h2 class="emp-name">${esc(e.name)}</h2>${canPhoto() ? `<div class="photo-actions"><button class="btn btn-secondary btn-sm" id="dBtnPhoto" type="button">사진 변경</button> <button class="btn btn-secondary btn-sm hidden" id="dBtnPhotoDel" type="button">사진 삭제</button><input type="file" id="dPhotoInput" accept="image/*" class="hidden"></div>` : ""}</div></div>
        ${mgr ? `<div class="row-actions">
          ${can("empWrite") ? `<button class="btn btn-secondary" id="dBtnEdit">기본 정보 수정</button>` : ""}
          ${can("trash") && can("empWrite") && isHR() && !isOwnPage() && !(cur.emp.level === "super" && !isSuper()) ? `<button class="btn btn-danger" id="dBtnTrash">삭제</button>` : ""}
          <button class="btn btn-secondary" id="dBtnCert" data-type="current">재직증명서 발급</button>
          <button class="btn btn-secondary" id="dBtnCareer" data-type="career">경력증명서 발급</button>
          ${cur.emp.status === "resigned" ? `<button class="btn btn-secondary" id="dBtnRetire" data-type="retire">퇴직증명서 발급</button>` : ""}
        </div>` : ""}
      </div>
      <div class="label">전번</div>
      <div class="big-phone">${esc(e.phone || "—")}</div>
      <div class="sub" style="margin:6px 0 2px">입사일 <b>${esc(e.joinedAt || "—")}</b> · 생년월일 <b>${esc(e.birthDate || "—")}</b></div>
      <div class="tags-row">${statusBadge(e.status)} ${levelBadge(e.level)} ${e.corp ? `<span class="badge o-hq">${esc(corpName(e.corp))}</span>` : ""} <span class="mono sub">${esc(e.id)}</span></div>
      <div class="label" style="margin-top:14px">소속 지점 (중복 선택 가능)</div>
      <div class="chk-group" id="dBranches"></div>
      ${isHR() && !state.selfMode ? `<button class="btn btn-secondary" id="dBtnBranches" style="margin-top:12px">지점 저장</button>` : ""}
    </div>

    <div class="card">
      <h3 class="sec-title">주민등록번호</h3>
      <div class="rrn-row">
        <input class="input" id="dFront" inputmode="numeric" maxlength="6" placeholder="앞 6자리" autocomplete="off" value="${esc(cur.front)}" ${frontLocked() ? "disabled" : ""}>
        ${backOff() ? "" : `<span class="sep">-</span>
        <input class="input" id="dBack" type="password" inputmode="numeric" maxlength="7" placeholder="뒤 7자리" autocomplete="new-password" value="${esc(cur.back)}" ${backLocked() ? "disabled" : ""}>
        ${canSeeBack() ? `<button class="btn btn-secondary" id="dBtnShow" type="button">보기</button>` : ""}`}
      </div>
      ${backOff() ? `<div class="help">보안 설정에 따라 뒷자리는 새로 저장하지 않습니다.</div>` : ""}
      <div class="msg" id="dRrnStatus"></div>
      ${selfEditor() && (frontLocked() || backLocked()) ? `<div class="help" id="dRrnLockNote">🔒 이미 저장한 주민등록번호는 직접 수정할 수 없습니다. 수정이 필요하면 최고관리자에게 요청하세요.</div>` : ""}
      ${selfEditor() && piOpen() ? `<div class="notice" id="dRrnOpenNote" style="margin-top:10px">최고관리자가 <b>${esc(fmtUntil(unlockMs()))}</b>까지 주민번호 수정을 허용했습니다. 이 기간 안에 고쳐서 저장하세요.</div>` : ""}
      <button class="btn btn-primary" id="dBtnRrn" style="margin-top:10px" ${frontLocked() && (backLocked() || backOff()) ? "disabled" : ""}>주민번호 저장</button>
    </div>

    <div class="card">
      <h3 class="sec-title">개인 정보</h3>
      <div class="grid-fields">
        <div class="field half"><label>이메일</label><input class="input" value="${esc(e.email || "")}" disabled>
          <span class="help">로그인에 쓰는 이메일입니다. ${canManage() ? "‘기본 정보 수정’에서 바꿀 수 있습니다." : "바꾸려면 관리자에게 요청하세요."}</span></div>
        ${PERSONAL_FIELDS.map((f) => `<div class="field ${f.half ? "half" : ""}"><label>${f.label}</label>
          <input class="input" data-pi="${f.key}" type="${f.type || "text"}" maxlength="200" value="${esc(cur.pi[f.key] || (f.key === "workStartDate" ? e.joinedAt || "" : ""))}" ${piFieldLocked(f.key) ? "disabled" : ""}>${f.key === "workStartDate" ? `<span class="help">입사일과 같습니다. 비어 있으면 입사일이 들어가며, 저장하면 기록됩니다.</span>` : ""}</div>`).join("")}
      </div>
      ${piLockNote()}
      <button class="btn btn-primary" id="dBtnPi" style="margin-top:12px">개인정보 저장</button>
    </div>

    ${unlockCardHtml()}
    ${can("comp") ? compHtml() : ""}
    ${mgr ? `<div class="card" id="dContractsCard"><h3 class="sec-title">계약서·동의서 (온라인 작성)</h3><div id="dContracts"></div></div>` : ""}
    ${can("comp") ? `<div class="card"><div class="card-head-inline"><h3 class="sec-title" style="margin:0;border:0;padding:0">급여 명세서·세부내역서</h3><a class="btn btn-secondary btn-sm" href="#admin" data-goslips>급여 배포로 가기</a></div><div id="dSlips"></div></div>` : ""}
    ${state.selfMode ? "" : `<div id="dRecords"></div>`}

    ${docsInDetail() ? docsHtml() : ""}
  `;
  renderOrgChecks($("dBranches"), { selected: e.orgIds, disabled: !isHR() || state.selfMode });
  rrnStatus();
  bindHead(); bindRrn(); bindPi(); bindUnlock();
  if (mgr) mountContracts($("dContracts"), { emp: cur.emp, pi: cur.pi, comp: cur.comp });
  if (isOwnPage() && !state.selfMode) {   // 서명할 문서가 있으면 알려 준다 (서명은 ‘내 서류’에서)
    const eid = cur.emp.id;
    countPendingSign(eid).then((n) => { const box = $("dSignNotice"); if (n && box && cur.id === eid) box.innerHTML = `<div class="notice" style="margin-bottom:16px">✍️ 서명할 계약서·동의서가 <b>${n}건</b> 있습니다. <a href="#docs"><b>내 서류</b></a>에서 내용을 확인하고 서명해 주세요.</div>`; });
  }
  if (can("comp")) { bindComp(); mountEmployeeSlips($("dSlips"), cur.emp); $("detailRoot").querySelector("[data-goslips]")?.addEventListener("click", () => { try { sessionStorage.setItem("jarada.adminTab", "slips"); } catch {} }); }
  if (docsInDetail()) { if (can("evalFiles")) bindEval(); if (etcOn()) bindEtc(); drawFiles(); }
  if (!state.selfMode && $("dRecords")) {
    const tk = cur.token;
    mountRecords($("dRecords"), e).then(() => { if (tk === cur.token && $("cHist")) $("cHist").innerHTML = compHistoryHtml(); });
  }
}

// 서류 카드들 (내 정보 화면 또는 내 서류 화면에 그린다)
function docsHtml() {
  return `<div class="card"><h3 class="sec-title">공개서류 (이력서·포트폴리오·범죄기록조회서·졸업증명서)</h3><div id="dPub"></div></div>
    <div class="card"><h3 class="sec-title">비공개서류 (주민등록등본·통장사본·사업자등록확인서·고용보험 관련서류)</h3><div id="dSec"></div></div>
    ${can("evalFiles") ? evalCardHtml() : ""}
    ${etcOn() ? `
    <div class="card"><h3 class="sec-title">기타 <span class="sub" style="font-weight:400">자격증·경력증명서 등 위에 없는 서류</span></h3><div id="dEtc"></div>
      <button class="btn btn-secondary" id="dBtnEtc" style="margin-top:8px">+ 항목 추가</button></div>` : ""}`;
}
// 인사 평가 파일 카드 (‘인사 평가 파일’ 권한이 있는 사람만 — 비공개서류 권한과 따로 설정한다)
function evalCardHtml() {
  return `<div class="card" id="dEvalCard"><h3 class="sec-title">인사 평가 파일</h3>
      <div class="dropzone" id="dEvalZone"><div class="dz-title">📎 여러 파일을 한번에 끌어다 놓거나 클릭해서 선택</div><div class="sub">(여러 개 선택 가능)</div>
        <input type="file" id="dEvalInput" multiple hidden></div>
      <div id="dEval" style="margin-top:12px"></div></div>`;
}

// 직원 화면의 제한 보기: 관리자 등급이 아닌 실장·팀장이 권한 설정에서 받은 기능(기본 정보 수정, 인사 평가 파일)만 쓰는 화면
// (주소·계좌·주민번호·서류·급여 같은 개인정보는 이 화면에 없다)
const isLimitedView = () => !state.selfMode && !!cur.emp && state.role?.employeeId !== cur.id && !canManage();
function drawLimited() {
  const e = cur.emp, root = $("detailRoot");
  root.innerHTML = `<a class="back-link" href="#employees">← 목록으로</a>
    <div class="card"><div class="head-top">
      <div class="name-row"><div class="avatar avatar-lg">${esc((e.name || "?").slice(0, 1))}</div><div><h2 class="emp-name">${esc(e.name)}</h2></div></div>
      ${can("empWrite") ? `<div class="row-actions"><button class="btn btn-secondary" id="dBtnEdit">기본 정보 수정</button></div>` : ""}</div>
      <div class="label">전번</div><div class="big-phone">${esc(e.phone || "—")}</div>
      <div class="sub" style="margin:6px 0 2px">입사일 <b>${esc(e.joinedAt || "—")}</b></div>
      <div class="tags-row">${statusBadge(e.status)} ${levelBadge(e.level)} ${e.corp ? `<span class="badge o-hq">${esc(corpName(e.corp))}</span>` : ""} <span class="mono sub">${esc(e.id)}</span></div></div>
    ${can("evalFiles") ? evalCardHtml() : `<div class="notice">이 화면에서는 기본 정보만 볼 수 있습니다.</div>`}`;
  $("dBtnEdit")?.addEventListener("click", () => ctx.openEdit(cur.emp));
  if (can("evalFiles")) bindEval();
}

// 날짜 칸 안내 (최고관리자 외에는 입력할 수 없다)
function piLockNote() {
  if (isSuper()) return "";
  return `<div class="notice" style="margin-top:12px" id="dPiNote">교육시작일·근로시작일·4대보험 적용일·퇴사일은 회사 기록이라 <b>최고관리자만 입력</b>할 수 있습니다. 주소·계좌·보호자 정보는 언제든 직접 저장할 수 있습니다.</div>`;
}
// 최고관리자: 다른 직원의 주민번호 ‘수정 허용’ 열기/닫기
function unlockCardHtml() {
  if (!isSuper() || state.selfMode || isOwnPage()) return "";
  const open = piOpen();
  return `<div class="card" id="dUnlockCard"><h3 class="sec-title">직원 본인 주민번호 수정 허용</h3>
    <p class="sub" style="margin:0 0 10px">직원이 한 번 저장한 주민번호는 직접 고칠 수 없습니다. 고치게 하려면 기간을 정해 허용하세요. 기간이 지나거나 ‘잠그기’를 누르면 다시 잠깁니다. (관리자가 직접 고치는 것은 언제든 가능합니다)</p>
    <div class="row-actions"><span id="dUnlockState">${open ? `<span class="badge s-active">허용 중</span> ${esc(fmtUntil(unlockMs()))}까지` : `<span class="badge off">잠김</span>`}</span>
      <select id="dUnlockDays"><option value="1">1일</option><option value="3">3일</option><option value="7">7일</option></select>
      <button class="btn btn-secondary btn-sm" id="dBtnUnlock">수정 허용</button>
      ${open ? `<button class="btn btn-danger btn-sm" id="dBtnRelock">잠그기</button>` : ""}</div></div>`;
}
async function setUnlock(days) {
  try {
    if (days) {
      const until = Timestamp.fromDate(new Date(Date.now() + days * 86400000));
      await setDoc(doc(db, ...priv("piUnlock")), { until, by: who(), updatedAt: serverTimestamp() });
      cur.unlock = { until }; audit("pi_unlock", { targetEmployeeId: cur.id, detail: `${days}일간 주민번호 수정 허용` }); toast(`${days}일간 직원 수정을 허용했습니다`);
    } else {
      await deleteDoc(doc(db, ...priv("piUnlock")));
      cur.unlock = null; audit("pi_lock", { targetEmployeeId: cur.id, detail: "수정 허용 닫음" }); toast("다시 잠갔습니다");
    }
    const card = $("dUnlockCard"); if (card) { card.outerHTML = unlockCardHtml(); bindUnlock(); }
  } catch (e) { console.error(e); toast(errMsg(e), true); }
}
function bindUnlock() {
  $("dBtnUnlock")?.addEventListener("click", () => setUnlock(Number($("dUnlockDays").value)));
  $("dBtnRelock")?.addEventListener("click", () => setUnlock(0));
}

// 추가급여 1~3: 항목명(직접 입력) + 금액. 예전 단일 ‘추가급여’ 값은 추가급여1 로 이어받음
function addRow(n, c) {
  const legacy = n === 1 && !("additionalSalary1" in c) ? c.additionalSalary : undefined;
  const amount = c["additionalSalary" + n] ?? legacy ?? "";
  return `<div class="add-row"><span class="add-tag">추가급여${n}</span>
    <input class="input" id="cAddLabel${n}" maxlength="30" placeholder="항목명 (예: ${["자기 계발비", "차량 지원금", "직책 수당"][n - 1]})" value="${esc(c["additionalLabel" + n] || "")}">
    <input class="input" id="cAdd${n}" type="number" min="0" placeholder="0" value="${esc(amount)}"><span class="help">원</span></div>`;
}

function compHtml() {
  const c = cur.comp;
  const num = (id, label, v) => `<div class="field"><label>${label}</label><input class="input" id="${id}" type="number" min="0" placeholder="0" value="${esc(v ?? "")}"><span class="help">원</span></div>`;
  return `<div class="card"><h3 class="sec-title">급여 정보 (최고관리자 전용)</h3>
    <div class="grid-2">${num("cBase", "기본급", c.baseSalary)}${num("cMeal", "식대", c.mealAllowance)}</div>
    <div class="add-pay">${[1, 2, 3].map((n) => addRow(n, c)).join("")}</div>
    <div class="grid-2">
      <div class="field"><label>인센티브 - 초과 기준</label><input class="input" id="cIncTh" placeholder="예: 5명 초과" value="${esc(c.incentiveThreshold || "")}"></div>
      ${num("cIncAmt", "인센티브 - 금액", c.incentiveAmount)}</div>
    <div class="field"><label>기타 급여</label><input class="input" id="cOther" placeholder="기타 급여 내역" value="${esc(c.otherSalary || "")}"></div>
    <div class="field"><label>퇴직금 중간 정산</label><div id="cSev"></div>
      <button class="btn btn-secondary" id="cBtnSev" type="button" style="margin-top:6px;align-self:flex-start">+ 추가</button></div>
    <div class="field"><label>메모</label><textarea id="cMemo" rows="5" placeholder="메모">${esc(c.memo || "")}</textarea></div>
    <div id="cHist"></div>
    <div class="notice" id="cSevEst" style="margin:10px 0">${severanceLine(cur.emp, c, cur.pi.resignDate)}</div>
    <div class="row-actions"><button class="btn btn-primary" id="cBtnSave">급여 정보 저장</button>
      <button class="btn btn-secondary" id="cBtnPayslip" type="button">급여 명세서</button><button class="btn btn-secondary" id="cBtnContract" type="button">근로계약서 초안</button></div></div>`;
}

// ---------- 상단: 지점/링크/증명서 ----------
// ---------- 프로필 사진: 정해진 이름 하나로 덮어쓴다 (공개서류 폴더) ----------
const photoPath = () => `hr/${cur.id}/pub/photo__0__profile.jpg`;
const canPhoto = () => isHR() || isAdmin() || isOwnPage();
async function loadPhoto() {
  const av = $("dAvatar"); if (!av) return;
  try { const url = await getDownloadURL(ref(storage, photoPath())); if ($("dAvatar") === av) { av.innerHTML = `<img alt="" src="${esc(url)}">`; $("dBtnPhotoDel")?.classList.remove("hidden"); } }
  catch (e) { /* 사진이 없거나 볼 권한이 없으면 이니셜을 그대로 둔다 */ }
}
function resizeImage(file, max = 480) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height)), c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url); c.toBlob((b) => (b ? resolve(b) : reject(new Error("이미지를 변환하지 못했습니다"))), "image/jpeg", 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("이미지 파일이 아닙니다")); };
    img.src = url;
  });
}
function bindPhoto() {
  $("dBtnPhoto")?.addEventListener("click", () => $("dPhotoInput").click());
  $("dPhotoInput")?.addEventListener("change", async (ev) => {
    const f = ev.target.files?.[0]; ev.target.value = ""; if (!f) return;
    try {
      const blob = await resizeImage(f);
      await uploadBytes(ref(storage, photoPath()), blob, { contentType: "image/jpeg", customMetadata: { uploadedBy: who() } });
      audit("file_upload", { targetEmployeeId: cur.id, detail: "프로필 사진" }); toast("사진을 바꿨습니다"); await loadPhoto();
    } catch (e) { console.warn(e); toast(errMsg(e), true); }
  });
  $("dBtnPhotoDel")?.addEventListener("click", async () => {
    if (!confirm("프로필 사진을 삭제할까요?")) return;
    try { await deleteObject(ref(storage, photoPath())); audit("file_delete", { targetEmployeeId: cur.id, detail: "프로필 사진" }); $("dAvatar").textContent = (cur.emp.name || "?").slice(0, 1); $("dBtnPhotoDel").classList.add("hidden"); toast("삭제했습니다"); }
    catch (e) { console.error(e); toast(errMsg(e), true); }
  });
  loadPhoto();
}
function bindHead() {
  bindPhoto();
  $("dBtnEdit")?.addEventListener("click", () => ctx.openEdit(cur.emp));
  $("dBtnTrash")?.addEventListener("click", () => ctx.trash(cur.emp));
  $("dBtnLink")?.addEventListener("click", copySelfLink);
  $("dBtnLinkNew")?.addEventListener("click", reissueLink);
  $("dBtnLinkOff")?.addEventListener("click", revokeLink);
  drawLinkState();
  $("dBtnCert")?.addEventListener("click", () => openCert("current"));
  $("dBtnCareer")?.addEventListener("click", () => openCert("career"));
  $("dBtnRetire")?.addEventListener("click", () => openCert("retire"));
  $("dBtnBranches")?.addEventListener("click", async () => {
    const ids = readOrgChecks($("dBranches"));
    if (!ids.length) return toast("지점을 하나 이상 선택하세요.", true);
    try {
      await updateDoc(doc(db, "employees", cur.id), { orgIds: ids, orgId: ids[0], updatedAt: serverTimestamp() });
      await syncRoles(cur.id, { level: cur.emp.level, orgId: ids[0], status: cur.emp.status });
      if (JSON.stringify(ids) !== JSON.stringify(cur.emp.orgIds)) await addAssignments({ ...cur.emp, orgId: ids[0] }, [{ type: "transfer", from: orgNames(cur.emp.orgIds), to: orgNames(ids) }]);
      audit("branch_save", { targetEmployeeId: cur.id, detail: orgNames(ids) });
      toast("지점 정보를 저장했습니다");
      await ctx.reload();
      await renderDetail(cur.id);
    } catch (e) { console.error(e); toast(errMsg(e), true); }
  });
}

function linkInfo(emp) {
  if (!emp.selfToken) return { ok: false, text: "발급된 링크 없음" };
  const exp = tsMillis(emp.selfTokenExpires);
  const day = (ms) => new Date(ms).toLocaleDateString("ko-KR");
  if (exp && exp < Date.now()) return { ok: false, text: `만료됨 (${day(exp)})` };
  return { ok: true, text: exp ? `사용 가능 · ${day(exp)}까지` : "사용 가능 · 만료일 없음" };
}
function drawLinkState() {
  const el = $("dLinkState"); if (!el) return;
  const i = linkInfo(cur.emp);
  el.textContent = i.text; el.className = i.ok ? "link-ok" : "link-off";
  $("dBtnLinkOff").disabled = !cur.emp.selfToken;
}
// 새 링크 발급: 새 토큰 + 유효기간. 이전 링크는 즉시 무효
async function issueLink() {
  const days = Math.max(1, Math.min(365, Number(state.settings?.linkDays) || 14));
  const token = randomToken();
  const exp = Timestamp.fromDate(new Date(Date.now() + days * 86400000));
  await updateDoc(doc(db, "employees", cur.id), { selfToken: token, selfTokenExpires: exp, updatedAt: serverTimestamp() });
  Object.assign(cur.emp, { selfToken: token, selfTokenExpires: exp });
  await revokeLinkRoles(cur.id);   // 이전 링크로 만든 접속 권한 정리
  audit("link_create", { targetEmployeeId: cur.id, detail: `${days}일` });
}
async function copySelfLink() {
  try {
    if (!linkInfo(cur.emp).ok) await issueLink();
    const u = new URL("./", location.href);
    u.search = ""; u.hash = "";
    u.searchParams.set("self", cur.id); u.searchParams.set("t", cur.emp.selfToken);
    const url = u.toString();
    drawLinkState();
    try { await navigator.clipboard.writeText(url); toast("등록 링크를 복사했습니다"); }
    catch { prompt("아래 링크를 복사하세요", url); }
  } catch (e) { console.error(e); toast(errMsg(e), true); }
}
async function reissueLink() {
  if (cur.emp.selfToken && !confirm("새 링크를 발급하면 이전에 보낸 링크는 더 이상 쓸 수 없습니다. 계속할까요?")) return;
  try { await issueLink(); drawLinkState(); await copySelfLink(); } catch (e) { console.error(e); toast(errMsg(e), true); }
}
async function revokeLink() {
  if (!confirm("등록 링크를 폐기할까요? 링크로 접속한 사람도 바로 접근할 수 없게 됩니다.")) return;
  try {
    await updateDoc(doc(db, "employees", cur.id), { selfToken: deleteField(), selfTokenExpires: deleteField(), updatedAt: serverTimestamp() });
    delete cur.emp.selfToken; delete cur.emp.selfTokenExpires;
    await revokeLinkRoles(cur.id);
    audit("link_revoke", { targetEmployeeId: cur.id });
    drawLinkState(); toast("등록 링크를 폐기했습니다");
  } catch (e) { console.error(e); toast(errMsg(e), true); }
}

// ---------- 주민등록번호 ----------
function rrnStatus() {
  const f = cur.flags.residentFront, b = cur.flags.residentBack;
  const fl = f ? (canSeeFront() ? "앞자리: 등록됨" : "앞자리: 이미 등록됨 (조회 불가)") : "앞자리: 미등록";
  const bl = b ? (canSeeBack() ? "뒷자리: 등록됨" : "뒷자리: 이미 등록됨 (조회 불가)") : (backOff() ? "뒷자리: 저장 안 함" : "뒷자리: 미등록");
  $("dRrnStatus").textContent = `${fl} · ${bl}`;
}
function bindRrn() {
  $("dBtnShow")?.addEventListener("click", () => { const i = $("dBack"); i.type = i.type === "password" ? "text" : "password"; });
  $("dBtnRrn").addEventListener("click", async () => {
    const front = frontLocked() ? "" : $("dFront").value.trim(), back = backOff() || backLocked() ? "" : ($("dBack")?.value.trim() || "");
    if (!front && !back) return toast("입력된 값이 없습니다.", true);
    if (front && !/^\d{6}$/.test(front)) return toast("앞자리는 숫자 6자리입니다.", true);
    if (back && !/^\d{7}$/.test(back)) return toast("뒷자리는 숫자 7자리입니다.", true);
    try {
      const meta = { updatedAt: serverTimestamp(), updatedBy: who() };
      const flags = {};
      if (front) { await setDoc(doc(db, ...priv("residentFront")), { value: front, ...meta }); flags.residentFront = true; cur.front = front; }
      if (back)  { await setDoc(doc(db, ...priv("residentBack")), { value: back, ...meta }); flags.residentBack = true; if (canSeeBack()) cur.back = back; }
      await setDoc(doc(db, ...priv("flags")), flags, { merge: true });
      Object.assign(cur.flags, flags);
      if (!canSeeBack() && $("dBack")) $("dBack").value = "";
      if (!canSeeFront()) $("dFront").value = "";
      rrnStatus();
      audit("rrn_save", { targetEmployeeId: cur.id, detail: [front && "앞자리", back && "뒷자리"].filter(Boolean).join("·") });
      // 생년월일은 주민번호를 따른다: 비어 있거나 다르면 주민번호로 바꾼다 (직원 정보를 고칠 권한이 있는 사람이 저장할 때만)
      let filled = "";
      if (can("empWrite")) {
        const f6 = front || cur.front, b1 = (back || cur.back || "")[0] || "", bd = birthFromRrn(f6, b1);
        if (bd && bd !== cur.emp.birthDate) { try { await updateDoc(doc(db, "employees", cur.id), { birthDate: bd, updatedAt: serverTimestamp() }); cur.emp.birthDate = bd; filled = bd; } catch (e2) { console.warn("생년월일 자동 입력 실패", e2.code || e2); } }
      }
      toast(filled ? `저장했습니다 (생년월일도 ${filled}로 맞췄습니다)` : "저장했습니다");
      if (selfEditor()) draw();   // 입력한 주민번호 칸이 바로 잠기도록 다시 그린다
    } catch (e) { console.error(e); toast(errMsg(e), true); }
  });
}

// ---------- 개인정보 ----------
function normDateStr(s) {
  if (!s) return "";
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}
function bindPi() {
  $("dBtnPi").addEventListener("click", async () => {
    const vals = {};
    for (const inp of document.querySelectorAll("#detailRoot [data-pi]")) {
      if (piFieldLocked(inp.dataset.pi)) continue;   // 날짜 칸은 최고관리자만 저장 (규칙도 막는다)
      const v = inp.value.trim();
      if (inp.type === "date" && normDateStr(v) === null) return toast("날짜 형식이 올바르지 않습니다.", true);
      vals[inp.dataset.pi] = v;
    }
    try {
      await setDoc(doc(db, ...priv("personalInfo")), { ...vals, updatedAt: serverTimestamp() }, { merge: true });
      Object.assign(cur.pi, vals);
      audit("personal_save", { targetEmployeeId: cur.id });
      toast("저장했습니다");
    } catch (e) { console.error(e); toast(errMsg(e), true); }
  });
}

// ---------- 급여 ----------
function drawSev() {
  const wrap = $("cSev"); if (!wrap) return;
  wrap.innerHTML = cur.severance.map((s, i) => `<div class="sev-row">
      <input class="input" type="number" placeholder="년" data-sev="${i}.year" value="${esc(s.year ?? "")}">
      <input class="input" type="number" placeholder="월" data-sev="${i}.month" value="${esc(s.month ?? "")}">
      <input class="input" type="number" placeholder="일" data-sev="${i}.day" value="${esc(s.day ?? "")}">
      <input class="input" type="number" placeholder="금액(원)" data-sev="${i}.amount" value="${esc(s.amount ?? "")}">
      <button class="btn btn-danger" type="button" data-sev-del="${i}">삭제</button></div>`).join("");
  wrap.querySelectorAll("[data-sev]").forEach((inp) => inp.addEventListener("input", () => {
    const [i, k] = inp.dataset.sev.split("."); cur.severance[Number(i)][k] = inp.value;
  }));
  wrap.querySelectorAll("[data-sev-del]").forEach((b) => b.addEventListener("click", () => {
    cur.severance.splice(Number(b.dataset.sevDel), 1); drawSev();
  }));
}
function payCtx() { return { emp: cur.emp, comp: cur.comp, pi: cur.pi, branch: orgNames(cur.emp.orgIds), audit: (action, detail) => audit(action, { targetEmployeeId: cur.id, detail }) }; }
function bindComp() {
  drawSev();
  $("cBtnPayslip").addEventListener("click", () => openPayslip(payCtx()));
  $("cBtnContract").addEventListener("click", () => openContract(payCtx()));
  $("cBtnSev").addEventListener("click", () => { cur.severance.push({ year: "", month: "", day: "", amount: "" }); drawSev(); });
  $("cBtnSave").addEventListener("click", async () => {
    const v = (id) => $(id).value.trim();
    const payload = {
      baseSalary: v("cBase"), mealAllowance: v("cMeal"),
      additionalSalary1: v("cAdd1"), additionalLabel1: v("cAddLabel1"),
      additionalSalary2: v("cAdd2"), additionalLabel2: v("cAddLabel2"),
      additionalSalary3: v("cAdd3"), additionalLabel3: v("cAddLabel3"),
      incentiveThreshold: v("cIncTh"), incentiveAmount: v("cIncAmt"), otherSalary: v("cOther"), memo: v("cMemo"),
      severanceSettlements: cur.severance.map((s) => ({ year: String(s.year ?? ""), month: String(s.month ?? ""), day: String(s.day ?? ""), amount: String(s.amount ?? "") })),
      updatedAt: serverTimestamp(), updatedBy: who(),
    };
    // 이전 값과 비교해 변경 이력을 남긴다 (예전 단일 추가급여는 추가급여1 로 비교)
    const old = { ...cur.comp }; if (!("additionalSalary1" in old) && old.additionalSalary) old.additionalSalary1 = old.additionalSalary;
    const changes = COMP_FIELDS.filter(([k]) => String(old[k] ?? "") !== String(payload[k] ?? "")).map(([k, label]) => ({ key: k, label, from: String(old[k] ?? ""), to: String(payload[k] ?? "") }));
    const sevOld = (cur.comp.severanceSettlements || []).length, sevNew = payload.severanceSettlements.length;
    if (sevOld !== sevNew) changes.push({ key: "severance", label: "퇴직금 중간정산", from: `${sevOld}건`, to: `${sevNew}건` });
    try {
      await setDoc(doc(db, ...priv("compensation")), payload, { merge: true });
      Object.assign(cur.comp, payload);
      await addCompHistory(cur.id, changes);
      audit("comp_save", { targetEmployeeId: cur.id, detail: changes.length ? `${changes.length}개 항목 변경` : "변경 없음" });
      $("cSevEst").innerHTML = severanceLine(cur.emp, cur.comp, cur.pi.resignDate);
      toast("급여 정보를 저장했습니다");
      mountRecords($("dRecords"), cur.emp).then(() => { if ($("cHist")) $("cHist").innerHTML = compHistoryHtml(); });
    } catch (e) { console.error(e); toast(errMsg(e), true); }
  });
}

// ---------- 서류 ----------
function dropzone(el, onFiles) {
  el.addEventListener("dragover", (e) => { e.preventDefault(); el.classList.add("dragover"); });
  el.addEventListener("dragleave", () => el.classList.remove("dragover"));
  el.addEventListener("drop", (e) => { e.preventDefault(); el.classList.remove("dragover"); if (e.dataTransfer?.files?.length) onFiles([...e.dataTransfer.files]); });
}
const safeName = (n) => String(n).replace(/[\\/]/g, "_");
const folderOf = (key) => (PUB_KEYS.includes(key) ? "pub" : "sec");
const MAX_MB = 30;

async function putFile(folder, key, file, custom = {}) {
  if (file.size > MAX_MB * 1024 * 1024) throw new Error(`파일이 너무 큽니다 (최대 ${MAX_MB}MB)`);
  const name = `${key}__${Date.now()}__${safeName(file.name)}`;
  await uploadBytes(ref(storage, `hr/${cur.id}/${folder}/${name}`), file, { customMetadata: { uploadedBy: who(), ...custom } });
  return name;
}

// 서류 칸: 여러 개 올릴 수 있다 (졸업증명서 여러 장 등). 처음엔 끌어다 놓는 칸, 하나라도 있으면 목록 + ‘+ 추가’ 버튼
function slotHtml(item) {
  const key = item.key, view = canViewKey(key), up = canUploadKey(key);
  const mine = (cur.files[folderOf(key)] || []).filter((f) => f.key === key);
  const n = view ? mine.length : (cur.flags.uploadedN?.[key] || (cur.flags.uploaded?.[key] ? 1 : 0));
  let status = "", list = "";
  if (view) {
    if (!mine.length) status = cur.filesLoaded ? `<span class="file-status empty">미업로드</span>` : `<span class="file-status empty">불러오는 중…</span>`;
    else list = mine.map((f) => `<div class="file-line"><span class="file-status">✔ ${esc(f.orig)}</span>
        <span class="file-acts"><button class="btn btn-secondary btn-sm" data-dl="${esc(f.path)}" data-name="${esc(f.orig)}">다운로드</button>
        <button class="btn btn-danger btn-sm" data-del-file="${esc(f.path)}" data-del-name="${esc(f.orig)}">삭제</button></span></div>`).join("");
  } else {
    status = n ? `<span class="file-status">✔ 이미 ${n > 1 ? `${n}개 ` : ""}등록됨 (열람은 ${PUB_KEYS.includes(key) ? "담당 관리자" : "최고관리자"}만 가능)</span>` : `<span class="file-status empty">미등록</span>`;
  }
  const zone = `<div class="dropzone${n ? " hidden" : ""}" data-zone="${key}"><div class="dz-title">📎 파일을 끌어다 놓거나 클릭해서 선택</div><div class="sub">(여러 개 선택 가능)</div><input type="file" data-up="${key}" multiple hidden></div>`;
  return `<div class="file-slot" data-slot="${key}"><div class="label-row"><div class="label">${item.label}</div><div>${status}</div></div>${list}
    ${up ? `${n ? `<button class="btn btn-secondary btn-sm slot-add" data-add="${key}" type="button">+ 추가로 올리기</button>` : ""}${zone}` : ""}</div>`;
}

function drawFiles() {
  const pubEl = $("dPub"), secEl = $("dSec");
  if (pubEl && secEl) {
  pubEl.innerHTML = PUBLIC_DOCS.map(slotHtml).join("");
  secEl.innerHTML = SECRET_DOCS.map(slotHtml).join("");
  for (const item of [...PUBLIC_DOCS, ...SECRET_DOCS]) {
    const slot = document.querySelector(`[data-slot="${item.key}"]`); if (!slot) continue;
    const zone = slot.querySelector(".dropzone"), input = slot.querySelector("input[type=file]");
    if (zone) {
      zone.addEventListener("click", (e) => { if (e.target !== input) input.click(); });
      input.addEventListener("change", () => { if (input.files.length) uploadFixed(item, [...input.files]); input.value = ""; });
      dropzone(zone, (fs) => uploadFixed(item, fs));
      slot.querySelector("[data-add]")?.addEventListener("click", () => input.click());
    }
    slot.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", () => download(b.dataset.dl, b.dataset.name)));
    slot.querySelectorAll("[data-del-file]").forEach((b) => b.addEventListener("click", () => deleteFixed(item, b.dataset.delFile, b.dataset.delName)));
  }
  }
  if (can("evalFiles")) drawEval();
  if (etcOn()) drawEtc();
}

// 올리면 더해진다 (예전 파일을 지우지 않음). 바꾸려면 예전 파일을 삭제
async function uploadFixed(item, files) {
  files = (Array.isArray(files) ? files : [files]).filter(Boolean);
  if (!files.length) return;
  toast(`${item.label} ${files.length > 1 ? files.length + "개 " : ""}업로드 중…`);
  const folder = folderOf(item.key);
  let done = 0;
  try {
    for (const f of files) { await putFile(folder, item.key, f, { originalName: f.name }); done++; }
  } catch (e) { console.error(e); toast(`업로드 실패${done ? ` (${done}개는 올라감)` : ""}: ` + errMsg(e), true); }
  if (!done) return;
  try {
    if (canViewKey(item.key)) cur.files[folder] = await listFolder(folder);
    const n = canViewKey(item.key) ? cur.files[folder].filter((f) => f.key === item.key).length : (cur.flags.uploadedN?.[item.key] || (cur.flags.uploaded?.[item.key] ? 1 : 0)) + done;
    await setDoc(doc(db, ...priv("flags")), { uploaded: { [item.key]: true }, uploadedN: { [item.key]: n } }, { merge: true });
    cur.flags.uploaded = { ...(cur.flags.uploaded || {}), [item.key]: true }; cur.flags.uploadedN = { ...(cur.flags.uploadedN || {}), [item.key]: n };
  } catch (e) { console.warn("등록 표시 실패", e.code || e); }
  drawFiles();
  audit("file_upload", { targetEmployeeId: cur.id, detail: `${item.label}${done > 1 ? ` ${done}개` : ""}` });
  if (done === files.length) toast(`${item.label} 업로드 완료`);
}

async function deleteFixed(item, path, name) {
  if (!confirm(`${item.label} "${name}" 파일을 삭제할까요?\n되돌릴 수 없습니다.`)) return;
  try {
    const folder = folderOf(item.key);
    await deleteObject(ref(storage, path));
    cur.files[folder] = await listFolder(folder);
    const n = cur.files[folder].filter((x) => x.key === item.key).length;
    await setDoc(doc(db, ...priv("flags")), { uploaded: { [item.key]: n > 0 }, uploadedN: { [item.key]: n } }, { merge: true });
    cur.flags.uploaded = { ...(cur.flags.uploaded || {}), [item.key]: n > 0 }; cur.flags.uploadedN = { ...(cur.flags.uploadedN || {}), [item.key]: n };
    drawFiles(); toast("삭제했습니다");
    audit("file_delete", { targetEmployeeId: cur.id, detail: `${item.label} ${name}` });
  } catch (e) { console.error(e); toast(errMsg(e), true); }
}

async function download(path, name) {
  try {
    audit("file_download", { targetEmployeeId: cur.id, detail: name || path });
    const url = await getDownloadURL(ref(storage, path));
    const a = document.createElement("a");
    a.href = url; a.download = name || "file"; a.target = "_blank"; a.rel = "noopener";
    document.body.appendChild(a); a.click(); a.remove();
  } catch (e) { console.error(e); toast("다운로드 실패: " + errMsg(e), true); }
}

// 인사 평가 파일 (여러 개)
function drawEval() {
  const wrap = $("dEval"); if (!wrap) return;
  const list = cur.files.sec.filter((f) => f.key === "eval");
  wrap.innerHTML = list.length ? list.map((f, i) => `<div class="file-slot slim"><div class="label-row"><div class="label">${esc(f.orig)}</div>
      <div><button class="btn btn-secondary btn-sm" data-dl="${esc(f.path)}" data-name="${esc(f.orig)}">다운로드</button>
      <button class="btn btn-danger btn-sm" data-del-path="${esc(f.path)}" data-del-name="${esc(f.orig)}">삭제</button></div></div></div>`).join("")
    : `<div class="msg">업로드된 파일이 없습니다.</div>`;
  wrap.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", () => download(b.dataset.dl, b.dataset.name)));
  wrap.querySelectorAll("[data-del-path]").forEach((b) => b.addEventListener("click", () => deleteByPath(b.dataset.delPath, b.dataset.delName)));
}
async function deleteByPath(path, label) {
  if (!confirm(`"${label}" 을(를) 삭제할까요?\n되돌릴 수 없습니다.`)) return;
  try { await deleteObject(ref(storage, path)); cur.files.sec = await listFolder("sec"); drawFiles(); audit("file_delete", { targetEmployeeId: cur.id, detail: label }); toast("삭제했습니다"); }
  catch (e) { console.error(e); toast(errMsg(e), true); }
}
function bindEval() {
  const zone = $("dEvalZone"), input = $("dEvalInput");
  const go = async (files) => {
    if (!files.length) return;
    toast(`${files.length}개 파일 업로드 중…`);
    try {
      for (const f of files) await putFile("sec", "eval", f);
      cur.files.sec = await listFolder("sec"); drawFiles(); toast("업로드 완료");
    } catch (e) { console.error(e); toast("업로드 실패: " + errMsg(e), true); }
  };
  zone.addEventListener("click", (e) => { if (e.target !== input) input.click(); });
  input.addEventListener("change", () => { go([...input.files]); input.value = ""; });
  dropzone(zone, go);
}
function bindEtc() { $("dBtnEtc")?.addEventListener("click", addEtcDraft); }

// 기타 (항목명 + 설명 + 파일): 비공개서류 권한자는 전부 보고 지우고, 직원 본인은 올리기만 (올린 항목 이름만 보임)
const etcOn = () => can("secDocs") || isOwnPage() || !!state.selfMode;
function drawEtc() {
  const wrap = $("dEtc"); if (!wrap) return;
  const drafts = [...wrap.querySelectorAll(".etc-draft")];
  if (!can("secDocs")) {
    const mineL = cur.flags.etcList || [];
    wrap.innerHTML = mineL.length ? mineL.map((x) => `<div class="file-slot slim"><div class="label-row"><div><div class="label">${esc(x.label)}</div><div class="sub">${esc(x.orig || "")}${x.at ? ` · ${esc(String(x.at).slice(0, 10))}` : ""}</div></div>
        <span class="file-status">✔ 등록됨 (열람은 최고관리자만 가능)</span></div></div>`).join("") : `<div class="msg" id="dEtcEmpty">올린 항목이 없습니다. 자격증·경력증명서처럼 위에 없는 서류는 ‘+ 항목 추가’로 올려 주세요.</div>`;
    drafts.forEach((d) => wrap.appendChild(d));
    return;
  }
  const list = cur.files.sec.filter((f) => f.key === "etc");
  const saved = list.length ? list.map((f) => `<div class="file-slot slim"><div class="label-row"><div><div class="label">${esc(f.label || f.orig)}</div>
      ${f.description ? `<div class="sub">${esc(f.description)}</div>` : ""}<div class="sub">${esc(f.orig)}</div></div>
      <div><button class="btn btn-secondary btn-sm" data-dl="${esc(f.path)}" data-name="${esc(f.orig)}">다운로드</button>
      <button class="btn btn-danger btn-sm" data-del-path="${esc(f.path)}" data-del-name="${esc(f.label || f.orig)}">삭제</button></div></div></div>`).join("")
    : `<div class="msg" id="dEtcEmpty">등록된 항목이 없습니다.</div>`;
  wrap.innerHTML = saved;
  drafts.forEach((d) => wrap.appendChild(d));
  wrap.querySelectorAll("[data-dl]").forEach((b) => b.addEventListener("click", () => download(b.dataset.dl, b.dataset.name)));
  wrap.querySelectorAll("[data-del-path]").forEach((b) => b.addEventListener("click", () => deleteByPath(b.dataset.delPath, b.dataset.delName)));
}
function addEtcDraft() {
  const wrap = $("dEtc");
  const div = document.createElement("div");
  div.className = "etc-draft";
  div.innerHTML = `<input class="input" data-f="label" placeholder="항목명 (예: 자격증 사본)" maxlength="60">
    <textarea class="input" data-f="desc" rows="2" placeholder="파일 설명 (선택)" maxlength="200"></textarea>
    <div class="dropzone"><div class="dz-title">📎 파일을 끌어다 놓거나 클릭해서 선택 (여러 개 가능)</div><div class="sub" data-f="picked"></div><input type="file" multiple hidden></div>
    <div class="row-actions" style="margin-top:8px"><button class="btn btn-primary" data-f="go" type="button">업로드</button><button class="btn btn-secondary" data-f="cancel" type="button">취소</button></div>`;
  wrap.appendChild(div);
  let picked = [];
  const zone = div.querySelector(".dropzone"), input = div.querySelector("input[type=file]");
  const pick = (fs) => { picked = fs; div.querySelector('[data-f="picked"]').textContent = fs.map((f) => f.name).join(", "); };
  zone.addEventListener("click", (e) => { if (e.target !== input) input.click(); });
  input.addEventListener("change", () => pick([...input.files]));
  dropzone(zone, (fs) => pick(fs));
  div.querySelector('[data-f="cancel"]').addEventListener("click", () => div.remove());
  div.querySelector('[data-f="go"]').addEventListener("click", async () => {
    const label = div.querySelector('[data-f="label"]').value.trim();
    const description = div.querySelector('[data-f="desc"]').value.trim();
    if (!label || !picked.length) return toast("항목명과 파일을 모두 입력하세요.", true);
    toast("업로드 중…");
    try {
      for (const f of picked) await putFile("sec", "etc", f, { label, description });
      // 본인은 비공개 폴더를 볼 수 없어서, 올린 항목 이름만 등록 표시에 남긴다
      const add = picked.map((f) => ({ label, orig: f.name, at: new Date().toISOString() }));
      const etcList = [...(cur.flags.etcList || []), ...add].slice(-50);
      try { await setDoc(doc(db, ...priv("flags")), { etcList }, { merge: true }); cur.flags.etcList = etcList; } catch (e) { console.warn("등록 표시 실패", e.code || e); }
      if (can("secDocs")) cur.files.sec = await listFolder("sec");
      div.remove(); drawFiles(); toast("업로드 완료");
      audit("file_upload", { targetEmployeeId: cur.id, detail: `기타 ${label}${picked.length > 1 ? ` ${picked.length}개` : ""}` });
    } catch (e) { console.error(e); toast("업로드 실패: " + errMsg(e), true); }
  });
}

// 직원 완전 삭제 시 하위 데이터/파일 정리 (최고관리자)
export const SUBCOLLECTIONS = ["assignments", "certs", "enrollments", "reviews", "compHistory", "certIssues", "payslips", "contracts", "laborContracts"];
export async function deleteEmployeeData(empId) {
  for (const n of ["personalInfo", "flags", "residentFront", "residentBack", "compensation", "payLock"]) {
    try { await deleteDoc(doc(db, "employees", empId, "private", n)); } catch (e) { console.warn("삭제 실패", n, e.code || e); }
  }
  for (const sc of SUBCOLLECTIONS) {
    try { const q = await getDocs(collection(db, "employees", empId, sc)); await Promise.all(q.docs.map((d) => deleteDoc(d.ref))); }
    catch (e) { console.warn("삭제 실패", sc, e.code || e); }
  }
  try { const q = await getDocs(query(collection(db, "leaveRequests"), where("employeeId", "==", empId))); await Promise.all(q.docs.map((d) => deleteDoc(d.ref))); }
  catch (e) { console.warn("휴가 기록 삭제 실패", e.code || e); }
  for (const folder of ["pub", "sec", "pay", "leave"]) {
    try {
      const res = await listAll(ref(storage, `hr/${empId}/${folder}`));
      for (const it of res.items) { try { await deleteObject(it); } catch {} }
    } catch (e) { console.warn("파일 정리 실패", folder, e.code || e); }
  }
}

// ---------- 증명서 발급 ----------
let certType = "current";
function openCert(type) {
  certType = type;
  const e = cur.emp;
  $("certTitle").textContent = `${CERT_TITLE[type] || "재직증명서"} 발급`;
  // 퇴직증명서: 퇴직일(개인정보의 퇴사일)과 퇴직 사유(선택)
  $("certResignRow").hidden = $("certReasonRow").hidden = type !== "retire";
  $("certResignDate").value = cur.pi.resignDate || ""; $("certReason").value = "";
  $("certPosition").value = e.position || "";
  $("certDuties").value = "";
  $("certBranch").value = orgNames(e.orgIds);
  $("certPurpose").value = "기관제출용";
  $("certApplyDate").value = cur.pi.workStartDate || e.joinedAt || "";
  $("certIssueDate").value = todayStr();
  // 증명서는 소속 법인을 따라간다 (법인이 지정돼 있으면 고정, 바꾸려면 기본 정보 수정에서)
  const corp = corpName(e.corp), info = COMPANY_INFO[corp];
  $("certCompany").value = corp; $("certCompany").disabled = !!corp;
  $("certCeo").value = info?.ceo || ""; $("certAddr").value = info?.address || "";
  $("certCorpHint").textContent = corp ? `소속 법인(${corp}) 기준으로 발급됩니다. 법인을 바꾸려면 ‘기본 정보 수정’에서 소속 법인을 바꾸세요.` : "소속 법인이 지정되지 않았습니다. ‘기본 정보 수정’에서 지정하면 자동으로 채워집니다. 지금은 직접 고르세요.";
  $("dlgCert").showModal();
}
export function bindCertModal() {
  bindPayroll();
  $("certCompany").addEventListener("change", () => {
    const info = COMPANY_INFO[$("certCompany").value];
    if (info) { $("certCeo").value = info.ceo; $("certAddr").value = info.address; }
  });
  $("btnCertCancel").addEventListener("click", () => $("dlgCert").close());
  $("btnCertGo").addEventListener("click", generateCert);
}
// 증명서 HTML (snap: 발급 시점 내용. 발급 이력에 저장돼 다시 인쇄할 수 있다)
export const CERT_TITLE = { current: "재직증명서", career: "경력증명서", retire: "퇴직증명서" };
function buildCertHtml(snap) {
  const isCareer = snap.type === "career", isRetire = snap.type === "retire", docTitle = CERT_TITLE[snap.type] || "재직증명서";
  const period = (snap.resigned || isRetire) && snap.resignDate ? `${snap.applyDate || "-"} ~ ${snap.resignDate}${isRetire ? "" : " (퇴직)"}` : `${snap.applyDate || "-"} ~ 현재 (재직중)`;
  const stamp = COMPANY_INFO[snap.company] ? STAMP_IMAGES[COMPANY_INFO[snap.company].stampKey] : "";
  const row = (l, val) => val ? `<tr><td class="label">${l}</td><td>${esc(val)}</td></tr>` : "";
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><title>${docTitle} - ${esc(snap.name)}</title>
<style>
  body{font-family:"Malgun Gothic","Pretendard",sans-serif;padding:60px;color:#111}
  .no{text-align:right;font-size:13px;color:#444;margin-bottom:10px}
  h1{text-align:center;font-size:28px;letter-spacing:20px;margin-bottom:60px}
  table{width:100%;border-collapse:collapse;margin-bottom:40px}
  td{border:1px solid #333;padding:12px 16px;font-size:15px}
  td.label{background:#f2f2f2;width:160px;font-weight:700}
  .stmt{font-size:15px;line-height:1.8;margin:40px 0;text-align:center}
  .foot{margin-top:80px;text-align:center;font-size:15px;line-height:2}
  .foot .date{margin-bottom:40px}
  .ceo-line{display:inline-flex;align-items:center;gap:6px}
  .stamp-slot{position:relative;display:inline-block;width:64px;height:44px;text-align:center}
  .stamp-slot img{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:60px;mix-blend-mode:multiply}
  @media print{body{padding:30px}}
</style></head><body>
  ${snap.no ? `<div class="no">발급번호 ${esc(snap.no)}</div>` : ""}
  <h1>${docTitle}</h1>
  <table>
    ${row("성명", snap.name)}${row("생년월일", certBirth(snap))}${row("직위/직책", snap.position)}${row("담당업무", snap.duties)}${row("소속", snap.branch)}
    ${row(isCareer || isRetire ? "근무기간" : "재직기간", period)}${isRetire ? row("퇴직일", snap.resignDate) + row("퇴직 사유", snap.reason) : ""}${row("용도", snap.purpose || "기관제출용")}
  </table>
  <div class="stmt">${isRetire ? "위 사람은 위와 같이 본 회사에서 근무하다 퇴직하였음을 증명합니다." : isCareer ? "위 사람은 위와 같이 본 기관에서 근무하였음을 증명합니다." : "위 사람은 위와 같이 재직하고 있음을 증명합니다."}</div>
  <div class="foot"><div class="date">${esc(snap.issueDate || todayStr())}</div>
    ${snap.company ? `<div>회사명: ${esc(snap.company)}</div>` : ""}${snap.addr ? `<div>주소: ${esc(snap.addr)}</div>` : ""}
    ${snap.ceo ? `<div class="ceo-line">대표자: ${esc(snap.ceo)}<span class="stamp-slot">(인)${stamp ? `<img src="${stamp}">` : ""}</span></div>` : ""}
  </div>
  <script>window.onload=()=>window.print();<\/script></body></html>`;
}
// 발급번호: JP-연도-일련번호 (meta/counters 를 트랜잭션으로 증가)
async function nextCertNo() {
  const year = new Date().getFullYear(), key = "certIssue" + year;
  const n = await runTransaction(db, async (tx) => {
    const r = doc(db, "meta", "counters"), snap = await tx.get(r);
    const v = (snap.exists() ? Number(snap.data()[key] || 0) : 0) + 1;
    tx.set(r, { [key]: v }, { merge: true });
    return v;
  });
  return `JP-${year}-${String(n).padStart(4, "0")}`;
}
// 증명서에는 주민등록번호 대신 생년월일만 (예: 1970. 01. 06)
const dotDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) ? String(d).replace(/^(\d{4})-(\d{2})-(\d{2})$/, "$1. $2. $3") : "";
// 예전에 발급한 증명서(주민번호 앞자리를 담은 것)를 다시 인쇄할 때도 생년월일로 보여 줌
function certBirth(snap) {
  if (snap.birth) return snap.birth;
  const m = String(snap.rrn || "").match(/^(\d{6})/);
  return m ? dotDate(birthFromRrn(m[1], "")) || "(미등록)" : "(미등록)";
}
async function generateCert() {
  const e = cur.emp, v = (id) => $(id).value.trim();
  const snap = {
    type: certType, name: e.name, birth: dotDate(e.birthDate || birthFromRrn(cur.front, (cur.back || "")[0] || "") || ""),
    position: v("certPosition"), duties: v("certDuties"), branch: v("certBranch"), purpose: v("certPurpose") || "기관제출용",
    applyDate: $("certApplyDate").value || cur.pi.workStartDate || "", resignDate: (certType === "retire" ? $("certResignDate").value : "") || cur.pi.resignDate || "", resigned: e.status === "resigned",
    reason: certType === "retire" ? v("certReason") : "",
    issueDate: $("certIssueDate").value || todayStr(), company: v("certCompany"), ceo: v("certCeo"), addr: v("certAddr"),
  };
  if (certType === "retire" && !snap.resignDate) return toast("퇴직일을 넣어 주세요.", true);
  const w = window.open("", "_blank");   // 팝업 차단을 피하려고 클릭 직후에 먼저 연다
  if (!w) return toast("팝업이 차단됐습니다. 팝업을 허용한 뒤 다시 시도하세요.", true);
  try {
    snap.no = await nextCertNo();
    await addDoc(collection(db, "employees", cur.id, "certIssues"), {
      no: snap.no, type: snap.type, issuedDate: snap.issueDate, purpose: snap.purpose, companyName: snap.company, employeeName: e.name, snapshot: snap,
      issuedBy: auth.currentUser?.uid || "", issuedByName: state.me?.name || auth.currentUser?.email || "", createdAt: serverTimestamp(),
    });
    audit("cert_issue", { targetEmployeeId: cur.id, detail: `${snap.no} ${CERT_TITLE[snap.type] || "재직증명서"}` });
    w.document.write(buildCertHtml(snap)); w.document.close();
    $("dlgCert").close();
    mountRecords($("dRecords"), cur.emp);
  } catch (err) { console.error(err); w.close(); toast("발급번호를 만들지 못했습니다: " + errMsg(err), true); }
}
function reprintCert(issue) {
  if (!issue?.snapshot) return toast("저장된 내용이 없어 다시 인쇄할 수 없습니다.", true);
  const w = window.open("", "_blank");
  if (!w) return toast("팝업이 차단됐습니다. 팝업을 허용한 뒤 다시 시도하세요.", true);
  w.document.write(buildCertHtml(issue.snapshot)); w.document.close();
  audit("cert_issue", { targetEmployeeId: cur.id, detail: `${issue.no} 다시 인쇄` });
}
initRecords({ reprint: reprintCert });
