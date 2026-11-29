/**
 * CameraScanner.tsx — phone/tablet camera scan path (US-05.5). Feeds the
 * identical `onScan` contract as ScanInput so callers treat both paths the
 * same (both eventually call POST /api/inventory/scan/resolve).
 *
 * EPIC-05-UX-CONV-001C-R1 (production regression fix, 2026-08-30): a phone
 * held steady over one physical barcode was producing several different
 * decoded values and repeatedly firing `onScan`. Two independent causes:
 *
 *  1. A single detector frame result became a committed scan immediately,
 *     gated only by a 1.5s same-value debounce — a misread on any one frame
 *     fired immediately, and the debounce window itself reset on every
 *     accepted value, so misread/misread/misread never settled. Fixed by
 *     `advanceScanConsensus` (scanStability.ts): several consecutive frames
 *     must now agree before anything commits.
 *  2. This component's effect depended on the `onScan` prop identity, and
 *     every caller passes an inline arrow — ScanWorkspace's own wraps a
 *     `useCallback` keyed on its `rows` state, which changes on every scan.
 *     That tore the whole camera stream down and restarted `getUserMedia`
 *     on nearly every render, and a stream restart mid-read is itself a
 *     plausible source of transient misreads. Fixed by keeping the latest
 *     `onScan` in a ref instead of a dependency — the stream now starts once
 *     per `active` toggle, not once per scan.
 *
 * Camera/decode loop is LOCKED after any accepted candidate (success,
 * unresolved, or resolve error alike — the parent controls `locked` and
 * keeps it true through all of those) until the parent flips `locked` back
 * to false (the user's explicit "Scan Again"). The stream itself stays
 * live while locked so resuming is instant — only the detect loop's ability
 * to COMMIT a result is suspended. `mode='batch'` preserves the old
 * multi-scan running-list workflow instead, with a re-arm gate
 * (`isReArmed`) so a code held in frame still only fires once per physical
 * presentation.
 *
 * ── EPIC-05-TRACE-UNIT-001-R6-R1C (iPhone/Safari compatibility) ──────────
 * A real iPhone user was told "Bu cihaz kamera kullanımını desteklemiyor".
 * The camera was fine. This component asked ONE question before opening
 * anything — `'BarcodeDetector' in window` — and on `false` reported the
 * CAMERA as unsupported without ever calling getUserMedia. Every browser on
 * iOS is WebKit, and WebKit ships getUserMedia but not BarcodeDetector, so
 * the most common phone in a clinic was classified as having no camera.
 *
 * The start sequence now asks the two questions separately and in the order
 * the hardware actually imposes:
 *
 *   1. Can this browser open a camera?   -> no: 'camera-unsupported'
 *   2. Open it.                          -> refused: 'denied' / failed: 'error'
 *   3. Which decoder does it have?       -> native BarcodeDetector, else the
 *                                           browser-side QR decoder (jsQR,
 *                                           lazily imported)
 *   4. Neither decoder can be built?     -> stop the camera, 'decoder-unavailable'
 *
 * Both decoders return AT MOST ONE candidate per tick through the same
 * `FrameDecoder` interface (frameDecoders.ts) and feed the SAME consensus,
 * structural validation, re-arm gate and lock logic below. There is no
 * platform branch in the business behavior — only in how a bitmap becomes a
 * string, and in the decode cadence each decoder declares for itself.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, AlertTriangle, Lock } from 'lucide-react';
import {
  advanceScanConsensus,
  createConsensusState,
  isReArmed,
  isStructurallyValidBarcode,
  type ConsensusState,
  type FrameCandidate,
} from './scanStability';
import {
  classifyCameraStartError,
  isCameraApiAvailable,
  isTerminalFailure,
  statusMessageKey,
  type ScannerStatus,
} from './cameraCapability';
import { createFrameDecoder, type FrameDecoder } from './frameDecoders';
import { logGs1ScanDiagnostics } from './gs1ScanDiagnostics';

export type CameraScanMode = 'single' | 'batch';

export interface CameraScannerProps {
  onScan: (code: string, meta: { format: string | null }) => void;
  /** Parent controls whether the camera should be running (e.g. a tab toggle). */
  active: boolean;
  /** 'single' (default UX for phone/tablet use) locks after one accepted scan; 'batch' keeps scanning with a re-arm gate. */
  mode: CameraScanMode;
  /**
   * Controlled by the parent. While true, accepted candidates are no longer
   * committed — the stream and video preview stay live for a fast resume.
   * The parent sets this the instant a single-mode scan is accepted and
   * keeps it true through resolving/result/error, clearing it only on the
   * user's explicit "Scan Again". Ignored in batch mode.
   */
  locked: boolean;
}

export default function CameraScanner({ onScan, active, mode, locked }: CameraScannerProps) {
  const { t } = useTranslation('inventory');
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const decoderRef = useRef<FrameDecoder | null>(null);
  const lastDecodeAtRef = useRef(0);
  const consensusRef = useRef<ConsensusState>(createConsensusState());
  const lastAcceptedRef = useRef<FrameCandidate | null>(null);
  const lockedRef = useRef(locked);
  const modeRef = useRef(mode);
  const onScanRef = useRef(onScan);
  const [status, setStatus] = useState<ScannerStatus>('idle');
  const [manualCode, setManualCode] = useState('');

  useEffect(() => {
    onScanRef.current = onScan;
  }, [onScan]);

  useEffect(() => {
    modeRef.current = mode;
    // A mode switch starts scanning fresh rather than carrying over
    // half-formed consensus/re-arm state from the other mode.
    consensusRef.current = createConsensusState();
    lastAcceptedRef.current = null;
  }, [mode]);

  useEffect(() => {
    lockedRef.current = locked;
    if (!locked) {
      // Re-armed ("Scan Again") — start the next read from a clean slate.
      consensusRef.current = createConsensusState();
    }
  }, [locked]);

  const stopStream = useCallback(() => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    // The fallback decoder holds a canvas bitmap; releasing it here means a
    // closed scanner leaves nothing behind on either path.
    decoderRef.current?.dispose();
    decoderRef.current = null;
  }, []);

  useEffect(() => {
    if (!active) {
      stopStream();
      setStatus('idle');
      return undefined;
    }

    // CAPABILITY A, asked FIRST and on its own. A missing decoder is no
    // longer allowed to answer this question (EPIC-05-TRACE-UNIT-001-R6-R1C).
    if (!isCameraApiAvailable(typeof navigator === 'undefined' ? undefined : navigator)) {
      setStatus('camera-unsupported');
      return undefined;
    }

    let cancelled = false;

    // Reset scanning state for this fresh start (a new `active` toggle — the
    // stream itself is being (re)created here, unlike a mode/locked change).
    consensusRef.current = createConsensusState();
    lastAcceptedRef.current = null;
    lastDecodeAtRef.current = 0;

    const scanFrame = () => {
      rafRef.current = requestAnimationFrame(async () => {
        if (cancelled || !videoRef.current || !decoderRef.current) return;
        // The stream stays alive while locked (fast resume) — but no further
        // decode may COMMIT a result until the parent re-arms us.
        if (lockedRef.current) {
          scanFrame();
          return;
        }
        const now = performance.now();
        // Each decoder declares its own cadence: the native detector runs
        // every animation frame (0ms), the main-thread fallback is throttled
        // (see FALLBACK_DECODE_INTERVAL_MS). Skipping a tick is free — a
        // null frame is a no-op for consensus, never a reset.
        if (now - lastDecodeAtRef.current < decoderRef.current.minDecodeIntervalMs) {
          scanFrame();
          return;
        }
        lastDecodeAtRef.current = now;
        try {
          const frame = await decoderRef.current.decodeFrame(videoRef.current);

          if (modeRef.current === 'batch') {
            const stillHeld = frame && lastAcceptedRef.current && !isReArmed(lastAcceptedRef.current, frame);
            if (!stillHeld) {
              if (!frame) lastAcceptedRef.current = null; // code left frame -> re-armed
              const result = advanceScanConsensus(consensusRef.current, frame, now);
              consensusRef.current = result.state;
              if (result.accepted) {
                if (result.accepted.value && isStructurallyValidBarcode(result.accepted.format, result.accepted.value)) {
                  lastAcceptedRef.current = result.accepted;
                  // TEMPORARY — EPIC-05-GS1-UDI-001-R3 production diagnostic, OFF by default (see gs1ScanDiagnostics.ts).
                  logGs1ScanDiagnostics(decoderRef.current!.kind, result.accepted.format, result.accepted.value);
                  onScanRef.current(result.accepted.value, { format: result.accepted.format });
                }
                // An accepted-but-checksum-invalid candidate is discarded
                // (consensus already reset itself) rather than committed —
                // scanning simply continues.
              }
            }
          } else {
            const result = advanceScanConsensus(consensusRef.current, frame, now);
            consensusRef.current = result.state;
            if (result.accepted && isStructurallyValidBarcode(result.accepted.format, result.accepted.value)) {
              // Self-lock immediately so no further frame can commit before
              // the parent's `locked` prop round-trips back down.
              lockedRef.current = true;
              // TEMPORARY — EPIC-05-GS1-UDI-001-R3 production diagnostic, OFF by default (see gs1ScanDiagnostics.ts).
              logGs1ScanDiagnostics(decoderRef.current!.kind, result.accepted.format, result.accepted.value);
              onScanRef.current(result.accepted.value, { format: result.accepted.format });
            }
          }
        } catch {
          // Transient decode failures on a blurry/empty frame are expected — ignore and keep scanning.
        }
        if (!cancelled) scanFrame();
      });
    };

    const start = async () => {
      setStatus('starting');

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      } catch (err: unknown) {
        if (cancelled) return;
        setStatus(classifyCameraStartError(err));
        return;
      }
      if (cancelled) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;

      // CAPABILITY B, asked only once a camera is actually in hand.
      let decoder: FrameDecoder;
      try {
        decoder = await createFrameDecoder();
      } catch {
        if (cancelled) return;
        // A live camera with nothing able to read it is worse than a closed
        // one: it burns battery and implies scanning is happening.
        stopStream();
        setStatus('decoder-unavailable');
        return;
      }
      if (cancelled) {
        decoder.dispose();
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      decoderRef.current = decoder;

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        // iOS Safari rejects play() in situations that are NOT failures (the
        // tab is backgrounded, the gesture chain lapsed). The stream is live
        // either way, and the visibility handler below retries — so a
        // rejection must not be reported as a dead camera.
        try {
          await videoRef.current.play();
        } catch {
          /* Preview will start on the next visibility/user interaction. */
        }
      }
      if (cancelled) return;
      setStatus(decoder.kind === 'fallback' ? 'scanning-fallback' : 'scanning');
      scanFrame();
    };

    // iOS suspends the <video> when the tab/app goes to the background and
    // does not always resume it on return, which strands the preview on a
    // frozen frame while the loop decodes the same stale image forever.
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (!streamRef.current || !videoRef.current) return;
      void videoRef.current.play().catch(() => {
        /* Nothing more to do — the operator can reopen the scanner. */
      });
    };
    document.addEventListener('visibilitychange', handleVisibility);

    start();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      stopStream();
    };
    // `onScan` is intentionally excluded — it is read via onScanRef so an
    // identity change on every parent render/scan never tears down and
    // restarts the camera stream (see the file header note: this was a
    // real contributing cause of the production regression).
  }, [active, stopStream]);

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (locked) return;
    const code = manualCode.trim();
    if (!code) return;
    if (mode === 'single') lockedRef.current = true;
    onScan(code, { format: null });
    setManualCode('');
  };

  if (!active) return null;

  const needsFallback = isTerminalFailure(status);
  const isLockedWhileScanning = (status === 'scanning' || status === 'scanning-fallback') && locked;
  const failureKey = needsFallback ? statusMessageKey(status) : null;

  return (
    <div className="space-y-3">
      {!needsFallback && (
        <div className="rounded-xl overflow-hidden border border-gray-200 dark:border-gray-700 bg-black relative">
          <video ref={videoRef} muted playsInline autoPlay className="w-full max-h-72 object-cover" />
          <div className="absolute inset-x-0 bottom-0 bg-black/60 text-white text-xs px-3 py-1.5 flex items-center gap-1.5">
            {isLockedWhileScanning ? <Lock size={14} /> : <Camera size={14} />}
            {isLockedWhileScanning
              ? t('scan.camera.locked')
              : status === 'starting'
                ? t('scan.camera.starting')
                : status === 'scanning-fallback'
                  ? t('scan.camera.fallbackActive')
                  : t('scan.camera.scanning')}
          </div>
        </div>
      )}

      {needsFallback && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 p-4 space-y-3">
          <div className="flex items-start gap-2 text-amber-800 dark:text-amber-300 text-sm">
            <AlertTriangle size={18} className="shrink-0 mt-0.5" />
            <p>{failureKey && t(failureKey)}</p>
          </div>
          <form onSubmit={handleManualSubmit} className="flex gap-2">
            <input
              type="text"
              value={manualCode}
              onChange={(e) => setManualCode(e.target.value)}
              placeholder={t('scan.camera.manualPlaceholder')}
              disabled={locked}
              className="flex-1 border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2.5 text-sm bg-white dark:bg-gray-800 text-gray-900 dark:text-white disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={locked}
              className="px-4 py-2.5 text-sm font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {t('scan.camera.manualSubmit')}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
