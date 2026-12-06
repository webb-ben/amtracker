// My trip (trip.html): find your train, by its number, its route, a station it calls at, or a
// pair of stations ("Boston to New York"), then follow it from the stop you get on at to the
// stop you get off at, with the map following the train. The trip lives in the URL
// (?train=<train>&from=<code>&to=<code>) and is remembered on this device, so a reload or a
// bookmark picks it straight back up. The map itself is shared with the full map; see live.js.
import {
  start,
  state,
  map,
  render,
  refresh,
  reduceMotion,
  trainPosition,
  findTrain,
  tripTrain,
  tripStatus,
  savedTrip,
  stopTime,
  stopLateness,
  setUrlParam,
  copyLink,
  readPref,
  writePref,
  meGeoJSON,
  applyTripStyle,
  metersBetween,
  fmtDistance,
  fmtAge,
  fmtClock,
  timeliness,
  esc,
} from "./live.js";

const $ = (sel) => document.querySelector(sel);
const resultsEl = $("#find-results");
const searchEl = $("#search");
const tripEl = $("#trip");
const TRIP_ZOOM = 13;
const AT_STATION_M = 200; // you're "at the station" this close to it
const ON_BOARD_M = 400; // and "on the train" this close to it once it's left your stop
const NEAR_STOP_M = 5_000; // a location fix this close to an upcoming stop picks it as yours
const STATION_MATCHES = 5; // stations offered for a search, and tried for each end of "A to B"
let wakeLock = null;
let locationWatch = null;

// ---------------------------------------------------------------------------
// Finding your train

let findStation = null; // a station picked from the search: list the trains calling there

searchEl.addEventListener("input", () => {
  state.query = searchEl.value.trim().toLowerCase();
  findStation = null;
  renderFind();
});

function renderFind() {
  if (!state.trains.length) {
    resultsEl.innerHTML = `<p class="empty">Loading trains…</p>`;
    return;
  }
  if (findStation) {
    const st = state.stations[findStation];
    resultsEl.innerHTML = `
      <button class="back" data-action="clear-station">← Search</button>
      <h3 class="find-head">Trains calling at ${esc(st?.name ?? findStation)}</h3>
      ${legRows([findStation], null) || `<p class="empty">No more trains call here today.</p>`}`;
    return;
  }
  const q = state.query;
  const pair = q.split(/\s+(?:to|→)\s+|\s*→\s*/);
  if (pair.length === 2 && pair[0] && pair[1]) {
    const [from, to] = pair.map((side) => stationMatches(side).map((s) => s.code));
    resultsEl.innerHTML = `<h3 class="find-head">Trains from ${esc(pair[0])} to ${esc(pair[1])}</h3>
      ${legRows(from, to) || `<p class="empty">No train today calls at both, in that order.</p>`}`;
    return;
  }
  const stations = q ? stationMatches(q) : [];
  const trains = state.trains.filter((t) => matches(t, q)).sort((a, b) => a.routeName.localeCompare(b.routeName) || Number(a.trainNum) - Number(b.trainNum));
  resultsEl.innerHTML =
    (q ? "" : resumeRow() + `<p class="find-hint">Search for your train by number or route, a station it stops at, or two stations, like “Boston to New York”.</p>`) +
    (stations.length
      ? `<h3 class="find-head">Stations</h3>` +
        stations
          .map(
            (s) => `<button class="train-row" data-station="${esc(s.code)}">
              <span class="badge station-badge">${esc(s.code)}</span>
              <span class="row-main"><span class="row-title">${esc(s.name)}</span><span class="row-sub">${esc([s.city, s.state].filter(Boolean).join(", "))}</span></span>
            </button>`,
          )
          .join("")
      : "") +
    (trains.length ? `<h3 class="find-head">${q ? "Trains" : "All trains"}</h3>` + trains.map(trainRow).join("") : stations.length ? "" : `<p class="empty">Nothing matches.</p>`);
}

function matches(t, q) {
  if (!q) return true;
  return [t.trainNum, t.routeName, t.origName, t.destName, t.origCode, t.destCode, t.provider].some((v) =>
    String(v ?? "")
      .toLowerCase()
      .includes(q),
  );
}

// Stations for a search, best first: the exact code, then names starting with it, then names or
// cities containing it.
function stationMatches(q) {
  q = q.trim().toLowerCase();
  if (!q) return [];
  const rank = (s) => {
    const name = String(s.name ?? "").toLowerCase();
    if (s.code.toLowerCase() === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q) || String(s.city ?? "").toLowerCase().includes(q)) return 2;
    return Infinity;
  };
  return Object.values(state.stations)
    .map((s) => ({ s, r: rank(s) }))
    .filter(({ r }) => r < Infinity)
    .sort((a, b) => a.r - b.r || a.s.name.localeCompare(b.s.name))
    .slice(0, STATION_MATCHES)
    .map(({ s }) => s);
}

function trainRow(t) {
  return `<button class="train-row" data-id="${esc(t.trainID)}">
    <span class="badge" style="background:${esc(t.iconColor)};color:${esc(t.textColor)}">${esc(t.trainNum)}</span>
    <span class="row-main">
      <span class="row-title">${esc(t.routeName)}</span>
      <span class="row-sub">${esc(t.origCode)} → ${esc(t.destCode)} · ${esc(timeliness(t).label)}</span>
    </span>
  </button>`;
}

// Trains that still have to leave one of the `from` stations and, if `to` is given, call at one
// of the `to` stations after it; soonest departure first.
function legRows(from, to) {
  const legs = [];
  for (const t of state.trains) {
    const i = t.stations.findIndex((s, k) => from.includes(s.code) && s.status !== "Departed" && k < t.stations.length - 1);
    if (i < 0) continue;
    const j = to ? t.stations.findIndex((s, k) => k > i && to.includes(s.code)) : -1;
    if (to && j < 0) continue;
    legs.push({ t, on: t.stations[i], off: t.stations[j] ?? null, leaves: stopTime(t.stations[i], "dep") });
  }
  return legs
    .sort((a, b) => a.leaves - b.leaves)
    .map(({ t, on, off, leaves }) => {
      const when = `${on.status === "Station" ? "Boarding · leaves" : "Leaves"} ${esc(on.code)} ${fmtClock(leaves, on.tz)}`;
      const arrives = off ? ` · arrives ${esc(off.code)} ${fmtClock(stopTime(off, "arr"), off.tz)}` : ` · to ${esc(t.destName)}`;
      return `<button class="train-row" data-id="${esc(t.trainID)}" data-from="${esc(on.code)}"${off ? ` data-to="${esc(off.code)}"` : ""}>
        <span class="badge" style="background:${esc(t.iconColor)};color:${esc(t.textColor)}">${esc(t.trainNum)}</span>
        <span class="row-main">
          <span class="row-title">${esc(t.routeName)}</span>
          <span class="row-sub">${when}${arrives} · ${esc(stopLateness(on, "dep"))}</span>
        </span>
      </button>`;
    })
    .join("");
}

// The trip remembered on this device, while its train is still on the way to your stop.
function resumeRow() {
  const saved = savedTrip();
  const t = saved && state.trains.find((x) => x.trainID === saved.trainID);
  if (!t || !t.stations.some((s) => s.code === saved.from) || !t.stations.some((s) => s.code === saved.to)) return "";
  if (tripStatus(t, saved).phase === "arrived") return "";
  return `<button class="trip-resume" data-action="resume-trip">
    <span class="badge" style="background:${esc(t.iconColor)};color:${esc(t.textColor)}">${esc(t.trainNum)}</span>
    <span class="row-main"><span class="row-title">Back to my trip</span><span class="row-sub">${esc(saved.from)} → ${esc(saved.to)} · ${esc(t.routeName)}</span></span>
  </button>`;
}

resultsEl.addEventListener("click", (e) => {
  if (e.target.closest("[data-action=resume-trip]")) {
    const { trainID, from, to } = savedTrip();
    return startTrip(trainID, { from, to });
  }
  if (e.target.closest("[data-action=clear-station]")) {
    findStation = null;
    return renderFind();
  }
  const station = e.target.closest("[data-station]");
  if (station) return showStationTrains(station.dataset.station);
  const row = e.target.closest("[data-id]");
  if (row) startTrip(row.dataset.id, { from: row.dataset.from, to: row.dataset.to });
});

function showStationTrains(code) {
  findStation = code;
  renderFind();
  resultsEl.scrollTop = 0;
}

// ---------------------------------------------------------------------------
// The trip

function startTrip(trainID, { from, to } = {}) {
  const t = state.trains.find((x) => x.trainID === trainID);
  if (!t) return;
  const codes = t.stations.map((s) => s.code);
  const chosen = codes.slice(0, -1).includes(from);
  const fromCode = chosen ? from : defaultBoarding(t);
  const toCode = codes.indexOf(to) > codes.indexOf(fromCode) ? to : codes.at(-1);
  state.trip = { trainID, from: fromCode, to: toCode, follow: true, fromAuto: !chosen, editing: false };
  state.selectedId = trainID;
  document.body.classList.add("trip-mode");
  document.body.classList.remove("panel-collapsed");
  saveTrip();
  applyTripStyle();
  render();
  followTrain(true);
  keepAwake();
  if (readPref("tripLocation") === "1" && locationWatch === null) toggleLocation();
}

// Back to finding a train. The trip stays remembered ("Back to my trip").
function exitTrip() {
  state.trip = null;
  state.selectedId = null;
  document.body.classList.remove("trip-mode");
  for (const key of ["train", "from", "to"]) setUrlParam(key, null);
  if (locationWatch !== null) navigator.geolocation.clearWatch(locationWatch);
  locationWatch = null;
  state.me = null;
  map.getSource("me")?.setData(meGeoJSON());
  wakeLock?.release();
  map.setPadding({ top: 0, right: 0, bottom: 0, left: 0 });
  applyTripStyle();
  render();
}

function setTripStops(from, to) {
  const t = tripTrain();
  if (!t) return;
  const codes = t.stations.map((s) => s.code);
  if (codes.indexOf(to) <= codes.indexOf(from)) to = codes.at(-1);
  Object.assign(state.trip, { from, to, fromAuto: false });
  saveTrip();
  render();
}

// Where you'd most likely get on: the upcoming stop nearest you if we know where you are, else
// the stop the train is at or heading for.
function defaultBoarding(t) {
  const upcoming = t.stations.slice(0, -1).filter((s) => s.status !== "Departed");
  return (state.me && nearestStop(upcoming, state.me)) || (upcoming[0] ?? t.stations[0]).code;
}

function nearestStop(stops, point) {
  let best = null;
  for (const s of stops) {
    const st = state.stations[s.code];
    const d = st && Number.isFinite(st.lat) ? metersBetween(point, st) : Infinity;
    if (d < NEAR_STOP_M && (!best || d < best.d)) best = { code: s.code, d };
  }
  return best?.code ?? null;
}

function saveTrip() {
  const { trainID, from, to } = state.trip;
  setUrlParam("train", trainID);
  setUrlParam("from", from);
  setUrlParam("to", to);
  writePref("trip", JSON.stringify({ trainID, from, to }));
}

// The trip card's big line: a countdown with its caption, or `due` (e.g. "Due now") once it's up.
function countdown(ms, caption, due) {
  const min = (ms - Date.now()) / 60_000;
  if (!Number.isFinite(min)) return "—";
  return min < 1 ? due : `${fmtAge(min)} <span>${caption}</span>`;
}

function renderTrip() {
  if (!state.trip) return;
  // Re-rendering would close a stop menu someone has open.
  if (document.activeElement?.tagName === "SELECT" && tripEl.contains(document.activeElement)) return;
  const t = tripTrain();
  if (!t) {
    tripEl.innerHTML = `<button class="back" data-action="exit-trip">← Find another train</button><p class="empty">This train is no longer reporting.</p>`;
    return;
  }
  const trip = tripStatus(t, state.trip);
  const { phase, from, to, next } = trip;
  const platform = from.platform ? ` · Track ${esc(from.platform)}` : "";
  const departs = `Departs ${fmtClock(stopTime(from, "dep"), from.tz)} · ${stopLateness(from, "dep")}${platform}`;
  const away = trip.iFrom - trip.nextIdx;
  const hero = {
    waiting: {
      kicker: `Waiting at ${esc(from.name)}`,
      big: countdown(stopTime(from, "arr"), "until the train gets here", "Due now"),
      sub: departs,
      note:
        t.trainState === "Predeparture"
          ? `Not yet left ${esc(t.origName)}`
          : away === 0
            ? "Your stop is next"
            : `${away} stop${away > 1 ? "s" : ""} away · next ${esc(next?.name)}`,
    },
    boarding: {
      kicker: `Boarding at ${esc(from.name)}`,
      big: countdown(stopTime(from, "dep"), "until departure", "Leaving now"),
      sub: departs,
      note: "The train is in the station",
    },
    riding: {
      kicker: `On board · ${trip.iTo - trip.nextIdx + 1} stop${trip.iTo - trip.nextIdx ? "s" : ""} to go`,
      big: countdown(stopTime(to, "arr"), `to ${esc(to.name)}`, `Arriving at ${esc(to.name)}`),
      sub: `Arrives ${fmtClock(stopTime(to, "arr"), to.tz)} · ${stopLateness(to, "arr")}`,
      note: trip.nextIdx === trip.iTo ? "Your stop is next" : `Next: ${esc(next?.name)} · ${fmtClock(stopTime(next, "arr"), next.tz)}`,
    },
    arrived: { kicker: "Trip complete", big: `Arrived <span>at ${esc(to.name)}</span>`, sub: fmtClock(stopTime(to, "arr"), to.tz), note: "" },
  }[phase];
  const leaves = stopTime(from, "dep");
  const progress = phase === "arrived" ? 1 : phase === "riding" ? Math.min(1, Math.max(0, (Date.now() - leaves) / (stopTime(to, "arr") - leaves))) : 0;
  const stops = t.stations.slice(trip.iFrom, trip.iTo + 1);
  tripEl.innerHTML = `
    <button class="back" data-action="exit-trip">← Find another train</button>
    <h2><span class="badge" style="background:${esc(t.iconColor)};color:${esc(t.textColor)}">${esc(t.trainNum)}</span> ${esc(t.routeName)}</h2>
    <p class="od">${esc(from.name)} → ${esc(to.name)}</p>
    <section class="trip-hero ${phase}">
      <div class="trip-kicker">${hero.kicker}</div>
      <div class="trip-big">${hero.big}</div>
      <div class="trip-sub">${hero.sub}</div>
      ${phase === "riding" || phase === "arrived" ? `<div class="trip-progress"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
      ${hero.note ? `<div class="trip-note">${hero.note}</div>` : ""}
      ${tripLocationNote(t, trip)}
    </section>
    <div class="trip-actions">
      <button data-action="follow" aria-pressed="${state.trip.follow}">${state.trip.follow ? "Following the train" : "Centre on the train"}</button>
      <button data-action="locate" aria-pressed="${locationWatch !== null}">${locationWatch !== null ? "Location on" : "Use my location"}</button>
      <button data-action="share">Share trip</button>
      <a href="./?train=${encodeURIComponent(t.trainID)}">Train details</a>
    </div>
    ${t.statusMsg?.trim() ? `<p class="alert">${esc(t.statusMsg)}</p>` : ""}
    <ol class="timeline trip-stops">
      ${stops
        .map((s, i) => {
          const end = i === 0 ? "Get on" : i === stops.length - 1 ? "Get off" : "";
          const done = s.status === "Departed";
          const kind = i === 0 ? "dep" : "arr";
          return `<li class="${done ? "done" : ""}${next && s.code === next.code ? " next" : ""}">
            <span class="dot" style="border-color:${esc(s.stopIconColor || "#888")}"></span>
            <span class="stop-name">${esc(s.name)}${end ? ` <span class="trip-end">${end}</span>` : ""}</span>
            <span class="stop-time">${fmtClock(stopTime(s, kind), s.tz)}</span>
          </li>`;
        })
        .join("")}
    </ol>
    <details class="trip-edit"${state.trip.editing ? " open" : ""}>
      <summary>Change my stops</summary>
      <label>Get on at <select data-stop="from">${stopOptions(t.stations.slice(0, -1), state.trip.from)}</select></label>
      <label>Get off at <select data-stop="to">${stopOptions(t.stations.slice(trip.iFrom + 1), state.trip.to)}</select></label>
    </details>`;
}

function stopOptions(stops, selected) {
  return stops.map((s) => `<option value="${esc(s.code)}"${s.code === selected ? " selected" : ""}>${esc(s.name)}</option>`).join("");
}

function tripLocationNote(t, trip) {
  if (state.meError) return `<div class="trip-me">${esc(state.meError)}</div>`;
  if (!state.me || trip.phase === "arrived") return "";
  let text;
  if (trip.phase === "riding") {
    const d = metersBetween(state.me, trainPosition(t));
    text = d < ON_BOARD_M ? "You're on the train" : `You're ${fmtDistance(d)} from the train`;
  } else {
    const st = state.stations[trip.from.code];
    const d = st ? metersBetween(state.me, st) : Infinity;
    text = !Number.isFinite(d) ? "" : d < AT_STATION_M ? `You're at ${esc(trip.from.name)}` : `You're ${fmtDistance(d)} from ${esc(trip.from.name)}`;
  }
  return text ? `<div class="trip-me">${text}</div>` : "";
}

tripEl.addEventListener("click", (e) => {
  if (e.target.closest("[data-action=exit-trip]")) return exitTrip();
  if (e.target.closest("[data-action=follow]")) {
    state.trip.follow = !state.trip.follow;
    if (state.trip.follow) followTrain(true);
    return renderTrip();
  }
  if (e.target.closest("[data-action=locate]")) return toggleLocation();
  const share = e.target.closest("[data-action=share]");
  if (share) copyLink(share);
});
tripEl.addEventListener("change", (e) => {
  const which = e.target.dataset.stop;
  if (!which) return;
  e.target.blur(); // let renderTrip redraw
  const { from, to } = state.trip;
  if (which === "from") setTripStops(e.target.value, to);
  else setTripStops(from, e.target.value);
});
// <details> toggles don't bubble, so listen while the event is on its way down.
tripEl.addEventListener("toggle", (e) => state.trip && (state.trip.editing = e.target.open), true);

// Keep the train centred in the part of the map the panel doesn't cover. The map holds still
// until the train drifts FOLLOW_SLACK_PX off centre and then glides back: moving it every frame
// starves tile loading and runs down a phone's battery.
const FOLLOW_SLACK_PX = 40;

function followTrain(fly = false) {
  const t = tripTrain();
  if (!t || !state.trip.follow) return;
  const pos = trainPosition(t);
  const panel = $("#panel").getBoundingClientRect();
  const padding = window.innerWidth > 640 ? { top: 0, right: 0, bottom: 0, left: panel.right } : { top: 0, right: 0, bottom: window.innerHeight - panel.top, left: 0 };
  const camera = { center: [pos.lon, pos.lat], padding };
  // `quiet` tells the map not to redraw trains for this move: they're already where they belong.
  if (fly) return map.flyTo({ ...camera, zoom: Math.max(map.getZoom(), TRIP_ZOOM), speed: 1.6 }, { quiet: true });
  const { clientWidth: w, clientHeight: h } = map.getContainer();
  const at = map.project(camera.center);
  const drift = Math.hypot(at.x - (padding.left + (w - padding.left) / 2), at.y - (h - padding.bottom) / 2);
  if (drift > FOLLOW_SLACK_PX) map.easeTo({ ...camera, duration: reduceMotion ? 0 : 1000 }, { quiet: true });
}

function toggleLocation() {
  if (locationWatch !== null) {
    navigator.geolocation.clearWatch(locationWatch);
    locationWatch = null;
    state.me = null;
    writePref("tripLocation", "0");
  } else if (!navigator.geolocation) {
    state.meError = "Location isn't available in this browser.";
  } else {
    state.meError = null;
    writePref("tripLocation", "1");
    locationWatch = navigator.geolocation.watchPosition(onLocation, onLocationError, { enableHighAccuracy: true, maximumAge: 15_000 });
  }
  map.getSource("me")?.setData(meGeoJSON());
  renderTrip();
}

function onLocation(p) {
  state.me = { lon: p.coords.longitude, lat: p.coords.latitude };
  map.getSource("me")?.setData(meGeoJSON());
  // The first fix can pick the stop you're waiting at, unless you chose one yourself.
  const t = tripTrain();
  if (t && state.trip.fromAuto && ["waiting", "boarding"].includes(tripStatus(t, state.trip).phase)) {
    state.trip.fromAuto = false;
    const near = nearestStop(t.stations.slice(0, -1).filter((s) => s.status !== "Departed"), state.me);
    if (near && near !== state.trip.from) return setTripStops(near, state.trip.to);
  }
  renderTrip();
}

function onLocationError(err) {
  state.meError = err.code === err.PERMISSION_DENIED ? "Location permission was turned down." : "Couldn't find your location.";
  if (err.code === err.PERMISSION_DENIED) {
    navigator.geolocation.clearWatch(locationWatch);
    locationWatch = null;
    writePref("tripLocation", "0");
  }
  renderTrip();
}

// Keep the screen on while a trip is open (where the browser allows it), and catch up on the
// train as soon as the page is looked at again.
async function keepAwake() {
  if (!state.trip || wakeLock || document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => (wakeLock = null));
  } catch {}
}
document.addEventListener("visibilitychange", () => {
  if (!state.trip || document.visibilityState !== "visible") return;
  keepAwake();
  refresh();
});

// Open the trip a link names (?train=<train>&from=<code>&to=<code>), if its train is running.
function applyUrl() {
  const params = new URLSearchParams(location.search);
  const t = params.get("train") && findTrain(params.get("train"));
  if (t) startTrip(t.trainID, { from: params.get("from")?.toUpperCase(), to: params.get("to")?.toUpperCase() });
  else setUrlParam("train", null);
}

start({
  hash: false, // the view follows the train; the trip itself is the link
  render: () => (state.trip ? renderTrip() : renderFind()),
  tick: () => state.trip && renderTrip(), // countdowns and "Now arriving" move between refreshes
  frame: () => state.trip?.follow && !map.isEasing() && followTrain(),
  loaded: applyUrl,
  // Tapping the map while looking for a train picks it, or a station's trains.
  trainClick: (id) => !state.trip && startTrip(id),
  stationClick: (code) => !state.trip && showStationTrains(code),
});

// Dragging the map is a sign you want to look around: stop following until asked again.
map.on("dragstart", () => {
  if (!state.trip?.follow) return;
  state.trip.follow = false;
  renderTrip();
});

