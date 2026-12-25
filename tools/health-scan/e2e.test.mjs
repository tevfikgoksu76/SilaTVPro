// Uctan uca: gercek kv.sh + scan.mjs + split-clean, sahte wrangler (KV = yerel klasor). Aga ve Cloudflare'e BAGLANMAZ.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http"; import crypto from "node:crypto";
import { spawn } from "node:child_process"; import { fileURLToPath } from "node:url";
import { urlKeyHex } from "./health-core.mjs";
const KAYNAK = path.dirname(fileURLToPath(import.meta.url)), sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const e = (n, g, u) => `#EXTINF:-1 group-title="${g}",${n}\n${u}\n`, L = (...a) => "#EXTM3U\n" + a.join("");
const A = e("Kanal A", "🔴 CANLI", "http://127.0.0.1:9/a"), B = e("Film B", "Aksiyon", "http://127.0.0.1:9/b"), C = e("Dizi S01E01", "Diziler", "http://127.0.0.1:9/c"), D = e("Film D", "Aksiyon", "http://127.0.0.1:9/d");

async function kur(yayin, kaynak) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "sila-")), kv = path.join(d, "kv"), is = path.join(d, "is"), bin = path.join(d, "bin");
  for (const x of [kv, is, bin]) fs.mkdirSync(x);
  fs.cpSync(KAYNAK, path.join(is, "tools/health-scan"), { recursive: true });
  // Sahte npx: `npx --yes wrangler@3 kv key get|put --namespace-id NS ANAHTAR [--path D]`
  fs.writeFileSync(path.join(bin, "npx"), `#!/usr/bin/env bash
op="$5"; key="$8"; [ "$7" = "TEST" ] || exit 9; f="$KVDIR/$(echo "$key" | tr ':' '_')"
if [ "$op" = get ]; then [ "$key" = "\${OKUMA_BOZ:-}" ] && { echo "ENOTFOUND api.cloudflare.com" >&2; exit 1; }; [ "$key" = "\${SAHTE_404:-}" ] && { echo "Failed to fetch https://api.cloudflare.com/x/values/k - 404: Not Found" >&2; exit 1; }; [ -f "$f" ] || { echo "Failed to fetch https://api.cloudflare.com/client/v4/accounts/x/storage/kv/namespaces/y/values/$(echo "$key" | sed 's/:/%3A/g') - 404: Not Found);" >&2; exit 1; }; cat "$f"
elif [ "$op" = list ]; then [ -z "\${LISTE_BOZ:-}" ] || exit 1; k="$9"; g="$KVDIR/$(echo "$k" | tr ':' '_')"; [ -f "$g" ] && echo "[{\"name\":\"$k\"}]" || echo "[]"
elif [ "$op" = put ]; then echo "$key" >> "$KVDIR/../yazilan"; [ "$key" = "\${YAZMA_BOZ:-}" ] && exit 1; [ "$key" = "\${SESSIZ_BOZ:-}" ] && { echo bozuk > "$f"; exit 0; }; cp "\${10}" "$f"
else exit 9; fi
`.replace('op="$5"', 'op="$5"'), { mode: 0o755 });
  const buf = Buffer.from(yayin); fs.writeFileSync(path.join(kv, "snap_clean_A_0"), buf);
  fs.writeFileSync(path.join(kv, "snap_clean_manifest"), JSON.stringify({ active: "A", chunks: 1, chunkBytes: 8388608, totalBytes: buf.length, sha256: sha(buf), generatedAt: "x" }));
  const st = {}; for (const u of yayin.match(/^http.*$/gm)) st[urlKeyHex(u)] = { status: "DEAD", fails: 34, ts: Date.now(), lastAttemptTs: Date.now(), code: 0 };
  fs.writeFileSync(path.join(kv, "hstate"), JSON.stringify(st)); fs.writeFileSync(path.join(kv, "snap_stats"), "{}");
  const o = { kaynak, kod: 200, is, kv };
  o.yanit = {}; o.istek = [];
  const srv = http.createServer((q, r) => {
    if (q.url === "/l") { r.statusCode = o.kod; return r.end(o.kaynak); }
    o.istek.push(q.url); const y = o.yanit[q.url] ?? 200; if (y === "kopar") return q.socket.destroy(); r.statusCode = y; r.end("x");
  }); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); srv.unref();
  o.port = srv.address().port; o.kaynakYaz = (f) => { o.kaynak = f(`http://127.0.0.1:${o.port}`); return o.kaynak; };
  o.env = { ...process.env, PATH: bin + ":" + process.env.PATH, KVDIR: kv, CF_KV_NAMESPACE_ID: "TEST", M3U_SOURCE_URL: `http://127.0.0.1:${srv.address().port}/l`, GITHUB_ENV: path.join(d, "genv"), LIMIT: "500", CONCURRENCY: "5", YENIDEN_OKU_SN: "0", GECIS_BEKLE_SN: "0" };
  o.kos = (cmd, ek = {}) => new Promise((ok) => {
    const g = fs.existsSync(o.env.GITHUB_ENV) ? Object.fromEntries(fs.readFileSync(o.env.GITHUB_ENV, "utf8").trim().split("\n").map((l) => l.split(/=(.*)/s))) : {};
    const p = spawn("bash", ["-c", cmd], { cwd: is, env: { ...o.env, ...g, ...ek } }); let c = ""; p.stdout.on("data", (x) => c += x); p.stderr.on("data", (x) => c += x); p.on("close", (kod) => ok({ kod, c }));
  });
  // Is akisindaki gibi ayri adimlar: biri dusunce sonrakiler calismaz.
  o.hepsi = async (ek) => { let r, c = ""; for (const a of ["rm -rf out yedek state.json; bash tools/health-scan/kv.sh indir", "node tools/health-scan/scan.mjs", "bash tools/health-scan/kv.sh yayinla"]) { r = await o.kos(a, ek); c += r.c; if (r.kod) break; } return { kod: r.kod, c }; };
  o.durum = (ad) => JSON.parse(fs.readFileSync(path.join(kv, ad)));
  o.goruntu = () => sha(fs.readdirSync(kv).sort().map((f) => f + sha(fs.readFileSync(path.join(kv, f)))).join());
  // Worker'in yaptigi gibi: manifest -> parcalar -> sha256
  o.uygulama = () => { const m = JSON.parse(fs.readFileSync(path.join(kv, "snap_clean_manifest"))); const b = Buffer.concat(Array.from({ length: m.chunks }, (_, i) => fs.readFileSync(path.join(kv, `snap_clean_${m.active}_${i}`)))); assert.equal(sha(b), m.sha256); return b.toString(); };
  o.bitir = () => { srv.close(); fs.rmSync(d, { recursive: true, force: true }); };
  o.yazilan = () => fs.existsSync(path.join(d, "yazilan")) ? fs.readFileSync(path.join(d, "yazilan"), "utf8").trim().split("\n") : [];
  return o;
}
const adlar = (t) => [...t.matchAll(/^#EXTINF.*,(.*)$/gm)].map((x) => x[1]).sort();

test("dry_run=1 (ve varsayilan): KV'de tek bayt degismez, dogru mesaj yazar", async () => {
  const o = await kur(L(A, B, C), L(A, D)); const once = o.goruntu();
  for (const ek of [{ DRY_RUN: "1" }, {}]) { const r = await o.hepsi(ek); assert.equal(r.kod, 0, r.c); assert.match(r.c, /Yayına uygun \(yazılmadı\) \(kept=4, prev=3\)/); assert.doesNotMatch(r.c, /PUBLISH|YAYINLANDI/); }
  assert.equal(o.goruntu(), once); assert.deepEqual(o.yazilan(), []);
  assert.equal((await o.hepsi({ DRY_RUN: "evet" })).kod, 1); assert.equal(o.goruntu(), once); o.bitir();
});

test("yayin: eskiler korunur, yeniler eklenir, manifest EN SON yazilir; sonra onceki yayina ve yedege donulur", async () => {
  const ilk = L(A, B, C), o = await kur(ilk, L(A, D)); const r = await o.hepsi({ DRY_RUN: "0" });
  assert.equal(r.kod, 0, r.c); assert.match(r.c, /geri okuma dogrulandi/); assert.match(r.c, /YAYINLANDI: A -> B/);
  assert.deepEqual(adlar(o.uygulama()), ["Dizi S01E01", "Film B", "Film D", "Kanal A"]); assert.equal(o.yazilan().at(-1), "snap:clean:manifest");
  const yeni = o.uygulama(); await o.kos("cp -r yedek ../eski-yedek");
  const t = await o.hepsi({ DRY_RUN: "0" }); assert.match(t.c, /İçerik aynı/); assert.equal(o.uygulama(), yeni);
  let g = o.goruntu(); const k = await o.kos("bash tools/health-scan/kv.sh geri-yukle onceki", { DRY_RUN: "1" }); assert.match(k.c, /yazılmadı/); assert.equal(o.goruntu(), g);
  const y = await o.kos("bash tools/health-scan/kv.sh geri-yukle onceki", { DRY_RUN: "0" }); assert.equal(y.kod, 0, y.c); assert.equal(o.uygulama(), ilk);
  await o.kos("bash tools/health-scan/kv.sh geri-yukle onceki", { DRY_RUN: "0" }); assert.equal(o.uygulama(), yeni);
  // Yayindan once KV'ye alinan yedek: numarasiyla geri yuklenir, ana liste de geri gelir
  const no = o.durum("yedek_dizin").map((y) => y.id); assert.equal(no.length, 1); assert.match((await o.kos("bash tools/health-scan/kv.sh yedekler")).c, new RegExp(no[0] + ".* 3 kayit"));
  g = o.goruntu(); const n0 = await o.kos("bash tools/health-scan/kv.sh geri-yukle " + no[0]); assert.equal(n0.kod, 0, n0.c); assert.equal(o.goruntu(), g, "denemede yazmaz");
  const n1 = await o.kos("bash tools/health-scan/kv.sh geri-yukle " + no[0], { DRY_RUN: "0" }); assert.equal(n1.kod, 0, n1.c); assert.equal(o.uygulama(), ilk); assert.equal(o.durum("yedek_dizin").length, 2);
  const n2 = await o.kos("bash tools/health-scan/kv.sh geri-yukle " + sha(yeni).slice(0, 12), { DRY_RUN: "0" }); assert.equal(n2.kod, 0, n2.c); assert.equal(o.uygulama(), yeni);
  const d = await o.kos("bash tools/health-scan/kv.sh dogrula"); assert.equal(d.kod, 0, d.c); assert.match(d.c, /ana listede olmayan: 0/);
  g = o.goruntu(); assert.equal((await o.kos("bash tools/health-scan/kv.sh geri-yukle 000000000000", { DRY_RUN: "0" })).kod, 1); assert.equal(o.goruntu(), g);
  const yp = path.join(o.kv, `yedek_${no[0]}_liste_0`), sag = fs.readFileSync(yp); fs.appendFileSync(yp, "x"); g = o.goruntu(); assert.equal((await o.kos("bash tools/health-scan/kv.sh geri-yukle " + no[0], { DRY_RUN: "0" })).kod, 1); assert.equal(o.goruntu(), g); fs.writeFileSync(yp, sag);
  const z = await o.kos("bash tools/health-scan/kv.sh geri-yukle ../eski-yedek", { DRY_RUN: "0" }); assert.equal(z.kod, 0, z.c); assert.equal(o.uygulama(), ilk);
  g = o.goruntu(); await o.kos("echo x >> ../eski-yedek/prev.m3u"); const b = await o.kos("bash tools/health-scan/kv.sh geri-yukle ../eski-yedek", { DRY_RUN: "0" }); assert.equal(b.kod, 1); assert.equal(o.goruntu(), g); o.bitir();
});

test("her ariza yayindaki listeyi oldugu gibi birakir", async () => {
  const ilk = L(A, B, C);
  const dene = async (ad, ek, kaynak = L(A, D), kod = 200) => { const o = await kur(ilk, kaynak); o.kod = kod; const r = await o.hepsi({ DRY_RUN: "0", ...ek }); assert.equal(o.uygulama(), ilk, ad); assert.doesNotMatch(r.c, /YAYINLANDI/, ad); o.bitir(); return r; };
  await dene("kaynak 500", {}, "x", 500); await dene("html", {}, "<html></html>"); await dene("bos", {}, ""); await dene("yarim", {}, L(D));
  for (const k of ["snap:clean:manifest", "snap:clean:A:0", "snap:master:manifest", "hstate", "snap:stats"]) assert.equal((await dene("okuma " + k, { OKUMA_BOZ: k })).kod, 1);
  assert.equal((await dene("404 geldi ama anahtar listede var", { SAHTE_404: "hstate" })).kod, 1); assert.equal((await dene("anahtar listesi okunamadi", { LISTE_BOZ: "1" })).kod, 1);
  for (const k of ["yedek:dizin", "snap:master:A:0", "snap:master:manifest", "snap:clean:B:0", "snap:stats", "hstate", "snap:pasif", "snap:clean:manifest:prev", "snap:clean:manifest"]) assert.equal((await dene("yazma " + k, { YAZMA_BOZ: k })).kod, 1);
  const ilkNo = sha(ilk).slice(0, 12); assert.equal((await dene("yedek yazilamadi", { YAZMA_BOZ: `yedek:${ilkNo}:liste:0` })).kod, 1); assert.match((await dene("yedek sessiz bozuk", { SESSIZ_BOZ: `yedek:${ilkNo}:liste:0` })).c, /yedek bozuk/);
  assert.match((await dene("sessiz bozulma", { SESSIZ_BOZ: "snap:clean:B:0" })).c, /uyusmuyor/);
});

// --- Pasif kayit yasam dongusu. Her tarama gercek is akisi adimlariyla calisir; yanitlari yerel sunucu verir. ---
const PF = 40, film = (b, i) => e("Film " + i, "Aksiyon", `${b}/f${i}`), liste = (b) => L(...Array.from({ length: PF }, (_, i) => film(b, i)));
const HER = { DRY_RUN: "0", TTL_MS: "0", PASSIVE_TTL_MS: "0" };
async function pasifKur() { const o = await kur(L(A), L(A)); const l = o.kaynakYaz(liste); // yayindaki liste = kaynak
  const buf = Buffer.from(l); fs.writeFileSync(path.join(o.kv, "snap_clean_A_0"), buf); fs.writeFileSync(path.join(o.kv, "snap_clean_manifest"), JSON.stringify({ active: "A", chunks: 1, chunkBytes: 8388608, totalBytes: buf.length, sha256: sha(buf), generatedAt: "x" }));
  fs.writeFileSync(path.join(o.kv, "hstate"), JSON.stringify({ x: { status: "UNKNOWN" } })); return o; }
const ana = (o) => { const m = o.durum("snap_master_manifest"); return Array.from({ length: m.chunks }, (_, i) => fs.readFileSync(path.join(o.kv, `snap_master_${m.active}_${i}`), "utf8")).join(""); };

test("404: ilk iki seferde uygulamada kalir, ucuncude pasif olur; ana listede hep durur; calisinca denetimden gecip doner", async () => {
  const o = await pasifKur(); o.yanit = { "/f0": 404, "/f1": 410 };
  for (const n of [1, 2]) { const r = await o.hepsi(HER); assert.equal(r.kod, 0, r.c); assert.equal(adlar(o.uygulama()).length, PF, `${n}. 404`); }
  let r = await o.hepsi(HER); assert.match(r.c, /YAYINLANDI/); assert.equal(adlar(o.uygulama()).length, PF - 2); assert.ok(!adlar(o.uygulama()).includes("Film 0")); assert.equal(adlar(ana(o)).length, PF);
  const p = o.durum("snap_pasif"); assert.deepEqual(p.kayitlar.map((k) => [k.ad, k.sonSonuc]), [["Film 0", "404"], ["Film 1", "410"]]); assert.ok(p.kayitlar.every((k) => k.pasifTarihi && k.sonDenetim && k.sonrakiDenetim));
  // Yeniden calisiyor: once deneme (dry_run) — aday gorunur ama KV ve uygulama DEGISMEZ
  o.yanit = { "/f1": 410 }; const g = o.goruntu(); r = await o.hepsi({ ...HER, DRY_RUN: "1" }); assert.match(r.c, /yeniden calisan \(aday\)=1/); assert.match(r.c, /Yayına uygun \(yazılmadı\)/); assert.equal(o.goruntu(), g); assert.equal(adlar(o.uygulama()).length, PF - 2);
  // Denetim gecmezse (kaynak bozuk) geri donen kayit da canliya cikmaz
  const saglam = o.kaynak; o.kaynak = "<html>"; r = await o.hepsi(HER); assert.doesNotMatch(r.c, /YAYINLANDI/); assert.equal(adlar(o.uygulama()).length, PF - 2); o.kaynak = saglam;
  r = await o.hepsi(HER); assert.match(r.c, /YAYINLANDI/); assert.ok(adlar(o.uygulama()).includes("Film 0")); assert.equal(adlar(o.uygulama()).length, PF - 1); assert.deepEqual(o.durum("snap_pasif").kayitlar.map((k) => k.ad), ["Film 1"]); o.bitir();
});

test("403, 401, 429, 441, 500, 503 ve baglanti kopmasi 12 tarama ust uste surse de hicbir kayit uygulamadan cikmaz", async () => {
  const o = await pasifKur(); [403, 401, 429, 441, 500, 503, "kopar"].forEach((k, i) => o.yanit["/f" + i] = k);
  for (let n = 0; n < 12; n++) { const r = await o.hepsi(HER); assert.equal(r.kod, 0, r.c); }
  assert.equal(adlar(o.uygulama()).length, PF); assert.equal(o.durum("snap_pasif").toplam, 0); o.bitir();
});

test("gecici hata: araya basarili yanit girince sayac sifirlanir; pasif kayit belirsiz yanitla ne doner ne silinir", async () => {
  const o = await pasifKur();
  for (const y of [404, 404, 200, 404, 404]) { o.yanit["/f0"] = y; await o.hepsi(HER); } assert.equal(adlar(o.uygulama()).length, PF);
  await o.hepsi(HER); assert.equal(adlar(o.uygulama()).length, PF - 1);
  for (const y of [500, "kopar", 403]) { o.yanit["/f0"] = y; await o.hepsi(HER); assert.equal(o.durum("snap_pasif").kayitlar[0].sonSonuc, y === "kopar" ? "neterr" : String(y)); assert.equal(adlar(o.uygulama()).length, PF - 1); assert.equal(adlar(ana(o)).length, PF); }
  o.bitir();
});

test("ayni liste tekrar yuklenir: yayin degismez ama denetim tarihi ve sonucu KALICI guncellenir; dry_run=1 yazmaz", async () => {
  const o = await pasifKur(); o.yanit = { "/f0": 404 }; for (let n = 0; n < 3; n++) await o.hepsi(HER);
  const once = o.durum("snap_pasif").kayitlar[0], yayin = o.durum("snap_clean_manifest"); o.yanit = { "/f0": 403 };
  const g = o.goruntu(); let r = await o.hepsi({ ...HER, DRY_RUN: "1" }); assert.match(r.c, /İçerik aynı.*\(yazılmadı\)/); assert.equal(o.goruntu(), g);
  r = await o.hepsi(HER); assert.equal(r.kod, 0, r.c); assert.match(r.c, /icerik ayni/); assert.deepEqual(o.durum("snap_clean_manifest"), yayin);
  const sonra = o.durum("snap_pasif").kayitlar[0]; assert.equal(sonra.sonSonuc, "403"); assert.ok(sonra.sonDenetim > once.sonDenetim); assert.ok(sonra.sonrakiDenetim > once.sonrakiDenetim); assert.equal(sonra.pasifTarihi, once.pasifTarihi); o.bitir();
});

test("plan kalicidir: pasif kayit 3 gun dolmadan denenmez, dolunca denenir", async () => {
  const o = await pasifKur(); o.yanit = { "/f0": 404 }; for (let n = 0; n < 3; n++) await o.hepsi(HER);
  const normal = { DRY_RUN: "0", TTL_MS: "0" }; o.istek.length = 0; await o.hepsi(normal); assert.ok(!o.istek.includes("/f0")); assert.ok(o.istek.includes("/f5"));
  const h = o.durum("hstate"), k = o.durum("snap_pasif").kayitlar[0].anahtar; h[k].lastAttemptTs -= 73 * 3600e3; fs.writeFileSync(path.join(o.kv, "hstate"), JSON.stringify(h));
  o.istek.length = 0; o.yanit = {}; const r = await o.hepsi(normal); assert.ok(o.istek.includes("/f0")); assert.match(r.c, /YAYINLANDI/); assert.equal(adlar(o.uygulama()).length, PF); o.bitir();
});
