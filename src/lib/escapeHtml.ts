// Strict HTML/XML escaping helper for print popups and SVG string templates.
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Validate external/local document URLs (allow http:, https:, blob:, or root-relative / paths).
export function safeDocumentHref(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return raw;
  }
  if (/^https?:\/\//i.test(raw) || /^blob:/i.test(raw)) {
    return raw;
  }
  return null;
}

// Validate image URLs for img/SVG image tags (allow http:, https:, blob:, root-relative /, or non-SVG raster data:image URLs).
export function safeImageSrc(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return raw;
  }
  if (/^https?:\/\//i.test(raw) || /^blob:/i.test(raw)) {
    return raw;
  }
  if (/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(raw)) {
    return raw;
  }
  return null;
}

