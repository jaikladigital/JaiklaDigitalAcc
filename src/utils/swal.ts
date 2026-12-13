import Swal from 'sweetalert2';

const baseCustomClass = {
  popup: 'jkd-swal-popup',
};

export function toastSuccess(title: string, text?: string) {
  return Swal.fire({
    toast: true,
    position: 'top-end',
    icon: 'success',
    title,
    text,
    showConfirmButton: false,
    timer: 2600,
    timerProgressBar: true,
    customClass: baseCustomClass,
  });
}

export function toastError(title: string, text?: string) {
  return Swal.fire({
    toast: true,
    position: 'top-end',
    icon: 'error',
    title,
    text,
    showConfirmButton: false,
    timer: 3800,
    timerProgressBar: true,
    customClass: baseCustomClass,
  });
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export async function confirmDelete(itemLabel: string): Promise<boolean> {
  const safeLabel = escapeHtml(itemLabel);
  const res = await Swal.fire({
    title: 'ยืนยันการลบข้อมูล?',
    html: `
      <div style="text-align:left;background:#fef2f2;border:1px solid #fecaca;border-radius:12px;padding:12px 14px;margin-top:6px;">
        <div style="font-size:13px;font-weight:700;color:#991b1b;word-break:break-word;">${safeLabel}</div>
        <div style="font-size:12.5px;color:#475569;margin-top:6px;line-height:1.5;">
          ข้อมูลนี้จะถูกลบออกจากฐานข้อมูลถาวรและไม่สามารถกู้คืนได้
        </div>
      </div>
    `,
    icon: 'warning',
    showCancelButton: true,
    confirmButtonColor: '#dc2626',
    cancelButtonColor: '#64748b',
    confirmButtonText: 'ยืนยันลบข้อมูล',
    cancelButtonText: 'ยกเลิก',
    reverseButtons: true,
    customClass: baseCustomClass,
  });
  return res.isConfirmed;
}

export async function confirmDeleteExpenseItem(params: {
  title: string;
  badgeText?: string;
  subtitle?: string;
  amountText?: string;
  extraNote?: string;
}): Promise<boolean> {
  const safeTitle = escapeHtml(params.title);
  const safeBadge = params.badgeText ? escapeHtml(params.badgeText) : '';
  const safeSub = params.subtitle ? escapeHtml(params.subtitle) : '';
  const safeAmount = params.amountText ? escapeHtml(params.amountText) : '';
  const safeNote = params.extraNote ? escapeHtml(params.extraNote) : '';

  const res = await Swal.fire({
    title: 'ยืนยันการลบรายการบัญชี?',
    html: `
      <div style="text-align:left;space-y:8px;font-size:13px;">
        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            ${safeBadge ? `<span style="font-family:monospace;font-weight:700;font-size:12px;color:#be123c;background:#fff1f2;border:1px solid #fecdd3;padding:2px 8px;border-radius:6px;">${safeBadge}</span>` : '<span></span>'}
            ${safeAmount ? `<span style="font-family:monospace;font-weight:700;color:#0f172a;font-size:14px;">${safeAmount}</span>` : ''}
          </div>
          <div style="font-weight:700;color:#0f172a;margin-top:8px;word-break:break-word;">${safeTitle}</div>
          ${safeSub ? `<div style="color:#475569;font-size:12px;margin-top:3px;word-break:break-word;">${safeSub}</div>` : ''}
        </div>
        ${safeNote ? `<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:10px 12px;margin-top:10px;color:#92400e;font-size:12px;line-height:1.5;">${safeNote}</div>` : ''}
        <div style="color:#b91c1c;font-size:12px;margin-top:10px;">
          การลบรายการจะทำให้ยอดสรุปภาษี/งบรายเดือนเปลี่ยนแปลงทันที และไม่สามารถย้อนกลับได้
        </div>
      </div>
    `,
    icon: 'warning',
    showCancelButton: true,
    confirmButtonColor: '#dc2626',
    cancelButtonColor: '#64748b',
    confirmButtonText: 'ยืนยันลบรายการนี้',
    cancelButtonText: 'ยกเลิก',
    reverseButtons: true,
    customClass: baseCustomClass,
  });
  return res.isConfirmed;
}

export async function confirmDeleteUrgentRequest(params: {
  voucherNo: string;
  payerName: string;
  description: string;
  netPaidText: string;
  hasLinkedExpense: boolean;
  linkedExpenseVoucher?: string;
}): Promise<'cancel' | 'delete_request_only' | 'delete_both'> {
  const safeVoucher = escapeHtml(params.voucherNo);
  const safePayer = escapeHtml(params.payerName);
  const safeDesc = escapeHtml(params.description);
  const safeAmt = escapeHtml(params.netPaidText);
  const safeLinked = params.linkedExpenseVoucher ? escapeHtml(params.linkedExpenseVoucher) : safeVoucher;

  if (!params.hasLinkedExpense) {
    const res = await Swal.fire({
      title: `ลบคำขอเบิกด่วน ${safeVoucher}?`,
      html: `
        <div style="text-align:left;font-size:13px;">
          <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <span style="font-family:monospace;font-weight:700;font-size:12px;color:#be123c;background:#fff1f2;border:1px solid #fecdd3;padding:2px 8px;border-radius:6px;">${safeVoucher}</span>
              <span style="font-family:monospace;font-weight:700;color:#0f172a;font-size:14px;">${safeAmt}</span>
            </div>
            <div style="font-weight:700;color:#0f172a;margin-top:8px;">ผู้ส่ง: ${safePayer}</div>
            <div style="color:#475569;font-size:12px;margin-top:3px;word-break:break-word;">${safeDesc}</div>
          </div>
          <div style="color:#b91c1c;font-size:12px;margin-top:10px;">
            รายการนี้ยังไม่ได้บันทึกลงสมุดรายจ่ายบัญชี — เมื่อลบแล้วจะไม่สามารถกู้คืนได้
          </div>
        </div>
      `,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonColor: '#dc2626',
      cancelButtonColor: '#64748b',
      confirmButtonText: 'ยืนยันลบคำขอนี้',
      cancelButtonText: 'ยกเลิก',
      reverseButtons: true,
      customClass: baseCustomClass,
    });
    return res.isConfirmed ? 'delete_request_only' : 'cancel';
  }

  const res = await Swal.fire({
    title: `จัดการลบรายการ ${safeVoucher}`,
    html: `
      <div style="text-align:left;font-size:13px;">
        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span style="font-family:monospace;font-weight:700;font-size:12px;color:#be123c;background:#fff1f2;border:1px solid #fecdd3;padding:2px 8px;border-radius:6px;">${safeVoucher}</span>
            <span style="font-family:monospace;font-weight:700;color:#0f172a;font-size:14px;">${safeAmt}</span>
          </div>
          <div style="font-weight:700;color:#0f172a;margin-top:8px;">ผู้ส่ง: ${safePayer}</div>
          <div style="color:#475569;font-size:12px;margin-top:3px;word-break:break-word;">${safeDesc}</div>
        </div>
        <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:10px;padding:10px 12px;margin-top:10px;color:#065f46;font-size:12px;line-height:1.5;">
          <strong>หมายเหตุสำคัญ:</strong> คำขอนี้ถูกนำเข้าเป็นเอกสารรายจ่ายบัญชีแล้ว (รหัสอ้างอิง <strong>${safeLinked}</strong>) กรุณาเลือกรูปแบบการลบที่ต้องการ
        </div>
      </div>
    `,
    icon: 'warning',
    showCancelButton: true,
    showDenyButton: true,
    confirmButtonColor: '#d97706',
    denyButtonColor: '#b91c1c',
    cancelButtonColor: '#64748b',
    confirmButtonText: 'ลบเฉพาะคำขอ (เก็บรายจ่ายบัญชีไว้)',
    denyButtonText: 'ลบทั้งคำขอ + รายจ่ายในบัญชี',
    cancelButtonText: 'ยกเลิก',
    reverseButtons: true,
    customClass: baseCustomClass,
  });

  if (res.isDenied) return 'delete_both';
  if (res.isConfirmed) return 'delete_request_only';
  return 'cancel';
}

export async function confirmAction(
  title: string,
  text: string,
  confirmButtonText = 'ยืนยัน'
): Promise<boolean> {
  const res = await Swal.fire({
    title,
    text,
    icon: 'question',
    showCancelButton: true,
    confirmButtonColor: '#1d4ed8',
    cancelButtonColor: '#64748b',
    confirmButtonText,
    cancelButtonText: 'ยกเลิก',
    reverseButtons: true,
    customClass: baseCustomClass,
  });
  return res.isConfirmed;
}

export function showUploadLoading(title = 'กำลังอัปโหลดไฟล์...') {
  Swal.fire({
    title,
    text: 'กรุณารอสักครู่ ระบบกำลังบันทึกไฟล์อย่างปลอดภัย',
    allowOutsideClick: false,
    allowEscapeKey: false,
    didOpen: () => {
      Swal.showLoading();
    },
    customClass: baseCustomClass,
  });
}

export function closeSwal() {
  Swal.close();
}
