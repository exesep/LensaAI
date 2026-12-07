# Lensa — chat AI dengan foto, ditenagai OpenCode

Lensa adalah web chat ringan yang bisa **melihat foto**. Tanya apa saja, tempel gambar dari clipboard, seret file ke composer, atau ambil foto dengan kamera. Model vision akan membaca isi gambar, membacakan teks, atau membuat caption.

Tampilan berbahasa Indonesia, tema gelap dengan aksen lime, dan dibuat agar nyaman dipakai di HP maupun desktop.

## Kenapa ringan?

- **Backend:** Python standard library saja — tanpa pip, Node, Bun, atau npm.
- **Frontend:** HTML, CSS, dan JavaScript biasa — tanpa build step.
- **AI:** OpenCode dijalankan sebagai proses privat di `127.0.0.1`; Lensa mem-proxy percakapan dan foto ke API-nya.

## Yang perlu disiapkan

1. **Python 3.10+** (di Termux: `pkg install python`).
2. **OpenCode** sudah terpasang dan sudah login/terautentikasi dengan penyedia model.
3. Model yang mendukung input gambar. Lensa menandai model seperti ini dengan label **Bisa foto**; default-nya `opencode/deepseek-v4.1-flash-free`.

## Menjalankan

```bash
cd ai-web
./start.sh
# buka http://localhost:8088
```

Atau langsung:

```bash
python3 server.py
```

Opsi yang sering dipakai:

```bash
python3 server.py --port 8090                 # ganti port web
python3 server.py --model opencode/xxxx       # model awal
python3 server.py --host 0.0.0.0              # buka ke LAN (hati-hati)
python3 server.py --workspace ~/lensa-kerja   # folder kerja tools OpenCode
```

### Membuka dari HP lain di Wi-Fi yang sama

```bash
LENSA_HOST=0.0.0.0 ./start.sh
```

Lalu buka alamat IP perangkat yang ditampilkan. **Peringatan:** server web tidak punya login. Siapa pun di jaringan yang sama bisa memakai AI dan tool-nya. Gunakan hanya di jaringan tepercaya. Jangan meneruskan port ini ke internet.

## Cara memakai foto

- Klik ikon gambar untuk memilih file, ikon kamera untuk memotret, atau tempel (`Ctrl+V`) gambar.
- Bisa juga seret dan lepaskan foto ke kotak pesan.
- Maksimal **4 foto per pesan**, masing-masing hingga **12 MB**. Foto besar otomatis diperkecil di browser (sisi terpanjang 1600 px) sebelum dikirim.
- Format: PNG, JPG, WEBP, GIF.
- Jika model yang dipilih tidak bisa melihat gambar, Lensa menampilkan peringatan dan menawarkan model yang bisa foto.
- Klik foto di percakapan untuk melihat versi besar.

Foto dikirim ke model melalui OpenCode. Server Lensa menyimpannya di riwayat sesi OpenCode agar bisa ditampilkan lagi; tidak ada unggahan ke server lain selain penyedia model yang dipakai.

## Fitur

- Riwayat percakapan di sidebar, ganti judul, hapus percakapan.
- Pemilih model dengan penanda kemampuan foto.
- Streaming jawaban (polling cepat), tombol berhenti, dan penanda proses berpikir/tool.
- Dialog izin saat OpenCode ingin menjalankan tool.
- Render Markdown: judul, daftar, tabel, kutipan, blok kode + tombol salin.
- Responsif untuk HP, sidebar geser, lightbox foto, dan notifikasi ringkas.
- **Download semua file:** halaman `/download` (atau tombol di sidebar) membuat ZIP source + aset web tanpa log, kata sandi, sesi, cache, atau data kerja privat.

## Struktur

```
ai-web/
  server.py              # backend stdlib + proxy OpenCode
  start.sh               # skrip mulai
  public/
    index.html           # kerangka UI
    styles.css           # tema gelap lime
    app.js               # state, chat, polling, modal, unggah foto
    markdown.js          # renderer Markdown yang aman
    images.js            # kompresi foto di browser
    download.html        # halaman paket download source web
    logo.svg
  workspace/             # folder kerja tools (dibuat otomatis)
  data/                  # log + pid server OpenCode privat
```

## API ringkas

| Metode | Path | Fungsi |
| --- | --- | --- |
| `GET` | `/api/bootstrap` | info aplikasi, model, sesi, batas unggahan |
| `GET` | `/api/health` | status server OpenCode |
| `GET` | `/api/sessions` | daftar percakapan Lensa |
| `POST` | `/api/sessions` | buat sesi dengan model |
| `GET` | `/api/sessions/<id>` | riwayat + status + izin tertunda |
| `PATCH` | `/api/sessions/<id>` | ganti judul |
| `DELETE` | `/api/sessions/<id>` | hapus sesi |
| `POST` | `/api/sessions/<id>/messages` | kirim teks + foto (data URL) |
| `GET` | `/api/sessions/<id>/poll` | polling jawaban asisten |
| `POST` | `/api/sessions/<id>/model` | ganti model sesi |
| `POST` | `/api/sessions/<id>/interrupt` | hentikan jawaban |
| `POST` | `/api/sessions/<id>/permissions/<rid>` | balas izin tool |
| `GET` | `/api/media/<sid>/<mid>/<n>` | tampilkan foto dari riwayat |
| `GET` | `/download` | halaman download paket source web |
| `GET` | `/api/download-all` | ZIP source + aset, tanpa `data/`, `workspace/`, cache, atau secrets |

Sesi difilter berdasarkan folder `workspace` Lensa. Lensa tidak menampilkan atau menyentuh sesi OpenCode lain di perangkat yang sama.

## Keamanan dan batasan

- Bind default hanya `127.0.0.1`. Mode LAN harus dinyalakan sadar dan tanpa autentikasi web.
- Kata sandi server OpenCode privat tidak pernah dikirim ke browser.
- Konten asisten di-escape sebelum dirender; hanya Markdown buatan renderer Lensa yang ditampilkan.
- Foto disimpan sebagai bagian dari pesan OpenCode; hapus percakapan untuk menghapusnya dari riwayat.
- Ini alat pribadi, bukan layanan multi-pengguna. Tidak ada akun, enkripsi at-rest, atau audit keamanan.
- AI bisa salah. Periksa informasi penting, terutama teks hasil OCR.

## Troubleshooting

**"Perintah 'opencode' tidak ditemukan"** — pasang OpenCode, lalu pastikan `opencode --version` berhasil. Jika lokasinya tidak ada di `PATH`, jalankan dengan `OPENCODE_BIN=/path/ke/opencode ./start.sh`.

**Model kosong / OpenCode tidak terjangkau** — buka `data/opencode.log`. Model kadang butuh beberapa detik setelah server OpenCode baru naik; tombol **Coba lagi** akan mengulanginya.

**Model tidak bisa foto** — pilih model dengan label **Bisa foto** di pojok kanan atas. Beberapa model teks tetap bisa menjawab, tetapi gambar akan diabaikan atau ditolak.

**Foto gagal diunggah** — pastikan format PNG/JPG/WEBP/GIF dan ukurannya di bawah 12 MB setelah dikompres. Coba pilih ulang fotonya.

## Lisensi

MIT — lihat `LICENSE`. Versi ada di `VERSION`.
