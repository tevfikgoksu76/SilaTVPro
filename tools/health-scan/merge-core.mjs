/**
 * SilaTV PRO — KAYIPSIZ BİRLEŞTİRME çekirdeği (saf; ağ/KV/dosya yok).
 * Ana kural: yayındaki listede bulunan HİÇBİR kayıt, onaylı silme listesinde olmadıkça yeni yayından düşemez.
 */
import { classifyUrl, urlKeyHex, isPassive, nextCheckAt, HEALTH_CFG } from "./health-core.mjs";

const fold = (s) => String(s || "").toLowerCase().replace(/i̇/g, "i").replace(/[ıİ]/g, "i").replace(/ş/g, "s").replace(/ğ/g, "g")
  .replace(/ü/g, "u").replace(/ö/g, "o").replace(/ç/g, "c").replace(/\s+/g, " ").trim();

/** Metin → { header, entries:[{name, group, url, lines}], trailer }. `lines`: kayda ait bütün satırlar (EXTINF, EXTVLCOPT, notlar) + adres. */
export function parseBlocks(text) {
  const entries = []; let header = null, held = [];
  for (const raw of String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTM3U")) { if (header === null) header = line; continue; }
    held.push(line);
    if (line.startsWith("#")) continue;
    const ext = held.findLast((l) => l.startsWith("#EXTINF")) || "";
    // Uygulamayla aynı: ad = son virgülden sonrası.
    entries.push({ name: ext.slice(ext.lastIndexOf(",") + 1).trim(), group: (ext.match(/group-title="([^"]*)"/)?.[1] || "").trim(), url: line, lines: held });
    held = [];
  }
  return { header, entries, trailer: held };
}

/** Aynı kayıt = ad + grup + adres aynı (uygulamanın yineleme kuralı). */
export const entryKey = (e) => e.name + "\n" + e.group + "\n" + e.url;

const EPISODE = /s\d{1,3}\s*[ ._-]?e\d{1,4}|\d+\s*\.\s*(s|sezon)\b|sezon\s*\d+|\b(bolum|episode)\s*\d+|\d+\s*\.\s*bolum/;
const VOD = /film|movie|vod|dizi|series|sinema|belgesel|netflix|hbo|serisi|documentary|aksiyon|animasyon|dram|komedi|korku|gerilim|macera|savas|suc|tarih|western|vahsi|romantik|gizem|fantastik|bilim kurgu|aile|biyografi|muzikal|castle rock|watcher|tlc|dmax/;

/** 'kanal' | 'film' | 'dizi' — yalnız sayım karşılaştırması için. */
export function typeOf(e) {
  const g = fold(e.group), n = fold(e.name);
  if (/canli|live|acestream/.test(g) || /^acestream:|\/ace\/(getstream|manifest)/i.test(e.url)) return "kanal";
  if (/dizi/.test(g) || EPISODE.test(n)) return "dizi";
  if (VOD.test(g) || /\(\s*(19|20)\d\d\s*\)/.test(n) || /\.(mp4|mkv|avi)([?#]|$)|pixeldrain\.com/i.test(e.url)) return "film";
  return "kanal";
}

export function countTypes(entries) {
  const c = { toplam: 0, kanal: 0, film: 0, dizi: 0 };
  for (const e of entries) { c.toplam++; c[typeOf(e)]++; }
  return c;
}

function unique(entries) {
  const seen = new Set(), out = [], dup = [];
  for (const e of entries) { const k = entryKey(e); if (seen.has(k)) dup.push(e); else { seen.add(k); out.push(e); } }
  return { list: out, dup, seen };
}

/** Onaylı silme listesi: her satır bir yayın adresi; '#' açıklama. Yalnız buradaki adresler çıkarılır. */
export function parseApproved(text) {
  return new Set(String(text || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
}

/**
 * Yayındaki liste + yeni kaynak → birleşik liste.
 * Sıra ve satırlar yeni kaynaktan; yeni kaynakta olmayan eski kayıtlar kendi gruplarının sonuna konur.
 */
export function mergeLists(prevText, nextText, approvedText = "") {
  const P = parseBlocks(prevText), N = parseBlocks(nextText), approved = parseApproved(approvedText);
  const prev = unique(P.entries), next = unique(N.entries);
  const keep = (e) => !approved.has(e.url);
  const preserved = prev.list.filter((e) => !next.seen.has(entryKey(e)) && keep(e));
  const added = next.list.filter((e) => !prev.seen.has(entryKey(e)) && keep(e));
  const removedApproved = [...prev.list.filter((e) => !keep(e)), ...next.list.filter((e) => !keep(e) && !prev.seen.has(entryKey(e)))];

  const byGroup = new Map();
  for (const e of preserved) { if (!byGroup.has(e.group)) byGroup.set(e.group, []); byGroup.get(e.group).push(e); }
  const base = next.list.filter(keep), last = new Map();
  base.forEach((e, i) => last.set(e.group, i));
  const merged = [];
  base.forEach((e, i) => { merged.push(e); if (last.get(e.group) === i && byGroup.has(e.group)) { merged.push(...byGroup.get(e.group)); byGroup.delete(e.group); } });
  for (const rest of byGroup.values()) merged.push(...rest);

  // Aynı ad + grup, farklı adres: adres yenilenmiş olabilir. İkisi de KORUNUR, yalnız raporlanır.
  const nextNames = new Map(); for (const e of added) nextNames.set(e.name + "\n" + e.group, e);
  const urlChanged = preserved.filter((e) => e.name && nextNames.has(e.name + "\n" + e.group)).map((e) => ({ eski: e, yeni: nextNames.get(e.name + "\n" + e.group) }));

  const body = bodyOf(N.header || P.header, merged, N.trailer);
  return {
    body, entries: merged, prevEntries: prev.list, preserved, added, removedApproved, urlChanged,
    duplicates: { onceki: prev.dup, yeni: next.dup }, nextValid: N.header !== null, nextCount: next.list.length,
    counts: { onceki: countTypes(prev.list), kaynak: countTypes(next.list), yeni: countTypes(merged) },
  };
}

/** Sağlık durumuna göre kayıtlar. HİÇBİRİ ana listeden çıkarılmaz. */
export function healthReport(entries, state) {
  const olu = [], belirsiz = [], gecici = [];
  for (const e of entries) {
    if (!classifyUrl(e.url).checkable) continue;
    const r = state[urlKeyHex(e.url)]; if (!r) continue;
    if (isPassive(r)) olu.push({ ...e, code: r.code, fails: r.fails });
    else if (r.status === HEALTH_CFG.ST_TEMP) gecici.push({ ...e, code: r.code, fails: r.fails });
    else if (r.status !== HEALTH_CFG.ST_HEALTHY) belirsiz.push({ ...e, code: r.code, fails: r.fails });
  }
  return { olu, belirsiz, gecici };
}

const bodyOf = (header, entries, trailer = []) => [header || "#EXTM3U", ...entries.flatMap((e) => e.lines), ...trailer].join("\n") + "\n";

/**
 * Ana birleşik liste → uygulamaya giden bölüm + PASİF bölüm.
 * Pasif: yalnız üst üste 3 kez kesin 404/410 almış kayıtlar. Ana listede DURUR, her taramada yeniden denenir ve
 * yayın verirse kendiliğinden uygulamaya döner. Belirsiz, geçici hatalı ve hiç denenmemiş kayıtlar uygulamaya gider.
 */
export function splitPassive(merged, state) {
  const olu = new Set(healthReport(merged.entries, state).olu.map(entryKey));
  const aktif = merged.entries.filter((e) => !olu.has(entryKey(e))), pasif = merged.entries.filter((e) => olu.has(entryKey(e)));
  return { aktif, pasif, body: bodyOf(parseBlocks(merged.body).header, aktif), counts: countTypes(aktif), pasifCounts: countTypes(pasif) };
}

/**
 * YAYIN KARARI. Tek bir denetim bile geçmezse yayın DURUR ve canlı liste olduğu gibi kalır.
 * Kayıp denetimleri hiçbir ayarla aşılamaz; silmenin tek yolu onaylı silme listesidir.
 *  - m: mergeLists sonucu (ana liste), app: splitPassive sonucu, servedText: şu an uygulamaya giden liste.
 *  - maxLines/maxEntries: 4.4.5 ve öncesi 400.000 satırı ya da 120.000 kaydı geçen listeyi BÜTÜNÜYLE reddeder; zayıf
 *    kutular daha önce zorlanır. Varsayılan sınır, gerçek cihazlarda yüklendiği bilinen boyuta yakın tutulur.
 */
export function decideSafePublish(m, app, { prevVerified, servedText, prevMasterText = "", state = {}, maxLines = 200_000, maxEntries = 60_000, maxApproved = 500, maxNewPassive = 1000, allowSmallSource = false } = {}) {
  const stop = (reason) => ({ publish: false, reason });
  if (!prevVerified) return stop("yayindaki liste okunamadi/dogrulanamadi; neyin korunacagi bilinmiyor");
  const served = unique(parseBlocks(servedText).entries).list;
  if (!served.length || !m.prevEntries.length) return stop("yayindaki liste bos gorunuyor");
  if (!m.nextValid || !m.nextCount) return stop("yeni kaynak gecerli bir M3U degil ya da bos");
  // Kaynakta olağandışı küçülme: kayıtlar yine korunur, ama yanlış/yarım dosya yüklenmiş olabilir → insan baksın.
  const eldeki = Math.max(served.length, m.prevEntries.length);
  if (!allowSmallSource && m.nextCount < eldeki * 0.5) return stop(`yeni kaynak eldekinin yarisindan kucuk (${m.nextCount} / ${eldeki}); yarim dosya olabilir`);
  if (m.removedApproved.length > maxApproved) return stop(`onayli silme listesi tek seferde ${maxApproved} kayitla sinirli (${m.removedApproved.length})`);

  // Sonuç, üretilen METİNLERDEN yeniden okunarak denetlenir (koddaki bir hata da yakalansın).
  const ana = parseBlocks(m.body).entries, anaK = new Set(ana.map(entryKey));
  const uyg = parseBlocks(app.body).entries, uygK = new Set(uyg.map(entryKey)), pasK = new Set(app.pasif.map(entryKey));
  if (anaK.size !== ana.length || uygK.size !== uyg.length) return stop("cift kayit olustu");
  const approved = new Set(m.removedApproved.map(entryKey));
  const ad = (l) => `${l.length} kayit (ilk: ${l.slice(0, 3).map((e) => e.name).join("; ")})`;
  const lost = unique([...m.prevEntries, ...served]).list.filter((e) => !anaK.has(entryKey(e)) && !approved.has(entryKey(e)));
  if (lost.length) return stop("KAYIP, ana listeden dusuyor: " + ad(lost));
  const orphan = ana.filter((e) => uygK.has(entryKey(e)) === pasK.has(entryKey(e)));
  if (orphan.length || uygK.size + pasK.size !== anaK.size) return stop("KAYIP, ne uygulamada ne pasifte (ya da ikisinde birden): " + ad(orphan));
  const unproven = app.pasif.filter((e) => !isPassive(state[urlKeyHex(e.url)]));
  if (unproven.length) return stop("404 kaniti olmayan kayit pasife ayrilmis: " + ad(unproven));

  // Şu an uygulamada görünen kayıtlardan bu kez pasife geçenler: birdenbire çoksa sistemik bir sorundur.
  const yeniPasif = served.filter((e) => pasK.has(entryKey(e))), was = countTypes(served), yp = countTypes(yeniPasif);
  if (yeniPasif.length > maxNewPassive) return stop(`beklenmedik dusus: bir seferde ${yeniPasif.length} kayit pasife geciyor (sinir ${maxNewPassive})`);
  for (const t of ["kanal", "film", "dizi"]) if (yp[t] > Math.max(10, was[t] * 0.05)) return stop(`beklenmedik dusus: ${t} ${was[t]} kaydin ${yp[t]} tanesi bir seferde pasife geciyor`);

  const lines = app.body.split("\n").length - 1;
  if (lines > maxLines) return stop(`uygulama listesi ${lines} satir; guvenli sinir ${maxLines}. 4.4.5 kullanicilari yukleyemeyebilir`);
  if (uyg.length > maxEntries) return stop(`uygulama listesi ${uyg.length} kayit; guvenli sinir ${maxEntries}. 4.4.5 kullanicilari yukleyemeyebilir`);
  if (app.body === servedText && m.body === prevMasterText) return { publish: false, reason: "degisiklik yok", saveState: true };
  return { publish: true, reason: "ok", yeniPasif };
}

/**
 * PASİF KAYIT PLANI (kalıcı; KV'de snap:pasif). Her pasif kayıt için: ne zaman pasif oldu, son denetim ne zaman ve ne
 * sonuç verdi, sıradaki denetim ne zaman. İçerik değişmese de her taramada güncellenir.
 * `donenler`: yeniden çalışıp uygulama listesine ADAY olanlar; onlar da yayın denetimlerinden geçmeden canlıya gitmez.
 */
export function passivePlan(merged, app, state, servedText, now, { passiveTtl = HEALTH_CFG.PASSIVE_RECHECK_MS } = {}) {
  const iso = (t) => t ? new Date(t).toISOString() : null, served = new Set(parseBlocks(servedText).entries.map(entryKey));
  const satir = (e) => { const r = state[urlKeyHex(e.url)]; return { ad: e.name, grup: e.group, anahtar: urlKeyHex(e.url), pasifTarihi: iso(r.pasifTs ?? r.ts), sonDenetim: iso(r.lastAttemptTs), sonSonuc: String(r.last ?? r.code), sonrakiDenetim: iso(nextCheckAt(r, undefined, passiveTtl)) }; };
  const donenler = app.aktif.filter((e) => state[urlKeyHex(e.url)]?.donusTs && !served.has(entryKey(e)));
  return { olusturma: iso(now), aralikSaat: passiveTtl / 3600000, toplam: app.pasif.length, kayitlar: app.pasif.map(satir),
    donenler: donenler.map((e) => ({ ad: e.name, grup: e.group, anahtar: urlKeyHex(e.url), donusTarihi: iso(state[urlKeyHex(e.url)].donusTs) })) };
}

const cell = (s) => { s = String(s ?? ""); if (/^[=+\-@\t]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
/** Rapor CSV'si: adresin yalnız sunucu adı yazılır (adreslerde erişim anahtarı olabilir). */
export function toCsv(entries, extra = []) {
  const host = (u) => { try { return new URL(u).host; } catch { return u.split(":")[0]; } };
  return "\uFEFF" + [["ad", "grup", "tur", "sunucu", ...extra], ...entries.map((e) => [e.name, e.group, typeOf(e), host(e.url), ...extra.map((k) => e[k])])].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
