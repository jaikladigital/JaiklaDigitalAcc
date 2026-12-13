import { GoogleGenAI, Type } from '@google/genai';

interface VercelRequestLike {
  method?: string;
  body?: unknown;
}

interface VercelResponseLike {
  status: (code: number) => VercelResponseLike;
  json: (data: unknown) => void;
}

interface KnownVendorContextItem {
  name?: string;
  entityType?: string;
  taxId?: string;
  categoryName?: string;
}

interface VendorSuggestBody {
  query?: string;
  description?: string;
  amount?: number;
  existingVendors?: KnownVendorContextItem[];
}

interface VendorSuggestionItem {
  name: string;
  entityType: 'corporate' | 'individual';
  categoryHint: string;
  taxIdHint: string;
  reason: string;
}

function parseBody(rawBody: unknown): VendorSuggestBody {
  if (!rawBody) return {};
  if (typeof rawBody === 'string') {
    try {
      return JSON.parse(rawBody) as VendorSuggestBody;
    } catch {
      return {};
    }
  }
  if (typeof rawBody === 'object') {
    return rawBody as VendorSuggestBody;
  }
  return {};
}

function parseGeminiJson(rawText: string): { suggestions?: unknown[] } | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as { suggestions?: unknown[] };
  } catch {
    const startIdx = cleaned.indexOf('{');
    const endIdx = cleaned.lastIndexOf('}');
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        return JSON.parse(cleaned.slice(startIdx, endIdx + 1)) as { suggestions?: unknown[] };
      } catch {
        return null;
      }
    }
    return null;
  }
}

export default async function handler(req: VercelRequestLike, res: VercelResponseLike) {
  try {
    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Method Not Allowed' });
      return;
    }

    const body = parseBody(req.body);
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        ok: false,
        error: 'ยังไม่ได้ตั้งค่า GEMINI_API_KEY ระบบจะแสดงคำแนะนำจากฐานข้อมูลเดิมให้แทน',
      });
      return;
    }

    const query = String(body.query || '').trim();
    const description = String(body.description || '').trim();
    const amount = Number(body.amount) || 0;
    const known = Array.isArray(body.existingVendors)
      ? body.existingVendors
          .slice(0, 30)
          .filter((v) => v && String(v.name || '').trim().length > 0)
          .map((v) => ({
            name: String(v.name || '').trim(),
            entityType:
              v.entityType === 'corporate'
                ? 'corporate'
                : v.entityType === 'individual'
                  ? 'individual'
                  : '',
            taxId: String(v.taxId || '').trim(),
            categoryName: String(v.categoryName || '').trim(),
          }))
      : [];

    if (!query && !description && known.length === 0) {
      res.status(400).json({
        ok: false,
        error: 'กรุณาพิมพ์ชื่อร้านค้าบางส่วนหรือรายละเอียดค่าใช้จ่าย เพื่อให้ AI ช่วยแนะนำ',
      });
      return;
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const knownSummary =
      known.length > 0
        ? known
            .map(
              (v) =>
                `- ${v.name}${v.entityType ? ` (${v.entityType})` : ''}${v.categoryName ? ` [หมวด: ${v.categoryName}]` : ''}${v.taxId ? ` [TaxID: ${v.taxId}]` : ''}`
            )
            .join('\n')
        : '(ไม่มีรายชื่อร้านค้าอ้างอิงที่ส่งมา)';

    const promptText = [
      'ช่วยแนะนำรายชื่อ "ร้านค้า / ผู้รับเงินปลายทาง" ที่เหมาะสมและเป็นมาตรฐานทางบัญชีไทยจำนวน 3-5 รายการ',
      `คำที่ผู้ใช้กำลังพิมพ์: "${query || '(ยังไม่ได้พิมพ์)'}"`,
      `รายละเอียดค่าใช้จ่ายที่กรอกไว้: "${description || '(ยังไม่ระบุ)'}"`,
      amount > 0 ? `ยอดเงินโดยประมาณ: ${amount} บาท` : '',
      '',
      'รายชื่อร้านค้าจากฐานข้อมูลเดิมของบริษัท (ถ้าตรงหรือใกล้เคียงให้คัดมาเป็นตัวเลือกแรกๆ พร้อมคงข้อมูล Tax ID เดิม):',
      knownSummary,
      '',
      'เกณฑ์การจัดทำคำแนะนำ:',
      '1. ถ้าข้อความตรงกับร้านค้า/ผู้ให้บริการยอดนิยมในไทย ให้ปรับชื่อทางการและระบุประเภทนิติบุคคลให้ถูกต้อง',
      '2. entityType ต้องเป็น "corporate" หรือ "individual"',
      '3. categoryHint ระบุคำแนะนำหมวดหมู่ค่าใช้จ่ายสั้นๆ',
      '4. taxIdHint ใส่เฉพาะเมื่อมีจากฐานข้อมูลเดิมหรือชัดเจน ถ้าไม่มั่นใจให้ใส่ "" (ห้ามเดาเลข 13 หลัก)',
      '5. reason อธิบายสั้นๆ 1 ประโยคเป็นภาษาไทยว่าทำไมแนะนำตัวเลือกนี้',
    ]
      .filter(Boolean)
      .join('\n');

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: promptText,
      config: {
        systemInstruction:
          'คุณคือผู้ช่วยสมุห์บัญชีไทยของ บริษัท ใจกล้า ดิจิตอล จำกัด ช่วยแนะนำชื่อร้านค้า/ผู้รับเงินปลายทางที่เป็นมาตรฐานสรรพากรไทย ห้ามแต่งหรือเดาเลขประจำตัวผู้เสียภาษีที่ไม่ทราบจริง',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            suggestions: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  name: { type: Type.STRING },
                  entityType: { type: Type.STRING },
                  categoryHint: { type: Type.STRING },
                  taxIdHint: { type: Type.STRING },
                  reason: { type: Type.STRING },
                },
              },
            },
          },
        },
      },
    });

    const parsed = parseGeminiJson(response.text ?? '{}');
    const rawList = Array.isArray(parsed?.suggestions) ? parsed!.suggestions : [];

    const data: VendorSuggestionItem[] = rawList
      .map((item) => {
        const obj = (item || {}) as Record<string, unknown>;
        const name = String(obj.name || '').trim();
        const rawEntity = String(obj.entityType || '').toLowerCase();
        const entityType: 'corporate' | 'individual' =
          rawEntity === 'individual' ? 'individual' : 'corporate';
        const taxIdHint = String(obj.taxIdHint || '')
          .replace(/[^0-9-]/g, '')
          .trim();
        return {
          name,
          entityType,
          categoryHint: String(obj.categoryHint || '').trim(),
          taxIdHint: taxIdHint.length === 13 ? taxIdHint : '',
          reason: String(obj.reason || '').trim(),
        };
      })
      .filter((item) => item.name.length > 0)
      .slice(0, 6);

    res.status(200).json({ ok: true, data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'ไม่สามารถแนะนำร้านค้าด้วย AI ได้';
    console.error('[api/suggest-vendor] error:', msg);
    if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429')) {
      res.status(429).json({
        ok: false,
        error: 'โควต้า AI เต็มชั่วคราว กรุณาเลือกจากประวัติเดิมในระบบแทน',
      });
      return;
    }
    res.status(502).json({
      ok: false,
      error: 'ไม่สามารถเรียกคำแนะนำจาก AI ได้ในขณะนี้ กรุณาเลือกจากประวัติเดิมหรือกรอกชื่อเอง',
    });
  }
}
