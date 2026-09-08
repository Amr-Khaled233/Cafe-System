import { Router } from 'express';
import AuditLog from '../models/AuditLog.js';
import { managerOnly } from '../middleware/auth.js';
import { wrap } from '../utils/errors.js';
import { oid, rx } from '../filters.js';
import { resolveRange } from '../utils/dates.js';
import { sendXlsx, pickLang, label as L } from '../utils/xlsx.js';

const router = Router();
router.use(managerOnly); // 🔒 سجل العمليات للمدير بس

function buildFilter(query) {
  const f = {};
  const { from, to } = resolveRange(query);
  if (from || to) {
    f.at = {};
    if (from) f.at.$gte = from;
    if (to) f.at.$lte = to;
  }
  if (oid(query.userId)) f.userId = oid(query.userId);
  if (query.action) f.action = rx(query.action);
  if (query.entity) f.entity = query.entity;
  return f;
}

/** GET /api/audit ?<فلاتر> */
router.get(
  '/',
  wrap(async (req, res) => {
    const f = buildFilter(req.query);
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const page = Math.max(Number(req.query.page) || 1, 1);

    const [rows, total] = await Promise.all([
      AuditLog.find(f)
        .sort({ at: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('userId', 'name role')
        .lean(),
      AuditLog.countDocuments(f),
    ]);

    res.json({ rows, total, page, limit, pages: Math.ceil(total / limit) });
  })
);

/** GET /api/audit/actions — قائمة الأنواع الموجودة، للفلتر */
router.get(
  '/actions',
  wrap(async (req, res) => res.json(await AuditLog.distinct('action')))
);

/** GET /api/audit/export.xlsx */
router.get(
  '/export.xlsx',
  wrap(async (req, res) => {
    const lang = pickLang(req);
    const rows = await AuditLog.find(buildFilter(req.query))
      .sort({ at: -1 })
      .limit(5000)
      .populate('userId', 'name')
      .lean();

    await sendXlsx(res, {
      filename: L(lang, 'سجل-العمليات.xlsx', 'audit-log.xlsx'),
      sheetName: L(lang, 'سجل العمليات', 'Audit log'),
      rtl: lang === 'ar',
      columns: [
        { key: 'at', header: L(lang, 'التاريخ', 'Date'), type: 'datetime', width: 18 },
        { key: 'user', header: L(lang, 'الموظف', 'User'), width: 20, get: (x) => x.userId?.name || '' },
        { key: 'action', header: L(lang, 'العملية', 'Action'), width: 22 },
        { key: 'entity', header: L(lang, 'الجهة', 'Entity'), width: 14 },
        { key: 'before', header: L(lang, 'قبل', 'Before'), width: 40, get: (x) => JSON.stringify(x.before ?? '') },
        { key: 'after', header: L(lang, 'بعد', 'After'), width: 40, get: (x) => JSON.stringify(x.after ?? '') },
      ],
      rows,
    });
  })
);

export default router;
