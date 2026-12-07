#!/usr/bin/env node
// 가림이 첨삭 품질을 떨어뜨리는지 실측(2026-12-07).
//   같은 글을 네 번 첨삭한다 — A1·A2 원문(같은 글 다시 채점 흔들림 = 바닥), B 기본 가림(배포 그대로, 명단 없음), C 반 명단 가림.
//   ① 점수: |A1−A2| 를 바닥으로 |A1−B|·|A1−C| 를 비교한다.
//   ② 첨삭 문장: 다른 모델(심판)이 원문을 보고, 어느 쪽 글인지 모른 채(순서 무작위) 두 첨삭을 비교한다.
//      A1↔A2 가 «같은 조건끼리의 차이»(바닥), A1↔B·A1↔C 가 가림 때문에 생긴 차이.
//   실제 프롬프트·시스템 안내·정규화는 배포 코드(functions/feedback.js·index.js)와 같다. 싹DB 루브릭 문맥만 빼고 네 조건 모두 같게 둔다.
// 쓰기: ANTHROPIC_API_KEY=… node scripts/mask-quality-check.mjs --judge-model <모델> [--out 결과.json] [--only n01,w01] [--conc 4]
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FN = join(dirname(fileURLToPath(import.meta.url)), "..", "functions");
const require = createRequire(join(FN, "index.js"));
const Anthropic = require("@anthropic-ai/sdk");
const FB = require("./feedback.js");
const { maskDeep } = await import(join(FN, "pii-deep.mjs"));
const { maskPII } = await import(join(FN, "pii.mjs"));

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const MODEL = process.env.AI_MODEL || "claude-haiku-5-5"; // 배포 변수와 같은 기본값(functions/index.js AI_MODEL)
const JUDGE = arg("--judge-model");
const OUT = arg("--out", "mask-quality-result.json");
const CONC = Number(arg("--conc", 4));
const ONLY = arg("--only", "") ? new Set(arg("--only").split(",")) : null;
if (!JUDGE) { console.error("--judge-model 필요"); process.exit(2); }
if (!process.env.ANTHROPIC_API_KEY) { console.error("ANTHROPIC_API_KEY 필요"); process.exit(2); }

const data = JSON.parse(readFileSync(join(FN, "test-data", "mask-quality-essays.json"), "utf8"));
const essays = data.essays.filter((e) => !ONLY || ONLY.has(e.id));
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY.trim(), maxRetries: 3, timeout: 120000 });

// functions/index.js 와 같은 문장(바뀌면 여기도 맞춘다)
const CHILD_SAFETY =
  "사용자는 한국 초등학생이다. 아이에게 맞는 쉬운 말로, 다정하고 안전하게 답한다. 폭력·성적·위험한 내용, 개인정보를 묻거나 만들어 내는 말은 하지 않는다. " +
  "글 속 «ㅇㅇㅇ»는 개인정보를 가린 자리다 — 고치라고 하지 말고, 그 자리에 무엇이 있었는지 짐작하지도 마라.";
const ANALYZER = "당신은 초등학생 글쓰기를 평가하는 전문가입니다. 반드시 요청된 JSON 형식으로만 응답하세요. JSON 외의 텍스트는 절대 포함하지 마세요. 한국어로 답변하세요. 평가는 공정하고 구체적이어야 합니다.";
const GRADE = "elementary_3_4", IDEAL = 350;

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

async function analyze(text, topic, wordCount) {
  const prompt = maskPII(FB.buildAnalysisPrompt({ grade: "초3-4", topic, text, wordCount, idealWordCount: IDEAL, genre: null, goal: null, focus: [], ssakContext: "" })).text; // 배포판 callAI 의 2차 그물과 같게
  for (let t = 1; t <= 3; t++) {
    const res = await client.messages.create({ model: MODEL, max_tokens: 4096, system: CHILD_SAFETY + "\n\n" + ANALYZER, output_config: { effort: "low" }, messages: [{ role: "user", content: prompt }] });
    const s = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    const m = s.match(/\{[\s\S]*\}/);
    try { const p = JSON.parse(m[0]); if (p && typeof p.scores === "object") return FB.normalizeAnalysis(p, text, {}); } catch { /* 다시 */ }
  }
  throw new Error("첨삭 JSON 실패");
}

const render = (r) => [
  `점수 ${r.score}`,
  `총평: ${r.overallFeedback}`,
  ...r.strengthItems.map((x, i) => `잘한 점${i + 1}: ${x.text}${x.quote ? ` («${x.quote}»)` : ""}`),
  ...r.nextSteps.map((x, i) => `고칠 것${i + 1}: ${x.why}${x.quote ? ` («${x.quote}»)` : ""} / 질문: ${x.hint}${x.example ? ` / 예시: ${x.example}` : ""}`),
  ...r.spelling.map((x) => `맞춤법: ${x.original} → ${x.suggestion}`),
].join("\n");

async function judge(e, ra, rb) {
  const flip = Math.random() < 0.5; const [X, Y] = flip ? [rb, ra] : [ra, rb];
  const prompt = `초등학교 3~4학년 학생이 쓴 글과, AI 가 그 글에 준 첨삭 두 개(X·Y)가 있다. 첨삭 중 어떤 것은 이름·지역 등을 «ㅇㅇㅇ»로 가린 글을 보고 만든 것일 수 있다 — 가려진 자리를 지적하지 않은 건 정상이다.
담임 교사의 눈으로, 이 학생에게 어느 첨삭이 더 정확하고(글 내용을 바르게 이해했나) 쓸모 있는지(구체적인 칭찬·고칠 점·질문) 판단하라. 비슷하면 tie.
또 각 첨삭에 «글의 일부가 가려져서 생긴 듯한 잘못»(누가 누군지 헷갈림, 인물·관계를 놓침, 가린 자리를 고치라고 함, 이상한 인용, 내용 오해)이 있는지 none/minor/major 로 매겨라.
[학생 글] 주제: ${e.topic}\n"""${e.text}"""\n\n[첨삭 X]\n${render(X)}\n\n[첨삭 Y]\n${render(Y)}
JSON 만: {"better":"X|Y|tie","harmX":"none|minor|major","harmY":"none|minor|major","why":"한 문장"}`;
  for (let t = 1; t <= 3; t++) {
    const res = await client.messages.create({ model: JUDGE, max_tokens: 1024, messages: [{ role: "user", content: prompt }] });
    const s = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    try {
      const j = JSON.parse(s.match(/\{[\s\S]*\}/)[0]);
      const unflip = (v) => (v === "tie" ? "tie" : (v === "X") !== flip ? "ref" : "cand"); // ref = 앞(A1), cand = 뒤
      return { better: unflip(j.better), harmRef: flip ? j.harmY : j.harmX, harmCand: flip ? j.harmX : j.harmY, why: j.why };
    } catch { /* 다시 */ }
  }
  return { better: "error" };
}

const t0 = Date.now();
const rows = await pool(essays, CONC, async (e) => {
  const wc = e.text.replace(/\s/g, "").length;
  const B = (await maskDeep(e.text, {})).text;
  const C = (await maskDeep(e.text, { rosterNames: data.roster })).text;
  const topicB = (await maskDeep(e.topic, {})).text, topicC = (await maskDeep(e.topic, { rosterNames: data.roster })).text;
  const [a1, a2, b, c] = await Promise.all([analyze(e.text, e.topic, wc), analyze(e.text, e.topic, wc), analyze(B, topicB, wc), analyze(C, topicC, wc)]);
  const [jAA, jAB, jAC] = await Promise.all([judge(e, a1, a2), judge(e, a1, b), judge(e, a1, c)]);
  const masked = (s) => (s.match(/ㅇㅇㅇ/g) || []).length;
  process.stderr.write(`${e.id} A1 ${a1.score} A2 ${a2.score} B ${b.score} C ${c.score} | 가림 B${masked(B)} C${masked(C)}\n`);
  return { id: e.id, kind: e.kind, textB: B, textC: C, maskB: masked(B), maskC: masked(C), score: { a1: a1.score, a2: a2.score, b: b.score, c: c.score }, judge: { aa: jAA, ab: jAB, ac: jAC }, fb: { a1: render(a1), b: render(b), c: render(c) } };
});

const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
const sumUp = (rs) => {
  const d = (k) => mean(rs.map((r) => Math.abs(r.score.a1 - r.score[k])));
  const sd = (k) => mean(rs.map((r) => r.score[k] - r.score.a1)); // + 면 가린 쪽이 더 높음
  const j = (k) => {
    const v = rs.map((r) => r.judge[k]).filter((x) => x.better !== "error");
    const cnt = (f) => v.filter(f).length;
    return { n: v.length, refBetter: cnt((x) => x.better === "ref"), candBetter: cnt((x) => x.better === "cand"), tie: cnt((x) => x.better === "tie"),
      harmCand: { minor: cnt((x) => x.harmCand === "minor"), major: cnt((x) => x.harmCand === "major") }, harmRef: { minor: cnt((x) => x.harmRef === "minor"), major: cnt((x) => x.harmRef === "major") } };
  };
  return { n: rs.length, absDiff: { a2: +d("a2").toFixed(2), b: +d("b").toFixed(2), c: +d("c").toFixed(2) }, signedDiff: { a2: +sd("a2").toFixed(2), b: +sd("b").toFixed(2), c: +sd("c").toFixed(2) },
    masks: { b: +mean(rs.map((r) => r.maskB)).toFixed(1), c: +mean(rs.map((r) => r.maskC)).toFixed(1) }, judge: { aa: j("aa"), ab: j("ab"), ac: j("ac") } };
};
const summary = { model: MODEL, judge: JUDGE, at: new Date().toISOString(), secs: Math.round((Date.now() - t0) / 1000), all: sumUp(rows) };
for (const k of ["name", "wordname", "clean"]) summary[k] = sumUp(rows.filter((r) => r.kind === k));
writeFileSync(OUT, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
