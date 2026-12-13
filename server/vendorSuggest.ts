import { GoogleGenAI, Type } from '@google/genai';

export interface KnownVendorContextItem {
  name: string;
  entityType?: string;
  taxId?: string;
  categoryName?: string;
}

export interface VendorSuggestInput {
  query?: string;
  description?: string;
  amount?: number;
  existingVendors?: KnownVendorContextItem[];
}

export interface VendorSuggestionItem {
  name: string;
  entityType: 'corporate' | 'individual';
  categoryHint: string;
  taxIdHint: string;
  reason: string;
}

export class VendorSuggestError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'VendorSuggestError';
    this.status = status;
  }
}

function parseJsonSafe(rawText: string): { suggestions?: unknown[] } | null {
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

export async function suggestVendorsWithGemini(
  input: VendorSuggestInput
): Promise<VendorSuggestionItem[]> {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new VendorSuggestError(
      'ยังไม่ได้ตั้งค่า GEMINI_API_KEY ระบบจะแสดงคำแนะนำจากฐานข้อมูลเดิมในระบบให้แทน',
      503
    );
  }

  const query = String(input.query || '').trim();
  const description = String(input.description || '').trim();
  const amount = Number(input.amount) || 0;
  const known = Array.isArray(input.existingVendors)
    ? input.existingVendors
        .slice(0, 30)
        .filter((v) => v && String(v.name || '').trim().length > 0)
        .map((v) => ({
          name: String(v.name).trim(),
          entityType: v.entityType === 'corporate' ? 'corporate' : v.entityType === 'individual' ? 'individual' : '',
          taxId: String(v.taxId || '').trim(),
          categoryName: String(v.categoryName || '').trim(),
        }))
    : [];

  if (!query && !description && known.length === 0) {
    throw new VendorSuggestError(
      'กรุณาพิมพ์ชื่อร้านค้าบางส่วนหรือรายละเอียดค่าใช้จ่าย เพื่อให้ AI ช่วยแนะนำได้แม่นยำ',
      400
    );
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
    '1. ถ้าข้อความตรงกับร้านค้า/ผู้ให้บริการยอดนิยมในไทย (เช่น ปตท. / OR, การไฟฟ้า, MEA, PEA, AWS, Google Workspace, Facebook Ads, Grab, LINE MAN, 7-Eleven, ไปรษณีย์ไทย, HomePro, Banana IT, Advice, OfficeMate) ให้ปรับชื่อทางการและระบุประเภทนิติบุคคลให้ถูกต้อง',
    '2. entityType ต้องเป็น "corporate" (บริษัท/ห้างหุ้นส่วน/หน่วยงาน/แพลตฟอร์มนิติบุคคล) หรือ "individual" (บุคคลธรรมดา/ร้านค้าบุคคล/ฟรีแลนซ์)',
    '3. categoryHint ระบุคำแนะนำหมวดหมู่ค่าใช้จ่ายสั้นๆ เช่น ค่าเดินทางและพาหนะ, ค่าโฆษณาและซอฟต์แวร์, ค่าวัสดุอุปกรณ์, ค่าจ้างบริการ',
    '4. taxIdHint ใส่เฉพาะเมื่อมีจากฐานข้อมูลเดิมหรือเป็นเลขที่รู้จักชัดเจน ถ้าไม่มั่นใจให้ใส่ "" (ห้ามเดาเลข 13 หลัก)',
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

  const parsed = parseJsonSafe(response.text ?? '{}');
  const rawList = Array.isArray(parsed?.suggestions) ? parsed!.suggestions : [];

  return rawList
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
}
