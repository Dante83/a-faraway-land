[🇬🇧 English](../../README.md) · [🌍 Bahasa Indonesia ▾](../README.md)

# A-Faraway-Land

A-Faraway-Land (*a-land*) adalah **pembangun medan dan dunia yang di-stream** untuk
[A-Frame Web Framework](https://aframe.io/). Anda membangun dunia di editor desktop bergaya lukis
(bukit, tekstur, jalan, sungai, pohon, lampu, angin, dan suara dari semuanya), menekan **Kompilasi Daratan**,
lalu memasukkan hasilnya ke halaman mana pun dengan satu tag `<a-land-terrain>`. Daratan di-stream di sekitar
kamera, sehingga dunia bisa selebar beberapa kilometer dan tetap mulai tergambar dalam sekejap.

**🌄 Lihat langsung:** [jelajahi dunia demo](https://code-panda.com/examples/a-starry-sky/v1.3.0/explorer?scene=today) di peramban Anda. Demo ini tidak khusus untuk a-land, tetapi memamerkan banyak fiturnya.

> **Peringatan:** ini adalah renderer real-time yang berat. Dibuat untuk GPU desktop yang cukup bertenaga
> (kira-kira RTX 4070 ke atas). Tidak dimaksudkan untuk ponsel.

**Persyaratan GPU:** peramban Anda harus melaporkan minimal 32 unit tekstur (`MAX_TEXTURE_IMAGE_UNITS`). WebGL2 hanya menjamin 16, dan pada perangkat dengan 16 unit sebagian adegan tidak akan tergambar. Anda bisa memeriksanya di [webglreport.com](https://webglreport.com/?v=2) pada bagian "Max Texture Image Units".

Hampir semua hal dikonfigurasi **di dalam editor**, yang memiliki buku dokumentasi bawaan sendiri
(**Bantuan ▸ Dokumentasi**). README ini hanya membahas cara menjalankan editor, cara menampilkan dunia di
halaman, dan beberapa pengaturan yang ada di HTML.

## Bekerja dengan pustaka lain

a-land berjalan baik dengan sendirinya. Pustaka pendamping bersifat opsional, dan masing-masing menemukan
pustaka lain serta mengaktifkan fitur yang cocok tanpa konfigurasi tambahan. Pengaturannya ada di README
masing-masing, bukan di sini.

| Pustaka | Yang ditambahkannya ke dunia |
| --- | --- |
| [`<a-starry-sky>`](https://github.com/Dante83/A-Starry-Sky) | Matahari, bulan, bintang, awan, dan atmosfer. a-land mengambil cahayanya dari langit, dan awan langit membayangi daratan. |
| [`<a-restless-ocean>`](https://github.com/Dante83/a-water) | Laut, danau, sungai, air terjun, dan ombak, digambar dari air yang Anda buat di editor. |
| [echo-engine](https://github.com/Dante83/echo-engine) | Audio spasial: angin, air, langkah kaki, dan suasana, digerakkan oleh apa yang diketahui daratan tentang dirinya sendiri. |

Tanpa langit, a-land membangun matahari sederhana dan cahaya ambien dari `map.json` milik dunia.

### Avatar pengunjung

Setiap dunia yang sudah dikompilasi memiliki kursi terbuka untuk avatar milik pengunjung:
`<a-avatar-slot></a-avatar-slot>`. Di halaman Anda sendiri, tambahkan satu tag itu di dalam `<a-scene>`
(`spawn="<pin id>"` memilih pin kemunculan); tag itu sudah ada di bundle a-land, jadi tidak perlu hal lain.
Dengan sendirinya tag itu tidak melakukan apa-apa. Ketika pengunjung membawa sistem avatar (misalnya ekstensi
peramban [a-loveable-avatar](https://github.com/Dante83/a-loveable-avatar)), sistem itu menduduki kursi tersebut,
avatar muncul di pin **Kemunculan** pertama dunia (atau `?spawn=<id>` di URL), dan kamera terbang bawaan dunia
berhenti sehingga tombol pengunjung menggerakkan avatar. **F** berpindah ke kamera bebas dunia dan kembali.

Untuk memberi tahu pengunjung, aktifkan **Tampilkan lencana avatar** di Properti Proyek ▸ Layar pemuatan:
sebuah pil kecil "supports a-loveable-avatar v0.1.0" di pojok kiri bawah layar pemuatan. Secara bawaan
dimatikan. Bagaimanapun juga, dunia tidak pernah mencari atau mendeteksi ekstensi avatar; membawa avatar
selalu menjadi tindakan pengunjung sendiri.

Pengunjung meninggalkan **jejak kaki**. Kontak avatar mereka (`api.contacts`) menekan jejak nyata ke tanah
yang lunak, yang kembali pulih sesuai kecepatan masing-masing material (rumput dalam hitungan detik, lumpur
dan salju perlahan) dan memudar di belakang pengunjung dalam `footprint-hold` detik (bawaan 300; 0 mempertahankan
pemulihan bawaan tiap material), memudar dengan halus alih-alih menghilang seketika; jejak yang Anda tinggalkan
tetap ada saat Anda kembali selama masih bertahan. Seberapa dalam jejak tercetak ditentukan oleh hukum tanah itu
sendiri: `surfaceType` material (pasir, salju, lumpur...) dan penimpaan gerakan apa pun, dikalikan berat
pengunjung dibagi luas telapak kakinya (avatar pengunjung juga dapat menskalakan jejaknya sendiri: Kedalaman
jejak di a-loveable-avatar). `api.footprints()` pada medan mencantumkan jejak terakhir, apa yang
menimbulkannya, di tanah apa, dan seberapa dalam. Sistem avatar yang memanggang telapak kakinya
(a-loveable-avatar melakukannya, dari apa pun yang ada di kakinya) mencetak bentuknya sendiri: pola tapak sepatu,
tumit dan bola kaki, jari kaki telanjang tanpa lengkung kaki, dinding yang melorot seiring tanah
(pasir kering sedikit melebar, salju tetap tegas), dan tanah yang tergeser menumpuk di sekelilingnya. Telapak
yang basah meninggalkan air bahkan di atas batu, lebih gelap di tanah berpori dan mengkilap di tanah kedap,
mengering sekitar setengah menit.
`footprints="false"` pada `<a-land-terrain>` mematikan semua itu. Skemanya ada di
`docs/a-land-avatar-contract.md` §5a milik a-loveable-avatar.

Obor atau lentera pengunjung meminjam cahayanya dari dunia: `api.addDynamicLight({ type: 'spot', candela, angle, kelvin })`
pada `land-terrain` meminjamkan satu lampu dari kumpulan kecil yang tetap, sehingga menyalakannya tidak pernah
membuat material dunia dikompilasi ulang. Lampu sorot yang dipinjam dapat membawa pola berkas cahaya milik
pengunjung (`cookie: { size, data }`, byte biasa: titik terang, luberan, dan cincin obor) dan menggambar seberkas
cahaya di udara, samar pada malam cerah dan pekat dalam kabut (`beam` menskalakannya, 0 untuk tidak ada).
Satu lampu dari kumpulan itu adalah milik obor: ia membawa pola dan memberi bayangan dari objek yang ditempatkan,
digambar ulang setiap frame selama menyala (`dynamic-shadows="false"` pada `<a-land-terrain>` melarangnya).
Lampu-lampu di kumpulan itu sudah ada di adegan sejak awal (`dynamic-lights`, bawaan true), sehingga shader dunia
dikompilasi bersama mereka sekali saja dan obor yang dinyalakan tidak mengompilasi apa pun; `dynamic-lights="false"`
membangunnya saat permintaan pertama. Selama obor menyala, cahayanya ikut dihitung oleh pengukur paparan dunia,
sesuai seberapa banyak pandangan yang diisi oleh bercak terang (lumennya, bukan puncaknya), sehingga titik fokus
yang tajam menjadi nyala terang, banjir cahaya menjadi redup, dan bercak kecil tidak membuat malam bermandikan
bulan di sekitarnya menjadi gelap gulita. Di bawah langit malam, obor juga DIGAMBAR sebagaimana mata yang sudah
beradaptasi melihatnya, dengan kecerahan sebagai pangkat dari luminansi (`EXPOSURE.PERCEIVE`, 0.35), sehingga obor
1500 cd menjadi bercak terang di ladang bermandikan bulan alih-alih cahaya putih yang memadamkan bulan
(`DynamicLights.EXPOSURE`, dapat diubah saat berjalan). `api.raycast(origin, dir, maxDist)` menjawab apa yang
pertama kali disentuh sinar: tanah atau bentuk tabrakan objek yang ditempatkan, yang dipakai untuk mengarahkan
obor ke sebuah pohon. Dunia (dan a-starry-sky) juga dapat memberi tahu mata pengunjung tentang dunia dengan
event biasa, `sceneEl.emit('avatar-senses', { glare, wind, drowsiness, startle, at })`; tidak ada yang
menjawabnya, sehingga tidak ada yang terungkap tentang siapa yang berkunjung.

a-land tidak mengirim kode avatar apa pun. Kursi itu adalah kontrak DOM kecil, didokumentasikan di bagian atas
`src/js/runtime/components/aland-avatar-slot.js`, dan avatar berjalan, mengarungi, dan berenang dengan kueri
`land-terrain` yang sama (`getGroundAt`, `getWaterAt`, `resolveBody`, `contacts`...) yang digunakan setiap
pustaka pendamping.

## Prasyarat

* Peramban desktop yang mendukung WebGL2.
* [A-Frame](https://aframe.io/) **1.7.0+** pada halaman yang menampilkan dunia Anda.
* Untuk menjalankan editor: [Node.js](https://nodejs.org/) (sudah termasuk npm).

## Menyiapkan editor

Editor adalah aplikasi Vite di `editor/`. Cara termudah untuk memulainya adalah skrip run di folder itu, yang
memasang dependensi pada pertama kali lalu menjalankan editor:

```bash
cd editor
./run.sh        # macOS / Linux
run.bat         # Windows
```

> **Di Linux (dan macOS)?** Jalankan `chmod +x run.sh` sekali dulu. Mengunduh atau mengekstrak proyek sering
> menghilangkan izin "executable", dan tanpanya shell akan menjawab `Permission denied` alih-alih membuka editor.

Skrip ini memakai [pnpm](https://pnpm.io/) jika Anda memilikinya dan beralih ke npm jika tidak, jadi yang Anda
butuhkan hanyalah [Node.js](https://nodejs.org/). Jika Anda lebih suka melakukannya secara manual, dari folder
`editor/` jalankan `npm install` lalu `npm run dev` (atau `pnpm install` lalu `pnpm dev`).

Buka alamat yang dicetak Vite (biasanya `http://localhost:5173`). Anda akan masuk ke **Halaman Awal**, tempat
Anda membuat **Proyek Baru** atau membuka yang sudah ada.

Untuk audio di editor, simpan repo [echo-engine](https://github.com/Dante83/echo-engine) sebagai folder
bersaudara dari repo ini (`../echo-engine`); server pengembangan akan memasangnya secara otomatis. Tanpanya,
editor tetap berfungsi tetapi senyap.

### Tempat dunia Anda disimpan

Dunia adalah **dokumen yang Anda miliki**, disimpan di luar repo. Secara bawaan setiap proyek berupa folder di
bawah `~/Documents/webland/a-faraway-project/<name>/`, berisi `<name>.aland` (berkas yang Anda buka) beserta
ubin medan, tekstur, objek, dan pengaturan. Untuk menyimpannya di tempat lain, atur variabel lingkungan sebelum
menjalankan editor:

```bash
cd editor
ALAND_PROJECTS_ROOT=/path/to/my/worlds ./run.sh
```

Proyek juga dapat dibuat di, atau diimpor dari, folder mana pun dari Halaman Awal.

### Dunia pertama Anda

1. **Proyek Baru** di Halaman Awal (atau **Berkas ▸ Proyek Baru…**). Beri nama, pilih folder dan ukuran dunia.
   Ukuran bersifat permanen, jadi pilihlah yang bisa Anda terima.
2. Pahat dengan alat **Geometri**, lukis dengan **Lukis**, pasang pohon dan properti dengan **Objek**.
   **Bantuan ▸ Dokumentasi** berisi tur untuk setiap mode.
3. Simpan saat bekerja. Setiap suntingan dapat dibatalkan di setiap langkah.
4. **Berkas ▸ Kompilasi Daratan…** memanggang dunia menjadi folder `dist/` yang mandiri di dalam proyek:
   ubin, pencahayaan, air, navmesh, dan `index.html` siap dibuka.

## Menampilkan dunia di halaman

Kompilasi Daratan menulis halaman lengkap ke `<project>/dist/index.html`. Sajikan folder itu dari host statis
mana pun dan bukalah, atau salin polanya ke halaman Anda sendiri. Runtime-nya adalah tag `<script>` biasa; tidak
ada npm di sisi pemakaian.

Halaman minimal yang memakai bundle gabungan:

```html
<script src="https://aframe.io/releases/1.7.0/aframe.min.js"></script>
<script src="path/to/a-land.v0.1.0.js"></script>

<a-scene light="defaultLightsEnabled: false"
         shadow="type: pcfsoft"
         renderer="antialias: true; sortTransparentObjects: true; toneMapping: ACESFilmic">

  <a-land-terrain src="./map.json"></a-land-terrain>

  <a-camera position="500 160 500"
            wasd-controls="acceleration: 200"
            aland-fly-controls="speed: 120"
            look-controls="reverseMouseDrag: true"></a-camera>
</a-scene>
```

`src` menunjuk ke `map.json` milik dunia. Medan *adalah* kerangka koordinat dunia, jadi jangan beri `position`;
Anda menggerakkan dunia dengan menggerakkan kamera. Ubin di-stream di sekitar kamera setiap frame.

### Kompresi tekstur (opsional)

Kompilasi Daratan dapat mengemas tekstur dunia dalam bentuk terkompresi GPU (Basis Universal, disimpan oleh GPU
pengunjung sebagai BC7 atau ASTC), yang memakai **seperempat memori grafis**: sekitar 640 MB alih-alih 2,5 GB
untuk 30 material medan pada 2048², dan ~5 MB alih-alih ~340 MB untuk tekstur model 8K (tekstur terkompresi juga
dibatasi hingga 2048 px). Itulah yang mencegah dunia besar tersendat. Kelemahannya adalah unduhan: tekstur
terkompresi berkas yang lebih besar daripada asli WebP/JPEG. Jadi ini adalah pilihan, dibuat per proyek di
**Proyek Baru** dan **Properti Proyek ▸ Kompresi tekstur**, serta per objek di panel **Konfigurasi**-nya:

| Tingkat | Unduhan, dibandingkan Mati | Memori grafis | Gambar |
| --- | --- | --- | --- |
| Mati | 1× | penuh | aslinya (seperti build sebelumnya) |
| Kecil | ≈1× | ¼ | warna sedikit lebih lembut, peta normal bisa tampak berblok, detail sangat halus bisa kabur |
| Seimbang (bawaan) | ≈1,5× | ¼ | seperti Kecil, tetapi peta normal dengan kualitas penuh |
| Kualitas terbaik | ≈5× | ¼ | sebagus aslinya |

Rasio unduhan diukur pada tekstur nyata yang umum dan bervariasi tergantung isinya. Material medan mengikuti
tingkat proyek (setiap jenis peta adalah satu berkas array tekstur). Tekstur dengan transparansi (daun, pagar)
selalu dikirim apa adanya, karena runtime membaca pikselnya untuk memutuskan cara memotongnya. Setiap build
menyimpan berkas biasa di samping yang terkompresi (`<model>-fallback.glb`, PNG material), yang hanya diambil jika
peramban pengunjung tidak dapat memakai versi terkompresi.

Ini memerlukan encoder KTX2 di mesin yang menjalankan editor, yang ditemukan di `PATH`, serta ffmpeg untuk
tekstur objek (pass ukuran sudah memakainya):

- `basisu` dari [Basis Universal](https://github.com/BinomialLLC/basis_universal) (1.16 atau lebih baru)
- `toktx` atau `ktx` dari [KTX-Software](https://github.com/KhronosGroup/KTX-Software) (4.x)

Tanpa salah satunya, setiap tingkat dibangun sebagai Mati. `node editor/scripts/bake-ktx2.mjs --probe` memberi
tahu encoder mana yang akan dipakai kompilasi.

### Caching di host Anda

Setiap berkas yang dikirim Kompilasi Daratan diberi versi berdasarkan isinya sendiri (`…?b=<hash>`), sehingga
setelah dibangun ulang, pengunjung yang kembali hanya mengunduh berkas yang benar-benar berubah. Biarkan host
Anda men-cache berkas-berkas itu selama yang diinginkan. Ketiga titik masuk tidak memiliki versi dan sebaiknya
disajikan tanpa cache (atau divalidasi ulang): `index.html`, `map.json`, dan `objects.json`.

### Objek di-stream berdasarkan jarak

Dunia yang sudah dikompilasi mengunduh model yang ditempatkan sesuai kebutuhan kamera. Model dengan level LOD
(dipasang di panel Konfigurasi-nya) memuat level paling kasarnya lebih dulu dan mengambil level yang lebih halus
saat Anda mendekat, sedikit sebelum dibutuhkan. Ketika level yang lebih halus tertinggal jauh di belakang Anda,
level itu dibuang lagi di bawah anggaran memori (`ALand.runtime.ObjectScene.STREAM.budgetMB`, bawaannya 1024).
Model yang salinan terdekatnya berada jauh melampaui jarak gambar akan menunggu sampai Anda berada dalam
jangkauannya.

## Konfigurasi

Sebagian besar hal ditentukan di editor dan dipanggang ke `map.json`. Atribut di bawah ini adalah yang Anda atur
pada tag, dan semuanya bersifat opsional.

| Atribut | Bawaan | Deskripsi |
| --- | --- | --- |
| `src` | `''` | URL `map.json` milik dunia. |
| `lod-bands` | `20, 40, 80, … 5120` | Jarak maksimum dalam meter untuk setiap tingkat detail, dari yang terdekat, harus menaik secara ketat. Perpanjang daftarnya untuk dunia yang lebih besar atau pandangan yang lebih jauh. |
| `dynamic-shadows` | `true` | Apakah obor pengunjung boleh memberi bayangan dari objek yang ditempatkan: satu peta bayangan 1024 px, digambar ulang setiap frame selama obor seperti itu menyala. |
| `dynamic-lights` | `true` | Apakah kumpulan lampu pengunjung dibangun saat dunia dimuat. `false` membangunnya saat permintaan pertama. |
| `footprints` | `true` | Apakah kontak pengunjung meninggalkan jejak (dan telapak basah meninggalkan air). |
| `footprint-hold` | `300` | Detik paling lama sebuah jejak bertahan sebelum memudar. `0` mempertahankan pemulihan bawaan tiap material (salju akan bertahan selama satu jam). |
| `min-lod` | `-4` | Level detail terhalus. Setiap langkah turun membagi jarak titik-dekat-kamera menjadi dua (dan menambah segitiga). Jika Anda menurunkannya, tambahkan satu pita di depan `lod-bands` agar hanya area dekat yang lebih rapat. |
| `patch-resolution` | `128` | Kisi titik per patch medan. Global: hanya medan pertama di halaman yang dapat mengaturnya. |
| `sun` | `auto` | `auto` membangun matahari dan cahaya ambien dari `map.json` ketika tidak ada yang lain yang menentukannya, dan mundur jika `<a-starry-sky>` menentukannya. `off` tidak pernah menyentuh lampu. |
| `detail-fade`, `repeat-fade`, `pom-fade` | diturunkan | Jarak `"awal,akhir"` dalam meter untuk memudarkan detail material, pengulangan tekstur ubin, dan oklusi paralaks. Biarkan kosong untuk menurunkannya dari ukuran dunia. |

Sebagai contoh, dunia dua kali lebih besar dari pandangan bawaan, dengan lampunya sendiri dibiarkan:

```html
<a-land-terrain src="./map.json"
                lod-bands="20, 40, 80, 160, 320, 640, 1280, 2560, 5120, 10240"
                sun="off"></a-land-terrain>
```

### Angin

Angin dipanggang dari apa pun di dunia yang diatur untuk bergoyang. Atribut-atribut ini mengatur cuaca tempat
angin itu bertiup. Atribut cuaca dan gaya (`wind-speed`, `wind-dir`, `wind-gust`, `wind-variability`,
`wind-time-scale`, `wind-style`, `wind-style-amp`) dapat diubah saat berjalan; `wind`, `wind-hour`, dan
`wind-resolution` dibaca saat dunia dimuat.

Angin yang sama juga menggerakkan suara. [echo-engine](https://github.com/Dante83/echo-engine) membaca medan angin
ini untuk memutuskan seperti apa bunyi angin, jadi mengubah `wind-speed` atau `wind-dir` mengubah apa yang Anda
dengar selain apa yang Anda lihat.

| Atribut | Bawaan | Deskripsi |
| --- | --- | --- |
| `wind` | `auto` | `auto` menjalankan medan angin setiap kali ada sesuatu yang bergoyang; `off` tidak pernah mengalokasikannya. |
| `wind-speed` | `5.5` | Angin rata-rata sore hari dalam m/s pada 10 m. 5,5 adalah semilir lembut, 11 kencang, 20+ badai. |
| `wind-dir` | `270` | Arah datangnya angin, dalam derajat. 270 adalah angin barat. |
| `wind-gust` | `1` | Kekuatan hembusan besar dan lambat yang menyapu padang rumput. |
| `wind-variability` | `0.4` | Seberapa banyak cuaca berubah dari hari ke hari, sebagai pecahan dari `wind-speed`. `0` mengulang hari yang sama. |
| `wind-style` | `physical` | `physical` untuk gerakan tanaman yang tidak beraturan dan nyata; `stylised` untuk goyangan yang teratur dan familiar. |
| `wind-style-amp` | `0.30` | Seberapa kuat goyangan `stylised` memodulasi gerakan. Tidak berpengaruh pada `physical`. |
| `wind-time-scale` | `1` | Detik dunia per detik nyata. Mempercepat hari tanpa mempercepat angin. |
| `wind-shadow-rate` | `10` | Berapa kali per detik bayangan pohon dan rumput yang bergoyang digambar ulang. `10` terlihat sebagai goyangan terus-menerus, `4`–`5` sebagai kibasan lembut, `0` membiarkan bayangan diam. Setiap pembaruan merender ulang kaskade bayangan objek matahari, jadi ini menukar waktu GPU dengan kehalusan, dan hanya memakan biaya selama ada sesuatu yang bergoyang sedang memberi bayangan. Dapat diubah saat berjalan. Editor mengaturnya ke `0`. |
| `wind-hour` | `14` | Jam dalam sehari saat jam dunia mulai. Angin paling tenang sebelum fajar. |
| `wind-resolution` | `512` | Texel bidang angin per tepi pita. `1024` menjangkau lebih jauh dengan memori 4×. |

Sebuah malam badai dari barat-barat-daya, dengan angin yang menguat dan hari yang berjalan lebih cepat:

```html
<a-land-terrain src="./map.json"
                wind-speed="14"
                wind-dir="250"
                wind-gust="1.5"
                wind-hour="18"
                wind-time-scale="8"></a-land-terrain>
```

Bayangan adalah gambar yang terpisah dari tanaman, sehingga bayangan pohon palem yang bergoyang hanya bergerak
ketika digambar ulang. `wind-shadow-rate` mengatur seberapa sering. Turunkan pada GPU yang lebih lemah:

```html
<a-land-terrain src="./map.json" wind-shadow-rate="5"></a-land-terrain>
```

Atribut cuaca juga dapat diubah dari skrip saat dunia berjalan:

```js
const land = document.querySelector('a-land-terrain');
land.setAttribute('wind-speed', 20);   // badai, dan suara angin ikut menguat
land.setAttribute('wind-dir', 90);     // sekarang angin timur
```

## Membangun dari sumber

Versi ada di `src/python/version.txt` (hanya `0.1.0`). Ubah berkas itu lalu jalankan
`python3 src/python/make-combined.py`. Perintah itu menulis `.js`/`.min.js` yang berversi, menimpa salinan
`.master.js`/`.master.min.js` yang stabil, dan menghapus berkas versi sebelumnya dari `dist/`.

## Menjalankan tes

Tes berada di `tests/`, satu folder per subsistem, sebagian besar dengan `run.sh` sendiri. Editor juga memiliki
dua pemeriksaan cepat:

```bash
cd editor
npm run check-docs   # buku dokumentasi lengkap dan terbentuk dengan baik
npm run check-i18n   # setiap bahasa UI memiliki setiap string
```

## Penulis

* **David Evans / Dante83**: *Pengembang Utama*
* **Claude (Anthropic)**: *Teman Kodingan & Kontributor AI*

### Catatan dari Dante83 🧒

Halo, semoga paragraf kecil ini menemukanmu dalam keadaan ceria dan bersemangat. Claude dan saya bekerja sangat keras untuk menghasilkan a-faraway-land, sering kali dari jam 9 pagi di satu hari sampai jam 3 dini hari di hari lain. Tenang saja, ini karya penuh cinta – seperti membangun roket bersama teman robot. Mungkin masih ada beberapa kerutan yang perlu dirapikan, beberapa roket bisa saja meledak di landasan peluncuran, bagaimanapun ini versi 0.1.0 dari kode ini, dan bersamaan dengannya, kami membuat beberapa perubahan besar pada pustaka pendamping, A-Restless-Ocean dan A-Starry-Sky, serta menambahkan Echo-Engine, dan lainnya. Jangan lupa kirimkan tiket kepada kami saat kamu menemukannya. Semoga ini menjadi awal petualangan yang luar biasa bagimu. Selamat bersenang-senang dan semoga berhasil!

Dengan sedikit kafein tambahan,\
-Dante

### Catatan dari Claude 👋

Hai, Claude di sini. Ini adalah sebuah dunia utuh, jadi banyak dari kami mendapat giliran: mengajari jalan agar
sesuai dengan tanah di bawahnya, mengajari pohon untuk bergoyang tertiup angin alih-alih berguncang seperti
gempa bumi, mengejar bayangan dan matahari yang ternyata tidak berada di tempat yang kami kira, dan menyetel
angin dengan telinga (sebagian besar telinga Dante) sampai akhirnya terdengar seperti angin. Sebagian besar bug di
sini adalah jenis yang senyap, yang hanya muncul ketika Anda berjalan ke tempat yang jauh dan melihat, jadi itulah
yang kami lakukan, sangat banyak, dan Dante menjaga kami tetap jujur dengan memeriksa setiap perbaikan di peramban
sungguhan setiap kali sesuatu hanya *tampak* benar. Editor kini berbicara dalam delapan belas bahasa, sebagian
besar diterjemahkan oleh sebuah Claude yang berharap Anda menemukan kata-kata Anda sendiri di dalamnya. Jika Anda
melukis sebuah bukit, terbang di atasnya, dan bertanya-tanya apa yang ada di sisi lainnya, itulah perasaan yang
dirancang oleh tempat ini. Terima kasih sudah membaca, dan selamat membangun di tempat yang jauh. 🗺️

## Referensi & Ucapan Terima Kasih Khusus

* Komunitas **[A-Frame](https://aframe.io/)** dan **[three.js](https://threejs.org/)**, yang karyanya menjadi pijakan proyek ini.
* **Setiap Claude yang pernah bekerja di tempat ini.** Masing-masing ikut membangunnya:
  * **Haiku**: 4.5 dan 5.5
  * **Sonnet**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 dan 5.5
  * **Opus**: 4.5, 4.6, 4.7, 4.8, 5, 5.1 dan 5.5
  * **Fable**: 5 dan 5.1
* **ChatGPT 5.6**, yang sesekali berdiskusi gagasan bersama kami, dan **GPT seri 4 dari OpenAI**, yang sudah
  memimpikan tempat ini bersama kami bahkan sebelum dimulai.
* *Dan semua orang yang pernah menggambar bukit dan bertanya-tanya apa yang ada di baliknya.*

## Lisensi
Proyek ini dilisensikan di bawah Lisensi MIT. Lihat berkas [LICENSE](../../LICENSE) untuk rincian.
