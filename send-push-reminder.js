// Skrip Node.js gratis untuk dijalankan via GitHub Actions Cron / Cloudflare Worker
// Mengecek pegawai yang belum absen pada pukul 08:00 & 17:30 WIB lalu menembakkan Web Push ke HP pegawai

const webpush = require("web-push");

// Isi VAPID Keys gratis (generate sekali lewat: npx web-push generate-vapid-keys)
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "ISI_VAPID_PUBLIC_KEY_ANDA";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "ISI_VAPID_PRIVATE_KEY_ANDA";
const PROJECT_ID = "e-cuti-kpknl-pekanbaru";
const APP_ID = "e-cuti-kpknl-pekanbaru";

const DEFAULT_HOLIDAYS = new Set([
    "2025-01-01", "2025-01-27", "2025-01-29", "2025-03-29", "2025-03-31",
    "2025-04-01", "2025-04-18", "2025-05-01", "2025-05-12", "2025-05-29",
    "2025-06-01", "2025-06-06", "2025-06-27", "2025-08-17", "2025-09-05",
    "2025-12-25",
    "2026-01-01", "2026-01-16", "2026-02-17", "2026-03-19", "2026-03-20",
    "2026-03-21", "2026-04-03", "2026-05-01", "2026-05-14", "2026-05-27",
    "2026-05-31", "2026-06-01", "2026-06-16", "2026-08-17", "2026-08-25",
    "2026-12-25"
]);

webpush.setVapidDetails(
    "mailto:kpknlpekanbaru@kemenkeu.go.id",
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
);

function getTodayWibISO() {
    const wib = new Date(Date.now() + 7 * 3600 * 1000);
    return wib.toISOString().slice(0, 10);
}

function isWeekendWib(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return dow === 0 || dow === 6;
}

async function fetchCustomHolidays() {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/artifacts/${APP_ID}/public/data/app_settings/global_config`;
    try {
        const res = await fetch(url);
        if (!res.ok) return {};
        const json = await res.json();
        const mapFields = json.fields?.customHolidays?.mapValue?.fields || {};
        const result = {};
        for (const [k, v] of Object.entries(mapFields)) {
            result[k] = v.stringValue || "Libur";
        }
        return result;
    } catch (e) {
        return {};
    }
}

async function fetchCollection(col) {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/artifacts/${APP_ID}/public/data/${col}?pageSize=500`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const json = await res.json();
    return (json.documents || []).map((doc) => {
        const obj = {};
        for (const [k, v] of Object.entries(doc.fields || {})) {
            obj[k] = v.stringValue ?? v.integerValue ?? v.booleanValue ?? "";
        }
        return obj;
    });
}

async function runReminderJob() {
    const today = getTodayWibISO();
    const wibHour = new Date(Date.now() + 7 * 3600 * 1000).getUTCHours();
    const mode = wibHour < 12 ? "MASUK" : "PULANG";

    const [users, absensi, rekap, shifts, subs, customHolidays] = await Promise.all([
        fetchCollection("users_ppnpn"),
        fetchCollection("absensi_harian"),
        fetchCollection("pengajuan_cuti"),
        fetchCollection("jadwal_shift_satpam"),
        fetchCollection("push_subscriptions"),
        fetchCustomHolidays()
    ]);

    const isHolidayOrWeekend = isWeekendWib(today) || DEFAULT_HOLIDAYS.has(today) || Boolean(customHolidays[today]);

    for (const sub of subs) {
        if (!sub.subscriptionJson) continue;
        const user = users.find((u) => u.id === sub.userId && u.status === "active");
        if (!user) continue;

        const isSatpam = String(user.jabatan || "").toLowerCase().includes("satpam");
        if (isSatpam) {
            const shiftRec = shifts.find((s) => s.userId === user.id && s.tanggal === today);
            if (!shiftRec || shiftRec.shift === "OFF") continue;
        } else if (isHolidayOrWeekend) {
            continue;
        }

        const onLeave = rekap.some(
            (r) =>
                r.userId === user.id &&
                (r.jenisCuti === "Dinas Luar" || r.status === "Disetujui / Terverifikasi") &&
                today >= r.tglMulai &&
                today <= r.tglSelesai
        );
        if (onLeave) continue;

        const rec = absensi.find((a) => a.userId === user.id && a.tanggal === today);
        const needNotify = mode === "MASUK" ? !rec?.jamMasuk : Boolean(rec?.jamMasuk && !rec?.jamPulang);
        if (!needNotify) continue;

        const message =
            mode === "MASUK"
                ? `Halo ${user.nama}, Anda belum melakukan Absen Masuk hari ini.`
                : `Halo ${user.nama}, jangan lupa melakukan Absen Pulang hari ini.`;

        try {
            await webpush.sendNotification(
                JSON.parse(sub.subscriptionJson),
                JSON.stringify({
                    title: `Pengingat Absen ${mode === "MASUK" ? "Masuk" : "Pulang"} • KPKNL Pekanbaru`,
                    body: message,
                    url: "./index.html"
                })
            );
            console.log(`Terkirim ke ${user.nama}`);
        } catch (err) {
            console.error(`Gagal kirim ke ${user.nama}:`, err.message);
        }
    }
}

runReminderJob();
