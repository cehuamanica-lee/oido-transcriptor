// Exportadores: TXT, SRT, VTT, CSV, JSON, DOCX, PDF y ZIP, todo generado en el navegador.
// Cada función recibe la transcripción `t` y opciones {times, speakers}.

const p2 = n => String(n).padStart(2, '0');

export function clock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
  return h ? `${h}:${p2(m)}:${p2(s % 60)}` : `${m}:${p2(s % 60)}`;
}

export const speakerName = (t, k) => k == null ? '' : (t.names?.[k] || `Hablante ${k + 1}`);

export function baseName(name) {
  return String(name || 'transcripcion')
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 100) || 'transcripcion';
}

// Agrupa segmentos seguidos del mismo hablante en párrafos legibles.
export function paragraphs(segments) {
  const out = [];
  let cur = null;
  segments.forEach((s, i) => {
    const prev = cur && segments[i - 1];
    if (!cur || s.speaker !== cur.speaker || s.start - prev.end > 2 ||
        (cur.len > 420 && /[.?!…]["”»)]?$/.test(prev.text)) || cur.len > 900) {
      cur = { speaker: s.speaker, start: s.start, end: s.end, len: 0, items: [] };
      out.push(cur);
    }
    cur.items.push(i);
    cur.len += s.text.length + 1;
    cur.end = s.end;
  });
  return out;
}

const paraText = (t, p) => p.items.map(i => t.segments[i].text).filter(Boolean).join(' ');
const paraHead = (t, p, o) => [o.times ? clock(p.start) : '', o.speakers ? speakerName(t, p.speaker) : '']
  .filter(Boolean).join('  ');

export function toTXT(t, o = {}) {
  return paragraphs(t.segments).map(p => {
    const h = paraHead(t, p, o);
    return (h ? h + '\n' : '') + paraText(t, p);
  }).join('\n\n') + '\n';
}

// ---------- Subtítulos ----------
function wrap(text, width = 42) {
  const lines = [];
  let line = '';
  for (let w of text.split(/\s+/).filter(Boolean)) {
    while (w.length > width) {
      if (line) { lines.push(line); line = ''; }
      lines.push(w.slice(0, width));
      w = w.slice(width);
    }
    if (!line) line = w;
    else if (line.length + 1 + w.length <= width) line += ' ' + w;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  return lines;
}

export function cues(t, o = {}) {
  const out = [];
  let last;
  t.segments.forEach((s, i) => {
    let text = s.text.trim();
    if (!text) return;
    if (o.speakers && s.speaker != null && s.speaker !== last) text = `${speakerName(t, s.speaker)}: ${text}`;
    last = s.speaker;
    const lines = wrap(text);
    const blocks = [];
    for (let k = 0; k < lines.length; k += 2) blocks.push(lines.slice(k, k + 2));
    const total = blocks.reduce((a, b) => a + b.join(' ').length, 0);
    const next = t.segments[i + 1];
    let end = Math.max(s.end, s.start + 0.2);
    if (next && next.start > s.start) end = Math.min(end, next.start);
    let at = s.start;
    for (const b of blocks) {
      const to = at + (end - s.start) * b.join(' ').length / total;
      out.push({ start: at, end: to, text: b.join('\n') });
      at = to;
    }
  });
  return out;
}

function stamp(sec, sep) {
  const ms = Math.max(0, Math.round(sec * 1000));
  return `${p2(Math.floor(ms / 3600000))}:${p2(Math.floor(ms / 60000) % 60)}:${p2(Math.floor(ms / 1000) % 60)}${sep}${String(ms % 1000).padStart(3, '0')}`;
}

export function toSRT(t, o) {
  return cues(t, o).map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}\n`).join('\n');
}

export function toVTT(t, o) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return 'WEBVTT\n\n' + cues(t, o).map(c => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${esc(c.text)}\n`).join('\n');
}

export function toCSV(t) {
  const cell = v => {
    let s = String(v);
    if (/^[=+@\t]/.test(s)) s = "'" + s; // evita fórmulas en hojas de cálculo
    return /[",;\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [['inicio', 'fin', 'hablante', 'texto'],
    ...t.segments.map(s => [s.start.toFixed(2), s.end.toFixed(2), speakerName(t, s.speaker), s.text])];
  return '\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function toJSON(t) {
  return JSON.stringify({
    nombre: t.name, fecha: new Date(t.created).toISOString(), duracion: t.duration,
    idioma: t.language, modo: t.mode,
    segmentos: t.segments.map(s => ({
      inicio: s.start, fin: s.end, hablante: s.speaker == null ? null : speakerName(t, s.speaker),
      texto: s.text, confianza: s.conf,
    })),
  }, null, 2);
}

// ---------- ZIP sin compresión ----------
const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// files: [{name, data: string | Uint8Array}] -> Uint8Array
export function zip(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [], central = [];
  let offset = 0;
  const head = (size, fields) => {
    const b = new Uint8Array(size), v = new DataView(b.buffer);
    let p = 0;
    for (const [n, val] of fields) { n === 2 ? v.setUint16(p, val, true) : v.setUint32(p, val, true); p += n; }
    return b;
  };
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const common = [[2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc32(data)], [4, data.length], [4, data.length], [2, name.length], [2, 0]];
    parts.push(head(30, [[4, 0x04034b50], ...common]), name, data);
    central.push(head(46, [[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((a, b) => a + b.length, 0);
  const end = head(22, [[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0]]);
  return concat([...parts, ...central, end]);
}

function concat(list) {
  const out = new Uint8Array(list.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const b of list) { out.set(b, p); p += b.length; }
  return out;
}

// ---------- DOCX ----------
const xml = s => String(s)
  .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const meta = t => `${new Date(t.created).toLocaleDateString('es', { day: 'numeric', month: 'long', year: 'numeric' })} · Duración ${clock(t.duration)}`;

export function toDOCX(t, o = {}) {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const para = (text, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
  const body = [para(t.name, 'Title'), para(meta(t), 'Meta')];
  for (const p of paragraphs(t.segments)) {
    const h = paraHead(t, p, o);
    if (h) body.push(para(h, 'Heading2'));
    body.push(para(paraText(t, p)));
  }
  const style = (id, name, ppr, rpr) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr>${ppr}</w:pPr><w:rPr>${rpr}</w:rPr></w:style>`;
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  return zip([
    { name: '[Content_Types].xml', data: `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: '_rels/.rels', data: `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/_rels/document.xml.rels', data: `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'word/styles.xml', data: `${head}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:lang w:val="es-ES"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:style>${style('Title', 'Title', '<w:spacing w:after="60"/>', '<w:b/><w:sz w:val="36"/>')}${style('Meta', 'Meta', '<w:spacing w:after="360"/>', '<w:color w:val="6B5F5A"/><w:sz w:val="18"/>')}${style('Heading2', 'heading 2', '<w:keepNext/><w:spacing w:before="160" w:after="40"/><w:outlineLvl w:val="1"/>', '<w:b/><w:color w:val="1437FF"/><w:sz w:val="20"/>')}</w:styles>` },
    { name: 'word/document.xml', data: `${head}<w:document ${W}><w:body>${body.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ]);
}

// ---------- PDF (Helvetica, WinAnsi, A4) ----------
const HELV = '278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584,761,556,556,222,556,333,1000,556,556,333,1000,667,333,1000,556,611,556,556,222,222,333,333,350,556,1000,333,1000,500,333,944,556,500,667,278,333,556,556,556,556,260,556,333,737,370,556,584,333,737,333,400,584,333,333,333,556,537,278,333,333,365,556,834,834,834,611,667,667,667,667,667,667,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,500,556,556,556,556,278,278,278,278,556,556,556,556,556,556,556,584,611,556,556,556,556,500,556,500'.split(',').map(Number);
const BOLD = '278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,761,556,611,278,556,500,1000,556,556,333,1000,667,333,1000,611,611,611,611,278,278,500,500,350,556,1000,333,1000,556,333,944,611,500,667,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556'.split(',').map(Number);

// Caracteres de Windows-1252 en 0x80–0x9F
const CP = { '€': 128, '‚': 130, 'ƒ': 131, '„': 132, '…': 133, '†': 134, '‡': 135, 'ˆ': 136, '‰': 137, 'Š': 138, '‹': 139, 'Œ': 140, 'Ž': 142, '‘': 145, '’': 146, '“': 147, '”': 148, '•': 149, '–': 150, '—': 151, '˜': 152, '™': 153, 'š': 154, '›': 155, 'œ': 156, 'ž': 158, 'Ÿ': 159 };

function winAnsi(s) {
  let out = '';
  for (const ch of String(s).normalize('NFC')) {
    const c = ch.codePointAt(0);
    if ((c >= 32 && c < 127) || (c >= 160 && c < 256)) out += ch;
    else if (CP[ch]) out += String.fromCharCode(CP[ch]);
    else if (/\s/.test(ch)) out += ' ';
    else out += '?';
  }
  return out;
}

const width = (s, widths, size) => {
  let w = 0;
  for (let i = 0; i < s.length; i++) w += widths[s.charCodeAt(i) - 32] ?? 556;
  return w * size / 1000;
};

function lines(text, widths, size, max) {
  const out = [];
  let line = '';
  for (let w of winAnsi(text).split(' ').filter(Boolean)) {
    const test = line ? line + ' ' + w : w;
    if (width(test, widths, size) <= max) { line = test; continue; }
    if (line) out.push(line);
    while (width(w, widths, size) > max) {
      let n = w.length - 1;
      while (n > 1 && width(w.slice(0, n), widths, size) > max) n--;
      out.push(w.slice(0, n));
      w = w.slice(n);
    }
    line = w;
  }
  if (line) out.push(line);
  return out;
}

export function toPDF(t, o = {}) {
  const PW = 595.28, PH = 841.89, M = 62, MAX = PW - M * 2;
  const pages = [];
  let page, y;
  const newPage = () => { page = []; pages.push(page); y = PH - M; };
  const esc = s => s.replace(/[\\()]/g, '\\$&');
  const put = (s, x, yy, size, bold, gray) => page.push(`BT /F${bold ? 2 : 1} ${size} Tf ${gray} g ${x.toFixed(2)} ${yy.toFixed(2)} Td (${esc(s)}) Tj ET`);
  const block = (list, size, bold, lead, gray = 0) => {
    for (const l of list) {
      if (y - lead < M) newPage();
      y -= lead;
      put(l, M, y, size, bold, gray);
    }
  };
  newPage();
  block(lines(t.name, BOLD, 18, MAX), 18, true, 23);
  block(lines(meta(t), HELV, 9.5, MAX), 9.5, false, 16, 0.4);
  y -= 16;
  for (const p of paragraphs(t.segments)) {
    const h = paraHead(t, p, o);
    const body = lines(paraText(t, p), HELV, 11, MAX);
    if (h) {
      if (y - 14 - 2 * 15.5 < M) newPage(); // que el encabezado no quede solo
      block(lines(h, BOLD, 9.5, MAX), 9.5, true, 14, 0.25);
    }
    block(body, 11, false, 15.5);
    y -= 9;
  }
  pages.forEach((pg, i) => {
    page = pg;
    const n = `${i + 1} / ${pages.length}`;
    put(n, PW / 2 - width(n, HELV, 9) / 2, 34, 9, false, 0.4);
  });

  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
  ];
  pages.forEach((pg, i) => {
    const stream = pg.join('\n');
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  // Todo el texto ya está en WinAnsi: un carácter = un byte
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offs = objs.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map(a => `${String(a).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const bytes = new Uint8Array(out.length);
  for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255;
  return bytes;
}

export const FORMATS = [
  { id: 'txt', label: 'TXT', hint: 'Texto simple', make: toTXT, copy: true },
  { id: 'docx', label: 'DOCX', hint: 'Word', make: toDOCX },
  { id: 'pdf', label: 'PDF', hint: 'Para imprimir', make: toPDF },
  { id: 'srt', label: 'SRT', hint: 'Subtítulos', make: toSRT, copy: true },
  { id: 'vtt', label: 'VTT', hint: 'Subtítulos web', make: toVTT, copy: true },
  { id: 'csv', label: 'CSV', hint: 'Hoja de cálculo', make: toCSV, copy: true },
  { id: 'json', label: 'JSON', hint: 'Datos', make: toJSON, copy: true },
];

export function zipAll(t, o) {
  const name = baseName(t.name);
  return zip(FORMATS.map(f => ({ name: `${name}.${f.id}`, data: f.make(t, o) })));
}
