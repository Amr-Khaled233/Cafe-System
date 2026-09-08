import { Router } from 'express';
import Shift from '../models/Shift.js';
import Worker from '../models/Worker.js';
import Order from '../models/Order.js';
import { managerOnly } from '../middleware/auth.js';
import { wrap, fail } from '../utils/errors.js';
import { audit } from '../utils/audit.js';
import { oid } from '../filters.js';
import { resolveRange } from '../utils/dates.js';

const router = Router();

/**
 * بيحوّل قائمة معرّفات لباريستات بأسمائهم المنسوخة، وكلهم داخلين دلوقتي.
 * النسخ مقصود: لو الباريستا اتشال أو اتغيّر اسمه بعدين، الشيفت القديم يفضل مفهوم.
 */
async function resolveWorkers(ids, joinedAt = new Date()) {
  const list = Array.isArray(ids) ? ids.map((x) => oid(x?.workerId ?? x)).filter(Boolean) : [];
  if (!list.length) return [];
  const workers = await Worker.find({ _id: { $in: list }, active: true }).lean();
  return workers.map((w) => ({ workerId: w._id, name: w.name, joinedAt, leftAt: null }));
}

/** الباريستات الموجودين دلوقتي (اللي لسه مامشيوش) */
const stillOn = (shift) => shift.workers.filter((w) => !w.leftAt);

/**
 * بيظبط مواعيد الباريستات على القايمة الجديدة:
 *   اللي اتشال من القايمة → بنسجّل إنه مشي دلوقتي (مابنمسحوش، ده تاريخ شغل)
 *   اللي اتضاف → بيتسجّل إنه جه دلوقتي
 * كده الشيفت بيفضل فيه «فلان من 9 لـ 2» حتى لو مشي في نص الشيفت.
 */
async function applyRoster(shift, ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).map((x) => String(x?.workerId ?? x)));
  const now = new Date();

  for (const w of shift.workers) {
    if (!w.leftAt && !wanted.has(String(w.workerId))) w.leftAt = now;
  }

  const present = new Set(stillOn(shift).map((w) => String(w.workerId)));
  const added = [...wanted].filter((id) => !present.has(id));
  if (added.length) shift.workers.push(...(await resolveWorkers(added, now)));
}

/**
 * ملخّص شيفت: عدد الفواتير، اللي اتحصّل، والتقسيم بطريقة الدفع.
 * الكاش المتوقّع = الافتتاحي + مبيعات الكاش بس (الكارت والمحفظة مابيدخلوش الدرج).
 */
async function summarizeShift(shift) {
  const [agg] = await Order.aggregate([
    { $match: { shiftId: shift._id, status: 'paid' } },
    {
      $group: {
        _id: null,
        ordersCount: { $sum: 1 },
        total: { $sum: '$total' },
        itemsCount: { $sum: { $sum: '$items.qty' } },
        cash: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'cash'] }, '$total', 0] } },
        card: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'card'] }, '$total', 0] } },
        wallet: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'wallet'] }, '$total', 0] } },
      },
    },
  ]);

  const voided = await Order.countDocuments({ shiftId: shift._id, status: 'void' });
  const openCount = await Order.countDocuments({ shiftId: shift._id, status: 'open' });
  const a = agg || { ordersCount: 0, total: 0, itemsCount: 0, cash: 0, card: 0, wallet: 0 };

  return {
    ...a,
    _id: undefined,
    voidedCount: voided,
    openCount,
    avgOrder: a.ordersCount ? Math.round((a.total / a.ordersCount) * 100) / 100 : 0,
    expectedCash: Math.round(((shift.openingCash || 0) + a.cash) * 100) / 100,
  };
}

/** POST /api/shifts/open { openingCash } */
router.post(
  '/open',
  wrap(async (req, res) => {
    const existing = await Shift.findOne({ userId: req.user.id, endedAt: null });
    if (existing) return fail(res, 'SHIFT_ALREADY_OPEN', 409);

    /**
     * 🔒 كاشير واحد بس في نفس الوقت.
     * لو اتنين فتحوا شيفت مع بعض، الدرج بيبقى مشترك ومحدش يقدر يقول
     * الفرق بتاع مين — فالنظام بيمنع ده من الأساس.
     */
    const other = await Shift.findOne({ endedAt: null }).populate('userId', 'name');
    if (other) {
      return res.status(409).json({
        error: 'Another shift is open',
        code: 'ANOTHER_SHIFT_OPEN',
        details: { name: other.userId?.name || '', startedAt: other.startedAt },
      });
    }

    const openingCash = Number(req.body?.openingCash ?? 0);
    if (!Number.isFinite(openingCash) || openingCash < 0) return fail(res, 'INVALID_CASH', 400);

    const startedAt = new Date();
    const workers = await resolveWorkers(req.body?.workers, startedAt);
    const shift = await Shift.create({
      userId: req.user.id,
      openingCash,
      startedAt,
      workers,
    });
    await audit({
      userId: req.user.id,
      action: 'shift.open',
      entity: 'Shift',
      entityId: shift._id,
      after: { openingCash, workers: workers.map((w) => w.name) },
    });
    res.status(201).json(shift);
  })
);

/** POST /api/shifts/close { closingCash } — بيقارن المعدود بالمتوقّع */
router.post(
  '/close',
  wrap(async (req, res) => {
    const shift = await Shift.findOne({ userId: req.user.id, endedAt: null });
    if (!shift) return fail(res, 'NO_OPEN_SHIFT', 409);

    const closingCash = Number(req.body?.closingCash);
    if (!Number.isFinite(closingCash) || closingCash < 0) return fail(res, 'INVALID_CASH', 400);

    // فاتورة مفتوحة لسه = الشيفت مايتقفلش، عشان مايضيعش تحصيل
    const stillOpen = await Order.countDocuments({ shiftId: shift._id, status: 'open' });
    if (stillOpen > 0) return fail(res, 'OPEN_ORDERS_EXIST', 409);

    const summary = await summarizeShift(shift);

    shift.closingCash = closingCash;
    shift.expectedCash = summary.expectedCash;
    shift.difference = Math.round((closingCash - summary.expectedCash) * 100) / 100;
    shift.endedAt = new Date();
    // اللي كان لسه موجود، وقت مشيه = وقت قفل الشيفت
    for (const w of shift.workers) if (!w.leftAt) w.leftAt = shift.endedAt;
    await shift.save();

    await audit({
      userId: req.user.id,
      action: 'shift.close',
      entity: 'Shift',
      entityId: shift._id,
      after: { closingCash, expectedCash: shift.expectedCash, difference: shift.difference },
    });

    res.json({ shift, summary });
  })
);

/**
 * PATCH /api/shifts/current/workers { workers: [ids] }
 * الكاشير بيعدّل مين موجود في شيفته وهو شغّال — حد جه متأخر أو مشي بدري،
 * والنظام بيسجّل ساعة الدخول وساعة الخروج لكل باريستا لوحده.
 */
router.patch(
  '/current/workers',
  wrap(async (req, res) => {
    const shift = await Shift.findOne({ userId: req.user.id, endedAt: null });
    if (!shift) return fail(res, 'NO_OPEN_SHIFT', 409);

    const before = stillOn(shift).map((w) => w.name);
    await applyRoster(shift, req.body?.workers);
    await shift.save();

    await audit({
      userId: req.user.id,
      action: 'shift.workers.update',
      entity: 'Shift',
      entityId: shift._id,
      before: { workers: before },
      after: { workers: stillOn(shift).map((w) => w.name) },
    });

    res.json({ shift, summary: await summarizeShift(shift) });
  })
);

/**
 * PATCH /api/shifts/current/worker-times { workerId, joinedAt, leftAt }
 * تصحيح مواعيد باريستا واحد — الكاشير نسي يسجّله وهو داخل، أو كتب الساعة غلط.
 */
router.patch(
  '/current/worker-times',
  wrap(async (req, res) => {
    const shift = await Shift.findOne({ userId: req.user.id, endedAt: null });
    if (!shift) return fail(res, 'NO_OPEN_SHIFT', 409);

    const id = oid(req.body?.workerId);
    if (!id) return fail(res, 'BAD_ID', 400);

    // آخر فترة للباريستا ده في الشيفت — هي اللي بتتصحّح
    const entry = [...shift.workers].reverse().find((w) => String(w.workerId) === String(id));
    if (!entry) return fail(res, 'NOT_FOUND', 404);

    const parse = (v) => {
      if (v === null || v === '') return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? undefined : d;
    };

    if (req.body?.joinedAt !== undefined) {
      const d = parse(req.body.joinedAt);
      if (d === undefined || d === null) return fail(res, 'BAD_RANGE', 400);
      entry.joinedAt = d;
    }
    if (req.body?.leftAt !== undefined) {
      const d = parse(req.body.leftAt);
      if (d === undefined) return fail(res, 'BAD_RANGE', 400);
      entry.leftAt = d;
    }
    // مايمشيش قبل ما يجي
    if (entry.leftAt && entry.leftAt < entry.joinedAt) return fail(res, 'BAD_RANGE', 400);

    await shift.save();
    await audit({
      userId: req.user.id,
      action: 'shift.workers.times',
      entity: 'Shift',
      entityId: shift._id,
      after: { worker: entry.name, joinedAt: entry.joinedAt, leftAt: entry.leftAt },
    });

    res.json({ shift, summary: await summarizeShift(shift) });
  })
);

/**
 * GET /api/shifts/active (مدير)
 * مين شغّال دلوقتي: الكاشير · من إمتى · العمّال · اللي اتحصّل لحد دلوقتي.
 */
router.get(
  '/active',
  managerOnly,
  wrap(async (req, res) => {
    const shift = await Shift.findOne({ endedAt: null }).populate('userId', 'name role').lean();
    if (!shift) return res.json({ shift: null, summary: null });
    res.json({
      shift,
      summary: await summarizeShift({ _id: shift._id, openingCash: shift.openingCash }),
    });
  })
);

/** GET /api/shifts/current — الشيفت المفتوح وملخّصه (كل موظف بيشوف شيفته هو) */
router.get(
  '/current',
  wrap(async (req, res) => {
    const shift = await Shift.findOne({ userId: req.user.id, endedAt: null });
    if (!shift) return res.json({ shift: null, summary: null });
    res.json({ shift, summary: await summarizeShift(shift) });
  })
);

/** GET /api/shifts (مدير) ?<فلاتر> — كل الشيفتات بملخّصاتها */
router.get(
  '/',
  managerOnly,
  wrap(async (req, res) => {
    const f = {};
    const { from, to } = resolveRange(req.query);
    if (from || to) {
      f.startedAt = {};
      if (from) f.startedAt.$gte = from;
      if (to) f.startedAt.$lte = to;
    }
    if (oid(req.query.userId)) f.userId = oid(req.query.userId);
    if (req.query.status === 'open') f.endedAt = null;
    if (req.query.status === 'closed') f.endedAt = { $ne: null };

    const shifts = await Shift.find(f).sort({ startedAt: -1 }).limit(200).populate('userId', 'name role').lean();

    const rows = await Promise.all(
      shifts.map(async (s) => ({ ...s, summary: await summarizeShift({ _id: s._id, openingCash: s.openingCash }) }))
    );
    res.json({ rows });
  })
);

/** GET /api/shifts/:id (مدير) */
router.get(
  '/:id',
  managerOnly,
  wrap(async (req, res) => {
    const shift = await Shift.findById(req.params.id).populate('userId', 'name role').lean();
    if (!shift) return fail(res, 'NOT_FOUND', 404);
    res.json({ shift, summary: await summarizeShift({ _id: shift._id, openingCash: shift.openingCash }) });
  })
);

export default router;
