import { Router } from 'express';
import bcrypt from 'bcryptjs';
import User from '../models/User.js';
import Shift from '../models/Shift.js';
import { managerOnly } from '../middleware/auth.js';
import { wrap, fail } from '../utils/errors.js';
import { audit } from '../utils/audit.js';
import { rx } from '../filters.js';
import { isEmailConfigured, resetPasswordEmail, sendMail } from '../utils/mailer.js';
import { createResetToken, RESET_TTL_MINUTES, resetLink } from '../utils/resetToken.js';

/** إيميل بسيط الشكل — التحقق الحقيقي بيحصل لما الرسالة توصل فعلاً */
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const router = Router();
router.use(managerOnly); // 🔒 إدارة الحسابات للمدير بس

/** GET /api/users/email-status (مدير) — الإيميل متظبط ولا لأ */
router.get(
  '/email-status',
  wrap(async (req, res) => res.json({ configured: isEmailConfigured() }))
);

/** GET /api/users */
router.get(
  '/',
  wrap(async (req, res) => {
    const f = {};
    if (req.query.role) f.role = req.query.role;
    if (req.query.active === 'true') f.active = true;
    if (req.query.active === 'false') f.active = false;
    if (req.query.q) {
      const r = rx(req.query.q);
      f.$or = [{ name: r }, { username: r }, { email: r }];
    }

    const users = await User.find(f).sort({ name: 1 }).lean();

    // عدد الشيفتات وآخر شيفت لكل موظف
    const shifts = await Shift.aggregate([
      { $group: { _id: '$userId', count: { $sum: 1 }, lastAt: { $max: '$startedAt' } } },
    ]);
    const byId = Object.fromEntries(shifts.map((s) => [String(s._id), s]));

    res.json(
      users.map((u) => ({
        ...u,
        shiftsCount: byId[String(u._id)]?.count || 0,
        lastShiftAt: byId[String(u._id)]?.lastAt || null,
      }))
    );
  })
);

/**
 * اليوزرنيم بيتولّد من الإيميل — مابقاش حاجة المدير يكتبها.
 * لسه موجود جوّه لأنه مفتاح فريد قديم ومربوط بحسابات اتعملت قبل الإيميل.
 */
async function usernameFromEmail(email) {
  const base = (email.split('@')[0] || 'user').replace(/[^a-z0-9._-]/g, '').slice(0, 24) || 'user';
  const stem = base.length >= 3 ? base : `${base}usr`;
  for (let i = 0; i < 50; i += 1) {
    const candidate = i === 0 ? stem : `${stem}${i + 1}`;
    if (!(await User.findOne({ username: candidate }).lean())) return candidate;
  }
  return `user${Date.now().toString(36)}`;
}

/** POST /api/users { name, email, password, role } */
router.post(
  '/',
  wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');
    const role = req.body?.role;
    const email = String(req.body?.email || '').trim().toLowerCase();

    if (!name) return fail(res, 'MISSING_NAME', 400);
    // الإيميل بقى إجباري: هو اللي بيتسجَّل بيه الدخول وبيوصل عليه استرجاع الباسورد
    if (!email) return fail(res, 'MISSING_EMAIL', 400);
    if (!EMAIL_RX.test(email)) return fail(res, 'INVALID_EMAIL', 400);
    if (password.length < 6) return fail(res, 'PASSWORD_TOO_SHORT', 400);
    if (!['reception', 'manager'].includes(role)) return fail(res, 'INVALID_ROLE', 400);

    if (await User.findOne({ email })) return fail(res, 'EMAIL_TAKEN', 409);
    const username = await usernameFromEmail(email);

    const user = await User.create({
      name,
      username,
      email: email || null,
      role,
      passwordHash: await bcrypt.hash(password, 10),
    });

    await audit({
      userId: req.user.id,
      action: 'user.create',
      entity: 'User',
      entityId: user._id,
      after: { name, email, username, role },
    });

    res.status(201).json({ _id: user._id, name, username, email: user.email, role, active: true });
  })
);

/** PATCH /api/users/:id { name, role, active, password } */
router.patch(
  '/:id',
  wrap(async (req, res) => {
    const before = await User.findById(req.params.id).lean();
    if (!before) return fail(res, 'NOT_FOUND', 404);

    const patch = {};
    if (req.body?.name !== undefined) patch.name = String(req.body.name).trim();

    if (req.body?.role !== undefined) {
      if (!['reception', 'manager'].includes(req.body.role)) return fail(res, 'INVALID_ROLE', 400);
      patch.role = req.body.role;
    }

    if (req.body?.active !== undefined) {
      // مانسمحش المدير يعطّل نفسه ويقفل على نفسه بره
      if (String(before._id) === req.user.id && req.body.active === false) {
        return fail(res, 'CANNOT_DISABLE_SELF', 400);
      }
      patch.active = !!req.body.active;
    }

    if (req.body?.email !== undefined) {
      const email = String(req.body.email || '').trim().toLowerCase();
      if (email && !EMAIL_RX.test(email)) return fail(res, 'INVALID_EMAIL', 400);
      // مانسمحش بشيل الإيميل — من غيره الحساب مايقدرش يدخل
      if (!email) return fail(res, 'MISSING_EMAIL', 400);
      const clash = await User.findOne({ email, _id: { $ne: before._id } });
      if (clash) return fail(res, 'EMAIL_TAKEN', 409);
      patch.email = email;
    }

    if (req.body?.password) {
      if (String(req.body.password).length < 6) return fail(res, 'PASSWORD_TOO_SHORT', 400);
      patch.passwordHash = await bcrypt.hash(String(req.body.password), 10);
      // 🔒 تغيير الباسورد بيقفل كل الجلسات المفتوحة للحساب ده
      patch.tokenVersion = (before.tokenVersion || 0) + 1;
    }

    // آخر مدير نشط لازم يفضل موجود
    if (patch.role === 'reception' || patch.active === false) {
      const managers = await User.countDocuments({ role: 'manager', active: true, _id: { $ne: before._id } });
      if (before.role === 'manager' && managers === 0) return fail(res, 'LAST_MANAGER', 400);
    }

    const user = await User.findByIdAndUpdate(req.params.id, patch, { new: true }).lean();

    await audit({
      userId: req.user.id,
      action: 'user.update',
      entity: 'User',
      entityId: user._id,
      before: { name: before.name, role: before.role, active: before.active },
      after: { name: user.name, role: user.role, active: user.active, passwordChanged: !!patch.passwordHash },
    });

    res.json(user);
  })
);

/**
 * POST /api/users/:id/send-reset (مدير)
 * المدير بيبعت للموظف رابط يغيّر بيه باسورده بنفسه — أنضف من إن المدير
 * يعرف باسورد حد.
 */
router.post(
  '/:id/send-reset',
  wrap(async (req, res) => {
    const user = await User.findById(req.params.id).select('+resetTokenHash +resetTokenExpiresAt');
    if (!user) return fail(res, 'NOT_FOUND', 404);
    if (!user.active) return fail(res, 'ACCOUNT_DISABLED', 409);
    if (!user.email) return fail(res, 'USER_HAS_NO_EMAIL', 400);
    if (!isEmailConfigured()) return fail(res, 'EMAIL_NOT_CONFIGURED', 503);

    const { token, hash, expiresAt } = createResetToken();
    user.resetTokenHash = hash;
    user.resetTokenExpiresAt = expiresAt;
    await user.save();

    const link = resetLink(req, token);
    const mail = resetPasswordEmail({ name: user.name, link, minutes: RESET_TTL_MINUTES });

    try {
      await sendMail({ to: user.email, ...mail });
    } catch (e) {
      // مانسيبش توكن شغّال ومحدش استلمه
      user.resetTokenHash = null;
      user.resetTokenExpiresAt = null;
      await user.save();
      console.error('[mail] manager reset send failed:', e.message);
      return fail(res, 'EMAIL_SEND_FAILED', 502);
    }

    await audit({
      userId: req.user.id,
      action: 'user.sendReset',
      entity: 'User',
      entityId: user._id,
      after: { to: user.email, expiresAt },
    });

    res.json({ ok: true, expiresAt });
  })
);

/**
 * POST /api/users/:id/revoke-sessions (مدير)
 * بيقفل كل جلسات الموظف على كل الأجهزة فوراً — من غير ما يستنى التوكن يخلص.
 */
router.post(
  '/:id/revoke-sessions',
  wrap(async (req, res) => {
    const before = await User.findById(req.params.id).lean();
    if (!before) return fail(res, 'NOT_FOUND', 404);

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { $inc: { tokenVersion: 1 } },
      { new: true }
    ).lean();

    await audit({
      userId: req.user.id,
      action: 'user.revokeSessions',
      entity: 'User',
      entityId: user._id,
      before: { tokenVersion: before.tokenVersion || 0 },
      after: { tokenVersion: user.tokenVersion },
    });

    res.json({ ok: true, tokenVersion: user.tokenVersion });
  })
);


export default router;
