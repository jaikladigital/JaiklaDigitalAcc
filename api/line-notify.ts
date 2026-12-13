interface VercelRequestLike {
  method?: string;
  body?: unknown;
}

interface VercelResponseLike {
  status: (code: number) => VercelResponseLike;
  json: (data: unknown) => void;
}

interface EmergencyLinePayload {
  mode?: 'emergency' | 'custom';
  message?: string;
  customMessage?: string;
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

function parseBody(raw: unknown): Partial<EmergencyLinePayload> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Partial<EmergencyLinePayload>;
    } catch {
      return {};
    }
  }
  return typeof raw === 'object' ? (raw as Partial<EmergencyLinePayload>) : {};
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

async function dispatchToLineApi(params: {
  oaId: string;
  formattedMessage: string;
  oaDeepLink: string;
  addFriendLink: string;
  messages: Array<Record<string, unknown>>;
  imageAttachedInApi: boolean;
}) {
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
}

export default async function handler(req: VercelRequestLike, res: VercelResponseLike) {
  try {
    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Method Not Allowed' });
      return;
    }

    const body = parseBody(req.body);
    const customMsgRaw = body.mode === 'custom' ? body.message || body.customMessage : body.customMessage;
    if (typeof customMsgRaw === 'string' && customMsgRaw.trim().length > 0) {
      const oaId = sanitizeLineOaId(body.oaId ? String(body.oaId) : '@421khbew');
      const cleanMessage = customMsgRaw.trim().slice(0, 4800);
      const result = await dispatchToLineApi({
        oaId,
        formattedMessage: cleanMessage,
        oaDeepLink: buildSafeOaDeepLink(oaId, cleanMessage),
        addFriendLink: `https://line.me/R/ti/p/${encodeURIComponent(oaId)}`,
        messages: [{ type: 'text', text: cleanMessage }],
        imageAttachedInApi: false,
      });
      res.status(200).json(result);
      return;
    }

    if (!body.voucherNo || !body.payerName || !body.description) {
      res.status(400).json({ ok: false, error: 'Missing required emergency cash fields' });
      return;
    }

    const payload: EmergencyLinePayload = {
      voucherNo: String(body.voucherNo).trim(),
      payerType: body.payerType === 'supplier' ? 'supplier' : 'employee',
      payerName: String(body.payerName).trim(),
      payerPhone: body.payerPhone ? String(body.payerPhone).trim() : undefined,
      submitterLineId: body.submitterLineId ? String(body.submitterLineId).trim() : undefined,
      submitterEmail: body.submitterEmail ? String(body.submitterEmail).trim() : undefined,
      submitterPhone: body.submitterPhone ? String(body.submitterPhone).trim() : undefined,
      submittedWithoutLogin: Boolean(body.submittedWithoutLogin),
      projectName: String(body.projectName || 'ทั่วไป').trim() || 'ทั่วไป',
      vendorOrPayee: body.vendorOrPayee ? String(body.vendorOrPayee).trim() : undefined,
      description: String(body.description).trim(),
      urgencyReason: body.urgencyReason ? String(body.urgencyReason).trim() : undefined,
      amount: Number(body.amount) || 0,
      vatAmount: Number(body.vatAmount) || 0,
      whtAmount: Number(body.whtAmount) || 0,
      netPaid: Number(body.netPaid) || 0,
      paymentDate: String(body.paymentDate || ''),
      emergencyStatus:
        body.emergencyStatus === 'approved' || body.emergencyStatus === 'reimbursed'
          ? body.emergencyStatus
          : 'pending_reimburse',
      imageUrl: body.imageUrl ? String(body.imageUrl).trim() : undefined,
      extraPhotoUrl: body.extraPhotoUrl ? String(body.extraPhotoUrl).trim() : undefined,
      oaId: body.oaId ? String(body.oaId) : '@421khbew',
      recordedByEmail: body.recordedByEmail ? String(body.recordedByEmail).trim() : undefined,
    };

    const oaId = sanitizeLineOaId(payload.oaId);
    const payerBadge = payload.payerType === 'supplier' ? 'ซัพพลายเยอร์' : 'พนักงาน';
    const statusText = mapStatusLabel(payload.emergencyStatus);
    const phone = payload.submitterPhone || payload.payerPhone || '';
    const contactParts = [
      payload.submitterLineId ? `LINE ID: ${payload.submitterLineId}` : '',
      phone ? `โทร: ${phone}` : '',
      payload.submitterEmail ? `อีเมล: ${payload.submitterEmail}` : '',
    ].filter(Boolean);

    const formattedMessage = [
      `🚨 แจ้งเตือนเบิกจ่ายเงินสดฉุกเฉิน (${payload.voucherNo})${payload.submittedWithoutLogin ? ' [ส่งด่วนไม่ต้องล็อกอิน]' : ''}`,
      `บริษัท ใจกล้า ดิจิตอล จำกัด`,
      `--------------------------`,
      `• ประเภทผู้สำรองจ่าย: ${payerBadge}`,
      `• ชื่อผู้สำรองจ่าย: ${payload.payerName}`,
      contactParts.length > 0 ? `• ช่องทางติดต่อกลับ: ${contactParts.join(' | ')}` : '',
      `• โครงการ / Event: ${payload.projectName}`,
      payload.vendorOrPayee ? `• ร้านค้า / ผู้รับเงินปลายทาง: ${payload.vendorOrPayee}` : '',
      `• รายการค่าใช้จ่าย: ${payload.description}`,
      payload.urgencyReason ? `• เหตุผลฉุกเฉิน: ${payload.urgencyReason}` : '',
      `• วันที่จ่ายเงินสด: ${formatThaiPaymentDate(payload.paymentDate)}`,
      `• ยอดก่อนภาษี: ${formatNumber(payload.amount)} บาท`,
      payload.vatAmount > 0 ? `• VAT: ${formatNumber(payload.vatAmount)} บาท` : '',
      payload.whtAmount > 0 ? `• หัก ณ ที่จ่าย: -${formatNumber(payload.whtAmount)} บาท` : '',
      `• ยอดเบิกคืนสุทธิ: ${formatNumber(payload.netPaid)} บาท`,
      `• สถานะ: ${statusText}`,
      isValidLineImageUrl(payload.imageUrl)
        ? `• รูปใบเสร็จ: ${payload.imageUrl}`
        : payload.imageUrl
          ? `• หลักฐานรูปใบเสร็จ: แนบอยู่ในระบบบัญชีแล้ว (เปิดดูในเมนูเบิกจ่ายฉุกเฉิน)`
          : `• หลักฐานรูปใบเสร็จ: ยังไม่แนบรูป`,
      payload.recordedByEmail
        ? `• บันทึกโดย: ${payload.recordedByEmail}`
        : payload.submittedWithoutLogin
          ? `• ช่องทางส่ง: ฟอร์มด่วนหน้างาน (รออนุมัติในระบบ)`
          : '',
    ]
      .filter(Boolean)
      .join('\n');

    const compactSummary = `เบิกด่วน ${payload.voucherNo} | ${payload.payerName} | สุทธิ ฿${formatNumber(payload.netPaid)} | ${payload.description.slice(0, 80)}`;
    const oaDeepLink = buildSafeOaDeepLink(oaId, formattedMessage, compactSummary);
    const addFriendLink = `https://line.me/R/ti/p/${encodeURIComponent(oaId)}`;

    const messages: Array<Record<string, unknown>> = [
      {
        type: 'text',
        text: formattedMessage.slice(0, 4800),
      },
    ];

    const httpsImages = [payload.imageUrl, payload.extraPhotoUrl].filter((u): u is string =>
      isValidLineImageUrl(u)
    );
    for (const imgUrl of httpsImages.slice(0, 2)) {
      messages.push({
        type: 'image',
        originalContentUrl: imgUrl,
        previewImageUrl: imgUrl,
      });
    }

    const result = await dispatchToLineApi({
      oaId,
      formattedMessage,
      oaDeepLink,
      addFriendLink,
      messages,
      imageAttachedInApi: httpsImages.length > 0,
    });
    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to process LINE notification',
    });
  }
}
