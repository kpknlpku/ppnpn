// File ini diletakkan di folder root hosting (sejajar dengan index.html)
// Bertugas menerima sinyal Web Push saat browser HP sedang ditutup total

self.addEventListener("install", (event) => {
    self.skipWaiting();
});

self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
    let payload = {
        title: "Pengingat Presensi GPS • KPKNL Pekanbaru",
        body: "Jangan lupa melakukan presensi GPS hari ini.",
        url: "./index.html"
    };

    if (event.data) {
        try {
            const parsed = event.data.json();
            payload = {
                title: parsed.notification?.title || parsed.title || payload.title,
                body: parsed.notification?.body || parsed.body || payload.body,
                url: parsed.data?.url || parsed.url || payload.url
            };
        } catch (e) {
            payload.body = event.data.text() || payload.body;
        }
    }

    event.waitUntil(
        self.registration.showNotification(payload.title, {
            body: payload.body,
            tag: "kpknl-presensi-reminder",
            renotify: true,
            vibrate: [250, 120, 250],
            data: { url: payload.url }
        })
    );
});

self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const targetUrl = event.notification.data?.url || "./index.html";
    event.waitUntil(
        self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
            for (const client of clientList) {
                if ("focus" in client) return client.focus();
            }
            if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
        })
    );
});