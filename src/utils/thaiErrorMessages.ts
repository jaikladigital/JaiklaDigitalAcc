import { auth, getFirebaseTargetInfo } from '../firebase';
import { getUtf8ByteLength } from '../types/accounting';

export interface FriendlyErrorResult {
  title: string;
  message: string;
}

export interface ExpenseRuleCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * Validates an outgoing `expenses` payload against Firestore rules invariants
 * before sending it to the server, returning plain Thai feedback if anything is invalid.
 */
export function validateExpensePayloadForRules(
  payload: Record<string, unknown>
): ExpenseRuleCheckResult {
  const projectId = String(payload.projectId || '');
  if (!projectId || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) {
    return {
      ok: false,
      reason: 'รหัสโปรเจกต์ปลายทางไม่ถูกต้อง กรุณาเลือกโปรเจกต์ใหม่หรือลองตั้งค่าโปรเจกต์กลางอีกครั้ง',
    };
  }

  const eventName = String(payload.eventName || '');
  if (!eventName || getUtf8ByteLength(eventName) > 250) {
    return {
      ok: false,
      reason: 'ชื่อโปรเจกต์ / Event ว่างอยู่หรือยาวเกินกำหนด (สูงสุด 250 ไบต์)',
    };
  }

  const supplierName = String(payload.supplierName || '');
  if (!supplierName || getUtf8ByteLength(supplierName) > 250) {
    return {
      ok: false,
      reason: 'ชื่อร้านค้าหรือผู้รับเงินว่างอยู่หรือยาวเกินกำหนด',
    };
  }

  const description = String(payload.description || '');
  if (!description || getUtf8ByteLength(description) > 500) {
    return {
      ok: false,
      reason: 'รายละเอียดค่าใช้จ่ายว่างอยู่หรือยาวเกินกำหนด (เมื่อรวมข้อความภาษาไทยต้องไม่เกิน 500 ไบต์)',
    };
  }

  const paymentDate = String(payload.paymentDate || '');
  if (getUtf8ByteLength(paymentDate) < 8 || getUtf8ByteLength(paymentDate) > 30) {
    return {
      ok: false,
      reason: 'รูปแบบวันที่จ่ายเงินไม่ถูกต้อง กรุณาเลือกวัน/เดือน/ปีใหม่อีกครั้ง',
    };
  }

  const monthYear = String(payload.monthYear || '');
  if (!/^\d{4}-\d{2}$/.test(monthYear)) {
    return {
      ok: false,
      reason: 'รูปแบบเดือนบัญชี (YYYY-MM) ไม่ถูกต้อง กรุณาตรวจสอบวันที่จ่ายเงินอีกครั้ง',
    };
  }

  const amount = Number(payload.amount);
  const vatRate = Number(payload.vatRate);
  const vatAmount = Number(payload.vatAmount);
  const whtRate = Number(payload.whtRate);
  const whtAmount = Number(payload.whtAmount);
  const netPaid = Number(payload.netPaid);

  if (
    !Number.isFinite(amount) ||
    amount < 0 ||
    !Number.isFinite(vatAmount) ||
    vatAmount < 0 ||
    !Number.isFinite(whtAmount) ||
    whtAmount < 0 ||
    !Number.isFinite(netPaid) ||
    netPaid < 0
  ) {
    return {
      ok: false,
      reason: 'ยอดเงิน VAT หรือภาษีหัก ณ ที่จ่ายไม่ถูกต้อง (ต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป)',
    };
  }

  if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 30) {
    return {
      ok: false,
      reason: 'อัตรา VAT ต้องอยู่ระหว่าง 0% ถึง 30%',
    };
  }

  if (!Number.isFinite(whtRate) || whtRate < 0 || whtRate > 30) {
    return {
      ok: false,
      reason: 'อัตราหัก ณ ที่จ่าย (WHT) ต้องอยู่ระหว่าง 0% ถึง 30%',
    };
  }

  const receiptUrl = String(payload.receiptUrl || '');
  const extraPhotoUrl = String(payload.extraPhotoUrl || '');
  if (getUtf8ByteLength(receiptUrl) > 60000 || getUtf8ByteLength(extraPhotoUrl) > 60000) {
    return {
      ok: false,
      reason: 'ขนาดไฟล์รูปภาพใบเสร็จที่แนบมาใหญ่เกินขีดจำกัดของเอกสาร กรุณาลดขนาดหรืออัปโหลดรูปใหม่อีกครั้ง',
    };
  }

  const teamUids = Array.isArray(payload.teamUids) ? payload.teamUids : [];
  const createdBy = String(payload.createdBy || '');
  if (
    teamUids.length < 1 ||
    teamUids.length > 30 ||
    typeof teamUids[0] !== 'string' ||
    (createdBy && !teamUids.includes(createdBy))
  ) {
    return {
      ok: false,
      reason: 'ข้อมูลสิทธิ์ผู้ใช้งานในทีมไม่สมบูรณ์ กรุณารีเฟรชหน้าเว็บหรือเข้าสู่ระบบใหม่อีกครั้ง',
    };
  }

  return { ok: true };
}

/**
 * Converts technical Firebase/Firestore/Auth/Network errors into clear, plain Thai explanations
 * that accountants and business users can understand immediately.
 */
export function formatFriendlyAccountingError(
  error: unknown,
  context: {
    actionLabel: string;
    targetCollection?: 'expenses' | 'urgent_requests' | 'projects' | 'general';
    projectExistsInDb?: boolean;
    alreadySavedExpenseId?: string;
  }
): FriendlyErrorResult {
  const raw = error instanceof Error ? error.message : String(error || '');
  const lower = raw.toLowerCase();
  const currentUser = auth.currentUser;
  const email = currentUser?.email || '';
  const isVerified = Boolean(currentUser?.emailVerified);
  const { databaseId } = getFirebaseTargetInfo();

  const title = `${context.actionLabel}ไม่สำเร็จ`;

  if (!currentUser) {
    return {
      title,
      message: 'ยังไม่ได้เข้าสู่ระบบหรือเซสชันหมดอายุ กรุณาเข้าสู่ระบบด้วย Google ใหม่อีกครั้ง',
    };
  }

  if (lower.includes('permission') || lower.includes('permission_denied')) {
    if (!isVerified) {
      return {
        title,
        message: `บัญชี ${email || 'ปัจจุบัน'} ยังไม่ได้รับการยืนยันอีเมลในระบบความปลอดภัย กรุณาออกจากระบบแล้วเข้าสู่ระบบด้วย Google ใหม่อีกครั้ง`,
      };
    }

    if (
      context.targetCollection === 'urgent_requests' &&
      email !== 'jaikladigital@gmail.com'
    ) {
      return {
        title,
        message: `การจัดการกล่องคำขอเบิกด่วนจำกัดเฉพาะบัญชีผู้ดูแลระบบ (jaikladigital@gmail.com) เท่านั้น ขณะนี้คุณเข้าสู่ระบบด้วย ${email || 'บัญชีอื่น'}`,
      };
    }

    if (context.alreadySavedExpenseId) {
      return {
        title,
        message:
          'รายการรายจ่ายถูกบันทึกลงบัญชีเรียบร้อยแล้ว แต่ระบบไม่สามารถอัปเดตสถานะในกล่องคำขอเบิกด่วนให้ตรงกันได้ กรุณากดปุ่ม "ซิงก์สถานะ" หรือลองแก้ไขสถานะอีกครั้งเพื่อไม่ให้เกิดรายการซ้ำ',
      };
    }

    if (context.projectExistsInDb === false) {
      return {
        title,
        message:
          'ไม่พบโปรเจกต์ปลายทางที่เลือกอยู่ในฐานข้อมูล (อาจถูกลบหรือยังสร้างไม่เสร็จ) กรุณาเลือกโปรเจกต์ใหม่ หรือกด "ตั้งค่าโปรเจกต์กลางบริษัท" ก่อนบันทึกอีกครั้ง',
      };
    }

    if (context.targetCollection === 'expenses') {
      return {
        title,
        message:
          'ฐานข้อมูลปฏิเสธการบันทึกรายจ่ายเนื่องจากข้อมูลบางช่องไม่ผ่านเงื่อนไขตรวจสอบ (เช่น ไม่พบโปรเจกต์ปลายทาง ข้อความหรือรูปภาพเกินขนาดที่กำหนด หรือบัญชีที่เข้าสู่ระบบไม่มีสิทธิ์เขียนลงฐานข้อมูลชุดนี้)',
      };
    }

    if (context.targetCollection === 'urgent_requests') {
      return {
        title,
        message:
          'ไม่สามารถอัปเดตสถานะคำขอเบิกด่วนได้ เนื่องจากข้อมูลเดิมของคำขอไม่ครบตามเกณฑ์ตรวจสอบ หรือบัญชีนี้ไม่มีสิทธิ์แก้ไขในฐานข้อมูลชุดปัจจุบัน (' +
          (databaseId || '(default)') +
          ')',
      };
    }

    return {
      title,
      message:
        'ระบบไม่ได้รับอนุญาตให้บันทึกข้อมูลรายการนี้ กรุณาตรวจสอบว่าเข้าสู่ระบบด้วยบัญชีผู้ดูแลระบบถูกต้อง และข้อมูลโปรเจกต์หรือช่องข้อความทั้งหมดครบถ้วนสมบรูณ์',
    };
  }

  if (
    lower.includes('unavailable') ||
    lower.includes('network') ||
    lower.includes('offline') ||
    lower.includes('timeout')
  ) {
    return {
      title,
      message: 'ไม่สามารถเชื่อมต่อฐานข้อมูลได้ชั่วคราว (อินเทอร์เน็ตขาดช่วง) กรุณาตรวจสอบสัญญาณแล้วลองใหม่อีกครั้ง',
    };
  }

  if (lower.includes('resource-exhausted') || lower.includes('quota') || lower.includes('too large')) {
    return {
      title,
      message: 'ขนาดข้อมูลหรือรูปหลักฐานใหญ่เกินกำหนด กรุณาลดขนาดรูปภาพแล้วลองบันทึกใหม่อีกครั้ง',
    };
  }

  if (lower.includes('not-found')) {
    return {
      title,
      message: 'ไม่พบเอกสารต้นทางในฐานข้อมูล (รายการอาจถูกลบไปแล้ว) กรุณารีเฟรชหน้าจอเพื่อดึงข้อมูลล่าสุด',
    };
  }

  return {
    title,
    message: raw
      ? `เกิดข้อผิดพลาดระหว่างบันทึกข้อมูล: ${raw}`
      : 'เกิดข้อผิดพลาดที่ไม่คาดคิด กรุณาลองใหม่อีกครั้ง',
  };
}
