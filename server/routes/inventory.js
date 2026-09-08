import { Router } from 'express';
import Ingredient from '../models/Ingredient.js';
import StockMovement from '../models/StockMovement.js';
import { managerOnly } from '../middleware/auth.js';
import { wrap } from '../utils/errors.js';
import { sendXlsx, pickLang, label as L } from '../utils/xlsx.js';
import { addDays, startOfDay } from '../utils/dates.js';

const router = Router();
router.use(managerOnly); // 🔒 أرصدة المخزون وقيمته للمدير بس

/** GET /api/inventory/summary — كروت: خالص / قرب يخلص / قيمة المخزون */
router.get(
  '/summary',
  wrap(async (req, res) => {
    const rows = await Ingredient.find({ active: true }).select('currentQty minQty costPerUnit').lean();

    let out = 0;
    let low = 0;
    let value = 0;
    for (const i of rows) {
      if (i.currentQty <= 0) out += 1;
      else if (i.currentQty <= i.minQty) low += 1;
      value += i.currentQty * i.costPerUnit;
    }

    res.json({
      ingredientsCount: rows.length,
      outCount: out,
      lowCount: low,
      okCount: rows.length - out - low,
      stockValue: Math.round(value * 100) / 100,
    });
  })
);

/**
 * GET /api/inventory/low?days=7
 * الناقص + الكمية المقترح شراؤها:
 *   متوسط الاستهلاك اليومي في آخر 30 يوم × عدد الأيام المطلوبة − الرصيد الحالي
 */
router.get(
  '/low',
  wrap(async (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    const since = addDays(startOfDay(new Date()), -30);

    const ings = await Ingredient.find({ active: true }).lean();

    // الاستهلاك الصافي في آخر 30 يوم (بيع + هالك) — بالموجب
    const usage = await StockMovement.aggregate([
      { $match: { at: { $gte: since }, type: { $in: ['sale', 'waste'] } } },
      { $group: { _id: '$ingredientId', used: { $sum: '$qty' } } },
    ]);
    const usedById = Object.fromEntries(usage.map((u) => [String(u._id), Math.abs(u.used)]));

    const rows = ings
      .map((i) => {
        const used30 = usedById[String(i._id)] || 0;
        const dailyAvg = used30 / 30;
        const suggested = Math.max(0, Math.ceil(dailyAvg * days - i.currentQty));
        return {
          _id: String(i._id),
          nameAr: i.nameAr,
          nameEn: i.nameEn,
          unit: i.unit,
          currentQty: i.currentQty,
          minQty: i.minQty,
          costPerUnit: i.costPerUnit,
          stockStatus: i.currentQty <= 0 ? 'out' : i.currentQty <= i.minQty ? 'low' : 'ok',
          dailyAvg: Math.round(dailyAvg * 100) / 100,
          suggestedQty: suggested,
          suggestedCost: Math.round(suggested * i.costPerUnit * 100) / 100,
        };
      })
      .filter((r) => r.stockStatus !== 'ok' || r.suggestedQty > 0);

    const rank = { out: 0, low: 1, ok: 2 };
    rows.sort((a, b) => rank[a.stockStatus] - rank[b.stockStatus] || b.suggestedCost - a.suggestedCost);

    res.json({
      days,
      rows,
      totalCost: Math.round(rows.reduce((s, r) => s + r.suggestedCost, 0) * 100) / 100,
    });
  })
);

/** GET /api/inventory/export.xlsx — كل الأرصدة الحالية */
router.get(
  '/export.xlsx',
  wrap(async (req, res) => {
    const lang = pickLang(req);
    const ST = { out: L(lang, 'خلصت', 'Out'), low: L(lang, 'قربت تخلص', 'Low'), ok: L(lang, 'متوفّرة', 'In stock') };
    const rows = await Ingredient.find({ active: true }).sort({ nameAr: 1 }).lean();

    await sendXlsx(res, {
      filename: L(lang, 'المخزون.xlsx', 'inventory.xlsx'),
      sheetName: L(lang, 'المخزون', 'Inventory'),
      rtl: lang === 'ar',
      columns: [
        { key: 'name', header: L(lang, 'الخامة', 'Ingredient'), width: 22, get: (x) => (lang === 'en' ? x.nameEn : x.nameAr) },
        { key: 'unit', header: L(lang, 'الوحدة', 'Unit'), width: 10 },
        { key: 'currentQty', header: L(lang, 'الرصيد الحالي', 'Current qty'), type: 'number' },
        { key: 'minQty', header: L(lang, 'حد التنبيه', 'Min qty'), type: 'number' },
        { key: 'costPerUnit', header: L(lang, 'تكلفة الوحدة', 'Cost per unit'), type: 'money' },
        { key: 'value', header: L(lang, 'قيمة المخزون', 'Stock value'), type: 'money', get: (x) => Math.round(x.currentQty * x.costPerUnit * 100) / 100 },
        { key: 'status', header: L(lang, 'الحالة', 'Status'), width: 14, get: (x) => ST[x.currentQty <= 0 ? 'out' : x.currentQty <= x.minQty ? 'low' : 'ok'] },
      ],
      rows,
    });
  })
);

export default router;
