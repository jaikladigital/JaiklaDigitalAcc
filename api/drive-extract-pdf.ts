import { GoogleGenAI, Type } from '@google/genai';

interface VercelRequestLike {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface VercelResponseLike {
  status: (code: number) => VercelResponseLike;
  json: (data: unknown) => void;
}

interface ReceiptExtractResult {
  readable: boolean;
  readabilityNote: string;
  vendorName: string;
  vendorTaxId: string;
  vendorEntityType: 'corporate' | 'individual' | 'unknown';
  vendorAddress: string;
  receiptDate: string;
  documentCategory: string;
  description: string;
  subtotal: number;
  vatRate: number;
  vatAmount: number;
  whtRate: number;
  totalAmount: number;
  pageCountScanned: number;
  pageSummary: string;
  unreadableFields: string[];
  isFullTaxInvoice?: boolean;
  taxInvoiceNo?: string;
  buyerName?: string;
  buyerTaxId?: string;
  extractMode?: 'text' | 'vision';
  extractedModel?: string;
}

const FALLBACK_MODELS = [
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-3.5-flash-lite',
] as const;

function parseBody(rawBody: unknown): { fileId?: string; mimeType?: string } {
  if (!rawBody) return {};
  if (typeof rawBody === 'string') {
    try {
      return JSON.parse(rawBody) as { fileId?: string; mimeType?: string };
    } catch {
      return {};
    }
  }
  if (typeof rawBody === 'object') {
    return rawBody as { fileId?: string; mimeType?: string };
  }
  return {};
}

function getHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      const val = headers[key];
      return Array.isArray(val) ? String(val[0] || '') : String(val || '');
    }
  }
  return '';
}

function isRetryableError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err || '');
  const lower = raw.toLowerCase();
  return (
    raw.includes('503') ||
    raw.includes('500') ||
    raw.includes('504') ||
    raw.includes('429') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('resource_exhausted') ||
    lower.includes('deadline_exceeded') ||
    lower.includes('timeout') ||
    lower.includes('fetch failed') ||
    lower.includes('econnreset')
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function formatFriendlyError(err: unknown): { message: string; status: number } {
  const raw = err instanceof Error ? err.message : String(err || '');
  const lower = raw.toLowerCase();
  if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
    return {
      message: 'API Key ของ Gemini ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน กรุณาตรวจสอบค่า GEMINI_API_KEY ในระบบ',
      status: 403,
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
    return {
      message: 'โควต้าการสแกนเอกสารเต็มชั่วคราว กรุณารอสักครู่แล้วกด "สแกนตรวจใหม่"',
      status: 429,
    };
  }
  if (
    raw.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded')
  ) {
    return {
      message:
        'บริการ AI มีผู้ใช้งานหนาแน่นชั่วคราว (503) ระบบลองสลับโมเดลสำรองแล้วยังไม่ว่าง กรุณารอสักครู่แล้วลองใหม่',
      status: 503,
    };
  }
  return {
    message: `ไม่สามารถอ่านไฟล์ PDF ด้วย AI ได้ชั่วคราว: ${raw.slice(0, 180)}`,
    status: 502,
  };
}

function parseGeminiJson(rawText: string): Partial<ReceiptExtractResult> | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as Partial<ReceiptExtractResult>;
  } catch {
    const startIdx = cleaned.indexOf('{');
    const endIdx = cleaned.lastIndexOf('}');
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        return JSON.parse(cleaned.slice(startIdx, endIdx + 1)) as Partial<ReceiptExtractResult>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function tryExtractPdfTextServer(
  buffer: Buffer
): Promise<{ text: string; pageCount: number; usable: boolean }> {
  try {
    if (buffer.byteLength < 64) return { text: '', pageCount: 0, usable: false };
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      disableFontFace: true,
      useSystemFonts: true,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const maxPages = Math.min(pdfDoc.numPages || 1, 8);
    const pageTexts: string[] = [];

    for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
      const page = await pdfDoc.getPage(pageNo);
      const tc = await page.getTextContent();
      const lines: string[] = [];
      let currentLine = '';
      let lastY: number | null = null;
      for (const rawItem of tc.items) {
        const item = rawItem as { str?: string; hasEOL?: boolean; transform?: number[] };
        const str = typeof item.str === 'string' ? item.str : '';
        if (!str && !item.hasEOL) continue;
        const y = Array.isArray(item.transform) && item.transform.length >= 6 ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 3 && currentLine.trim()) {
          lines.push(currentLine.trim());
          currentLine = '';
        }
        currentLine += (currentLine && str && !currentLine.endsWith(' ') && !str.startsWith(' ') ? ' ' : '') + str;
        if (item.hasEOL && currentLine.trim()) {
          lines.push(currentLine.trim());
          currentLine = '';
        }
        if (y !== null) lastY = y;
      }
      if (currentLine.trim()) lines.push(currentLine.trim());
      const joined = lines.join('\n').trim();
      if (joined) pageTexts.push(`--- หน้าที่ ${pageNo} ---\n${joined}`);
    }

    const totalPages = pdfDoc.numPages || maxPages;
    await loadingTask.destroy().catch(() => {});

    const combined = pageTexts.join('\n\n').trim().slice(0, 14000);
    const nonSpace = combined.replace(/\s+/g, '');
    if (nonSpace.length < 45) return { text: '', pageCount: totalPages, usable: false };

    const badGlyphCount = (nonSpace.match(/[\uFFFD\uE000-\uF8FF]/g) || []).length;
    if (badGlyphCount / nonSpace.length > 0.08) {
      return { text: '', pageCount: totalPages, usable: false };
    }

    const readableChars = (nonSpace.match(/[0-9a-zA-Z\u0E00-\u0E7F]/g) || []).length;
    const hasInvoiceSignal =
      /(\d{13}|vat|tax|invoice|total|baht|receipt|ภาษี|ใบกำกับ|ใบเสร็จ|มูลค่า|รวมทั้งสิ้น|ผู้ซื้อ|วันที่|เลขที่)/i.test(
        combined
      );

    return { text: combined, pageCount: totalPages, usable: readableChars >= 35 && hasInvoiceSignal };
  } catch {
    return { text: '', pageCount: 0, usable: false };
  }
}

export default async function handler(req: VercelRequestLike, res: VercelResponseLike) {
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'Method Not Allowed' });
    return;
  }

  const authHeader = getHeader(req.headers, 'authorization').trim();
  if (!authHeader.startsWith('Bearer ') || authHeader.length < 20) {
    res.status(401).json({
      ok: false,
      error: 'ไม่พบสิทธิ์เข้าถึง Google Drive กรุณากดเชื่อมต่อ Google Drive ใหม่อีกครั้ง',
    });
    return;
  }

  const body = parseBody(req.body);
  const fileId = String(body.fileId || '').trim();
  if (!/^[a-zA-Z0-9_-]{5,128}$/.test(fileId)) {
    res.status(400).json({ ok: false, error: 'รหัสไฟล์ Google Drive ไม่ถูกต้อง' });
    return;
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    res.status(503).json({
      ok: false,
      error: 'ยังไม่ได้ตั้งค่า GEMINI_API_KEY ในระบบหลังบ้าน กรุณาระบุคีย์ใน Environment Variables ของ Vercel',
    });
    return;
  }

  try {
    const driveUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
      fileId
    )}?alt=media&supportsAllDrives=true`;
    const driveRes = await fetch(driveUrl, {
      headers: { Authorization: authHeader },
    });

    if (driveRes.status === 401) {
      res.status(401).json({
        ok: false,
        error: 'สิทธิ์การเชื่อมต่อ Google Drive หมดอายุ กรุณากดเชื่อมต่อใหม่อีกครั้ง',
      });
      return;
    }
    if (driveRes.status === 403 || driveRes.status === 404) {
      res.status(driveRes.status).json({
        ok: false,
        error: 'ไม่สามารถดาวน์โหลดไฟล์จาก Google Drive ได้ กรุณาตรวจสอบสิทธิ์การเข้าถึงโฟลเดอร์',
      });
      return;
    }
    if (!driveRes.ok) {
      res.status(502).json({
        ok: false,
        error: `Google Drive ตอบกลับผิดพลาด (HTTP ${driveRes.status})`,
      });
      return;
    }

    const arrayBuf = await driveRes.arrayBuffer();
    if (arrayBuf.byteLength === 0) {
      res.status(400).json({ ok: false, error: 'ไฟล์ PDF นี้มีขนาด 0 ไบต์หรือว่างเปล่า' });
      return;
    }
    if (arrayBuf.byteLength > 18 * 1024 * 1024) {
      res.status(413).json({
        ok: false,
        error: 'ไฟล์ PDF มีขนาดใหญ่เกิน 18 MB ไม่สามารถส่งสแกนอัตโนมัติได้',
      });
      return;
    }

    const buffer = Buffer.from(arrayBuf);
    const mimeType =
      body.mimeType && /^(application\/pdf|image\/(jpeg|png|webp))$/i.test(body.mimeType)
        ? body.mimeType
        : 'application/pdf';

    let extractMode: 'text' | 'vision' = 'vision';
    let pageCount = 1;
    let pdfText = '';

    if (mimeType === 'application/pdf') {
      const textOut = await tryExtractPdfTextServer(buffer);
      if (textOut.usable && textOut.text) {
        extractMode = 'text';
        pdfText = textOut.text;
        pageCount = Math.max(1, textOut.pageCount);
      }
    }

    const promptText = [
      `โปรดอ่านข้อมูลจากเอกสารใบกำกับภาษี/ใบเสร็จทั้งหมด ${pageCount} หน้า แล้วสรุปส่งคืนเป็น JSON:`,
      '1. ตรวจสอบก่อนว่าชัดเจนพออ่านได้หรือไม่ ถ้าเบลอ/อ่านไม่ได้ให้ตั้ง readable = false และอธิบายใน readabilityNote',
      '2. vendorName: ชื่อร้านค้า บริษัท ห้างหุ้นส่วน หรือบุคคลผู้รับเงินบนหัวบิล',
      '3. vendorTaxId: เลขประจำตัวผู้เสียภาษีผู้ขาย 13 หลัก (ถ้ามี; ถ้าไม่มีให้ใส่ "")',
      '4. vendorEntityType: "corporate" | "individual" | "unknown"',
      '5. vendorAddress: ที่อยู่ร้านค้า/ผู้ขาย (ถ้ามี)',
      '6. receiptDate: วันที่บนเอกสาร แปลงเป็น YYYY-MM-DD (ค.ศ. เสมอ ถ้า พ.ศ. ให้ลบ 543)',
      '7. documentCategory: ประเภทเอกสาร เช่น "ใบกำกับภาษี", "ใบเสร็จรับเงิน"',
      '8. description: สรุปรายการสินค้า/บริการเป็นภาษาไทยกระชับครบถ้วน',
      '9. subtotal: ยอดเงินก่อน VAT (ถ้าไม่แยกให้เท่ากับ totalAmount)',
      '10. vatRate: อัตรา VAT เป็นตัวเลข เช่น 7 หรือ 0',
      '11. vatAmount: ยอดเงิน VAT รวมเป็นบาท',
      '12. whtRate: อัตราหัก ณ ที่จ่ายถ้ามี (ไม่มีใส่ 0)',
      '13. totalAmount: ยอดเงินรวมทั้งสิ้น',
      '14. pageSummary: สรุปเนื้อหาแต่ละหน้าสั้นๆ',
      '15. unreadableFields: รายชื่อช่องที่อ่านไม่ชัด จาก ["vendorName","vendorTaxId","receiptDate","description","amount"]',
      '16. isFullTaxInvoice: true หากมีองค์ประกอบใบกำกับภาษีเต็มรูปแบบครบถ้วน',
      '17. taxInvoiceNo: เลขที่ใบกำกับภาษี / Invoice No.',
      '18. buyerName: ชื่อผู้ซื้อ/ลูกค้าบนเอกสาร',
      '19. buyerTaxId: เลขประจำตัวผู้เสียภาษีผู้ซื้อ 13 หลัก',
      'ห้ามเดาตัวเลขหรือข้อความที่มองไม่เห็นเด็ดขาด',
    ].join('\n');

    const contentParts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> =
      extractMode === 'text' && pdfText
        ? [{ text: `ข้อความจากไฟล์ PDF:\n\n${pdfText}\n\n${promptText}` }]
        : [
            { text: '--- หน้าที่ 1 ---' },
            { inlineData: { mimeType, data: buffer.toString('base64') } },
            { text: promptText },
          ];

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const genConfig = {
      systemInstruction:
        'คุณคือผู้เชี่ยวชาญด้านบัญชีและภาษีอากรไทยของ บริษัท ใจกล้า ดิจิตอล จำกัด ที่สกัดข้อมูลจากใบกำกับภาษีได้อย่างแม่นยำ ตรงไปตรงมา',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          readable: { type: Type.BOOLEAN },
          readabilityNote: { type: Type.STRING },
          vendorName: { type: Type.STRING },
          vendorTaxId: { type: Type.STRING },
          vendorEntityType: { type: Type.STRING },
          vendorAddress: { type: Type.STRING },
          receiptDate: { type: Type.STRING },
          documentCategory: { type: Type.STRING },
          description: { type: Type.STRING },
          subtotal: { type: Type.NUMBER },
          vatRate: { type: Type.NUMBER },
          vatAmount: { type: Type.NUMBER },
          whtRate: { type: Type.NUMBER },
          totalAmount: { type: Type.NUMBER },
          pageSummary: { type: Type.STRING },
          unreadableFields: { type: Type.ARRAY, items: { type: Type.STRING } },
          isFullTaxInvoice: { type: Type.BOOLEAN },
          taxInvoiceNo: { type: Type.STRING },
          buyerName: { type: Type.STRING },
          buyerTaxId: { type: Type.STRING },
        },
      },
    };

    let lastError: unknown = null;
    let responseText = '';
    let winningModel = '';

    for (let mIdx = 0; mIdx < FALLBACK_MODELS.length; mIdx++) {
      const modelName = FALLBACK_MODELS[mIdx];
      const maxAttempts = mIdx === 0 ? 2 : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const response = await ai.models.generateContent({
            model: modelName,
            contents: { parts: contentParts },
            config: genConfig,
          });
          responseText = (response.text ?? '{}').trim();
          winningModel = modelName;
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err || '');
          if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || msg.includes('403')) {
            const friendly = formatFriendlyError(err);
            res.status(friendly.status).json({ ok: false, error: friendly.message });
            return;
          }
          if (!isRetryableError(err) && !msg.includes('404') && !msg.includes('NOT_FOUND')) {
            const friendly = formatFriendlyError(err);
            res.status(friendly.status).json({ ok: false, error: friendly.message });
            return;
          }
          if (attempt + 1 < maxAttempts) {
            await sleep(750 * (attempt + 1));
          }
        }
      }
      if (!lastError && responseText) break;
      if (mIdx + 1 < FALLBACK_MODELS.length) await sleep(350);
    }

    if (lastError && !responseText) {
      const friendly = formatFriendlyError(lastError);
      res.status(friendly.status).json({ ok: false, error: friendly.message });
      return;
    }

    const parsed = parseGeminiJson(responseText);
    if (!parsed) {
      res.status(502).json({
        ok: false,
        error: 'AI อ่านเอกสารแล้วไม่สามารถจัดรูปแบบข้อมูลได้ กรุณาลองสแกนใหม่อีกครั้ง',
      });
      return;
    }

    const subtotal = Number.isFinite(Number(parsed.subtotal)) ? Math.max(0, Number(parsed.subtotal)) : 0;
    const vatRate = Number.isFinite(Number(parsed.vatRate))
      ? Math.min(30, Math.max(0, Number(parsed.vatRate)))
      : 0;
    const vatAmount = Number.isFinite(Number(parsed.vatAmount)) ? Math.max(0, Number(parsed.vatAmount)) : 0;
    const whtRate = Number.isFinite(Number(parsed.whtRate))
      ? Math.min(30, Math.max(0, Number(parsed.whtRate)))
      : 0;
    const totalAmount = Number.isFinite(Number(parsed.totalAmount)) ? Math.max(0, Number(parsed.totalAmount)) : 0;
    const rawEntity = String(parsed.vendorEntityType || 'unknown').toLowerCase();
    const vendorEntityType: 'corporate' | 'individual' | 'unknown' =
      rawEntity === 'corporate' ? 'corporate' : rawEntity === 'individual' ? 'individual' : 'unknown';

    const data: ReceiptExtractResult = {
      readable: Boolean(parsed.readable),
      readabilityNote: String(parsed.readabilityNote || ''),
      vendorName: String(parsed.vendorName || '').trim(),
      vendorTaxId: String(parsed.vendorTaxId || '').trim(),
      vendorEntityType,
      vendorAddress: String(parsed.vendorAddress || '').trim(),
      receiptDate: /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.receiptDate || '').trim())
        ? String(parsed.receiptDate).trim()
        : '',
      documentCategory: String(parsed.documentCategory || 'ใบกำกับภาษี').trim(),
      description: String(parsed.description || '').trim(),
      subtotal:
        subtotal > 0
          ? subtotal
          : totalAmount > 0 && vatAmount >= 0
            ? Number((totalAmount - vatAmount).toFixed(2))
            : 0,
      vatRate,
      vatAmount,
      whtRate,
      totalAmount,
      pageCountScanned: pageCount,
      pageSummary: String(parsed.pageSummary || '').trim(),
      unreadableFields: Array.isArray(parsed.unreadableFields)
        ? parsed.unreadableFields.map((x) => String(x))
        : [],
      isFullTaxInvoice: Boolean(parsed.isFullTaxInvoice),
      taxInvoiceNo: String(parsed.taxInvoiceNo || '').trim(),
      buyerName: String(parsed.buyerName || '').trim(),
      buyerTaxId: String(parsed.buyerTaxId || '').replace(/\D/g, '').slice(0, 20),
      extractMode,
      extractedModel: winningModel || undefined,
    };

    res.status(200).json({ ok: true, data });
  } catch (err) {
    const friendly = formatFriendlyError(err);
    res.status(friendly.status).json({ ok: false, error: friendly.message });
  }
}
