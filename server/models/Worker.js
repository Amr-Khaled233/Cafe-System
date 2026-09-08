import mongoose from 'mongoose';

/**
 * باريستا — اللي بيعمل المشاريب.
 * دول مش مستخدمين النظام: مالهمش إيميل ولا باسورد ومابيدخلوش عليه.
 * المدير بيضيفهم، والكاشير بيحدد مين منهم موجود في الشيفت وجه إمتى ومشي إمتى.
 */
const WorkerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, default: '', trim: true },
    note: { type: String, default: '' },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

WorkerSchema.index({ active: 1, name: 1 });

export default mongoose.models.Worker || mongoose.model('Worker', WorkerSchema);
