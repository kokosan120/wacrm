// Static SVG favicon — same violet chat mark as before, but without
// next/og. @vercel/og added ~700 KiB (gzip) to the Worker bundle,
// which pushed it over Cloudflare's free-plan 3 MiB limit.
export const size = { width: 32, height: 32 };
export const contentType = "image/svg+xml";

export default function Icon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#7c3aed"/><g transform="translate(6 6) scale(0.8333)"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" fill="none" stroke="#ffffff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></g></svg>`;
  return new Response(svg, {
    headers: { "Content-Type": "image/svg+xml" },
  });
}
