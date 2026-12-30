// Skrip Node.js gratis untuk dijalankan via GitHub Actions Cron / Cloudflare Worker
// Mengecek pegawai yang belum absen pada pukul 07:35 & 17:30 WIB lalu menembakkan Web Push ke HP pegawai

const webpush = require("web-push");

// Kunci VAPID dari GitHub Secrets (generate sekali lewat: npx web-push generate-vapid-keys)
let VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || "").trim();

const FIREBASE_API_KEY = (process.env.FIREBASE_API_KEY || "AIzaSyCdglJmrepY8fMqVnrdN8EPWouvoykI9oI").trim();
const PROJECT_ID = "e-cuti-kpknl-pekanbaru";
const APP_ID = "e-cuti-kpknl-pekanbaru";
const BASE_FIRESTORE_URL = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/artifacts/${APP_ID}/public/data`;

const DEFAULT_GCAL_HOLIDAY_ID = "id.indonesian#holiday@group.v.calendar.google.com";

const DEFAULT_HOLIDAYS = new Set([
    "2025-01-01", "2025-01-27", "2025-01-29", "2025-03-29", "2025-03-31",
    "2025-04-01", "2025-04-18", "2025-05-01", "2025-05-12", "2025-05-29",
    "2025-06-01", "2025-06-06", "2025-06-27", "2025-08-17", "2025-09-05",
    "2025-12-25",
    "2026-01-01", "2026-01-16", "2026-02-17", "2026-03-19", "2026-03-20",
    "2026-03-21", "2026-04-03", "2026-05-01", "2026-05-14", "2026-05-27",
    "2026-05-31", "2026-06-01", "2026-06-16", "2026-08-17", "2026-08-25",
    "2026-12-25",
    "2027-01-01", "2027-01-05", "2027-02-06", "2027-03-10", "2027-03-11",
    "2027-03-26", "2027-03-28", "2027-04-07", "2027-05-01", "2027-05-06",
    "2027-05-17", "2027-05-20", "2027-06-01", "2027-06-06", "2027-08-15",
    "2027-08-17", "2027-12-25"
]);

function getWibDateISO(offsetDays = 0) {
    const wib = new Date(Date.now() + 7 * 3600 * 1000 + offsetDays * 86400 * 1000);
    return wib.toISOString().slice(0, 10);
}

function isWeekendWib(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    return dow === 0 || dow === 6;
}

async function getFirebaseIdToken() {
    if (!FIREBASE_API_KEY) return "";
    try {
        const res = await fetch(
            `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ returnSecureToken: true })
            }
        );
        if (!res.ok) {
            console.warn(`Peringatan: Anonymous Auth gagal (HTTP ${res.status}), mencoba akses publik...`);
            return "";
        }
        const data = await res.json();
        return data.idToken || "";
    } catch (err) {
        console.warn("Peringatan: Gagal menghubungi Firebase Auth:", err.message);
        return "";
    }
}

function fromFsVal(obj) {
    if (!obj) return "";
    if ("stringValue" in obj) return obj.stringValue;
    if ("integerValue" in obj) return Number(obj.integerValue);
    if ("doubleValue" in obj) return Number(obj.doubleValue);
    if ("booleanValue" in obj) return Boolean(obj.booleanValue);
    if ("nullValue" in obj) return null;
    if ("arrayValue" in obj) return (obj.arrayValue.values || []).map(fromFsVal);
    if ("mapValue" in obj) {
        const res = {};
        for (const [k, v] of Object.entries(obj.mapValue.fields || {})) {
            res[k] = fromFsVal(v);
        }
        return res;
    }
    return "";
}

async function fetchGlobalConfig(idToken) {
    const url = `${BASE_FIRESTORE_URL}/app_settings/global_config`;
    try {
        const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
        const res = await fetch(url, { headers });
        if (!res.ok) return { customHolidays: {}, vapidPublicKey: "", gcalHolidayCalendarId: DEFAULT_GCAL_HOLIDAY_ID };
        const json = await res.json();
        const fields = json.fields || {};
        const customHolidays = fromFsVal(fields.customHolidays) || {};
        const vapidPublicKey = String(fromFsVal(fields.vapidPublicKey) || "").trim();
        const gcalHolidayCalendarId = String(fromFsVal(fields.gcalHolidayCalendarId) || DEFAULT_GCAL_HOLIDAY_ID).trim();
        return { customHolidays, vapidPublicKey, gcalHolidayCalendarId };
    } catch (e) {
        return { customHolidays: {}, vapidPublicKey: "", gcalHolidayCalendarId: DEFAULT_GCAL_HOLIDAY_ID };
    }
}

function parseIcsHolidayDates(icsText) {
    const dates = new Set();
    if (!icsText) return dates;
    const unfolded = icsText.replace(/\r?\n[ \t]/g, "");
    const events = unfolded.split("BEGIN:VEVENT").slice(1);
    for (const rawEv of events) {
        const startMatch = rawEv.match(/DTSTART(?:;[^:]*)?:(\d{8})/);
        if (!startMatch) continue;
        const sRaw = startMatch[1];
        const sy = Number(sRaw.slice(0, 4));
        const sm = Number(sRaw.slice(4, 6));
        const sd = Number(sRaw.slice(6, 8));
        const startUtc = Date.UTC(sy, sm - 1, sd);

        let endUtc = startUtc + 86400 * 1000;
        const endMatch = rawEv.match(/DTEND(?:;[^:]*)?:(\d{8})/);
        if (endMatch) {
            const eRaw = endMatch[1];
            const ey = Number(eRaw.slice(0, 4));
            const em = Number(eRaw.slice(4, 6));
            const ed = Number(eRaw.slice(6, 8));
            const parsedEnd = Date.UTC(ey, em - 1, ed);
            if (parsedEnd > startUtc) endUtc = parsedEnd;
        }

        for (let cur = startUtc; cur < endUtc; cur += 86400 * 1000) {
            dates.add(new Date(cur).toISOString().slice(0, 10));
        }
    }
    return dates;
}

async function fetchGoogleCalendarIcsHolidays(calendarId) {
    const targetId = (calendarId || DEFAULT_GCAL_HOLIDAY_ID).trim();
    if (!targetId) return new Set();
    const icsUrl = `https://calendar.google.com/calendar/ical/${encodeURIComponent(targetId)}/public/basic.ics`;
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(icsUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) {
            console.warn(`Peringatan: Google Calendar ICS mengembalikan HTTP ${res.status}, memakai daftar libur bawaan.`);
            return new Set();
        }
        const text = await res.text();
        const parsed = parseIcsHolidayDates(text);
        console.log(`Google Calendar (${targetId}): ${parsed.size} tanggal libur dimuat.`);
        return parsed;
    } catch (err) {
        console.warn("Peringatan: Gagal memuat Google Calendar ICS (memakai daftar bawaan):", err.message);
        return new Set();
    }
}

async function fetchCollection(col, idToken) {
    const url = `${BASE_FIRESTORE_URL}/${col}?pageSize=500`;
    const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
    const res = await fetch(url, { headers });
    if (!res.ok) {
        console.error(`Gagal membaca koleksi Firestore '${col}': HTTP ${res.status}`);
        return [];
    }
    const json = await res.json();
    return (json.documents || []).map((doc) => {
        const obj = {};
        for (const [k, v] of Object.entries(doc.fields || {})) {
            obj[k] = fromFsVal(v);
        }
        if (!obj.id && doc.name) {
            obj.id = doc.name.split("/").pop();
        }
        return obj;
    });
}

async function deleteExpiredSubscription(docId, idToken) {
    if (!docId) return;
    try {
        const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
        await fetch(`${BASE_FIRESTORE_URL}/push_subscriptions/${encodeURIComponent(docId)}`, {
            method: "DELETE",
            headers
        });
    } catch (e) {}
}

async function runReminderJob() {
    const idToken = await getFirebaseIdToken();
    const globalConfig = await fetchGlobalConfig(idToken);

    if (!VAPID_PUBLIC_KEY && globalConfig.vapidPublicKey) {
        VAPID_PUBLIC_KEY = globalConfig.vapidPublicKey;
    }

    if (
        !VAPID_PUBLIC_KEY ||
        !VAPID_PRIVATE_KEY ||
        VAPID_PUBLIC_KEY.includes("ISI_VAPID") ||
        VAPID_PRIVATE_KEY.includes("ISI_VAPID")
    ) {
        console.error("ERROR: VAPID_PUBLIC_KEY atau VAPID_PRIVATE_KEY belum diatur di GitHub Secrets!");
        process.exit(1);
    }

    // Verifikasi kecocokan pasangan kunci VAPID Public & Private secara matematis
    try {
        const crypto = require("crypto");
        const privBytes = Buffer.from(VAPID_PRIVATE_KEY, "base64url");
        const pubBytes = Buffer.from(VAPID_PUBLIC_KEY, "base64url");
        if (privBytes.length === 32 && pubBytes.length === 65) {
            const jwkPriv = {
                kty: "EC",
                crv: "P-256",
                d: VAPID_PRIVATE_KEY,
                x: pubBytes.subarray(1, 33).toString("base64url"),
                y: pubBytes.subarray(33, 65).toString("base64url")
            };
            // Jika x,y tidak cocok dengan d, Node crypto.createPrivateKey akan melempar error
            crypto.createPrivateKey({ key: jwkPriv, format: "jwk" });
        }
    } catch (keyErr) {
        console.error("ERROR VAPID KEY TIDAK COCOK: VAPID_PUBLIC_KEY dan VAPID_PRIVATE_KEY di GitHub Secrets bukan pasangan yang sama! Periksa huruf 'I' (kapital) vs 'l' (kecil).");
        process.exit(1);
    }

    webpush.setVapidDetails(
        "mailto:kpknlpekanbaru@kemenkeu.go.id",
        VAPID_PUBLIC_KEY,
        VAPID_PRIVATE_KEY
    );

    const today = getWibDateISO(0);
    const yesterday = getWibDateISO(-1);
    const wibHour = new Date(Date.now() + 7 * 3600 * 1000).getUTCHours();
    const isMorningRun = wibHour < 12;

    console.log(`Menjalankan Pengingat Push (${isMorningRun ? "PAGI" : "SORE"}) • Tanggal WIB: ${today} • Jam WIB: ${wibHour}:xx`);

    const [users, absensi, rekap, shifts, subs] = await Promise.all([
        fetchCollection("users_ppnpn", idToken),
        fetchCollection("absensi_harian", idToken),
        fetchCollection("pengajuan_cuti", idToken),
        fetchCollection("jadwal_shift_satpam", idToken),
        fetchCollection("push_subscriptions", idToken)
    ]);

    console.log(`Data dimuat: ${users.length} pegawai, ${subs.length} perangkat terdaftar push.`);

    const customHolidays = globalConfig.customHolidays || {};
    const gcalHolidays = await fetchGoogleCalendarIcsHolidays(globalConfig.gcalHolidayCalendarId);
    const isHolidayOrWeekend =
        isWeekendWib(today) ||
        DEFAULT_HOLIDAYS.has(today) ||
        Boolean(customHolidays[today]) ||
        gcalHolidays.has(today);

    let sentCount = 0;
    let skipCount = 0;
    let failCount = 0;

    for (const sub of subs) {
        if (!sub.subscriptionJson) {
            skipCount++;
            continue;
        }
        const user = users.find((u) => u.id === sub.userId && u.status === "active");
        if (!user) {
            skipCount++;
            continue;
        }

        const isSatpam = String(user.jabatan || "").toLowerCase().includes("satpam");

        // 1. Cek apakah Satpam masih punya Shift Malam kemarin yang belum Absen Pulang (saat pengecekan pagi)
        if (isSatpam && isMorningRun) {
            const yesterdayShift = shifts.find((s) => s.userId === user.id && s.tanggal === yesterday);
            const yesterdayRec = absensi.find((a) => a.userId === user.id && a.tanggal === yesterday);
            if (yesterdayShift?.shift === "MALAM" && yesterdayRec?.jamMasuk && !yesterdayRec?.jamPulang) {
                const delivered = await sendPushPayload(
                    sub,
                    user.nama,
                    "Pengingat Absen Pulang Shift Malam • KPKNL Pekanbaru",
                    `Halo ${user.nama}, jangan lupa melakukan Absen Pulang Shift Malam (${yesterday}).`,
                    `out-malam-${user.id}-${yesterday}`,
                    idToken
                );
                if (delivered) sentCount++;
                else failCount++;
                continue;
            }
        }

        // 2. Lewati jika pegawai sedang Cuti yang disetujui atau Dinas Luar hari ini
        const onLeave = rekap.some(
            (r) =>
                r.userId === user.id &&
                (r.jenisCuti === "Dinas Luar" || r.status === "Disetujui / Terverifikasi") &&
                today >= r.tglMulai &&
                today <= r.tglSelesai
        );
        if (onLeave) {
            skipCount++;
            continue;
        }

        const rec = absensi.find((a) => a.userId === user.id && a.tanggal === today);
        let notifTitle = "";
        let notifBody = "";
        let notifTag = "";

        if (isSatpam) {
            const shiftRec = shifts.find((s) => s.userId === user.id && s.tanggal === today);
            const shiftToday = shiftRec?.shift || "OFF";

            if (shiftToday === "OFF") {
                skipCount++;
                continue;
            }

            if (isMorningRun) {
                // Pagi (07:35 WIB): ingatkan Absen Masuk khusus Satpam Shift Pagi
                if (shiftToday === "PAGI" && !rec?.jamMasuk) {
                    notifTitle = "Pengingat Absen Masuk Shift Pagi • KPKNL Pekanbaru";
                    notifBody = `Halo ${user.nama}, Anda belum melakukan Absen Masuk Shift Pagi hari ini.`;
                    notifTag = `in-satpam-pagi-${user.id}-${today}`;
                }
            } else {
                // Sore (17:30 WIB):
                // - Jika Shift Malam: ingatkan Absen Masuk Shift Malam (18:00 WIB)
                // - Jika Shift Pagi: ingatkan Absen Pulang Shift Pagi
                if (shiftToday === "MALAM" && !rec?.jamMasuk) {
                    notifTitle = "Pengingat Absen Masuk Shift Malam • KPKNL Pekanbaru";
                    notifBody = `Halo ${user.nama}, 30 menit menjelang masuk Shift Malam (18:00 WIB) Anda belum melakukan Absen Masuk.`;
                    notifTag = `in-satpam-malam-${user.id}-${today}`;
                } else if (shiftToday === "PAGI" && rec?.jamMasuk && !rec?.jamPulang) {
                    notifTitle = "Pengingat Absen Pulang Shift Pagi • KPKNL Pekanbaru";
                    notifBody = `Halo ${user.nama}, jangan lupa melakukan Absen Pulang Shift Pagi hari ini.`;
                    notifTag = `out-satpam-pagi-${user.id}-${today}`;
                }
            }
        } else {
            // Pegawai Non-Satpam (Senin-Jumat non-libur)
            if (isHolidayOrWeekend) {
                skipCount++;
                continue;
            }

            if (isMorningRun) {
                if (!rec?.jamMasuk) {
                    notifTitle = "Pengingat Absen Masuk • KPKNL Pekanbaru";
                    notifBody = `Halo ${user.nama}, Anda belum melakukan Absen Masuk hari ini. Segera lakukan presensi GPS sebelum pukul 08:00 WIB.`;
                    notifTag = `in-reg-${user.id}-${today}`;
                }
            } else {
                if (rec?.jamMasuk && !rec?.jamPulang) {
                    notifTitle = "Pengingat Absen Pulang • KPKNL Pekanbaru";
                    notifBody = `Halo ${user.nama}, jangan lupa melakukan Absen Pulang hari ini.`;
                    notifTag = `out-reg-${user.id}-${today}`;
                }
            }
        }

        if (!notifTitle) {
            skipCount++;
            continue;
        }

        const delivered = await sendPushPayload(sub, user.nama, notifTitle, notifBody, notifTag, idToken);
        if (delivered) sentCount++;
        else failCount++;
    }

    console.log(`Selesai • Terkirim: ${sentCount}, Dilewati: ${skipCount}, Gagal: ${failCount}`);
}

async function sendPushPayload(sub, nama, title, body, tag, idToken) {
    try {
        const parsedSub = JSON.parse(sub.subscriptionJson);
        await webpush.sendNotification(
            parsedSub,
            JSON.stringify({
                title,
                body,
                tag,
                url: "./index.html"
            }),
            {
                TTL: 3600,
                urgency: "high"
            }
        );
        console.log(`Terkirim ke ${nama}: ${title}`);
        return true;
    } catch (err) {
        const detail = err.body ? ` | Detail: ${String(err.body).trim()}` : "";
        console.error(`Gagal kirim ke ${nama} (status ${err.statusCode || "-"}): ${err.message}${detail}`);
        if (err.statusCode === 403 || err.statusCode === 404 || err.statusCode === 410) {
            console.log(`Menghapus token push lama/tidak cocok untuk ${nama} (${sub.id})...`);
            await deleteExpiredSubscription(sub.id, idToken);
        }
        return false;
    }
}

runReminderJob();
