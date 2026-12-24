/* ============================================================
   pdf-export.js: writes editor objects and form values into a PDF.
   Runs in the browser with pdf-lib. No DOM access in here.

   Object coordinates are "display points": the page as the user sees
   it (rotation and crop applied), origin top-left, y down, scale 1.
   ============================================================ */

export const LINE_HEIGHT = 1.2;

const FONT_NAMES = {
  sans:  ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'],
  serif: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'],
  mono:  ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'],
};

function standardFontName(o) {
  return (FONT_NAMES[o.font] || FONT_NAMES.sans)[(o.bold ? 1 : 0) + (o.italic ? 2 : 0)];
}

/** Matrix from display space (y up) to PDF user space, given a pdf.js scale-1 viewport. */
function displayToPdfMatrix(transform, height) {
  const [a, b0, c, d0, e, f0] = transform;
  const b = -b0, d = -d0, f = height - f0;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
}

/**
 * @param {object} model
 *   bytes:  Uint8Array of the original PDF
 *   pages:  [{ transform, height }]  scale-1 viewports, by page index
 *   objs:   editor objects
 *   images: Map(imageId -> PNG bytes)
 *   fields: [{ name, kind, value }]  changed form fields only
 * @param {object} helpers
 *   baseline(o)      -> baseline offset from the top of a line, in em
 *   rasterizeText(o) -> { png, w, h } for text the standard fonts cannot encode
 */
export async function exportPdf(PDFLib, model, helpers) {
  const L = PDFLib;
  const doc = await L.PDFDocument.load(model.bytes);
  const fonts = new Map();
  const images = new Map();

  const getFont = async name => {
    if (!fonts.has(name)) fonts.set(name, await doc.embedFont(L.StandardFonts[name]));
    return fonts.get(name);
  };
  const getImage = async id => {
    if (!images.has(id)) images.set(id, await doc.embedPng(model.images.get(id)));
    return images.get(id);
  };
  const color = hex => L.rgb(...hexToRgb(hex));

  if (model.fields.length) applyFields(L, doc, model.fields, await getFont('Helvetica'));

  const byPage = new Map();
  for (const o of model.objs) {
    if (!byPage.has(o.page)) byPage.set(o.page, []);
    byPage.get(o.page).push(o);
  }

  for (const [index, objs] of byPage) {
    const page = doc.getPage(index);
    const { transform, height: H } = model.pages[index];
    const box = (o, extra) =>
      page.drawRectangle({ x: o.x, y: H - o.y - o.h, width: o.w, height: o.h, ...extra });

    page.pushOperators(
      L.pushGraphicsState(),
      L.concatTransformationMatrix(...displayToPdfMatrix(transform, H)),
    );

    for (const o of objs) {
      if (o.type === 'text') {
        if (o.cover) box(o.cover, { color: color(o.cover.color) });
        if (!o.text.trim()) continue;
        const font = await getFont(standardFontName(o));
        const lines = o.text.replace(/\t/g, '    ').split('\n');
        if (lines.every(l => canEncode(font, l))) {
          lines.forEach((line, i) => {
            if (!line) return;
            page.drawText(line, {
              x: o.x,
              y: H - (o.y + (i * LINE_HEIGHT + helpers.baseline(o)) * o.size),
              size: o.size, font, color: color(o.color),
            });
          });
        } else {
          const r = await helpers.rasterizeText(o);
          page.drawImage(await doc.embedPng(r.png), { x: o.x, y: H - o.y - r.h, width: r.w, height: r.h });
        }
      } else if (o.type === 'image') {
        page.drawImage(await getImage(o.img), { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h });
      } else if (o.type === 'whiteout') {
        box(o, { color: color(o.color) });
      } else if (o.type === 'highlight') {
        box(o, { color: color(o.color), blendMode: L.BlendMode.Multiply });
      } else if (o.type === 'ink') {
        const pts = o.pts.map(([px, py]) => [o.x + px * o.w, H - (o.y + py * o.h)]);
        page.pushOperators(
          L.pushGraphicsState(),
          L.setLineWidth(o.width),
          L.setLineCap(L.LineCapStyle.Round),
          L.setLineJoin(L.LineJoinStyle.Round),
          L.setStrokingRgbColor(...hexToRgb(o.color)),
          L.moveTo(...pts[0]),
          ...pts.slice(1).map(p => L.lineTo(...p)),
          L.stroke(),
          L.popGraphicsState(),
        );
      }
    }
    page.pushOperators(L.popGraphicsState());
  }

  return doc.save();
}

function canEncode(font, text) {
  try { font.encodeText(text); return true; } catch { return false; }
}

function applyFields(L, doc, fields, font) {
  const form = doc.getForm();
  for (const { name, kind, value } of fields) {
    const field = form.getFieldMaybe(name);
    if (!field) throw new Error(`Form field "${name}" could not be written.`);

    if (kind === 'text') {
      if (!String(value).split(/\r?\n/).every(l => canEncode(font, l))) {
        throw new Error(`Form field "${name}" has characters PDF form fonts do not support. ` +
                        'Clear it and use the Text tool there instead.');
      }
      field.setText(value || undefined);
    } else if (kind === 'choice') {
      const values = value.filter(v => v !== '');
      if (values.length) field.select(values); else field.clear();
    } else {
      // Checkbox / radio: set the state directly so multi-widget groups work.
      field.acroField.dict.set(L.PDFName.of('V'), L.PDFName.of(value || 'Off'));
      for (const w of field.acroField.getWidgets()) {
        const on = w.getOnValue();
        w.setAppearanceState(on && on.decodeText() === value ? on : L.PDFName.of('Off'));
      }
    }
  }
  form.updateFieldAppearances(font);
}
