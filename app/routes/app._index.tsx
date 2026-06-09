import type { LoaderFunctionArgs } from "@remix-run/node";

import { authenticate } from "../shopify.server";

// Aplikacja nie ma osobnego ekranu startowego — jej jedyną funkcją jest skaner
// produktów, więc wejście na /app od razu kierujemy do /app/scanner.
// Używamy helpera `redirect` z authenticate.admin (nie z @remix-run/node), bo
// tylko on poprawnie przekierowuje wewnątrz iframe aplikacji osadzonej Shopify.
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { redirect } = await authenticate.admin(request);
  return redirect("/app/scanner");
};
