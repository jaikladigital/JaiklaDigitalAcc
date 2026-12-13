import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Building2, History, Loader2, Sparkles, User, Wand2 } from 'lucide-react';
import {
  searchVendorEntries,
  VendorMemoryEntry,
} from '../utils/vendorMemory';

export interface SelectedVendorPayload {
  name: string;
  taxId?: string;
  address?: string;
  entityType?: 'corporate' | 'individual';
  categoryId?: string;
  categoryName?: string;
  supplierId?: string;
}

interface AiVendorSuggestionItem {
  name: string;
  entityType: 'corporate' | 'individual';
  categoryHint: string;
  taxIdHint: string;
  reason: string;
}

interface VendorAutocompleteInputProps {
  value: string;
  onChange: (nextValue: string) => void;
  onSelectVendor?: (vendor: SelectedVendorPayload) => void;
  catalog: VendorMemoryEntry[];
  descriptionContext?: string;
  amountContext?: number;
  placeholder?: string;
  className?: string;
  id?: string;
  disabled?: boolean;
  error?: string;
  /** Hides sensitive supplier Tax IDs when rendered in unauthenticated public portal */
  publicMode?: boolean;
}

export const VendorAutocompleteInput: React.FC<VendorAutocompleteInputProps> = ({
  value,
  onChange,
  onSelectVendor,
  catalog,
  descriptionContext,
  amountContext,
  placeholder = 'พิมพ์ชื่อร้านค้า บริษัท หรือบุคคลผู้รับเงิน...',
  className = 'form-control',
  id,
  disabled = false,
  error,
  publicMode = false,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiSuggestions, setAiSuggestions] = useState<AiVendorSuggestionItem[]>([]);
  const [aiNotice, setAiNotice] = useState<string>('');

  const matches = useMemo(
    () => searchVendorEntries(catalog, value, 7),
    [catalog, value]
  );

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const handleRequestAiSuggestions = async () => {
    if (aiLoading) return;
    setOpen(true);
    setAiLoading(true);
    setAiNotice('');
    try {
      const resp = await fetch('/api/suggest-vendor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: value,
          description: descriptionContext || '',
          amount: Number(amountContext) || 0,
          existingVendors: publicMode
            ? []
            : catalog.slice(0, 25).map((v) => ({
                name: v.name,
                entityType: v.entityType,
                taxId: v.taxId,
                categoryName: v.categoryName,
              })),
        }),
      });
      const json = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        data?: AiVendorSuggestionItem[];
        error?: string;
      };
      if (!resp.ok || !json.ok || !Array.isArray(json.data)) {
        setAiNotice(
          json.error || 'ไม่สามารถเรียก AI ช่วยแนะนำได้ในขณะนี้ ใช้รายการที่เคยบันทึกในระบบได้ทันที'
        );
        setAiSuggestions([]);
      } else {
        setAiSuggestions(json.data);
        if (json.data.length === 0) {
          setAiNotice('AI ไม่พบคำแนะนำเพิ่มเติม ลองพิมพ์คำสำคัญเพิ่มอีกเล็กน้อย');
        }
      }
    } catch {
      setAiNotice('ไม่สามารถเชื่อมต่อบริการ AI ได้ในขณะนี้ สามารถเลือกจากประวัติเดิมด้านบนได้');
    } finally {
      setAiLoading(false);
    }
  };

  const applyEntry = (payload: SelectedVendorPayload) => {
    onChange(payload.name);
    onSelectVendor?.(payload);
    setOpen(false);
  };

  const showDropdown =
    open && !disabled && (matches.length > 0 || aiSuggestions.length > 0 || aiLoading || Boolean(aiNotice));

  return (
    <div ref={containerRef} className="relative" data-field-error={error ? 'true' : undefined}>
      <div className="relative flex items-center">
        <input
          id={id}
          type="text"
          disabled={disabled}
          value={value}
          autoComplete="off"
          placeholder={placeholder}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            onChange(e.target.value);
            setOpen(true);
          }}
          className={`${className} pr-24 ${
            error ? '!border-rose-500 !ring-2 !ring-rose-100 !bg-rose-50/40' : ''
          }`}
        />
        <button
          type="button"
          disabled={disabled || aiLoading}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleRequestAiSuggestions()}
          className="absolute right-1.5 px-2 py-1 rounded-md bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-[11px] font-semibold inline-flex items-center gap-1 transition-colors cursor-pointer"
          title="ให้ AI ช่วยแนะนำชื่อร้านค้ามาตรฐานและประเภทผู้รับเงิน"
        >
          {aiLoading ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <Sparkles className="w-3 h-3" />
          )}
          <span>AI ไกด์</span>
        </button>
      </div>

      {showDropdown && (
        <div className="absolute left-0 right-0 z-40 mt-1.5 rounded-xl border border-slate-200 bg-white shadow-xl overflow-hidden max-h-72 overflow-y-auto">
          {matches.length > 0 && (
            <div>
              <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-100 text-[11px] font-bold text-slate-600 flex items-center justify-between">
                <span className="inline-flex items-center gap-1">
                  <History className="w-3 h-3 text-slate-500" />
                  ประวัติที่ระบบจดจำไว้ ({matches.length})
                </span>
                <span className="text-[10px] font-normal text-slate-400">คลิกเพื่อกรอกอัตโนมัติ</span>
              </div>
              <div className="divide-y divide-slate-100">
                {matches.map((entry) => (
                  <button
                    key={entry.key}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyEntry({
                        name: entry.name,
                        taxId: publicMode ? undefined : entry.taxId,
                        address: publicMode ? undefined : entry.address,
                        entityType: entry.entityType,
                        categoryId: entry.categoryId,
                        categoryName: entry.categoryName,
                        supplierId: entry.supplierId,
                      });
                    }}
                    className="w-full text-left px-3 py-2 hover:bg-indigo-50/70 transition-colors flex items-start justify-between gap-2 bg-white border-0 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-900 truncate flex items-center gap-1.5">
                        {entry.entityType === 'corporate' ? (
                          <Building2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                        ) : (
                          <User className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                        )}
                        <span className="truncate">{entry.name}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                        <span>{entry.entityType === 'corporate' ? 'นิติบุคคล' : 'บุคคลธรรมดา'}</span>
                        {!publicMode && entry.taxId && (
                          <span className="font-mono-num text-slate-600">Tax: {entry.taxId}</span>
                        )}
                        {entry.categoryName && (
                          <span className="text-indigo-700 font-medium">{entry.categoryName}</span>
                        )}
                      </div>
                    </div>
                    <span className="text-[10px] font-mono-num px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 shrink-0">
                      ใช้ {entry.useCount}x
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* AI Suggested Section */}
          {(aiLoading || aiSuggestions.length > 0 || aiNotice) && (
            <div className="border-t border-slate-200 bg-indigo-50/30">
              <div className="px-3 py-1.5 bg-indigo-50/80 border-b border-indigo-100 text-[11px] font-bold text-indigo-900 flex items-center gap-1.5">
                <Wand2 className="w-3 h-3 text-indigo-700" />
                <span>คำแนะนำอัจฉริยะจาก AI</span>
              </div>

              {aiLoading ? (
                <div className="px-3 py-3 text-xs text-indigo-700 flex items-center gap-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  กำลังวิเคราะห์ชื่อร้านค้าและประเภทภาษีจาก AI...
                </div>
              ) : aiNotice ? (
                <div className="px-3 py-2 text-[11px] text-slate-600">{aiNotice}</div>
              ) : (
                <div className="divide-y divide-indigo-100/70">
                  {aiSuggestions.map((s, idx) => (
                    <button
                      key={`${s.name}-${idx}`}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyEntry({
                          name: s.name,
                          taxId: s.taxIdHint || undefined,
                          entityType: s.entityType,
                          categoryName: s.categoryHint || undefined,
                        });
                      }}
                      className="w-full text-left px-3 py-2 hover:bg-indigo-100/60 transition-colors flex items-start justify-between gap-2 bg-transparent border-0 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-indigo-950 flex items-center gap-1.5">
                          <Sparkles className="w-3 h-3 text-indigo-600 shrink-0" />
                          <span className="truncate">{s.name}</span>
                        </div>
                        <div className="text-[11px] text-slate-600 mt-0.5 leading-snug">
                          {s.entityType === 'corporate' ? 'นิติบุคคล' : 'บุคคลธรรมดา'}
                          {s.categoryHint ? ` · หมวด: ${s.categoryHint}` : ''}
                          {s.taxIdHint ? ` · Tax: ${s.taxIdHint}` : ''}
                        </div>
                        {s.reason && (
                          <div className="text-[10.5px] text-indigo-700 mt-0.5">{s.reason}</div>
                        )}
                      </div>
                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 shrink-0">
                        เลือก
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
