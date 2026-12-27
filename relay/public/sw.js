// Urd's notifications. The push itself carries nothing: this worker fetches the
// waiting request, decrypts it here on the phone, and shows what the agent wants
// to do, with Approve and Deny on the notification. Nothing readable ever passes
// through the push service or the relay.
import * as uc from "/urd-crypto.js";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("urd", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function get(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction("kv").objectStore("kv").get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function set(key, value) {
  const db = await idb();
  return new Promise((resolve) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(value, key);
    tx.oncomplete = () => resolve();
  });
}

async function session() {
  const state = await get("state");
  const priv = await get("privateKey");
  if (!state || !state.confirmed || !priv) return null;
  return { state, key: await uc.sessionKey(priv, state.devicePubkey) };
}

async function showWaiting() {
  const s = await session();
  let shown = 0;
  if (s) {
    try {
      const after = (await get("swLastId")) ?? 0;
      const res = await fetch(`/v1/phone/messages?after=${after}`, { headers: { authorization: `Bearer ${s.state.phoneToken}` } });
      const { messages } = await res.json();
      let last = after;
      for (const m of messages) {
        last = Math.max(last, m.id);
        if (m.kind === "alert" || m.kind === "digest") {
          let x;
          try {
            x = await uc.open(s.key, m.kind, m.blob);
          } catch {
            continue;
          }
          await self.registration.showNotification(m.kind === "alert" ? "Urd alert" : "Your Urd digest", {
            body: x.short || x.text,
            icon: "/icon-192.png",
            badge: "/badge-96.png",
            tag: `${m.kind}-${m.id}`,
          });
          shown++;
          continue;
        }
        if (m.kind !== "approval") continue;
        let a;
        try {
          a = await uc.open(s.key, m.kind, m.blob);
        } catch {
          continue;
        }
        if (a.expires < Date.now()) continue;
        const secs = Math.round((a.expires - Date.now()) / 1000);
        await self.registration.showNotification(`That's odd. Approve ${a.agent || "an agent"} in ${a.project || "a project"}?`, {
          body: `${a.explain || a.summary}\n${secs} s to answer. No answer means no.`,
          icon: "/icon-192.png",
          badge: "/badge-96.png",
          tag: a.id,
          renotify: true,
          requireInteraction: true,
          data: { id: a.id },
          // With the fingerprint check on, approving needs the app.
          actions: s.state.fpCred || s.state.signKey ? [{ action: "deny", title: "Deny" }] : [{ action: "deny", title: "Deny" }, { action: "approve", title: "Approve" }],
        });
        shown++;
      }
      await set("swLastId", last);
    } catch {
      // fall through to the plain notification
    }
  }
  if (!shown) {
    await self.registration.showNotification("That's odd. Urd needs your approval", { body: "An agent is waiting. Open Urd to review.", icon: "/icon-192.png", tag: "urd-approval", renotify: true });
  }
}

self.addEventListener("push", (event) => event.waitUntil(showWaiting()));

async function answer(id, decision) {
  const s = await session();
  if (!s) return;
  const blob = await uc.seal(s.key, "reply", { type: "reply", id, decision, nonce: crypto.randomUUID(), at: Date.now() });
  await fetch("/v1/phone/replies", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${s.state.phoneToken}` },
    body: JSON.stringify({ kind: "reply", blob }),
  });
  for (const c of await self.clients.matchAll({ type: "window" })) c.postMessage({ answered: id });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const id = event.notification.data?.id;
  if (id && (event.action === "approve" || event.action === "deny")) {
    event.waitUntil(answer(id, event.action === "approve" ? "allow" : "deny"));
    return;
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (!("focus" in c)) continue;
        if (id) c.postMessage({ open: id });
        return c.focus();
      }
      return self.clients.openWindow(id ? `/#r=${id}` : "/");
    }),
  );
});
