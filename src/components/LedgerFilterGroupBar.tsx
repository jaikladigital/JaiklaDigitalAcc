import React from 'react';
import {
  ArrowDownUp,
  Calendar,
  ChevronDown,
  ChevronRight,
  FileSpreadsheet,
  FolderKanban,
  Layers,
  RotateCcw,
  Search,
  Store,
  Tag,
  UserCheck,
} from 'lucide-react';
import { formatTHB } from '../utils/formatters';
import {
  DateChoice,
  LedgerDateFilter,
  LedgerGroupByOption,
  LedgerSortOption,
} from '../utils/expenseGrouping';

export interface GroupOptionConfig {
  value: LedgerGroupByOption;
  label: string;
}

export interface ExtraSelectFilter {
  id: string;
  label: string;
  value: string;
  onChange: (val: string) => void;
  options: Array<{ value: string; label: string }>;
  minWidthClass?: string;
}

interface LedgerFilterGroupBarProps {
  search: string;
  onSearchChange: (val: string) => void;
  searchPlaceholder: string;

  dateFilter: LedgerDateFilter;
  onDateFilterChange: (next: LedgerDateFilter) => void;
  availableYears: DateChoice[];
  availableMonths: DateChoice[];

  sortBy: LedgerSortOption;
  onSortByChange: (val: LedgerSortOption) => void;

  groupBy: LedgerGroupByOption;
  onGroupByChange: (val: LedgerGroupByOption) => void;
  groupOptions: GroupOptionConfig[];

  extraFilters?: ExtraSelectFilter[];

  totalRawCount: number;
  filteredCount: number;
  filteredNetTotal: number;
  pendingCount?: number;
  pendingAmount?: number;

  groupCount?: number;
  allCollapsed?: boolean;
  onToggleCollapseAll?: () => void;

  hasActiveFilters: boolean;
  onResetFilters: () => void;
  onExportExcel?: () => void;
  exportLabel?: string;

  compact?: boolean;
}

export const DEFAULT_URGENT_GROUP_OPTIONS: GroupOptionConfig[] = [
  { value: 'none', label: 'ไม่จัดกลุ่ม' },
  { value: 'year', label: 'ปี' },
  { value: 'month', label: 'เดือน' },
  { value: 'day', label: 'วัน' },
  { value: 'category', label: 'ประเภทค่าใช้จ่าย' },
  { value: 'vendor', label: 'ร้านค้าเดียวกัน' },
  { value: 'requester', label: 'ผู้ส่งเรื่องคนเดียวกัน' },
];

export const DEFAULT_EMERGENCY_GROUP_OPTIONS: GroupOptionConfig[] = [
  { value: 'none', label: 'ไม่จัดกลุ่ม' },
  { value: 'year', label: 'ปี' },
  { value: 'month', label: 'เดือน' },
  { value: 'day', label: 'วัน' },
  { value: 'category', label: 'ประเภทค่าใช้จ่าย' },
  { value: 'vendor', label: 'ร้านค้าเดียวกัน' },
  { value: 'requester', label: 'ผู้สำรองจ่ายคนเดียวกัน' },
];

export const DEFAULT_EXPENSES_GROUP_OPTIONS: GroupOptionConfig[] = [
  { value: 'none', label: 'ไม่จัดกลุ่ม' },
  { value: 'year', label: 'ปี' },
  { value: 'month', label: 'เดือน' },
  { value: 'day', label: 'วัน' },
  { value: 'category', label: 'ประเภทค่าใช้จ่าย' },
  { value: 'project', label: 'โปรเจกต์ / กิจกรรม' },
  { value: 'vendor', label: 'ร้านค้า / ผู้รับเงินเดียวกัน' },
];

export const LedgerFilterGroupBar: React.FC<LedgerFilterGroupBarProps> = ({
  search,
  onSearchChange,
  searchPlaceholder,
  dateFilter,
  onDateFilterChange,
  availableYears,
  availableMonths,
  sortBy,
  onSortByChange,
  groupBy,
  onGroupByChange,
  groupOptions,
  extraFilters = [],
  totalRawCount,
  filteredCount,
  filteredNetTotal,
  pendingCount,
  pendingAmount,
  groupCount = 0,
  allCollapsed = false,
  onToggleCollapseAll,
  hasActiveFilters,
  onResetFilters,
  onExportExcel,
  exportLabel = 'Export Excel',
  compact = false,
}) => {
  const visibleMonths =
    dateFilter.year === 'all'
      ? availableMonths
      : availableMonths.filter((m) => m.year === dateFilter.year);

  return (
    <div
      className={`rounded-xl border border-slate-200 bg-white ${
        compact ? 'p-3 sm:p-3.5' : 'p-3.5 sm:p-4'
      } space-y-3`}
    >
      {/* Row 1: Search + Contextual Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:flex lg:flex-wrap items-center gap-2">
        <div className="relative sm:col-span-2 lg:flex-1 lg:min-w-[230px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            className="form-control !pl-9"
            placeholder={searchPlaceholder}
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            aria-label={searchPlaceholder}
          />
        </div>

        {extraFilters.map((ef) => (
          <select
            key={ef.id}
            aria-label={ef.label}
            className={`form-select w-full lg:w-auto ${ef.minWidthClass || 'lg:min-w-[165px]'}`}
            value={ef.value}
            onChange={(e) => ef.onChange(e.target.value)}
          >
            {ef.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        ))}
      </div>

      {/* Row 2: Year / Month / Exact Date + Sort */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:flex lg:flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 whitespace-nowrap shrink-0">
          <Calendar className="w-3.5 h-3.5 text-slate-500" />
          <span>ช่วงเวลา:</span>
        </div>

        <select
          aria-label="กรองตามปี"
          className="form-select form-select-sm w-full lg:w-auto lg:min-w-[155px] font-mono-num"
          value={dateFilter.year}
          onChange={(e) => {
            const nextYear = e.target.value;
            const monthStillValid =
              nextYear === 'all' ||
              dateFilter.month === 'all' ||
              dateFilter.month.startsWith(`${nextYear}-`);
            onDateFilterChange({
              year: nextYear,
              month: monthStillValid ? dateFilter.month : 'all',
              exactDate:
                nextYear === 'all' || dateFilter.exactDate.startsWith(`${nextYear}-`)
                  ? dateFilter.exactDate
                  : '',
            });
          }}
        >
          <option value="all">ทุกปี ({totalRawCount})</option>
          {availableYears.map((y) => (
            <option key={y.value} value={y.value}>
              {y.label}
            </option>
          ))}
        </select>

        <select
          aria-label="กรองตามเดือน"
          className="form-select form-select-sm w-full lg:w-auto lg:min-w-[165px] font-mono-num"
          value={dateFilter.month}
          onChange={(e) => {
            const nextMonth = e.target.value;
            onDateFilterChange({
              year: nextMonth !== 'all' ? nextMonth.slice(0, 4) : dateFilter.year,
              month: nextMonth,
              exactDate:
                nextMonth === 'all' || dateFilter.exactDate.startsWith(nextMonth)
                  ? dateFilter.exactDate
                  : '',
            });
          }}
        >
          <option value="all">ทุกเดือน</option>
          {visibleMonths.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>

        <div className="flex items-center gap-1.5 w-full lg:w-auto">
          <input
            type="date"
            aria-label="เลือกวันที่เฉพาะเจาะจง"
            title="กรองเจาะจงรายวัน"
            className="form-control form-control-sm font-mono-num w-full lg:w-[150px]"
            value={dateFilter.exactDate}
            onChange={(e) => {
              const d = e.target.value;
              onDateFilterChange({
                year: d ? d.slice(0, 4) : dateFilter.year,
                month: d ? d.slice(0, 7) : dateFilter.month,
                exactDate: d,
              });
            }}
          />
          {dateFilter.exactDate && (
            <button
              type="button"
              onClick={() => onDateFilterChange({ ...dateFilter, exactDate: '' })}
              className="btn btn-sm btn-light border text-xs whitespace-nowrap shrink-0"
              title="ล้างวันที่ที่เลือก"
            >
              ล้างวัน
            </button>
          )}
        </div>

        <div className="lg:ms-auto flex items-center gap-2 w-full sm:col-span-2 lg:w-auto">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-600 whitespace-nowrap shrink-0">
            <ArrowDownUp className="w-3.5 h-3.5 text-slate-500" />
            เรียง:
          </span>
          <select
            aria-label="เรียงลำดับข้อมูล"
            className="form-select form-select-sm w-full lg:w-auto lg:min-w-[195px]"
            value={sortBy}
            onChange={(e) => onSortByChange(e.target.value as LedgerSortOption)}
          >
            <option value="date_desc">วันที่ล่าสุด → เก่าสุด</option>
            <option value="date_asc">วันที่เก่าสุด → ล่าสุด</option>
            <option value="amount_desc">ยอดเงินมาก → น้อย</option>
            <option value="amount_asc">ยอดเงินน้อย → มาก</option>
            <option value="requester_asc">ชื่อผู้เบิก / ผู้ส่งเรื่อง (ก → ฮ)</option>
            <option value="vendor_asc">ชื่อร้านค้า / ผู้รับเงิน (ก → ฮ)</option>
          </select>
        </div>
      </div>

      {/* Row 3: Grouping Segmented Tabs + Summary + Reset/Collapse/Export */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5 pt-2 border-t border-slate-100">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-600 me-1 whitespace-nowrap shrink-0">
            <Layers className="w-3.5 h-3.5 text-slate-500" />
            จัดกลุ่ม:
          </span>
          <div
            role="group"
            aria-label="เลือกรูปแบบการจัดกลุ่มรายการ"
            className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg"
          >
            {groupOptions.map((opt) => {
              const active = groupBy === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onGroupByChange(opt.value)}
                  className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white text-slate-900 shadow-xs font-semibold border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/50'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs font-mono-num">
          <div className="text-slate-600 whitespace-nowrap">
            แสดง <strong className="text-slate-900">{filteredCount}</strong>
            {filteredCount !== totalRawCount ? ` / ${totalRawCount}` : ''} รายการ
            <span className="mx-1.5 text-slate-300" aria-hidden="true">
              ·
            </span>
            รวมสุทธิ <strong className="text-slate-900">฿{formatTHB(filteredNetTotal)}</strong>
            {typeof pendingCount === 'number' && pendingCount > 0 && (
              <>
                <span className="mx-1.5 text-slate-300" aria-hidden="true">
                  ·
                </span>
                <span className="text-amber-800 font-semibold">
                  ค้างดำเนินการ {pendingCount} รายการ
                  {typeof pendingAmount === 'number' && pendingAmount > 0
                    ? ` (฿${formatTHB(pendingAmount)})`
                    : ''}
                </span>
              </>
            )}
          </div>

          {groupBy !== 'none' && groupCount > 1 && onToggleCollapseAll && (
            <button
              type="button"
              onClick={onToggleCollapseAll}
              className="btn btn-sm btn-light border text-xs whitespace-nowrap shrink-0 inline-flex items-center gap-1"
            >
              {allCollapsed ? (
                <>
                  <ChevronRight className="w-3.5 h-3.5" />
                  ขยายทุกกลุ่ม ({groupCount})
                </>
              ) : (
                <>
                  <ChevronDown className="w-3.5 h-3.5" />
                  ยุบทุกกลุ่ม ({groupCount})
                </>
              )}
            </button>
          )}

          {hasActiveFilters && (
            <button
              type="button"
              onClick={onResetFilters}
              className="btn btn-sm btn-outline-secondary text-xs whitespace-nowrap shrink-0 inline-flex items-center gap-1"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              ล้างตัวกรอง
            </button>
          )}

          {onExportExcel && filteredCount > 0 && (
            <button
              type="button"
              onClick={onExportExcel}
              className="btn btn-sm btn-outline-primary text-xs whitespace-nowrap shrink-0 inline-flex items-center gap-1"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" />
              {exportLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

interface LedgerGroupHeaderContentProps {
  groupBy: LedgerGroupByOption;
  title: string;
  itemCount: number;
  totalNet: number;
  pendingCount?: number;
  pendingAmount?: number;
  pendingLabel?: string;
  collapsed: boolean;
  onToggle: () => void;
}

export const LedgerGroupHeaderContent: React.FC<LedgerGroupHeaderContentProps> = ({
  groupBy,
  title,
  itemCount,
  totalNet,
  pendingCount = 0,
  pendingAmount = 0,
  pendingLabel = 'รอตรวจสอบ',
  collapsed,
  onToggle,
}) => {
  const IconComp =
    groupBy === 'requester'
      ? UserCheck
      : groupBy === 'vendor'
        ? Store
        : groupBy === 'category'
          ? Tag
          : groupBy === 'project'
            ? FolderKanban
            : Calendar;

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className="w-full flex flex-wrap items-center justify-between gap-2 text-left py-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded"
    >
      <div className="flex items-center gap-2 min-w-0">
        {collapsed ? (
          <ChevronRight className="w-4 h-4 text-slate-600 shrink-0" />
        ) : (
          <ChevronDown className="w-4 h-4 text-slate-600 shrink-0" />
        )}
        <IconComp className="w-4 h-4 text-slate-700 shrink-0" />
        <span className="font-bold text-slate-900 text-xs sm:text-sm truncate">{title}</span>
        <span className="text-xs text-slate-500 font-mono-num whitespace-nowrap">
          · {itemCount} รายการ
        </span>
        {pendingCount > 0 && (
          <span className="text-xs text-amber-800 font-semibold font-mono-num whitespace-nowrap">
            · {pendingLabel} {pendingCount} รายการ
            {pendingAmount > 0 ? ` (฿${formatTHB(pendingAmount)})` : ''}
          </span>
        )}
      </div>
      <div className="text-xs sm:text-sm font-mono-num font-bold text-slate-900 whitespace-nowrap ms-auto">
        รวมกลุ่มนี้ ฿{formatTHB(totalNet)}
      </div>
    </button>
  );
};
