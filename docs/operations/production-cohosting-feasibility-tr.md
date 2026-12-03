# NoraStock — Üretimde NoraMedi VPS'inde birlikte barındırma (co-hosting): fizibilite ve runbook

Durum: HAZIRLIK. Üretim VPS'inde hiçbir değişiklik, deploy, migrasyon, restart yapılmadı; PR #1628 birleştirilmedi.
Üretim yürütmesi ayrı, açık yetkilendirme gerektirir. Ölçüm tarihi: 2026-12-03 (yalnızca okuma amaçlı anlık görüntü).

## 1. Karar özeti

**Verdict: KOŞULLU GO.** CPU, disk ve PostgreSQL bağlantı kapasitesi yeterli; **bellek (RAM/swap) tek gerçek risk**.
Aşağıdaki ön koşullar (bkz. §9) kapanmadan üretim yürütmesi önerilmez.

## 2. Ölçümler

**VPS1 (üretim, `disklinik-prod-01`)** — salt-okunur:

| Kaynak | Değer | Yorum |
|---|---|---|
| CPU | 6 vCPU (Xeon E5-2680 v4), load 0.18/0.27/0.28 (72 gün uptime) | bol boşluk |
| RAM | 7.9 GB toplam; kullanılan 3.0 GB; cache 5.2 GB; available 4.9 GB | dar |
| Swap | 2 GB, **1.7 GB dolu (%85)** | geçmişte bellek baskısı var; PSI memory şu an 0 |
| Disk | `/` 76 GB, 39 GB kullanılan, **34 GB boş** | yeterli |
| PostgreSQL (NoraMedi) | 16/main, `max_connections=100`, 20 aktif, `shared_buffers=128MB`, toplam DB 4.7 GB | |
| Süreçler (RSS) | api 907 MB, worker 514 MB, govDispatchWorker 307 MB, ~240 MB'lık idle PG backend'leri, 3 docker konteyneri (realdata/migration rehearsal, stt) | rehearsal konteynerleri kalıcı RAM yiyor mu: kontrol edilmeli |
| Dinleyen | 0.0.0.0: 2210 (ssh), 80, 443; 127.0.0.1: 5000, 5432, 55432, 6379, 8090 | |

**NoraStock staging (gerçek, `noramedi-ci`, 175 org / 225 bağlantı, 2026-12-03 anlık):**
api 89 MiB, worker 144 MiB, web 3.5 MiB, postgres 249 MiB (RSS; `shared_buffers=128MB`), DB **221 MB**, WAL 81 MB,
12 bağlantı, CPU < 1% (boşta). Rehearsal sandbox: smoke sonrası api 144, worker 104, postgres 77 MiB; yeniden başlatmada ~2.5–5 sn 502 (tek api kopyası).
NOT: gerçek yük/performans ölçümü NORASTOCK-011 staging kabulünde (henüz yapılmadı) üretilecek; aşağıdaki sayılar boşta + smoke ölçümüne dayanır,
**yük altındaki değerler tahmindir** ve staging perf sonucu geldiğinde güncellenmelidir. Sentetik yük bu iş istasyonunda/üretimde çalıştırılmadı.

## 3. İlk üretim gereksinimi (tahmin)

| Bileşen | Tipik RAM | Tavan (limit) | CPU limit |
|---|---|---|---|
| PostgreSQL (ayrı cluster) | 250–350 MB | 900 MB | slice içinde |
| api | 90–150 MB | 512 MB | 1.0 |
| worker | 100–150 MB | 384 MB | 0.5 |
| web (nginx) | 5 MB | 64 MB | 0.25 |
| **Toplam** | **~0.5–0.7 GB** | **slice MemoryMax 2.0 GB** | slice 2.5 vCPU |

Disk: imajlar ~1 GB (api 823 MB + web 77 MB), DB 0.3→~2 GB ilk yıl (append-only ledger + audit), WAL/yedek yerel repo ~3–5 GB. 34 GB boşluk yeterli;
büyüme alarmı: `/` > %75.

## 4. Mimari (bağımsızlık gereksinimleri → karşılık)

| Gereksinim | Uygulama |
|---|---|
| Ayrı dizin | `/opt/norastock/releases/<tag>` + `current` symlink; yazılabilir paylaşımlı dizin yok |
| Ayrı backend süreci / yaşam döngüsü | docker compose (api, worker, web) → `norastock-stack.service`; NoraMedi pm2'den bağımsız |
| Ayrı frontend | `norastock-web` imajı → 127.0.0.1:18080 → host nginx vhost (`nginx-stock.conf`) |
| Ayrı PostgreSQL + kimlik bilgisi | **ayrı cluster** `16/norastock`, port 5433, ayrı data dir/WAL, roller `norastock_app` (DML) / `norastock_migrator` (DDL); NoraMedi DB'sine erişim yok |
| Ayrı env/secret | `/etc/norastock/prod.env` (root:norastock 0640); hiçbir NoraMedi değeri kopyalanmaz |
| Bağımsız build/deploy/rollback | CI'da build, `docker load`, immutable tag; rollback = önceki tag (expand-only migrasyon) |
| Log/izleme | json-file (5×10 MB), `/metrics` (Bearer, nginx'te 404), `/readyz`, worker heartbeat; bkz. §7 |
| Kaynak/pool limitleri | `norastock.slice` (CPU 250%, MemoryHigh 1.7 GB / Max 2.0 GB, swap 0, OOMScoreAdjust 300), konteyner limitleri, `NS_API_DB_POOL=10`, `NS_WORKER_DB_POOL=4`, cluster `max_connections=40` |
| İç API iletişimi güvenli | PG yalnızca `127.0.0.1` + özel compose ağ geçidi (`172.30.50.1`), pg_hba yalnızca o alt ağ + scram; tüm yayınlanan portlar 127.0.0.1; PG ve api portları internete kapalı |
| Alan adı | satın alma yok; mevcut alan adından **bir alt alan adı (DNS A kaydı)** gerekli, çünkü NoraMedi `NORASTOCK_PUBLIC_URL`/`NORASTOCK_BASE_URL` değerlerini üretimde **https zorunlu kılıyor** (`server/src/services/norastock/config.ts:60`) ve NoraStock `PUBLIC_BASE_URL` localhost/http reddediyor. Kullanıcılar ayrı giriş yapmaz (imzalı launch yönlendirmesi); tarayıcı bu URL'ye ulaşabilmeli |

### Gelecekteki taşınabilirlik (yasaklar uyumu)
- Paylaşılan tablo/çapraz DB sorgusu/süreç/yazılabilir dizin: **yok** (ayrı cluster, ayrı volume'lar).
- Hardcoded localhost: **yok** — tüm host bilgileri `NS_*` ve NoraMedi'de `NORASTOCK_BASE_URL`/`NORASTOCK_PUBLIC_URL` env'inde.
- Taşıma = (1) `pg_dump`/pgBackRest restore, (2) `prod.env` içinde `NS_DB_HOST`, `PUBLIC_BASE_URL` güncelle, (3) DNS, (4) NoraMedi env `NORASTOCK_BASE_URL` değiştir. NoraMedi kodu değişmez.
- Bağımsız NoraStock müşterileri NoraMedi'ye bağımlı değildir (entegrasyon opsiyonel, `NORASTOCK_INTEGRATION_ENABLED`).

## 5. Güvenlik izolasyonu
- Ayrı DB rolü/kimlik; runtime rolünün DDL hakkı yok. Ayrı JWT/secrets-key/metrics token.
- Konteynerler: read-only root, `cap_drop ALL`, `no-new-privileges`; egress firewall (staging'deki `norastock-staging-egress-fw` ünitesinin üretim eşleniği; RFC1918/169.254/loopback engeli, yalnızca 443 + DB hedefi) — **uygulanmadan webhook özelliği açılmamalı**.
- Ortak çekirdek/disk/NIC kalır: konteyner kaçışı = ortak risk. VPS1'de at-rest şifreleme yok (bkz. VPS1 encryption durumu): NoraStock hasta-referansı pseudonymize tutar, yine de aynı diskte.
- İmzalı entegrasyon (ES256 assertion + HMAC webhook, attestation) NoraMedi anahtarlarını NoraStock'a vermez.

## 6. Yedek / PITR
- Ayrı pgBackRest **stanza `norastock`** (NoraMedi stanza'sıyla paylaşılmaz); repo1 yerel + repo2 off-host (VPS2) kalıbı aynen. WAL arşivi `archive_command` (bkz. `postgresql.norastock.conf`).
- Arşiv hatası NoraStock cluster'ının kendi `pg_wal`'ını doldurur; NoraMedi'yi etkilemez, ama disk alarmı ortaktır → stanza alarmı ayrı izlenir.
- Günlük mantıksal `deploy/backup.sh` (pg_dump, şifreli, 30 gün, off-host) ek güvence.
- **Kurtarma kanıtı üretim yetkisinden ÖNCE zorunlu:** staging'de marker tabanlı PITR + `snapshot-restore-verify.sh`; üretimde ilk yedekten sonra VPS2'de izole restore (NoraStock DB küçük: ~1–2 GB RAM yeter, NoraMedi'nin 6.9 GB /dev/shm ihtiyacı yok).
- Mevcut açık madde: NoraMedi için marker tabanlı R-031/R-032 kanıtı da henüz yok; NoraStock bunu miras almamalı.

## 7. İzleme ve alarm
Mevcut SIEM/probe (VPS1 agent → `ci` collector) kapsamına eklenecek: `norastock-stack.service`, `postgresql@16-norastock`, `/readyz` (127.0.0.1:18080), worker heartbeat, outbox dead-letter sayısı, `webhook_ssrf_blocked`, slice bellek (`memory.events` oom/high), swap kullanımı, `/` doluluk, pgBackRest `norastock` stanza `archive-push` hatası. SIEM'e kural eklemek ayrı imzalı pencere gerektirir (yalnızca `ci` penceresi var); bu belge o değişikliği yapmaz.

## 8. Hata izolasyonu
- NoraStock çökmesi/OOM: `OOMScoreAdjust=300` + slice limitleri ile önce NoraStock ölür; NoraMedi pm2/PG dokunulmaz.
- **Sınırlama:** eski envanter kodu temizlendiyse (legacy cleanup) NoraMedi envanter ekranları NoraStock'a bağlıdır; NoraStock kesintisi = envanter özelliği kesintisi (diğer modüller çalışır). Bu bağımlılık co-hosting'den değil mimariden gelir; ayrı VPS'te de aynıdır.
- Tek api kopyası: yeniden başlatmada 2.5–5 sn 502 (ölçüldü). Yük dengeleme/ikinci kopya ileri iş.
- Ortak arıza noktaları (VPS çökmesi, disk dolması, ağ): izolasyon yok; azaltma = disk alarmı, ayrı yedek repo, ileride ayrı VPS.

## 9. Üretim yürütmesi için ön koşullar (hepsi karşılanmalı, ayrı yetki gerekir)
1. **Bellek:** (a) kullanılmayan rehearsal konteynerleri (`noramedi-realdata-rehearsal`, `noramedi-migration-rehearsal`) sahibin onayıyla durdurulmalı **veya** (b) RAM 16 GB'a yükseltilmeli; swap kullanımı < %50'ye inmeli (şu an %85). Aksi halde NoraStock'un ~0.6 GB'ı swap thrash riskini artırır. Öneri: (b).
2. Staging perf (NORASTOCK-011) sonucu: p95 ve RSS yük altında bu belgenin §3 tahminini doğrulamalı.
3. Alt alan adı DNS kaydı + sertifika (Let's Encrypt) + `NORASTOCK_BASE_URL` stratejisi sahibi onayı.
4. pgBackRest `norastock` stanza + ilk full + izole PITR restore kanıtı.
5. Egress firewall üretim eşleniği hazır ve test edilmiş.
6. Konsolide NoraMedi dağıtımı **STAGING ORDER**'ına uymalı: önce NoraStock, import `--apply`, `NORASTOCK_WEBHOOK_SECRET`, cutover evidence kaydı, sonra NoraMedi; aksi halde başlangıç reddedilir (`norastock-011-state`).
7. Sahip yetkisi (açık, yazılı): "NoraStock üretim co-hosting yürüt".

## 10. Runbook (YÜRÜTÜLMEDİ — yalnızca onaydan sonra)

**A. Hazırlık (üretim VPS'ine dokunmayan, çevrimdışı):** imajları CI'da build et, digest kaydet, `docker save | gzip` + sha256; `prod.env` değerlerini sahibin güvenli kanalında üret.

**B. Kurulum (VPS1, değişiklik penceresi, ön yedek):**
1. Disk/RAM/swap kontrolü (§9.1 kapalı mı). Rollback noktası: `systemctl is-active` snapshot, `nginx -t`, mevcut pgBackRest info.
2. `pg_createcluster 16 norastock --port 5433 ...`; `postgresql.norastock.conf` + pg_hba; roller/DB; `systemctl enable --now postgresql@16-norastock`. NoraMedi cluster'ına `reload` yapılmaz.
3. `norastock.slice` + ünite dosyaları → `daemon-reload` (docker ve NoraMedi servisleri yeniden başlatılmaz; `docker.service` restart ETME).
4. pgBackRest stanza oluştur, `check`, ilk full, off-host kopya doğrula.
5. İmajları `docker load`, digest doğrula, `/opt/norastock/releases/<tag>`, `current` symlink.
6. nginx vhost dosyasını ekle, `nginx -t`, **reload** (restart değil); sertifika; ufw'ye 5433/18080 için dış kural EKLEME (zaten yalnızca 127.0.0.1/özel ağ).
7. `systemctl enable --now norastock-stack`; migrate başarılı olmalı; `/readyz`, `deploy/smoke.sh`; ilk platform admin yalnız sahibin onayladığı girdiyle.
8. NoraMedi tarafı (ayrı yetki): `NORASTOCK_*` env, STAGING ORDER adımları, flag açma — kademeli, tek klinik pilot.

**C. Doğrulama:** smoke, RSS/slice `memory.events`, PG bağlantı sayısı (cluster ≤ 40), NoraMedi api/worker p95 ve swap'ın artmadığı (öncesi/sonrası 24 sa), outbox/dead-letter.

**D. Rollback:**
- Uygulama: `NORASTOCK_IMAGE_TAG=<önceki>` + `systemctl restart norastock-stack` (expand-only migrasyonda).
- Contract migrasyonu: stack durdur → `backup-restore.md` ile yeni DB'ye restore → eski tag.
- Tam geri çekme: `systemctl disable --now norastock-stack postgresql@16-norastock`, vhost kaldır + `nginx -t` + reload; NoraMedi `NORASTOCK_INTEGRATION_ENABLED=false` (NoraMedi'nin cutover sonrası geri dönüş sınırı için ilgili cutover runbook'u geçerlidir; veri geri dönüşü orada tanımlı).
- Hiçbir adım NoraMedi DB'sini, yedeklerini ve VEM demo DB/konteynerini (`vem-final-pg`) değiştirmez.

**E. Taşıma (ayrı VPS):** bkz. §4 "Gelecekteki taşınabilirlik".

## 11. Açık sahip kararları
1. RAM yükseltme (16 GB) mi, rehearsal konteynerlerini durdurma mı?
2. Alt alan adı adı ve DNS yetkisi.
3. Ayrı PG cluster (önerilen) vs. mevcut cluster'da ayrı veritabanı (daha az RAM, ama PITR/arıza izolasyonu zayıf; bu belge önermez).
4. Üretim yürütme yetkisi ve değişiklik penceresi.
