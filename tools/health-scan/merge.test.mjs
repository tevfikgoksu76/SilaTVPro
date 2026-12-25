import test from "node:test";
import assert from "node:assert/strict";
import { mergeLists, splitPassive, decideSafePublish, parseBlocks, entryKey, typeOf, healthReport, toCsv } from "./merge-core.mjs";
import { urlKeyHex } from "./health-core.mjs";

const e = (n, g, u, x = "") => `#EXTINF:-1 group-title="${g}",${n}\n${x}${u}\n`;
const L = (...a) => "#EXTM3U\n" + a.join("");
const K1 = e("Kanal 1", "🔴 CANLI | A", "http://k/1.m3u8"), K2 = e("Kanal 2", "🔴 CANLI | A", "http://k/2.m3u8"), F1 = e("Film 1", "Aksiyon", "http://f/1.mp4"), F2 = e("Film 2", "Aksiyon", "http://f/2.mp4"), D1 = e("Dizi S01E01", "Diziler", "http://d/1.mp4");
const ok = { prevVerified: true };
const dead = (...u) => Object.fromEntries(u.map((x) => [urlKeyHex(x), { status: "DEAD", code: 404, fails: 3 }]));
// Yayindaki uygulama listesi = onceki liste kabul edilir.
const karar = (m, served, o = {}) => { const st = o.state || {}; return decideSafePublish(m, splitPassive(m, st), { ...ok, servedText: served, prevMasterText: served, ...o }); };
const names = (t) => parseBlocks(t).entries.map((x) => x.name);

test("yeni kaynakta olmayan eski kayit korunur, yeni olan eklenir, kendi grubunda kalir", () => {
  const once = L(K1, K2, F1, D1), m = mergeLists(once, L(K1, F2, D1));
  assert.deepEqual(names(m.body), ["Kanal 1", "Kanal 2", "Film 2", "Film 1", "Dizi S01E01"]);
  assert.equal(m.added.length, 1); assert.equal(m.preserved.length, 2);
  assert.deepEqual(m.counts, { onceki: { toplam: 4, kanal: 2, film: 1, dizi: 1 }, kaynak: { toplam: 3, kanal: 1, film: 1, dizi: 1 }, yeni: { toplam: 5, kanal: 2, film: 2, dizi: 1 } });
  assert.equal(karar(m, once).publish, true);
});

test("cift kayit bir kez yazilir; ayni ad farkli adres ikisi de kalir ve raporlanir", () => {
  const yeniAdres = e("Kanal 1", "🔴 CANLI | A", "http://yeni/1.m3u8");
  const m = mergeLists(L(K1, K1, F1), L(K1, F1, F1, yeniAdres));
  assert.equal(m.entries.length, 3); assert.equal(m.duplicates.onceki.length, 1); assert.equal(m.duplicates.yeni.length, 1);
  const m2 = mergeLists(L(K1, F1), L(yeniAdres, F1)); assert.equal(m2.entries.length, 3); assert.equal(m2.urlChanged.length, 1);
  assert.equal(karar(m2, L(K1, F1)).publish, true);
});

test("EXTVLCOPT ve notlar kaydiyla birlikte tasinir; Windows satir sonu ve bos satir fark yaratmaz", () => {
  const x = e("K", "🔴 CANLI", "http://a/1.m3u8", "#EXTVLCOPT:http-referrer=http://r/\n");
  assert.match(mergeLists(L(x, F1), L(F1, K1)).body, /,K\n#EXTVLCOPT:http-referrer=http:\/\/r\/\nhttp:\/\/a\/1\.m3u8\n/);
  assert.equal(mergeLists(L(K1, F1), L(K1, F1).replace(/\n/g, "\r\n\r\n")).preserved.length, 0);
});

test("silme yalniz onayli listeyle olur", () => {
  const m = mergeLists(L(K1, F1), L(K1), "# not\nhttp://f/1.mp4\n");
  assert.deepEqual(names(m.body), ["Kanal 1"]); assert.equal(m.removedApproved.length, 1);
  assert.equal(karar(m, L(K1, F1)).publish, true);
  assert.match(karar(m, L(K1, F1), { maxApproved: 0 }).reason, /sinirli/);
});

test("yayin durur: dogrulanmamis onceki liste, bos/HTML/yarim kaynak, guvenli sinir, degisiklik yok", () => {
  const once = L(K1, F1), iyi = mergeLists(once, L(K1, F1, F2));
  assert.match(karar(iyi, once, { prevVerified: false }).reason, /dogrulanamadi/);
  assert.match(karar(mergeLists("", L(K1)), "").reason, /bos/);
  for (const kotu of ["", "<html>Hata</html>", "#EXTM3U\n"]) assert.match(karar(mergeLists(L(K1), kotu), L(K1)).reason, /gecerli bir M3U degil/);
  const bes = L(K1, K2, F1, F2, D1);
  assert.match(karar(mergeLists(bes, L(K1)), bes).reason, /yarisindan kucuk/);
  assert.equal(karar(mergeLists(bes, L(K1, e("Yeni", "Dram", "http://y/1.mp4"))), bes, { allowSmallSource: true }).publish, true);
  assert.match(karar(iyi, once, { maxLines: 5 }).reason, /4\.4\.5/); assert.match(karar(iyi, once, { maxEntries: 2 }).reason, /4\.4\.5/);
  const ayni = mergeLists(once, once), a = karar(ayni, ayni.body); assert.match(a.reason, /degisiklik yok/); assert.equal(a.saveState, true);
});

test("kod bozulsa bile kayip yakalanir: ana listeden, uygulamadan ya da kanitsiz pasife", () => {
  const once = L(K1, K2, F1, D1), m = mergeLists(once, L(K1, K2, F1, D1, F2)), app = splitPassive(m, {}), o = { ...ok, servedText: once, prevMasterText: once };
  assert.match(decideSafePublish({ ...m, body: m.body.replace("http://k/2.m3u8", "#x") }, app, o).reason, /KAYIP, ana listeden.*1 .*Kanal 2/);
  assert.match(decideSafePublish({ ...m, body: m.body + F2 }, app, o).reason, /cift/);
  assert.match(decideSafePublish(m, { ...app, body: app.body.replace("http://f/1.mp4", "#x") }, o).reason, /KAYIP, ne uygulamada ne pasifte.*Film 1/);
  const zorla = { ...app, aktif: app.aktif.slice(1), pasif: app.aktif.slice(0, 1), body: L(K2, F1, F2, D1) };
  assert.match(decideSafePublish(m, zorla, o).reason, /404 kaniti olmayan/);
});

test("pasif: yalniz kesin 404 uygulamadan ayrilir, ana listede kalir; toplu dusus yayini durdurur", () => {
  const once = L(K1, K2, F1, F2, D1), m = mergeLists(once, once), st = dead("http://f/1.mp4"), s = splitPassive(m, st);
  assert.deepEqual(s.pasif.map((x) => x.name), ["Film 1"]); assert.equal(m.entries.length, 5); assert.equal(s.aktif.length, 4);
  assert.equal(karar(m, once, { state: st }).publish, true);
  for (const kotu of [{ status: "DEAD", code: 0, fails: 34 }, { status: "DEAD", code: 403, fails: 9 }, { status: "DEAD", code: 404, fails: 2 }, { status: "TEMPORARY_FAILURE", code: 404, fails: 2 }, { status: "UNKNOWN", code: 500, fails: 0 }])
    assert.equal(splitPassive(m, { [urlKeyHex("http://f/1.mp4")]: kotu }).pasif.length, 0, JSON.stringify(kotu));
  const cok = L(...Array.from({ length: 100 }, (_, i) => e("Film " + i, "Aksiyon", `http://c/${i}.mp4`))), mc = mergeLists(cok, cok);
  assert.match(karar(mc, cok, { state: dead(...Array.from({ length: 11 }, (_, i) => `http://c/${i}.mp4`)) }).reason, /beklenmedik dusus: film 100 kaydin 11/);
});

test("saglik sonucu hicbir kaydi cikarmaz, yalniz siniflar; CSV adres sizdirmaz ve formul calistirmaz", () => {
  const m = mergeLists(L(F1, F2, K1), L(F1, F2, K1)), s = {};
  s[urlKeyHex("http://f/1.mp4")] = { status: "DEAD", code: 404, fails: 9 }; s[urlKeyHex("http://f/2.mp4")] = { status: "UNKNOWN", code: 0, fails: 0 }; s[urlKeyHex("http://k/1.m3u8")] = { status: "TEMPORARY_FAILURE", code: 404, fails: 1 };
  const r = healthReport(m.entries, s);
  assert.deepEqual([r.olu.length, r.belirsiz.length, r.gecici.length, m.entries.length], [1, 1, 1, 3]);
  const c = toCsv([{ name: "=1+1", group: "g,h", url: "http://u.example/a?token=GIZLI" }]);
  assert.ok(!c.includes("GIZLI")); assert.ok(c.includes("'=1+1")); assert.ok(c.includes('"g,h"'));
});

test("rastgele 300 liste: kayip yok, cift yok, islem tekrarlaninca degismez", () => {
  let z = 7; const rnd = (n) => (z = (z * 1103515245 + 12345) % 2147483648) % n;
  const uret = () => L(...Array.from({ length: 20 + rnd(20) }, () => { const i = rnd(40); return e("Ad" + (i % 30), ["Aksiyon", "🔴 CANLI", "Diziler"][i % 3], "http://h/" + i); }));
  for (let t = 0; t < 300; t++) {
    const a = uret(), b = uret(), m = mergeLists(a, b), out = parseBlocks(m.body).entries, k = new Set(out.map(entryKey));
    assert.equal(k.size, out.length);
    for (const x of [...parseBlocks(a).entries, ...parseBlocks(b).entries]) assert.ok(k.has(entryKey(x)));
    assert.equal(mergeLists(m.body, m.body).body, m.body);
    for (const c of ["toplam", "kanal", "film", "dizi"]) assert.ok(m.counts.yeni[c] >= m.counts.onceki[c]);
  }
});

test("tur ayrimi", () => {
  const t = (name, group, url = "http://x/1") => typeOf({ name, group, url });
  assert.equal(t("Koza TV", "🔴 CANLI TV | YENİ KANALLAR"), "kanal"); assert.equal(t("X", "🔴 CANLI 🎬 SİNEMA"), "kanal"); assert.equal(t("Mekke", "🕌 DİNİ"), "kanal");
  assert.equal(t("Şempanze - 1.S Dublaj - Bölüm 4", "Diziler"), "dizi"); assert.equal(t("GASSAL|Sezon2_ S01E01", "x"), "dizi");
  assert.equal(t("Nitram", "🎬 TÜRKÇE DUBLAJ FİLMLER"), "film"); assert.equal(t("Untold", " 🦊BELGESEL"), "film");
});
