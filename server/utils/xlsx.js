import ExcelJS from 'exceljs';

/**
 * تصدير إكسل حقيقي (.xlsx) بدل CSV.
 *
 * ليه إكسل؟ الـ CSV بيفتح بترميز غلط عند ناس كتير فالعربي بيطلع رموز،
 * والأرقام بتتحوّل لنص، والتاريخ بيتفسّر غلط. ملف الإكسل بيحمل الترميز
 * والأنواع والتنسيق جوّاه، وبيتفتح صح من غير أي خطوات.
 *
 * columns: [{ key, header, width?, type?, get? }]
 *   type: 'money' | 'number' | 'int' | 'date' | 'text'  (بيحدد تنسيق الخانة)
 */

const FORMATS = {
  money: '#,##0.00',
  number: '#,##0.###',
  int: '#,##0',
  date: 'yyyy-mm-dd',
  datetime: 'yyyy-mm-dd hh:mm',
};

/** بيمنع تنفيذ الصيغ: قيمة نصية بتبدأ بـ = بتبقى معادلة في إكسل */
function safeText(v) {
  const s = String(v);
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

function cellValue(row, col) {
  const raw = typeof col.get === 'function' ? col.get(row) : row[col.key];
  if (raw === null || raw === undefined || raw === '') return null;

  switch (col.type) {
    case 'money':
    case 'number':
    case 'int': {
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    }
    case 'date':
    case 'datetime': {
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    default:
      return safeText(raw);
  }
}

/**
 * بيبني الملف ويبعته.
 * rtl = الورقة بتتفتح من اليمين لليسار (للتصدير العربي).
 */
export async function sendXlsx(res, { filename, sheetName, columns, rows, rtl = true, totals = null }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Cafe System';
  wb.created = new Date();

  const ws = wb.addWorksheet(sheetName || 'Sheet1', {
    views: [{ rightToLeft: !!rtl, state: 'frozen', ySplit: 1 }],
  });

  ws.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width || Math.max(12, String(c.header || '').length + 4),
    style: c.type && FORMATS[c.type] ? { numFmt: FORMATS[c.type] } : undefined,
  }));

  // رأس واضح: غامق على خلفية رمادية وبإطار
  const head = ws.getRow(1);
  head.font = { bold: true, size: 11 };
  head.alignment = { vertical: 'middle', horizontal: 'center' };
  head.height = 22;
  head.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF2F6' } };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFCBD2DC' } },
      bottom: { style: 'thin', color: { argb: 'FFCBD2DC' } },
      left: { style: 'thin', color: { argb: 'FFCBD2DC' } },
      right: { style: 'thin', color: { argb: 'FFCBD2DC' } },
    };
  });

  for (const row of rows) {
    const added = ws.addRow(columns.map((c) => cellValue(row, c)));
    added.eachCell((cell) => {
      cell.border = {
        top: { style: 'hair', color: { argb: 'FFE3E7EE' } },
        bottom: { style: 'hair', color: { argb: 'FFE3E7EE' } },
        left: { style: 'hair', color: { argb: 'FFE3E7EE' } },
        right: { style: 'hair', color: { argb: 'FFE3E7EE' } },
      };
    });
  }

  // صف الإجمالي لو التقرير ليه واحد
  if (totals) {
    const t = ws.addRow(columns.map((c) => (totals[c.key] !== undefined ? totals[c.key] : null)));
    t.font = { bold: true };
    t.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF6F8FA' } };
      cell.border = { top: { style: 'thin', color: { argb: 'FFCBD2DC' } } };
    });
  }

  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  // الاسم العربي بيتبعت مرتين: نسخة ASCII للمتصفحات القديمة، ونسخة UTF-8
  const ascii = String(filename).replace(/[^\x20-\x7E]/g, '_');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );

  await wb.xlsx.write(res);
  res.end();
}

/** بيختار عنوان العمود حسب لغة الطلب */
export const pickLang = (req) => (req.query?.lang === 'en' ? 'en' : 'ar');
export const label = (lang, ar, en) => (lang === 'en' ? en : ar);
