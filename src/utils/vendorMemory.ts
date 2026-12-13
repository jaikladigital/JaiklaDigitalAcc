import { Expense, Supplier, UrgentExpenseRequest } from '../types/accounting';

export interface VendorMemoryEntry {
  key: string;
  name: string;
  taxId?: string;
  address?: string;
  entityType: 'corporate' | 'individual';
  categoryId?: string;
  categoryName?: string;
  supplierId?: string;
  useCount: number;
  lastUsedAt: string;
  source: 'supplier' | 'expense' | 'urgent' | 'memory';
}

const VENDOR_MEMORY_STORAGE_KEY = 'jkd_vendor_memory_v1';

export function normalizeVendorKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function inferVendorEntityType(
  name: string,
  taxId?: string
): 'corporate' | 'individual' {
  const cleanTax = (taxId || '').replace(/[^0-9]/g, '');
  if (cleanTax.startsWith('0')) return 'corporate';
  const n = name.trim();
  if (/^(บริษัท|บจก|บมจ|หจก|ห้างหุ้นส่วน|มูลนิธิ|สมาคม|ธนาคาร|การไฟฟ้า|การประปา|ไปรษณีย์)/i.test(n)) {
    return 'corporate';
  }
  if (/\b(co\.?,?\s*ltd|ltd|inc|corp|plc|ptt|google|meta|facebook|aws|adobe|microsoft|apple|line|grab)\b/i.test(n)) {
    return 'corporate';
  }
  return 'individual';
}

export function loadRememberedVendors(): VendorMemoryEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(VENDOR_MEMORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x.name === 'string' && x.name.trim().length > 0)
      .map((x) => ({
        key: normalizeVendorKey(String(x.name)),
        name: String(x.name).trim(),
        taxId: x.taxId ? String(x.taxId).trim() : undefined,
        address: x.address ? String(x.address).trim() : undefined,
        entityType: x.entityType === 'corporate' ? 'corporate' : 'individual',
        categoryId: x.categoryId ? String(x.categoryId) : undefined,
        categoryName: x.categoryName ? String(x.categoryName) : undefined,
        supplierId: x.supplierId ? String(x.supplierId) : undefined,
        useCount: Number(x.useCount) > 0 ? Number(x.useCount) : 1,
        lastUsedAt: String(x.lastUsedAt || ''),
        source: 'memory' as const,
      }));
  } catch {
    return [];
  }
}

export function rememberVendorEntry(entry: {
  name?: string;
  taxId?: string;
  address?: string;
  entityType?: 'corporate' | 'individual';
  categoryId?: string;
  categoryName?: string;
  supplierId?: string;
}): void {
  if (typeof window === 'undefined') return;
  const cleanName = (entry.name || '').trim();
  if (cleanName.length < 2) return;
  if (cleanName === 'ไม่ระบุผู้รับเงิน' || cleanName === '-') return;

  try {
    const existing = loadRememberedVendors();
    const key = normalizeVendorKey(cleanName);
    const nowIso = new Date().toISOString();
    const idx = existing.findIndex((item) => item.key === key);

    if (idx >= 0) {
      const prev = existing[idx];
      existing[idx] = {
        ...prev,
        name: cleanName,
        taxId: entry.taxId?.trim() || prev.taxId,
        address: entry.address?.trim() || prev.address,
        entityType:
          entry.entityType ||
          prev.entityType ||
          inferVendorEntityType(cleanName, entry.taxId || prev.taxId),
        categoryId: entry.categoryId || prev.categoryId,
        categoryName: entry.categoryName || prev.categoryName,
        supplierId: entry.supplierId || prev.supplierId,
        useCount: prev.useCount + 1,
        lastUsedAt: nowIso,
        source: 'memory',
      };
    } else {
      existing.unshift({
        key,
        name: cleanName,
        taxId: entry.taxId?.trim() || undefined,
        address: entry.address?.trim() || undefined,
        entityType:
          entry.entityType || inferVendorEntityType(cleanName, entry.taxId),
        categoryId: entry.categoryId || undefined,
        categoryName: entry.categoryName || undefined,
        supplierId: entry.supplierId || undefined,
        useCount: 1,
        lastUsedAt: nowIso,
        source: 'memory',
      });
    }

    const sorted = existing
      .sort((a, b) => {
        if (b.useCount !== a.useCount) return b.useCount - a.useCount;
        return b.lastUsedAt.localeCompare(a.lastUsedAt);
      })
      .slice(0, 120);

    window.localStorage.setItem(VENDOR_MEMORY_STORAGE_KEY, JSON.stringify(sorted));
  } catch {
    // ignore localStorage quota errors
  }
}

export function buildVendorCatalog(params: {
  suppliers?: Supplier[];
  expenses?: Expense[];
  urgentRequests?: UrgentExpenseRequest[];
  includeLocalMemory?: boolean;
}): VendorMemoryEntry[] {
  const {
    suppliers = [],
    expenses = [],
    urgentRequests = [],
    includeLocalMemory = true,
  } = params;

  const map = new Map<string, VendorMemoryEntry>();

  const upsert = (incoming: Omit<VendorMemoryEntry, 'key'>) => {
    const cleanName = incoming.name.trim();
    if (!cleanName || cleanName === 'ไม่ระบุผู้รับเงิน' || cleanName === '-') return;
    const key = normalizeVendorKey(cleanName);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...incoming, key, name: cleanName });
      return;
    }
    map.set(key, {
      ...prev,
      name: cleanName.length >= prev.name.length ? cleanName : prev.name,
      taxId: prev.taxId || incoming.taxId,
      address: prev.address || incoming.address,
      entityType: prev.entityType === 'corporate' ? 'corporate' : incoming.entityType,
      categoryId: prev.categoryId || incoming.categoryId,
      categoryName: prev.categoryName || incoming.categoryName,
      supplierId: prev.supplierId || incoming.supplierId,
      useCount: prev.useCount + incoming.useCount,
      lastUsedAt:
        incoming.lastUsedAt > prev.lastUsedAt ? incoming.lastUsedAt : prev.lastUsedAt,
    });
  };

  for (const sup of suppliers) {
    if (!sup.name) continue;
    upsert({
      name: sup.name,
      taxId: sup.taxId || undefined,
      address: sup.address || undefined,
      entityType: sup.entityType || inferVendorEntityType(sup.name, sup.taxId),
      categoryId: sup.categoryId || undefined,
      categoryName: sup.categoryName || undefined,
      supplierId: sup.id,
      useCount: 2,
      lastUsedAt: '',
      source: 'supplier',
    });
  }

  for (const exp of expenses) {
    if (!exp.supplierName) continue;
    upsert({
      name: exp.supplierName,
      taxId: exp.supplierTaxId || undefined,
      address: exp.supplierAddress || undefined,
      entityType:
        exp.payeeEntityType || inferVendorEntityType(exp.supplierName, exp.supplierTaxId),
      categoryId: exp.categoryId || undefined,
      categoryName: exp.categoryName || undefined,
      supplierId: exp.supplierId || undefined,
      useCount: 1,
      lastUsedAt: exp.paymentDate || '',
      source: 'expense',
    });
  }

  for (const req of urgentRequests) {
    if (!req.vendorName) continue;
    upsert({
      name: req.vendorName,
      taxId: req.vendorTaxId || undefined,
      entityType: inferVendorEntityType(req.vendorName, req.vendorTaxId),
      useCount: 1,
      lastUsedAt: req.paymentDate || '',
      source: 'urgent',
    });
  }

  if (includeLocalMemory) {
    for (const mem of loadRememberedVendors()) {
      upsert({
        name: mem.name,
        taxId: mem.taxId,
        address: mem.address,
        entityType: mem.entityType,
        categoryId: mem.categoryId,
        categoryName: mem.categoryName,
        supplierId: mem.supplierId,
        useCount: Math.max(1, mem.useCount),
        lastUsedAt: mem.lastUsedAt,
        source: 'memory',
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (b.useCount !== a.useCount) return b.useCount - a.useCount;
    return b.lastUsedAt.localeCompare(a.lastUsedAt);
  });
}

export function searchVendorEntries(
  catalog: VendorMemoryEntry[],
  query: string,
  limit = 7
): VendorMemoryEntry[] {
  const q = normalizeVendorKey(query);
  if (!q) {
    return catalog.slice(0, limit);
  }

  const startsWith: VendorMemoryEntry[] = [];
  const contains: VendorMemoryEntry[] = [];

  for (const item of catalog) {
    const key = item.key;
    const tax = (item.taxId || '').toLowerCase();
    const cat = (item.categoryName || '').toLowerCase();
    if (key.startsWith(q)) {
      startsWith.push(item);
    } else if (key.includes(q) || (tax && tax.includes(q)) || (cat && cat.includes(q))) {
      contains.push(item);
    }
  }

  return [...startsWith, ...contains].slice(0, limit);
}
