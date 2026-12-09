import "server-only";
import { inflateRawSync } from "node:zlib";
import { MILES_TABLE } from "@/lib/delivery-miles-data";

/*
  THE MILES TABLE: a point about every 90 metres along every road in the
  delivery area, each carrying the driving miles from the shop door by the
  route a driver would take. Built once from OpenStreetMap road data by
  tools/delivery-miles.mjs (README, "Delivery by the mile"), and shipped
  inside the site, so pricing a delivery asks no outside map service for a
  route: no account, no key, no bill, and the same address always gets the
  same miles.

  Layout of the bytes (delivery-miles-data.ts holds them as base64, the
  way this repo ships its other binary pieces): "DVMI", version 2, the
  count, the unpacked length (four bytes each, low byte first), then one
  deflated run of numbers: for each point, how far its latitude, longitude
  (hundred-thousandths of a degree) and miles (hundredths) are from the
  point before it, each as a zigzag varint. The tool writes this layout
  and reads its own output back before it lets a table ship.
*/

type Table = { n: number; lat: Int32Array; lon: Int32Array; mi: Uint16Array; buckets: Map<number, number[]> };

/** A bucket is a hundredth of a degree each way: about 1.1 km by 0.8 km here. */
const BUCKET = 1000;
const bucketKey = (latE5: number, lonE5: number) => Math.floor(latE5 / BUCKET) * 100000 + Math.floor(lonE5 / BUCKET);

let cached: Table | null | undefined;

function load(): Table | null {
  if (cached !== undefined) return cached;
  try {
    const buf = Buffer.from(MILES_TABLE, "base64");
    if (buf.length < 16 || buf.toString("ascii", 0, 4) !== "DVMI" || buf.readUInt32LE(4) !== 2) throw new Error("not a miles table");
    const n = buf.readUInt32LE(8), rawLen = buf.readUInt32LE(12);
    if (n === 0) {
      cached = null;
      return cached;
    }
    const raw = inflateRawSync(buf.subarray(16));
    if (raw.length !== rawLen) throw new Error("miles table cut short");
    const lat = new Int32Array(n), lon = new Int32Array(n), mi = new Uint16Array(n);
    const buckets = new Map<number, number[]>();
    let o = 0;
    const take = (): number => {
      let z = 0, mul = 1, b: number;
      do {
        if (o >= raw.length) throw new Error("miles table cut short");
        b = raw[o++];
        z += (b & 127) * mul;
        mul *= 128;
      } while (b >= 128);
      return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
    };
    let pLat = 0, pLon = 0, pMi = 0;
    for (let i = 0; i < n; i++) {
      pLat += take();
      pLon += take();
      pMi += take();
      if (pMi < 0 || pMi > 65535) throw new Error("miles table holds a distance out of range");
      lat[i] = pLat;
      lon[i] = pLon;
      mi[i] = pMi;
      const k = bucketKey(pLat, pLon);
      const b = buckets.get(k);
      if (b) b.push(i);
      else buckets.set(k, [i]);
    }
    cached = { n, lat, lon, mi, buckets };
  } catch (err) {
    console.error("[devine] the delivery miles table did not load; deliveries are priced by the zip sheet:", err);
    cached = null;
  }
  return cached;
}

/** How many points the table holds (0 when it is missing): for the tests. */
export const milesTableSize = (): number => load()?.n ?? 0;

/**
 * The driving miles from the shop to the road point nearest this spot, or
 * null when no road in the table is within `withinMetres` of it (a spot
 * outside the area, a new street the map does not have yet). The caller
 * falls back to the zip sheet on null.
 */
export function milesNear(lat: number, lon: number, withinMetres = 300): { miles: number; offMetres: number } | null {
  const t = load();
  if (!t || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const latE5 = Math.round(lat * 1e5), lonE5 = Math.round(lon * 1e5);
  // Metres per hundred-thousandth of a degree, at this latitude.
  const my = 1.1132, mx = 1.1132 * Math.cos((lat * Math.PI) / 180);
  let best = -1, bestD2 = Infinity;
  const bLat = Math.floor(latE5 / BUCKET), bLon = Math.floor(lonE5 / BUCKET);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const b = t.buckets.get((bLat + dy) * 100000 + (bLon + dx));
      if (!b) continue;
      for (const i of b) {
        const ey = (t.lat[i] - latE5) * my, ex = (t.lon[i] - lonE5) * mx;
        const d2 = ex * ex + ey * ey;
        if (d2 < bestD2) { bestD2 = d2; best = i; }
      }
    }
  }
  if (best < 0) return null;
  const offMetres = Math.sqrt(bestD2);
  if (offMetres > withinMetres) return null;
  return { miles: t.mi[best] / 100, offMetres };
}
