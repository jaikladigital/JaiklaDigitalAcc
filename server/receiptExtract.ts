import { GoogleGenAI, Type } from '@google/genai';

export interface ScannedPagePart {
  imageBase64: string;
  mimeType: string;
  pageNumber?: number;
}

export interface ReceiptExtractRequest {
  imageBase64?: string;
  mimeType?: string;
  pages?: ScannedPagePart[];
  rawText?: string;
  pageCount?: number;
}

export interface ReceiptExtractResult {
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

interface PdfTextExtractionOutput {
  text: string;
  pageCount: number;
  usable: boolean;
}

async function extractTextFromPdfBase64(base64Data: string): Promise<PdfTextExtractionOutput> {
  try {
    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.byteLength < 64) {
      return { text: '', pageCount: 0, usable: false };
    }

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
      const textContent = await page.getTextContent();
      const lines: string[] = [];
      let currentLine = '';
      let lastY: number | null = null;

      for (const rawItem of textContent.items) {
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
      if (currentLine.trim()) {
        lines.push(currentLine.trim());
      }
      const joined = lines.join('\n').trim();
      if (joined) {
        pageTexts.push(`--- หน้าที่ ${pageNo} ---\n${joined}`);
      }
    }

    const totalPages = pdfDoc.numPages || maxPages;
    await loadingTask.destroy().catch(() => {});

    const combined = pageTexts.join('\n\n').trim().slice(0, 14000);
    const nonSpace = combined.replace(/\s+/g, '');
    if (nonSpace.length < 45) {
      return { text: combined, pageCount: totalPages, usable: false };
    }

    // Guard against broken Thai ToUnicode CMaps (excessive replacement chars or PUA glyphs)
    const badGlyphCount = (nonSpace.match(/[\uFFFD\uE000-\uF8FF]/g) || []).length;
    if (badGlyphCount / nonSpace.length > 0.08) {
      return { text: '', pageCount: totalPages, usable: false };
    }

    const readableChars = (nonSpace.match(/[0-9a-zA-Z\u0E00-\u0E7F]/g) || []).length;
    const hasInvoiceSignal =
      /(\d{13}|vat|tax|invoice|total|baht|receipt|ภาษี|ใบกำกับ|ใบเสร็จ|มูลค่า|รวมทั้งสิ้น|ผู้ซื้อ|วันที่|เลขที่)/i.test(
        combined
      );
    const usable = readableChars >= 35 && hasInvoiceSignal;

    return { text: combined, pageCount: totalPages, usable };
  } catch {
    return { text: '', pageCount: 0, usable: false };
  }
}

export class ReceiptExtractError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'ReceiptExtractError';
    this.status = status;
  }
}

export async function extractReceiptFromImage(
  input: ReceiptExtractRequest
): Promise<ReceiptExtractResult> {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new ReceiptExtractError(
      'ยังไม่ได้ตั้งค่า GEMINI_API_KEY ใน Settings > Secrets ของระบบ กรุณากรอกข้อมูลใบเสร็จด้วยตนเองหรือเพิ่มคีย์ก่อนใช้งานสแกนอัตโนมัติ',
      503
    );
  }

  const rawPages: ScannedPagePart[] = Array.isArray(input.pages) && input.pages.length > 0
    ? input.pages
    : input.imageBase64
      ? [{ imageBase64: input.imageBase64, mimeType: input.mimeType || 'image/jpeg', pageNumber: 1 }]
      : [];

  const cleanPages = rawPages
    .slice(0, 12)
    .map((p, idx) => ({
      pageNumber: p.pageNumber ?? idx + 1,
      mimeType: p.mimeType || 'image/jpeg',
      data: String(p.imageBase64 || '').replace(/^data:[^;]+;base64,/, '').trim(),
    }))
    .filter((p) => p.data.length > 0);

  const rawTextInput = typeof input.rawText === 'string' ? input.rawText.trim().slice(0, 14000) : '';
  const hasRawText = rawTextInput.length >= 20;

  if (!hasRawText && cleanPages.length === 0) {
    throw new ReceiptExtractError('ไม่พบข้อมูลรูปภาพหรือหน้าเอกสารสำหรับสแกน', 400);
  }

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const promptText = [
    `โปรดอ่านข้อมูลจากเอกสารที่สแกนจากเครื่องสแกนกระดาษทั้งหมด ${cleanPages.length} หน้า แล้วสรุปส่งคืนเป็น JSON:`,
    '1. ตรวจสอบก่อนว่าภาพ/เอกสารชัดเจนพออ่านได้หรือไม่ ถ้าเบลอ มืด ตัดขอบ หรืออ่านไม่ได้ ให้ตั้ง readable = false และอธิบายใน readabilityNote',
    '2. vendorName: ชื่อร้านค้า บริษัท ห้างหุ้นส่วน หรือบุคคลผู้รับเงินบนหัวบิล/ใบเสร็จ (ถ้าอ่านไม่ได้ให้ใส่ "")',
    '3. vendorTaxId: เลขประจำตัวผู้เสียภาษี 13 หลัก หรือเลขบัตรประชาชน (ถ้ามี; ถ้าไม่มีให้ใส่ "")',
    '4. vendorEntityType: วิเคราะห์ว่าเป็น "corporate" (บริษัท/หจก./มูลนิธิ/เลข Tax ID ขึ้นต้นด้วย 0) หรือ "individual" (บุคคลธรรมดา/ร้านค้าบุคคล/เลขบัตร 13 หลักขึ้นต้น 1-8) หรือ "unknown"',
    '5. vendorAddress: ที่อยู่ของร้านค้า/ผู้รับเงิน (ถ้ามี)',
    '6. receiptDate: วันที่บนเอกสาร แปลงเป็น YYYY-MM-DD (ค.ศ. เสมอ ถ้าบนบิลเป็น พ.ศ. เช่น 2569 ให้ลบ 543 เป็น 2026)',
    '7. documentCategory: ระบุประเภทเอกสาร เช่น "ใบเสร็จรับเงิน", "ใบกำกับภาษี", "ใบแจ้งหนี้/วางบิล", "หนังสือรับรอง 50 ทวิ", "งบการเงิน/เอกสารราชการ", "สลิปโอนเงิน"',
    '8. description: สรุปรายการสินค้า/บริการรวมจากทุกหน้าเป็นภาษาไทยกระชับครบถ้วน',
    '9. subtotal: ยอดเงินรวมก่อน VAT จากสรุปท้ายเอกสาร (ถ้าไม่แยก VAT ให้ใส่เท่ากับ totalAmount)',
    '10. vatRate: อัตรา VAT เป็นตัวเลข เช่น 7 หรือ 0',
    '11. vatAmount: ยอดเงิน VAT รวมเป็นบาท',
    '12. whtRate: หากเอกสารระบุหัก ณ ที่จ่ายไว้ ให้ระบุอัตรา เช่น 3, 2, 1, 5 (ถ้าไม่มีให้ใส่ 0)',
    '13. totalAmount: ยอดเงินรวมทั้งสิ้นจากหน้าสรุป',
    '14. pageSummary: สรุปย่อว่าแต่ละหน้าในไฟล์สแกนหลายหน้ามีเนื้อหาอะไรบ้าง',
    '15. unreadableFields: รายชื่อช่องที่ภาพเบลอ/ขาดหาย/อ่านไม่ชัด จาก ["vendorName", "vendorTaxId", "receiptDate", "description", "amount"]',
    '16. isFullTaxInvoice: true หากเอกสารมีองค์ประกอบใบกำกับภาษีเต็มรูปแบบครบถ้วน (คำว่าใบกำกับภาษี, ชื่อ-ที่อยู่-เลขผู้เสียภาษีผู้ออก, ชื่อ-ที่อยู่-เลขผู้เสียภาษีผู้ซื้อ, เลขที่เอกสาร, วันที่, มูลค่าและ VAT)',
    '17. taxInvoiceNo: เลขที่ใบกำกับภาษี / Invoice No. / เลขที่เอกสาร (ถ้ามี; ถ้าไม่มีให้ใส่ "")',
    '18. buyerName: ชื่อผู้ซื้อ/ลูกค้าที่ระบุบนเอกสาร (เช่น บริษัท ใจกล้า ดิจิตอล จำกัด; ถ้าไม่มีให้ใส่ "")',
    '19. buyerTaxId: เลขประจำตัวผู้เสียภาษีของผู้ซื้อ 13 หลัก (ถ้ามี; ถ้าไม่มีให้ใส่ "")',
    'ห้ามเดาตัวเลขหรือข้อความที่มองไม่เห็นเด็ดขาด',
  ].join('\n');

  const isSinglePdf =
    !hasRawText && cleanPages.length === 1 && cleanPages[0].mimeType.toLowerCase() === 'application/pdf';
  let extractMode: 'text' | 'vision' = hasRawText ? 'text' : 'vision';
  let extractedPdfPageCount = hasRawText
    ? Math.max(1, Number(input.pageCount) || 1)
    : cleanPages.length;
  let pdfTextOutput: PdfTextExtractionOutput | null = hasRawText
    ? { text: rawTextInput, pageCount: extractedPdfPageCount, usable: true }
    : null;

  if (isSinglePdf) {
    pdfTextOutput = await extractTextFromPdfBase64(cleanPages[0].data);
    if (pdfTextOutput.usable && pdfTextOutput.text) {
      extractMode = 'text';
      extractedPdfPageCount = Math.max(1, pdfTextOutput.pageCount);
    }
  }

  const contentParts: Array<{ inlineData: { mimeType: string; data: string } } | { text: string }> = [];
  if (extractMode === 'text' && pdfTextOutput?.text) {
    contentParts.push({
      text: `ข้อความที่ดึงได้โดยตรงจากไฟล์ PDF (e-Tax / เอกสารดิจิทัล จำนวน ${extractedPdfPageCount} หน้า):\n\n${pdfTextOutput.text}\n\n${promptText}`,
    });
  } else {
    for (const p of cleanPages) {
      contentParts.push({ text: `--- หน้าที่ ${p.pageNumber} ---` });
      contentParts.push({
        inlineData: {
          mimeType: p.mimeType,
          data: p.data,
        },
      });
    }
    contentParts.push({ text: promptText });
  }

  const FALLBACK_MODELS = [
    'gemini-4-hydrogen',
    'gemini-helium',
    'gemini-3.5-flash-lite',
  ] as const;

  const isRetryableError = (err: unknown): boolean => {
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
  };

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const formatFriendlyScanError = (err: unknown): { message: string; status: number } => {
    const raw = err instanceof Error ? err.message : String(err || '');
    const lower = raw.toLowerCase();
    if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED') || raw.includes('403')) {
      return {
        message: 'API Key ของ Gemini ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน กรุณาตรวจสอบใน Settings > Secrets',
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
          'บริการ AI มีผู้ใช้งานหนาแน่นชั่วคราว (503) ระบบลองสลับโมเดลสำรองแล้วยังไม่ว่าง กรุณารอสักครู่แล้วกด "สแกนซ้ำ"',
        status: 503,
      };
    }
    if (raw.includes('NOT_FOUND') || raw.includes('404')) {
      return {
        message: 'ไม่พบโมเดล AI สำหรับสแกนเอกสารชั่วคราว กรุณาลองใหม่อีกครั้ง',
        status: 502,
      };
    }
    // Strip ugly raw JSON payloads if present
    let readableDetail = raw;
    try {
      const parsedErr = JSON.parse(raw) as { error?: { message?: string } };
      if (parsedErr?.error?.message) {
        readableDetail = parsedErr.error.message;
      }
    } catch {
      // keep raw text
    }
    return {
      message: `เกิดข้อผิดพลาดในการอ่านเอกสารที่สแกน: ${readableDetail}`,
      status: 502,
    };
  };

  let lastError: unknown = null;
  let responseText = '';
  let winningModel = '';

  const genConfig = {
    systemInstruction:
      'คุณคือผู้เชี่ยวชาญด้านบัญชีและภาษีอากรไทยของ บริษัท ใจกล้า ดิจิตอล จำกัด ที่สกัดข้อมูลจากเอกสารสแกนกระดาษหลายหน้า (PDF/TIFF/ภาพถ่ายความละเอียดสูง) ได้อย่างแม่นยำ ตรงไปตรงมา',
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
        unreadableFields: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
        isFullTaxInvoice: { type: Type.BOOLEAN },
        taxInvoiceNo: { type: Type.STRING },
        buyerName: { type: Type.STRING },
        buyerTaxId: { type: Type.STRING },
      },
    },
  };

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
        if (
          msg.includes('API_KEY_INVALID') ||
          msg.includes('PERMISSION_DENIED') ||
          msg.includes('403')
        ) {
          const friendly = formatFriendlyScanError(err);
          throw new ReceiptExtractError(friendly.message, friendly.status);
        }

        const canRetry = isRetryableError(err) || msg.includes('404') || msg.includes('NOT_FOUND');
        if (!canRetry) {
          const friendly = formatFriendlyScanError(err);
          throw new ReceiptExtractError(friendly.message, friendly.status);
        }

        if (attempt + 1 < maxAttempts) {
          await sleep(750 * (attempt + 1));
        }
      }
    }

    if (!lastError && responseText) {
      break;
    }

    if (mIdx + 1 < FALLBACK_MODELS.length) {
      await sleep(350);
    }
  }

  if (lastError && !responseText) {
    const friendly = formatFriendlyScanError(lastError);
    throw new ReceiptExtractError(friendly.message, friendly.status);
  }

  try {
    const raw = responseText;
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    let parsed: Partial<ReceiptExtractResult>;
    try {
      parsed = JSON.parse(cleaned) as Partial<ReceiptExtractResult>;
    } catch {
      const startIdx = cleaned.indexOf('{');
      const endIdx = cleaned.lastIndexOf('}');
      if (startIdx >= 0 && endIdx > startIdx) {
        parsed = JSON.parse(cleaned.slice(startIdx, endIdx + 1)) as Partial<ReceiptExtractResult>;
      } else {
        throw new ReceiptExtractError(
          'AI อ่านรูปภาพแล้วไม่สามารถจัดรูปแบบข้อมูลได้ กรุณากรอกรายละเอียดเพิ่มเติมด้านล่าง',
          502
        );
      }
    }

    const subtotal = Number.isFinite(Number(parsed.subtotal)) ? Math.max(0, Number(parsed.subtotal)) : 0;
    const vatRate = Number.isFinite(Number(parsed.vatRate)) ? Math.min(30, Math.max(0, Number(parsed.vatRate))) : 0;
    const vatAmount = Number.isFinite(Number(parsed.vatAmount)) ? Math.max(0, Number(parsed.vatAmount)) : 0;
    const whtRate = Number.isFinite(Number(parsed.whtRate)) ? Math.min(30, Math.max(0, Number(parsed.whtRate))) : 0;
    const totalAmount = Number.isFinite(Number(parsed.totalAmount)) ? Math.max(0, Number(parsed.totalAmount)) : 0;
    const rawEntity = String(parsed.vendorEntityType || 'unknown').toLowerCase();
    const vendorEntityType: 'corporate' | 'individual' | 'unknown' =
      rawEntity === 'corporate' ? 'corporate' : rawEntity === 'individual' ? 'individual' : 'unknown';

    return {
      readable: Boolean(parsed.readable),
      readabilityNote: String(parsed.readabilityNote || ''),
      vendorName: String(parsed.vendorName || '').trim(),
      vendorTaxId: String(parsed.vendorTaxId || '').trim(),
      vendorEntityType,
      vendorAddress: String(parsed.vendorAddress || '').trim(),
      receiptDate: /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.receiptDate || '').trim())
        ? String(parsed.receiptDate).trim()
        : '',
      documentCategory: String(parsed.documentCategory || 'ใบเสร็จรับเงิน').trim(),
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
      pageCountScanned: extractMode === 'text' ? extractedPdfPageCount : cleanPages.length,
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
  } catch (err) {
    if (err instanceof ReceiptExtractError) throw err;
    const friendly = formatFriendlyScanError(err);
    throw new ReceiptExtractError(friendly.message, friendly.status);
  }
}
