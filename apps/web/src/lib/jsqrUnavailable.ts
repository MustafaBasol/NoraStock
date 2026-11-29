/**
 * Stand-in used ONLY when the optional `jsqr` package is not installed (see vite.config.ts).
 * Throwing on evaluation routes the iOS fallback scanner to its "decoder unavailable" branch
 * (stop the stream, offer manual entry) instead of a live camera that never reads anything.
 */
throw new Error('jsqr is not installed: QR fallback decoder unavailable');
