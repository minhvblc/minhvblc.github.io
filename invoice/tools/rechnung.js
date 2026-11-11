// Rechnungsgenerator (de/rechnung-erstellen.html): Kleinunternehmer-Rechnung nach § 19 UStG als PDF, komplett im Browser.
// Ein Layout (Seiten aus Zeichenbefehlen in pt, Ursprung oben links) speist Vorschau (Canvas) und PDF (pdf-lib, Helvetica),
// damit beide gleich umbrechen. Beträge in Cent, Mengen in Tausendsteln, Zeilenbetrag kaufmännisch gerundet wie die App
// (shared/fixtures/calculation_cases.json). Test: node tools/web/test_rechnung.cjs
(function (root) {
  "use strict";

  var NOTICE_KU19 = "Umsatzsteuerfrei aufgrund der Kleinunternehmerregelung gemäß § 19 UStG."; // legal_notices.json DE.KU19
  var MADE_WITH = "Erstellt mit Invoice · minhvblc.github.io/invoice/pdf/web";

  // ---- Zahlen ----

  // "1.570,00", "1570,5", "1570.50", "1 570" → Cent; "" → null; ungültig → NaN.
  function parseAmount(raw) {
    var s = String(raw).replace(/[\s€]/g, "");
    if (!s) return null;
    if (s.indexOf(",") >= 0) s = s.replace(/\./g, "").replace(",", ".");
    else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, "");
    if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return NaN;
    var parts = s.split(".");
    return parseInt(parts[0], 10) * 100 + (parts[1] ? parseInt((parts[1] + "0").slice(0, 2), 10) : 0);
  }

  // "1", "1,5", "0,25" → Tausendstel; "" → null; ungültig oder 0 → NaN.
  function parseQty(raw) {
    var s = String(raw).replace(/\s/g, "").replace(",", ".");
    if (!s) return null;
    if (!/^\d{1,6}(\.\d{1,3})?$/.test(s)) return NaN;
    var parts = s.split(".");
    var milli = parseInt(parts[0], 10) * 1000 + (parts[1] ? parseInt((parts[1] + "00").slice(0, 3), 10) : 0);
    return milli > 0 ? milli : NaN;
  }

  // Menge × Preis kann 2^53 überschreiten (999.999 × 99.999.999,99 €), daher BigInt.
  function lineTotal(qtyMilli, priceMinor) {
    return Number((BigInt(qtyMilli) * BigInt(priceMinor) + 500n) / 1000n);
  }

  function group3(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "."); }
  function money(minor) { var c = minor % 100; return group3(Math.floor(minor / 100)) + "," + (c < 10 ? "0" : "") + c + " €"; }
  function qty(milli) {
    var frac = String(milli % 1000 + 1000).slice(1).replace(/0+$/, "");
    return group3(Math.floor(milli / 1000)) + (frac ? "," + frac : "");
  }
  function date(iso) { var p = String(iso).split("-"); return p.length === 3 ? p[2] + "." + p[1] + "." + p[0] : ""; }
  function addDays(iso, days) {
    var d = new Date(iso + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  // ---- Zeichensatz ----
  // Helvetica im PDF kennt nur WinAnsi (Windows-1252). Andere Zeichen werden umgeschrieben (ł → l, ş → s), sonst "?",
  // damit pdf-lib nicht abbricht; die Vorschau zeigt denselben Text wie das PDF.
  var WIN_ANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
  var SPECIAL = { "ł": "l", "Ł": "L", "đ": "d", "Đ": "D", "ı": "i", "ħ": "h", "Ħ": "H", "ŧ": "t", "ŋ": "n", "ĸ": "k",
    " ": " ", " ": " ", " ": " ", "\t": " ", "→": "->", "←": "<-", "≥": ">=", "≤": "<=", "−": "-", "‐": "-", "‑": "-" };

  function isWinAnsi(ch) {
    var c = ch.charCodeAt(0);
    return ch.length === 1 && ((c >= 0x20 && c <= 0x7E) || (c >= 0xA1 && c <= 0xFF && c !== 0xAD) || WIN_ANSI_EXTRA.indexOf(ch) >= 0);
  }

  function sanitize(text, changed) {
    var out = "";
    Array.from(String(text)).forEach(function (ch) {
      if (ch === "\n" || isWinAnsi(ch)) { out += ch; return; }
      if (ch === "­" || ch === "\r" || /[̀-ͯ​-‍﻿]/.test(ch)) return;
      var rep = SPECIAL[ch];
      if (rep == null) {
        var base = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
        rep = base && Array.from(base).every(isWinAnsi) ? base : "?";
      }
      if (changed && ch !== " " && ch !== " " && ch !== " " && ch !== "\t") changed[ch] = rep;
      out += rep;
    });
    return out;
  }

  // ---- Layout ----
  var W = 595.28, H = 841.89, M = 56, CW = W - 2 * M, BOTTOM = H - 76;
  var INK = "#101412", GRAY = "#5C635F", LIGHT = "#8A908C", RULE = "#D9D9D4";
  var AMOUNT_R = M + CW, PRICE_R = AMOUNT_R - 92, QTY_R = PRICE_R - 92, DESC_W = QTY_R - 56 - M;

  function wrap(text, width, size, bold, measure) {
    var lines = [];
    String(text).split("\n").forEach(function (para) {
      var line = "";
      para.split(/ +/).forEach(function (word) {
        while (measure(word, size, bold) > width && word.length > 1) {
          var cut = word.length - 1;
          while (cut > 1 && measure(word.slice(0, cut), size, bold) > width) cut--;
          if (line) { lines.push(line); line = ""; }
          lines.push(word.slice(0, cut));
          word = word.slice(cut);
        }
        var next = line ? line + " " + word : word;
        if (line && measure(next, size, bold) > width) { lines.push(line); line = word; } else line = next;
      });
      lines.push(line);
    });
    return lines;
  }

  // Kleinunternehmer-IdNr. = USt-IdNr.-Form mit Endung "-00001" (seit 2025).
  function taxLabel(id) {
    if (/^[A-Za-z]{2}\s*\d.*-\d{5}$/.test(id)) return "Kleinunternehmer-IdNr. ";
    return /^[A-Za-z]{2}\s*\d/.test(id) ? "USt-IdNr. " : "Steuernummer ";
  }

  function layout(inv, measure) {
    var pages = [], ops, y;
    function page() { ops = []; pages.push(ops); y = M; }
    function text(x, base, s, size, bold, color, align) {
      if (s) ops.push({ t: "text", x: x, y: base, s: s, size: size, bold: !!bold, color: color || INK, align: align || "l" });
    }
    function rule(x1, x2, at, w, color) { ops.push({ t: "line", x1: x1, x2: x2, y: at, w: w || 0.6, color: color || RULE }); }
    // Mehrzeilig ab Grundlinie `first`; gibt die Grundlinie der letzten Zeile zurück.
    function block(x, first, s, size, bold, color, width, leading) {
      var lines = wrap(s, width, size, bold, measure);
      lines.forEach(function (l, j) { text(x, first + j * leading, l, size, bold, color); });
      return first + (lines.length - 1) * leading;
    }
    function label(x, base, s) { text(x, base, s.toUpperCase(), 7, false, LIGHT); }
    function tableHead() {
      label(M, y + 8, "Bezeichnung");
      text(QTY_R, y + 8, "MENGE", 7, false, LIGHT, "r");
      text(PRICE_R, y + 8, "EINZELPREIS", 7, false, LIGHT, "r");
      text(AMOUNT_R, y + 8, "BETRAG", 7, false, LIGHT, "r");
      y += 15; rule(M, AMOUNT_R, y, 0.8, INK);
    }

    page();
    var s = inv.sender;
    y = block(M, y + 12, s.name, 13, true, INK, CW, 15);
    [s.street, s.city, s.contact, s.taxId && taxLabel(s.taxId) + s.taxId]
      .forEach(function (l) { if (l) y = block(M, y + 12.5, l, 9, false, GRAY, CW, 12.5); });

    y += 48; text(M, y, "Rechnung", 26, true);
    y = block(M, y + 18, "Nr. " + inv.number, 10, false, GRAY, CW, 13);

    y += 30;
    var meta = [["Rechnungsdatum", date(inv.date)]];
    if (inv.service) meta.push(["Leistungsdatum", inv.service]);
    if (inv.due) meta.push(["Fällig am", date(inv.due)]);
    var metaTop = y, metaBottom = y;
    meta.forEach(function (m, i) {
      var x = M + i * 150, lines = wrap(m[1], 140, 10, false, measure);
      label(x, metaTop, m[0]);
      lines.forEach(function (l, j) { text(x, metaTop + 15 + j * 13, l, 10); });
      metaBottom = Math.max(metaBottom, metaTop + 15 + (lines.length - 1) * 13);
    });
    y = metaBottom + 30;

    var c = inv.client;
    label(M, y, "Rechnungsempfänger");
    y = block(M, y + 16, c.name, 12, true, INK, CW, 15);
    [c.street, c.city].forEach(function (l) { if (l) y = block(M, y + 14, l, 10, false, GRAY, CW, 14); });

    y += 34; tableHead();
    inv.items.forEach(function (it) {
      var lines = wrap(it.desc, DESC_W, 10, false, measure);
      var h = 9 + lines.length * 13 + 6;
      if (y + h > BOTTOM) { page(); tableHead(); }
      var base = y + 9 + 9;
      lines.forEach(function (l, j) { text(M, base + j * 13, l, 10); });
      text(QTY_R, base, qty(it.qtyMilli), 10, false, INK, "r");
      text(PRICE_R, base, money(it.priceMinor), 10, false, INK, "r");
      text(AMOUNT_R, base, money(it.total), 10, false, INK, "r");
      y += h; rule(M, AMOUNT_R, y);
    });

    // Summe, Hinweise und Bankverbindung bleiben zusammen auf einer Seite.
    var closing = [];
    closing.push({ h: 46, draw: function () {
      var x = M + CW * 0.48;
      y += 14; rule(x, AMOUNT_R, y, 0.8, INK);
      y += 22; text(x, y, "Gesamtbetrag", 11, true); text(AMOUNT_R, y, money(inv.total), 14, true, INK, "r");
      y += 10;
    } });
    var notes = [NOTICE_KU19];
    if (inv.payText) notes.push(inv.payText);
    if (inv.note) notes.push(inv.note);
    var noteLines = notes.map(function (n) { return wrap(n, CW, 9.5, false, measure); });
    closing.push({ h: 20 + noteLines.reduce(function (a, l) { return a + l.length * 13 + 6; }, 0), draw: function () {
      y += 20;
      noteLines.forEach(function (ls) { ls.forEach(function (l) { y += 13; text(M, y, l, 9.5); }); y += 6; });
    } });
    var b = inv.bank;
    if (b) {
      var rows = [["Kontoinhaber", b.holder], ["IBAN", b.iban], ["BIC", b.bic], ["Verwendungszweck", inv.number]]
        .filter(function (r) { return r[1]; });
      var qrSize = inv.qr ? 86 : 0, valueW = AMOUNT_R - (qrSize ? qrSize + 16 : 0) - (M + 110);
      var rowLines = rows.map(function (r) { return wrap(r[1], valueW, 9.5, false, measure).length; });
      var rowsH = rowLines.reduce(function (a, n) { return a + n * 14; }, 0);
      closing.push({ h: 34 + Math.max(10 + rowsH, qrSize + 14), draw: function () {
        y += 22; rule(M, AMOUNT_R, y);
        y += 20; label(M, y, "Bankverbindung");
        var top = y, at = top + 16, last = top;
        rows.forEach(function (r) { text(M, at, r[0], 9.5, false, GRAY); last = block(M + 110, at, r[1], 9.5, false, INK, valueW, 14); at = last + 14; });
        if (inv.qr) {
          var n = inv.qr.size, cell = qrSize / n, qx = AMOUNT_R - qrSize, qy = top - 6;
          for (var yy = 0; yy < n; yy++) for (var xx = 0; xx < n; xx++)
            if (inv.qr.isDark(xx, yy)) ops.push({ t: "rect", x: qx + xx * cell, y: qy + yy * cell, w: cell, h: cell, color: "#000000" });
          text(AMOUNT_R - qrSize / 2, qy + qrSize + 11, "GiroCode", 7, false, LIGHT, "c");
        }
        y = Math.max(last, qrSize ? top - 6 + qrSize + 11 : 0);
      } });
    }
    var need = closing.reduce(function (a, part) { return a + part.h; }, 0);
    if (y + need > BOTTOM) page();
    closing.forEach(function (part) { part.draw(); });

    pages.forEach(function (p, i) {
      var fy = H - 40;
      p.push({ t: "line", x1: M, x2: AMOUNT_R, y: fy - 14, w: 0.6, color: RULE });
      // Lange Nummern würden in die Mitte laufen; sie stehen ohnehin oben auf Seite 1.
      if (measure(inv.number, 7.5, false) <= 120) p.push({ t: "text", x: M, y: fy, s: inv.number, size: 7.5, bold: false, color: LIGHT, align: "l" });
      p.push({ t: "text", x: AMOUNT_R, y: fy, s: "Seite " + (i + 1) + " von " + pages.length, size: 7.5, bold: false, color: LIGHT, align: "r" });
      if (inv.madeWith) p.push({ t: "text", x: W / 2, y: fy, s: MADE_WITH, size: 7.5, bold: false, color: LIGHT, align: "c" });
    });
    return pages;
  }

  // ---- Eingaben → Rechnung ----
  // raw: Formularwerte als Strings. Gibt { inv, missing[], errors[], changed{} } zurück; inv nur, wenn nichts fehlt.
  function build(raw) {
    var missing = [], errors = [], changed = {};
    var t = function (v) { return sanitize(String(v || "").trim(), changed); };
    var tl = function (v) { return sanitize(String(v || "").replace(/\r/g, "").trim(), changed); };
    var inv = {
      sender: { name: t(raw.senderName), street: t(raw.senderStreet), city: t(raw.senderCity), contact: t(raw.senderContact), taxId: t(raw.taxId) },
      client: { name: t(raw.clientName), street: t(raw.clientStreet), city: t(raw.clientCity) },
      number: t(raw.number), date: String(raw.date || ""), service: t(raw.service), note: tl(raw.note),
      madeWith: !!raw.madeWith, items: [], total: 0
    };
    if (!inv.sender.name) missing.push("dein Name oder Firmenname");
    if (!inv.sender.street || !inv.sender.city) missing.push("deine vollständige Anschrift");
    if (!inv.sender.taxId) missing.push("deine Steuernummer oder USt-IdNr.");
    if (!inv.client.name) missing.push("Name des Kunden");
    if (!inv.client.street || !inv.client.city) missing.push("Anschrift des Kunden");
    if (!inv.number) missing.push("Rechnungsnummer");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(inv.date)) missing.push("Rechnungsdatum");

    (raw.items || []).forEach(function (r, i) {
      var desc = tl(r.desc), q = parseQty(r.qty === undefined ? "1" : r.qty), p = parseAmount(r.price);
      if (!desc && p == null && (q == null || r.qty === "1")) return; // leere Zeile
      var n = "Position " + (i + 1);
      if (!desc) missing.push("Bezeichnung bei " + n);
      if (q == null) missing.push("Menge bei " + n); else if (isNaN(q)) errors.push(n + ": Menge als Zahl größer 0 eingeben, z. B. 1 oder 1,5.");
      if (p == null) missing.push("Preis bei " + n); else if (isNaN(p)) errors.push(n + ": Preis als Zahl eingeben, z. B. 1.450,00.");
      if (desc && q > 0 && p != null && p >= 0) { var tot = lineTotal(q, p); inv.items.push({ desc: desc, qtyMilli: q, priceMinor: p, total: tot }); inv.total += tot; }
    });
    if (!(raw.items || []).some(function (r) { return String(r.desc || "").trim() || String(r.price || "").trim(); })) missing.push("mindestens eine Position");
    else if (!errors.length && inv.items.length && inv.total <= 0) errors.push("Der Gesamtbetrag muss größer als 0 sein.");
    if (inv.total > 99999999999) errors.push("Der Gesamtbetrag ist zu hoch.");

    var days = raw.dueDays === "" || raw.dueDays == null ? null : parseInt(raw.dueDays, 10);
    if (days != null && inv.date) inv.due = days === 0 ? inv.date : addDays(inv.date, days);
    var iban = String(raw.iban || "").replace(/\s+/g, "").toUpperCase();
    if (iban && raw.ibanValid === false) errors.push("Die IBAN ist ungültig – bitte prüfen oder das Feld leer lassen.");
    if (iban) {
      inv.bank = { holder: t(raw.holder) || inv.sender.name, iban: iban.replace(/(.{4})/g, "$1 ").trim(), bic: t(raw.bic).replace(/\s+/g, "").toUpperCase() };
    }
    if (days === 0) inv.payText = inv.bank ? "Zahlbar sofort ohne Abzug auf das unten genannte Konto." : "Zahlbar sofort ohne Abzug.";
    else if (inv.due) inv.payText = inv.bank ? "Bitte überweisen Sie den Betrag bis zum " + date(inv.due) + " auf das unten genannte Konto."
      : "Zahlbar bis zum " + date(inv.due) + " ohne Abzug.";
    else if (inv.bank) inv.payText = "Bitte überweisen Sie den Betrag auf das unten genannte Konto.";
    return { inv: missing.length || errors.length ? null : inv, draft: inv, missing: missing, errors: errors, changed: changed };
  }

  // ---- Ausgabe ----
  function canvasMeasure(ctx) {
    return function (s, size, bold) { ctx.font = (bold ? "700 " : "400 ") + size + "px Helvetica, Arial, sans-serif"; return ctx.measureText(s).width; };
  }

  function drawCanvas(ctx, ops, scale) {
    ctx.save(); ctx.scale(scale, scale);
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
    ops.forEach(function (o) {
      if (o.t === "text") {
        ctx.font = (o.bold ? "700 " : "400 ") + o.size + "px Helvetica, Arial, sans-serif";
        ctx.fillStyle = o.color; ctx.textAlign = o.align === "r" ? "right" : o.align === "c" ? "center" : "left";
        ctx.fillText(o.s, o.x, o.y);
      } else if (o.t === "line") {
        ctx.strokeStyle = o.color; ctx.lineWidth = o.w; ctx.beginPath(); ctx.moveTo(o.x1, o.y); ctx.lineTo(o.x2, o.y); ctx.stroke();
      } else {
        ctx.fillStyle = o.color; ctx.fillRect(o.x, o.y, o.w + 0.02, o.h + 0.02); // +0.02: keine Haarlinien zwischen QR-Modulen
      }
    });
    ctx.restore();
  }

  function rgbOf(PDFLib, hex) {
    var n = parseInt(hex.slice(1), 16);
    return PDFLib.rgb((n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255);
  }

  async function toPDF(PDFLib, inv) {
    var doc = await PDFLib.PDFDocument.create();
    var regular = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
    var bold = await doc.embedFont(PDFLib.StandardFonts.HelveticaBold);
    var measure = function (s, size, b) { return (b ? bold : regular).widthOfTextAtSize(s, size); };
    doc.setTitle("Rechnung " + inv.number);
    doc.setAuthor(inv.sender.name);
    doc.setCreator("Invoice – Rechnungsgenerator (minhvblc.github.io/invoice)");
    doc.setProducer("pdf-lib");
    doc.setLanguage("de-DE");
    layout(inv, measure).forEach(function (ops) {
      var p = doc.addPage([W, H]);
      ops.forEach(function (o) {
        if (o.t === "text") {
          var f = o.bold ? bold : regular, w = f.widthOfTextAtSize(o.s, o.size);
          var x = o.align === "r" ? o.x - w : o.align === "c" ? o.x - w / 2 : o.x;
          p.drawText(o.s, { x: x, y: H - o.y, size: o.size, font: f, color: rgbOf(PDFLib, o.color) });
        } else if (o.t === "line") {
          p.drawLine({ start: { x: o.x1, y: H - o.y }, end: { x: o.x2, y: H - o.y }, thickness: o.w, color: rgbOf(PDFLib, o.color) });
        } else {
          p.drawRectangle({ x: o.x, y: H - o.y - o.h, width: o.w, height: o.h, color: rgbOf(PDFLib, o.color) });
        }
      });
    });
    return doc.save();
  }

  var api = { parseAmount: parseAmount, parseQty: parseQty, lineTotal: lineTotal, money: money, qty: qty, date: date, addDays: addDays,
    sanitize: sanitize, wrap: wrap, layout: layout, build: build, canvasMeasure: canvasMeasure, drawCanvas: drawCanvas, toPDF: toPDF,
    PAGE: { W: W, H: H }, NOTICE_KU19: NOTICE_KU19 };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.InvoiceRechnung = api;
})(this);
