# NoraStock — Üretimde NoraMedi VPS'inde birlikte barındırma (co-hosting): fizibilite ve runbook

Durum: HAZIRLIK. Üretim VPS'inde hiçbir değişiklik, deploy, migrasyon, restart yapılmadı; PR #1628 birleştirilmedi.
Üretim yürütmesi ayrı, açık yetkilendirme gerektirir. Ölçüm tarihi: 2026-12-03 (yalnızca okuma amaçlı anlık görüntü).

## 1. Karar özeti

**Verdict: KOŞULLU GO — 8 GB koşullarla yeterli; 16 GB yükseltme ön koşul DEĞİL.** CPU, disk ve PostgreSQL bağlantı kapasitesi yeterli.
Salt-okunur kanıt (ayrıntı: [prod-capacity-evidence-2026-12-03.md](./prod-capacity-evidence-2026-12-03.md)): swap doluluğu **soğuk sayfa**,
aktif baskı değil (si/so = 0, pswpin/pswpout 65 sn'de değişmedi, PSI memory ~0, 60 günde OOM yok); swap'ın 1.16 GB'ı boştaki
`noramedi-stt` konteynerine ait. 9 günlük sar geçmişinde en düşük MemAvailable 4.71 GB, en yüksek yük 0.97/6 vCPU.
Koşullar §9'dadır; 16 GB'a geçiş yalnız §9.1 tetikleyicileri gerçekleşirse önerilir.

## 2. Ölçümler

**VPS1 (üretim, `disklinik-prod-01`)** — salt-okunur:

| Kaynak | Değer | Yorum |
|---|---|---|
| CPU | 6 vCPU (Xeon E5-2680 v4), load 0.18/0.27/0.28 (72 gün uptime) | bol boşluk |
| RAM | 7.9 GB toplam; kullanılan 3.0 GB; cache 5.2 GB; available 4.9 GB | dar |
| Swap | 2 GB, **1.7–1.85 GB dolu (%85–92)** | soğuk sayfa: si/so 0, PSI ~0, OOM yok; 1.16 GB `noramedi-stt`, ~0.39 GB node |
| Disk | `/` 76 GB, 39 GB kullanılan, **34 GB boş** | yeterli |
| PostgreSQL (NoraMedi) | 16/main, `max_connections=100`, 20 aktif, `shared_buffers=128MB`, toplam DB 4.7 GB | |
| Süreçler (RSS) | api 907 MB, worker 514 MB, govDispatchWorker 307 MB, ~240 MB'lık idle PG backend'leri, 3 docker konteyneri (realdata/migration rehearsal, stt) | rehearsal konteynerleri 7–10 MiB RAM (RAM kazancı yok; ~2.2 GB disk) |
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
| proxy (özel mTLS nginx; üretimde `web` YOK) | 5–8 MB | 64 MB | 0.25 |
| **Toplam** | **~0.5–0.7 GB** | **slice MemoryMax 2.0 GB** | slice 2.5 vCPU |

Disk: imajlar ~0.9 GB (api 823 MB + proxy 74 MB), DB 0.3→~2 GB ilk yıl (append-only ledger + audit), WAL/yedek yerel repo ~3–5 GB. 34 GB boşluk yeterli;
büyüme alarmı: `/` > %75.

## 4. Mimari (bağımsızlık gereksinimleri → karşılık)

| Gereksinim | Uygulama |
|---|---|
| Ayrı dizin | `/opt/norastock/releases/<tag>` + `current` symlink; yazılabilir paylaşımlı dizin yok |
| Ayrı backend süreci / yaşam döngüsü | docker compose (migrate, api, worker, özel mTLS proxy) → `norastock-stack.service`; NoraMedi pm2'den bağımsız |
| Frontend | **Üretimde çalıştırılmaz** (bağımsız `web` servisi üretim compose dosyasında yok); yalnızca staging/ürün kabulünde (`compose.staging.yml`). Bkz. §4A |
| Ayrı PostgreSQL + kimlik bilgisi | **ayrı cluster** `16/norastock`, port 5433, ayrı data dir/WAL, roller `norastock_app` (DML) / `norastock_migrator` (DDL); NoraMedi DB'sine erişim yok |
| Ayrı env/secret | `/etc/norastock/prod.env` (root:norastock 0640); hiçbir NoraMedi değeri kopyalanmaz |
| Bağımsız build/deploy/rollback | CI'da build, `docker load`, immutable tag; rollback = önceki tag (expand-only migrasyon) |
| Log/izleme | json-file (5×10 MB), `/metrics` (Bearer, nginx'te 404), `/readyz`, worker heartbeat; bkz. §7 |
| Kaynak/pool limitleri | `norastock.slice` (CPU 250%, MemoryHigh 1.8 GB / Max 2.0 GB, swap 0, OOMScoreAdjust 300), konteyner limitleri, `NS_API_DB_POOL=10` / `NS_WORKER_DB_POOL=4` (uygulamada `DB_POOL_MAX`; URL'deki `connection_limit` **dikkate alınmaz**), cluster `max_connections=30`. Bkz. §4C |
| İç API iletişimi güvenli | PG yalnızca `127.0.0.1` + özel compose ağ geçidi (`172.30.50.1`), pg_hba yalnızca o alt ağ + scram; yayınlanan tek port `127.0.0.1:18443` (mTLS proxy); PG ve api internete kapalı |
| Alan adı | **Alan adı/alt alan adı ve genel DNS kaydı GEREKMEZ.** NoraStock internetten erişilebilir değildir; NoraMedi ona `https://stock.noramedi.internal:18443` ile ulaşır (`.internal` ICANN-rezerve, genel DNS'te asla yok; host `/etc/hosts` ile 127.0.0.1'e sabitlenir). Sertifika özel NoraStock iç CA'sından gelir (Let's Encrypt yok). Bkz. §4A-B |

Durum etiketleri (aşağıdaki her madde için): **[G]** gözden geçirildi (yalnızca okuma/tasarım), **[Y]** yerelde doğrulandı (izole Docker testi, `deploy/prod-cohost/test/RESULTS-2026-12-03.md`), **[S]** staging'de yürütüldü, **[P]** üretimde doğrulandı. Bu belge yazıldığında hiçbir madde [S] veya [P] değildir.

## 4A. Topoloji: yalnızca özel (private-only) profil

- NoraStock **internetten erişilemez**: genel nginx vhost'u yok, genel port yok, üretimde bağımsız frontend yok (`nginx-stock.conf` ve `web` servisi üretim profilinden silindi). Bağımsız web yalnızca `compose.staging.yml`'de (staging/ürün kabulü) kalır; üretim dışı bir örneğe gerekirse SSH tüneli ile bağlanılır. **[Y]** (compose servisleri = `api migrate proxy worker`)
- NoraMedi (host üzerinde pm2 süreci) NoraStock'a `https://stock.noramedi.internal:18443` ile gider. Yayınlanan tek port `127.0.0.1:18443`'tür (adres açıkça 127.0.0.1 verilir; Docker `[::]` üzerinde yayınlamaz). **[Y]** (`docker port` ve `netstat -ano`: yalnızca `127.0.0.1:18443`)
- Proxy (`nginxinc/nginx-unprivileged:1.27-alpine`, read-only, cap_drop ALL) TLS'i sonlandırır, **istemci sertifikası zorunludur** (`ssl_verify_client on`, `ssl_verify_depth 1`, güven çıpası = iç CA) ve `api:4100`'e iletir; `TRUST_PROXY_HOPS=1`. Yalnızca NoraMedi'nin kullandığı yollar yönlendirilir: `/healthz`, `/readyz`, `/api/integration/v1/*`, BFF önekleri `/api/v1/{inventory,inventory-analytics,inventory-reports,inventory-units,purchase-invoices,suppliers}`; geri kalan her şey (SPA, `/metrics`, `/api/v1/auth/*`, davetiyeler, admin yolları) **404**. **[Y]** (a: geçerli sertifika `/readyz` 200; b: sertifikasız reddedildi; c: yanlış CA doğrulama hatası; yabancı CA/serverAuth-only sertifika reddedildi; d: `/`, `/metrics`, `/api/v1/auth/*` 404; f: geçersiz assertion 401, BFF yolu Bearer'sız 401)
- Birincil güvenlik sınırı uygulama düzeyindeki ES256 assertion'lardır; mTLS, yerel yetkisiz süreçlere karşı derinlemesine savunmadır (hosttaki herhangi bir süreç 127.0.0.1:18443'e ulaşabilir, istemci anahtarı olmadan konuşamaz). **[G]**
- `PUBLIC_BASE_URL`/`WEB_ORIGIN` = `https://stock.noramedi.internal` yalnızca **etikettir** (`config.ts` üretimde https + loopback olmayan değer ister). Bu değerden üretilen bağlantılar (`/launch?code=`, davetiye, e-posta doğrulama, parola sıfırlama: `integration/launch.ts`, `platform/auth.ts`, `platform/invitations.ts`) entegre kullanıcılar tarafından kullanılmaz: NoraMedi `NORASTOCK_BROWSER_LAUNCH=disabled` ile launch'ı kapatır, kullanıcılar yalnızca NoraMedi BFF'ini kullanır, giriş/davet/sıfırlama yolları proxy'de 404'tür. `ALLOW_SELF_SIGNUP=false` sabit. E-posta: üretim SMTP ister; korunur, çıkış yalnızca SMTP sağlayıcısı IP'lerine açıktır (§5). **[G]/[Y]** (api/worker bu yapılandırmayla başlar)
- NoraMedi tarafı (NoraMedi commit `0ea0d8292`'de uygulandı, burada yalnızca belgelenir): `NORASTOCK_BASE_URL=https://stock.noramedi.internal:18443`, `NORASTOCK_TLS_CA_FILE`, `NORASTOCK_TLS_CLIENT_CERT_FILE`, `NORASTOCK_TLS_CLIENT_KEY_FILE` (CA yalnızca NoraStock istemcisine sabitlenir, süreç genelinde değil), `NORASTOCK_BROWSER_LAUNCH=disabled` (`NORASTOCK_PUBLIC_URL` atlanabilir). Hosta `127.0.0.1 stock.noramedi.internal` satırı eklenir (`/etc/hosts`). **[G]**

## 4B. Ana makine adı ve TLS (özel iç CA)

- `deploy/prod-cohost/internal-ca.sh`: `init`, `issue-server <host>` (SAN `DNS:stock.noramedi.internal`, 397 gün, serverAuth), `issue-client <ad>` (clientAuth, üretimde `noramedi-integration`). **İmzalama komutları AÇIK bir CA dizini ister (`--ca-dir DIR` veya `NS_CA_DIR`); varsayılan yoktur ve `/opt/norastock` ile `/etc/norastock` altındaki dizin reddedilir (F4).** `verify [--ca-bundle F] [--server-cert F] [--client-cert F] [--client-ca F]` artık **dağıtılmış** dosyaları denetler (varsayılanlar runbook'un kurduğu yollar: `/etc/norastock/tls/{ca.crt,server.crt}`, `/etc/noramedi/norastock-tls/{cert.pem,ca.crt}`): CA paketine zincir + amaç + SAN; süresi dolmuş → FAIL, < 30 gün → WARN (ikisi de çıkış kodu 1, unit FAILED) (F3). `ca.key` gerekmez, anahtar okunmaz/yazdırılmaz. Yalnızca openssl. **[Y]**
- Dağıtım: sunucu sertifikası/anahtarı → `/etc/norastock/tls/server.{crt,key}` (anahtar sahibi **uid 101** = `nginx-unprivileged`, doğrulandı: `uid=101(nginx)`, mod 0400), `ca.crt` aynı dizine; CA sertifikası + istemci sertifikası/anahtarı → `/etc/noramedi/norastock-tls/` (`root:<noramedi çalıştırma kullanıcısı>` 0640). **CA anahtarı saklama (F4):** `ca.key` YALNIZCA imzalama makinesinde (operatör iş istasyonu veya şifreli çıkarılabilir ortam; uygulama hostunun DIŞINDA) bulunur ve uygulama hostuna ASLA kopyalanmaz; hostta CA dizini yoktur (haftalık verify yalnızca `ca.crt` + dağıtılmış sertifikaları okur). Yedek: en az iki şifreli çevrimdışı kopya, farklı fiziksel yerlerde; parola iki kişi arasında bölünür; her imzalama işlemi kayda geçirilir. Yaprak yenileme ve CA döndürme imzalama makinesinde `--ca-dir` ile yapılır (CA döndürmede ikinci bir dizin); hosta yalnızca `ca.crt` ve yaprak sertifika/anahtar taşınır, ardından `docker compose ... exec -T proxy nginx -s reload`. **[G]**
- Süre takibi: `norastock-tls-verify.timer` (haftalık) `internal-ca.sh verify` çalıştırır (dağıtılmış sunucu/istemci sertifikası + CA paketi); süresi dolmuş veya < 30 gün kalmış → unit FAILED → mevcut probe/SIEM unit durumu kontrolü yakalar. **[Y]** (izole sandbox'ta süresi dolmuş/yakın sertifika işaretlendi)
- Rotasyon: yaprak sertifikalar ≤ 397 günde bir yeniden üretilir (`issue-*`), dağıtılır, `docker compose restart proxy` ve NoraMedi pm2 reload. Kök CA için yeni CA üretilir, iki `ca.crt` birleştirilip her iki tarafa dağıtılır, yaprak sertifikalar yenilenir, eski CA kaldırılır. **[G]**

## 4C. Kaynak yalıtımı ve yeniden başlatma koruması

- `cgroup_parent: norastock.slice` + docker **systemd cgroup sürücüsü** ⇒ konteyner kapsamları (`docker-<id>.scope`) slice'ın altına yerleşir ve slice `MemoryMax`'ına dahil olur. PG ünitesi `Slice=norastock.slice` drop-in'i ile aynı slice'a girer: slice limiti konteynerler + PG toplamıdır. cgroupfs sürücüsünde bu **çalışmaz** (konteyner slice'ın dışında kalır); kurulumda doğrula: `docker info | grep 'Cgroup Driver'` = systemd, `systemd-cgls -u norastock.slice`, `cat /sys/fs/cgroup/norastock.slice/memory.max`. **[G]** (yerel Docker Desktop cgroupfs kullanır; yalnızca `CgroupParent` değerinin konteynere yazıldığı doğrulandı **[Y]**, slice etkisi doğrulanmadı)
- Bütçe (limitler, tipik kullanım ~0.5-0.7 GB): kararlı durum PG 900 + api 512 + worker 384 + proxy 64 = **1860 ≤ MemoryMax 2000**. `migrate` (512, geçici) eski planda 2372'ye çıkıp OOM'a yol açabiliyordu; çözüm: `norastock-stack.service` `ExecStartPre` ile api/worker'ı durdurur, yükseltme/rollback yalnızca `systemctl restart norastock-stack` ile yapılır → migrate'in olduğu anda PG 900 + migrate 512 + proxy 64 = 1476. Slice `MemoryHigh` 1800M. **[G]**
- PG bellek üst sınırı (`postgresql.norastock.conf`): shared_buffers 128 + wal_buffers 4 + 30 bağlantı × ~6 + work_mem 4MB × 2 düğüm × 30 + autovacuum 3 × 32 + bakım 32 ≈ **680 MB < 900 MB** (`MemoryMax`; `MemoryHigh` 800M). **[G]**
- Yeniden başlatma ve çökme kurtarma (F1): tüm servislerde (api/worker/proxy/migrate) **`restart: "no"`**. Nedeni: dockerd, daemon başlangıcında `on-failure`/`always`/`unless-stopped` konteynerlerini güvenlik duvarından önce/duvarsız geri yükler (izole sandbox'ta yeniden üretildi; duvar başarısız olsa bile api/worker çalışıyordu). Böylece dockerd NoraStock konteynerini kendi başına ASLA başlatmaz; yalnızca `norastock-stack.service` başlatır. Çökme kurtarma systemd'dedir: `norastock-stack-watchdog.timer` (açılıştan 2 dk sonra, sonra her 60 sn) `norastock-stack-watchdog.service`'i çalıştırır; **kurtarma yalnızca `norastock-egress-fw.service` VE `norastock-stack.service` aktifken** (betik içinde denetlenir; `ExecCondition=` kaldırıldı çünkü güvenlik ağı da çalışmalı, bkz. §5C) `stack-watchdog.sh` eksik api/worker/proxy'yi `docker compose up -d --no-build --no-recreate --no-deps` ile kaldırır (migrate'e asla dokunmaz; duvar aktif değilse hiçbir şey başlatmaz). Fırtına sınırı betikte: 15 dk'da en çok 5 kurtarma, aşılırsa unit FAILED (görünür) ve işlem yapılmaz; her kurtarma journal'a (`norastock-watchdog`) yazılır. Stack/network/fw ünitelerinde `StartLimitIntervalSec=600`, `StartLimitBurst=5`. `stop_grace_period`: api 30s, worker 45s, proxy 10s. `on-failure`/`always`/`unless-stopped` ASLA kullanılmamalı. **[Y]**
- Gerçek ortam değişken adları (kod okunarak): havuz `DB_POOL_MAX` (hem api hem worker, `config.ts`/`db.ts`); `connection_limit=` URL parametresi kullanılan `pg` sürücü adaptöründe etkisizdir; worker eşzamanlılık ayarı yoktur. Düzeltme sonrası testte worker 4, api ≤ 10 bağlantı açtı. **[Y]**
- PostgreSQL `archive_timeout=300` boşta bile her 5 dk'da 16 MB'lık segment (~4.6 GB/gün) arşivletir; **900 s** seçildi (RPO ≤ 15 dk, ~1.5 GB/gün ham, pgBackRest sıkıştırır); ayrıca `wal_compression=on`, `min_wal_size=256MB`, `max_wal_size=1GB`, `max_slot_wal_keep_size=2GB`, `superuser_reserved_connections=3`. İsteğe bağlı: `pg_createcluster ... -- --wal-segsize=4` (4× küçük segment). Arşiv komutu başarısız olursa `pg_wal` diski doldurur — `archive-push` alarmı zorunlu (§7). **[G]**
- Başlatma sırası: `norastock-network.service` (sabit alt ağ + köprü adı `br-norastock` ile harici docker ağı) → `postgresql@16-norastock` (ağ geçidi IP'sine bağlanır, Requires/After) → `norastock-stack.service`. **[G]**

### Gelecekteki taşınabilirlik (yasaklar uyumu)
- Paylaşılan tablo/çapraz DB sorgusu/süreç/yazılabilir dizin: **yok** (ayrı cluster, ayrı volume'lar).
- Hardcoded localhost: **yok** — tüm host bilgileri `NS_*` ve NoraMedi'de `NORASTOCK_BASE_URL`/`NORASTOCK_PUBLIC_URL` env'inde.
- Taşıma = (1) `pg_dump`/pgBackRest restore, (2) `prod.env` içinde `NS_DB_HOST` güncelle, (3) NoraMedi `/etc/hosts` girdisini/`NORASTOCK_BASE_URL`'i yeni adrese çevir (DNS yok; sertifika SAN'ı aynı kalır), (4) iç CA ile sunucu sertifikasını yeniden dağıt. NoraMedi kodu değişmez.
- Bağımsız NoraStock müşterileri NoraMedi'ye bağımlı değildir (entegrasyon opsiyonel, `NORASTOCK_INTEGRATION_ENABLED`).

## 5. Güvenlik izolasyonu
- Ayrı DB rolü/kimlik; runtime rolünün DDL hakkı yok. Ayrı JWT/secrets-key/metrics token.
- Konteynerler: read-only root, `cap_drop ALL`, `no-new-privileges`; egress firewall (aşağıdaki §5A) — **uygulanmadan webhook özelliği açılmamalı**.

### 5A. Güvenlik duvarı ve çıkış (egress) kısıtı

- Çalışma zamanı hedefleri: PostgreSQL (`ağ geçidi:5433`), NoraMedi webhook uç noktası = NoraMedi'nin **mevcut genel https URL'si** (VPS'in kendi genel IP'sine :443 hairpin), SMTP sağlayıcısı (587/465), DNS. SSRF politikası **değişmez**: `egressPolicy.ts`/`safeOutbound.ts` — https için varsayılan port 443 her zaman izinli (`port !== defaultPort` kontrolü), hedef genel (public) IP olmalı; VPS'in genel IP'si bu şartı sağlar (özel/loopback adres reddedilir, bu yüzden webhook URL'si `.internal` olamaz, genel URL olmalıdır). **[G]**
- `deploy/prod-cohost/egress-fw.sh` (`--dry-run | --apply | --remove`, parametreler `/etc/norastock/prod.env`'den: `NS_NET_SUBNET`, `NS_BRIDGE`, `NS_DB_HOST/PORT`, `NS_NORAMEDI_PUBLIC_IP`, `NS_SMTP_IPS`, `SMTP_PORT`, `NS_DNS_RESOLVERS`; yalnızca bu anahtarlar okunur, parola yazdırılmaz) + `norastock-egress-fw.service`. İki zincir: `NORASTOCK-EGRESS`/`-EGRESS-IN` (DOCKER-USER, FORWARD yolu: internete çıkış / köprüye giriş) ve `NORASTOCK-INPUT` (INPUT; konteynerden **hostun kendisine** giden trafik: ağ geçidindeki PostgreSQL ve hostun kendi genel IP'sine hairpin; çünkü bu trafik FORWARD'dan geçmez, DOCKER-USER onu görmez). Kural: established kabul, köprü içi kabul, izinli hedefler kabul, kalan her şey LOG (`5/dk`) + DROP; idempotent (jump'lar silinip zincirler yeniden kurulur). **[Y]** yalnızca `bash -n` ve `--dry-run` (32 `iptables` komutu üretildi, parola sızmadı); **hiçbir güvenlik duvarına uygulanmadı, iptables davranışı doğrulanmadı.** shellcheck bu istasyonda yok (çalıştırılmadı).
- Docker ve ufw: Docker'ın yayınladığı portlar ufw `INPUT` kurallarını **atlar** (nat PREROUTING + FORWARD). Azaltma: (1) tüm yayınlar 127.0.0.1'e bağlıdır, (2) DOCKER-USER kuralları, (3) ufw'ye 18443/5433 için dış kural eklenmez. Kurulumdan sonra doğrulama komutları: `ss -tlnp | grep -E '18443|5433'` (yalnızca 127.0.0.1 [ve 5433'te ağ geçidi]), `iptables -S DOCKER`, `iptables -S DOCKER-USER`, `iptables -S NORASTOCK-EGRESS`, `iptables -S NORASTOCK-INPUT`, `ip6tables -S` (köprüden v6 yok), ve **dışarıdaki bir makineden** `nc -vz <genel-ip> 18443` ve `nc -vz <genel-ip> 5433` — ikisi de başarısız olmalı. **[G]** (üretimde çalıştırılmadı)
- Ortak çekirdek/disk/NIC kalır: konteyner kaçışı = ortak risk. VPS1'de at-rest şifreleme yok (bkz. VPS1 encryption durumu): NoraStock hasta-referansı pseudonymize tutar, yine de aynı diskte.
- İmzalı entegrasyon (ES256 assertion + HMAC webhook, attestation) NoraMedi anahtarlarını NoraStock'a vermez.

### 5C. docker yeniden başlatma / konteyner yeniden oluşturma / duvar ünitesi hatası (NORASTOCK-011, 2026-12-05)

Ayrıntılı kanıt, ayrım (izolasyonda doğrulandı / yalnız analiz / gerçek host gerekir) ve **üretim yürütme kapısı**: `firewall-restart-persistence-011.md` (operatör arşivi). Özet:
- Kurallar çekirdekte yaşar ve köprüyü ADIYLA eşler; `systemctl restart docker` ve `compose up -d --force-recreate` onları silmez (dockerd yalnızca KENDİ zincirlerini yeniden kurar, var olan `DOCKER-USER`'a dokunmaz; sandbox docker.io 29.1'de doğrulandı, VPS1 Docker 29.8.1'de gerçek hostta doğrulanmalı).
- Boşluk: kuralları üçüncü bir araç (ufw/netfilter-persistent reload, `iptables -F`, firewalld reload, nft flush) silerse ya da öne bir ACCEPT eklerse, `norastock-egress-fw` ünitesi "active (exited)" görünür ve eski tasarımda stack/watchdog kısıtsız çalışmaya devam ederdi (fail-open). Düzeltme: `egress-fw.sh --check` (salt-okunur, çekirdek kural kümesini ve jump SIRASINI doğrular) / `--ensure` (eksikse yeniden uygular); `norastock-stack.service` ilk `ExecStartPre` olarak `--check` çalıştırır (eksik kural = konteyner başlamaz); `norastock-egress-fw.service` `PartOf=docker.service` + `WantedBy=docker.service` alır (docker yeniden başlayınca kurallar docker'dan ÖNCE yeniden doğrulanır/uygulanır; PartOf bir başlatma bağımlılığı değildir, döngü üretmez, duvar hatası docker'ı engellemez); `stack-watchdog.sh` her 60 sn kuralları denetler: eksikse bir kez yeniden uygular, olmazsa (veya duvar ünitesi aktif değilse) çalışan tüm norastock konteynerlerini DURDURUR ve unit FAILED olur.
- Etki: `systemctl restart docker` `norastock-network` → `postgresql@16-norastock` → `norastock-stack` zincirini de yeniden başlatır (Requires); pencere planına yazılmalıdır.

### 5B. Bağımsız güvenlik incelemesi düzeltmeleri (2026-12-03)

- **Güvenlik duvarı fail-closed [G/Y-kısmi]:** `norastock-stack.service` artık `Requires=` + `BindsTo=` + `After=` `norastock-egress-fw.service` kullanır (eskiden `Wants=`: duvar kurulamazsa stack kısıtsız başlardı). Güvenlik duvarı ünitesinde **`ExecStop` yok**: ünite/docker durdurulunca ya da yeniden başlatılınca kısıtlar kalkmaz; kaldırma yalnızca **elle** `egress-fw.sh --remove` (runbook; v6 kuralını da siler). `--apply` zincirleri tek `iptables-restore --noflush` işleminde kurar, `jump`'ları **en son** ekler; hata olursa o çalıştırmada eklenen jump'ları geri alır ve sıfır olmayan kodla çıkar. Yalnızca `bash -n` + `--dry-run` doğrulandı; gerçek iptables davranışı (özellikle `iptables-restore --noflush` ile bildirilen zincirin sıfırlanması) staging'de doğrulanmalı.
- **Açılış sırası ve dockerd yarışı (F1) [Y]:** `norastock-egress-fw.service` artık `Before=docker.service` ile docker'dan ÖNCE çalışır (`egress-fw.sh` yoksa `DOCKER-USER` zincirini kendisi oluşturur; dockerd var olan zinciri korur ve kullanır, sandbox'ta doğrulandı); bu ünitede docker/network için `Requires=`/`After=`/`PartOf=` yoktur (network ünitesi docker'ı gerektirdiğinden aksi döngü olurdu; kurallar köprüyü ADIYLA eşler, köprünün var olması gerekmez). Zincir: güvenlik duvarı → docker → `norastock-network` → `postgresql@16-norastock` → `norastock-stack` (Requires+BindsTo+After duvar) → (timer) `norastock-stack-watchdog`. Ek olarak konteynerler `restart: "no"` olduğundan dockerd hiçbirini kendi başına başlatmaz (savunma derinliği). [Güncelleme, bkz. §5C: artık `PartOf=docker.service` vardır ve docker yeniden başlayınca duvar ünitesi de yeniden çalışır.] Eski not: docker yeniden başlayınca duvar ünitesi yeniden çalışmaz (PartOf yok) ama kurallar kalır (ExecStop yok); stack ünitesi `Requires=docker` nedeniyle yeniden başlar. Açılış provası (G8) hâlâ gerçek VPS'te/staging'de zorunludur: `docker ps -a` ve `systemctl is-active norastock-egress-fw` kontrolü; negatif test: `NS_NORAMEDI_PUBLIC_IP` bozuk → yeniden başlat → ÇALIŞAN NoraStock konteyneri OLMAMALI ve watchdog hiçbir şey yapmamalı.
- **prod.env okuma [Y]:** `EnvironmentFile=` değer sonundaki `# yorum`u değere katar (`docker network create` çöp köprü adı alırdı). `prod.env.example`'da satır sonu yorum yok (yorumlar üstte ayrı satırda); `norastock-network.service` artık `network-up.sh` çağırır, o da `egress-fw.sh` ile **aynı ortak ayrıştırıcıyı** (`lib-env.sh`, `ns_getv`) kullanır. Test: örnek dosya ayrıştırılır, hiçbir değerde `#` veya baş/son boşluk yok.
- **FORWARD girişi [G]:** `NORASTOCK-EGRESS-IN` içindeki `--dport 8443 ACCEPT` kaldırıldı (kaynak/arayüz kısıtsız olduğundan genel arayüzden doğrudan `172.30.50.x:8443`'e yönlendirilen paketler Docker'ın doğrudan-yönlendirme DROP'unu atlatabilirdi). Proxy'ye erişim loopback yayını üzerindendir (yerel üretilen trafik, FORWARD değil); yalnızca ESTABLISHED/RELATED + köprü içi kalır. VPS1 Docker 29.8.1 (>= 28, loopback-yayınlı doğrudan-yönlendirme sertleştirmesi mevcut; salt-okunur kapasite kanıtı).
- **nginx yol normalizasyonu [Y]:** allowlist normalize edilmiş `$uri`'yi eşler ama `proxy_pass` ham URI'yi gönderir; bu yüzden ham yolda (sorgu dizesi hariç) `/.`, `%2e`/`%2f`/`%5c`, `//`, `\` içeren her istek 400. Test: `/api/v1/organizations/../inventory`, `%2e%2e`, `//`, `%2f`, `%5c`, `/./` -> 400; sorgu dizesindeki `//` serbest.
- **İstemci kimliği sabitlemesi [Y]:** `$ssl_client_s_dn` içinde `CN=noramedi-integration` yoksa 403 (aynı CA'dan geçerli ama başka CN'li sertifika da 403; testte doğrulandı). **İptal (revocation) = CA rotasyonu** (CRL/OCSP yok): istemci anahtarı sızarsa yeni CA üretilir, iki taraf yeniden dağıtılır (bkz. §4B rotasyon).
- **Proxy belleği [Y]:** `proxy_request_buffering off; proxy_max_temp_file_size 0;` — 64M limit içindeki 32m tmpfs geçici dosyalarla tükenemez.
- **Çalışma rolü yetkisi [Y]:** varsayılan yetkiler `norastock_app`'e `_prisma_migrations` üzerinde de DML verir. `postgres-post-migrate.sql` (idempotent; `REVOKE INSERT, UPDATE, DELETE, TRUNCATE`, `GRANT SELECT`) her başlatmada `norastock-stack.service` `ExecStartPost` ile postgres (peer) olarak çalışır (dosya postgres tarafından okunabilir olmalı). Testte: migrate sonrası uygulandı, `/readyz` 200 (yalnızca SELECT ile), app rolü INSERT/UPDATE/DELETE reddedildi, ikinci çalıştırma sorunsuz. Operatör adımı: ilk kurulumda migrate sonrası bir kez elle de çalıştırılabilir.
- **Doğrulama listesine ek (üretim öncesi operatör, [P] değil):** hairpin trafiği NoraMedi'nin host nginx'ine `172.30.50.x` kaynağından gelir. Hiçbir NoraMedi vhost/location'ının özel kaynaklara güvenmediği (`real_ip`/`set_real_ip_from`, `allow` listeleri, rate-limit muafiyetleri) üretimden önce onaylanmalıdır.
- **Girdi doğrulaması [Y]:** `egress-fw.sh` `NS_NORAMEDI_PUBLIC_IP`, `NS_DB_HOST` ve `NS_SMTP_IPS`/`NS_DNS_RESOLVERS` listelerini tam IPv4 (CIDR yok, oktet ≤ 255) olarak, `NS_BRIDGE`'i `^[a-z0-9-]{1,15}$` olarak (`+` reddedilir) doğrular; kurallar `/32` ile yazılır.

## 6. Yedek / PITR
- Ayrı pgBackRest **stanza `norastock`** (NoraMedi stanza'sıyla paylaşılmaz); repo1 yerel + repo2 off-host (VPS2) kalıbı aynen. WAL arşivi `archive_command` (bkz. `postgresql.norastock.conf`).
- Arşiv hatası NoraStock cluster'ının kendi `pg_wal`'ını doldurur; NoraMedi'yi etkilemez, ama disk alarmı ortaktır → stanza alarmı ayrı izlenir.
- Günlük mantıksal `deploy/backup.sh` (pg_dump, şifreli, 30 gün, off-host) ek güvence.
- **Kurtarma kanıtı üretim yetkisinden ÖNCE zorunlu:** staging'de marker tabanlı PITR + `snapshot-restore-verify.sh`; üretimde ilk yedekten sonra VPS2'de izole restore (NoraStock DB küçük: ~1–2 GB RAM yeter, NoraMedi'nin 6.9 GB /dev/shm ihtiyacı yok).
- Mevcut açık madde: NoraMedi için marker tabanlı R-031/R-032 kanıtı da henüz yok; NoraStock bunu miras almamalı.

## 7. İzleme ve alarm
Mevcut SIEM/probe (VPS1 agent → `ci` collector) kapsamına eklenecek: `norastock-stack.service`, `postgresql@16-norastock`, `/readyz` (mTLS ile `https://stock.noramedi.internal:18443`), `norastock-tls-verify` / `norastock-egress-fw` / `norastock-network` unit durumları, `NORASTOCK-*-DROP` log satırları, worker heartbeat, outbox dead-letter sayısı, `webhook_ssrf_blocked`, slice bellek (`memory.events` oom/high), swap kullanımı, `/` doluluk, pgBackRest `norastock` stanza `archive-push` hatası. SIEM'e kural eklemek ayrı imzalı pencere gerektirir (yalnızca `ci` penceresi var); bu belge o değişikliği yapmaz.

## 8. Hata izolasyonu
- NoraStock çökmesi/OOM: `OOMScoreAdjust=300` + PostgreSQL için `PG_OOM_ADJUST_VALUE = '300'` (cluster `environment`, F2) + konteynerlerde `oom_score_adj: 300` + slice limitleri ile önce NoraStock ölür; NoraMedi pm2/PG dokunulmaz.
- **Sınırlama:** eski envanter kodu temizlendiyse (legacy cleanup) NoraMedi envanter ekranları NoraStock'a bağlıdır; NoraStock kesintisi = envanter özelliği kesintisi (diğer modüller çalışır). Bu bağımlılık co-hosting'den değil mimariden gelir; ayrı VPS'te de aynıdır.
- Tek api kopyası: yeniden başlatmada 2.5–5 sn 502 (ölçüldü). Yük dengeleme/ikinci kopya ileri iş.
- Ortak arıza noktaları (VPS çökmesi, disk dolması, ağ): izolasyon yok; azaltma = disk alarmı, ayrı yedek repo, ileride ayrı VPS.

## 9. Üretim yürütmesi için ön koşullar (hepsi karşılanmalı, ayrı yetki gerekir)
1. **Bellek (8 GB, koşullu):** (a) `norastock.slice` MemoryMax 2000M / MemoryHigh 1800M / MemorySwapMax 0 ve OOMScoreAdjust>0 kurulu
   (cgroup v2 + docker `systemd` sürücüsü üretimde doğrulandı; slice altına yerleşim `systemd-cgls -u norastock.slice` ile kurulumda kanıtlanmalı);
   (b) üretim VPS'inde derleme yok (imajlar CI'da, `docker load`); (c) NoraStock dağıtımı/migrate 02:30–04:20 yedek penceresi ve NoraMedi
   dağıtımıyla çakışmaz; (d) devreye alma sonrası 7 gün sar gözlemi. **16 GB tetikleyicileri:** MemAvailable sürekli < 1.5 GB, pswpin sürekli
   > 10 sayfa/sn, PSI memory some avg60 > %5 veya herhangi bir OOM. (e) Sahip kararı (önerilir, zorunlu değil): boştaki `noramedi-stt`'nin
   1.16 GB swap'ı ve swap'ın %90+ doluluğu — swap tamponu ~200 MB.
2. Staging perf (NORASTOCK-011) sonucu: p95 ve RSS yük altında bu belgenin §3 tahminini doğrulamalı.
3. Özel-yalnızca profilin (alan adı/DNS/Let's Encrypt yok, iç CA, `stock.noramedi.internal:18443`, mTLS) sahibi onayı; iç CA anahtarının saklama yeri kararı.
4. pgBackRest `norastock` stanza + ilk full + izole PITR restore kanıtı.
5. Egress firewall üretim eşleniği hazır ve test edilmiş.
6. Konsolide NoraMedi dağıtımı **STAGING ORDER**'ına uymalı: önce NoraStock, import `--apply`, `NORASTOCK_WEBHOOK_SECRET`, cutover evidence kaydı, sonra NoraMedi; aksi halde başlangıç reddedilir (`norastock-011-state`).
7. Sahip yetkisi (açık, yazılı): "NoraStock üretim co-hosting yürüt".
8. **NORASTOCK-012 tamamlanmış olmalı** (süresi dolmuş SERVICE oturum temizliği + audit saklama; bkz. §12.7). G8 (gerçek reboot provası), gerçek hostta firewall ve üretim sertifika rotasyonu kapıları da kapanmalıdır (§12.3).

## 10. Runbook (YÜRÜTÜLMEDİ — yalnızca onaydan sonra)

**A. Hazırlık (üretim VPS'ine dokunmayan, çevrimdışı):** imajları CI'da build et, digest kaydet, `docker save | gzip` + sha256; `prod.env` değerlerini sahibin güvenli kanalında üret.

**B. Kurulum (VPS1, değişiklik penceresi, ön yedek):**
1. Disk/RAM/swap kontrolü (§9.1 kapalı mı). Rollback noktası: `systemctl is-active` snapshot, mevcut `iptables-save` yedeği, mevcut pgBackRest info.
2. `pg_createcluster 16 norastock --port 5433 ...`; `postgresql.norastock.conf` + pg_hba; **`deploy/prod-cohost/postgresql.norastock.environment` içeriğini `/etc/postgresql/16/norastock/environment` dosyasına ekle (`PG_OOM_ADJUST_VALUE = '300'`; yoksa unit'teki `OOMScoreAdjust=300` PostgreSQL için etkisizdir, backend'ler 0 kalır; doğrulama: `for p in $(pgrep -f 'postgres.*norastock'); do cat /proc/$p/oom_score_adj; done` → postmaster -900, diğerleri 300)**; roller/DB; `systemctl enable --now postgresql@16-norastock`. NoraMedi cluster'ına `reload` yapılmaz.
3. `norastock.slice` + ünite dosyaları → `daemon-reload` (docker ve NoraMedi servisleri yeniden başlatılmaz; `docker.service` restart ETME).
4. pgBackRest stanza oluştur, `check`, ilk full, off-host kopya doğrula.
5. İmajları `docker load`, digest doğrula, `/opt/norastock/releases/<tag>`, `current` symlink.
6. **NoraMedi nginx'ine DOKUNULMAZ** (vhost/DNS/genel sertifika yok). `internal-ca.sh init/issue-server/issue-client` (imzalama makinesinde, host DIŞINDA, `--ca-dir` ile; hostta CA dizini yok, F4), sertifika dağıtımı (§4B), `/etc/hosts`'a `127.0.0.1 stock.noramedi.internal`; `norastock-network.service`; `egress-fw.sh --dry-run` çıktısını incele, sonra `norastock-egress-fw.service` (docker'dan önce çalışır, F1); ufw'ye 5433/18443 için dış kural EKLEME. §5A doğrulama komutları (dışarıdan `nc -vz` başarısız olmalı).
7. `systemctl enable --now norastock-stack norastock-stack-watchdog.timer` (unit dosyaları: `norastock-stack-watchdog.{service,timer}`, betik `stack-watchdog.sh`); migrate başarılı olmalı; `/readyz`, `deploy/smoke.sh`; ilk platform admin yalnız sahibin onayladığı girdiyle.
8. NoraMedi tarafı (ayrı yetki): `NORASTOCK_*` env, STAGING ORDER adımları, flag açma — kademeli, tek klinik pilot.

**C. Doğrulama:** smoke, RSS/slice `memory.events`, PG bağlantı sayısı (cluster ≤ 30 sert üst sınır, beklenen ≤ 20; bkz. §12.2), NoraMedi api/worker p95 ve swap'ın artmadığı (öncesi/sonrası 24 sa), outbox/dead-letter.

**D. Rollback:**
- Uygulama: `NORASTOCK_IMAGE_TAG=<önceki>` + `systemctl restart norastock-stack` (expand-only migrasyonda).
- Contract migrasyonu: stack durdur → `backup-restore.md` ile yeni DB'ye restore → eski tag.
- Tam geri çekme: `systemctl disable --now norastock-stack postgresql@16-norastock`, `norastock-egress-fw`/`norastock-network` ÜNİTELERİ durdurmak kısıtları KALDIRMAZ; kaldırma yalnızca elle `egress-fw.sh --remove` (§5B), NoraMedi `/etc/hosts` girdisini kaldır; NoraMedi `NORASTOCK_INTEGRATION_ENABLED=false` (NoraMedi'nin cutover sonrası geri dönüş sınırı için ilgili cutover runbook'u geçerlidir; veri geri dönüşü orada tanımlı).
- Hiçbir adım NoraMedi DB'sini, yedeklerini ve VEM demo DB/konteynerini (`vem-final-pg`) değiştirmez.

**E. Taşıma (ayrı VPS):** bkz. §4 "Gelecekteki taşınabilirlik".

## 11. Açık sahip kararları
1. (Güncellendi) 16 GB ön koşul değil; §9.1 tetikleyicilerinde değerlendirilir. Rehearsal konteynerleri RAM kazandırmaz (7–10 MiB); disk temizliği (~2.2 GB + 1.5 GB verify DB + 3.8 GB restore-test dizini) ve `noramedi-stt` swap'ı sahip kararıdır.
2. (Kapandı) Alan adı/DNS gerekmez: özel-yalnızca profil, `stock.noramedi.internal`.
3. Ayrı PG cluster (önerilen) vs. mevcut cluster'da ayrı veritabanı (daha az RAM, ama PITR/arıza izolasyonu zayıf; bu belge önermez).
4. Üretim yürütme yetkisi ve değişiklik penceresi.

## 12. NORASTOCK-011 ek: onaylı ilk üretim boyutlandırması, release sırası, açık kapılar (2026-12-04)

Durum: HAZIRLIK, üretimde hiçbir şey yürütülmedi. Bu bölümdeki her MUTATING adım "ayrı, açık sahip yetkisi" gerektirir. Bu bölüm §3, §9.2 ve §10'un güncel hâlini
tamamlar; çelişen yerlerde **bu bölüm geçerlidir**.

### 12.1 Sahip onaylı mimari (özet)
Mevcut NoraMedi üretim VPS'i; yeni VPS/alan adı yok; NoraStock API/frontend/auth internete AÇIK DEĞİL; iç CA + mTLS; yalnızca NoraMedi -> NoraStock (özel);
NoraStock için ayrı PostgreSQL cluster'ı ve kendi yedek/PITR'i (§6); ayrı klinik girişi yok, tarayıcılar NoraStock'a doğrudan gitmez (yalnızca NoraMedi BFF).
İç ad `stock.noramedi.internal`: `/etc/hosts` sabitlemesi + iç CA sertifikasındaki SAN yeterlidir (altyapı raporu bölüm 7; kapı G6). Ayrıntı §4A-B.

### 12.2 Onaylı ilk üretim boyutlandırması
Ölçüm tabanı: staging'de 200 klinik. **Binlerce klinik = yalnızca ekstrapolasyon, gösterilmedi.** Mevcut 8 GB VPS koşullu kabul edilir; şimdi RAM yükseltmesi YOK
(16 GB tetikleyicileri §9.1'deki gibi kalır).

| Parametre | Onaylı değer | Not |
|---|---|---|
| `NORASTOCK_SYNC_CONCURRENCY` (NoraMedi worker env) | **2** | koddaki varsayılan 4 (en çok 16); **8 kullanılmaz**; altyapı raporu G9'daki "4" bu değerle değiştirildi |
| NoraStock api DB havuzu (`NS_API_DB_POOL` -> `DB_POOL_MAX`) | 10 | `prod.env.example` ile aynı |
| NoraStock worker DB havuzu (`NS_WORKER_DB_POOL`) | 4 | aynı |
| PostgreSQL `max_connections` | 30 | `postgresql.norastock.conf` ile aynı; api 10 + worker 4 + migrate 2 + operatör 4 = 20 beklenen |
| `shared_buffers` / `work_mem` | 128MB / 4MB | aynı dosya; yukarıdaki bellek toplamı (§4C) bu değerlere göre hesaplanmıştır |
| Cold-start sync ve tek seferlik import'lar | `norastock.slice` toplam limitleri İÇİNDE | `--cgroup-parent norastock.slice` + açık `--memory` zorunlu (12.5) |

Düzeltilen çelişkiler: (a) §10.C "PG bağlantı sayısı (cluster <= 40)" -> **<= 30 (sert üst sınır), beklenen <= 20**; (b) altyapı raporu G9 `NORASTOCK_SYNC_CONCURRENCY` "4" -> **2**;
(c) §2/§9.2 "gerçek yük ölçümü yapılmadı" ifadesi, sahibin onayladığı 200 klinik staging ölçümüyle aşılmıştır; ölçüm kanıtı operatör arşivindeki NORASTOCK-011 staging raporundadır (`staging-private-perf-011.md`; staging host ayrıntıları içerdiği için bu herkese açık depoya konmadı).

### 12.3 Kanıt durumu ve açık altyapı kapıları
- İzole altyapı doğrulaması (2026-12-03): kapılar G1-G9 ve F1-F4 düzeltmeleri `infra-isolated-verify-011.md` içindedir; **burada tekrarlanmaz**. Üretimde hâlâ açık: G8 (gerçek VPS'te
  gerçek reboot provası, bogus-IP negatif testi dahil), gerçek hostta firewall uygulaması (G4), üretimde sertifika rotasyonu (G5), gerçek VPS çekirdeği/iptables karışımı, gerçek public-IP hairpin.
- `systemctl restart postgresql@16-norastock` `norastock-stack`'i yeniden başlatır (Requires); `systemctl stop norastock-network` PG'yi durdurur. Pencere planına yazılmalıdır.

### 12.4 Güvenli release sırası (staging'de kanıtlandı)
Sıra değiştirilmez; her MUTATING adımdan önce yedek ve doğrulama kapısı. Ayrıntılı komutlar: `docs/migration/cutover-runbook.md` §18 ve `docs/migration/rebaseline.md` §8.

1. NoraStock deploy (önce) -> 2. org başına import / re-baseline -> 3. NoraMedi **integration** release -> 4. `norastockCutoverEvidence record` (+ `--rebaseline`) ->
5. `verify --all` (tüm bağlantılar VALID) -> 6. konsolide NoraMedi release (başlangıç koruması) -> 7. tarayıcı kabulü.

**Başlangıç koruması:** konsolide NoraMedi, eski envanteri olan yönetilen kliniğin geçerli cutover kanıtı (MIGRATED_RECONCILED / MIGRATED_REBASELINED) yoksa **başlamayı reddeder**.
Asla atlatılmaz (`NORASTOCK_POST_CUTOVER` ile bile); kurtarma = doğrulanmış integration release'ine dönüş.
**Fix-forward sınırı:** konsolide release eski envanter kodunu kaldırdıktan sonra geri dönüş = önceki release + DB restore, yalnızca sahip onayıyla.

### 12.5 Cold-start sync ve tek seferlik import: slice içinde çalıştırma
Sync motoru NoraMedi worker/API sürecinde çalışır (NoraStock slice'ının DIŞINDA; yalnızca concurrency ile sınırlı). NoraStock tarafı yalnızca sayfaları sunar (slice içinde).
Operatörün hostta başlattığı NoraStock import/re-baseline araçları slice dışında kalır; bu yüzden:

READ-ONLY doğrulama kapısı (MUTATING adımdan önce hepsi geçmeli):
```bash
docker info | grep -E 'Cgroup (Driver|Version)'                 # systemd / 2
systemctl show norastock.slice -p MemoryMax -p MemoryHigh -p MemorySwapMax -p CPUQuotaPerSecUSec
systemctl is-active norastock-stack postgresql@16-norastock norastock-egress-fw
cat /sys/fs/cgroup/norastock.slice/memory.current /sys/fs/cgroup/norastock.slice/memory.events
free -m; vmstat 5 3                                              # swap si/so = 0 olmalı
sudo -u postgres psql -p 5433 -Atc "SELECT count(*) FROM pg_stat_activity"   # <= 20 beklenir, sert üst sınır 30
df -h /                                                          # < %75
```
MUTATING (yalnızca yetkiyle, backup penceresi 02:30-04:20 ve NoraMedi deploy'u dışında; slice yedek payı 1860M olduğundan `migrate` penceresinde ÇALIŞTIRMA):
```bash
# yedek sonrası; imaj etiketi/yol: doğrulanacak (scripts/migration imajda mı?)
docker run --rm --network norastock_nsnet --cgroup-parent norastock.slice --memory 512m --cpus 1 \
  --env-file /etc/norastock/prod.env norastock-api:<tag> <tek seferlik komut>
```
NoraMedi tarafı (ayrı yetki): `NORASTOCK_SYNC_CONCURRENCY=2` ile ilk filo geçişi; izleme: `memory.current`/`memory.events`, PG bağlantıları (<= 30), NoraMedi worker RSS/CPU, swap artmamalı.
Sentetik yük testi bu iş istasyonunda/üretimde çalıştırılmaz; yalnızca açık onayla staging'de.

### 12.6 NoraMedi dışa aktarma rolü (tarihsel mod)
`norastock_export_ro` (NoraMedi deposu `scripts/norastock-export/export-role.sql` + `export-role-gap.sql`): 13 envanter tablosunda tablo düzeyi SELECT; Organization, Clinic, User, UserClinic,
Patient(id, organizationId, isAnonymized), NorastockClinicLink(clinicId, managedSince) ve reçete tablolarında sütun düzeyi SELECT; yazma/DDL/varsayılan yetki yok;
`default_transaction_read_only=on`. **RLS yok:** rol bu tabloların TÜM organizasyon satırlarını okur; azaltma operasyoneldir (operatör çalıştırır, tarihsel mod için geri yüklenmiş kopya, giriş yalnızca pencerede).
Staging bulgusu: elle kurulan staging rolü 456/473 tabloda SELECT'e sahipti (aşırı yetkili) ve gap yolunun gerektirdiği `NorastockClinicLink`'i içermiyordu; **üretimde `export-role.sql` kullanılmalıdır**, staging rolü kopyalanmaz.
Dışa aktarıcı veri okumadan önce fail-closed ön kontrol çalıştırır; READ-ONLY elle kontrol: `tsx scripts/norastock-export/export.ts --preflight-only --i-understand-this-is-read-only [--gap-source-url <url>]`.
Üretimde rol vermek açık sahip yetkisi gerektirir.

### 12.7 NORASTOCK-012: ZORUNLU üretim engelleyicisi
Süresi dolmuş SERVICE `AuthSession` satırları hiç temizlenmiyor (staging'de ~133k satır) ve 225 bağlantıda ~2.700 audit satırı/saat üretiliyor (~65k/gün her biri; ~100-190 MB/gün,
3-6 GB/ay + WAL/yedek büyümesi). **NORASTOCK-012 tamamlanmadan üretim yürütmesi YAPILMAZ.** Gereksinimler:
- süresi dolmuş servis oturumu yaşam döngüsü + sınırlı (batch) temizlik; uyumlu yerlerde güvenli token yeniden kullanımı; anında iptal korunur;
- audit olay sınıflandırması + operasyonel audit saklama süresi (iş/güvenlik audit'i korunur);
- DB büyüme izlemesi, indeksler, temizlik metrikleri;
- PostgreSQL entegrasyon testleri ve temsilî ölçek doğrulaması.
**Durum (2026-12-05, yalnızca yerel doğrulama; hosted CI çalışmadı, dağıtım yok):** uygulandı; ayrıntı, ölçümler, güvenlik sözleşmesi, sahip kararları ve etkinleştirme/geri alma `norastock-012-lifecycle.md`. Özet: oturum temizliği (24 sa tolerans) zorunlu ve varsayılan açık; operasyonel audit silme üretimde `dry-run` başlar, onaylı süre (`OPERATIONAL_AUDIT_RETENTION_DAYS`, öneri 14 gün ham / 730 gün günlük özet) sahip kararı ve hukuki/sözleşmesel onay olmadan açılmaz. Ölçüm (225/1.000/5.000 bağlantı): eski model 87 MB / 388 MB / 1,94 GB **günlük ve sınırsız**; yeni model sınırlı (1.000 bağlantıda kararlı durum ~0,97 GB, çoğu 14 günlük ham olay). Madde, hosted CI + sahip kararları + §12.3 kapıları kapanana kadar engelleyici kalır.
Bu madde kapanana kadar §9'a (yukarıdaki 7 ön koşul) 8. koşul olarak eklenmiştir; §3'teki "DB 0.3 -> ~2 GB ilk yıl" tahmini bu büyümeyi İÇERMEZ.
