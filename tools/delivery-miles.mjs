/*
  THE DELIVERY MILES TABLE: fetch the roads, build the table, check it.

  The site prices a delivery by the mile without asking any map company for
  a route. It can, because the answer to "how many miles is it to drive from
  the shop to this spot" is worked out here, ahead of time, for every
  stretch of road in the delivery area, and shipped inside the site as one
  table (src/lib/delivery-miles-data.ts, read by src/lib/delivery-table.ts).

    node tools/delivery-miles.mjs fetch <folder>   road data into a scratch folder
    node tools/delivery-miles.mjs build <folder>   rewrite src/lib/delivery-miles-data.ts
    node tools/delivery-miles.mjs check [count]    compare the shipped table with an
                                                   independent route planner

  FETCH asks OpenStreetMap's public Overpass service for every road a car
  can use in the box below, in 16 pieces. The service is shared and often
  busy, so a run can stop part way; run it again and it carries on from the
  pieces already in the folder. The folder is scratch: never commit it.

  BUILD joins the pieces into one road network, finds the route a driver
  would take from the shop door to every junction (the fastest one, with a
  small pull toward the shorter road when two are close), and lays a point
  about every 90 metres along every road an address can sit on, each
  carrying the miles of that route. Points more than KEEP_MILES out are
  dropped: nothing we deliver to is that far.

  CHECK reads the table the site actually ships, picks a spread of its
  points, asks the OSRM project's public demo router for the same drives
  (a few dozen requests, one a second: it is a courtesy service, do not
  hammer it) and prints the differences. Two route planners rarely agree
  to the tenth of a mile on a long drive, so read it for the pattern: the
  middle gap should be a few hundredths of a mile, and a large gap on many
  points means the build went wrong.

  Road data (c) OpenStreetMap contributors, Open Database License. The
  delivery page prints that credit whenever by-the-mile pricing is on.
*/
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- settings

/** The shop door: 800 Industrial Rd, Marshall, as the US Census address
    finder places it (the same finder the site asks about customers). */
const SHOP = { lat: 42.26663675, lon: -84.9710069 };

/** The box the roads are fetched for: every zip on the delivery sheet, with
    room around it so a route can leave the area and come back. */
const AREA = { south: 41.75, north: 42.78, west: -85.5, east: -84.15 };
const PIECES_EACH_WAY = 4;

/** Table points farther than this by road are left out. Jackson, the
    farthest town on the sheet, is about 33 miles. */
const KEEP_MILES = 50;

/** A point about this often along every road. */
const STEP_M = 90;

/**
 * HOW FAST A CAR GOES, by kind of road, in miles an hour, where the map
 * gives no posted limit. These are travel speeds, stops and turns
 * included, not limits, and they are what decides which of two routes
 * counts as "the way a driver would go". They were set 2026-12-09 by
 * comparing the table with two independent route planners (OSRM and
 * Valhalla) on 60 spots across the area: 54 came within 0.3 mile of one
 * of them, 57 within a mile, and none came out longer than both by more
 * than 0.3. The two planners disagreed with each other by more than a
 * mile on 10 of the 60.
 */
const MPH = {
  motorway: 70, motorway_link: 40, trunk: 55, trunk_link: 35, primary: 45, primary_link: 30,
  secondary: 38, secondary_link: 30, tertiary: 30, tertiary_link: 25, unclassified: 22,
  residential: 16, living_street: 10,
};
/** Where the map does give a posted limit, a car averages this share of it. */
const SHARE_OF_POSTED = 0.8;
/** Gravel and dirt, whatever the road is called. */
const UNPAVED_MPH = 28;
/** A driver takes the shorter road unless the longer one saves more than
    this many seconds for each extra mile. */
const SECONDS_A_MILE_IS_WORTH = 15;

/** Roads no address sits on: no table points, though routes use them. */
const NO_ADDRESSES = new Set(["motorway", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"]);

const OVERPASS = [
  "https://gall.openstreetmap.de/api/interpreter",
  "https://lambert.openstreetmap.de/api/interpreter",
  "https://overpass-api.de/api/interpreter",
];
const AGENT = "road-distance-table/1.0";

const M_PER_MILE = 1609.344;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(HERE, "..", "src", "lib", "delivery-miles-data.ts");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rad = Math.PI / 180;
function metres(aLat, aLon, bLat, bLon) {
  const dLat = (bLat - aLat) * rad, dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

// ------------------------------------------------------------------- fetch

function pieces() {
  const { south: S, north: N, west: W, east: E } = AREA, K = PIECES_EACH_WAY;
  const out = [];
  for (let r = 0; r < K; r++) for (let c = 0; c < K; c++)
    out.push([S + (N - S) * r / K, W + (E - W) * c / K, S + (N - S) * (r + 1) / K, W + (E - W) * (c + 1) / K]);
  return out;
}
const pieceFile = (folder, i) => path.join(folder, "tile-" + i + ".json");

async function fetchRoads(folder) {
  fs.mkdirSync(folder, { recursive: true });
  const all = pieces();
  const classes = Object.keys(MPH).join("|");
  let host = 0, missing = 0;
  for (let i = 0; i < all.length; i++) {
    const out = pieceFile(folder, i);
    if (fs.existsSync(out) && fs.statSync(out).size > 1000) { console.log("have piece " + i); continue; }
    const [s, w, n, e] = all[i].map((v) => v.toFixed(5));
    const q = "[out:json][timeout:300];way[highway~\"^(" + classes + ")$\"](" + s + "," + w + "," + n + "," + e + ");out geom;";
    let done = false;
    for (let attempt = 0; attempt < 12 && !done; attempt++) {
      const url = OVERPASS[(host + attempt) % OVERPASS.length];
      const t0 = Date.now();
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": AGENT },
          body: "data=" + encodeURIComponent(q),
          signal: AbortSignal.timeout(420000),
        });
        const txt = await r.text();
        // A busy server answers 200 with a "remark" and no roads; that is not a piece.
        const ok = r.status === 200 && txt[0] === "{" && txt.includes("\"elements\"") && !txt.includes("\"remark\"");
        console.log("piece " + i + " from " + new URL(url).host + ": " + (ok ? Math.round(txt.length / 1024) + " KB" : "status " + r.status + ", busy") + " in " + Math.round((Date.now() - t0) / 1000) + "s");
        if (ok) { fs.writeFileSync(out, txt); done = true; host = (host + attempt) % OVERPASS.length; }
      } catch (err) {
        console.log("piece " + i + " from " + new URL(url).host + " failed: " + String(err).slice(0, 90));
      }
      if (!done) await wait(Math.min(60000, 6000 * (attempt + 1)));
    }
    if (!done) missing++;
    await wait(2500);
  }
  console.log(missing ? missing + " piece(s) still missing. The service is busy; run fetch again later and it carries on." : "All " + all.length + " pieces are in " + folder + ". Next: build.");
  if (missing) process.exitCode = 1;
}

// ------------------------------------------------------------------- build

function speedOf(tags) {
  let mph = MPH[tags.highway];
  const posted = typeof tags.maxspeed === "string" ? /^(\d+(?:\.\d+)?)\s*(mph)?$/.exec(tags.maxspeed.trim()) : null;
  if (posted) {
    const limit = posted[2] ? Number(posted[1]) : Number(posted[1]) / 1.609344;
    if (limit >= 5 && limit <= 80) mph = Math.min(limit, 70) * SHARE_OF_POSTED;
  }
  if (tags.surface && /^(unpaved|gravel|dirt|ground|earth|sand|fine_gravel|compacted|grass|mud)$/.test(tags.surface)) mph = Math.min(mph, UNPAVED_MPH);
  return mph;
}
/** 1 the way the road is drawn, -1 against it, 0 both ways. */
function direction(tags) {
  const o = tags.oneway;
  if (o === "yes" || o === "true" || o === "1") return 1;
  if (o === "-1" || o === "reverse") return -1;
  if (o === "no" || o === "false" || o === "0") return 0;
  if (tags.junction === "roundabout" || tags.junction === "circular") return 1;
  if (tags.highway === "motorway" || tags.highway === "motorway_link") return 1;
  return 0;
}
/** Gated, private or not a road at all. */
const closed = (tags) =>
  (/^(no|private)$/.test(tags.access || "") && !/^(yes|permissive|destination)$/.test(tags.motor_vehicle || tags.vehicle || "")) ||
  /^(no|private)$/.test(tags.motor_vehicle || "") || /^(no|private)$/.test(tags.vehicle || "") || tags.area === "yes";

function buildTable(folder) {
  const want = pieces().length;
  const files = [];
  for (let i = 0; i < want; i++) if (fs.existsSync(pieceFile(folder, i))) files.push(pieceFile(folder, i));
  if (files.length !== want) throw new Error("only " + files.length + " of " + want + " pieces are in " + folder + ". Run fetch until all are there; a table built from part of the map sends routes the long way round.");

  // The roads, once each (a road that crosses a piece line comes in both).
  const ways = new Map();
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    for (const el of j.elements) if (el.type === "way" && el.nodes && el.geometry && !ways.has(el.id)) ways.set(el.id, el);
  }

  // Junctions and the stretches between them.
  const index = new Map();
  const nLat = [], nLon = [];
  const nodeOf = (id, lat, lon) => {
    let i = index.get(id);
    if (i === undefined) { i = nLat.length; index.set(id, i); nLat.push(lat); nLon.push(lon); }
    return i;
  };
  const sA = [], sB = [], sLen = [], sSec = [], sDir = [], sAddr = [];
  let gated = 0;
  for (const w of ways.values()) {
    const tags = w.tags || {};
    if (!MPH[tags.highway]) continue;
    if (closed(tags)) { gated++; continue; }
    const mph = speedOf(tags), dir = direction(tags), addr = NO_ADDRESSES.has(tags.highway) ? 0 : 1;
    for (let k = 0; k + 1 < w.nodes.length; k++) {
      const g0 = w.geometry[k], g1 = w.geometry[k + 1];
      if (!g0 || !g1) continue;
      const a = nodeOf(w.nodes[k], g0.lat, g0.lon), b = nodeOf(w.nodes[k + 1], g1.lat, g1.lon);
      if (a === b) continue;
      const len = metres(g0.lat, g0.lon, g1.lat, g1.lon);
      sA.push(a); sB.push(b); sLen.push(len); sSec.push(len / (mph * M_PER_MILE / 3600)); sDir.push(dir); sAddr.push(addr);
    }
  }
  const N = nLat.length, M = sA.length;
  console.log(ways.size + " roads, " + N + " map points, " + M + " stretches (" + gated + " gated or private roads left out)");

  // Which stretches leave each point, packed in rows.
  const row = new Int32Array(N + 1);
  for (let s = 0; s < M; s++) { if (sDir[s] >= 0) row[sA[s] + 1]++; if (sDir[s] <= 0) row[sB[s] + 1]++; }
  for (let i = 0; i < N; i++) row[i + 1] += row[i];
  const fill = row.slice(0, N);
  const eTo = new Int32Array(row[N]), eLen = new Float64Array(row[N]), eSec = new Float64Array(row[N]);
  for (let s = 0; s < M; s++) {
    if (sDir[s] >= 0) { const p = fill[sA[s]]++; eTo[p] = sB[s]; eLen[p] = sLen[s]; eSec[p] = sSec[s]; }
    if (sDir[s] <= 0) { const p = fill[sB[s]]++; eTo[p] = sA[s]; eLen[p] = sLen[s]; eSec[p] = sSec[s]; }
  }

  // The shop door: the nearest spot on a road an address can sit on.
  let door = { off: Infinity, s: -1, f: 0 };
  const kx = Math.cos(SHOP.lat * rad) * 111320, ky = 110540;
  for (let s = 0; s < M; s++) {
    if (!sAddr[s]) continue;
    const a = sA[s], b = sB[s];
    if (Math.abs(nLat[a] - SHOP.lat) > 0.01 || Math.abs(nLon[a] - SHOP.lon) > 0.015) continue;
    const ax = (nLon[a] - SHOP.lon) * kx, ay = (nLat[a] - SHOP.lat) * ky, bx = (nLon[b] - SHOP.lon) * kx, by = (nLat[b] - SHOP.lat) * ky;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    const f = L2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    const off = Math.hypot(ax + f * dx, ay + f * dy);
    if (off < door.off) door = { off, s, f };
  }
  if (door.s < 0 || door.off > 150) throw new Error("the shop is not on a road in these files (nearest is " + (door.s < 0 ? "none" : Math.round(door.off) + " m off") + "). Check SHOP at the top of this tool.");
  console.log("the shop door is " + Math.round(door.off) + " m from its road");

  // The route a driver would take from the door to every point: the least
  // of (seconds + a little for every mile), remembering the real metres.
  const cost = new Float64Array(N).fill(Infinity), dist = new Float64Array(N).fill(Infinity);
  const heapN = new Int32Array(M * 2 + 16), heapC = new Float64Array(M * 2 + 16);
  let size = 0;
  const push = (n, c) => {
    let i = size++;
    while (i > 0) { const p = (i - 1) >> 1; if (heapC[p] <= c) break; heapN[i] = heapN[p]; heapC[i] = heapC[p]; i = p; }
    heapN[i] = n; heapC[i] = c;
  };
  const pop = () => {
    const n = heapN[0], c = heapC[0];
    size--;
    if (size > 0) {
      const ln = heapN[size], lc = heapC[size];
      let i = 0;
      for (;;) {
        let k = 2 * i + 1;
        if (k >= size) break;
        if (k + 1 < size && heapC[k + 1] < heapC[k]) k++;
        if (heapC[k] >= lc) break;
        heapN[i] = heapN[k]; heapC[i] = heapC[k]; i = k;
      }
      heapN[i] = ln; heapC[i] = lc;
    }
    return [n, c];
  };
  const perMetre = SECONDS_A_MILE_IS_WORTH / M_PER_MILE;
  const price = (len, sec) => sec + len * perMetre;
  const start = (n, len, sec) => { const c = price(len, sec); if (c < cost[n]) { cost[n] = c; dist[n] = len; push(n, c); } };
  // Leave the door either way the street allows.
  if (sDir[door.s] >= 0) start(sB[door.s], (1 - door.f) * sLen[door.s], (1 - door.f) * sSec[door.s]);
  if (sDir[door.s] <= 0) start(sA[door.s], door.f * sLen[door.s], door.f * sSec[door.s]);
  while (size > 0) {
    const [n, c] = pop();
    if (c > cost[n]) continue;
    for (let p = row[n]; p < row[n + 1]; p++) {
      const to = eTo[p], nc = c + price(eLen[p], eSec[p]);
      if (nc < cost[to]) { cost[to] = nc; dist[to] = dist[n] + eLen[p]; push(to, nc); }
    }
  }
  let reached = 0;
  for (let i = 0; i < N; i++) if (cost[i] < Infinity) reached++;
  console.log("a route was found to " + reached + " of " + N + " map points");

  // A point about every 90 m on every road an address can sit on. Where
  // two land in the same small square, the one a driver reaches first stays.
  const squares = new Map();
  const SQ_LAT = 0.0008, SQ_LON = 0.0011;
  for (let s = 0; s < M; s++) {
    if (!sAddr[s]) continue;
    const a = sA[s], b = sB[s], len = sLen[s], c = price(len, sSec[s]);
    const viaA = sDir[s] >= 0 && cost[a] < Infinity, viaB = sDir[s] <= 0 && cost[b] < Infinity;
    if (!viaA && !viaB) continue;
    const steps = Math.max(1, Math.ceil(len / STEP_M));
    for (let k = 0; k <= steps; k++) {
      const f = k / steps;
      const cA = viaA ? cost[a] + f * c : Infinity, cB = viaB ? cost[b] + (1 - f) * c : Infinity;
      const miles = (cA <= cB ? dist[a] + f * len : dist[b] + (1 - f) * len) / M_PER_MILE;
      if (miles > KEEP_MILES) continue;
      const lat = nLat[a] + f * (nLat[b] - nLat[a]), lon = nLon[a] + f * (nLon[b] - nLon[a]);
      const key = Math.floor(lat / SQ_LAT) * 1000003 + Math.floor(lon / SQ_LON);
      const held = squares.get(key);
      const reach = Math.min(cA, cB);
      if (!held || reach < held[3]) squares.set(key, [lat, lon, miles, reach]);
    }
  }
  // Kept in the order the roads were walked: neighbours in the list are
  // neighbours on the road, which is what makes the table pack small.
  const pts = [...squares.values()];
  let farthest = 0;
  for (const p of pts) if (p[2] > farthest) farthest = p[2];

  const bytes = pack(pts);
  // The table must read back exactly as written before it is allowed to ship.
  const back = unpack(bytes);
  if (back.n !== pts.length) throw new Error("the packed table read back " + back.n + " points, not " + pts.length);
  for (let i = 0; i < pts.length; i += 997) {
    if (back.lat[i] !== Math.round(pts[i][0] * 1e5) || back.lon[i] !== Math.round(pts[i][1] * 1e5) || back.mi[i] !== Math.round(pts[i][2] * 100)) throw new Error("the packed table read back wrong at point " + i);
  }

  const today = new Date().toISOString().slice(0, 10);
  const head =
    "/*\n" +
    "  THE DELIVERY MILES TABLE. GENERATED by tools/delivery-miles.mjs build on " + today + ";\n" +
    "  do not edit by hand (README, \"Delivery by the mile\"). " + pts.length + " road points, the\n" +
    "  farthest " + farthest.toFixed(1) + " miles from the shop door by road. delivery-table.ts reads it.\n" +
    "  Road data (c) OpenStreetMap contributors, Open Database License.\n" +
    "*/\n";
  fs.writeFileSync(DATA_FILE, head + "export const MILES_TABLE = \"" + bytes.toString("base64") + "\";\n");
  console.log("wrote " + path.relative(process.cwd(), DATA_FILE) + ": " + pts.length + " points, farthest " + farthest.toFixed(1) + " miles, " + Math.round(bytes.length / 1024) + " KB packed");
  console.log("Next: check, then tsc and the tests, then commit the data file.");
}

// ---------------------------------------------- the bytes (delivery-table.ts reads the same layout)

/*
  "DVMI", version 2, the count, the unpacked length (four bytes each, low
  byte first), then one deflated run of numbers: for each point, how far
  its latitude, longitude (hundred-thousandths of a degree) and miles
  (hundredths) are from the point before it, each as a zigzag varint.
*/
function pack(pts) {
  const raw = Buffer.alloc(pts.length * 15 + 16);
  let o = 0, pLat = 0, pLon = 0, pMi = 0;
  const put = (v) => {
    let z = v >= 0 ? v * 2 : -v * 2 - 1;
    while (z >= 128) { raw[o++] = (z % 128) + 128; z = Math.floor(z / 128); }
    raw[o++] = z;
  };
  for (const p of pts) {
    const lat = Math.round(p[0] * 1e5), lon = Math.round(p[1] * 1e5), mi = Math.round(p[2] * 100);
    put(lat - pLat); put(lon - pLon); put(mi - pMi);
    pLat = lat; pLon = lon; pMi = mi;
  }
  const body = zlib.deflateRawSync(raw.subarray(0, o), { level: 9 });
  const headBytes = Buffer.alloc(16);
  headBytes.write("DVMI", 0, "ascii"); headBytes.writeUInt32LE(2, 4); headBytes.writeUInt32LE(pts.length, 8); headBytes.writeUInt32LE(o, 12);
  return Buffer.concat([headBytes, body]);
}
function unpack(buf) {
  if (buf.length < 16 || buf.toString("ascii", 0, 4) !== "DVMI" || buf.readUInt32LE(4) !== 2) throw new Error("not a miles table this tool knows");
  const n = buf.readUInt32LE(8), rawLen = buf.readUInt32LE(12);
  const raw = zlib.inflateRawSync(buf.subarray(16));
  if (raw.length !== rawLen) throw new Error("the miles table is cut short");
  const lat = new Int32Array(n), lon = new Int32Array(n), mi = new Int32Array(n);
  let o = 0;
  const take = () => {
    let z = 0, mul = 1, b;
    do { b = raw[o++]; z += (b & 127) * mul; mul *= 128; } while (b >= 128);
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  };
  let pLat = 0, pLon = 0, pMi = 0;
  for (let i = 0; i < n; i++) { pLat += take(); pLon += take(); pMi += take(); lat[i] = pLat; lon[i] = pLon; mi[i] = pMi; }
  return { n, lat, lon, mi };
}
function shipped() {
  const src = fs.readFileSync(DATA_FILE, "utf8");
  const m = /MILES_TABLE = "([^"]*)"/.exec(src);
  if (!m) throw new Error("no table in " + DATA_FILE);
  return unpack(Buffer.from(m[1], "base64"));
}

// ------------------------------------------------------------------- check

async function check(count) {
  const t = shipped();
  if (t.n === 0) { console.log("The shipped table is empty. Run build first."); process.exitCode = 1; return; }
  console.log("the shipped table holds " + t.n + " points");
  // The same spots every run, so two checks can be compared.
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const gaps = [];
  let asked = 0;
  while (gaps.length < count && asked < count * 4) {
    asked++;
    const i = Math.floor(rnd() * t.n);
    const lat = t.lat[i] / 1e5, lon = t.lon[i] / 1e5, ours = t.mi[i] / 100;
    if (ours < 0.4) continue;
    try {
      const r = await fetch("https://router.project-osrm.org/route/v1/driving/" + SHOP.lon + "," + SHOP.lat + ";" + lon.toFixed(5) + "," + lat.toFixed(5) + "?overview=false", { headers: { "User-Agent": AGENT }, signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (j.code !== "Ok") { console.log("the planner said " + j.code); await wait(1500); continue; }
      const theirs = j.routes[0].distance / M_PER_MILE, gap = ours - theirs;
      gaps.push(gap);
      console.log(lat.toFixed(5) + "," + lon.toFixed(5) + "  table " + ours.toFixed(2) + "  planner " + theirs.toFixed(2) + "  " + (gap >= 0 ? "+" : "") + gap.toFixed(2));
    } catch (err) { console.log("no answer: " + String(err).slice(0, 80)); }
    await wait(1200);
  }
  if (!gaps.length) { console.log("The planner gave no answers; try again later."); process.exitCode = 1; return; }
  const size = gaps.map(Math.abs).sort((x, y) => x - y);
  console.log("\n" + gaps.length + " spots. Middle gap " + size[Math.floor(size.length / 2)].toFixed(2) + " mile, worst " + size[size.length - 1].toFixed(2) + ". Within 0.3 mile: " + size.filter((x) => x <= 0.3).length + ", within a mile: " + size.filter((x) => x <= 1).length + ". Table longer by over 0.3: " + gaps.filter((g) => g > 0.3).length + ", shorter by over 0.3: " + gaps.filter((g) => g < -0.3).length + ".");
}

// --------------------------------------------------------------------- run

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === "fetch" && arg) await fetchRoads(arg);
  else if (cmd === "build" && arg) buildTable(arg);
  else if (cmd === "check") await check(Math.max(1, Math.min(60, Number(arg) || 30)));
  else {
    console.log("node tools/delivery-miles.mjs fetch <folder>\nnode tools/delivery-miles.mjs build <folder>\nnode tools/delivery-miles.mjs check [count]");
    process.exitCode = 1;
  }
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
}
