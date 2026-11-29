/**
 * InventoryImportModal.tsx — EPIC-05-IMP-001 Stok Excel İçe Aktarma Modal.
 *
 * Mirrors PatientImportModal.tsx's 4-step flow (upload -> preview -> confirm ->
 * result) — see that component for the reference UX this replicates.
 */

import React, { useState, useRef } from 'react';
import { X, Download, Upload, CheckCircle2, AlertCircle, Loader2, FileSpreadsheet } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { inventoryService } from '../../services/api';
import { getLocalizedErrorMessage } from '../../utils/errors';

type Step = 'upload' | 'preview' | 'confirm' | 'result';

/**
 * EPIC-05-GS1-UDI-002 — the traceability-bearing half of a valid preview row.
 * Mirrors server/src/services/inventory/inventoryImport.ts#InventoryImportRowData.
 */
interface PreviewRowData {
  action: string;
  product: { kind: 'existing' | 'pendingRow'; matchedBy: string; rowNumber?: number } | null;
  name: string;
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  openingStock: number;
  barcode: string | null;
  gtin: string | null;
  lotNumber: string | null;
  serialNumber: string | null;
  manufactureDate: string | null;
  expiryDate: string | null;
}

interface PreviewRow {
  rowNumber: number;
  status: 'valid' | 'invalid';
  data?: PreviewRowData;
  errors?: string[];
}

interface PreviewResult {
  totalRows: number;
  validRows: number;
  invalidRows: number;
  rows: PreviewRow[];
}

interface ConfirmResult {
  imported: number;
  skipped: number;
  createdItems: { rowNumber: number; id: string; name: string; action?: string }[];
  skippedRows: { rowNumber: number; status: string; errors: string[] }[];
}

interface Props {
  onClose: () => void;
  onSuccess: () => void;
  selectedClinicId?: string;
  availableClinics?: { id: string; name: string }[];
}

const InventoryImportModal: React.FC<Props> = ({ onClose, onSuccess, selectedClinicId, availableClinics = [] }) => {
  const { t } = useTranslation(['inventory', 'common']);
  const [step, setStep] = useState<Step>('upload');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [result, setResult] = useState<ConfirmResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [targetClinicId, setTargetClinicId] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isAllClinics = !selectedClinicId || selectedClinicId === 'all';
  const effectiveClinicId = isAllClinics ? targetClinicId : selectedClinicId;

  const selectFile = (f: File) => {
    if (!f.name.endsWith('.xlsx')) {
      setError(t('inventory:importModal.errors.fileType'));
      return;
    }
    if (f.size > 5 * 1024 * 1024) {
      setError(t('inventory:importModal.errors.fileSize'));
      return;
    }
    setError('');
    setFile(f);
  };

  const handleDownloadTemplate = async () => {
    if (!effectiveClinicId) return;
    try {
      const res = await inventoryService.downloadImportTemplate(effectiveClinicId);
      const url = URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'stok-import-sablonu.xlsx';
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      setError(t('inventory:importModal.errors.templateDownload'));
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) selectFile(f);
  };

  const handlePreview = async () => {
    if (!file || !effectiveClinicId) return;
    setLoading(true);
    setError('');
    try {
      const res = await inventoryService.importPreview(file, effectiveClinicId);
      setPreview(res.data);
      setStep('preview');
    } catch (err: any) {
      setError(getLocalizedErrorMessage(err, t('inventory:importModal.errors.previewFailed')));
    } finally {
      setLoading(false);
    }
  };

  const handleConfirm = async () => {
    if (!file || !effectiveClinicId) return;
    setLoading(true);
    setError('');
    try {
      const res = await inventoryService.importConfirm(file, effectiveClinicId);
      setResult(res.data);
      setStep('result');
    } catch (err: any) {
      setError(getLocalizedErrorMessage(err, t('inventory:importModal.errors.importFailed')));
    } finally {
      setLoading(false);
    }
  };

  const handleFinish = () => {
    onSuccess();
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col">
        {/* Başlık */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <div className="flex items-center gap-2">
            <FileSpreadsheet size={20} className="text-primary-600" />
            <h2 className="text-lg font-bold text-gray-900">{t('inventory:importModal.title')}</h2>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors">
            <X size={20} />
          </button>
        </div>

        {/* İçerik */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {/* ─── Adım: Yükleme ─────────────────────────────────────────────── */}
          {step === 'upload' && (
            <div className="space-y-4">
              {/* Klinik bağlamı */}
              {isAllClinics ? (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-gray-700">{t('inventory:importModal.allClinicsHint')}</p>
                  <select
                    value={targetClinicId}
                    onChange={(e) => setTargetClinicId(e.target.value)}
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                  >
                    <option value="">{t('inventory:importModal.selectTargetClinic')}</option>
                    {availableClinics.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="flex items-center gap-2 bg-blue-50 border border-blue-100 rounded-lg px-3 py-2 text-sm text-blue-700">
                  <CheckCircle2 size={14} className="shrink-0" />
                  {t('inventory:importModal.clinicContext')}
                </div>
              )}

              <div className="bg-blue-50 border border-blue-100 rounded-lg p-4 text-sm text-blue-800 space-y-1">
                <p className="font-semibold">{t('inventory:importModal.howItWorks.title')}</p>
                <ol className="list-decimal list-inside space-y-1 text-blue-700">
                  <li>{t('inventory:importModal.howItWorks.downloadTemplate')}</li>
                  <li>{t('inventory:importModal.howItWorks.fillData')}</li>
                  <li>{t('inventory:importModal.howItWorks.previewFile')}</li>
                  <li>{t('inventory:importModal.howItWorks.importValidRows')}</li>
                </ol>
              </div>

              <button
                onClick={handleDownloadTemplate}
                disabled={!effectiveClinicId}
                className="flex items-center gap-2 px-4 py-2 bg-green-50 hover:bg-green-100 text-green-700 font-medium rounded-lg border border-green-200 transition-colors text-sm disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Download size={16} />
                {t('inventory:importModal.downloadTemplate')}
              </button>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  {t('inventory:importModal.selectFile')}
                </label>
                <div
                  className={`border-2 border-dashed rounded-lg p-6 text-center cursor-pointer transition-colors ${
                    isDragging
                      ? 'border-primary-500 bg-primary-50'
                      : 'border-gray-300 hover:border-primary-400'
                  }`}
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                  onDragEnter={(e) => { e.preventDefault(); setIsDragging(true); }}
                  onDragLeave={(e) => { e.preventDefault(); setIsDragging(false); }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setIsDragging(false);
                    const f = e.dataTransfer.files?.[0];
                    if (f) selectFile(f);
                  }}
                >
                  <Upload size={32} className="mx-auto text-gray-400 mb-2" />
                  <p className="text-sm text-gray-600">
                    {file ? file.name : t('inventory:importModal.dropzonePlaceholder')}
                  </p>
                  <p className="text-xs text-gray-400 mt-1">{t('inventory:importModal.fileRules')}</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".xlsx"
                    className="hidden"
                    onChange={handleFileChange}
                  />
                </div>
              </div>

              {error && (
                <div className="flex items-center gap-2 text-red-600 text-sm bg-red-50 px-3 py-2 rounded-lg">
                  <AlertCircle size={16} />
                  {error}
                </div>
              )}
            </div>
          )}

          {/* ─── Adım: Önizleme ────────────────────────────────────────────── */}
          {step === 'preview' && preview && (
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="bg-gray-50 rounded-lg p-3">
                  <div className="text-2xl font-bold text-gray-800">{preview.totalRows}</div>
                  <div className="text-xs text-gray-500 mt-1">{t('inventory:importModal.preview.totalRows')}</div>
                </div>
                <div className="bg-green-50 rounded-lg p-3">
                  <div className="text-2xl font-bold text-green-700">{preview.validRows}</div>
                  <div className="text-xs text-green-600 mt-1">{t('inventory:importModal.preview.validRows')}</div>
                </div>
                <div className="bg-red-50 rounded-lg p-3">
                  <div className="text-2xl font-bold text-red-600">{preview.invalidRows}</div>
                  <div className="text-xs text-red-500 mt-1">{t('inventory:importModal.preview.invalidRows')}</div>
                </div>
              </div>

              {/*
                EPIC-05-GS1-UDI-002 — the row-by-row resolution table.

                A regulated stock change cannot be confirmed from three
                counters. Before this, a row that was about to add LOT-B to an
                implant the clinic already stocks, and a row that was about to
                create a brand-new product, both rendered as "1 valid row".
                Every column below is a decision the operator is being asked to
                approve: which product was matched and HOW, which parcel is
                being received, and what will actually be written.

                Scrolls inside its own container — a workbook can carry 500
                rows and the modal must not grow a horizontal page scrollbar.
              */}
              {preview.validRows > 0 && (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-gray-700">
                    {t('inventory:importModal.preview.resolutionTitle')}
                  </p>
                  <div className="max-h-72 overflow-auto border border-gray-200 rounded-lg">
                    <table className="min-w-full text-xs">
                      <thead className="bg-gray-50 sticky top-0">
                        <tr>
                          {[
                            'row',
                            'name',
                            'trackingType',
                            'identity',
                            'parcel',
                            'quantity',
                            'action',
                          ].map((col) => (
                            <th
                              key={col}
                              className="px-2 py-2 text-left font-semibold text-gray-600 whitespace-nowrap"
                            >
                              {t(`inventory:importModal.preview.columns.${col}`)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {preview.rows
                          .filter((r): r is PreviewRow & { data: PreviewRowData } => r.status === 'valid' && !!r.data)
                          .map((r) => (
                            <tr key={r.rowNumber} className="border-t border-gray-100 align-top">
                              <td className="px-2 py-2 text-gray-500 whitespace-nowrap">{r.rowNumber}</td>
                              <td className="px-2 py-2 text-gray-800">{r.data.name}</td>
                              <td className="px-2 py-2 whitespace-nowrap">
                                {t(`inventory:trackingTypes.${r.data.trackingType}.label`)}
                              </td>
                              <td className="px-2 py-2 text-gray-600">
                                {/* GTIN and barcode are DIFFERENT identifiers; never collapse them into one cell value. */}
                                {r.data.gtin && (
                                  <div className="whitespace-nowrap">
                                    <span className="text-gray-400">{t('inventory:importModal.preview.columns.gtin')}: </span>
                                    {r.data.gtin}
                                  </div>
                                )}
                                {r.data.barcode && (
                                  <div className="whitespace-nowrap">
                                    <span className="text-gray-400">{t('inventory:importModal.preview.columns.barcode')}: </span>
                                    {r.data.barcode}
                                  </div>
                                )}
                                {!r.data.gtin && !r.data.barcode && <span className="text-gray-300">—</span>}
                              </td>
                              <td className="px-2 py-2 text-gray-600">
                                {r.data.lotNumber && (
                                  <div className="whitespace-nowrap">
                                    <span className="text-gray-400">{t('inventory:importModal.preview.columns.lot')}: </span>
                                    {r.data.lotNumber}
                                  </div>
                                )}
                                {r.data.serialNumber && (
                                  <div className="whitespace-nowrap">
                                    <span className="text-gray-400">{t('inventory:importModal.preview.columns.serial')}: </span>
                                    {r.data.serialNumber}
                                  </div>
                                )}
                                {r.data.manufactureDate && (
                                  <div className="whitespace-nowrap">
                                    <span className="text-gray-400">{t('inventory:importModal.preview.columns.manufactureDate')}: </span>
                                    {r.data.manufactureDate}
                                  </div>
                                )}
                                {r.data.expiryDate && (
                                  <div className="whitespace-nowrap">
                                    <span className="text-gray-400">{t('inventory:importModal.preview.columns.expiryDate')}: </span>
                                    {r.data.expiryDate}
                                  </div>
                                )}
                                {!r.data.lotNumber &&
                                  !r.data.serialNumber &&
                                  !r.data.manufactureDate &&
                                  !r.data.expiryDate && <span className="text-gray-300">—</span>}
                              </td>
                              <td className="px-2 py-2 whitespace-nowrap text-gray-800">{r.data.openingStock}</td>
                              <td className="px-2 py-2">
                                <span
                                  className={`inline-block px-2 py-0.5 rounded-full whitespace-nowrap ${
                                    r.data.action === 'SKIP_DUPLICATE'
                                      ? 'bg-gray-100 text-gray-600'
                                      : r.data.action.startsWith('ADD_')
                                        ? 'bg-blue-50 text-blue-700'
                                        : 'bg-green-50 text-green-700'
                                  }`}
                                >
                                  {t(`inventory:importModal.preview.actions.${r.data.action}`)}
                                </span>
                                {r.data.product && (
                                  <div className="mt-1 text-gray-500">
                                    {t(`inventory:importModal.preview.matchedBy.${r.data.product.matchedBy}`)}
                                    {r.data.product.kind === 'pendingRow' && (
                                      <>
                                        {' '}
                                        {t('inventory:importModal.preview.matchedFromRow', {
                                          row: r.data.product.rowNumber,
                                        })}
                                      </>
                                    )}
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {preview.invalidRows > 0 && (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  <p className="text-sm font-medium text-gray-700">{t('inventory:importModal.preview.invalidRowsTitle')}</p>
                  {preview.rows
                    .filter((r) => r.status === 'invalid')
                    .map((r) => (
                      <div key={r.rowNumber} className="bg-red-50 border border-red-100 rounded-lg px-3 py-2 text-sm">
                        <span className="font-medium text-red-700">{t('inventory:importModal.rowLabel', { row: r.rowNumber })}:</span>{' '}
                        <span className="text-red-600">{r.errors?.join(' • ')}</span>
                      </div>
                    ))}
                </div>
              )}

              {preview.validRows === 0 && (
                <div className="flex items-center gap-2 text-amber-700 bg-amber-50 px-3 py-2 rounded-lg text-sm">
                  <AlertCircle size={16} />
                  {t('inventory:importModal.preview.noValidRows')}
                </div>
              )}

              {error && (
                <div className="flex items-center gap-2 text-red-600 text-sm bg-red-50 px-3 py-2 rounded-lg">
                  <AlertCircle size={16} />
                  {error}
                </div>
              )}
            </div>
          )}

          {/* ─── Adım: Sonuç ───────────────────────────────────────────────── */}
          {step === 'result' && result && (
            <div className="space-y-4">
              <div className="flex items-center gap-3 bg-green-50 border border-green-200 rounded-lg px-4 py-3">
                <CheckCircle2 className="text-green-600 shrink-0" size={24} />
                <p className="text-green-800 font-medium">
                  {t('inventory:importModal.result.success', { count: result.imported })}
                  {result.skipped > 0 && ` ${t('inventory:importModal.result.skipped', { count: result.skipped })}`}
                </p>
              </div>

              {result.skippedRows.length > 0 && (
                <div className="space-y-2 max-h-60 overflow-y-auto">
                  <p className="text-sm font-medium text-gray-700">{t('inventory:importModal.result.skippedRowsTitle')}</p>
                  {result.skippedRows.map((r, i) => (
                    <div key={i} className="bg-amber-50 border border-amber-100 rounded-lg px-3 py-2 text-sm">
                      <span className="font-medium text-amber-700">{t('inventory:importModal.rowLabel', { row: r.rowNumber })}:</span>{' '}
                      <span className="text-amber-600">{r.errors?.join(' • ')}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Butonlar */}
        <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-3">
          {step === 'upload' && (
            <>
              <button onClick={onClose} className="btn-secondary">
                {t('common:cancel')}
              </button>
              <button
                onClick={handlePreview}
                disabled={!file || loading || !effectiveClinicId}
                className="btn-primary disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
                {t('inventory:importModal.previewButton')}
              </button>
            </>
          )}

          {step === 'preview' && (
            <>
              <button onClick={() => { setStep('upload'); setError(''); }} className="btn-secondary">
                {t('common:back')}
              </button>
              <button
                onClick={handleConfirm}
                disabled={!preview || preview.validRows === 0 || loading}
                className="btn-primary disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle2 size={16} />}
                {t('inventory:importModal.importButton', { count: preview?.validRows ?? 0 })}
              </button>
            </>
          )}

          {step === 'result' && (
            <button onClick={handleFinish} className="btn-primary">
              {t('common:ok')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default InventoryImportModal;
