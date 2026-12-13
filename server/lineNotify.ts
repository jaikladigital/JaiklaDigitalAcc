export interface EmergencyLinePayload {
  voucherNo: string;
  payerType: 'employee' | 'supplier';
  payerName: string;
  payerPhone?: string;
  submitterLineId?: string;
  submitterEmail?: string;
  submitterPhone?: string;
  submittedWithoutLogin?: boolean;
  projectName: string;
  vendorOrPayee?: string;
  description: string;
  urgencyReason?: string;
  amount: number;
  vatAmount: number;
  whtAmount: number;
  netPaid: number;
  paymentDate: string;
  emergencyStatus: 'pending_reimburse' | 'approved' | 'reimbursed';
  imageUrl?: string;
  extraPhotoUrl?: string;
  oaId?: string;
  recordedByEmail?: string;
}

export interface LineNotifyResult {
  ok: boolean;
  sentViaApi: boolean;
  mode: 'push' | 'broadcast' | 'oa_deep_link';
  oaId: string;
  oaDeepLink: string;
  addFriendLink: string;
  formattedMessage: string;
  imageAttachedInApi: boolean;
  apiError?: string;
  error?: string;
}

function formatNumber(n: number): string {
  const num = Number.isFinite(n) ? n : 0;
  return num.toLocaleString('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function sanitizeLineOaId(raw?: string): string {
  const cleaned = (raw || '@421khbew').trim();
  if (!cleaned) return '@421khbew';
  return cleaned.startsWith('@') ? cleaned : `@${cleaned}`;
}

function isValidLineImageUrl(rawUrl?: string): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('https://') || trimmed.length > 2000 || /\s/.test(trimmed)) {
    return false;
  }
  const pathOnly = trimmed.split('?')[0].split('#')[0].toLowerCase();
  if (pathOnly.endsWith('.pdf') || pathOnly.endsWith('.tif') || pathOnly.endsWith('.tiff')) {
    return false;
  }
  return true;
}

function buildSafeOaDeepLink(oaId: string, fullMessage: string, compactFallback?: string): string {
  const prefix = `https://line.me/R/oaMessage/${encodeURIComponent(oaId)}/?`;
  const encodedFull = encodeURIComponent(fullMessage);
  if (prefix.length + encodedFull.length <= 1850) {
    return `${prefix}${encodedFull}`;
  }
  const candidate = (compactFallback || fullMessage).trim();
  let shortened = candidate;
  while (shortened.length > 20 && prefix.length + encodeURIComponent(shortened).length > 1800) {
    shortened = shortened.slice(0, Math.floor(shortened.length * 0.8));
  }
  return `${prefix}${encodeURIComponent(shortened)}`;
}

function mapStatusLabel(status: EmergencyLinePayload['emergencyStatus']): string {
  switch (status) {
    case 'approved':
      return 'อนุมัติแล้ว (รอจ่ายคืนเงินสด)';
    case 'reimbursed':
      return 'คืนเงินสดเรียบร้อยแล้ว';
    default:
      return 'รอตรวจสอบและเบิกคืนเงินสด';
  }
}

function formatThaiPaymentDate(raw?: string): string {
  const clean = (raw || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!match) return clean || '-';
  const yearBe = Number(match[1]) + 543;
  return `${match[3]}/${match[2]}/${yearBe}`;
}

async function sendLineApiMessages(params: {
  oaId: string;
  formattedMessage: string;
  oaDeepLink: string;
  addFriendLink: string;
  messages: Array<Record<string, unknown>>;
  imageAttachedInApi: boolean;
}): Promise<LineNotifyResult> {
  const accessToken = (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim();
  const targetId = (process.env.LINE_TARGET_ID || '').trim();

  if (!accessToken) {
    return {
      ok: true,
      sentViaApi: false,
      mode: 'oa_deep_link',
      oaId: params.oaId,
      oaDeepLink: params.oaDeepLink,
      addFriendLink: params.addFriendLink,
      formattedMessage: params.formattedMessage,
      imageAttachedInApi: false,
    };
  }

  const endpoint = targetId
    ? 'https://api.line.me/v2/bot/message/push'
    : 'https://api.line.me/v2/bot/message/broadcast';

  const requestBody = targetId
    ? { to: targetId, messages: params.messages }
    : { messages: params.messages };

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errText = await response.text();
      return {
        ok: true,
        sentViaApi: false,
        mode: 'oa_deep_link',
        oaId: params.oaId,
        oaDeepLink: params.oaDeepLink,
        addFriendLink: params.addFriendLink,
        formattedMessage: params.formattedMessage,
        imageAttachedInApi: false,
        apiError: `LINE API ${response.status}: ${errText.slice(0, 180)}`,
      };
    }

    return {
      ok: true,
      sentViaApi: true,
      mode: targetId ? 'push' : 'broadcast',
      oaId: params.oaId,
      oaDeepLink: params.oaDeepLink,
      addFriendLink: params.addFriendLink,
      formattedMessage: params.formattedMessage,
      imageAttachedInApi: params.imageAttachedInApi,
    };
  } catch (err) {
    return {
      ok: true,
      sentViaApi: false,
      mode: 'oa_deep_link',
      oaId: params.oaId,
      oaDeepLink: params.oaDeepLink,
      addFriendLink: params.addFriendLink,
      formattedMessage: params.formattedMessage,
      imageAttachedInApi: false,
      apiError: err instanceof Error ? err.message : 'Network error calling LINE API',
    };
  }
}

export function buildEmergencyPlainMessage(payload: EmergencyLinePayload): string {
  const payerBadge = payload.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน';
  const statusText = mapStatusLabel(payload.emergencyStatus);
  const phone = (payload.submitterPhone || payload.payerPhone || '').trim();
  const submitterLineId = (payload.submitterLineId || '').trim();
  const submitterEmail = (payload.submitterEmail || '').trim();
  const contactParts = [
    submitterLineId ? `LINE ID: ${submitterLineId}` : '',
    phone ? `โทร: ${phone}` : '',
    submitterEmail ? `อีเมล: ${submitterEmail}` : '',
  ].filter(Boolean);

  const cleanImageUrl = typeof payload.imageUrl === 'string' ? payload.imageUrl.trim() : '';

  const lines = [
    `🚨 แจ้งเตือนเบิกจ่ายเงินสดฉุกเฉิน (${payload.voucherNo.trim()})${payload.submittedWithoutLogin ? ' [ส่งด่วนไม่ต้องล็อกอิน]' : ''}`,
    `บริษัท ใจกล้า ดิจิตอล จำกัด`,
    `--------------------------`,
    `• ประเภทผู้สำรองจ่าย: ${payerBadge}`,
    `• ชื่อผู้สำรองจ่าย: ${payload.payerName.trim()}`,
    contactParts.length > 0 ? `• ช่องทางติดต่อกลับ: ${contactParts.join(' | ')}` : '',
    `• โครงการ / Event: ${(payload.projectName || 'ทั่วไป').trim() || 'ทั่วไป'}`,
    payload.vendorOrPayee?.trim() ? `• ร้านค้า / ผู้รับเงินปลายทาง: ${payload.vendorOrPayee.trim()}` : '',
    `• รายการค่าใช้จ่าย: ${payload.description.trim()}`,
    payload.urgencyReason?.trim() ? `• เหตุผลฉุกเฉิน: ${payload.urgencyReason.trim()}` : '',
    `• วันที่จ่ายเงินสด: ${formatThaiPaymentDate(payload.paymentDate)}`,
    `• ยอดก่อนภาษี: ${formatNumber(payload.amount)} บาท`,
    payload.vatAmount > 0 ? `• VAT: ${formatNumber(payload.vatAmount)} บาท` : '',
    payload.whtAmount > 0 ? `• หัก ณ ที่จ่าย: -${formatNumber(payload.whtAmount)} บาท` : '',
    `• ยอดเบิกคืนสุทธิ: ${formatNumber(payload.netPaid)} บาท`,
    `• สถานะ: ${statusText}`,
    isValidLineImageUrl(cleanImageUrl)
      ? `• รูปใบเสร็จ: ${cleanImageUrl}`
      : cleanImageUrl
        ? `• หลักฐานรูปใบเสร็จ: แนบอยู่ในระบบบัญชีแล้ว (เปิดดูในเมนูเบิกจ่ายฉุกเฉิน)`
        : `• หลักฐานรูปใบเสร็จ: ยังไม่แนบรูป`,
    payload.recordedByEmail?.trim()
      ? `• บันทึกโดย: ${payload.recordedByEmail.trim()}`
      : payload.submittedWithoutLogin
        ? `• ช่องทางส่ง: ฟอร์มด่วนหน้างาน (รออนุมัติในระบบ)`
        : '',
  ].filter(Boolean);

  return lines.join('\n');
}

export async function dispatchCustomLineMessage(params: {
  message: string;
  oaId?: string;
}): Promise<LineNotifyResult> {
  const oaId = sanitizeLineOaId(params.oaId);
  const cleanMessage = (params.message || '').trim().slice(0, 4800);
  const addFriendLink = `https://line.me/R/ti/p/${encodeURIComponent(oaId)}`;

  if (!cleanMessage) {
    return {
      ok: false,
      sentViaApi: false,
      mode: 'oa_deep_link',
      oaId,
      oaDeepLink: buildSafeOaDeepLink(oaId, 'ทดสอบแจ้งเตือน'),
      addFriendLink,
      formattedMessage: '',
      imageAttachedInApi: false,
      error: 'กรุณาระบุข้อความที่ต้องการส่ง',
    };
  }

  const oaDeepLink = buildSafeOaDeepLink(oaId, cleanMessage);
  return sendLineApiMessages({
    oaId,
    formattedMessage: cleanMessage,
    oaDeepLink,
    addFriendLink,
    messages: [{ type: 'text', text: cleanMessage }],
    imageAttachedInApi: false,
  });
}

export async function dispatchEmergencyLineNotification(
  payload: EmergencyLinePayload
): Promise<LineNotifyResult> {
  const oaId = sanitizeLineOaId(payload.oaId);
  const formattedMessage = buildEmergencyPlainMessage(payload);
  const compactSummary = `เบิกด่วน ${payload.voucherNo.trim()} | ${payload.payerName.trim()} | สุทธิ ฿${formatNumber(payload.netPaid)} | ${payload.description.trim().slice(0, 80)}`;
  const oaDeepLink = buildSafeOaDeepLink(oaId, formattedMessage, compactSummary);
  const addFriendLink = `https://line.me/R/ti/p/${encodeURIComponent(oaId)}`;

  const payerBadge = payload.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน';
  const statusText = mapStatusLabel(payload.emergencyStatus);
  const cleanVoucher = payload.voucherNo.trim() || 'ECV';
  const cleanPayer = payload.payerName.trim() || '-';
  const cleanProject = (payload.projectName || 'ทั่วไป').trim() || 'ทั่วไป';
  const cleanDesc = payload.description.trim() || '-';
  const cleanUrgency = (payload.urgencyReason || '').trim();
  const contactText = [
    payload.submitterLineId?.trim() ? `LINE ${payload.submitterLineId.trim()}` : '',
    (payload.submitterPhone || payload.payerPhone || '').trim()
      ? `โทร ${(payload.submitterPhone || payload.payerPhone || '').trim()}`
      : '',
    payload.submitterEmail?.trim() || '',
  ]
    .filter(Boolean)
    .join(' · ');

  const flexBubble: Record<string, unknown> = {
    type: 'bubble',
    size: 'mega',
    header: {
      type: 'box',
      layout: 'vertical',
      backgroundColor: '#991B1B',
      paddingAll: '14px',
      contents: [
        {
          type: 'text',
          text: 'แจ้งเตือนเงินสดฉุกเฉิน (สำรองจ่าย)',
          color: '#FEE2E2',
          size: 'xs',
          weight: 'bold',
        },
        {
          type: 'text',
          text: `${cleanVoucher} · ฿${formatNumber(payload.netPaid)}`,
          color: '#FFFFFF',
          size: 'lg',
          weight: 'bold',
          margin: 'xs',
        },
      ],
    },
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'sm',
      paddingAll: '14px',
      contents: [
        {
          type: 'text',
          text: `${payerBadge}: ${cleanPayer}`,
          weight: 'bold',
          size: 'sm',
          wrap: true,
          color: '#0F172A',
        },
        ...(contactText
          ? [
              {
                type: 'text',
                text: `ติดต่อกลับ: ${contactText}`,
                size: 'xs',
                wrap: true,
                color: '#0369A1',
              },
            ]
          : []),
        {
          type: 'text',
          text: `โครงการ: ${cleanProject}`,
          size: 'xs',
          wrap: true,
          color: '#475569',
        },
        {
          type: 'separator',
          margin: 'sm',
        },
        {
          type: 'text',
          text: `รายการ: ${cleanDesc}`,
          size: 'sm',
          wrap: true,
          color: '#1E293B',
          margin: 'sm',
        },
        ...(cleanUrgency
          ? [
              {
                type: 'text',
                text: `เหตุผลฉุกเฉิน: ${cleanUrgency}`,
                size: 'xs',
                wrap: true,
                color: '#B91C1C',
              },
            ]
          : []),
        {
          type: 'box',
          layout: 'baseline',
          margin: 'md',
          contents: [
            { type: 'text', text: 'วันที่จ่าย', size: 'xs', color: '#64748B', flex: 2 },
            {
              type: 'text',
              text: formatThaiPaymentDate(payload.paymentDate),
              size: 'xs',
              color: '#0F172A',
              flex: 3,
              align: 'end',
            },
          ],
        },
        {
          type: 'box',
          layout: 'baseline',
          contents: [
            { type: 'text', text: 'สถานะ', size: 'xs', color: '#64748B', flex: 2 },
            {
              type: 'text',
              text: statusText,
              size: 'xs',
              weight: 'bold',
              color: '#1D4ED8',
              flex: 4,
              align: 'end',
              wrap: true,
            },
          ],
        },
      ],
    },
  };

  const messages: Array<Record<string, unknown>> = [
    {
      type: 'flex',
      altText: formattedMessage.slice(0, 380) || `แจ้งเตือนเงินสดฉุกเฉิน (${cleanVoucher})`,
      contents: flexBubble,
    },
  ];

  const httpsImages = [payload.imageUrl, payload.extraPhotoUrl]
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u): u is string => isValidLineImageUrl(u));

  for (const imgUrl of httpsImages.slice(0, 2)) {
    messages.push({
      type: 'image',
      originalContentUrl: imgUrl,
      previewImageUrl: imgUrl,
    });
  }

  return sendLineApiMessages({
    oaId,
    formattedMessage,
    oaDeepLink,
    addFriendLink,
    messages,
    imageAttachedInApi: httpsImages.length > 0,
  });
}
