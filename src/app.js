// The full map (index.html): every train, the train list, a train's details and station boards.
// The map itself is shared with the trip page; see live.js.
import {
  start,
  state,
  map,
  render,
  sprites,
  spriteUrls,
  SPEED_RAMP,
  STALE_MIN,
  linkHasView,
  locoName,
  trainPosition,
  selectedTrain,
  findTrain,
  routeGeoJSON,
  applyTrainVisibility,
  speedProp,
  speedColorExpr,
  setUrlParam,
  copyLink,
  savedTrip,
  tripStatus,
  nextStop,
  isMoving,
  arrivedByReckoning,
  stopContext,
  timeliness,
  fmtTime,
  fmtAge,
  fmtClock,
  esc,
} from "./live.js";

// Old trip links (?trip=<train>&from=…&to=…) belong to the trip page now.
if (new URLSearchParams(location.search).has("trip")) {
  const params = new URLSearchParams(location.search);
  location.replace(tripUrl({ trainID: params.get("trip"), from: params.get("from"), to: params.get("to") }));
}

// ---------------------------------------------------------------------------
// Panel

const $ = (sel) => document.querySelector(sel);
const listEl = $("#train-list");
const detailEl = $("#detail");
const searchEl = $("#search");

searchEl.addEventListener("input", () => {
  state.query = searchEl.value.trim().toLowerCase();
  renderList();
});

const trainsToggle = $("#trains-toggle");
trainsToggle.addEventListener("change", () => setShowTrains(trainsToggle.checked));

function setShowTrains(on) {
  state.showTrains = on;
  trainsToggle.checked = on;
  setUrlParam("trains", on ? null : "0");
  applyTrainVisibility();
}

const speedToggle = $("#speed-toggle");
speedToggle.addEventListener("change", () => setSpeedHeatmap(speedToggle.checked));

async function setSpeedHeatmap(on) {
  state.showSpeed = on;
  speedToggle.checked = on;
  setUrlParam("speed", on ? "1" : null);
  const info = $("#speed-info");
  info.hidden = !on;
  if (on && !state.speed) {
    info.textContent = "Loading speeds…";
    state.speed = (await loadSpeedSegments()) ?? { type: "FeatureCollection", features: [] };
    map.getSource("speed")?.setData(state.speed);
  }
  if (on) renderSpeedInfo();
  if (map.getLayer("speed-heatmap")) map.setLayoutProperty("speed-heatmap", "visibility", on ? "visible" : "none");
}

// The collector workflow publishes straight to the speed-data branch, so read it from there
// (raw.githubusercontent.com allows cross-origin reads and caches for ~5 minutes). When running
// locally, a hand-built data/speed-segments.geojson takes precedence.
const SPEED_URL = "https://raw.githubusercontent.com/webb-ben/amtracker/speed-data/speed-segments.geojson";

async function loadSpeedSegments() {
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  for (const url of local ? ["data/speed-segments.geojson", SPEED_URL] : [SPEED_URL]) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {}
  }
  return null;
}

// Time of day for the heatmap: "" for all day, or a 4-hour slice of the train's local time
// (scripts/speed/build.py writes mph0..mph5 alongside the all-day mph).
const SPEED_PERIODS = ["12–4 am", "4–8 am", "8 am–12 pm", "12–4 pm", "4–8 pm", "8 pm–12 am"];

function setSpeedPeriod(period) {
  state.speedPeriod = period;
  setUrlParam("speedtime", period === "" ? null : period);
  if (map.getLayer("speed-heatmap")) {
    map.setFilter("speed-heatmap", ["has", speedProp()]);
    map.setPaintProperty("speed-heatmap", "line-color", speedColorExpr());
  }
  renderSpeedInfo();
}

function renderSpeedInfo() {
  const meta = state.speed?.metadata;
  const info = $("#speed-info");
  if (!state.speed?.features.length) {
    info.textContent = "No speed samples yet — the collector needs a few runs.";
    return;
  }
  const stops = SPEED_RAMP.map(([mph, color]) => `${color} ${((mph - SPEED_RAMP[0][0]) / (SPEED_RAMP.at(-1)[0] - SPEED_RAMP[0][0])) * 100}%`).join(", ");
  info.innerHTML = `
    <div class="ramp" style="background: linear-gradient(90deg, ${stops})"></div>
    <div class="ramp-labels"><span>${SPEED_RAMP[0][0]} mph</span><span>${SPEED_RAMP.at(-1)[0]}+</span></div>
    <div>Average moving speed${meta?.days ? ` · ${meta.days} day${meta.days > 1 ? "s" : ""} of samples` : ""}</div>
    <label class="speed-period">Time of day
      <select id="speed-period">
        <option value="">All day</option>
        ${SPEED_PERIODS.map((label, i) => `<option value="${i}"${String(i) === state.speedPeriod ? " selected" : ""}>${label}</option>`).join("")}
      </select>
    </label>
    ${state.speedPeriod !== "" && !state.speed.features.some((f) => speedProp() in f.properties) ? "<div>Not enough samples for this time of day yet.</div>" : ""}`;
  $("#speed-period").addEventListener("change", (e) => setSpeedPeriod(e.target.value));
}

function matches(t, q) {
  if (!q) return true;
  return [t.trainNum, t.routeName, t.origName, t.destName, t.origCode, t.destCode, t.provider].some((v) =>
    String(v ?? "")
      .toLowerCase()
      .includes(q),
  );
}

function renderList() {
  const trains = state.trains.filter((t) => matches(t, state.query)).sort((a, b) => a.routeName.localeCompare(b.routeName) || Number(a.trainNum) - Number(b.trainNum));
  if (!trains.length) {
    listEl.innerHTML = `<p class="empty">${state.trains.length ? "No trains match." : "Loading trains…"}</p>`;
    return;
  }
  listEl.innerHTML =
    resumeTripRow() +
    trains
      .map(
        (t) => `
      <button class="train-row${t.trainID === state.selectedId ? " active" : ""}" data-id="${esc(t.trainID)}">
        <span class="badge" style="background:${esc(t.iconColor)};color:${esc(t.textColor)}">${esc(t.trainNum)}</span>
        <span class="row-main">
          <span class="row-title">${esc(t.routeName)}</span>
          <span class="row-sub">${esc(t.origCode)} → ${esc(t.destCode)} · ${esc(timeliness(t).label)}</span>
        </span>
      </button>`,
      )
      .join("");
}

// The trip remembered on this device, while its train is still on the way to your stop.
function resumeTripRow() {
  const saved = savedTrip();
  const t = saved && state.trains.find((x) => x.trainID === saved.trainID);
  if (!t || !t.stations.some((s) => s.code === saved.from) || !t.stations.some((s) => s.code === saved.to)) return "";
  if (tripStatus(t, saved).phase === "arrived") return "";
  return `<a class="trip-resume" href="${esc(tripUrl(saved))}">
    <span class="badge" style="background:${esc(t.iconColor)};color:${esc(t.textColor)}">${esc(t.trainNum)}</span>
    <span class="row-main"><span class="row-title">Back to my trip</span><span class="row-sub">${esc(saved.from)} → ${esc(saved.to)} · ${esc(t.routeName)}</span></span>
  </a>`;
}

// The trip page for a train, optionally with the stops you get on and off at.
function tripUrl({ trainID, from, to }) {
  const params = new URLSearchParams({ train: trainID });
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  return `trip.html?${params}`;
}

listEl.addEventListener("click", (e) => {
  const row = e.target.closest(".train-row");
  if (row) selectTrain(row.dataset.id, { fly: true });
});

function selectTrain(id, { fly = false, fit = false } = {}) {
  state.selectedId = id;
  const t = selectedTrain();
  if (!t) return;
  document.body.classList.add("has-detail");
  document.body.classList.remove("panel-collapsed");
  render();
  setUrlParam("train", t.trainID);
  const pos = trainPosition(t);
  if (fit) fitRoute(t);
  else if (fly) map.flyTo({ center: [pos.lon, pos.lat], zoom: Math.max(map.getZoom(), 8), speed: 1.4 });
}

function clearSelection() {
  state.selectedId = null;
  document.body.classList.remove("has-detail");
  setUrlParam("train", null);
  render();
}

function fitRoute(t) {
  const coords = routeGeoJSON().features[0]?.geometry.coordinates ?? [[t.lon, t.lat]];
  const bounds = coords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
  const left = window.innerWidth > 640 ? 380 : 40;
  map.fitBounds(bounds, { padding: { top: 60, bottom: 60, left, right: 60 }, maxZoom: 11, duration: 0 });
}

function applyUrl() {
  const params = new URLSearchParams(location.search);
  const wanted = params.get("train");
  const t = wanted && findTrain(wanted);
  if (t) selectTrain(t.trainID, { fit: !linkHasView });
  const period = params.get("speedtime");
  if (/^[0-5]$/.test(period ?? "")) state.speedPeriod = period;
  if (params.get("speed") === "1") setSpeedHeatmap(true);
  if (params.get("trains") === "0") setShowTrains(false);
  const station = params.get("station");
  if (station && state.stations[station.toUpperCase()]) showStation(station.toUpperCase());
}

function renderDetail() {
  const t = selectedTrain();
  if (!t) {
    detailEl.innerHTML = `<button class="back" data-action="back">← All trains</button><p class="empty">This train is no longer reporting.</p>`;
    return;
  }
  const moving = isMoving(t);
  const arrived = arrivedByReckoning(t);
  const status = timeliness(t);
  const next = nextStop(t);
  const { at, arriving, last, upcoming } = stopContext(t, moving);
  const platform = at ?? arriving;
  const loco = locoName(t);
  const sideKey = `${loco === "loco" ? "side" : `side-${loco}`}-${moving ? "move" : "idle"}`;
  const side = sprites[sideKey];
  const dark = state.theme === "dark"; // the headlight only shines in dark mode
  const stationArt = platform
    ? `<img class="station" src="${spriteUrls.station}" alt="" style="width:${(sprites.station.width / side.width) * 100}%" />
       <span class="station-sign" style="bottom:${(sprites.station.height / side.height) * 100}%">${esc(platform.name)}</span>`
    : "";
  // A fix older than STALE_MIN means the speed shown is a last-known value, not live.
  const fixAge = (Date.now() - Date.parse(t.lastValTS)) / 60_000;
  const stale = fixAge >= STALE_MIN;
  const tag = stale
    ? `No update for ${fmtAge(fixAge)}`
    : arriving
      ? "Now arriving"
      : moving
        ? `Moving · ${Math.round(t.velocity)} mph`
        : arrived && at
          ? "Arrived"
          : at
            ? "At station"
            : "Stopped";
  const tagClass = stale ? " stale" : arriving || (arrived && at) ? " arriving" : moving ? " moving" : "";
  detailEl.innerHTML = `
    <button class="back" data-action="back">← All trains</button>
    <div class="sprite-stage${platform ? " at-station" : ""}">
      <span class="motion-tag${tagClass}">${tag}</span>
      <div class="train-wrap">
        ${stationArt}
        <img class="train" src="${spriteUrls[`${sideKey}${dark ? "" : "-unlit"}`]}" alt="" />
        <span class="car-number">${esc(t.trainNum)}</span>
        ${moving && dark ? `<span class="side-beam"></span>` : ""}
      </div>
      <div class="track${moving ? " moving" : ""}"></div>
      <div class="stage-stops">
        ${stageStop(last, "last")}
        ${stageStop(upcoming, "upcoming")}
      </div>
    </div>
    <h2><span class="badge" style="background:${esc(t.iconColor)};color:${esc(t.textColor)}">${esc(t.trainNum)}</span> ${esc(t.routeName)}</h2>
    <p class="od">${esc(t.origName)} → ${esc(t.destName)}</p>
    <dl class="facts">
      <div><dt>Status</dt><dd>${esc(status.label)}</dd></div>
      <div><dt>${stale ? "Last speed" : "Speed"}</dt><dd>${moving ? `${Math.round(t.velocity)} mph ${esc(t.heading ?? "")}` : "Stopped"}</dd></div>
      <div><dt>Next stop</dt><dd>${next ? `${esc(next.name)} · ${fmtTime(next.arr || next.dep, next.tz)}` : "—"}</dd></div>
      <div><dt>Operator</dt><dd>${esc(t.provider ?? "Amtrak")}</dd></div>
      <div class="${stale ? "stale" : ""}"><dt>Last update</dt><dd>${Number.isFinite(fixAge) ? `${fmtAge(fixAge)} ago · ${fmtClock(Date.parse(t.lastValTS), t.eventTZ)}` : "—"}</dd></div>
    </dl>
    <a class="trip-start" href="${esc(tripUrl({ trainID: t.trainID }))}">Track my trip on this train</a>
    <div class="links">
      <a href="https://amtraker.com/trains/${encodeURIComponent(t.trainNum)}/${encodeURIComponent(t.trainID.split("-")[1] ?? "")}" target="_blank" rel="noopener">Amtraker ↗</a>
      <button class="share" data-action="share">Share link</button>
    </div>
    ${t.statusMsg?.trim() ? `<p class="alert">${esc(t.statusMsg)}</p>` : ""}
    ${(t.alerts ?? []).map((a) => `<p class="alert">${esc(a.message ?? a)}</p>`).join("")}
    <ol class="timeline">
      ${t.stations
        .map((s) => {
          const done = s.status === "Departed";
          const here = next && s.code === next.code;
          const sch = s.schArr || s.schDep;
          const act = s.arr || s.dep;
          return `<li class="${done ? "done" : ""}${here ? " next" : ""}" data-code="${esc(s.code)}">
            <span class="dot" style="border-color:${esc(s.stopIconColor || "#888")}"></span>
            <span class="stop-name">${esc(s.name)} <span class="code">${esc(s.code)}</span></span>
            <span class="stop-time">${fmtTime(act || sch, s.tz)}${sch && act && sch !== act ? ` <s>${fmtTime(sch, s.tz)}</s>` : ""}</span>
          </li>`;
        })
        .join("")}
    </ol>`;
  slideInChanges(t.trainID);
}

// The detail panel is re-rendered every few seconds; slide in (left to right) only the pieces
// whose text actually changed since the last render of the same train.
const SLIDE_TARGETS = [".motion-tag", ".train-wrap .station", ".station-sign", ".stage-stops .last", ".stage-stops .upcoming", ".facts dd"];
let lastShown = { id: null, texts: [] };

function slideInChanges(id) {
  const els = SLIDE_TARGETS.flatMap((sel) => [...detailEl.querySelectorAll(sel)].map((el) => ({ key: sel, el })));
  const texts = els.map(({ key, el }) => `${key}|${el.textContent}`);
  if (lastShown.id === id) {
    const previous = new Set(lastShown.texts);
    els.forEach(({ el }, i) => {
      if (!previous.has(texts[i])) el.classList.add("slide-in");
    });
  }
  lastShown = { id, texts };
}

detailEl.addEventListener("click", (e) => {
  if (e.target.closest("[data-action=back]")) return clearSelection();
  const share = e.target.closest("[data-action=share]");
  if (share) return copyLink(share);
  const li = e.target.closest("li[data-code]");
  const st = li && state.stations[li.dataset.code];
  if (st) map.flyTo({ center: [st.lon, st.lat], zoom: 11 });
});

// ---------------------------------------------------------------------------
// Station departures board

const boardEl = $("#board");
let boardCode = null;
let boardMode = "departures";

function showStation(code) {
  boardCode = code;
  boardEl.hidden = false;
  setUrlParam("station", code);
  renderBoard();
}

function closeBoard() {
  boardCode = null;
  boardEl.hidden = true;
  setUrlParam("station", null);
}

function boardRows(code, mode) {
  const now = Date.now();
  const rows = [];
  for (const t of state.trains) {
    const i = t.stations.findIndex((s) => s.code === code);
    if (i < 0) continue;
    const stop = t.stations[i];
    const isOrigin = i === 0;
    const isDest = i === t.stations.length - 1;
    if (mode === "departures" ? isDest : isOrigin) continue;
    const sch = Date.parse(mode === "departures" ? stop.schDep || stop.schArr : stop.schArr || stop.schDep);
    const est = Date.parse(mode === "departures" ? stop.dep || stop.arr : stop.arr || stop.dep);
    if (!Number.isFinite(sch)) continue;
    const gone = stop.status === "Departed";
    // Like a station board: keep departed trains up briefly, then drop them.
    if (gone && now - (Number.isFinite(est) ? est : sch) > 10 * 60_000) continue;
    rows.push({ t, stop, sch, est, gone, place: mode === "departures" ? t.destName : t.origName });
  }
  return rows.sort((a, b) => a.sch - b.sch).slice(0, 14);
}

function boardStatus({ stop, sch, est, gone }, mode) {
  if (gone) return { text: mode === "departures" ? "Departed" : "Arrived", cls: "muted" };
  if (stop.status === "Station") return { text: mode === "departures" ? "Boarding" : "Arrived", cls: "ok" };
  if (!Number.isFinite(est)) return { text: "—", cls: "" };
  const mins = Math.round((est - sch) / 60000);
  if (mins < 2) return { text: "On Time", cls: "ok" };
  return { text: `Late ${fmtClock(est, stop.tz)}`, cls: mins >= 30 ? "bad" : "warn" };
}

function renderBoard() {
  const st = state.stations[boardCode];
  if (!st) return;
  const rows = boardRows(boardCode, boardMode);
  const placeHead = boardMode === "departures" ? "To" : "From";
  boardEl.innerHTML = `
    <div class="board-card" role="dialog" aria-label="${esc(st.name)} ${boardMode}">
      <header class="board-head">
        <div>
          <div class="board-title">${boardMode === "departures" ? "Departures" : "Arrivals"}</div>
          <div class="board-station">${esc(st.name)} <span>${esc(st.code)}</span></div>
        </div>
        <div class="board-clock">${fmtClock(Date.now(), st.tz)}</div>
        <button class="board-close" data-action="close" aria-label="Close">✕</button>
      </header>
      <div class="board-tabs" role="tablist">
        <button role="tab" data-mode="departures" aria-selected="${boardMode === "departures"}">Departures</button>
        <button role="tab" data-mode="arrivals" aria-selected="${boardMode === "arrivals"}">Arrivals</button>
      </div>
      <table class="board-table">
        <thead><tr><th>Time</th><th>Train</th><th>${placeHead}</th><th>Status</th><th>Track</th></tr></thead>
        <tbody>
          ${
            rows.length
              ? rows
                  .map((r) => {
                    const status = boardStatus(r, boardMode);
                    return `<tr data-id="${esc(r.t.trainID)}" class="${r.gone ? "gone" : ""}">
                      <td class="time">${fmtClock(r.sch, r.stop.tz)}</td>
                      <td class="train"><span class="num">${esc(r.t.trainNum)}</span><span class="route">${esc(r.t.routeName)}</span></td>
                      <td class="place">${esc(r.place)}</td>
                      <td class="status ${status.cls}">${esc(status.text)}</td>
                      <td class="trk">${esc(r.stop.platform || "—")}</td>
                    </tr>`;
                  })
                  .join("")
              : `<tr><td colspan="5" class="none">No active trains scheduled</td></tr>`
          }
        </tbody>
      </table>
      <footer class="board-foot">${esc([st.city, st.state].filter(Boolean).join(", "))} · tap a train to follow it</footer>
    </div>`;
}

boardEl.addEventListener("click", (e) => {
  if (e.target === boardEl || e.target.closest("[data-action=close]")) return closeBoard();
  const tab = e.target.closest("[data-mode]");
  if (tab) {
    boardMode = tab.dataset.mode;
    return renderBoard();
  }
  const row = e.target.closest("tr[data-id]");
  if (row) {
    closeBoard();
    selectTrain(row.dataset.id, { fly: true });
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !boardEl.hidden) closeBoard();
});
setInterval(() => !boardEl.hidden && renderBoard(), 15_000);

// ---------------------------------------------------------------------------
// Helpers

// One end of the side view's stop row: the name shrinks with an ellipsis, the time never does,
// and the time is left out when the API has none for that stop.
function stageStop(stop, kind) {
  if (!stop) return `<span class="stop ${kind}"></span>`;
  const iso = kind === "last" ? stop.dep || stop.arr : stop.arr || stop.dep;
  const time = fmtClock(Date.parse(iso), stop.tz);
  const name = `<span class="name">${esc(stop.name)}</span>`;
  const when = time ? `<span class="time">· ${time}</span>` : "";
  return kind === "last" ? `<span class="stop last">◀ ${name}${when}</span>` : `<span class="stop upcoming">${name}${when} ▶</span>`;
}

start({
  render() {
    renderList();
    if (state.selectedId) renderDetail();
    if (boardCode) renderBoard();
  },
  tick: () => state.selectedId && renderDetail(), // the side view depends on the extrapolated position
  loaded: applyUrl,
  trainClick: (id) => selectTrain(id),
  stationClick: showStation,
  themeChanged: () => state.selectedId && renderDetail(), // the side view's headlight follows the theme
});

