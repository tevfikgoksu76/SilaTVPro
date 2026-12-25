import test from "node:test";
import assert from "node:assert/strict";
import { nextRecord, scanAll, buildCleanM3U, rescueUnprovenDead, urlKeyHex, HEALTH_CFG as C } from "./health-core.mjs";
import { publishMessage } from "./scan.mjs";

const M = (n) => "#EXTM3U\n" + Array.from({ length: n }, (_, i) => `#EXTINF:-1,K${i}\nhttp://h${i}.example/a.mp4\n`).join("");
const K = (i) => urlKeyHex(`http://h${i}.example/a.mp4`);
const off = async () => { throw Object.assign(new Error("x"), { name: "FetchError" }); };

test("yalniz 404/410 kanitli DEAD cikarilir; digerleri listede kalir; TEMP/UNKNOWN/HEALTHY degismez", async () => {
  const codes = [404, 410, 0, 500, 441, 206, 403, null];
  const prev = {}; codes.forEach((code, i) => { prev[K(i)] = { status: C.ST_DEAD, fails: 34, ts: 1, lastAttemptTs: 1, code }; });
  const same = { [K(8)]: { status: C.ST_TEMP, fails: 2, ts: 1, code: 404 }, [K(9)]: { status: C.ST_UNKNOWN, fails: 0, ts: 1, code: 403 }, [K(10)]: { status: C.ST_HEALTHY, fails: 0, ts: 1, code: 200 } };
  const before = JSON.stringify(prev);
  const r = await scanAll(M(11), { ...prev, ...same }, { now: () => 2, ttlMs: 1e9, fetchImpl: off });
  assert.equal(r.rescued, 6); assert.equal(r.checked, 0);
  for (const k in same) assert.deepEqual(r.state[k], same[k]);
  const c = buildCleanM3U(M(11), r.state);
  assert.equal(c.removed, 2); assert.equal(c.kept, 9);
  assert.equal(JSON.stringify(prev), before, "girdi degismez");
});

test("kanitli DEAD, belirsiz yanittan sonra da kanitli kalir", async () => {
  let rec = { status: C.ST_DEAD, fails: 5, ts: 1, code: 404 };
  for (const s of [0, 500, 403, 206]) rec = nextRecord(rec, { ok: null, httpStatus: s }, 9);
  assert.equal(rec.code, 404); assert.equal(rescueUnprovenDead({ a: rec }).rescued, 0);
});

test("korumaya alinan kayit belirsiz yanitlarla bir daha cikarilmaz; ancak 3 kez 404 alirsa cikar", () => {
  let rec = rescueUnprovenDead({ a: { status: C.ST_DEAD, fails: 34, ts: 1, code: 0 } }).state.a;
  for (let i = 0; i < 10; i++) rec = nextRecord(rec, { ok: null, httpStatus: 0 }, i);
  assert.equal(rec.status, C.ST_UNKNOWN);
  for (let i = 0; i < 2; i++) { rec = nextRecord(rec, { ok: false, httpStatus: 404 }, i); assert.notEqual(rec.status, C.ST_DEAD); }
  assert.equal(nextRecord(rec, { ok: false, httpStatus: 404 }, 9).status, C.ST_DEAD);
});

test("dry_run mesaji", () => {
  const ok = { publish: true, reason: "ok" };
  assert.equal(publishMessage(ok, { kept: 46041, prevKept: 46042, dryRun: true }), "Yayına uygun (yazılmadı) (kept=46041, prev=46042)");
  assert.doesNotMatch(publishMessage(ok, { kept: 1, prevKept: 1, dryRun: false }), /yazılmadı/);
  assert.match(publishMessage({ publish: false, reason: "shrink" }, { kept: 1, prevKept: 9, dryRun: true }), /ATLANDI: shrink/);
});

test("pasiflerin topluca 404 vermesi ariza sayilmaz: calisanlar geri doner; gercek toplu ariza hala yakalanir", async () => {
  const { scanAll, isPassive, urlKeyHex: K } = await import("./health-core.mjs"), u = (i) => `http://k${i}.example/f.mp4`, N = 60, now = Date.now();
  const m = "#EXTM3U\n" + Array.from({ length: N }, (_, i) => `#EXTINF:-1,F${i}\n${u(i)}\n`).join("");
  const kur = (pasif) => Object.fromEntries(Array.from({ length: N }, (_, i) => [K(u(i)), i < pasif ? { status: "DEAD", code: 404, fails: 3, ts: 1, lastAttemptTs: 1 } : { status: "HEALTHY", code: 200, fails: 0, ts: 1, lastAttemptTs: 1 }]));
  const tara = (st, iyi) => scanAll(m, st, { fetchImpl: async (a) => new Response("x", { status: iyi(+String(a).match(/k(\d+)/)[1]) ? 200 : 404 }), now: () => now, ttlMs: 0 });
  const r = await tara(kur(50), (i) => i < 5 || i >= 50);
  assert.equal(r.guardTripped, false); assert.equal(Object.values(r.state).filter(isPassive).length, 45);
  assert.equal((await tara(kur(0), () => false)).guardTripped, true);
});
