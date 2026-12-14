import React from "react";
import { Shop } from "../types";
import { safeImageSrc } from "../lib/escapeHtml";
import {
  CARD_BG,
  CARD_CYAN,
  CARD_CYAN_LIGHT,
  CARD_GOLD,
  CARD_TEXT,
  splitWordmark,
} from "./MemberCard";

/* Compact service labels for the counter standee badge. */
export const SERVICE_LABELS: Record<string, string> = {
  retail: "FASHION SHOP",
  restaurant: "RESTO",
  cafe: "CAFE",
  hotel: "HOTEL",
  services: "SERVICES",
  other: "OTHER",
};

function svgEsc(s: string | number): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function qrUrlFor(value: string, size = 520): string {
  return `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&color=080d18&margin=1&data=${encodeURIComponent(value)}`;
}

function initials(name: string): string {
  return (
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w.charAt(0).toUpperCase())
      .join("") || "MA"
  );
}

/** Wraps a shop name into max 2 balanced lines for the standee headline. */
function splitName(name: string): string[] {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return ["Partner Shop"];
  const lines: string[] = [];
  let cur = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const candidate = cur ? `${cur} ${w}` : w;
    if (candidate.length > 18 && cur) {
      lines.push(cur);
      const rest = words.slice(i).join(" ");
      lines.push(rest.length > 20 ? rest.slice(0, 19).trimEnd() + "…" : rest);
      cur = "";
      break;
    } else {
      cur = candidate;
    }
  }
  if (cur && lines.length < 2) {
    lines.push(cur.length > 20 ? cur.slice(0, 19).trimEnd() + "…" : cur);
  }
  return lines.slice(0, 2);
}

/**
 * Portrait counter standee for a partner shop, matching the exact member
 * card color patterns (#080d18 deep navy radial body, #00c8f0 cyan neon
 * frame and arcs, #e8b13a gold streak, arcs and monogram accents).
 *
 * Shows: system wordmark, shop logo, shop name, service badge, counter code,
 * the counter QR (staff sign-in deep link) and the SCAN TO SIGN IN headline.
 */
export function buildShopQrSvg(shop: Shop, qrValue: string, systemTitle: string): string {
  const name = (shop.shop_name || "Partner Shop").trim();
  const lines = splitName(name);
  const service = SERVICE_LABELS[shop.business_type || "other"] || (shop.business_type || "OTHER").toUpperCase();
  const logo = safeImageSrc(shop.profile_picture) || "";
  const code = (shop.qr_code || shop.id || "").trim();
  const brand = (systemTitle || "MI ADVANTAGE").toUpperCase().trim();
  const mark = splitWordmark(brand);

  const maxLineLen = Math.max(...lines.map((l) => l.length), 1);
  const baseFontSize = lines.length === 2 ? 32 : 36;
  const nameFontSize = Math.max(
    22,
    Math.min(baseFontSize, Math.floor(512 / (maxLineLen * 0.62))),
  );
  const nameYs = lines.length === 2 ? [278, 318] : [298];

  const pillW = Math.min(440, Math.max(200, Math.round(service.length * 16 + 76)));
  const pillX = Math.round(320 - pillW / 2);

  const logoGroup = logo
    ? `<clipPath id="sq-logo-clip"><circle cx="320" cy="160" r="58"/></clipPath>
       <circle cx="320" cy="160" r="62" fill="${CARD_BG}" stroke="${CARD_CYAN}" stroke-width="3" opacity="0.95"/>
       <circle cx="320" cy="160" r="70" fill="none" stroke="${CARD_CYAN}" stroke-width="1.4" opacity="0.45"/>
       <image href="${svgEsc(logo)}" x="262" y="102" width="116" height="116" preserveAspectRatio="xMidYMid slice" clip-path="url(#sq-logo-clip)"/>`
    : `<circle cx="320" cy="160" r="62" fill="${CARD_BG}" stroke="${CARD_CYAN}" stroke-width="3" opacity="0.95"/>
       <circle cx="320" cy="160" r="70" fill="none" stroke="${CARD_CYAN}" stroke-width="1.4" opacity="0.45"/>
       <text x="320" y="177" text-anchor="middle" font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900" font-style="italic" font-size="46" letter-spacing="-2" fill="url(#sq-gold-text)">${svgEsc(initials(name))}</text>`;

  const tr = Array.from({ length: 6 }, (_, i) => {
    return `<path d="M ${640 - i * 4} 0 C ${570 - i * 16} ${55 + i * 7}, ${
      540 - i * 20
    } ${90 + i * 11}, ${500 - i * 22} ${128 + i * 14}" stroke="url(#sq-arc-cyan)" stroke-width="1.2" fill="none" opacity="${
      0.52 - i * 0.06
    }"/>`;
  }).join("\n");

  const bl = Array.from({ length: 7 }, (_, i) => {
    return `<path d="M 0 ${800 - i * 8} C ${68 + i * 18} ${756 - i * 12}, ${
      116 + i * 24
    } ${714 - i * 16}, ${164 + i * 26} ${666 - i * 20}" stroke="url(#sq-arc-gold)" stroke-width="1.5" fill="none" opacity="${
      0.85 - i * 0.09
    }"/>`;
  }).join("\n");

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 640 800" width="640" height="800">
<defs>
  <radialGradient id="sq-bg" cx="78%" cy="14%" r="135%">
    <stop offset="0%" stop-color="#0c2c4a"/>
    <stop offset="45%" stop-color="#0a1729"/>
    <stop offset="100%" stop-color="${CARD_BG}"/>
  </radialGradient>
  <linearGradient id="sq-gold-line" x1="0%" y1="0%" x2="100%" y2="0%">
    <stop offset="0%" stop-color="${CARD_GOLD}" stop-opacity="0"/>
    <stop offset="38%" stop-color="${CARD_GOLD}" stop-opacity="0.85"/>
    <stop offset="50%" stop-color="#fff4d2" stop-opacity="1"/>
    <stop offset="62%" stop-color="${CARD_GOLD}" stop-opacity="0.85"/>
    <stop offset="100%" stop-color="${CARD_GOLD}" stop-opacity="0"/>
  </linearGradient>
  <linearGradient id="sq-gold-text" x1="0%" y1="0%" x2="100%" y2="100%">
    <stop offset="0%" stop-color="#fff2cf"/>
    <stop offset="32%" stop-color="${CARD_GOLD}"/>
    <stop offset="62%" stop-color="#b07c1c"/>
    <stop offset="100%" stop-color="#ffd98a"/>
  </linearGradient>
  <linearGradient id="sq-arc-cyan" x1="0%" y1="100%" x2="100%" y2="0%">
    <stop offset="0%" stop-color="#0b3a5e" stop-opacity="0.15"/>
    <stop offset="45%" stop-color="${CARD_CYAN}" stop-opacity="0.45"/>
    <stop offset="100%" stop-color="#9defff" stop-opacity="0.9"/>
  </linearGradient>
  <linearGradient id="sq-arc-gold" x1="0%" y1="100%" x2="100%" y2="0%">
    <stop offset="0%" stop-color="#7a5510" stop-opacity="0.2"/>
    <stop offset="50%" stop-color="${CARD_GOLD}" stop-opacity="0.8"/>
    <stop offset="100%" stop-color="#fff0c4" stop-opacity="1"/>
  </linearGradient>
  <linearGradient id="sq-title" x1="0%" y1="0%" x2="100%" y2="100%">
    <stop offset="0%" stop-color="${CARD_CYAN}"/>
    <stop offset="100%" stop-color="#7ce8ff"/>
  </linearGradient>
  <radialGradient id="sq-cyan-glow">
    <stop offset="0%" stop-color="#bff3ff" stop-opacity="0.9"/>
    <stop offset="40%" stop-color="${CARD_CYAN}" stop-opacity="0.45"/>
    <stop offset="100%" stop-color="${CARD_CYAN}" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="sq-gold-glow">
    <stop offset="0%" stop-color="#fff3d0" stop-opacity="0.95"/>
    <stop offset="35%" stop-color="${CARD_GOLD}" stop-opacity="0.55"/>
    <stop offset="100%" stop-color="${CARD_GOLD}" stop-opacity="0"/>
  </radialGradient>
  <filter id="sq-neon" x="-30%" y="-30%" width="160%" height="160%">
    <feGaussianBlur stdDeviation="10"/>
  </filter>
  <clipPath id="sq-card-clip">
    <rect width="640" height="800" rx="28"/>
  </clipPath>
</defs>

<g clip-path="url(#sq-card-clip)">
  <rect width="640" height="800" rx="28" fill="url(#sq-bg)"/>
  <ellipse cx="520" cy="240" rx="160" ry="190" fill="url(#sq-cyan-glow)" opacity="0.22"/>
  ${tr}
  ${bl}
  <ellipse cx="115" cy="705" rx="72" ry="22" fill="url(#sq-gold-glow)" opacity="0.7" transform="rotate(-32 115 705)"/>
  <ellipse cx="148" cy="672" rx="28" ry="10" fill="url(#sq-gold-glow)" opacity="0.8" transform="rotate(-32 148 672)"/>
  <circle cx="586" cy="116" r="8" fill="url(#sq-cyan-glow)"/><circle cx="586" cy="116" r="2.2" fill="#9defff"/>
  <circle cx="548" cy="176" r="6" fill="url(#sq-cyan-glow)"/><circle cx="548" cy="176" r="1.8" fill="#9defff"/>
</g>

<rect x="10" y="10" width="620" height="780" rx="26" fill="none" stroke="${CARD_CYAN}" stroke-width="9" opacity="0.5" filter="url(#sq-neon)"/>
<rect x="7" y="7" width="626" height="786" rx="26" fill="none" stroke="${CARD_CYAN}" stroke-width="3"/>

<text x="320" y="52" text-anchor="middle" font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900" font-size="18" letter-spacing="3" fill="${CARD_TEXT}">${svgEsc(
    mark.plain,
  )}<tspan fill="${CARD_CYAN}">${svgEsc(mark.accent)}</tspan>${svgEsc(mark.rest)}</text>
<rect x="190" y="66" width="260" height="2.2" fill="url(#sq-gold-line)"/>
<ellipse cx="320" cy="67" rx="46" ry="8" fill="url(#sq-gold-glow)" opacity="0.9"/>

${logoGroup}

<g font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900" text-anchor="middle">
${lines.map((l, i) => `<text x="320" y="${nameYs[i]}" font-size="${nameFontSize}" fill="${CARD_TEXT}">${svgEsc(l)}</text>`).join("\n")}
</g>

<g>
  <rect x="${pillX}" y="346" width="${pillW}" height="42" rx="21" fill="rgba(0,200,240,0.10)" stroke="${CARD_CYAN}" stroke-width="1.6"/>
  <text x="320" y="373" text-anchor="middle" font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900" font-size="18" letter-spacing="3" fill="${CARD_CYAN_LIGHT}">${svgEsc(service)}</text>
</g>

<text x="320" y="424" text-anchor="middle" font-family="Courier New, monospace" font-weight="700" font-size="17" letter-spacing="4.5" fill="${CARD_GOLD}">COUNTER ${svgEsc(code)}</text>

<g>
  <ellipse cx="320" cy="570" rx="150" ry="150" fill="url(#sq-cyan-glow)" opacity="0.28"/>
  <rect x="202" y="452" width="236" height="236" rx="24" fill="none" stroke="${CARD_CYAN}" stroke-width="2" opacity="0.45"/>
  <rect x="210" y="460" width="220" height="220" rx="20" fill="none" stroke="${CARD_CYAN}" stroke-width="5.5" opacity="0.95"/>
  <rect x="216" y="466" width="208" height="208" rx="16" fill="#ffffff"/>
  <rect x="221" y="471" width="198" height="198" rx="12" fill="none" stroke="${CARD_CYAN}" stroke-width="1.8" opacity="0.5"/>
  <image href="${svgEsc(qrUrlFor(qrValue, 520))}" x="230" y="480" width="180" height="180" preserveAspectRatio="xMidYMid meet"/>
</g>

<text x="320" y="732" text-anchor="middle" font-family="Arial Black, Arial, Helvetica, sans-serif" font-weight="900" font-size="30" letter-spacing="2" fill="url(#sq-title)">SCAN TO <tspan fill="${CARD_TEXT}">SIGN IN</tspan></text>
<text x="320" y="762" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="500" font-size="14" fill="rgba(255,255,255,0.88)">Counter staff entrance — enter your password</text>
</svg>`;
}

/** Renders the counter standee as an inline SVG block. */
export default function ShopCounterQr({
  shop,
  qrValue,
  systemTitle,
  className = "",
}: {
  shop: Shop;
  qrValue: string;
  systemTitle: string;
  className?: string;
}) {
  const svg = React.useMemo(
    () => buildShopQrSvg(shop, qrValue, systemTitle),
    [shop, qrValue, systemTitle]
  );
  return (
    <div
      className={className}
      data-testid="shop-counter-standee"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

/** Save the standee artwork as an .svg file. */
export function downloadShopQrSvg(shop: Shop, qrValue: string, systemTitle: string): void {
  const svg = buildShopQrSvg(shop, qrValue, systemTitle);
  const blob = new Blob([svg], { type: "image/svg+xml" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${shop.qr_code || shop.id || "shop"}-counter-standee.svg`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}

/** Open a print window with the standee sized for a counter card. */
export function printShopQrSvg(shop: Shop, qrValue: string, systemTitle: string): void {
  const svg = buildShopQrSvg(shop, qrValue, systemTitle);
  const w = window.open("", "_blank", "width=560,height=760");
  if (!w) return;
  w.opener = null;
  const safeTitle = String(shop.shop_name || "Shop")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  w.document.open();
  w.document.write(
    `<!doctype html><html><head><title>${safeTitle} Counter QR</title><style>` +
      `@page { margin: 14mm; }` +
      `* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }` +
      `body { margin: 0; padding: 32px; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f1f5f9; font-family: 'Inter', Arial, sans-serif; }` +
      `.sheet { width: 380px; max-width: 100%; border-radius: 22px; overflow: hidden; box-shadow: 0 20px 45px rgba(8, 13, 24, 0.35); }` +
      `.sheet svg { width: 100%; height: auto; display: block; }` +
      `@media print { body { background: #fff; padding: 0; min-height: auto; } .sheet { width: 360px; box-shadow: none; } }` +
      `</style></head><body>` +
      `<div class="sheet">${svg}</div>` +
      `</body></html>`
  );
  w.document.close();
  w.focus();
  setTimeout(() => {
    try {
      w.print();
    } catch {
      /* user can print manually */
    }
  }, 800);
}
