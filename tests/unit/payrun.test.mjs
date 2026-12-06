// 엑셀 ‘통합 급여 계산’ 양식과 같은 값이 나오는지 (숫자는 예시)
import { calcRow, incFormula, seedRow } from "../../js/payrun-calc.js";
let f = 0; const eq = (n, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); if (!ok) f++; console.log(ok ? "PASS" : "FAIL", n, ok ? "" : JSON.stringify(a) + " != " + JSON.stringify(b)); };

// 부원장형: 기본급 + (총원-40-신규)×50,000 + 추가 time×12,500 − 제외 time×12,500 + 일요수업, 자기계발비는 4대보험에서 뺌
const a = { mode: "inc", base: 2000000, thr: 40, unit: 50000, sunit: 0, n: { tot: 58, new: 0, smp: 3 }, t: { new: 0, rest: 2, out: 0, ex: 3 },
  ex: [{ l: "추가 근무(일요수업)", a: 300000 }, { l: "자기 개발비", a: 100000, ni: true }] };
const ca = calcRow(a);
eq("incentive", ca.inc, 18 * 50000 + 2 * 12500 - 3 * 12500);
eq("time unit = unit/4", ca.tunit, 12500);
eq("total", ca.total, 2000000 + ca.inc + 400000);
eq("insured excludes 자기개발비", ca.insured, ca.total - 100000);
eq("formula", incFormula(a).inc, "(58 − 40 − 0) × 50,000 + 2 × 12,500 − 3 × 12,500");

// 원장 인원제: (총인원−신규)×50,000 + time
const h = { mode: "head", unit: 50000, n: { tot: 20, new: 0 }, t: { new: 1, rest: 0, out: 0, ex: 1 } };
const ch = calcRow(h);
eq("head base", ch.base, 1000000); eq("head inc", ch.inc, 0); eq("head total", ch.total, 1000000);

// 4대보험 금액을 직접 적으면 나머지는 3.3%
const k = { mode: "inc", base: 1000000, thr: 40, unit: 40000, tunit: 10000, sunit: 10000, n: { tot: 50, new: 1, smp: 2 }, t: { ex: 4 }, ins: 900000 };
const ck = calcRow(k);
eq("custom tunit", ck.inc, 9 * 40000 - 4 * 10000);
eq("sample", ck.sample, 20000);
eq("3.3%", [ck.insured, ck.rest33], [900000, ck.total - 900000]);

// 고정급, 원별 나눔
const x = calcRow({ mode: "fixed", base: 2000000, split: [{ org: "daechi", a: 500000 }] });
eq("fixed total", x.total, 2000000); eq("own part", x.own, 1500000);

// 새 달: 급여 정보에서 시작 / 지난달 이어받기
const s = seedRow({ name: "홍길동", orgId: "pc" }, { baseSalary: 2400000, incentiveThreshold: "40명", incentiveAmount: 50000, additionalLabel1: "품위유지비", additionalSalary1: 100000 });
eq("seed from comp", [s.mode, s.thr, s.unit, s.ex[0].l, s.ex[0].a, s.ex[0].m], ["inc", "40", 50000, "품위유지비", 100000, true]);
const p = seedRow({ name: "홍길동" }, {}, { ...a, ex: [{ l: "품위유지비", a: 100000, m: true }, { l: "상여금", a: 50000 }], n: { tot: 58 } });
eq("prev keeps monthly only", p.ex.map((e) => e.a), [100000, ""]);
eq("prev resets counts", p.n.tot, "");
eq("below threshold → 0", calcRow({ mode: "inc", base: 1, thr: 33, unit: 40000, n: { tot: 20 } }).inc, 0);
eq("prev keeps rule", [p.thr, p.unit, p.base], [40, 50000, 2000000]);
process.exit(f ? 1 : 0);
