/* =====================================================================
   seiten.js – A4-Seitenkontrolle für Berichte (Bauaufnahme, Analyse)

   Rechnet am Bildschirm nach, wie die Kapitel auf A4-Seiten fallen.
   Bleibt am Ende eines Kapitels nur ein kleiner Rest auf einer neuen
   Seite (z. B. eine einzelne Zeile), wird dieses Kapitel stufenweise
   etwas enger gesetzt, bis der Rest auf die vorherige Seite passt.
   So entstehen beim Drucken keine «angebrochenen» Seiten.

   Seiten.pruefen(container, {
     hoeheMm: nutzbare Seitenhöhe in mm (A4 minus Rand oben/unten),
     neueSeite: el => true, wenn el auf einer neuen Seite beginnt,
     eigeneSeite: el => true, wenn el ganz für sich steht (nicht prüfen),
     teilbar: el => Liste von Teilen, an denen el umbrechen darf (oder null)
   })
   ===================================================================== */
window.Seiten = (() => {
  const STUFEN = ["sp-1", "sp-2", "sp-3"];      // enger, noch enger, am engsten
  const REST_MAX = 0.40;                          // letzter Seitenrest unter 40 % → zusammenrücken
  const VOLL_MAX = 0.95;                          // Sicherheitsreserve: Seite höchstens zu 95 % füllen

  function mmPx() {
    const d = document.createElement("div");
    d.style.cssText = "position:absolute;visibility:hidden;height:100mm;width:1px";
    document.body.appendChild(d); const h = d.getBoundingClientRect().height / 100; d.remove(); return h;
  }
  const istUeberschrift = el => /^H[1-4]$/.test(el.tagName);
  const ganz = el => {                                    // darf nicht geteilt werden?
    const cs = getComputedStyle(el);
    return cs.breakInside === "avoid" || cs.pageBreakInside === "avoid" || el.tagName === "FIGURE" || el.tagName === "TR" || el.tagName === "IMG";
  };

  // Seitenumbruch eines Abschnitts nachrechnen → {seiten, rest (Anteil der letzten Seite)}
  // Abstände werden aus der tatsächlichen Lage am Bildschirm genommen (zusammenfallende Ränder stimmen so).
  function simulieren(els, seiteH, teilbar) {
    let seiten = 1, y = 0, vorUnten = null;
    const neueSeite = () => { seiten++; y = 0; };
    for (let i = 0; i < els.length; i++) {
      const el = els[i], r = el.getBoundingClientRect();
      if (!r.height) continue;
      const luecke = vorUnten == null ? 0 : Math.max(0, r.top - vorUnten);
      vorUnten = r.bottom;
      const oben = y ? luecke : 0;
      // Überschrift bleibt mit dem Anfang des Folgenden zusammen
      let binden = 0;
      if (istUeberschrift(el) && els[i + 1]) {
        const n = els[i + 1], t = teilbar && teilbar(n), nr = n.getBoundingClientRect();
        const erstes = t && t.length ? t[0].getBoundingClientRect().bottom - nr.top : nr.height;
        binden = Math.max(0, nr.top - r.bottom) + Math.min(erstes, seiteH * 0.3);
      }
      const teile = teilbar && teilbar(el);
      if (teile && teile.length && y + oben + r.height > seiteH) {
        // teilbar (Tabelle, Zusammenfassung): Stück für Stück – jedes Stück bleibt ganz
        y += oben; let start = r.top;
        teile.forEach((t, k) => {
          const tr = t.getBoundingClientRect();
          const bis = k === teile.length - 1 ? r.bottom : tr.bottom;
          const hh = bis - start; start = bis;
          if (y && y + hh > seiteH) { neueSeite(); y = teile.kopf || 0; }
          y += hh;
        });
        continue;
      }
      if (!ganz(el) && !teile && y && y + oben + r.height > seiteH && r.height > seiteH * 0.25) {
        // frei fliessender Block (Text, Raster): läuft über die Seite weiter
        let rest = r.height - (seiteH - y - oben);
        while (rest > seiteH) { seiten++; rest -= seiteH; }
        seiten++; y = rest; continue;
      }
      if (y && y + oben + r.height + binden > seiteH) { neueSeite(); }
      else y += oben;
      if (r.height > seiteH) { seiten += Math.floor(r.height / seiteH); y = r.height % seiteH; }
      else y += r.height;
    }
    return { seiten, rest: y / seiteH };
  }

  function pruefen(box, opt) {
    if (!box) return [];
    const seiteH = opt.hoeheMm * mmPx() - 2;                // kleine Reserve
    // Abschnitte bilden: neue Seite beginnt bei opt.neueSeite(el)
    const abschnitte = []; let akt = null;
    const liste = opt.elemente ? opt.elemente(box) : [...box.children];
    liste.forEach(el => el.classList.remove(...STUFEN));
    for (const el of liste) {
      el.classList.remove(...STUFEN);
      if (opt.eigeneSeite && opt.eigeneSeite(el)) { akt = null; continue; }
      if (!akt || opt.neueSeite(el)) { akt = []; abschnitte.push(akt); if (opt.nurMarke && opt.nurMarke(el)) continue; }
      if (el.getBoundingClientRect().height || el.children.length) akt.push(el);
    }
    const bericht = [];
    for (const els of abschnitte) {
      const inhalt = els.filter(e => e.getBoundingClientRect().height > 0);
      if (!inhalt.length) continue;
      const vorher = simulieren(inhalt, seiteH, opt.teilbar);
      let ergebnis = vorher, stufe = "";
      if (vorher.seiten > 1 && vorher.rest < REST_MAX && !window.SEITEN_NUR_PRUEFEN) {
        for (const s of STUFEN) {
          inhalt.forEach(e => { e.classList.remove(...STUFEN); e.classList.add(s); });
          const r = simulieren(inhalt, seiteH, opt.teilbar);
          if (r.seiten < vorher.seiten && r.rest <= VOLL_MAX) { ergebnis = r; stufe = s; break; }
        }
        if (!stufe) inhalt.forEach(e => e.classList.remove(...STUFEN));
      }
      bericht.push({ titel: (inhalt.find(istUeberschrift) || {}).textContent || "", vorher, nachher: ergebnis, stufe });
    }
    return bericht;
  }

  // wartet, bis alle Bilder im Bericht geladen sind (sonst stimmen die Höhen nicht)
  async function bilderBereit(box) {
    await Promise.all([...box.querySelectorAll("img")].map(i => i.complete ? Promise.resolve() : (i.decode ? i.decode().catch(() => {}) : new Promise(r => { i.onload = i.onerror = r; }))));
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
  }
  return { pruefen, bilderBereit, STUFEN };
})();
