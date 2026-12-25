# silatv-health: canlıya alma ve geri dönüş

Canlı sürüm (geri dönüş hedefi): `cc18b034-9357-4df1-a8e0-54fb1c616d8c`. Yalnız `silatv-health` değişir; `silatvpro` Worker'ı (v22), KV ve liste değişmez.

**Önkoşul:** GitHub'da `dry_run=1` geçti ve sahibi canlıya almayı ayrıca onayladı.

## Canlıya alma
1. Canlı sürüm numarası, KV bağı ve manifest özeti yeniden okunur. Beklenenden farklıysa dur.
2. Yeni kod trafiksiz (%0) sürüm olarak yüklenir. KV bağı (`HEALTH_KV`) ve uyumluluk tarihi aynı kalır.
3. Sürüm başlığıyla yalnız yeni sürüm denenir: liste baytı ve SHA-256 manifestle aynı, `/health`, `/health/stats`, yetkisiz istek 403. Biri farklıysa dur; trafik hiç geçmemiştir.
4. Trafik %100 yeni sürüme alınır, aynı denetim canlıda tekrarlanır.

## Hemen geri dönülecek durumlar
Listenin SHA-256 değeri manifestle uyuşmazsa, `/playlist/clean` 200 dışında yanıt verirse, `X-Sila-Clean: snapshot:previous` 5 dakikadan uzun sürerse ya da uygulama listeyi yükleyemezse.

## Geri dönüş
- **Worker:** `silatv-health` dağıtımı %100 `cc18b034-…` sürümüne alınır (panelde Deployments > Rollback). Eski sürüm yeni liste biçimini de okur; liste değişmez.
- **Liste:** SilaTV Geri Yükleme iş akışı, `kaynak=onceki` ya da 12 haneli yedek numarası; önce `dry_run=1`, sonra `0`. Bu iş akışı ana dala alınmadan elle başlatılamaz.
- Eski `snap:clean` anahtarı silinmez.

## Bilinen sınır
KV'de `snap:clean:manifest:prev` ilk yeni yayından sonra oluşur. O zamana kadar yayındaki liste doğrulanamazsa yanıt 503 olur; uygulama ekrandaki listeyi korur ve yeniden dener, hiç listesi olmayan yeni kurulum hata görür.
