/* =====================================================================
   speicher.js – gemeinsamer Datenspeicher für Projektliste & Bauaufnahme
   ---------------------------------------------------------------------
   Speichert alles in einen Ordner, den du einmal auswählst
   (PC-Ordner oder Netzlaufwerk). Aufbau im Ordner:

     Datenordner/
       Projekte.json
       Bauaufnahmen/
         <Objekt>__<id>/
           bauaufnahme.json
           Fotos/   (jpg)
           Plaene/  (pdf, jpg, …)

   Später kann hier ein Server-Speicher eingesetzt werden, ohne dass
   Projektliste oder Bauaufnahme umgebaut werden müssen.
   ===================================================================== */
"use strict";

const Speicher = (() => {
  // Tablet-Version (z. B. Android): kein Ordner-Zugriff, Daten liegen im Speicher des Browsers auf dem Tablet
  const TABLET = !!window.TABLET_MODUS;
  const FS_OK = TABLET ? !!(navigator.storage && navigator.storage.getDirectory) : "showDirectoryPicker" in window;
  let dir = null;                      // Handle auf den Datenordner
  let dauerhaft = false;

  /* ---------- Ordner-Zugriff merken (IndexedDB) ---------- */
  // Edge antwortet bei lokalen Dateien manchmal nie → nach kurzer Zeit aufgeben statt endlos warten
  const mitZeitlimit = (p, ms, ersatz) => Promise.race([p, new Promise(r => setTimeout(() => r(ersatz), ms))]);
  function idb() {
    return mitZeitlimit(new Promise((res, rej) => {
      const r = indexedDB.open("gattlen-tools", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.onblocked = () => rej(new Error("blockiert"));
    }), 2500, null).then(db => { if (!db) throw new Error("Zeitüberschreitung"); return db; });
  }
  async function idbGet(k) {
    try {
      const db = await idb();
      return await mitZeitlimit(new Promise(r => {
        const q = db.transaction("kv").objectStore("kv").get(k);
        q.onsuccess = () => r(q.result); q.onerror = () => r(null);
      }), 2500, null);
    } catch (e) { return null; }
  }
  async function idbSet(k, v) {
    try { const db = await idb(); db.transaction("kv", "readwrite").objectStore("kv").put(v, k); } catch (e) {}
  }

  /* ---------- Start: ist schon ein Ordner bekannt? ---------- */
  // Rückgabe: "ok" | "freigabe" (Klick nötig) | "kein-ordner" | "nicht-unterstuetzt"
  async function init() {
    if (!FS_OK) return "nicht-unterstuetzt";
    if (TABLET) {
      dir = await navigator.storage.getDirectory();
      try { dauerhaft = await navigator.storage.persisted() || await navigator.storage.persist(); } catch (e) {}
      return "ok";
    }
    const h = await idbGet("datenordner");
    if (!h) return "kein-ordner";
    let p = "prompt";
    try { p = await mitZeitlimit(h.queryPermission({ mode: "readwrite" }), 2500, "prompt"); } catch (e) {}
    if (p === "granted") { dir = h; return "ok"; }
    return "freigabe";
  }
  async function gemerkterName() { const h = await idbGet("datenordner"); return h ? h.name : ""; }

  // Muss durch einen Klick ausgelöst werden
  async function freigeben() {
    const h = await idbGet("datenordner");
    if (!h) return waehlen();
    let p = "denied";
    try { p = await h.requestPermission({ mode: "readwrite" }); } catch (e) { return waehlen(); }
    if (p !== "granted") return false;
    dir = h; return true;
  }
  async function waehlen() {
    try {
      const h = await window.showDirectoryPicker({ id: "gattlen-tools", mode: "readwrite" });
      dir = h; await idbSet("datenordner", h); return true;
    } catch (e) { if (e.name === "AbortError") return false; throw e; }
  }

  /* ---------- Pfade ---------- */
  const teile = p => String(p).split("/").filter(Boolean);
  async function ordner(pfad, anlegen) {
    if (!dir) throw new Error("Kein Datenordner verbunden");
    let d = dir;
    for (const t of teile(pfad)) d = await d.getDirectoryHandle(t, { create: !!anlegen });
    return d;
  }
  async function dateiHandle(pfad, anlegen) {
    const t = teile(pfad); const name = t.pop();
    const d = await ordner(t.join("/"), anlegen);
    return d.getFileHandle(name, { create: !!anlegen });
  }

  /* ---------- Lesen / Schreiben ---------- */
  async function existiert(pfad) { try { await dateiHandle(pfad, false); return true; } catch (e) { return false; } }
  async function lesenDatei(pfad) { return (await dateiHandle(pfad, false)).getFile(); }
  async function lesenJSON(pfad) {
    try { const f = await lesenDatei(pfad); const t = await f.text(); return { daten: t.trim() ? JSON.parse(t) : null, zeit: f.lastModified }; }
    catch (e) { if (e.name === "NotFoundError" || e.name === "TypeMismatchError") return { daten: null, zeit: 0 }; throw e; }
  }
  async function schreibenDatei(pfad, inhalt) {
    const h = await dateiHandle(pfad, true);
    const w = await h.createWritable();
    await w.write(inhalt); await w.close();
    return (await h.getFile()).lastModified;
  }
  const schreibenJSON = (pfad, obj) => schreibenDatei(pfad, JSON.stringify(obj, null, 2));
  async function zeit(pfad) { try { return (await lesenDatei(pfad)).lastModified; } catch (e) { return 0; } }
  async function liste(pfad) {
    const out = [];
    try { const d = await ordner(pfad, false); for await (const [name, h] of d.entries()) out.push({ name, art: h.kind }); }
    catch (e) {}
    return out.sort((a, b) => a.name.localeCompare(b.name, "de"));
  }
  async function loeschen(pfad) {
    const t = teile(pfad); const name = t.pop();
    const d = await ordner(t.join("/"), false);
    await d.removeEntry(name, { recursive: true });
  }

  /* ---------- Fotos verkleinern (spart Platz, Handy-Fotos sind oft 5–10 MB) ---------- */
  async function fotoVerkleinern(datei, maxSeite = 2000, qualitaet = 0.85) {
    try {
      const bmp = await createImageBitmap(datei, { imageOrientation: "from-image" });
      const f = Math.min(1, maxSeite / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * f); c.height = Math.round(bmp.height * f);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise(r => c.toBlob(r, "image/jpeg", qualitaet));
      return blob && blob.size < datei.size ? blob : datei;
    } catch (e) { return datei; }
  }

  return {
    get bereit() { return !!dir; }, get name() { return TABLET ? "Tablet" : dir ? dir.name : ""; }, unterstuetzt: FS_OK,
    tablet: TABLET, get dauerhaft() { return dauerhaft; },
    init, gemerkterName, freigeben, waehlen,
    existiert, lesenDatei, lesenJSON, schreibenDatei, schreibenJSON, zeit, liste, loeschen, fotoVerkleinern
  };
})();

/* ---------- kleine gemeinsame Hilfen ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = n => String(n).padStart(2, "0");
const iso = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const heute = () => iso(new Date());
const plusTage = (s, n) => { const d = new Date(s + "T00:00:00"); d.setDate(d.getDate() + n); return iso(d); };
const datum = s => { if (!s) return ""; const p = String(s).split("-"); return p.length === 3 ? p[2] + "." + p[1] + "." + p[0] : s; };
const neueId = () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const uhrzeit = () => { const n = new Date(); return pad(n.getHours()) + ":" + pad(n.getMinutes()); };
const slug = s => String(s || "Objekt").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "Objekt";

function toast(m) {
  let t = $("#toast");
  if (!t) { t = document.createElement("div"); t.id = "toast"; t.className = "toast"; document.body.appendChild(t); }
  t.textContent = m; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 2600);
}
function speicherStatus(klasse, text) { const s = $("#save"); if (!s) return; s.className = "save " + klasse; $("#saveTxt").textContent = text; }
function banner(html, knoepfe) {
  const b = $("#banner"); if (!b) return;
  if (!html) { b.hidden = true; return; }
  $("#bannerTxt").innerHTML = html;
  const k = $("#bannerBtns"); k.innerHTML = "";
  (knoepfe || []).forEach(([t, fn, cls]) => { const x = document.createElement("button"); x.type = "button"; x.className = "btn " + (cls || ""); x.textContent = t; x.onclick = fn; k.appendChild(x); });
  b.hidden = false;
}

/* ---------- Benutzer (eigene Angaben) ---------- */
const BENUTZER_FELDER = ["firma", "strasse", "plzOrt", "ort", "name", "telefon", "email", "funktion"];
const ICH = Object.assign({ firma: "", strasse: "", plzOrt: "", ort: "", name: "", telefon: "", email: "", funktion: "" }, window.BENUTZER || {});
// «Stocker Christian» → «Christian Stocker»
const anzeigeName = () => { const t = String(ICH.name || "").trim().split(/\s+/); return t.length > 1 ? t.slice(1).join(" ") + " " + t[0] : (t[0] || ""); };
function benutzerAnzeigen() { document.querySelectorAll(".who").forEach(e => e.textContent = anzeigeName() || "Meine Angaben fehlen"); }
async function benutzerLaden() {
  try { const r = await Speicher.lesenJSON("Einstellungen.json"); if (r.daten && r.daten.benutzer) Object.assign(ICH, r.daten.benutzer); } catch (e) {}
  benutzerAnzeigen();
}
async function benutzerSpeichern(neu) {
  Object.assign(ICH, neu);
  let d = {}; try { d = (await Speicher.lesenJSON("Einstellungen.json")).daten || {}; } catch (e) {}
  d.benutzer = {}; BENUTZER_FELDER.forEach(k => d.benutzer[k] = ICH[k] || "");
  await Speicher.schreibenJSON("Einstellungen.json", d);
  benutzerAnzeigen();
}

/* Gemeinsamer Startablauf für beide Tools: Ordner verbinden, dann weiter() aufrufen */
async function ordnerVerbinden(weiter) {
  const zustand = await Speicher.init();
  benutzerAnzeigen();
  if (zustand === "ok") { banner(""); speicherStatus("ok", "Datenordner: " + Speicher.name); await benutzerLaden(); return weiter(); }
  if (zustand === "nicht-unterstuetzt") {
    speicherStatus("err", "Browser nicht unterstützt");
    if (Speicher.tablet) return banner("<span class='h'>Bitte in Google Chrome öffnen.</span>Dieser Browser kann auf dem Tablet keine Daten speichern.", []);
    return banner("<span class='h'>Bitte in Microsoft Edge oder Chrome öffnen.</span>Dieser Browser kann nicht direkt in einen Ordner speichern.", []);
  }
  const klick = async (fn) => {
    try { if (await fn()) { banner(""); speicherStatus("ok", "Datenordner: " + Speicher.name); await benutzerLaden(); await weiter(); } }
    catch (e) { alert("Zugriff auf den Ordner nicht möglich: " + e.message); }
  };
  if (zustand === "freigabe") {
    const n = await Speicher.gemerkterName();
    speicherStatus("warn", "Wartet auf Freigabe");
    return banner("<span class='h'>Mit deinem Datenordner «" + esc(n) + "» verbinden</span>Edge fragt aus Sicherheitsgründen bei jedem Start einmal nach. Klicke auf «Verbinden» und dann auf «Bearbeitungen zulassen». Tipp: Wenn Edge «Bei jedem Besuch zulassen» anbietet, wähle das.",
      [["Verbinden", () => klick(Speicher.freigeben), "primary"], ["Anderen Ordner wählen", () => klick(Speicher.waehlen)]]);
  }
  speicherStatus("warn", "Kein Datenordner");
  banner("<span class='h'>Erster Start: Wähle deinen Datenordner.</span>Darin werden Projektliste, Bauaufnahmen, Fotos und Pläne gespeichert. Am besten einen leeren Ordner, z. B. <b>Dokumente\\Gattlen-Daten</b> – oder einen Ordner auf dem Firmen-Netzlaufwerk. Beim Speichern fragt Edge, ob die Seite Änderungen machen darf: «Bearbeitungen zulassen».",
    [["Datenordner wählen", () => klick(Speicher.waehlen), "primary"]]);
}
