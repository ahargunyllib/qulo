# **Product Requirements Document (PRD)**

## **Product: Billiard POS SaaS (Qulo)**

## **Version: MVP**

---

# 1. **Overview**

Qulo adalah aplikasi POS & manajemen meja untuk tempat billiard yang fokus pada kesederhanaan, kecepatan, dan kemudahan penggunaan. MVP ini mencakup pengelolaan sesi bermain berbasis timestamp (tanpa realtime), pencatatan pesanan F&B, checkout, dan laporan dasar.

---

# 2. **Goals & Non‑Goals**

## **Goals (MVP)**

* Mengelola meja billiard: start, stop, pindah meja, lihat status.
* Menghitung biaya otomatis berdasarkan durasi dan tarif.
* Mencatat pesanan makanan/minuman dalam sesi.
* Melakukan checkout dan menghasilkan receipt (HTML/PDF).
* Menyediakan laporan dasar: pendapatan harian, penggunaan meja.
* Menyediakan halaman admin untuk mengelola menu, tarif, meja, dan user.
* Mendukung login + role (Admin & Kasir).

## **Non‑Goals**

* Tidak ada realtime (WebSocket/Firebase/MQTT).
* Tidak ada integrasi printer fisik / cash drawer.
* Tidak ada payment gateway.
* Tidak ada multi-venue / franchise.
* Tidak ada inventory advanced.

---

# 3. **User Personas**

### **1. Kasir**

* Mengelola meja
* Menambah pesanan F&B
* Melakukan checkout
* Melihat laporan harian

### **2. Admin**

* Mengelola menu, meja, tarif, user
* Melihat laporan lengkap
* Mengatur konfigurasi harga & diskon

---

# 4. **Core Features (MVP Scope)**

## **4.1 Manajemen Meja**

* Lihat seluruh meja + status: *Idle, Active, Reserved, Done*
* Start session (simpan start_time)
* Stop session (simpan end_time → hitung durasi → hitung biaya)
* Pindah meja ke meja lain
* Reservasi manual (tanpa countdown)

## **4.2 Perhitungan Durasi & Tarif**

* Hitung durasi berdasarkan: `end_time - start_time`
* Terapkan rounding: 1 / 5 / 10 / 15 menit
* Minimum charge
* Tarif berbeda per meja (VIP/reguler)

## **4.3 POS F&B**

* Tambah pesanan ke sesi aktif
* Edit / hapus pesanan
* Item F&B memiliki harga tetap

## **4.4 Checkout**

* Menampilkan total sesi + F&B
* Metode pembayaran: Cash, E-Wallet (manual)
* Menandai sesi sebagai *paid*
* Menghasilkan receipt PDF/HTML

## **4.5 Laporan**

* Laporan pendapatan harian
* Laporan penggunaan meja (total durasi & total transaksi)
* Laporan item terlaris

## **4.6 Admin Panel**

* CRUD menu items
* CRUD meja
* CRUD pricing
* CRUD user (Admin/Kasir)

---

# 5. **System Requirements**

## **Frontend**

* React (SPA)
* Tablet-first design
* TanStack Query untuk data fetching
* Auth via cookie session

## **Backend**

* Bun runtime
* Effect (effect-ts) untuk domain logic
* REST API
* PostgreSQL
* Cookie session

## **Storage**

* Receipts disimpan sebagai HTML/PDF (local folder atau S3-compatible)

---
