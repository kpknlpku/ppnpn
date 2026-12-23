const CACHE_NAME = "absensi-ppnpn-kpknl-pku-v5";
const ASSETS_TO_CACHE = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon.svg"
];

// Penyimpanan sementara status absensi di memori Service Worker agar dapat dicek di latar belakang
let swReminderState = {
  userId: null,
  nama: "",
  jabatan: "",
  isSatpam: false,
  todayIso: "",
  shiftToday: null,
  hasCheckedIn: false,
  hasCheckedOut: false,
  onLeaveToday: false,
  openOvernightShiftDate: null,
  notifiedTags: {}
};

// Instalasi Service Worker dan penyimpanan aset dasar ke cache
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE)).catch(() => {})
  );
  self.skipWaiting();
});

// Pembersihan cache versi lama saat Service Worker aktif & mulai pengecekan latar belakang
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// Strategi Network-First dengan fallback ke Cache untuk dukungan offline
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

// Menerima sinkronisasi jadwal & status absensi dari halaman utama (index.html)
self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "SYNC_REMINDER_STATE" && msg.payload) {
    swReminderState = {
      ...swReminderState,
      ...msg.payload,
      notifiedTags: swReminderState.notifiedTags || {}
    };
    evaluateAndShowSystemBarNotification();
  }

  if (msg.type === "SHOW_NATIVE_NOTIFICATION" && msg.payload) {
    const { title, body, tag } = msg.payload;
    event.waitUntil(displayAndroidIosStatusBarNotification(title, body, tag));
  }
});

// Periodic Background Sync (jika didukung browser Android Chrome untuk bangun berkala)
self.addEventListener("periodicsync", (event) => {
  if (event.tag === "kpknl-pku-attendance-check") {
    event.waitUntil(evaluateAndShowSystemBarNotification());
  }
});

// Background Sync fallback saat koneksi kembali aktif
self.addEventListener("sync", (event) => {
  if (event.tag === "kpknl-pku-attendance-sync") {
    event.waitUntil(evaluateAndShowSystemBarNotification());
  }
});

// Hitung waktu WIB saat ini (UTC+7)
function getWibNowParts() {
  const wib = new Date(Date.now() + 7 * 3600 * 1000);
  const year = wib.getUTCFullYear();
  const month = wib.getUTCMonth() + 1;
  const day = wib.getUTCDate();
  return {
    isoDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    dayOfWeek: wib.getUTCDay(),
    hours: wib.getUTCHours(),
    minutes: wib.getUTCMinutes()
  };
}

// Tampilkan notifikasi langsung ke bilah notifikasi (status bar & lockscreen HP)
async function displayAndroidIosStatusBarNotification(title, body, tagKey) {
  if (!self.registration || typeof self.registration.showNotification !== "function") return;
  return self.registration.showNotification(title, {
    body,
    icon: "./icon.svg",
    badge: "./icon.svg",
    tag: tagKey || "kpknl-pku-reminder",
    renotify: true,
    requireInteraction: true,
    silent: false,
    vibrate: [500, 200, 500, 200, 800],
    actions: [
      { action: "open_absensi", title: "Buka Presensi GPS" }
    ]
  });
}

// Evaluasi jadwal absensi di latar belakang dan kirim ke bilah notifikasi HP
async function evaluateAndShowSystemBarNotification() {
  const st = swReminderState;
  if (!st || !st.userId || st.onLeaveToday) return;

  const wib = getWibNowParts();
  // Hanya cek jika tanggal masih sesuai hari berjalan
  if (st.todayIso && st.todayIso !== wib.isoDate) return;

  const sendOnce = async (tag, title, body) => {
    if (st.notifiedTags[tag]) return;
    st.notifiedTags[tag] = true;
    await displayAndroidIosStatusBarNotification(title, body, tag);
  };

  // 1. Shift Malam kemarin belum absen pulang (> 07:00 WIB)
  if (st.openOvernightShiftDate && wib.hours >= 7) {
    await sendOnce(
      `sw_out_malam_${st.userId}_${st.openOvernightShiftDate}`,
      "Pengingat Absen Pulang Shift Malam",
      `Halo ${st.nama}, Anda belum melakukan Absen Pulang shift malam (${st.openOvernightShiftDate}).`
    );
    return;
  }

  if (st.isSatpam) {
    if (st.shiftToday === "OFF") return;
    if (st.shiftToday === "MALAM") {
      if (!st.hasCheckedIn && wib.hours >= 18) {
        await sendOnce(
          `sw_in_malam_${st.userId}_${wib.isoDate}`,
          "Pengingat Absen Masuk Shift Malam",
          `Halo ${st.nama}, sudah pukul 18:00 WIB. Segera lakukan Absen Masuk Shift Malam.`
        );
      }
      return;
    }
    if (!st.hasCheckedIn && wib.hours >= 8) {
      await sendOnce(
        `sw_in_satpam_${st.userId}_${wib.isoDate}`,
        "Pengingat Absen Masuk (08:00 WIB)",
        `Halo ${st.nama}, Anda belum melakukan Absen Masuk hari ini.`
      );
      return;
    }
    if (st.hasCheckedIn && !st.hasCheckedOut && wib.hours >= 18) {
      await sendOnce(
        `sw_out_satpam_${st.userId}_${wib.isoDate}`,
        "Pengingat Absen Pulang (18:00 WIB)",
        `Halo ${st.nama}, jangan lupa melakukan Absen Pulang Shift Pagi.`
      );
    }
    return;
  }

  // Pegawai Reguler (Senin - Jumat)
  if (wib.dayOfWeek === 0 || wib.dayOfWeek === 6) return;

  if (!st.hasCheckedIn && wib.hours >= 8) {
    await sendOnce(
      `sw_in_reg_${st.userId}_${wib.isoDate}`,
      "Pengingat Absen Masuk (08:00 WIB)",
      `Halo ${st.nama}, sudah pukul 08:00 WIB. Segera lakukan presensi masuk GPS.`
    );
    return;
  }

  const past1730 = wib.hours > 17 || (wib.hours === 17 && wib.minutes >= 30);
  if (st.hasCheckedIn && !st.hasCheckedOut && past1730) {
    await sendOnce(
      `sw_out_reg_${st.userId}_${wib.isoDate}`,
      "Pengingat Absen Pulang (17:30 WIB)",
      `Halo ${st.nama}, sudah pukul 17:30 WIB. Segera tekan tombol Absen Pulang.`
    );
  }
}

// Interval pengecekan latar belakang selama Service Worker aktif di memori HP
setInterval(() => {
  evaluateAndShowSystemBarNotification();
}, 60 * 1000);

// Dukungan Push Notification Latar Belakang dari Server (Web Push / VAPID)
self.addEventListener("push", (event) => {
  let payload = {
    title: "Pengingat Presensi KPKNL Pekanbaru",
    body: "Segera lakukan presensi GPS Anda sekarang."
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      payload.title = parsed.title || payload.title;
      payload.body = parsed.body || payload.body;
    }
  } catch (e) {
    if (event.data) payload.body = event.data.text();
  }

  event.waitUntil(
    displayAndroidIosStatusBarNotification(payload.title, payload.body, "kpknl-pku-push-reminder")
  );
});

// Dukungan klik pada bilah notifikasi HP agar langsung membuka halaman Presensi GPS
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ("focus" in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow("./index.html");
    })
  );
});
