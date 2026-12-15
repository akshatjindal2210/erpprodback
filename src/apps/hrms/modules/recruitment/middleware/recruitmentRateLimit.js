/** Careers :slug — JO-XXXXXX or legacy title slug (upgraded on read). */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/i;
const MAX_APPLY_BYTES = 11 * 5 * 1024 * 1024 + 512 * 1024;

export function publicSlugGuard(req, res, next) {
  const slug = String(req.params.slug || "").trim();
  if (!slug || slug.length > 120 || !SLUG.test(slug)) {
    return res.status(404).json({ success: false, message: "This job is not open for applications." });
  }
  next();
}

/** Multipart only, with a known size within the limit (no endless upload to disk). */
export function publicApplyBodyGuard(req, res, next) {
  if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("multipart/form-data")) {
    return res.status(415).json({ success: false, message: "Invalid form submission." });
  }
  const length = Number(req.headers["content-length"]);
  if (!Number.isFinite(length) || length <= 0) {
    return res.status(411).json({ success: false, message: "Invalid form submission." });
  }
  if (length > MAX_APPLY_BYTES) {
    return res.status(413).json({ success: false, message: "Files are too large. Each file must be 5 MB or less." });
  }
  next();
}

/** Public apply: max 10 submits per IP per 15 minutes. */
const APPLY_WINDOW_MS = 15 * 60 * 1000;
const APPLY_MAX = 10;
const applyHits = new Map();

export function publicApplyLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || "unknown";

  if (applyHits.size > 5000) {
    for (const [key, hit] of applyHits) {
      if (now - hit.start > APPLY_WINDOW_MS) applyHits.delete(key);
    }
  }

  let hit = applyHits.get(ip);
  if (!hit || now - hit.start > APPLY_WINDOW_MS) {
    hit = { start: now, count: 0 };
    applyHits.set(ip, hit);
  }
  hit.count += 1;

  if (hit.count > APPLY_MAX) {
    return res.status(429).json({ success: false, message: "Too many applications. Please try again later." });
  }
  next();
}
