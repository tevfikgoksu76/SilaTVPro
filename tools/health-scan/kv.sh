#!/usr/bin/env bash
# SilaTV PRO — yayindaki liste ile Cloudflare KV arasindaki TEK kapi.
#   indir                 yayindaki listeyi + durumu indirir, sha256 dogrular (YALNIZ OKUR)
#   yayinla               out/clean.m3u'yu pasif bolmeye yazar, geri okuyup dogrular, EN SON gecis yapar
#   geri-yukle onceki     bir onceki yayina doner
#   geri-yukle KLASOR     yedek klasorundeki (prev.m3u + manifest.json) listeyi yeniden yayinlar
#   geri-yukle NUMARA     KV'deki yedegi (12 haneli numara) yeniden yayinlar; ana liste yedegi varsa onu da dondurur
#   yedekler              KV'deki yedekleri listeler (YALNIZ OKUR)
#   dogrula               yayindaki, onceki ve ana listeyi yeniden indirip ozetlerini ve sayilarini denetler (YALNIZ OKUR)
# Yedekler KV'de durur (90 gun). Depo herkese acik oldugu icin liste GitHub'a yuklenmez.
# DRY_RUN "0" degilse HICBIR yazma yapilmaz. Gizli bilgi bu dosyada yoktur; ortam degiskeninden okunur.
set -euo pipefail
NS="${CF_KV_NAMESPACE_ID:?CF_KV_NAMESPACE_ID yok}"
DRY_RUN="${DRY_RUN:-1}"
case "$DRY_RUN" in 0|1) ;; *) echo "::error::Gecersiz DRY_RUN='$DRY_RUN' (0 ya da 1)"; exit 1;; esac
HERE="$(cd "$(dirname "$0")" && pwd)"
dur () { echo "::error::$1 -> DUR (yayindaki liste degismedi)"; exit 1; }
sha () { sha256sum "$1" | cut -d' ' -f1; }
# $1=anahtar $2=dosya -> 0 veri var, 3 KESIN yok, 1 okuma hatasi (hata ASLA "yok" sayilmaz)
kvget () {
  if npx --yes wrangler@3 kv key get --namespace-id "$NS" "$1" > "$2" 2> "$2.err"; then rm -f "$2.err"; return 0; fi
  # wrangler surumune gore metin degisir ("Value not found" ya da "... - 404: Not Found"). Metin tek basina kanit sayilmaz:
  # anahtar listesi de okunur; liste okunamazsa ya da anahtar listede varsa bu bir OKUMA HATASIDIR.
  if grep -qiE 'value not found|/values/[^ ]+ - 404: Not Found' "$2.err" && npx --yes wrangler@3 kv key list --namespace-id "$NS" --prefix "$1" > "$2.liste" 2>> "$2.err" \
    && node -e 'const l=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Array.isArray(l)&&!l.some(k=>k.name===process.argv[2])?0:1)' "$2.liste" "$1" 2>> "$2.err"; then rm -f "$2.err" "$2.liste" "$2"; return 3; fi
  cat "$2.err" >&2; return 1
}
kvput () { # $1=anahtar $2=dosya, kalani wrangler secenekleri
  local a="$1" d="$2"; shift 2
  if [ "$DRY_RUN" = "1" ]; then echo "[DRY_RUN] yazilmadi: $a ($(wc -c < "$d" | tr -d ' ') bayt)"; return 0; fi
  npx --yes wrangler@3 kv key put --namespace-id "$NS" "$a" --path "$d" "$@" > /dev/null || dur "KV yazma hatasi: $a"
  echo "yazildi: $a"
}
alan () { node -e 'try{const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const ok=(m.active==="A"||m.active==="B")&&Number.isInteger(m.chunks)&&m.chunks>0&&m.chunks<100&&m.totalBytes>0&&/^[0-9a-f]{64}$/.test(m.sha256);if(!ok)process.exit(1);process.stdout.write(String(m[process.argv[2]]))}catch{process.exit(1)}' "$1" "$2"; }
# manifest dosyasinin gosterdigi listeyi indirir ve dogrular: $1=manifest $2=hedef; ONEK=snap:clean (uygulama) | snap:master (ana liste)
liste_indir () {
  local s n; s="$(alan "$1" active)" || dur "manifest bozuk"; n="$(alan "$1" chunks)"
  : > "$2"; local i=0
  while [ "$i" -lt "$n" ]; do kvget "${ONEK:-snap:clean}:$s:$i" "$2.part" || dur "parca okunamadi: $s:$i"; cat "$2.part" >> "$2"; i=$((i+1)); done; rm -f "$2.part"
  [ "$(sha "$2")" = "$(alan "$1" sha256)" ] || dur "indirilen liste manifest ozetiyle uyusmuyor"
}
# Tarama surerken baska bir yayin yapildiysa eski bilgiyle uzerine yazma. $1=anahtar $2=yedekteki kopya (yoksa: anahtar da olmamali)
degismedi () {
  local r=0; mkdir -p out; kvget "$1" out/simdi.json || r=$?
  if [ -f "$2" ]; then [ "$r" = 0 ] && cmp -s out/simdi.json "$2" || dur "$1, bu calisma surerken degismis"
  else [ "$r" = 3 ] || dur "$1 beklenmedik sekilde var ya da okunamadi"; fi
}
# Pasif bolmeye yaz, geri oku, dogrula. $1=onek (snap:clean|snap:master) $2=klasor (icinde clean.m3u) $3=yazilacak bolme -> $2/manifest.json
bolmeye_yaz () {
  local n f i=0; OUT_DIR="$2" node "$HERE/split-clean.mjs"; n="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).chunks' "$2/clean-parts.json")"
  while [ "$i" -lt "$n" ]; do f="$(printf '%s/chunks/%03d' "$2" "$i")"; kvput "$1:$3:$i" "$f" --metadata "{\"sha\":\"$(sha "$f")\"}"; i=$((i+1)); done
  SLOT="$3" node -e 'const fs=require("fs"),d=process.argv[1],p=JSON.parse(fs.readFileSync(d+"/clean-parts.json","utf8"));fs.writeFileSync(d+"/manifest.json",JSON.stringify({active:process.env.SLOT,chunks:p.chunks,chunkBytes:p.chunkBytes,totalBytes:p.totalBytes,sha256:p.sha256,parts:p.parts,generatedAt:p.generatedAt}))' "$2"
  alan "$2/manifest.json" sha256 > /dev/null || dur "yeni manifest gecersiz"
  if [ "$DRY_RUN" = "0" ]; then geri_oku "$1" "$2"; echo "geri okuma dogrulandi ($1): $(sha "$2/geri-okunan.m3u")"; fi
}
# KV yazdigini birkac saniye eski gosterebilir: gercek uyusmazlik saymadan once birkac kez daha okunur.
geri_oku () {
  local k; for k in 1 2 3; do (ONEK="$1" liste_indir "$2/manifest.json" "$2/geri-okunan.m3u") && return 0; sleep "${YENIDEN_OKU_SN:-20}"; done
  ONEK="$1" liste_indir "$2/manifest.json" "$2/geri-okunan.m3u"
}
kayit () { grep -c '^#EXTINF' "$1" || true; }
# yedek/ klasorunu KV'ye kaldirir. Her yayindan ve geri yuklemeden ONCE calisir; biri bile yazilamazsa yayin DURUR.
yedekle () {
  local id n i s onek m; id="$(alan yedek/manifest.json sha256 | cut -c1-12)"
  for m in "manifest.json prev.m3u liste" "ana-manifest.json ana.m3u ana"; do set -- $m
    [ -f "yedek/$1" ] && [ -f "yedek/$2" ] || continue
    rm -rf yedek/bol; mkdir -p yedek/bol; cp "yedek/$2" yedek/bol/clean.m3u; OUT_DIR=yedek/bol node "$HERE/split-clean.mjs" > /dev/null
    i=0; for f in yedek/bol/chunks/*; do kvput "yedek:$id:$3:$i" "$f" --ttl 7776000; i=$((i+1)); done
    SLOT=A node -e 'const fs=require("fs"),p=JSON.parse(fs.readFileSync("yedek/bol/clean-parts.json","utf8"));fs.writeFileSync("yedek/bol/m.json",JSON.stringify({active:"A",chunks:p.chunks,chunkBytes:p.chunkBytes,totalBytes:p.totalBytes,sha256:p.sha256,parts:p.parts,generatedAt:p.generatedAt}))'
    kvput "yedek:$id:$3:manifest" yedek/bol/m.json --ttl 7776000
    if [ "$DRY_RUN" = 0 ]; then yedek_indir "$id" "$3" yedek/bol/geri.m3u; cmp -s yedek/bol/geri.m3u "yedek/$2" || dur "yedek dogrulanamadi: $3"; fi
  done; rm -rf yedek/bol
  [ ! -f yedek/hstate.json ] || kvput "yedek:$id:hstate" yedek/hstate.json --ttl 7776000
  local r=0; kvget yedek:dizin yedek/dizin.json || r=$?; [ "$r" = 0 ] || { [ "$r" = 3 ] && echo '[]' > yedek/dizin.json || dur "yedek dizini okunamadi"; }
  ID="$id" SAY="$(kayit yedek/prev.m3u)" node -e 'const fs=require("fs"),f="yedek/dizin.json";let d=JSON.parse(fs.readFileSync(f,"utf8"));const s=Date.now()-90*864e5;d=d.filter(x=>x.id!==process.env.ID&&Date.parse(x.tarih)>s);d.unshift({id:process.env.ID,tarih:new Date().toISOString(),kayit:+process.env.SAY});fs.writeFileSync(f,JSON.stringify(d))'
  kvput yedek:dizin yedek/dizin.json
  echo "yedek numarasi: $id"
}
# $1=numara $2=liste|ana $3=hedef dosya -> 3: bu yedekte yok
yedek_indir () {
  local r=0 n i=0; kvget "yedek:$1:$2:manifest" "$3.manifest" || r=$?; [ "$r" = 0 ] || return "$r"
  n="$(alan "$3.manifest" chunks)" || dur "yedek manifesti bozuk"; : > "$3"
  while [ "$i" -lt "$n" ]; do kvget "yedek:$1:$2:$i" "$3.part" || dur "yedek parcasi okunamadi: $i"; cat "$3.part" >> "$3"; i=$((i+1)); done; rm -f "$3.part"
  [ "$(sha "$3")" = "$(alan "$3.manifest" sha256)" ] || dur "yedek bozuk (sha256 uyusmuyor)"
}
# Yeni bolme yazildiktan sonra, gecisten once: kenar sunucular eski parcayi 60 sn tutabilir.
kenar_bekle () { [ "$DRY_RUN" = 1 ] || sleep "${GECIS_BEKLE_SN:-70}"; }
oteki () { [ "$1" = "A" ] && echo B || echo A; }
# $1 = uygulamaya gidecek dosya. yedek/manifest.json = su an yayinda olan.
yaz_ve_gec () {
  local akt pasif; akt="$(alan yedek/manifest.json active)" || dur "yayindaki manifest bozuk"; pasif="$(oteki "$akt")"
  mkdir -p out; [ "$1" -ef out/clean.m3u ] || cp "$1" out/clean.m3u
  degismedi snap:clean:manifest yedek/manifest.json
  bolmeye_yaz snap:clean out "$pasif"
  [ ! -f out/stats.json ] || kvput snap:stats out/stats.json
  [ ! -f state.json ] || kvput hstate state.json
  [ ! -f out/pasif.json ] || kvput snap:pasif out/pasif.json
  kvput snap:clean:manifest:prev yedek/manifest.json
  kenar_bekle; degismedi snap:clean:manifest yedek/manifest.json
  kvput snap:clean:manifest out/manifest.json
  if [ "$DRY_RUN" = "1" ]; then echo "Yayına uygun (yazılmadı): aktif bolme $akt DEGISMEDI"; else echo "YAYINLANDI: $akt -> $pasif"; fi
}
case "${1:-}" in
  indir)
    mkdir -p yedek; kvget snap:clean:manifest yedek/manifest.json || dur "yayindaki manifest okunamadi"
    liste_indir yedek/manifest.json yedek/prev.m3u
    r=0; kvget snap:master:manifest yedek/ana-manifest.json || r=$?; ANA=yok
    if [ "$r" = 0 ]; then ONEK=snap:master liste_indir yedek/ana-manifest.json yedek/ana.m3u; ANA="$(alan yedek/ana-manifest.json sha256)"
    elif [ "$r" = 3 ]; then rm -f yedek/ana-manifest.json yedek/ana-manifest.json.err; echo "ana birlesik liste henuz yok (ilk calisma)"; else dur "ana liste manifesti okunamadi"; fi
    kvget hstate state.json || dur "hstate okunamadi"
    node -e 'const s=JSON.parse(require("fs").readFileSync("state.json","utf8"));if(!s||Array.isArray(s)||!Object.keys(s).length)process.exit(1)' || dur "hstate bozuk ya da bos"
    kvget snap:stats yedek/stats.json || dur "snap:stats okunamadi"; cp state.json yedek/hstate.json
    echo "yedek hazir: $(grep -c '^#EXTINF' yedek/prev.m3u) kayit, sha256=$(sha yedek/prev.m3u)"
    [ -z "${GITHUB_ENV:-}" ] || { echo "PREV_LIST_FILE=yedek/prev.m3u"; echo "PREV_LIST_SHA256=$(alan yedek/manifest.json sha256)"; echo "PREV_MASTER_FILE=yedek/ana.m3u"; echo "PREV_MASTER_SHA256=$ANA"; echo "PREV_STATS_OK=1"; } >> "$GITHUB_ENV" ;;
  yayinla)
    if [ ! -f out/publish_ok ] && [ -f out/durum_ok ]; then
      degismedi snap:clean:manifest yedek/manifest.json
      kvput snap:pasif out/pasif.json; kvput snap:stats out/stats.json; kvput hstate state.json
      echo "icerik ayni: yayin degismedi, denetim durumu $([ "$DRY_RUN" = 1 ] && echo "yazılmadı" || echo kaydedildi)"; exit 0
    fi
    [ -f out/publish_ok ] || { echo "YAYIN ATLANDI: denetimler gecmedi; yayindaki liste korunuyor"; exit 0; }
    [ -s yedek/prev.m3u ] && [ "$(sha yedek/prev.m3u)" = "$(alan yedek/manifest.json sha256)" ] || dur "yedek yok ya da bozuk; yedeksiz yayin yapilmaz"
    yedekle
    # Once ana liste (pasifler dahil HER kayit), sonra uygulama listesi: arada kesilirse uygulama eski listeyle surer.
    [ -s out/ana/clean.m3u ] || dur "ana liste uretilmemis"
    if [ -f yedek/ana-manifest.json ]; then AB="$(oteki "$(alan yedek/ana-manifest.json active)")"; else AB=A; fi
    degismedi snap:clean:manifest yedek/manifest.json; degismedi snap:master:manifest yedek/ana-manifest.json
    bolmeye_yaz snap:master out/ana "$AB"; [ ! -f yedek/ana-manifest.json ] || kvput snap:master:manifest:prev yedek/ana-manifest.json; kvput snap:master:manifest out/ana/manifest.json
    yaz_ve_gec out/clean.m3u ;;
  geri-yukle)
    K="${2:?kaynak gerekli: onceki, yedek numarasi ya da yedek klasoru}"; rm -rf out yedek hedef; mkdir -p yedek hedef
    kvget snap:clean:manifest yedek/manifest.json || dur "yayindaki manifest okunamadi"
    if [ "$K" = "onceki" ]; then
      kvget snap:clean:manifest:prev hedef/manifest.json || dur "onceki yayin kaydi yok"; liste_indir hedef/manifest.json hedef/prev.m3u
    elif [[ "$K" =~ ^[0-9a-f]{12}$ ]]; then
      yedek_indir "$K" liste hedef/prev.m3u || dur "bu numarali yedek yok: $K"; cp hedef/prev.m3u.manifest hedef/manifest.json
      r=0; yedek_indir "$K" ana hedef/ana.m3u || r=$?; [ "$r" = 0 ] || [ "$r" = 3 ] || dur "ana liste yedegi okunamadi"; [ "$r" = 0 ] || rm -f hedef/ana.m3u
    else
      cp "$K/manifest.json" "$K/prev.m3u" hedef/ || dur "yedek klasoru eksik"
      [ "$(sha hedef/prev.m3u)" = "$(alan hedef/manifest.json sha256)" ] || dur "yedek bozuk (sha256 uyusmuyor)"
    fi
    echo "geri yuklenecek: $(grep -c '^#EXTINF' hedef/prev.m3u) kayit"
    if [ "$K" = "onceki" ] && [ "$(alan hedef/manifest.json active)" != "$(alan yedek/manifest.json active)" ]; then
      kvput snap:clean:manifest:prev yedek/manifest.json; kvput snap:clean:manifest hedef/manifest.json
      [ "$DRY_RUN" = "1" ] && echo "Geri yüklemeye uygun (yazılmadı)" || echo "GERI YUKLENDI"
    else
      rm -f state.json; liste_indir yedek/manifest.json yedek/prev.m3u
      r=0; kvget snap:master:manifest yedek/ana-manifest.json || r=$?
      if [ "$r" = 0 ]; then ONEK=snap:master liste_indir yedek/ana-manifest.json yedek/ana.m3u; elif [ "$r" = 3 ]; then rm -f yedek/ana-manifest.json; else dur "ana liste manifesti okunamadi"; fi
      yedekle
      if [ -f hedef/ana.m3u ]; then
        mkdir -p out/ana; cp hedef/ana.m3u out/ana/clean.m3u; AB=A; [ ! -f yedek/ana-manifest.json ] || AB="$(oteki "$(alan yedek/ana-manifest.json active)")"
        bolmeye_yaz snap:master out/ana "$AB"; [ ! -f yedek/ana-manifest.json ] || kvput snap:master:manifest:prev yedek/ana-manifest.json; kvput snap:master:manifest out/ana/manifest.json
      fi
      yaz_ve_gec hedef/prev.m3u
    fi ;;
  yedekler)
    mkdir -p out; r=0; kvget yedek:dizin out/dizin.json || r=$?; [ "$r" = 3 ] && { echo "KV'de yedek yok"; exit 0; }; [ "$r" = 0 ] || dur "yedek dizini okunamadi"
    node -e 'for(const y of JSON.parse(require("fs").readFileSync("out/dizin.json","utf8")))console.log(y.id,y.tarih,y.kayit+" kayit")' ;;
  dogrula)
    rm -rf denetim; mkdir -p denetim; kvget snap:clean:manifest denetim/u.json || dur "yayindaki manifest okunamadi"; liste_indir denetim/u.json denetim/u.m3u
    echo "BUTUNLUK uygulama listesi: tamam, $(kayit denetim/u.m3u) kayit"
    for x in "snap:clean:manifest:prev snap:clean onceki-yayin o" "snap:master:manifest snap:master ana-liste a"; do set -- $x; r=0; kvget "$1" "denetim/$4.json" || r=$?
      if [ "$r" = 3 ]; then echo "BUTUNLUK $3: henuz yok"; elif [ "$r" = 0 ]; then ONEK="$2" liste_indir "denetim/$4.json" "denetim/$4.m3u"; echo "BUTUNLUK $3: tamam, $(kayit "denetim/$4.m3u") kayit"; else dur "$3 okunamadi"; fi; done
    if [ -f denetim/a.m3u ]; then node --input-type=module -e 'import fs from "node:fs";const{parseBlocks,entryKey}=await import("file://"+process.argv[1]+"/merge-core.mjs");const k=f=>new Set(parseBlocks(fs.readFileSync("denetim/"+f+".m3u","utf8")).entries.map(entryKey));const a=k("a"),u=k("u");const e=[...u].filter(x=>!a.has(x)).length;console.log("BUTUNLUK uygulamada olup ana listede olmayan:",e);process.exit(e?1:0)' "$HERE" || dur "ana liste uygulama listesini kapsamiyor"; fi
    rm -rf denetim ;;
  *) echo "kullanim: kv.sh indir | yayinla | geri-yukle onceki|NUMARA|KLASOR | yedekler | dogrula"; exit 2 ;;
esac
