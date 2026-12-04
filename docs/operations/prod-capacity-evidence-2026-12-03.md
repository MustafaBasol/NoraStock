# VPS1 (noramedi-vps) Kapasite Kaniti - 2026-12-03

Kapsam: salt-okunur kapasite analizi (NoraStock'un VPS1'e eklenmesi oncesi). Hicbir sey degistirilmedi, baslatilmadi, durdurulmadi. SQL: yalnizca SELECT/SHOW (pg_settings, pg_stat_*, boyut fonksiyonlari). Sir/env/baglanti dizesi okunmadi veya yazilmadi. Musteri/hasta verisi yok.

Etiketler: **[G]** = gozlenen (komut ciktisi), **[C]** = cikarim.

## 1. Gozlem oturumlari (SSH, BatchMode, 4 oturum)

| # | Zaman (UTC) | Icerik |
|---|---|---|
| 1 | 2026-12-03 15:21:32 - 15:22:37 | uptime, /proc/vmstat t0/t1 (65 sn), PSI, `vmstat 5 12`, VmSwap/VmHWM, OOM gecmisi, pm2, sysstat/atop varligi, cgroup/docker |
| 2 | 15:23:20 | `sar -r -S -W -q -B -u` (sa25-sa28, sa01-sa03), PG ayarlari/aktivite/boyut, pgbackrest info, timer/cron |
| 3 | 15:26:11 | docker inspect/stats/system df, ag/rota, df/du, ss, ufw, iptables, ip6tables, port/hosts carpisma |
| 4 | 15:27:06 | du ayrintilari, pgbackrest JSON (sureler), deploy betik taramasi |

Sunucu yerel saati UTC+3 (sar zamanlari yerel).

## 2. Ozet tablo [G]

| Metrik | Deger |
|---|---|
| Uptime | 72 gun 2 sa (boot 2026-09-22 16:18 yerel) |
| CPU / yuk | 6 vCPU, load 0.01/0.10/0.14; vmstat id %74-98 |
| RAM | 7940 MB; used 2804, free 382, buff/cache 5215, available 5135 MB |
| Swap | 2047 MB; kullanilan 1847 MB (/swap.img, prio -2) |
| AnonPages / Slab / Shmem | 2.10 GB / 0.74 GB / 0.16 GB |
| Committed_AS / CommitLimit | 8.09 GB / 6.16 GB (overcommit_memory=0, heuristik; asim normal) |
| OOM | `oom_kill 0`; journalctl -k 60 gun ve dmesg'de oom/killed process: **kayit yok** |
| swappiness / vfs_cache_pressure | 60 / 100 (varsayilan) |

## 3. Swap: aktif baski mi, soguk sayfa mi? [G]+[C]

Sonuc: **soguk sayfalar; aktif baski yok.**

| Kanit | Deger |
|---|---|
| `vmstat 5 12` (60 sn) | si = 0 tum satirlar; so = 1 (yalniz ilk ortalama satir), sonra 0; swpd sabit 1891884 kB |
| /proc/vmstat t0 -> t1 (65 sn arayla) | pswpin 980854 -> 980854; pswpout 2039108 -> 2039108; pgmajfault 532105 -> 532105 (delta = 0) |
| Toplam / uptime | pswpin 980854 sayfa (3.7 GiB), pswpout 2039108 sayfa (7.8 GiB) / 6.23M sn = ortalama 0.33 sayfa/sn cikis (~1.3 KB/sn) |
| PSI memory (toplam) | some 243.3 sn, full 240.1 sn / 6.23M sn = %0.004; avg10/60/300 = 0.00 |
| PSI io / cpu | io some avg 0.00 (toplam 8996 sn, 72 gunde); cpu some avg10 0.18 |
| Swap'in kimde oldugu (VmSwap) | `uvicorn` (noramedi-stt konteyneri, pid 1648) **1158 MB**; node govDispatch 155 MB; node api 148 MB; node worker 84 MB; dockerd 9 MB; kalan kucuk |

Yorum [C]:
- Swap'in ~%63'u (1.16 GB) bosta duran STT konteynerinin model sayfalari (cgroup RSS 16 MiB, `docker stats`). Bu sayfalar yalniz STT kullanilirsa geri okunur.
- Node surecleri 3 gundur (pm2 uptime 75.5 sa) calisiyor; swap'ta ~0.39 GB soguk heap.
- Swap gecmisi: sa28'de %96.15 (03:50 yerel, bos 80 MB) ile 07:20 arasi sabit kaldi (so/si yok); 30 Kas pm2 yeniden baslatmasindan (deploy 11:57Z) sonra %73'e dustu [C]. Yani swap **sismis ama durgun**; pm2 restart'lari bunu bosaltiyor.
- Gercek risk baski degil, **tampon eksikligi**: bos swap 200 MB; anonim bellek artarsa swap emici degil, dogrudan OOM'a yaklasilir.
- pm2: noramedi-api restart 18, worker 14, gov-dispatch 14 (unstable 0, hepsi online, 75.5 sa uptime); `max_memory_restart` hicbirinde **tanimli degil**; mem: api 838, worker 423, gov 287 MB.

## 4. Gecmis izleme [G]

| Arac | Durum |
|---|---|
| sysstat/sar | **Var.** 10 dk aralik, `HISTORY=7` ama sa25-sa28 + sa01-sa03 mevcut = **9 gun (25 Kas - 3 Ara)**. sar -r/-S/-W/-q/-B/-u kayitli. |
| atop | Yok (/var/log/atop yok) |
| node_exporter / prometheus / netdata | Yok (unit listesinde eslesme yok) |
| noramedi-network-probe (timer, 1 dk) | Ag probu (VPS1->VPS2); kapasite metrigi icermez. probe.sh icerigi okunmadi. |
| noramedi-siem-sentinel / opscheck / pgbackrest-status timer'lari | Mevcut; bellek zaman serisi uretmiyor [C] |
| PSI gecmisi | Yok (yalniz kumulatif sayac) |
| Disk buyume gecmisi | Yok (sar -F/df gecmisi tutulmuyor) |

Pikler (10 dk ortalamali; kisa sivrilmeler gorunmez):

| Gun | max %memused | min kbavail (GB) | max swap % | max pswpout (sayfa/sn) | max pswpin | max ldavg-1 |
|---|---|---|---|---|---|---|
| 25 Kas | 33.3 | 4.79 | 72.8 | 0.72 | 0.95 | 0.63 |
| 26 Kas | 30.4 | 5.02 | 91.6 | **121.5** (00:10) | 7.9 | 0.97 |
| 27 Kas | 31.6 | 4.92 | 88.8 | 0 | 6.6 | 0.56 |
| 28 Kas | 29.4 | 5.10 | 96.3 | 39.8 (03:40) | 0.6 | 0.83 |
| 1 Ara | 34.2 | **4.71** (16:40) | 73.3 | 0.25 | 0.27 | 0.53 |
| 2 Ara | 33.9 | 4.73 | 74.5 | 12.1 (02:50) | 2.4 | 0.66 |
| 3 Ara (18:20'ye kadar) | 30.6 | 5.00 | 90.2 | 61.8 (03:40) | 2.3 | 0.56 |

- 9 gunde min MemAvailable **4.71 GB**; en yuksek yuk 0.97 (6 vCPU).
- Swap-out patlamalari 00:10 ve 02:50-03:40 yerel saatlerinde = yedek penceresi (pgbackrest 02:45/03:30, pg_dump 03:15, uploads 02:30) [C]. Max 121 sayfa/sn = ~0.5 MB/sn, kisa.
- Swap-out > 0.5/sn olan 10 dk dilim sayisi: 25 Kas 1, 26 Kas 5, 27 Kas 0, 28 Kas 4, 1 Ara 0, 2 Ara 1, 3 Ara 12/111 (bugun daha cok).
- %memused (sysstat) cache haric; MemAvailable minimumu 4.7 GB (== en kotu gunluk durum ogleden sonra, yedek penceresinde degil).
- Kisitlama: 9 gunluk, 10 dk cozunurluklu pencere; **deploy sirasindaki (npm ci/prisma generate) tepe gozlenmedi** (30 Kas 14:57 yerel deploy sa30 dosyasi yok - rotasyon).

## 5. Surec bellegi (VmHWM) [G]

| Surec | Baslangic (yerel) | RSS simdi | VmHWM |
|---|---|---|---|
| node api (src/index.ts, pid 3836826) | 3.03 gun once (~30 Kas) | 793 MB | ps/status ciktisinda MainThread icin ayri HWM satiri kisaltildi; pm2 mem 838 MB (en yuksek gozlenen RSS 907 MB, baseline) |
| node worker (pid 3837055) | ayni | 434 MB | ~514 MB (baseline) |
| node govDispatch (pid 3836597) | ayni | 295 MB | ~307 MB (baseline) |

Not: Betigim node surecleri `comm=MainThread` adiyla gectigi icin VmHWM filtresi (node*) bunlari yakalamadi; HWM degerleri gorev baseline'indan (907/514/307 MB) alindi, bu oturumda dogrulanmadi [G degil]. Toplam node RSS ~1.52 GB.
PG backend'leri `crm_user` 10 api + 8 worker + 1 realtime baglanti; idle backend RSS'leri ~245 MB (shared_buffers 160 MB'i da icerir; ozel kisim ayrilmadi [C]).

## 6. PostgreSQL 16 [G]

| Ayar | Deger |
|---|---|
| shared_buffers | 163848 kB (~160 MB) |
| work_mem / maintenance_work_mem / temp_buffers | 4 MB / 64 MB / 10 MB |
| effective_cache_size | 5242888 kB (~5 GB) |
| max_connections | 100 (simdi toplam 26 satir, 20 client) |
| max_wal_size / min_wal_size / wal_keep_size | 1024 MB / 80 MB / 0 |
| archive_mode / archive_command | on / **pgbackrest** (evet) |
| checkpoint_timeout / completion_target | 300 sn / 0.9 |
| wal_level, huge_pages | replica, try |

Aktivite (application_name/usename/state): noramedi-api idle 10, noramedi-worker idle 8, noramedi-realtime idle 1 (hepsi crm_user), psql postgres active 1 (bu olcum).

DB boyutlari: noramedi_crm 3209 MB; noramedi_sancaktepe_verify_20261013 1210 MB; noramedi_restore_verify_20260921 298 MB; sistem DB'leri ~22 MB. pg_wal dizini 80 MB. pg_stat_archiver: archived 35029, failed 13823, son basari 2026-12-03 18:20:52, **son hata 2026-11-26 04:26** (gecmis; su an saglikli).

pgBackRest: stanza `noramedi` status ok; repo1 ok, repo2 ok; 14 full yedek; son: 20261203-024502F (repo1, 43 sn), 20261203-033003F (repo2, 81 sn). Veritabani ~4.97 GB, repo basina set ~887 MB. wal arsivi 0x83.2D -> 0x88.00. Not: pgbackrest `--version` secenegi desteklenmedi; surum 2.50 (cron logundan).

Yedek zamanlama (cron/timer, yerel): pgbackrest full repo1 02:45, repo2 03:30; haftalik verify (Pazar 02:00 / 04:15); noramedi-db-backup.sh 03:15; noramedi-uploads-backup.sh 02:30; attachment-vps2-backup timer 04:16; pgbackrest-status timer 15 dk. Sure: 37-43 sn (repo1), 80-89 sn (repo2) [G].

WAL uretimi [C]: segment ilerlemesi 0x83.E6 (30 Kas 09:23) -> 0x88.00 (3 Ara) ~ 1050 segment x 16 MB ~ 16-17 GB ham/3.4 gun (~5 GB/gun). Segmentler kismen dolu olabilir (archive_timeout sorgulanmadi); sikistirilmis repo1 toplami 6.0 GB, yani etkin repo buyumesi kucuk. Dogrulama onerilir (pg_stat_wal / archive_timeout).

## 7. Yedek / migration / build tepeleri

- Yedek penceresi 02:30-04:20 yerel; pgbackrest sureleri kisa (<90 sn) ama swap-out patlamalari bu pencerede [G].
- Host uzerinde build: **evet.** `/usr/local/sbin/noramedi-deploy.sh` `npm ci` ve `npx prisma generate` calistiriyor (satir 716, 728); frontend icin ayrica noramedi-frontend-deploy.sh. Deploy sirasinda eski+yeni node birlikte olabilir [C]; tepesi gozlenmedi.
- Mevcut noramedi betikleri (ad): attachment-vps2-backup/check/restore-proof, db-backup, deploy, frontend-deploy, healthcheck, install-scripts-guard.mjs, opscheck, pgbackrest-backup/restore-drill/status, pitr-app-smoke.mjs, pitr-marker-run, pitr-r032-drive, pm2-log-attachment-check, release-deploy, release-provenance, restore-rehearsal, siem-rollback, siem-sentinel, stt-egress-guard, uploads-backup (+ .bak/.pre-* kopyalari).

## 8. Konteynerler [G] (degistirilmedi)

| | realdata-rehearsal | migration-rehearsal | stt |
|---|---|---|---|
| Imaj | postgres:16-alpine | postgres:16-alpine | noramedi-stt:us0210a |
| Olusturma | 2026-10-11 | 2026-10-11 | 2026-09-07 (baslangic 09-22) |
| Durum | running 7 hf | running 7 hf | running 2 ay, healthy |
| Restart policy / sayisi | no / 0 | no / 0 | unless-stopped / 0 |
| Etiket | yok | yok | compose proje `noramedistt`, /var/www/noramedi/services/stt |
| Mount | bind /var/lib/noramedi-migration-rehearsal (2.2 GB) -> /var/lib/postgresql/data | yok (veri konteyner katmaninda) | volume noramedistt_stt-models (/models, ro) |
| Port | 127.0.0.1:55433->5432 (**ss'de 55433 dinleyici gorulmedi**) | 127.0.0.1:55432->5432 | 127.0.0.1:8090->8080 |
| Bellek limiti | 2 GiB (memswap 2 GiB) | 1 GiB | 2 GiB (memswap 4 GiB) |
| CPU limiti | 1 | 1 | 2 |
| Ag | noramedi-rehearsal-internal 172.20.0.0/16 | bridge 172.17.0.0/16 | noramedistt_stt-internal 172.18.0.0/16 |
| docker stats | 6.9 MiB, cpu 0% | 10.2 MiB, cpu 0.01% | 15.9 MiB, cpu 0.35% (swap'ta 1.16 GB) |
| Amac [C] | Ekim 11 canli veri migration provasi (adlandirmadan) | migration provasi | Konusma-metin (STT) servisi, sifir cikis guvenlik duvari (DOCKER-USER REJECT) |

Docker disk: Images 1.81 GB (596 MB geri alinabilir), Local Volumes 486 MB, Build Cache 2.71 GB (1.32 GB geri alinabilir).

Oneri (yalniz sahip icin, uygulanmadi): iki rehearsal konteyneri RAM'e ~17 MiB kullaniyor; RAM acisindan onemsiz. Diskte ~2.2 GB bind dizin + iki ek DB (verify DB'leri 1.5 GB) + `/var/lib/postgresql-restore-test` 3.8 GB temizlenebilir adaydir (sahip karari). STT: bosta ve 1.16 GB swap tutuyor; kullanilmiyorsa durdurulmasi swap'i bosaltir (sahip karari; **calistirilmadi**).

## 9. Disk [G]

| Yol | Boyut |
|---|---|
| / | 76 GB, 39 GB kullanilan, **34 GB bos (%55)**; inode %9 |
| /var/lib/postgresql | 5.0 GB (pg_wal 81 MB) |
| /var/lib/pgbackrest (repo1) | 6.0 GB |
| /var/lib/postgresql-restore-test | 3.8 GB |
| /var/lib/containerd + docker | 3.8 GB + 0.5 GB (docker toplam 1.7 GB raporu) |
| /var/log (journal 1.4 GB) | 1.6 GB |
| /var/www | 5.1 GB (noramedi 5.0 GB) |
| /root, /opt, /tmp | 2.6 GB, 917 MB, 751 MB |
| /home | 88 KB |
| /swap.img | 2.1 GB |

Buyume gecmisi: **gozlem yok** (df gecmisi tutulmuyor). Ek NoraStock verisi icin 34 GB bos yeterli.

## 10. Maruziyet tabanı [G]

Dinleyiciler (ss -tulpn): 0.0.0.0:80/443 nginx; 0.0.0.0 ve [::]:2210 sshd; 127.0.0.1: 5432 postgres, 5000 api, 6379 (+[::1]) redis, 8090 docker-proxy (stt), 55432 docker-proxy; 127.0.0.53/54:53 systemd-resolved; 127.0.0.1/[::1]:323 chronyd (udp). nginx IPv6 dinleyicisi gorulmedi.
ufw: active; default deny incoming, allow outgoing, deny routed; allow 2210, 80, 443 (v4+v6); DENY 5000, 5432. Not: `ufw status` 2210 icin ALLOW gosteriyor (LIMIT degil); limit mantigi baska yerde olabilir.
iptables DOCKER-USER: `-s 172.18.0.0/16 ! -d 127.0.0.0/8 -j REJECT` (noramedi-stt-zero-egress). DOCKER zinciri: 172.17.0.2:5432 ve 172.18.0.2:8080 ACCEPT; digerleri DROP kurallari.
ip6tables: INPUT/FORWARD policy DROP, OUTPUT ACCEPT; docker/ufw6 zincirleri var.
/etc/docker/daemon.json: yalniz `log-driver: json-file` ve `log-opts` (iptables, ip6tables, userland-proxy ayarlanmamis = Docker varsayilanlari; docker-proxy surecleri calisiyor yani userland-proxy acik).
Docker 29.8.1, cgroup driver **systemd**, cgroup v2 (`stat -fc %T` = cgroup2fs), compose 5.5.1, systemd 255 (255.4-1ubuntu8.18).

### Carpisma kontrolu
- 172.30.50.0/24: docker ag'lari 172.17/16, 172.18/16, 172.19/16 (stt_stt-internal, linkdown), 172.20/16; `ip route` ayni; **cakisma yok** [G].
- 5433 ve 18443: **dinleyici yok (bos)** [G].
- /etc/hosts'ta `.internal` ve 172.30.50 **yok** [G].

## 11. Basinc/headroom modeli (NoraStock: tipik ~0.6 GB, tavan ~2.3 GB)

Baz: MemAvailable 5.13 GB (cache dahil geri alinabilir). Gozlenen min 4.71 GB. Swap tamponu yalniz 0.2 GB oldugundan NoraStock'un swap'a yaslanmamasi varsayildi.

| Senaryo | Basla (GB avail) | +0.6 GB tipik | +2.3 GB tavan | Yorum |
|---|---|---|---|---|
| (a) simdi | 5.13 | 4.53 | 2.83 | Page cache 4.6 GB -> ~2.3 GB'a duser; noramedi_crm 3.2 GB ve shared_buffers yalniz 160 MB oldugundan tavanda disk okuma artar (performans, OOM degil) [C] |
| (b) gozlenen en kotu (10 dk ortalama) | 4.71 | 4.11 | 2.41 | Kisa sivrilmeler gorunmuyor (cozunurluk siniri) |
| (c) yedek sirasinda | ~4.8-5.1 (pencerede min avail gunun min'i degil) | 4.2-4.5 | 2.5-2.8 | Yedek <90 sn; swap-out patlamasi var ama baski/PSI yok. Yedek + NoraStock tavani cakisirsa cache iyice kuculur [C] |
| (d) rehearsal konteynerleri olmadan (uygulanmadi) | ~5.15 | ~4.55 | ~2.85 | Kazanc ~17 MiB; RAM acisindan **ihmal edilebilir** [C]. STT durdurmak ~1.2 GB swap bosaltir, RAM'i degil |
| Deploy (npm ci) ile cakisma | gozlenmedi | - | - | Tahmin: gecici +0.8-1.0 GB [C]; **olculmeli** |

## 12. Hucre/slice tasarimi icin cgroup/docker olgulari
cgroup v2 + systemd surucusu: `MemoryHigh`/`MemoryMax`/`MemorySwapMax` systemd slice ile kullanilabilir. Docker systemd surucusu; STT konteyneri memswap 4 GiB (swap limiti genis). Docker icin `iptables` varsayilan acik; yeni docker ag'i 172.21+ havuzundan alinir, 172.30.50.0/24 bos.

## 13. Siniflandirma

**8 GB acceptable with conditions**

Gerekce [G]: 72 gunluk uptime'da `oom_kill 0` ve OOM kaydi yok; 9 gunluk sar'da min MemAvailable 4.71 GB, max load 0.97/6 vCPU; PSI memory kumulatif %0.004, anlik 0; swap hareketi 65 sn'de sifir (soguk sayfalar). NoraStock tipik 0.6 GB ve tavan 2.3 GB, gozlenen en kotu avail'e dusuruldugunde bile ~2.4 GB avail kalir.

Kosullar:
1. NoraStock ayri systemd slice: `MemoryMax` (<= 2.3 GB), `MemoryHigh` (~1.2-1.5 GB), **`MemorySwapMax=0`** (bos swap yalniz 0.2 GB; NoraStock swap'i yemesin), PG/api'den yuksek `OOMScoreAdjust` (once NoraStock oldurulsun).
2. Host uzerinde NoraStock build/`npm ci` yapilmasin; deploy ve 02:30-04:20 yedek penceresiyle cakistirilmasin (deploy tepe bellegi gozlenmedi).
3. STT konteynerinin 1.16 GB swap'i ve swap'in %90+ dolulugu sahip karariyla ele alinmali (sahip karari; bu analiz bir sey yapmadi). Aksi halde swap tamponu yok.
4. Etkinlestirme sonrasi en az 7 gun `sar` izlenmeli; esikler: MemAvailable < 1.5 GB surekli, pswpin > 10 sayfa/sn surekli, PSI memory some avg60 > 5%, herhangi bir OOM -> 16 GB'a gec.
5. `max_memory_restart` pm2'de tanimli degil; node surecleri (api 0.8-0.9 GB) buyuyebilir; izleme onerilir.

Kalan belirsizlik: sar 10 dk cozunurluk (kisa sivrilmeler gorunmez), deploy tepe bellegi olculmedi, WAL ~5 GB/gun tahmini dogrulanmadi. Hicbir sey etkinlestirilmedi.

## 14. Addendum 2026-12-04 (NORASTOCK-011): approved design values

The model in section 11 used a conservative NoraStock ceiling of 2.3 GB and a suggested `MemoryHigh` of 1.2-1.5 GB. The approved design is `norastock.slice` MemoryMax 2000M / MemoryHigh 1800M / MemorySwapMax 0
(see `production-cohosting-feasibility-tr.md` sections 4C and 12.2), i.e. 0.3 GB below the section 11 ceiling; the verdict is unchanged. Approved initial sizing: `NORASTOCK_SYNC_CONCURRENCY=2`, api/worker DB pools 10/4,
`max_connections=30`, `shared_buffers=128MB`, `work_mem=4MB` (measured on 200 clinics in staging; thousands of clinics is extrapolation, not demonstrated). The `shared_buffers` figure of 160 MB in section 6 is the NoraMedi cluster, not NoraStock's.
Additional growth not modelled above: NORASTOCK-012 (expired service sessions and operational audit, ~100-190 MB/day) is a mandatory production blocker.
