import mongoose from 'mongoose';

/**
 * باريستا في الشيفت: جه إمتى ومشي إمتى.
 * الاسم متنسوخ وقت التسجيل — لو الباريستا اتشال أو اتغيّر اسمه بعدين،
 * الشيفتات القديمة تفضل مفهومة زي ما كانت.
 * leftAt = null يعني لسه موجود. الباريستا الواحد ممكن يبقى ليه أكتر من فترة
 * في نفس الشيفت (مشي ورجع)، فبنسيب التكرار مقصود.
 */
const ShiftWorkerSchema = new mongoose.Schema(
  {
    workerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Worker', required: true },
    name: { type: String, required: true },
    joinedAt: { type: Date, default: Date.now },
    leftAt: { type: Date, default: null },
  },
  { _id: false }
);

// شيفت موظف: من فتحه لغاية قفله بعدّ الكاش
const ShiftSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },
    openingCash: { type: Number, default: 0 },
    closingCash: { type: Number, default: null },
    expectedCash: { type: Number, default: null },
    difference: { type: Number, default: null },
    // الباريستات اللي اشتغلوا في الشيفت ده بمواعيدهم
    workers: { type: [ShiftWorkerSchema], default: [] },
  },
  { timestamps: true }
);

ShiftSchema.index({ userId: 1, endedAt: 1 });
ShiftSchema.index({ startedAt: -1 });

export default mongoose.models.Shift || mongoose.model('Shift', ShiftSchema);
