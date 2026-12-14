"use client";

import { NextIntlClientProvider } from "next-intl";
import messages from "@app-messages";

/**
 * Client-side intl provider.
 *
 * The catalogue is imported here (build-time locale via the
 * `@app-messages` webpack/turbopack alias) so it ships as a hashed
 * static JS chunk the browser caches, instead of being serialized
 * into every page's RSC payload by the server layout. On the
 * Cloudflare free plan that ~146 KB JSON stringify per page view
 * was a large share of the 10 ms CPU budget, and the async
 * getLocale()/getMessages() calls forced every page to render
 * dynamically instead of prerendering to static HTML.
 */
export function IntlProvider({
  locale,
  children,
}: {
  locale: string;
  children: React.ReactNode;
}) {
  return (
    <NextIntlClientProvider messages={messages} locale={locale}>
      {children}
    </NextIntlClientProvider>
  );
}
