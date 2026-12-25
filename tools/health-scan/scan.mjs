#!/usr/bin/env node
/**
 * SilaTV PRO — Health Scan JOB (GitHub Actions'ta çalışır; Cloudflare Worker'da DEĞİL)
 * ==============================================================================================
 * NE YAPAR:
 *   1) Gerçek master M3U'yu çeker (env.M3U_SOURCE_URL — Actions SECRET; APK'da değil).
 *   2) Önceki health state'i yükler (STATE_FILE; yoksa boş) → 3-strike geçmişi korunur.
 *   3) health-core ile parse + classify (YouTube/AceStream ATLA) + eşzamanlı health-check + 3-strike.
 *   4) Yayındaki liste + yeni kaynağı KAYIPSIZ birleştirir (merge-core); kesin 404'leri pasif bölüme ayırır.
 *   5) Çıktıları OUT_DIR'e yazar. (KV'ye yükleme workflow adımında `wrangler kv key put` ile yapılır.)
 *
 * Master M3U FİZİKSEL OLARAK DEĞİŞTİRİLMEZ (yalnız okunur). Kotlin/uygulama tarafı ETKİLENMEZ.
 *
 * ENV:
 *   M3U_SOURCE_URL  (zorunlu)  gerçek master M3U adresi
 *   STATE_FILE      (ops.)     önceki/yeni state json yolu (vars: state.json)
 *   OUT_DIR         (ops.)     çıktı klasörü (vars: out)
 *   CONCURRENCY     (ops.)     eşzamanlı probe (vars: 100)
 *   LIMIT           (ops.)     bu run'da en çok N kontrol (0 = tüm taze-olmayanlar)
 *   TTL_MS          (ops.)     kayıt tazelik süresi (vars: 6h)
 *   SOURCE_UA       (ops.)     master'ı çekerken gönderilecek UA (bazı kaynaklar UA ister)
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { scanAll, HEALTH_CFG } from "./health-core.mjs";
import { mergeLists, splitPassive, passivePlan, healthReport, decideSafePublish, countTypes, entryKey, toCsv } from "./merge-core.mjs";

function env(k, d) { const v = process.env[k]; return (v === undefined || v === "") ? d : v; }

/** Yayın kararının günlük satırı. dry_run=1 iken "yayınlandı" izlenimi vermez. */
export function publishMessage(decision, { kept, prevKept, dryRun }) {
  const n = " (kept=" + kept + ", prev=" + prevKept + ")";
  if (decision.saveState) return "İçerik aynı, yayın gerekmiyor" + (dryRun ? " (yazılmadı)" : "; yalnız denetim tarihleri kaydedilecek") + n;
  if (!decision.publish) return "YAYIN ATLANDI: " + decision.reason + " -> aktif snapshot/manifest KORUNUR, KV'ye YAZILMAZ";
  return dryRun ? "Yayına uygun (yazılmadı)" + n : "Yayına uygun, KV'ye yazma adımına geçiliyor" + n;
}

async function main() {
  const source = env("M3U_SOURCE_URL");
  if (!source) { console.error("❌ M3U_SOURCE_URL tanımlı değil (Actions secret)."); process.exit(1); }
  const stateFile = env("STATE_FILE", "state.json");
  const outDir = env("OUT_DIR", "out");
  const concurrency = parseInt(env("CONCURRENCY", "100"), 10);
  const limit = parseInt(env("LIMIT", "0"), 10);
  const ttlMs = parseInt(env("TTL_MS", String(6 * 3600 * 1000)), 10);
  const passiveTtlMs = parseInt(env("PASSIVE_TTL_MS", String(HEALTH_CFG.PASSIVE_RECHECK_MS)), 10);
  const sourceUA = env("SOURCE_UA", "SilaTV-Worker/1.0");
  const masterTimeoutMs = parseInt(env("MASTER_TIMEOUT_MS", "20000"), 10);  // master fetch güvenli timeout (~4.5MB için)

  fs.mkdirSync(outDir, { recursive: true });

  // 1) önceki state
  let prevState = {};
  if (fs.existsSync(stateFile)) {
    try { prevState = JSON.parse(fs.readFileSync(stateFile, "utf-8")) || {}; }
    catch (_) { console.warn("⚠️ state okunamadı; boştan başlıyor."); prevState = {}; }
  }

  // 2) master'ı çek (GÜVENLİ TIMEOUT: takılı/yanıtsız kaynak job'u sonsuza kadar bekletmesin)
  const t0 = Date.now();
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), masterTimeoutMs);
  let masterText;
  try {
    const resp = await fetch(source, { headers: { "User-Agent": sourceUA, "Accept": "*/*" }, signal: ctrl.signal });
    if (!resp.ok) { console.error("❌ master fetch HTTP " + resp.status); process.exit(1); }
    masterText = await resp.text();
  } catch (e) {
    const isAbort = e && (e.name === "AbortError" || /abort/i.test(String(e.message || "")));
    console.error(isAbort ? `❌ master fetch timeout (${masterTimeoutMs}ms aşıldı)` : ("❌ master fetch hata: " + (e && e.message || e)));
    process.exit(1);
  } finally {
    clearTimeout(to);
  }
  const fetchMs = Date.now() - t0;

  // 2b) şu an yayında olanlar (kv.sh indirir; manifest sha256'sıyla karşılaştırılır) + kayıpsız birleştirme
  const readVerified = (file, want) => {
    if (!fs.existsSync(file) || !/^[0-9a-f]{64}$/.test(want)) return null;
    const b = fs.readFileSync(file);
    return crypto.createHash("sha256").update(b).digest("hex") === want ? b.toString("utf8") : null;
  };
  const servedText = readVerified(env("PREV_LIST_FILE", "yedek/prev.m3u"), env("PREV_LIST_SHA256", ""));
  // Ana birleşik liste ilk çalışmada henüz yoktur ("yok"); okunamaması ise yayını DURDURUR.
  const masterSha = env("PREV_MASTER_SHA256", ""), prevMaster = masterSha === "yok" ? "" : readVerified(env("PREV_MASTER_FILE", "yedek/ana.m3u"), masterSha);
  const prevVerified = servedText !== null && prevMaster !== null;
  const approvedFile = env("APPROVED_REMOVALS_FILE", "tools/health-scan/onayli-silinecekler.txt");
  const approvedText = fs.existsSync(approvedFile) ? fs.readFileSync(approvedFile, "utf8") : "";
  const baseText = prevMaster ? mergeLists(servedText || "", prevMaster).body : servedText || "";
  const merged = mergeLists(baseText, masterText, approvedText);

  // 3) tara
  const t1 = Date.now();
  const res = await scanAll(merged.body, prevState, { concurrency, limit, ttlMs, passiveTtlMs });
  const scanMs = Date.now() - t1;

  // 4) ana liste → uygulama + pasif bölüm, sonra YAYIN KARARI
  const prevStatsOk = env("PREV_STATS_OK", "0") === "1";
  // Yalnız mesaj ve istatistik içindir; asıl yazma kilidi workflow'daki kvput'tadır. "0" değilse güvenli taraf: deneme.
  const dryRun = env("DRY_RUN", "1") !== "0";
  const rep = healthReport(merged.entries, res.state);
  const app = splitPassive(merged, res.state);
  const num = (k, d) => parseInt(env(k, String(d)), 10);
  const decision = !prevStatsOk ? { publish: false, reason: "snap:stats OKUNAMADI" }
    : decideSafePublish(merged, app, { prevVerified, servedText, prevMasterText: prevMaster || "", state: res.state, maxLines: num("MAX_LINES", 200000),
      maxEntries: num("MAX_ENTRIES", 60000), maxNewPassive: num("MAX_NEW_PASSIVE", 1000), allowSmallSource: env("ALLOW_SMALL_SOURCE", "0") === "1" });
  const servedEntries = mergeLists(servedText || "", "#EXTM3U\n").prevEntries;
  const c = { onceki: countTypes(servedEntries), yeni: app.counts }, fark = {}; for (const k in c.yeni) fark[k] = c.yeni[k] - c.onceki[k];
  const servedKeys = new Set(servedEntries.map(entryKey)), pasifKeys = new Set(app.pasif.map(entryKey));
  const uygYeni = app.aktif.filter((e) => !servedKeys.has(entryKey(e))), yeniPasif = servedEntries.filter((e) => pasifKeys.has(entryKey(e)));
  const plan = passivePlan(merged, app, res.state, servedText || "", Date.now(), { passiveTtl: passiveTtlMs });
  const stats = {
    ...res.stats,
    breakdown: res.breakdown,
    checkedThisRun: res.checked,
    timeouts: res.timeouts,
    neterrs: res.neterrs,
    confirmedFails: res.confirmedFails,
    uncertain: res.uncertain,
    clean: { kept: app.aktif.length, removed: 0 },
    uygulama: { onceki: c.onceki, yeni: c.yeni, fark, yeniGorunen: uygYeni.length, buKezPasifeGecen: yeniPasif.length },
    anaListe: { onceki: prevMaster ? merged.counts.onceki : null, yeniKaynak: merged.counts.kaynak, yeni: merged.counts.yeni },
    pasif: { ...app.pasifCounts, buTaramadaDenenen: plan.kayitlar.filter((k) => k.sonDenetim && Date.parse(k.sonDenetim) >= t1).length, yenidenCalisan: plan.donenler.length },
    birlestirme: { eklenen: merged.added.length, korunan: merged.preserved.length, onayliSilinen: merged.removedApproved.length,
      ciftKayit: { onceki: merged.duplicates.onceki.length, yeniKaynak: merged.duplicates.yeni.length }, adresiDegismisOlabilir: merged.urlChanged.length },
    raporlanan: { kesinOlu404: rep.olu.length, belirsiz: rep.belirsiz.length, geciciHata: rep.gecici.length },
    published: decision.publish && !dryRun,
    publishEligible: decision.publish, dryRun, rescuedUnprovenDead: res.rescued,
    publishSkipReason: decision.publish ? null : decision.reason,
    guardTripped: res.guardTripped,
    timings: { fetchMs, scanMs },
    generatedAt: new Date().toISOString(),
  };

  // 5) yaz (yalnız çalışma klasörüne)
  fs.writeFileSync(stateFile, JSON.stringify(res.state));
  fs.writeFileSync(path.join(outDir, "clean.m3u"), app.body);
  fs.mkdirSync(path.join(outDir, "ana"), { recursive: true });
  fs.writeFileSync(path.join(outDir, "ana", "clean.m3u"), merged.body);
  fs.writeFileSync(path.join(outDir, "stats.json"), JSON.stringify(stats, null, 2));
  fs.writeFileSync(path.join(outDir, "pasif.json"), JSON.stringify(plan));
  const rapor = path.join(outDir, "rapor"); fs.mkdirSync(rapor, { recursive: true });
  const csv = (ad, liste, ek) => fs.writeFileSync(path.join(rapor, ad), toCsv(liste, ek));
  csv("uygulamada-yeni-gorunen.csv", uygYeni); csv("bu-kez-pasife-gecen.csv", yeniPasif); csv("ana-listeye-eklenen.csv", merged.added); csv("korunan-kaynakta-yok.csv", merged.preserved); csv("onayli-silinen.csv", merged.removedApproved);
  csv("pasif-kesin-404.csv", rep.olu, ["code", "fails"]); fs.writeFileSync(path.join(rapor, "yeniden-calisanlar.json"), JSON.stringify(plan.donenler, null, 1)); csv("belirsiz.csv", rep.belirsiz, ["code", "fails"]); csv("gecici-hata.csv", rep.gecici, ["code", "fails"]);
  csv("cift-kayit.csv", merged.duplicates.yeni); csv("adresi-degismis-olabilir.csv", merged.urlChanged.map((x) => x.eski));

  // YAYIN SENTINEL: workflow upload+manifest-flip adimi SADECE bu dosya varsa calisir.
  // Yoksa aktif snapshot + manifest KORUNUR (KV'ye hic yazilmaz).
  const okFlag = path.join(outDir, "publish_ok");
  try { fs.rmSync(okFlag, { force: true }); } catch (_) {}
  if (decision.publish) {
    fs.writeFileSync(okFlag, "1");
  }
  // İçerik aynı kalsa da denetim tarihleri/sonuçları kalıcı yazılır; yoksa sıra hiç ilerlemez.
  const durumFlag = path.join(outDir, "durum_ok"); fs.rmSync(durumFlag, { force: true });
  if (decision.saveState && !res.guardTripped) fs.writeFileSync(durumFlag, "1");
  console.log("   " + publishMessage(decision, { kept: app.aktif.length, prevKept: servedEntries.length, dryRun }));
  if (res.rescued) console.log("   korumaya alinan (kanitsiz DEAD -> UNKNOWN): " + res.rescued);

  console.log("✅ Scan tamam:");
  console.log(`   total=${res.breakdown.total} checkable=${res.breakdown.checkable} ` +
              `youtube=${res.breakdown.youtube} acestream=${res.breakdown.acestream} nonhttp=${res.breakdown.nonhttp}`);
  console.log(`   healthy=${stats.healthy} temp=${stats.temporaryFailure} dead=${stats.dead} unknown=${stats.unknown}`);
  console.log(`   checkedThisRun=${res.checked} timeouts=${res.timeouts} neterrs=${res.neterrs} confirmedFails=${res.confirmedFails} uncertain=${res.uncertain} guardTripped=${res.guardTripped}`);
  console.log("   UYGULAMAYA GIDEN LISTE");
  for (const k of ["toplam", "kanal", "film", "dizi"]) console.log(`   ${k}: ${c.onceki[k]} -> ${c.yeni[k]} (${fark[k] >= 0 ? "+" : ""}${fark[k]})`);
  console.log(`   pasif denetim: bu taramada denenen=${stats.pasif.buTaramadaDenenen} yeniden calisan (aday)=${plan.donenler.length} aralik=${plan.aralikSaat} saat`);
  console.log(`   ana birlesik liste=${merged.entries.length} | pasif (kesin 404)=${app.pasif.length} | uygulamada yeni gorunen=${uygYeni.length} | bu kez pasife gecen=${yeniPasif.length}`);
  console.log(`   korunan (kaynakta yok)=${merged.preserved.length} onayliSilinen=${merged.removedApproved.length} cift=${merged.duplicates.yeni.length} | listede kalan: belirsiz=${rep.belirsiz.length} gecici=${rep.gecici.length}`);
  console.log(`   timings: fetch=${fetchMs}ms scan=${scanMs}ms`);
  console.log(`   → ${path.join(outDir, "clean.m3u")}, ${path.join(outDir, "stats.json")}, ${stateFile}`);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) main().catch((e) => { console.error("❌ scan hata:", e && e.stack || e); process.exit(1); });
