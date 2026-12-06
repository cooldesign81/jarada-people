// 월 급여 계산 (순수 함수 — 화면/Firebase 없이 테스트 가능)
// 엑셀 ‘통합 급여 계산’ 양식을 그대로 옮긴 것:
//   인센티브 = (총인원 − 기준인원 − 신규, 0 아래면 0) × 인당 단가 + 추가 time × time 단가 − 제외 time × time 단가
//   추가 time = 신규 명단 + 휴원생 명단 + 이동나간 명단,  제외 time = 연장 / 휴원 후 등록 / 이동해온 명단
//   time 단가는 보통 인당 단가 ÷ 4 (50,000 → 12,500)
//   원장(인원제): 기본급 대신 (총인원 − 신규) × 인당 단가, 인센티브는 time 만
//   샘플수업 = 횟수 × 샘플 단가,  총급여 = 기본급 + 인센티브 + 샘플 + 기타 항목
//   4대보험 적용금액 = 총급여 − (4대보험에서 빼는 항목, 예: 자기계발비). 직접 적으면 그 금액, 나머지는 3.3%
import { num } from "./payroll-calc.js";

export const PAY_MODES = { inc: "기본급 + 인센티브", head: "원장 인원제", fixed: "고정급" };

const n0 = (v) => num(v);
export const timeSums = (t = {}) => {
  const plus = n0(t.new) + n0(t.rest) + n0(t.out), minus = n0(t.ex);
  return { plus, minus, net: plus - minus };
};

export function calcRow(r = {}) {
  const n = r.n || {}, mode = PAY_MODES[r.mode] ? r.mode : "inc";
  const unit = n0(r.unit), tunit = r.tunit === "" || r.tunit == null ? unit / 4 : n0(r.tunit), sunit = n0(r.sunit);
  const { plus, minus, net } = timeSums(r.t);
  let base = n0(r.base), headN = 0, incN = 0, inc = 0;
  if (mode === "head") { headN = n0(n.tot) - n0(n.new); base = headN * unit; inc = net * tunit; }
  else if (mode === "inc") { incN = Math.max(0, n0(n.tot) - n0(r.thr) - n0(n.new)); inc = incN * unit + net * tunit; }   // 기준 인원보다 적으면 인원 몫은 0
  const sample = n0(n.smp) * sunit;
  const extras = (r.ex || []).filter((x) => x && (x.l || n0(x.a)));
  const extraSum = extras.reduce((s, x) => s + n0(x.a), 0);
  const noIns = extras.filter((x) => x.ni).reduce((s, x) => s + n0(x.a), 0);
  const total = Math.round(base + inc + sample + extraSum);
  const insFixed = r.ins !== "" && r.ins != null;
  const insured = insFixed ? n0(r.ins) : total - noIns;
  const split = (r.split || []).filter((s) => s && s.org && n0(s.a));
  const splitSum = split.reduce((s, x) => s + n0(x.a), 0);
  return {
    mode, base: Math.round(base), headN, incN, plus, minus, net, unit, tunit, sunit,
    inc: Math.round(inc), sample: Math.round(sample), extraSum: Math.round(extraSum), noIns: Math.round(noIns),
    total, insured: Math.round(insured), rest33: insFixed ? Math.round(total - insured) : 0, insFixed,
    split, own: Math.round(total - splitSum),
  };
}

// 화면·엑셀에 보여 줄 식 (예: (58 − 40 − 0) × 50,000 + 3 × 12,500 − 3 × 12,500)
const f = (v) => Math.round(n0(v)).toLocaleString("ko-KR");
export function incFormula(r = {}) {
  const c = calcRow(r), n = r.n || {};
  const tp = `${c.plus ? ` + ${c.plus} × ${f(c.tunit)}` : ""}${c.minus ? ` − ${c.minus} × ${f(c.tunit)}` : ""}`;
  if (c.mode === "head") return { base: `(${n0(n.tot)} − ${n0(n.new)}) × ${f(c.unit)}`, inc: tp ? tp.replace(/^ \+ /, "") : "0" };
  if (c.mode === "fixed") return { base: "", inc: "" };
  return { base: "", inc: `(${n0(n.tot)} − ${n0(r.thr)} − ${n0(n.new)}) × ${f(c.unit)}${tp}` };
}

// 새 달의 행: 지난달 행이 있으면 규칙·매달 항목을 이어받고(학생 수·time은 비움), 없으면 직원 급여 정보로 시작
export function seedRow(emp = {}, comp = {}, prev = null) {
  if (prev) {
    return {
      name: emp.name || prev.name || "", pos: emp.position || prev.pos || "", org: emp.orgId || prev.org || "",
      mode: prev.mode || "inc", base: prev.base ?? "", thr: prev.thr ?? "", unit: prev.unit ?? "", tunit: prev.tunit ?? "", sunit: prev.sunit ?? "",
      n: { tot: "", new: "", rest: "", smp: "" }, t: { new: "", rest: "", out: "", ex: "" },
      ex: (prev.ex || []).filter((x) => x && x.l).map((x) => ({ l: x.l, a: x.m ? x.a ?? "" : "", m: !!x.m, ni: !!x.ni })),
      ins: prev.insKeep ? prev.ins ?? "" : "", insKeep: !!prev.insKeep, split: (prev.split || []).map((s) => ({ org: s.org, a: s.keep ? s.a : "", keep: !!s.keep })),
      memo: "", skip: !!prev.skip,
    };
  }
  const thr = comp.incentiveThreshold ?? "", unit = comp.incentiveAmount ?? "";
  const ex = [];
  if (n0(comp.mealAllowance)) ex.push({ l: "식대", a: n0(comp.mealAllowance), m: true, ni: false });
  for (const k of [1, 2, 3]) {
    const a = comp["additionalSalary" + k] ?? (k === 1 ? comp.additionalSalary ?? comp.additional : undefined);
    if (n0(a) || comp["additionalLabel" + k]) ex.push({ l: comp["additionalLabel" + k] || `추가급여${k}`, a: n0(a) || "", m: true, ni: false });
  }
  return {
    name: emp.name || "", pos: emp.position || "", org: emp.orgId || "",
    mode: n0(thr) || n0(unit) ? "inc" : "fixed", base: comp.baseSalary ?? "", thr: String(thr ?? "").replace(/[^\d.]/g, ""), unit, tunit: "", sunit: 10000,
    n: { tot: "", new: "", rest: "", smp: "" }, t: { new: "", rest: "", out: "", ex: "" },
    ex, ins: "", insKeep: false, split: [], memo: "", skip: false,
  };
}
