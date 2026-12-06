// The live map both pages share: the basemap, the Amtraker feed, dead reckoning and drawing the
// trains. Each page (app.js for the full map, trip.js for "My trip") calls start() with hooks
// for what's its own: the side panel, what a click on a train or station does, and so on.
import { buildStyle } from "./style.js";
import { buildSprites, buildArrow, buildBlocks, digitPixels, spriteImageData, SCALE, VEHICLE, NARROW_WIDTH, LOCO_NUMBER, NUMBER_DEPTH } from "./sprites.js";
import { planMotion, easeFrom, positionAt, trailAt, hasArrived, travelledAt, metersAheadTo, sliceTrack } from "./motion.js";
import { animateIcon } from "./icon.js";

const API = "https://api-v3.amtraker.com/v3";
const REFRESH_MS = 60_000;
const MOTION_MS = 100; // how often extrapolated positions are redrawn
const SPRITE_ZOOM = 8; // below this, trains are drawn as a slice of track instead of a sprite
const MIN_CARS = 3; // every loco pulls at least this many cars, so a train always reads as one
const CAR_ZOOMS = [12, 13, 13.75, 14.25, 14.75]; // zoom at which the 4th, 5th, … car is coupled on, up to eight
const ICON_SIZE = [7, 0.6, 12, 0.95, 15, 1.6]; // [zoom, size, …] for vehicle sprites
const TRAIL_PX = 26; // on-screen length of a low-zoom train

// [mph, color] stops for the speed heatmap: slow is deep purple, fast is bright yellow.
export const SPEED_RAMP = [
  [15, "#4a1486"],
  [35, "#9c179e"],
  [55, "#d8576b"],
  [75, "#f89540"],
  [100, "#f0f921"],
];

const AMTRAK_RED = "#c8102e";
export const STALE_MIN = 10; // a position fix older than this many minutes is flagged as stale
const STALE_OPACITY = ["case", ["get", "stale"], 0.45, 1]; // stale trains are faded on the map
const ARRIVING_M = 1500; // a moving train this close to its next stop is "now arriving"
const NUMBER_ZOOM = 11; // from here the train number is painted on the first car instead of labelled beside it
const NUMBER_SIZE = [NUMBER_ZOOM, 10, 12, 12, 15, 21]; // [zoom, text size, …] for the painted number
// The line is double track: every train runs half a lane to the right of the route line (positive
// lanes are right of travel), so trains heading opposite ways pass on their own tracks instead of
// sharing one down the middle.
const HOME_LANE = 0.5;
// Tried in order when trains overlap. Trains only ever step further to their own right, so they
// never cut across each other or onto the other direction's track.
const LANES = Array.from({ length: 13 }, (_, i) => HOME_LANE + i);
// Stopped trains never cross anything, so in a crowded station they pack in on either side.
const PARKED_LANES = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6].map((l) => HOME_LANE + l);
// Lanes are worked out at the zoom you're viewing, so trains that would overlap there split onto
// parallel tracks (zoomed out, sprites cover kilometres of track). Above this zoom they're
// worked out as if the map were at it, so a train keeps its lane while you zoom in close.
const LANE_REF_ZOOM = 14;
// Trains are drawn with the narrow sprites and thin trails so side-by-side lanes pack tightly.
const CAR_PX = 12; // drawn car width in icon pixels (8 art px × 1.5)
const LANE_ICON_PX = 12.5; // lane spacing for sprites, in icon pixels (scaled by icon-size): cars almost touching
const TRAIL_PX_WIDTH = 4; // low-zoom trail casing width
const LANE_TRAIL_PX = 5; // lane spacing for low-zoom trails, in screen pixels
const NARROW_TEXT = 0.75; // painted-number size on the narrow cars, relative to NUMBER_SIZE
// Crossovers, in art pixels along the train (a car is 21 rows, the loco 23).
// Length of the crossover each vehicle runs through, per lane crossed, so it never swings more
// than about 10° off the track (a lane is 12.5 / 1.5 ≈ 8 art px across; smoothstep's steepest
// slope is 1.5× its average).
const SWITCH_ROWS_PER_LANE = 70;
const SWITCH_STALL_ROWS_PER_S = 40; // how fast a crossover finishes once the train has stopped
const TRAIN_ROWS = 23 + (MIN_CARS + CAR_ZOOMS.length) * 21; // longest train (loco + eight cars), bounds when a crossover is done
const SETTLE_MS = 3000; // lanes snap into place (no crossovers) this long after the first draw
const HEAD_ICON_SIZE = 0.55; // icon-size of the low-zoom direction arrow
// On a tilted map, zoomed in, trains stand up as 3D blocks built from their sprites.
const BLOCK_ZOOM = 12;
const BLOCK_PITCH = 10; // degrees of tilt before the flat sprites give way to blocks
const STALE_GREY = "#9aa3b2"; // stale trains' blocks are faded toward this (extrusions have no per-feature opacity)

const HEADING_DEG = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 };

const protocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", protocol.tile);

export const sprites = buildSprites();
export const spriteUrls = Object.fromEntries(Object.entries(sprites).map(([k, c]) => [k, c.toDataURL()]));

// Direction arrows are coloured by the train's current speed on the heatmap ramp (one image per
// 10 mph band) and stack more chevrons as it speeds up; a stopped train gets a flat grey bar.
const ARROW_STEP = 10;
const CHEVRON_MPH = [40, 70]; // a second chevron from 40 mph, a third from 70
// Each also has a "-narrow" variant for trains drawn side by side.
const arrows = {};
for (const thin of [false, true]) {
  const suffix = thin ? "-narrow" : "";
  arrows[`arrow-stopped${suffix}`] = buildArrow("#9aa3b2", 0, { thin });
  for (let mph = 0; mph <= SPEED_RAMP.at(-1)[0]; mph += ARROW_STEP) {
    arrows[`arrow-${mph}${suffix}`] = buildArrow(speedColor(mph), 1 + CHEVRON_MPH.filter((m) => mph >= m).length, { thin });
  }
}

// Headlight beam for dark mode: a warm cone widening ahead of the train (pointing up, i.e.
// north before rotation), fading out with distance. Its narrow base sits on the loco's nose.
function headlightBeam() {
  const w = 56;
  const h = 100;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  const fade = ctx.createLinearGradient(0, h, 0, 0);
  fade.addColorStop(0, "rgba(255, 236, 160, 0.9)");
  fade.addColorStop(0.35, "rgba(255, 228, 140, 0.55)");
  fade.addColorStop(1, "rgba(255, 220, 120, 0)");
  ctx.fillStyle = fade;
  ctx.beginPath();
  ctx.moveTo(w / 2 - 6, h);
  ctx.lineTo(w / 2 + 6, h);
  ctx.lineTo(w, 0);
  ctx.lineTo(0, 0);
  ctx.closePath();
  ctx.fill();
  return canvas;
}
arrows.headlight = headlightBeam();

// Acela trains are led by their own power car; everything else by the standard loco.
export function locoName(t) {
  return t.routeName === "Acela" ? "acela" : "loco";
}

const blocks = buildBlocks();

// Parked at a station: nothing in front of the train. Stopped elsewhere: a flat bar.
function arrowImage(t) {
  const mph = t.velocity ?? 0;
  if (!isMoving(t)) return stopContext(t, false).at ? null : "arrow-stopped";
  return `arrow-${Math.min(SPEED_RAMP.at(-1)[0], Math.round(mph / ARROW_STEP) * ARROW_STEP)}`;
}

// Interpolated hex colour for a speed, matching the heatmap's line-color expression.
function speedColor(mph) {
  const i = SPEED_RAMP.findIndex(([stop]) => mph <= stop);
  if (i <= 0) return SPEED_RAMP[i < 0 ? SPEED_RAMP.length - 1 : 0][1];
  const [[m0, c0], [m1, c1]] = [SPEED_RAMP[i - 1], SPEED_RAMP[i]];
  return mixColor(c0, c1, (mph - m0) / (m1 - m0));
}

// Hex colour `u` of the way from `a` to `b`.
function mixColor(a, b, u) {
  const rgb = (c) => [1, 3, 5].map((j) => parseInt(c.slice(j, j + 2), 16));
  const [x, y] = [rgb(a), rgb(b)];
  return (
    "#" +
    x
      .map((v, j) =>
        Math.round(v + (y[j] - v) * u)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}

export const state = {
  trains: [], // flattened list of train objects
  stations: {},
  selectedId: null, // the train whose route is drawn (on the trip page, the trip's train)
  query: "",
  routes: { type: "FeatureCollection", features: [] }, // GTFS track geometry, see scripts/build_routes.py
  trainShapes: {}, // train number -> shape id
  shapeCoords: new Map(), // shape id -> [lon, lat][]
  plans: new Map(), // trainID -> dead-reckoning plan, rebuilt on every refresh
  stationTrackFeatures: [], // rail lines around major stations, from data/station-tracks.geojson
  stationTracks: [], // one main track per station, built from those once the stations load
  lanes: new Map(), // trainID -> lane it was drawn in last frame, so lanes stick
  laneAnims: new Map(), // trainID -> { from, to, start } crossover between lanes
  settleUntil: 0, // crossovers are skipped until this time, so the first layout just snaps
  crossing: false, // any crossover in progress (animate every frame)
  solid: false, // trains drawn as 3D blocks last frame (see solidView)
  loaded: false, // first successful fetch applies ?train= / ?station=
  speed: null, // 30-day speed heatmap, fetched the first time it's switched on
  showSpeed: false,
  speedPeriod: "", // heatmap time of day: "" all day, or "0".."5" (see SPEED_PERIODS)
  showTrains: true,
  theme: preferredTheme(),
  trip: null, // { trainID, from, to, … } while the trip page tracks a trip (see trip.js)
  me: null, // { lon, lat } from the browser while a trip uses your location
  meError: null,
};

// A shared link may carry its own view (#zoom/lat/lon); read this before MapLibre writes a default.
export const linkHasView = /^#[\d.]+\/[-\d.]+\/[-\d.]+/.test(location.hash);
export const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------------------------------------------------------------------------
// Map

export let map;

// What the page does with the shared map; see start().
const page = {
  render() {}, // redraw the side panel after a refresh (or anything else that changes it)
  tick() {}, // every few seconds between refreshes, for countdowns and "Now arriving"
  frame() {}, // after trains are redrawn, e.g. to follow one
  loaded() {}, // once, after the first successful fetch
  trainClick() {},
  stationClick() {},
  themeChanged() {},
};

/**
 * Build the map and start the feed. `options` holds the page's hooks (see `page`) and
 * `hash`: whether the view goes in the URL's #zoom/lat/lon.
 */
export function start({ hash = true, ...hooks } = {}) {
  Object.assign(page, hooks);
  document.documentElement.dataset.theme = state.theme;
  map = new maplibregl.Map({
    container: "map",
    style: buildStyle(state.theme),
    center: [-96, 39],
    zoom: 3.6,
    minZoom: 2,
    maxZoom: 15,
    // Overture tiles are detailed and heavy; keep only a screenful or so of them per source
    // instead of MapLibre's default of five zoom levels' worth.
    maxTileCacheSize: 30,
    maxTileCacheZoomLevels: 1,
    hash,
    attributionControl: false,
  });
  placeControls();
  map.on("style.load", addOverlays);

  for (const layer of [...TRAIN_LAYERS, "stations"]) {
    map.on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
    map.on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
  }
  for (const layer of TRAIN_LAYERS) {
    map.on("click", layer, (e) => {
      const f = e.features[0];
      if (f) page.trainClick(f.properties.trainID);
    });
  }
  map.on("click", "stations", (e) => {
    const trainLayers = TRAIN_LAYERS.filter((l) => map.getLayer(l));
    if (map.queryRenderedFeatures(e.point, { layers: trainLayers }).length) return;
    const f = e.features[0];
    if (f) page.stationClick(f.properties.code);
  });

  document.querySelector("#theme-toggle")?.addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    writePref("theme", state.theme);
    applyTheme();
  });
  document.querySelector("#panel-toggle")?.addEventListener("click", () => document.body.classList.toggle("panel-collapsed"));
  animateIcon(document.querySelector(".logo"), document.getElementById("favicon"));

  refresh();
  setInterval(refresh, REFRESH_MS);
  requestAnimationFrame(animate);
  map.on("zoom", () => (zooming = true));
  map.on("pitch", () => solidView() !== state.solid && (zooming = true)); // swap sprites and blocks as soon as the tilt crosses over
  map.on("moveend", (e) => !e.quiet && (lastMotion = 0)); // pick up trains panned into view
  setInterval(() => page.tick(), 5_000);
}

// The map's buttons sit top right at every size: on a phone the panel is a bottom sheet covering
// the bottom of the map. The attribution stays bottom right.
function placeControls() {
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
  map.addControl(new maplibregl.GeolocateControl({ trackUserLocation: false }), "top-right");
  map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Train data <a href="https://amtraker.com">Amtraker</a>' }), "bottom-right");
}

function addOverlays() {
  for (const [id, canvas] of Object.entries(sprites)) {
    if (!id.startsWith("side-") && id !== "station" && !map.hasImage(id)) {
      map.addImage(id, spriteImageData(canvas), { pixelRatio: SCALE / 1.5 });
    }
  }

  map.addSource("corridors", { type: "geojson", data: state.routes });
  map.addSource("route", { type: "geojson", data: routeGeoJSON() });
  map.addSource("stations", { type: "geojson", data: stationsGeoJSON() });
  for (const [id, canvas] of Object.entries(arrows)) {
    if (!map.hasImage(id)) map.addImage(id, spriteImageData(canvas), { pixelRatio: SCALE / 1.5 });
  }

  const { points, trails, vehicles, solids, beams } = trainFeatures();
  map.addSource("trains", { type: "geojson", data: points });
  map.addSource("train-trails", { type: "geojson", data: trails });
  map.addSource("train-vehicles", { type: "geojson", data: vehicles });
  map.addSource("train-blocks", { type: "geojson", data: solids });
  map.addSource("train-beams", { type: "geojson", data: beams });

  const dark = state.theme === "dark";
  const accent = dark ? "#7ea2ff" : "#2f5bc4";
  // Amtrak corridors from GTFS, visible at every zoom; sits under basemap labels.
  map.addLayer(
    {
      id: "corridors",
      type: "line",
      source: "corridors",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": dark ? "#55638a" : "#8d9ccb",
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 3, 0.9, 10, 0.6],
        "line-width": ["interpolate", ["linear"], ["zoom"], 3, 1.2, 8, 2, 13, 3],
      },
    },
    "water-labels",
  );
  // 30-day average speed per ~1 km of track, from scripts/speed (see the speed-heatmap workflow).
  map.addSource("speed", { type: "geojson", data: state.speed ?? { type: "FeatureCollection", features: [] } });
  map.addLayer(
    {
      id: "speed-heatmap",
      type: "line",
      source: "speed",
      filter: ["has", speedProp()],
      layout: { "line-join": "round", "line-cap": "round", visibility: state.showSpeed ? "visible" : "none" },
      paint: {
        "line-color": speedColorExpr(),
        "line-width": ["interpolate", ["linear"], ["zoom"], 3, 2.5, 8, 4, 13, 7],
      },
    },
    "water-labels",
  );
  map.addLayer(
    {
      id: "route-casing",
      type: "line",
      source: "route",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": dark ? "#0f1116" : "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 3, 5, 12, 9] },
    },
    "water-labels",
  );
  const routeWidth = ["interpolate", ["linear"], ["zoom"], 3, 2.5, 12, 5];
  map.addLayer(
    {
      id: "route-line",
      type: "line",
      source: "route",
      filter: ["!", ["get", "approx"]],
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": accent, "line-width": routeWidth },
    },
    "water-labels",
  );
  map.addLayer(
    {
      id: "route-line-approx",
      type: "line",
      source: "route",
      filter: ["get", "approx"],
      paint: { "line-color": accent, "line-width": routeWidth, "line-dasharray": [1, 1.5] },
    },
    "water-labels",
  );
  // Your leg of a tracked trip, bolder than the rest of the route (which fades; see applyTripStyle).
  map.addSource("trip-leg", { type: "geojson", data: tripLegGeoJSON() });
  map.addLayer(
    {
      id: "trip-leg-casing",
      type: "line",
      source: "trip-leg",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": dark ? "#0f1116" : "#ffffff", "line-width": ["interpolate", ["linear"], ["zoom"], 3, 8, 12, 14] },
    },
    "water-labels",
  );
  map.addLayer(
    {
      id: "trip-leg",
      type: "line",
      source: "trip-leg",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": accent, "line-width": ["interpolate", ["linear"], ["zoom"], 3, 5, 12, 9] },
    },
    "water-labels",
  );
  map.addLayer({
    id: "stations",
    type: "circle",
    source: "stations",
    paint: {
      "circle-radius": [
        "interpolate",
        ["linear"],
        ["zoom"],
        3,
        ["case", ["get", "tripEnd"], 6, ["get", "onRoute"], 4, 1.6],
        10,
        ["case", ["get", "tripEnd"], 10, ["get", "onRoute"], 7, 5],
      ],
      "circle-color": ["case", ["get", "onRoute"], ["get", "stopColor"], dark ? "#cfd3dc" : "#ffffff"],
      "circle-stroke-color": dark ? "#0f1116" : "#2b2f3a",
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 3, 0.6, 10, 1.5],
    },
  });
  map.addLayer({
    id: "station-labels",
    type: "symbol",
    source: "stations",
    minzoom: 7,
    layout: {
      "text-field": ["get", "code"],
      "text-font": ["Noto Sans Medium"],
      "text-size": 11,
      "text-offset": [0, 1.1],
      "text-anchor": "top",
    },
    paint: { "text-color": dark ? "#d6d6dc" : "#2b2f3a", "text-halo-color": dark ? "#0f1116" : "#ffffff", "text-halo-width": 1.4 },
  });
  // Low zoom: each train is a short stretch of its own track, so it bends with the rails.
  map.addLayer({
    id: "train-trail-casing",
    type: "line",
    source: "train-trails",
    maxzoom: SPRITE_ZOOM,
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": "#141a28",
      "line-width": ["+", ["get", "trailWidth"], ["case", ["get", "selected"], 2, 0]],
      "line-offset": ["get", "lineOffset"],
      "line-opacity": STALE_OPACITY,
    },
  });
  map.addLayer({
    id: "train-trail",
    type: "line",
    source: "train-trails",
    maxzoom: SPRITE_ZOOM,
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": "#2f5bc4",
      "line-width": ["+", ["*", ["get", "trailWidth"], 0.65], ["case", ["get", "selected"], 1.5, 0]],
      "line-offset": ["get", "lineOffset"],
      "line-opacity": STALE_OPACITY,
    },
  });
  map.addLayer({
    id: "train-trail-stripe",
    type: "line",
    source: "train-trails",
    maxzoom: SPRITE_ZOOM,
    layout: { "line-cap": "butt", "line-join": "round" },
    paint: { "line-color": "#e9edf3", "line-width": ["*", ["get", "trailWidth"], 0.17], "line-offset": ["get", "lineOffset"], "line-opacity": STALE_OPACITY },
  });
  map.addLayer({
    id: "train-heads",
    type: "symbol",
    source: "trains",
    maxzoom: SPRITE_ZOOM,
    layout: {
      "icon-image": ["coalesce", ["get", "arrow"], ""], // no arrow while parked at a station
      "icon-rotate": ["get", "bearing"],
      "icon-rotation-alignment": "map",
      "icon-size": HEAD_ICON_SIZE,
      "icon-offset": ["coalesce", ["get", "headOffset"], ["literal", [0, 0]]], // unset for trains outside the view
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "text-field": ["get", "trainNum"],
      "text-font": ["Noto Sans Medium"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 3, 9, 10, 12],
      "text-radial-offset": 1.6,
      "text-variable-anchor": ["top", "bottom", "left", "right"],
      "text-allow-overlap": false,
      "text-optional": true,
    },
    paint: {
      "text-color": ["get", "textColor"],
      "text-halo-color": ["get", "iconColor"],
      "text-halo-width": 3,
      "icon-opacity": STALE_OPACITY,
    },
  });
  // Dark mode: moving locos throw a headlight beam on the ground ahead, from the nose (flat or 3D).
  map.addLayer({
    id: "train-headlights",
    type: "symbol",
    source: "train-beams",
    minzoom: SPRITE_ZOOM,
    layout: {
      "icon-image": "headlight",
      "icon-anchor": "bottom",
      "icon-rotate": ["get", "bearing"],
      "icon-rotation-alignment": "map",
      "icon-size": ["interpolate", ["linear"], ["zoom"], ...ICON_SIZE],
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
    paint: { "icon-opacity": ["case", ["get", "stale"], 0.25, 0.85] },
  });
  // Zoomed in: one sprite per vehicle, each placed on the track at its own bearing.
  map.addLayer({
    id: "train-vehicles",
    type: "symbol",
    source: "train-vehicles",
    minzoom: SPRITE_ZOOM,
    layout: {
      "icon-image": ["get", "image"],
      "icon-rotate": ["get", "bearing"],
      "icon-rotation-alignment": "map",
      "icon-size": ["interpolate", ["linear"], ["zoom"], ...ICON_SIZE],
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "symbol-sort-key": ["case", ["get", "selected"], 1, 0],
      "symbol-z-order": "source",
    },
    paint: { "icon-opacity": STALE_OPACITY },
  });
  // Tilted: the same vehicles as 3D blocks (see blockFeatures).
  map.addLayer({
    id: "train-blocks",
    type: "fill-extrusion",
    source: "train-blocks",
    minzoom: BLOCK_ZOOM,
    paint: { "fill-extrusion-color": ["get", "color"], "fill-extrusion-base": ["get", "base"], "fill-extrusion-height": ["get", "height"] },
  });
  // Train number painted on the first car in Amtrak red, once the cars are big enough to hold it.
  // The font server has no bold weight, so a white-outlined copy sits under a copy whose red halo
  // thickens the strokes.
  const numberLayout = {
    "text-field": ["get", "trainNum"],
    "text-font": ["Noto Sans Medium"],
    // Scaled down so the number fits across the narrow cars.
    "text-size": ["interpolate", ["linear"], ["zoom"], ...NUMBER_SIZE.map((v, i) => (i % 2 ? v * NARROW_TEXT : v))],
    "text-rotate": ["get", "textRotate"],
    "text-rotation-alignment": "map",
    "text-allow-overlap": true,
    "text-ignore-placement": true,
  };
  const numberLayer = (id, paint) => ({
    id,
    type: "symbol",
    source: "train-vehicles",
    minzoom: NUMBER_ZOOM,
    filter: ["==", ["get", "numbered"], true],
    layout: numberLayout,
    paint,
  });
  map.addLayer(
    numberLayer("train-numbers-outline", { "text-color": AMTRAK_RED, "text-halo-color": "rgba(255,255,255,0.9)", "text-halo-width": 1.6, "text-opacity": STALE_OPACITY }),
  );
  map.addLayer(numberLayer("train-numbers", { "text-color": AMTRAK_RED, "text-halo-color": AMTRAK_RED, "text-halo-width": 0.6, "text-opacity": STALE_OPACITY }));
  // Train number label beside the train, until it's painted on the first car instead (or, in 3D,
  // on the side of the loco).
  map.addLayer({
    id: "trains",
    type: "symbol",
    source: "trains",
    minzoom: SPRITE_ZOOM,
    maxzoom: NUMBER_ZOOM,
    layout: {
      "text-field": ["get", "trainNum"],
      "text-font": ["Noto Sans Medium"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 3, 9, 10, 12],
      "text-radial-offset": 1.6,
      "text-variable-anchor": ["top", "bottom", "left", "right"],
      "text-allow-overlap": false,
      "text-optional": true,
    },
    paint: {
      "text-color": ["get", "textColor"],
      "text-halo-color": ["get", "iconColor"],
      "text-halo-width": 3,
    },
  });
  // You, while a trip uses your location: on top of everything.
  map.addSource("me", { type: "geojson", data: meGeoJSON() });
  map.addLayer({ id: "me-halo", type: "circle", source: "me", paint: { "circle-radius": 16, "circle-color": "#1a73e8", "circle-opacity": 0.18 } });
  map.addLayer({
    id: "me",
    type: "circle",
    source: "me",
    paint: { "circle-radius": 7, "circle-color": "#1a73e8", "circle-stroke-color": "#ffffff", "circle-stroke-width": 2.5 },
  });
  applyTrainVisibility();
  applyTripStyle();
}

const TRAIN_LAYERS = ["train-vehicles", "train-blocks", "trains", "train-heads", "train-trail-casing"];
const TRAIN_DRAW_LAYERS = [
  "train-headlights",
  "train-blocks",
  "train-trail-casing",
  "train-trail",
  "train-trail-stripe",
  "train-heads",
  "train-vehicles",
  "train-numbers-outline",
  "train-numbers",
  "trains",
];

export function applyTrainVisibility() {
  for (const id of TRAIN_DRAW_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", state.showTrains ? "visible" : "none");
}

// ---------------------------------------------------------------------------
// Data

export async function refresh() {
  try {
    const [trainsRes, stationsRes] = await Promise.all([
      fetch(`${API}/trains`),
      Object.keys(state.stations).length ? null : fetch(`${API}/stations`),
      state.routes.features.length ? null : loadRoutes(),
    ]);
    const trains = await trainsRes.json();
    if (stationsRes) {
      state.stations = await stationsRes.json();
      state.stationTracks = stationSpines(state.stationTrackFeatures);
    }
    state.trains = Object.values(trains)
      .flat()
      .filter((t) => Number.isFinite(t.lat) && Number.isFinite(t.lon));
    state.trains.forEach((t) => reconcileStops(t));
    buildPlans();
    if (!state.loaded) {
      state.loaded = true;
      page.loaded();
    }
    setStatus(`${state.trains.length} · updated ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  } catch (err) {
    console.error(err);
    setStatus("can't reach Amtraker, retrying…");
  }
  render();
}

// The feed sometimes leaves stops stuck at "Station" after the train has left them: train 99
// can report Boston through New Rochelle as in-station while it's south of Baltimore. Check the
// statuses against the timetable before anything reads them. A stop is departed when a later stop
// already is, or when it's "Station" but its departure time (estimated, else scheduled) has
// passed and the train is nowhere near it; a far-off "Station" stop still to come is en route.
// A train that hasn't set off is left alone: the feed keeps late or cancelled ones at their
// origin with every stop "Station".
const STUCK_STATION_M = 2_000;

function reconcileStops(t, now = Date.now()) {
  const stops = t.stations ?? [];
  if (t.trainState === "Predeparture") return;
  const lastDeparted = stops.findLastIndex((s) => s.status === "Departed");
  stops.forEach((s, i) => {
    if (s.status === "Departed") return;
    const st = state.stations[s.code];
    const away = st && Number.isFinite(st.lat) ? metersBetween(t, st) > STUCK_STATION_M : false;
    const leaves = Date.parse(s.dep || s.schDep || s.arr || s.schArr);
    if (i < lastDeparted || (s.status === "Station" && away && leaves < now)) s.status = "Departed";
    else if (s.status === "Station" && away) s.status = "Enroute";
  });
}

export function metersBetween(a, b) {
  return Math.hypot((b.lon - a.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180), (b.lat - a.lat) * 110_540);
}

async function loadRoutes() {
  try {
    const [routes, trainShapes] = await Promise.all([fetch("data/routes.geojson").then((r) => r.json()), fetch("data/train-shapes.json").then((r) => r.json())]);
    state.routes = routes;
    state.trainShapes = trainShapes;
    state.shapeCoords = new Map(routes.features.map((f) => [f.properties.shape, f.geometry.coordinates]));
    map.getSource("corridors")?.setData(routes);
  } catch (err) {
    console.warn("Route geometry unavailable; run scripts/build_routes.py", err);
  }
  try {
    state.stationTrackFeatures = (await fetch("data/station-tracks.geojson").then((r) => r.json())).features;
  } catch {
    state.stationTrackFeatures = []; // optional; built by `npm run station-tracks`
  }
}

export function shapeFor(t) {
  return state.shapeCoords.get(state.trainShapes[t.trainNum]);
}

// Within a major station, the station's main track (see stationSpines) takes priority over the
// train's GTFS route shape, so every train there runs along the same straight line and the
// lanes stack them neatly side by side instead of each following a different shape.
// Each new plan eases in from the last one (see easeFrom), so a fresh fix never teleports a train.
function buildPlans() {
  const now = Date.now();
  const prev = state.plans;
  state.plans = new Map(state.trains.map((t) => [t.trainID, easeFrom(planFor(t), prev?.get(t.trainID), now)]));
}

function planFor(t) {
  const next = nextStop(t);
  const st = next && state.stations[next.code];
  const stop = st && Number.isFinite(st.lat) ? st : undefined;
  const local = stationTrackFor(t);
  if (local) {
    const plan = planMotion(t, local, stop, HEADING_DEG[t.heading]);
    if (plan.kind === "track") return plan;
  }
  return planMotion(t, shapeFor(t), stop, HEADING_DEG[t.heading]);
}

const STATION_TRACK_M = 250; // how far a train may be from a station's main track to use it
const SPINE_CENTER_M = 200; // a station's main track must pass this close to the station
const CHAIN_TURN = 0.15; // radians; sharper joins are turnouts, not the same track

// Distance (m) from a [lon, lat] point to a line.
function distanceToLine([lon, lat], line) {
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180);
  const here = [lon * kx, lat * 110_540];
  let d = Infinity;
  for (let i = 0; i < line.length - 1; i++) {
    d = Math.min(d, segmentDistance(here, here, [line[i][0] * kx, line[i][1] * 110_540], [line[i + 1][0] * kx, line[i + 1][1] * 110_540]));
  }
  return d;
}

// Nearest station main track to the train, if it's at one of the stations.
function stationTrackFor(t) {
  let best = null;
  for (const track of state.stationTracks) {
    const d = distanceToLine([t.lon, t.lat], track);
    if (d < STATION_TRACK_M && (!best || d < best.d)) best = { track, d };
  }
  return best?.track ?? null;
}

// One main track per station: the longest straight run of chained track passing by the station.
function stationSpines(features) {
  const byStation = Map.groupBy(features, (f) => f.properties.station);
  const spines = [];
  for (const [code, group] of byStation) {
    const st = state.stations[code];
    if (!st) continue;
    const center = [st.lon, st.lat];
    const length = (line) => line.slice(1).reduce((sum, c, i) => sum + Math.hypot((c[0] - line[i][0]) * Math.cos((c[1] * Math.PI) / 180), c[1] - line[i][1]), 0);
    const through = chainTracks(group)
      .flatMap(splitAtKinks)
      .filter((line) => distanceToLine(center, line) < SPINE_CENTER_M);
    const spine = through.sort((a, b) => length(b) - length(a))[0];
    if (spine) spines.push(spine);
  }
  return spines;
}

// Some extracted pieces fold back on themselves (New York Penn's run east, back west for over a
// kilometre, then east again), which would lay a train around a hairpin. Cut a line wherever it
// turns sharper than KINK_TURN between one segment and the next.
const KINK_TURN = Math.PI / 4;

function splitAtKinks(line) {
  const heading = (a, b) => Math.atan2((b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180), b[1] - a[1]);
  const parts = [[line[0], line[1]]];
  for (let i = 2; i < line.length; i++) {
    const turn = Math.abs(((heading(line[i - 1], line[i]) - heading(line[i - 2], line[i - 1]) + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
    if (turn > KINK_TURN) parts.push([line[i - 1]]);
    parts.at(-1).push(line[i]);
  }
  return parts.filter((part) => part.length >= 2);
}

// The extracted station tracks arrive as short pieces (Overture segments, cut at tile edges).
// Join pieces that meet end to end and carry on in nearly the same direction, so a train has
// a continuous track through the station instead of running off the end of a 50 m stub.
function chainTracks(features) {
  const key = ([lon, lat]) => `${lon.toFixed(5)},${lat.toFixed(5)}`;
  const pieces = features.map((f) => f.geometry.coordinates);
  const ends = new Map(); // endpoint key -> pieces touching it
  pieces.forEach((p, i) => {
    for (const end of [p[0], p.at(-1)]) {
      const k = key(end);
      if (!ends.has(k)) ends.set(k, []);
      ends.get(k).push(i);
    }
  });
  const heading = (a, b) => Math.atan2(b[0] - a[0], b[1] - a[1]);
  const used = new Set();
  // Extend `line` from its last point with the straightest unused piece that continues it.
  const extend = (line) => {
    for (;;) {
      const tip = line.at(-1);
      const dir = heading(line.at(-2), tip);
      let best = null;
      for (const j of ends.get(key(tip)) ?? []) {
        if (used.has(j)) continue;
        const p = key(pieces[j][0]) === key(tip) ? pieces[j] : [...pieces[j]].reverse();
        const turn = Math.abs(((heading(p[0], p[1]) - dir + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
        if (turn < CHAIN_TURN && (!best || turn < best.turn)) best = { j, p, turn };
      }
      if (!best) return line;
      used.add(best.j);
      line.push(...best.p.slice(1));
    }
  };
  const tracks = [];
  pieces.forEach((p, i) => {
    if (used.has(i)) return;
    used.add(i);
    const forward = extend([...p]);
    tracks.push(extend(forward.reverse()));
  });
  return tracks;
}

export function trainPosition(t, now = Date.now()) {
  const plan = state.plans.get(t.trainID);
  return plan ? positionAt(plan, now) : { lon: t.lon, lat: t.lat, bearing: HEADING_DEG[t.heading] ?? 0 };
}

// Point features drive the sprites, arrows and labels; line features are the low-zoom trains.
function iconSizeAt(zoom) {
  for (let i = 0; i < ICON_SIZE.length - 2; i += 2) {
    const [z0, s0, z1, s1] = ICON_SIZE.slice(i, i + 4);
    if (zoom <= z1) return s0 + (s1 - s0) * Math.max(0, (zoom - z0) / (z1 - z0));
  }
  return ICON_SIZE.at(-1);
}

function carsAt(zoom) {
  return MIN_CARS + CAR_ZOOMS.filter((z) => zoom >= z).length;
}

// Locomotive plus however many cars this zoom allows, strung nose to tail along the train's
// lane rail (see laneRail): each vehicle is a chord whose ends both sit on the rail, so the
// consist bends with the track and stays coupled on the inside and outside of a curve alike.
// `laneOf(rows)` is the (possibly mid-crossover) lane `rows` art px behind the nose.
// `centreM` (stopped trains) is where the middle of the train goes, meters ahead of its position.
// With `solid`, vehicles come back as 3D blocks (see blockFeatures) instead of sprite points.
// A moving loco's headlight beam goes in `beams`, if given (dark mode).
function vehicleFeatures(t, plan, now, zoom, metersPerPx, properties, laneOf, centreM = null, solid = false, beams = null) {
  const cars = carsAt(zoom);
  const pxPerArtPx = 1.5 * iconSizeAt(zoom);
  const trainRows = VEHICLE.locoLength + cars * (VEHICLE.gap + VEHICLE.carLength);
  // A moving train's position is its nose; a stopped one is centred (see parkedCentre), so
  // trains standing at a station sit side by side, engines at opposite ends.
  const lead = centreM === null ? 0 : trainRows / 2 + centreM / (pxPerArtPx * metersPerPx);
  const rail = laneRail(plan ?? { kind: "free", ...trainPosition(t, now), speed: 0, t0: now }, now, pxPerArtPx * metersPerPx, LANE_ICON_PX * iconSizeAt(zoom), laneOf, trainRows, lead);
  const suffix = "-narrow";
  const state = (properties.moving ? "move" : "idle") + suffix;
  const out = [];
  let at = rail.start;
  const place = (image, length, extra = {}) => {
    const rear = rail.chord(at, length * pxPerArtPx);
    const nose = fromWorld(at.point);
    const tail = fromWorld(rear.point);
    const kx = Math.cos((nose.lat * Math.PI) / 180);
    const bearing = ((Math.atan2((nose.lng - tail.lng) * kx, nose.lat - tail.lat) * 180) / Math.PI + 360) % 360;
    if (extra.lead && beams && properties.moving) {
      beams.push({ type: "Feature", geometry: { type: "Point", coordinates: [nose.lng, nose.lat] }, properties: { trainID: t.trainID, bearing, stale: properties.stale } });
    }
    if (solid) {
      out.push(...blockFeatures(image, at.point, rear.point, length, pxPerArtPx * metersPerPx, properties, extra.lead ? t.trainNum : null));
      at = rear;
      return;
    }
    const center = fromWorld([(at.point[0] + rear.point[0]) / 2, (at.point[1] + rear.point[1]) / 2]);
    // The number runs along the car, turned so it never reads upside down. Near-vertical text
    // always reads bottom-to-top (flip window is 160–340°, not 180–360°) so a number like 89
    // can't wobble between orientations and read as 68.
    const flipped = bearing >= 160 && bearing < 340;
    const textRotate = flipped ? bearing + 90 : bearing - 90;
    out.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [center.lng, center.lat] },
      properties: { ...properties, ...extra, image, bearing, textRotate },
    });
    at = rear;
  };
  place(`${locoName(t)}-${state}`, VEHICLE.locoLength, { lead: true });
  for (let i = 0; i < cars; i++) {
    at = rail.along(at, VEHICLE.gap * pxPerArtPx);
    place(i === cars - 1 ? `car-tail-${state}` : `car-${state}`, VEHICLE.carLength, { numbered: i === 0 });
  }
  return out;
}

// One vehicle as extruded blocks (see buildBlocks), laid on the chord from `nose` to `rear` (map
// pixels) that its sprite would cover. Sizes are in art pixels like the sprite's, so trains keep
// the same oversized proportions as the flat ones. A loco also gets `number` in red pixel digits
// on both sides, as on the side view, reading left to right from either side.
function blockFeatures(image, nose, rear, length, metersPerArtPx, properties, number = null) {
  const len = Math.hypot(rear[0] - nose[0], rear[1] - nose[1]) || 1;
  const step = len / length; // map px per art px
  const u = [(rear[0] - nose[0]) / len, (rear[1] - nose[1]) / len]; // toward the rear
  const right = [u[1], -u[0]]; // right of travel (map y points down); column 0 is on the left
  const at = (row, col) => {
    const a = row * step;
    const c = (col - NARROW_WIDTH / 2) * step;
    const p = fromWorld([nose[0] + u[0] * a + right[0] * c, nose[1] + u[1] * a + right[1] * c]);
    return [p.lng, p.lat];
  };
  const fade = properties.stale ? (c) => mixColor(c, STALE_GREY, 0.55) : (c) => c;
  const block = (r0, r1, c0, c1, color, base, top) => ({
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [[at(r0, c0), at(r0, c1), at(r1, c1), at(r1, c0), at(r0, c0)]] },
    properties: { trainID: properties.trainID, color: fade(color), base: base * metersPerArtPx, height: top * metersPerArtPx },
  });
  const out = (blocks[image] ?? []).map((b) => block(b.r0, b.r1, b.c0, b.c1, b.color, b.base, b.top));
  if (number) {
    // Seen from the left side the nose is on your left, so the text runs nose to rear there and
    // rear to nose on the right.
    const { row, top, px } = LOCO_NUMBER;
    const { pixels, width } = digitPixels(number);
    const first = row - (width * px) / 2;
    const last = row + (width * px) / 2;
    for (const { x, y } of pixels) {
      const [base, height] = [top - (y + 1) * px, top - y * px];
      const r = first + x * px;
      out.push(block(r, r + px, -NUMBER_DEPTH, 0, AMTRAK_RED, base, height));
      const r2 = last - (x + 1) * px;
      out.push(block(r2, r2 + px, NARROW_WIDTH, NARROW_WIDTH + NUMBER_DEPTH, AMTRAK_RED, base, height));
    }
  }
  return out;
}

// Trains are laid out in flat map pixels at the current zoom (Web Mercator, 512 px tiles):
// screen pixels on an untilted, unrotated map, but unaffected by tilt and turn, so lanes and
// cars keep their spacing on the ground however the map is viewed.
function toWorld([lon, lat]) {
  const m = maplibregl.MercatorCoordinate.fromLngLat({ lng: lon, lat });
  const size = 512 * 2 ** map.getZoom();
  return [m.x * size, m.y * size];
}

function fromWorld([x, y]) {
  const size = 512 * 2 ** map.getZoom();
  return new maplibregl.MercatorCoordinate(x / size, y / size).toLngLat();
}

// Where a stopped train's middle is drawn, in meters ahead of its position along its track: on
// the station it's standing at, so every train at a platform lines up across it, or else on its
// own position. GPS fixes at a station scatter along the platforms and beyond.
const PARK_SNAP_M = 800;

function parkedCentre(t, plan, now) {
  const { at } = stopContext(t, false);
  const st = at && state.stations[at.code];
  const d = st && Number.isFinite(st.lat) ? metersAheadTo(plan, now, st) : null;
  return d !== null && Math.abs(d) <= PARK_SNAP_M ? d : 0;
}

const RAIL_STEP_ROWS = 3; // art px of track between samples of a lane rail

// The line a train's vehicles are laid along, in map pixels (see toWorld): its track behind the nose,
// shifted sideways by its lane (positive lanes to the right of travel; the lane can vary along
// the train mid-crossover). Where the track bends tighter than the shift, the inside of the
// shifted line would loop back on itself, so the loop is cut off where the line crosses itself,
// leaving the sharp corner a parallel track would have. The rail is sampled lazily as far back
// as the vehicles need. Positions on it are { i, point }: a point on segment i. The rail starts
// `lead` art px ahead of the train's position, where the nose is drawn.
function laneRail(plan, now, metersPerArtPx, lanePx, laneOf, trainRows, lead = 0) {
  const pts = [];
  let rows = 0; // behind the nose
  const sample = () => {
    const p = positionAt(plan, now, (rows - lead) * metersPerArtPx);
    const [x, y] = toWorld([p.lon, p.lat]);
    const a = (p.bearing * Math.PI) / 180; // right of travel in map pixels is (cos a, sin a)
    const off = laneOf(rows) * lanePx;
    const q = [x + Math.cos(a) * off, y + Math.sin(a) * off];
    rows += RAIL_STEP_ROWS;
    const last = pts.at(-1);
    if (last && off) {
      for (let k = pts.length - 3; k >= 0; k--) {
        const x = segmentCrossing(pts[k], pts[k + 1], last, q);
        if (x) {
          pts.length = k + 1;
          pts.push(x);
          break;
        }
      }
    }
    pts.push(q);
  };
  // Sample past the train's length up front, with room for what a loop on the inside of a bend
  // cuts off, so later samples don't cut back into a stretch a vehicle already sits on.
  const shiftRows = (Math.max(Math.abs(laneOf(0)), Math.abs(laneOf(trainRows))) * LANE_ICON_PX) / 1.5;
  const reach = trainRows * 1.25 + 4 * shiftRows;
  while (rows <= reach + RAIL_STEP_ROWS) sample();
  const ensure = (i) => {
    while (pts.length < i + 2 && rows < reach * 4) sample();
    return i + 1 < pts.length;
  };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return {
    start: { i: 0, point: pts[0] },
    // The first position further back whose straight-line distance from `from` is `length`.
    chord(from, length) {
      for (let i = from.i; ensure(i); i++) {
        const [a, b] = [pts[i], pts[i + 1]];
        if (dist(from.point, b) < length) continue;
        // Solve |a + u(b - a) - from| = length for the far root on this segment.
        const d = [b[0] - a[0], b[1] - a[1]];
        const f = [a[0] - from.point[0], a[1] - from.point[1]];
        const A = d[0] ** 2 + d[1] ** 2;
        const B = 2 * (f[0] * d[0] + f[1] * d[1]);
        const C = f[0] ** 2 + f[1] ** 2 - length ** 2;
        const u = A ? Math.min(1, Math.max(0, (-B + Math.sqrt(Math.max(0, B * B - 4 * A * C))) / (2 * A))) : 1;
        return { i, point: [a[0] + u * d[0], a[1] + u * d[1]] };
      }
      return { i: pts.length - 2, point: pts.at(-1) };
    },
    // The position `length` further back along the rail.
    along(from, length) {
      let left = length;
      let p = from.point;
      for (let i = from.i; ensure(i); i++) {
        const step = dist(p, pts[i + 1]);
        if (step >= left) {
          const u = step ? left / step : 0;
          return { i, point: [p[0] + u * (pts[i + 1][0] - p[0]), p[1] + u * (pts[i + 1][1] - p[1])] };
        }
        left -= step;
        p = pts[i + 1];
      }
      return { i: pts.length - 2, point: pts.at(-1) };
    },
  };
}

// Where segments ab and cd cross, or null if they don't.
function segmentCrossing(a, b, c, d) {
  const r = [b[0] - a[0], b[1] - a[1]];
  const s = [d[0] - c[0], d[1] - c[1]];
  const denom = r[0] * s[1] - r[1] * s[0];
  if (!denom) return null;
  const u = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / denom;
  const v = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / denom;
  return u > 0 && u < 1 && v > 0 && v < 1 ? [a[0] + u * r[0], a[1] + u * r[1]] : null;
}

// Lane changes play out like a real crossover. The switch sits where the nose was when the
// change began, and the train runs through it: the lane is a smooth S-curve along the train
// (lane(rows) for a point `rows` art px behind the nose), so the engine swings over first and
// every car follows it through the same spot; vehicleFeatures lays the cars along that curve. The switch point moves back along the train only as far
// as the train actually travels (in art px at the current zoom, so zooming doesn't jump it); a
// train held at a stop finishes at SWITCH_STALL_ROWS_PER_S. Only a moving train that was already
// on screen starts one (i.e. one that ran into another train); on first load, when a train comes
// into view, or for a stopped train, the lane just snaps.
//
// Returns laneOf(rows) -> the lane `rows` art px behind the nose, and whether the crossover is
// still in progress.
function laneTransition(id, lane, now, plan, metersPerArtPx, animate) {
  let anim = state.laneAnims.get(id);
  const travel = travelledAt(plan, now);
  if (anim && !anim.done) {
    // Advance the switch point by how far the train moved since last frame. A refresh rebuilds
    // the plan (and restarts its travel), so that frame counts as no movement.
    const moved = anim.plan === plan ? Math.max(0, travel - anim.travel) / metersPerArtPx : 0;
    anim.switchAt += moved > 0 || anim.plan !== plan ? moved : ((now - anim.now) / 1000) * SWITCH_STALL_ROWS_PER_S;
    Object.assign(anim, { plan, travel, now });
    if (anim.switchAt > TRAIN_ROWS + anim.length) Object.assign(anim, { done: true, prev: null });
  }
  if (!anim || (anim.done && anim.to !== lane && !animate)) {
    anim = { to: lane, done: true };
  } else if (anim.to !== lane) {
    // A new target mid-crossover starts from the curve the train is on now, so nothing jumps.
    const length = SWITCH_ROWS_PER_LANE * Math.abs(lane - anim.to);
    anim = { prev: anim.done ? null : anim, from: anim.to, to: lane, length, switchAt: 0, plan, travel, now, done: false };
  }
  state.laneAnims.set(id, anim);
  return { laneOf: (rows) => laneAlong(anim, rows), active: !anim.done };
}

// Lane at a point `rows` behind the nose. Positive lanes are to the right of travel.
function laneAlong(anim, rows) {
  if (anim.done) return anim.to;
  const base = anim.prev ? laneAlong(anim.prev, rows) : anim.from;
  const u = Math.min(1, Math.max(0, (anim.switchAt - rows) / anim.length));
  return base + (anim.to - base) * u * u * (3 - 2 * u); // smoothstep
}

// Give overlapping trains different lanes. Works in map pixels on each train's drawn path
// (a polyline through its cars, head first), so curved trains whose tails swing across a
// neighbour are caught, and it adapts to zoom.
//
// Stopped trains are placed first and keep whatever lane they already have, so moving trains
// pass around them. After that lanes are sticky: trains already holding a lane are placed
// before newcomers, so an arriving train goes around a waiting one instead of shoving it aside.
// Moving incumbents try their home track again (to drift back once it clears), then their old lane.
// Within each group moving trains go first, then the selected train, then by ID.
function assignLanes(entries, zoom) {
  const sprite = zoom >= SPRITE_ZOOM;
  const scale = sprite ? iconSizeAt(zoom) : 1;
  const width = sprite ? CAR_PX * scale : TRAIL_PX_WIDTH; // drawn train width in px
  const spacing = sprite ? LANE_ICON_PX * scale : LANE_TRAIL_PX;
  const previous = state.lanes;
  const group = (e) => (!previous.has(e.t.trainID) ? 2 : previous.get(e.t.trainID) === HOME_LANE ? 0 : 1);
  const parked = (e) => !e.properties.moving;
  entries.sort(
    (a, b) =>
      parked(b) - parked(a) ||
      group(a) - group(b) ||
      b.properties.moving - a.properties.moving ||
      b.properties.selected - a.properties.selected ||
      a.t.trainID.localeCompare(b.t.trainID),
  );
  const placed = [];
  state.lanes = new Map();
  for (const e of entries) {
    const normals = rightNormals(e.path);
    const prior = previous.get(e.t.trainID);
    // A stopped train stays put in the lane it already has; a moving one drifts back toward
    // its home track when it's free.
    const order = parked(e)
      ? [...(prior === undefined ? [] : [prior]), ...PARKED_LANES.filter((l) => l !== prior)]
      : prior === undefined
        ? LANES
        : [HOME_LANE, prior, ...LANES.filter((l) => l !== HOME_LANE && l !== prior)];
    const shiftedFor = (lane) => e.path.map(([x, y], i) => [x + normals[i][0] * lane * spacing, y + normals[i][1] * lane * spacing]);
    const clearanceCache = new Map();
    const clearanceOf = (lane) => {
      if (!clearanceCache.has(lane)) clearanceCache.set(lane, Math.min(Infinity, ...placed.map((other) => polylineDistance(shiftedFor(lane), other))));
      return clearanceCache.get(lane);
    };
    // A moving train can't cross over another train's track: a lane only counts if every lane
    // between where it is now and it is clear too. Stopped trains and newcomers just snap into
    // place, so any free lane will do.
    const base = prior ?? HOME_LANE;
    const reachable = (lane) => {
      if (prior === undefined || parked(e)) return true;
      const [lo, hi] = lane > base ? [base + 1, lane - 1] : [lane + 1, base - 1];
      for (let l = lo; l <= hi; l++) if (clearanceOf(l) < width) return false;
      return true;
    };
    // Take the first reachable lane that's fully clear; if none is (a crowded terminal), take
    // the reachable one with the most room rather than overlapping blindly.
    let best = { clearance: -Infinity, lane: base };
    for (const lane of order) {
      if (!reachable(lane)) continue;
      const clearance = clearanceOf(lane);
      if (clearance > best.clearance) best = { clearance, lane };
      if (clearance >= width) break;
    }
    e.lane = best.lane;
    placed.push(shiftedFor(best.lane).slice(e.ahead)); // others avoid its body, not its look-ahead
    state.lanes.set(e.t.trainID, e.lane);
  }
}

// Unit normal pointing to the right of travel at each point of a head-first screen polyline
// (screen y points down, so "right" of a direction (dx, dy) is (-dy, dx)). Neighbours are
// searched outward past coincident points so a bunched tail still gets a direction.
function rightNormals(path) {
  let last = [0, 0];
  return path.map((p, i) => {
    let lo = i;
    let hi = i;
    while (lo > 0 && Math.hypot(path[lo][0] - p[0], path[lo][1] - p[1]) < 0.5) lo--;
    while (hi < path.length - 1 && Math.hypot(path[hi][0] - p[0], path[hi][1] - p[1]) < 0.5) hi++;
    const [hx, hy] = path[lo]; // toward the head
    const [tx, ty] = path[hi];
    const len = Math.hypot(hx - tx, hy - ty);
    if (len < 0.5) return last;
    last = [-(hy - ty) / len, (hx - tx) / len];
    return last;
  });
}

function polylineDistance(a, b) {
  let best = Infinity;
  for (let i = 0; i < a.length - 1; i++) for (let j = 0; j < b.length - 1; j++) best = Math.min(best, segmentDistance(a[i], a[i + 1], b[j], b[j + 1]));
  return best;
}

function segmentDistance(a, b, c, d) {
  const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return 0; // they cross
  const pointSeg = ([px, py], [ax, ay], [bx, by]) => {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const u = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    return Math.hypot(px - ax - u * dx, py - ay - u * dy);
  };
  return Math.min(pointSeg(a, c, d), pointSeg(b, c, d), pointSeg(c, a, b), pointSeg(d, a, b));
}

function trainFeatures() {
  const now = Date.now();
  const zoom = map.getZoom();
  const points = [];
  const trails = [];
  const vehicles = [];
  const solids = [];
  const solid = solidView();
  const beams = state.theme === "dark" ? [] : null; // headlights only shine in dark mode
  // Low-zoom trails keep the old fixed reference (see LANE_REF_ZOOM).
  const laneZoom = zoom >= SPRITE_ZOOM ? Math.min(zoom, LANE_REF_ZOOM) : LANE_REF_ZOOM;
  // Vehicles and trails are rebuilt every frame while zooming, so only bother with what's near the view.
  const b = map.getBounds();
  const padX = (b.getEast() - b.getWest()) * 0.25;
  const padY = (b.getNorth() - b.getSouth()) * 0.25;
  const nearView = (p) => p.lon > b.getWest() - padX && p.lon < b.getEast() + padX && p.lat > b.getSouth() - padY && p.lat < b.getNorth() + padY;

  const entries = [];
  for (const t of state.trains) {
    const pos = trainPosition(t, now);
    const properties = {
      trainID: t.trainID,
      trainNum: t.trainNum,
      iconColor: t.iconColor || "#888",
      textColor: t.textColor || "#000",
      bearing: pos.bearing,
      moving: isMoving(t, now),
      selected: t.trainID === state.selectedId,
      arrow: arrowImage(t),
      stale: (now - Date.parse(t.lastValTS)) / 60_000 >= STALE_MIN,
    };
    const point = { type: "Feature", geometry: { type: "Point", coordinates: [pos.lon, pos.lat] }, properties };
    points.push(point);
    if (!nearView(pos)) continue;
    const plan = state.plans.get(t.trainID);
    const metersPerPx = (78271.517 * Math.cos((pos.lat * Math.PI) / 180)) / 2 ** zoom;
    // Sample the train head to tail (about one point per car) as it would be drawn at the lane
    // zoom, in that zoom's pixels, so the lane check sees curves.
    const ref = laneZoom;
    const refScale = 2 ** (ref - zoom);
    const lengthM = (VEHICLE.locoLength + carsAt(ref) * (VEHICLE.carLength + VEHICLE.gap)) * 1.5 * iconSizeAt(ref) * (metersPerPx / refScale);
    // A moving train also looks one train length ahead of its nose, so it starts switching
    // lanes before it reaches a train in its way rather than once they've collided.
    // A stopped train is drawn centred on its station (see vehicleFeatures), so its samples are too.
    const samples = carsAt(ref) + 2;
    const ahead = properties.moving && plan ? samples - 1 : 0;
    const centreM = properties.moving ? null : parkedCentre(t, plan, now);
    const leadM = centreM === null ? 0 : lengthM / 2 + centreM;
    const path = Array.from({ length: ahead + samples }, (_, i) => {
      const p = plan ? positionAt(plan, now, (lengthM * (i - ahead)) / (samples - 1) - leadM) : pos;
      const [x, y] = toWorld([p.lon, p.lat]);
      return [x * refScale, y * refScale];
    });
    entries.push({ t, pos, plan, metersPerPx, properties, point, path, ahead, centreM });
  }
  const onScreen = new Set(state.lanes.keys()); // trains drawn last frame
  assignLanes(entries, laneZoom);
  if (!state.settleUntil && entries.length) state.settleUntil = now + SETTLE_MS;

  let crossing = false;
  for (const e of entries) {
    const { t, plan, metersPerPx, point, lane } = e;
    const animate = e.properties.moving && onScreen.has(t.trainID) && now >= state.settleUntil;
    const metersPerArtPx = 1.5 * iconSizeAt(zoom) * metersPerPx;
    const { laneOf, active } = laneTransition(t.trainID, lane, now, plan, metersPerArtPx, animate);
    crossing ||= active;
    const head = laneOf(VEHICLE.locoLength / 2);
    const properties = e.properties;
    const arrow = properties.arrow && `${properties.arrow}-narrow`;
    point.properties = { ...properties, arrow, headOffset: [(head * LANE_TRAIL_PX) / HEAD_ICON_SIZE, 0] };
    if (zoom >= SPRITE_ZOOM) (solid ? solids : vehicles).push(...vehicleFeatures(t, plan, now, zoom, metersPerPx, properties, laneOf, e.centreM, solid, beams));
    else if (plan) {
      const coords = trailAt(plan, now, TRAIL_PX * metersPerPx);
      trails.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: coords },
        properties: { ...properties, lineOffset: head * LANE_TRAIL_PX, trailWidth: TRAIL_PX_WIDTH },
      });
    }
  }
  const fc = (features) => ({ type: "FeatureCollection", features });
  return { points: fc(points), trails: fc(trails), vehicles: fc(vehicles), solids: fc(solids), beams: fc(beams ?? []), crossing };
}

// Trains are drawn as 3D blocks once the map is tilted and zoomed in far enough.
function solidView() {
  return map.getZoom() >= BLOCK_ZOOM && map.getPitch() >= BLOCK_PITCH;
}

function updateTrains() {
  const { points, trails, vehicles, solids, beams, crossing } = trainFeatures();
  state.crossing = crossing; // keep redrawing every frame until crossovers finish
  state.solid = solidView();
  map.getSource("trains")?.setData(points);
  map.getSource("train-trails")?.setData(trails);
  map.getSource("train-vehicles")?.setData(vehicles);
  map.getSource("train-blocks")?.setData(solids);
  map.getSource("train-beams")?.setData(beams);
}

function stationsGeoJSON() {
  const train = selectedTrain();
  const onRoute = new Map((train?.stations ?? []).map((s) => [s.code, s]));
  return {
    type: "FeatureCollection",
    features: Object.values(state.stations)
      .filter((s) => Number.isFinite(s.lat))
      .map((s) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
        properties: {
          code: s.code,
          name: s.name,
          onRoute: onRoute.has(s.code),
          tripEnd: !!state.trip && (s.code === state.trip.from || s.code === state.trip.to),
          stopColor: onRoute.get(s.code)?.stopIconColor || "#2f5bc4",
        },
      })),
  };
}

// Highlight the selected train's GTFS track shape. Trains without one (VIA, Brightline, …)
// fall back to a dashed line connecting their stops in order.
export function routeGeoJSON() {
  const train = selectedTrain();
  const shape = train && shapeFor(train);
  if (shape) {
    return { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "LineString", coordinates: shape }, properties: { approx: false } }] };
  }
  const coords = (train?.stations ?? [])
    .map((s) => state.stations[s.code])
    .filter((s) => s && Number.isFinite(s.lat))
    .map((s) => [s.lon, s.lat]);
  return {
    type: "FeatureCollection",
    features: coords.length > 1 ? [{ type: "Feature", geometry: { type: "LineString", coordinates: coords }, properties: { approx: true } }] : [],
  };
}

export function selectedTrain() {
  return state.trains.find((t) => t.trainID === state.selectedId);
}

// A train from a link: a full train ID ("66-29") or just a number ("66"), as IDs roll over daily.
export function findTrain(wanted) {
  return state.trains.find((t) => t.trainID === wanted) ?? state.trains.find((t) => t.trainNum === wanted.split("-")[0]);
}

// Redraw the map's overlays, then the page's panel.
export function render() {
  updateTrains();
  map.getSource("stations")?.setData(stationsGeoJSON());
  map.getSource("route")?.setData(routeGeoJSON());
  map.getSource("trip-leg")?.setData(tripLegGeoJSON());
  page.render();
}

// Slide trains along between refreshes. Reduced-motion users get a slow step instead.
let lastMotion = 0;
let zooming = false;
function animate(ts) {
  // Car spacing and trail length depend on zoom, so redraw every frame while zooming (otherwise
  // they lag behind icon-size and the cars bounce), and while any train is crossing lanes.
  if (zooming || state.crossing || ts - lastMotion >= (reduceMotion ? 10_000 : MOTION_MS)) {
    lastMotion = ts;
    zooming = false;
    updateTrains();
    page.frame();
  }
  requestAnimationFrame(animate);
}

function preferredTheme() {
  return readPref("theme") ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  // diff: false forces a full reload so "style.load" fires and addOverlays re-adds the
  // sprites, sources and layers that aren't part of the basemap style.
  map.setStyle(buildStyle(state.theme), { diff: false });
  page.themeChanged();
}

// Shareable state lives in the query string (?train=…, ?station=…); MapLibre owns the #hash view.
export function setUrlParam(key, value) {
  const url = new URL(location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  history.replaceState(null, "", url);
}

export async function copyLink(button) {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(location.href);
    button.textContent = "Link copied";
  } catch {
    button.textContent = "Copy the address bar";
  }
  setTimeout(() => (button.textContent = label), 2000);
}

// ---------------------------------------------------------------------------
// Trips (the trip page's, but the map draws them and the full map offers to resume one)

// The trip remembered on this device: { trainID, from, to }.
export function savedTrip() {
  try {
    return JSON.parse(readPref("trip") ?? "null");
  } catch {
    return null;
  }
}

export function readPref(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

export function tripTrain() {
  return state.trip ? state.trains.find((t) => t.trainID === state.trip.trainID) : undefined;
}

// Where the trip stands: waiting for the train at your stop, boarding, riding, or arrived.
export function tripStatus(t, trip, now = Date.now()) {
  const stops = t.stations;
  const iFrom = stops.findIndex((s) => s.code === trip.from);
  const iTo = stops.findIndex((s) => s.code === trip.to);
  const nextIdx = stops.findIndex((s) => s.status !== "Departed");
  const { at } = stopContext(t, isMoving(t, now));
  const atIdx = at ? stops.indexOf(at) : -1;
  let phase;
  if (nextIdx < 0 || nextIdx > iTo || atIdx === iTo) phase = "arrived";
  else if (nextIdx > iFrom) phase = "riding";
  else if (atIdx === iFrom) phase = "boarding";
  else phase = "waiting";
  return { phase, iFrom, iTo, nextIdx, from: stops[iFrom], to: stops[iTo], next: stops[nextIdx] ?? null };
}

// A stop's estimated arrival or departure (falling back to the timetable) and how late that is.
export function stopTime(s, kind) {
  return Date.parse(kind === "arr" ? s.arr || s.schArr || s.dep || s.schDep : s.dep || s.schDep || s.arr || s.schArr);
}

export function stopLateness(s, kind) {
  const sch = Date.parse(kind === "arr" ? s.schArr || s.schDep : s.schDep || s.schArr);
  const mins = Math.round((stopTime(s, kind) - sch) / 60_000);
  if (!Number.isFinite(mins)) return "";
  if (Math.abs(mins) < 2) return "on time";
  return mins > 0 ? `${fmtAge(mins)} late` : `${fmtAge(-mins)} early`;
}

export function fmtDistance(m) {
  const mi = m / 1609.34;
  return m < 300 ? `${Math.round((m * 3.281) / 50) * 50 || 50} ft` : `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
}

export function meGeoJSON() {
  return {
    type: "FeatureCollection",
    features: state.me ? [{ type: "Feature", geometry: { type: "Point", coordinates: [state.me.lon, state.me.lat] }, properties: {} }] : [],
  };
}

// Your leg of the route, from the stop you get on at to the one you get off at.
function tripLegGeoJSON() {
  const t = tripTrain();
  const empty = { type: "FeatureCollection", features: [] };
  if (!t) return empty;
  const { iFrom, iTo } = tripStatus(t, state.trip);
  const ends = [state.stations[state.trip.from], state.stations[state.trip.to]];
  if (ends.some((s) => !s || !Number.isFinite(s.lat))) return empty;
  const leg =
    sliceTrack(shapeFor(t), ...ends) ??
    t.stations
      .slice(iFrom, iTo + 1)
      .map((s) => state.stations[s.code])
      .filter((s) => s && Number.isFinite(s.lat))
      .map((s) => [s.lon, s.lat]);
  return leg.length > 1 ? { type: "FeatureCollection", features: [{ type: "Feature", geometry: { type: "LineString", coordinates: leg }, properties: {} }] } : empty;
}

// On a trip the rest of the train's route fades back so your leg stands out.
export function applyTripStyle() {
  for (const id of ["route-casing", "route-line", "route-line-approx"]) {
    if (map.getLayer(id)) map.setPaintProperty(id, "line-opacity", state.trip ? 0.35 : 1);
  }
  map.getSource("trip-leg")?.setData(tripLegGeoJSON());
}

// ---------------------------------------------------------------------------
// Helpers

export function nextStop(t) {
  return t.stations.find((s) => s.status !== "Departed") ?? null;
}

// The stop a train is standing at (if any), the one it last left and the one it's heading for.
// "At" means the API says it's in the station, or it's stopped within 800 m of its next stop.
// "Arriving" means it's still moving but in the station already or within ARRIVING_M of it.
// A train counts as moving if it reported speed and dead reckoning hasn't yet carried it up to
// its next stop; once it gets there it's treated as stopped (arrived) until a fresh fix.
export function isMoving(t, now = Date.now()) {
  return (t.velocity ?? 0) > 1 && !arrivedByReckoning(t, now);
}

export function arrivedByReckoning(t, now = Date.now()) {
  return hasArrived(state.plans.get(t.trainID), now);
}

export function stopContext(t, moving) {
  const stops = t.stations;
  const nextIdx = stops.findIndex((s) => s.status !== "Departed");
  const stationIdx = stops.findIndex((s) => s.status === "Station");
  const toNext = nextIdx >= 0 ? distanceToStop(t, stops[nextIdx]) : Infinity;
  if (moving) {
    const arrivingIdx = stationIdx >= 0 ? stationIdx : toNext < ARRIVING_M ? nextIdx : -1;
    if (arrivingIdx >= 0) return { at: null, arriving: stops[arrivingIdx], last: stops[arrivingIdx - 1] ?? null, upcoming: stops[arrivingIdx + 1] ?? null };
  } else {
    const atIdx = stationIdx >= 0 ? stationIdx : toNext < 800 ? nextIdx : -1;
    if (atIdx >= 0) return { at: stops[atIdx], arriving: null, last: stops[atIdx - 1] ?? null, upcoming: stops[atIdx + 1] ?? null };
  }
  const lastIdx = nextIdx < 0 ? stops.length - 1 : nextIdx - 1;
  return { at: null, arriving: null, last: stops[lastIdx] ?? null, upcoming: nextIdx >= 0 ? stops[nextIdx] : null };
}

function distanceToStop(t, stop) {
  const st = state.stations[stop.code];
  if (!st || !Number.isFinite(st.lat)) return Infinity;
  return metersBetween(trainPosition(t), st);
}

export function timeliness(t) {
  if (t.trainState === "Predeparture") return { label: "Not departed" };
  const s = nextStop(t) ?? t.stations.at(-1);
  if (!s) return { label: "—" };
  const sch = Date.parse(s.schArr || s.schDep);
  const act = Date.parse(s.arr || s.dep);
  if (!Number.isFinite(sch) || !Number.isFinite(act)) return { label: "—" };
  const mins = Math.round((act - sch) / 60000);
  if (Math.abs(mins) < 2) return { label: "On time" };
  const h = Math.floor(Math.abs(mins) / 60);
  const m = Math.abs(mins) % 60;
  const span = h ? `${h}h ${m}m` : `${m}m`;
  return { label: mins > 0 ? `${span} late` : `${span} early` };
}

export function fmtTime(iso, tz) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  try {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", timeZone: tz, timeZoneName: "short" });
  } catch {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
}

// "<1 min", "4 min", "1h 12m" for an age in minutes.
export function fmtAge(minutes) {
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${Math.round(minutes)} min`;
  return `${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m`;
}

export function fmtClock(ms, tz) {
  if (!Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", timeZone: tz });
  } catch {
    return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
}

// The heatmap's speed for the chosen time of day: "mph", or "mph0".."mph5" (see app.js).
export const speedProp = () => (state.speedPeriod === "" ? "mph" : `mph${state.speedPeriod}`);
export const speedColorExpr = () => ["interpolate", ["linear"], ["get", speedProp()], ...SPEED_RAMP.flat()];

function setStatus(text) {
  const el = document.querySelector("#status");
  if (el) el.textContent = text;
}

export function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
