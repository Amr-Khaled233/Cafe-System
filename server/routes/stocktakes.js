import { Router } from 'express';
import Ingredient from '../models/Ingredient.js';
import StockMovement from '../models/StockMovement.js';
import Stocktake from '../models/Stocktake.js';
import { managerOnly } from '../middleware/auth.js';
import { wrap, fail } from '../utils/errors.js';
import { audit } from '../utils/audit.js';
import { applyMovement, withTx } from '../inventory.js';
import { sendXlsx, pickLang, label as L } from '../utils/xlsx.js';
import { resolveRange } from '../utils/dates.js';
import { oid } from '../filters.js';

const round = (n) => Math.round((n || 0) * 1000) / 1000;

const router = Router();
router.use(managerOnly); // 🔒 الجرد للمدير بس

/**
 * POST /api/stocktakes { from, to, ingredientIds? }
 * بيبني جرد draft والمتوقّع محسوب لكل خامة:
 *   الافتتاحي + الوارد − المستهلك − الهالك ± التسويات = المتوقّع
 *
 * ingredientIds اختيارية — لو اتبعتت بنجرد الخامات دي بس، عشان اللي عايز
 * يعدّ البن والسكر النهارده مايضطرش يعدّ الأربعين خامة كلها.
 */
router.post(
  '/',
  wrap(async (req, res) => {
    const { from, to } = resolveRange({ from: req.body?.from, to: req.body?.to, range: 'custom' });
    if (!from || !to || !(from < to)) return fail(res, 'BAD_RANGE', 400);

    const picked = (Array.isArray(req.body?.ingredientIds) ? req.body.ingredientIds : [])
      .map(oid)
      .filter(Boolean);
    const ingredients = await Ingredient.find(
      picked.length ? { _id: { $in: picked } } : { active: true }
    ).lean();
    if (!ingredients.length) return fail(res, 'NO_INGREDIENTS_SELECTED', 400);

    // الرصيد الافتتاحي لكل الخامات: آخر حركة قبل بداية الفترة
    const openings = await StockMovement.aggregate([
      { $match: { at: { $lt: from } } },
      // الترتيب لازم يكون بنفس ترتيب السجل (at ثم _id) — من غير الـ _id،
      // لما كذا حركة تشترك في نفس اللحظة (أصناف فاتورة واحدة) الاختيار بيبقى عشوائي
      // والرصيد الافتتاحي يطلع غلط.
      { $sort: { at: -1, _id: -1 } },
      { $group: { _id: '$ingredientId', balanceAfter: { $first: '$balanceAfter' } } },
    ]);
    const openingById = Object.fromEntries(openings.map((o) => [String(o._id), o.balanceAfter]));

    // مجاميع الحركات جوّه الفترة، كل نوع لوحده
    const aggs = await StockMovement.aggregate([
      { $match: { at: { $gte: from, $lte: to } } },
      {
        $group: {
          _id: '$ingredientId',
          purchased: { $sum: { $cond: [{ $eq: ['$type', 'purchase'] }, '$qty', 0] } },
          consumed: { $sum: { $cond: [{ $eq: ['$type', 'sale'] }, '$qty', 0] } },
          waste: { $sum: { $cond: [{ $eq: ['$type', 'waste'] }, '$qty', 0] } },
          returned: { $sum: { $cond: [{ $eq: ['$type', 'return'] }, '$qty', 0] } },
          adjusted: { $sum: { $cond: [{ $eq: ['$type', 'adjustment'] }, '$qty', 0] } },
          stocktaken: { $sum: { $cond: [{ $eq: ['$type', 'stocktake'] }, '$qty', 0] } },
        },
      },
    ]);
    const aggById = Object.fromEntries(aggs.map((a) => [String(a._id), a]));

    const lines = ingredients.map((ing) => {
      const openingQty = openingById[String(ing._id)] ?? 0;
      const a = aggById[String(ing._id)] || {
        purchased: 0,
        consumed: 0,
        waste: 0,
        returned: 0,
        adjusted: 0,
        stocktaken: 0,
      };

      // consumed و waste متخزّنين بالسالب أصلاً، فبنجمع كله بإشارته
      const expectedQty =
        openingQty + a.purchased + a.consumed + a.waste + a.returned + a.adjusted + a.stocktaken;

      return {
        ingredientId: ing._id,
        openingQty: round(openingQty),
        purchasedQty: round(a.purchased),
        consumedQty: round(Math.abs(a.consumed)), // بالموجب للعرض
        wasteQty: round(Math.abs(a.waste)),
        returnedQty: round(a.returned),
        adjustedQty: round(a.adjusted + a.stocktaken),
        expectedQty: round(expectedQty),
        countedQty: null,
        diffQty: null,
        diffValue: null,
        unitCost: ing.costPerUnit,
      };
    });

    const stocktake = await Stocktake.create({
      from,
      to,
      status: 'draft',
      createdBy: req.user.id,
      lines,
      note: req.body?.note || '',
    });

    await audit({
      userId: req.user.id,
      action: 'stocktake.create',
      entity: 'Stocktake',
      entityId: stocktake._id,
      after: { from, to, lines: lines.length, picked: picked.length || null },
    });

    res.status(201).json(await withIngredients(stocktake.toObject()));
  })
);

/** بيلزق بيانات الخامة مع كل سطر عشان الواجهة تعرض الاسم والوحدة من غير نداء تاني */
async function withIngredients(st) {
  const ings = await Ingredient.find({ _id: { $in: st.lines.map((l) => l.ingredientId) } }).lean();
  const byId = Object.fromEntries(ings.map((i) => [String(i._id), i]));
  return {
    ...st,
    lines: st.lines.map((l) => ({
      ...l,
      ingredient: byId[String(l.ingredientId)] || null,
    })),
  };
}

/** GET /api/stocktakes ?<فلاتر> */
router.get(
  '/',
  wrap(async (req, res) => {
    const f = {};
    if (req.query.status && ['draft', 'closed'].includes(req.query.status)) f.status = req.query.status;
    const { from, to } = resolveRange(req.query);
    if (from || to) {
      f.createdAt = {};
      if (from) f.createdAt.$gte = from;
      if (to) f.createdAt.$lte = to;
    }

    const rows = await Stocktake.find(f)
      .sort({ createdAt: -1 })
      .limit(100)
      .select('from to status createdBy closedAt totalDiffValue createdAt lines')
      .populate('createdBy', 'name')
      .lean();

    res.json(
      rows.map((r) => ({
        ...r,
        linesCount: r.lines?.length || 0,
        countedCount: (r.lines || []).filter((l) => l.countedQty !== null && l.countedQty !== undefined).length,
        lines: undefined, // القائمة مش محتاجة كل السطور
      }))
    );
  })
);

/** GET /api/stocktakes/:id */
router.get(
  '/:id',
  wrap(async (req, res) => {
    if (!oid(req.params.id)) return fail(res, 'BAD_ID', 400);
    const st = await Stocktake.findById(req.params.id).populate('createdBy', 'name').lean();
    if (!st) return fail(res, 'NOT_FOUND', 404);
    res.json(await withIngredients(st));
  })
);

/** PATCH /api/stocktakes/:id { lines: [{ ingredientId, countedQty }] } — حفظ المعدود */
router.patch(
  '/:id',
  wrap(async (req, res) => {
    const st = await Stocktake.findById(req.params.id);
    if (!st) return fail(res, 'NOT_FOUND', 404);
    if (st.status === 'closed') return fail(res, 'STOCKTAKE_CLOSED', 409); // ⛔ المقفول مايتعدّلش

    const incoming = Array.isArray(req.body?.lines) ? req.body.lines : [];
    const byId = Object.fromEntries(
      incoming.map((l) => [String(l.ingredientId), l.countedQty === null || l.countedQty === '' ? null : Number(l.countedQty)])
    );

    for (const line of st.lines) {
      const key = String(line.ingredientId);
      if (!(key in byId)) continue;

      const counted = byId[key];
      if (counted !== null && !Number.isFinite(counted)) return fail(res, 'INVALID_QTY', 400);

      line.countedQty = counted;
      line.diffQty = counted === null ? null : round(counted - line.expectedQty);
      line.diffValue = counted === null ? null : round(line.diffQty * (line.unitCost || 0));
    }

    st.totalDiffValue = round(st.lines.reduce((s, l) => s + (l.diffValue || 0), 0));
    await st.save();

    res.json(await withIngredients(st.toObject()));
  })
);

/**
 * POST /api/stocktakes/:id/close
 * بيظبط رصيد كل خامة على المعدود، وبيعمل حركة stocktake بالفرق.
 */
router.post(
  '/:id/close',
  wrap(async (req, res) => {
    const st = await Stocktake.findById(req.params.id);
    if (!st) return fail(res, 'NOT_FOUND', 404);
    if (st.status === 'closed') return fail(res, 'ALREADY_CLOSED', 409);

    const counted = st.lines.filter((l) => l.countedQty !== null && l.countedQty !== undefined);
    if (!counted.length) return fail(res, 'NOTHING_COUNTED', 400);

    const before = { status: st.status, totalDiffValue: st.totalDiffValue };

    await withTx(async (session) => {
      let totalDiffValue = 0;

      for (const line of st.lines) {
        if (line.countedQty === null || line.countedQty === undefined) continue;

        const q = Ingredient.findById(line.ingredientId);
        const ing = await (session ? q.session(session) : q);
        if (!ing) continue;

        line.unitCost = ing.costPerUnit; // بنجمّد التكلفة وقت القفل
        line.diffQty = round(line.countedQty - line.expectedQty);
        line.diffValue = round(line.diffQty * ing.costPerUnit);
        totalDiffValue += line.diffValue;

        // التغيير الحقيقي في الرصيد = المعدود − الرصيد الحالي.
        // ده مش دايماً = diffQty: لو الجرد على فترة قديمة، المتوقّع بتاع الفترة
        // غير الرصيد النهارده. diffQty بيفضل للتقرير، والحركة بتسجّل الواقع.
        const applied = round(line.countedQty - ing.currentQty);

        if (applied !== 0) {
          // حركة تسوية بالتغيير الفعلي — والرصيد يبقى المعدود بالظبط
          await StockMovement.create(
            [
              {
                ingredientId: ing._id,
                type: 'stocktake',
                qty: applied,
                balanceAfter: line.countedQty,
                unitCost: ing.costPerUnit,
                refType: 'stocktake',
                refId: st._id,
                userId: req.user.id,
                note: 'stocktake close',
                at: new Date(),
              },
            ],
            session ? { session } : undefined
          );

          ing.currentQty = line.countedQty;
          await ing.save(session ? { session } : undefined);
        }
      }

      st.totalDiffValue = round(totalDiffValue);
      st.status = 'closed';
      st.closedAt = new Date();
      await st.save(session ? { session } : undefined);
    });

    await audit({
      userId: req.user.id,
      action: 'stocktake.close',
      entity: 'Stocktake',
      entityId: st._id,
      before,
      after: { status: 'closed', totalDiffValue: st.totalDiffValue, lines: counted.length },
    });

    res.json(await withIngredients(st.toObject()));
  })
);

/**
 * DELETE /api/stocktakes/:id — مسح الجرد
 *
 * الجرد الـ draft بيتشال على طول، مافيش حاجة اتغيّرت بسببه.
 * الجرد المقفول كان عدّل الأرصدة، فمانمسحوش وسايبين الأرصدة غلط:
 * بنعمل حركة عكسية بنفس الفرق لكل خامة عشان الرصيد يرجع زي ما كان،
 * والسجل يفضل زي ما هو — بنضيف عليه مابنمسحش منه.
 */
router.delete(
  '/:id',
  wrap(async (req, res) => {
    if (!oid(req.params.id)) return fail(res, 'BAD_ID', 400);
    const st = await Stocktake.findById(req.params.id);
    if (!st) return fail(res, 'NOT_FOUND', 404);

    const wasClosed = st.status === 'closed';
    let reversed = 0;

    await withTx(async (session) => {
      if (wasClosed) {
        // بنرجع بالظبط التغيير اللي القفل عمله في الرصيد.
        // حركة القفل بتسجّل التغيير الفعلي، فالعكس هو نفس الرقم بالسالب.
        const moves = await StockMovement.find({ refType: 'stocktake', refId: st._id, type: 'stocktake' }).lean();

        for (const mv of moves) {
          if (!mv.qty) continue;
          await applyMovement(
            {
              ingredientId: mv.ingredientId,
              delta: -mv.qty,
              type: 'adjustment',
              refType: 'stocktake',
              refId: st._id,
              userId: req.user.id,
              note: 'stocktake delete (reversal)',
            },
            session
          );
          reversed += 1;
        }
      }
      await st.deleteOne(session ? { session } : undefined);
    });

    await audit({
      userId: req.user.id,
      action: 'stocktake.delete',
      entity: 'Stocktake',
      entityId: st._id,
      before: { from: st.from, to: st.to, status: st.status, totalDiffValue: st.totalDiffValue },
      after: { reversedLines: reversed },
    });

    res.json({ ok: true, reversedLines: reversed });
  })
);

/** GET /api/stocktakes/:id/export.xlsx */
router.get(
  '/:id/export.xlsx',
  wrap(async (req, res) => {
    const lang = pickLang(req);
    const doc = await Stocktake.findById(req.params.id).lean();
    if (!doc) return fail(res, 'NOT_FOUND', 404);
    const full = await withIngredients(doc);

    await sendXlsx(res, {
      filename: L(lang, 'الجرد.xlsx', 'stocktake.xlsx'),
      sheetName: L(lang, 'الجرد', 'Stocktake'),
      rtl: lang === 'ar',
      columns: [
        { key: 'name', header: L(lang, 'الخامة', 'Ingredient'), width: 22, get: (x) => (lang === 'en' ? x.ingredient?.nameEn : x.ingredient?.nameAr) || '' },
        { key: 'unit', header: L(lang, 'الوحدة', 'Unit'), width: 10, get: (x) => x.ingredient?.unit || '' },
        { key: 'openingQty', header: L(lang, 'افتتاحي', 'Opening'), type: 'number' },
        { key: 'purchasedQty', header: L(lang, 'وارد', 'Purchased'), type: 'number' },
        { key: 'consumedQty', header: L(lang, 'مستهلك', 'Consumed'), type: 'number' },
        { key: 'wasteQty', header: L(lang, 'هالك', 'Waste'), type: 'number' },
        { key: 'adjustedQty', header: L(lang, 'تسويات', 'Adjustments'), type: 'number' },
        { key: 'expectedQty', header: L(lang, 'المتوقّع', 'Expected'), type: 'number' },
        { key: 'countedQty', header: L(lang, 'المعدود', 'Counted'), type: 'number' },
        { key: 'diffQty', header: L(lang, 'الفرق', 'Difference'), type: 'number' },
        { key: 'diffValue', header: L(lang, 'قيمة الفرق', 'Difference value'), type: 'money' },
      ],
      rows: full.lines,
      totals: { name: L(lang, 'الإجمالي', 'Total'), diffValue: doc.totalDiffValue },
    });
  })
);

export default router;
