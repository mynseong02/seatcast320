"use strict";
/* 320 좌석예보 화면 (설계서 3쪽: 정류장 선택 → 정류장 화면 → 시간대별 기록)
   - 공공 API를 부르지 않는다. web/data/*.json(저장한 기록)과, 수집 PC에서 실행할 때만 /api/live를 읽는다.
   - 기록 재생: 실제로 수집한 날의 한 시각을 골라 그때 화면을 다시 만든다. 만석 기록과 예상 표는
     '그날 이전 기록'만으로 만든 것을 쓴다(그날 아침 앱이 보여 줬을 값). */

const S = {
  meta: null, history: null, judged: null, dayRows: {},
  mode: "replay", day: "2026-11-03", t: "07:17:30",
  live: null, liveErr: false, liveTimer: null, reveal: false, route: ["home"], timeErr: "",
};
const app = document.getElementById("app");
const WD = "일월화수목금토";

const sec = (x) => { const p = x.split(":").map(Number); return p[0] * 3600 + p[1] * 60 + (p[2] || 0); };
const hms = (x) => { x = Math.max(0, Math.round(x)); return [Math.floor(x / 3600), Math.floor(x % 3600 / 60), x % 60].map((v) => String(v).padStart(2, "0")).join(":"); };
const hm = (x) => hms(x).slice(0, 5);
const slotOf = (x) => hm(Math.floor(x / 1800) * 1800);
const slotLabel = (slot) => `${slot}~${hm(sec(slot) + 1800)}`;
const dayLabel = (d) => `${d.slice(5)}(${WD[new Date(d + "T00:00:00").getDay()]})`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const r0 = (x) => Math.round(x);

async function getJSON(u) {
  const r = await fetch(u, { cache: "no-store" });
  if (!r.ok) throw new Error(`${u}: ${r.status}`);
  return r.json();
}

/* ---------- 주소(#)와 상태 ---------- */
function readHash() {
  const [path, q] = location.hash.replace(/^#/, "").split("?");
  const parts = (path || "/").split("/").filter(Boolean);
  S.route = parts.length ? parts : ["home"];
  const p = new URLSearchParams(q || "");
  if (p.get("mode")) S.mode = p.get("mode") === "live" ? "live" : "replay";
  if (p.get("day") && S.meta.days.some((d) => d.day === p.get("day"))) S.day = p.get("day");
  if (p.get("t") && /^\d\d:\d\d(:\d\d)?$/.test(p.get("t"))) S.t = p.get("t").length === 5 ? p.get("t") + ":00" : p.get("t");
}
function href(route) {
  const q = S.mode === "live" ? "mode=live" : `mode=replay&day=${S.day}&t=${S.t}`;
  return `#/${route}?${q}`;
}
function go(route) { location.hash = href(route); }

async function loadDay(d) {
  if (!S.dayRows[d]) S.dayRows[d] = await getJSON(`data/day/${d}.json`);
  return S.dayRows[d];
}
async function loadJudged() {
  if (!S.judged) S.judged = await getJSON("data/judged.json");
  return S.judged;
}
async function loadLive() {
  try {
    S.live = await getJSON("api/live");
    S.liveErr = !!S.live.error;
  } catch (e) {
    S.live = null; S.liveErr = true;
  }
}

/* ---------- 계산: 가장 가까운 320번 (FR1) ---------- */
function nearestBus(rows, T, stopId) {
  const M = S.meta, polls = M.polls, off = M.offsets[stopId];
  const lhInSecond = M.offsets[polls[0]][polls[1]]; // 첫 조회 정류장(LH7단지)이 둘째 조회에서 갖는 r
  const last = new Map();
  for (const r of rows) {
    const t = sec(r[0]);
    if (t > T) break;
    if (t < T - 900) continue;
    last.set(r[1] + "|" + r[2], { t, poll: r[1], bus: r[2], seats: r[3], rest: r[4], latest: r[5] });
  }
  let newest = -1;
  for (const o of last.values()) newest = Math.max(newest, o.t);
  if (newest < 0 || T - newest > 90) return { bus: null, newest: newest < 0 ? null : newest };
  const byBus = new Map();
  for (const o of last.values()) {
    if (newest - o.t > 75) continue;
    const pid = polls[o.poll];
    let steps = null;
    if (off[pid] !== undefined) steps = o.rest - off[pid];
    else if (o.poll === 0 && off[polls[1]] !== undefined) steps = o.rest + (lhInSecond - off[polls[1]]);
    if (steps === null || steps < 1) continue;
    const prev = byBus.get(o.bus);
    if (!prev || o.t > prev.t) byBus.set(o.bus, { ...o, steps });
  }
  const list = [...byBus.values()].sort((a, b) => a.steps - b.steps);
  return { bus: list[0] || null, newest };
}

/* ---------- 계산: 만석 기록 (FR2) · 도착 예상 (FR3) ---------- */
function historyKey() { return S.mode === "live" ? "latest" : S.day; }
function fr2(stopId, slot) {
  const h = S.history[historyKey()];
  return { cell: h.fr2[`${stopId}|${slot}`], total: h.fr2[`${stopId}|전체`], nDays: h.n_days };
}
function fr3(steps, slotT, seats) {
  const ss = S.meta.show_steps;
  if (steps > Math.max(...ss)) return { far: true, max: Math.max(...ss) };
  if (!ss.includes(steps)) return { hidden: true };
  const h = S.history[historyKey()];
  let d = h.fine[`${steps}|${slotT}`], src = "시간대";
  if (!d) { d = h.coarse[String(steps)]; src = "거리"; }
  if (!d) return { none: true };
  const pred = Math.max(0, seats - d[0]);
  const b = h.bands[String(steps)];
  return { pred, mean: d[0], n: d[1], src, band: b ? [Math.max(0, pred + b[0]), Math.max(0, pred + b[1]), b[2]] : null };
}

/* ---------- 상태 문구 ---------- */
function lastCollectedDay() {
  const ds = S.meta.days.filter((d) => d.calls > 0);
  return ds.length ? ds[ds.length - 1].day : "-";
}
function liveState() {
  if (S.liveErr || !S.live) {
    return { kind: "off", html: "실시간 정보는 수집 PC에서 앱 서버를 실행할 때만 볼 수 있습니다(이 주소는 저장한 기록만 제공합니다). 위에서 <b>기록 재생</b>을 고르면 실제 수집 기록으로 같은 화면을 확인할 수 있습니다." };
  }
  const L = S.live, now = sec(L.now.slice(11)), [ws, we] = S.meta.window.map(sec);
  if (L.weekday >= 5) return { kind: "out", html: `수집 시간이 아님 · 주말에는 수집하지 않습니다 (마지막 수집 날짜 ${dayLabel(lastCollectedDay())})` };
  if (now < ws || now >= we) {
    const lc = L.last_call ? `마지막 조회 ${L.last_call.slice(0, 5)}` : `마지막 수집 날짜 ${dayLabel(lastCollectedDay())}`;
    return { kind: "out", html: `수집 시간이 아님 (평일 ${S.meta.window[0]}~${S.meta.window[1]}) · ${lc}` };
  }
  if (!L.last_call) return { kind: "none", html: `오늘 수집 없음 · 마지막 수집 날짜 ${dayLabel(lastCollectedDay())}. 오늘은 만석 집계에서 빠집니다.` };
  const age = now - sec(L.last_call);
  return { kind: "on", age, now, html: `오늘 수집 중 · ${L.last_call} 조회` + (age >= 120 ? ` <b>(${Math.floor(age / 60)}분 전 정보)</b>` : "") };
}

/* ---------- 공통 조각 ---------- */
function modeBox(withStops) {
  const days = S.meta.days;
  const opts = days.map((d) => `<option value="${d.day}" ${d.day === S.day ? "selected" : ""}>${dayLabel(d.day)}${d.included ? "" : ` · 집계 제외(호출 ${r0(d.ratio * 100)}%)`}</option>`).join("");
  return `
  <div class="modes" role="group" aria-label="보기 방식">
    <button data-mode="live" aria-pressed="${S.mode === "live"}">실시간</button>
    <button data-mode="replay" aria-pressed="${S.mode === "replay"}">기록 재생</button>
  </div>
  ${S.mode === "replay" ? `
  <div class="card">
    <div class="row">
      <div><label for="day">날짜</label><select id="day">${opts}</select></div>
      <div><label for="time">시각 (07:00~10:00)</label><input id="time" type="time" step="30" min="07:00" max="10:00" value="${S.t}"></div>
    </div>
    ${S.timeErr ? `<p class="status warn" role="alert">${esc(S.timeErr)}</p>` : ""}
    ${withStops ? `<button id="example" style="width:100%;margin-top:8px">확인용 예시: 11-03(화) 07:17:30 · LH7단지</button>` : ""}
  </div>` : ""}`;
}

function bindMode(route) {
  app.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => {
    S.mode = b.dataset.mode; S.reveal = false; go(route);
  }));
  const day = app.querySelector("#day"), time = app.querySelector("#time"), ex = app.querySelector("#example");
  if (day) day.addEventListener("change", () => { S.day = day.value; S.reveal = false; go(route); });
  if (time) time.addEventListener("change", () => setTime(time.value, route));
  if (ex) ex.addEventListener("click", () => { S.mode = "replay"; S.day = "2026-11-03"; S.t = "07:17:30"; S.reveal = false; go("stop/161000451"); });
}

function setTime(v, route) {
  if (!v) return;
  const t = sec(v.length === 5 ? v + ":00" : v), [ws, we] = S.meta.window.map(sec);
  if (t < ws || t > we) { S.timeErr = `수집 시각(${S.meta.window[0]}~${S.meta.window[1]}) 안의 시각을 골라 주세요.`; render(); return; }
  S.timeErr = ""; S.t = hms(t); S.reveal = false; go(route);
}

/* ---------- 화면 1: 정류장 선택 ---------- */
function renderHome() {
  const replayNote = S.mode === "replay"
    ? `<p class="status replay">기록 재생 · <b>${dayLabel(S.day)} ${S.t}</b>의 실제 수집 기록으로 화면을 보여 줍니다.</p>`
    : `<p class="status ${liveState().kind === "on" ? "" : "warn"}">${liveState().html}</p>`;
  app.innerHTML = `
  <h1>내 정류장 고르기</h1>
  <p class="muted">320번 송도 방향. 정류장을 고르면 다가오는 버스의 좌석, 이 시간대 만석 기록, 도착 때 예상 좌석을 한 화면에 보여 줍니다.</p>
  ${modeBox(true)}
  ${replayNote}
  <div class="stops">
    ${S.meta.stops.map((s) => `<a href="${href("stop/" + s.id)}"><span class="nm">${esc(s.name)}</span>
      <span class="badge">${s.fr3 ? "좌석 · 만석 기록 · 도착 예상" : "좌석 · 만석 기록"}</span></a>`).join("")}
  </div>
  <p class="rule">도착 예상은 LH7단지에서만 제공합니다(설계서 범위). 그린나래지하차도는 조회 기준 정류장이라 만석 판정을 하지 않습니다.</p>`;
  bindMode("");
}

/* ---------- 화면 2: 정류장 화면 ---------- */
async function renderStop(stopId) {
  const stop = S.meta.stops.find((s) => s.id === stopId);
  if (!stop) { app.innerHTML = `<p>없는 정류장입니다.</p><a class="link" href="${href("")}">정류장 선택으로</a>`; return; }
  let rows = [], T, status, collecting = true;
  if (S.mode === "replay") {
    rows = await loadDay(S.day);
    T = sec(S.t);
    const di = S.meta.days.find((d) => d.day === S.day);
    status = `<p class="status replay">기록 재생 · <b>${dayLabel(S.day)} ${S.t}</b> 기준 (실제 수집 기록)` +
      (di && !di.included ? `<br>이 날은 호출이 계획의 ${r0(di.ratio * 100)}%라 만석 집계에서 빠진 날입니다.` : "") + "</p>";
  } else {
    if (!S.live) await loadLive();
    const ls = liveState();
    status = `<p class="status ${ls.kind === "on" ? "" : "warn"}">${ls.html}</p>`;
    collecting = ls.kind === "on";
    if (collecting) { rows = S.live.rows; T = ls.now; }
  }

  let fr1Html, fr2Html, fr3Html = "", revealHtml = "";
  if (!collecting) {
    fr1Html = `<div class="card fr1"><span class="tag">현재 좌석</span><div class="mid">지금은 보여 줄 현재 좌석이 없습니다</div>
      <p class="muted small">시간대별 만석 기록은 아래에서 볼 수 있습니다.</p></div>`;
    fr2Html = "";
  } else {
    const nb = nearestBus(rows, T, stopId);
    const b = nb.bus;
    if (!b) {
      fr1Html = `<div class="card fr1"><span class="tag">현재 좌석</span><div class="mid">다가오는 320번 정보 없음</div>
        <p class="muted small">${nb.newest !== null ? `마지막으로 보인 시각 ${hms(nb.newest)} · ` : ""}잠시 뒤 다시 확인해 주세요.</p></div>`;
      const sl = slotOf(T);
      fr2Html = fr2Card(stopId, sl, "지금 시간대");
    } else {
      const age = T - b.t;
      const seats = b.seats === null ? `<span class="mid">좌석 정보 없음</span>` : `현재 <span class="big">${b.seats}석</span>`;
      fr1Html = `<div class="card fr1"><span class="tag">현재 좌석</span>
        <div>${seats} · <b>${b.steps}정거장 전</b></div>
        <div class="muted small">방금 지남: ${esc(S.meta.names[b.latest] || "-")}</div>
        <div class="muted small">${hms(b.t)} 조회${age >= 120 ? ` · <b>${Math.floor(age / 60)}분 전 정보</b>` : age >= 30 ? ` · ${age}초 전` : ""}</div></div>`;
      const eta = T + b.steps * S.meta.min_per_stop * 60;
      fr2Html = fr2Card(stopId, slotOf(eta), `이 버스가 도착할 시간대 (약 ${hm(eta)})`);
      if (stop.fr3) {
        if (b.seats === null) fr3Html = `<div class="card fr3"><span class="tag">도착 예상</span><div>좌석 정보가 없어 예상하지 않습니다.</div></div>`;
        else {
          const e = fr3(b.steps, slotOf(b.t), b.seats);
          if (e.far) fr3Html = `<div class="card fr3"><span class="tag">도착 예상</span><div>아직 ${b.steps}정거장 전이라 예상하지 않습니다.</div><p class="muted small">${e.max}정거장 이내로 오면 표시합니다. 지난 기록으로 정확도를 확인한 거리가 ${e.max}정거장 전까지입니다.</p></div>`;
          else if (e.hidden) fr3Html = `<div class="card fr3"><span class="tag">도착 예상</span><div>곧 도착합니다. 현재 좌석을 보세요.</div></div>`;
          else if (e.none) fr3Html = `<div class="card fr3"><span class="tag">도착 예상</span><div class="mid">예상 불가</div><p class="muted small">이 거리의 지난 기록이 ${S.meta.rules.min_coarse}개 미만이라 숫자를 만들지 않습니다.</p></div>`;
          else {
            fr3Html = `<div class="card fr3"><span class="tag">도착 예상 · 지난 기록 기반</span>
              <div>예상 도착 때 <span class="big">약 ${r0(e.pred)}석</span></div>
              ${e.band ? `<div>지난 기록 10번 중 8번은 <b>${r0(e.band[0])}~${r0(e.band[1])}석</b></div>` : `<div class="muted small">예상 범위를 만들 기록이 아직 부족합니다.</div>`}
              <p class="muted small">근거: ${e.src === "시간대" ? `${slotOf(b.t)}대 ` : ""}${b.steps}정거장 전 버스는 LH7단지까지 평균 ${f1(e.mean)}석 줄었음 (기록 ${e.n}개). 현재 ${b.seats}석 − ${f1(e.mean)}석.</p></div>`;
          }
        }
      }
      if (S.mode === "replay") revealHtml = await revealCard(stopId, b, T, stop.fr3);
    }
  }

  app.innerHTML = `
  <a class="back" href="${href("")}">‹ 정류장 선택</a>
  <h1>${esc(stop.name)} <span class="muted small">(송도 방향)</span></h1>
  ${modeBox(false)}
  ${status}
  ${S.mode === "replay" ? `<div class="step" role="group" aria-label="시각 이동">
    <button data-dt="-60">−1분</button><button data-dt="-30">−30초</button><button data-dt="30">+30초</button><button data-dt="60">+1분</button></div>` : ""}
  ${fr1Html}${fr2Html}${fr3Html}${revealHtml}
  <a class="link" href="${href("stop/" + stopId + "/slots")}">시간대별 기록 보기 ›</a>`;
  bindMode("stop/" + stopId);
  app.querySelectorAll("[data-dt]").forEach((x) => x.addEventListener("click", () => setTime(hms(sec(S.t) + Number(x.dataset.dt)), "stop/" + stopId)));
  const rb = app.querySelector("#reveal");
  if (rb) rb.addEventListener("click", () => { S.reveal = true; renderStop(stopId); });
  scheduleLive(() => renderStop(stopId));
}

function fr2Card(stopId, slot, why) {
  const { cell, nDays } = fr2(stopId, slot);
  const ref = nDays < 5 ? ` <b>기록 ${nDays}일 · 참고용</b>` : "";
  if (!cell || cell.n === 0) {
    return `<div class="card fr2"><span class="tag">만석 기록</span><div class="mid">${slotLabel(slot)} · 이 시간대 판정 기록 없음</div>
      <p class="rule">${esc(why)} · 기록 ${nDays}일 기준${ref}</p></div>`;
  }
  return `<div class="card fr2"><span class="tag">만석 기록</span>
    <div class="muted small">${esc(why)}</div>
    <div class="mid">${slotLabel(slot)} · ${cell.N}일 중 ${cell.M}일 만석 출발</div>
    <div>(${cell.n}회 중 ${cell.m}회) · 3석 이하 도착 ${cell.arr_le3}회</div>
    <p class="rule">만석 = 정류장을 떠날 때 0석 · 판정 불가 ${cell.undecided}회 제외 · 집계 ${nDays}일 중 이 시간대 기록이 있는 날 ${cell.N}일${nDays < 5 ? " · <b>참고용</b>" : ""}</p></div>`;
}

async function revealCard(stopId, b, T, isFr3) {
  if (!S.reveal) {
    return `<div class="card reveal"><span class="tag">기록 재생 전용</span>
      <p class="small">탈지·기다릴지 먼저 정한 뒤, 이 버스가 실제로 어떻게 지나갔는지 확인할 수 있습니다.</p>
      <button id="reveal" style="width:100%">이 버스의 실제 결과 보기</button></div>`;
  }
  const J = await loadJudged();
  const hit = J.filter((r) => r[0] === S.day && r[1] === stopId && r[2] === b.bus && sec(r[4]) >= T - 60)
    .sort((x, y) => sec(x[4]) - sec(y[4]))[0];
  if (!hit) return `<div class="card reveal"><span class="tag">실제 결과</span><p>이 버스가 ${esc(stopId === S.meta.polls[0] ? "LH7단지" : "이 정류장")}를 지난 기록을 찾지 못했습니다(수집 시간이 끝났거나 기록이 끊김).</p></div>`;
  const [, , , , ts, arr, dep, res, reason] = hit;
  const txt = res === "판정 불가"
    ? `판정 불가 (${esc(reason)}) · 도착 ${arr === null ? "-" : arr + "석"}`
    : `도착 ${arr}석 → 출발 ${dep}석 · <b>${res === "만석" ? "만석 출발" : "여유"}</b>`;
  return `<div class="card reveal"><span class="tag">실제 결과 (기록)</span>
    <div class="result">${ts.slice(0, 5)}경 통과 · ${txt}</div>
    ${isFr3 && arr !== null ? `<p class="muted small">이 화면의 현재 좌석 ${b.seats === null ? "-" : b.seats + "석"}과 비교해 보세요.</p>` : ""}</div>`;
}

/* ---------- 화면 3: 시간대별 기록 ---------- */
async function renderSlots(stopId) {
  const stop = S.meta.stops.find((s) => s.id === stopId);
  const h = S.history[historyKey()];
  const [ws, we] = S.meta.window.map(sec);
  let cur = null;
  if (S.mode === "replay") cur = slotOf(sec(S.t));
  else if (S.live && !S.liveErr) cur = slotOf(sec(S.live.now.slice(11)));
  const rows = [];
  for (let t = ws; t < we; t += 1800) {
    const sl = hm(t), c = h.fr2[`${stopId}|${sl}`];
    rows.push(`<tr class="${sl === cur ? "now" : ""}"><td>${slotLabel(sl)}${sl === cur ? "<br><span class='small'>(지금)</span>" : ""}</td>` +
      (c && c.n ? `<td>${c.N}일 중 <b>${c.M}일</b></td><td>${c.n}회 중 ${c.m}회</td><td>${c.arr_le3}회</td><td>${c.undecided}회</td>`
        : `<td colspan="4" class="muted">판정 기록 없음</td>`) + "</tr>");
  }
  const tot = h.fr2[`${stopId}|전체`];
  const period = S.mode === "replay" ? `${dayLabel(S.day)} 이전 집계 포함일 ${h.n_days}일` : `집계 포함일 전체 ${h.n_days}일`;
  app.innerHTML = `
  <a class="back" href="${href("stop/" + stopId)}">‹ ${esc(stop.name)} 화면</a>
  <h1>시간대별 만석 기록</h1>
  <p class="muted">${esc(stop.name)} · ${period}${h.n_days < 5 ? " · <b>참고용</b>" : ""}</p>
  ${modeBox(false)}
  <table><thead><tr><th>시간대</th><th>만석 출발 날</th><th>만석 횟수</th><th>3석 이하 도착</th><th>판정 불가</th></tr></thead>
  <tbody>${rows.join("")}</tbody></table>
  ${tot ? `<p class="small">전체: ${tot.N}일 중 ${tot.M}일 만석 출발 · ${tot.n}회 중 ${tot.m}회 · 판정 불가 ${tot.undecided}회</p>` : ""}
  <p class="rule">만석 = 정류장을 떠날 때 0석(도착 0석이어도 내리는 사람이 있으면 자리가 생김). 같은 버스의 30초 기록을 이어 정류장 통과 전·후 좌석을 찾고, 둘 중 하나가 없으면 판정 불가로 두어 횟수에서 뺍니다. 호출이 계획(하루 ${S.meta.rules.planned_calls}건)의 90%에 못 미친 날은 통째로 뺍니다.</p>`;
  bindMode("stop/" + stopId + "/slots");
  scheduleLive(() => renderSlots(stopId));
}

/* ---------- 실시간 새로고침 ---------- */
function scheduleLive(fn) {
  clearTimeout(S.liveTimer);
  if (S.mode !== "live" || S.liveErr) return;
  S.liveTimer = setTimeout(async () => { await loadLive(); fn(); }, 30000);
}

async function render() {
  clearTimeout(S.liveTimer);
  try {
    if (S.mode === "live" && !S.live && !S.liveErr) await loadLive();
    const [a, id, sub] = S.route;
    if (a === "stop" && id && sub === "slots") await renderSlots(id);
    else if (a === "stop" && id) await renderStop(id);
    else renderHome();
  } catch (e) {
    app.innerHTML = `<p class="status warn" role="alert">기록 파일을 불러오지 못했습니다 (${esc(e.message)}). 실행 안내대로 서버를 켰는지 확인해 주세요.</p>`;
  }
}

(async function init() {
  try {
    S.meta = await getJSON("data/meta.json");
    S.history = await getJSON("data/history.json");
  } catch (e) {
    app.innerHTML = `<p class="status warn" role="alert">데이터 파일(data/meta.json)이 없습니다. <b>python -m seatcast serve</b>로 실행하거나 <b>python -m seatcast export</b>를 먼저 실행해 주세요.</p>`;
    return;
  }
  readHash();
  window.addEventListener("hashchange", () => { readHash(); render(); });
  render();
})();
