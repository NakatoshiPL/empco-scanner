import { useEffect, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { redirect } from "@remix-run/node";
import { useFetcher, useLoaderData, useNavigate } from "@remix-run/react";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  InlineStack,
  TextField,
  Button,
  Badge,
  IndexTable,
  EmptyState,
  Text,
  Banner,
  Select,
  Divider,
} from "@shopify/polaris";
import { TitleBar, useAppBridge } from "@shopify/app-bridge-react";

import { Prisma } from "@prisma/client";

import { authenticate } from "../shopify.server";
import db from "../db.server";

type ScanStatus = "matched" | "not_found" | "pending" | "error";

const STATUS_BADGE: Record<
  ScanStatus,
  { label: string; tone: "success" | "warning" | "critical" | undefined }
> = {
  matched: { label: "Dopasowano", tone: "success" },
  not_found: { label: "Nie znaleziono", tone: "warning" },
  error: { label: "Błąd", tone: "critical" },
  pending: { label: "Oczekuje", tone: undefined },
};

// Czytelna nazwa partii — własna etykieta albo data utworzenia jako fallback.
function sessionLabel(label: string | null, createdAt: string) {
  if (label && label.trim()) return label;
  return `Partia z ${new Date(createdAt).toLocaleString("pl-PL")}`;
}

// Pojedyncze pole CSV wg RFC 4180: cudzysłowy podwajamy, a pola ze znakami
// specjalnymi (przecinek, cudzysłów, nowa linia) otaczamy cudzysłowami.
function csvField(value: string) {
  const escaped = value.replace(/"/g, '""');
  return /[",\r\n]/.test(value) ? `"${escaped}"` : escaped;
}

function toCsv(rows: string[][]) {
  return rows.map((r) => r.map(csvField).join(",")).join("\r\n");
}

// Wartość do składni wyszukiwarki Shopify. Backslash i cudzysłów escapujemy,
// a całość ujmujemy w cudzysłowy — dzięki temu SKU ze spacją czy znakiem
// specjalnym (np. "ABC-123 XL") nie rozbije zapytania barcode:... OR sku:...
function searchValue(value: string) {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

type AdminApi = Awaited<ReturnType<typeof authenticate.admin>>["admin"];

// Dane wariantu wyszukanego w Shopify, w formie gotowej do zapisu w bazie.
type VariantLookup = {
  status: ScanStatus;
  name: string | null;
  sku: string | null;
  shopifyProductId: string | null;
  shopifyVariantId: string | null;
  systemQuantity: number | null;
  inventoryItemId: string | null;
  locationId: string | null;
};

// Szuka wariantu w Shopify po kodzie kreskowym lub SKU i dociąga stan
// magazynowy (on_hand) z pierwszej lokalizacji — to nasz "stan systemowy" do
// porównania z policzonym. Zwraca "matched" / "not_found" / "error".
async function lookupVariant(
  admin: AdminApi,
  code: string,
): Promise<VariantLookup> {
  const result: VariantLookup = {
    status: "not_found",
    name: null,
    sku: null,
    shopifyProductId: null,
    shopifyVariantId: null,
    systemQuantity: null,
    inventoryItemId: null,
    locationId: null,
  };

  try {
    const response = await admin.graphql(
      `#graphql
      query findVariant($query: String!) {
        productVariants(first: 1, query: $query) {
          edges {
            node {
              id
              sku
              barcode
              product {
                id
                title
              }
              inventoryItem {
                id
                inventoryLevels(first: 1) {
                  edges {
                    node {
                      location {
                        id
                      }
                      quantities(names: ["on_hand"]) {
                        name
                        quantity
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }`,
      {
        variables: {
          // Składnia wyszukiwarki Shopify: dopasowanie po kodzie LUB SKU.
          query: `barcode:${searchValue(code)} OR sku:${searchValue(code)}`,
        },
      },
    );

    const json = await response.json();

    // Błąd na poziomie GraphQL (throttling, brak uprawnień, błąd API) zwraca
    // `errors` i puste `data`. Bez tego sprawdzenia oznaczylibyśmy skan jako
    // "not_found" (pozornie brak produktu), zamiast jako "error".
    const graphqlErrors = (json as { errors?: { message: string }[] })?.errors;
    if (graphqlErrors?.length) {
      throw new Error(graphqlErrors.map((e) => e.message).join("; "));
    }

    const node = json?.data?.productVariants?.edges?.[0]?.node ?? null;

    if (node) {
      result.status = "matched";
      result.name = node.product?.title ?? null;
      result.sku = node.sku ?? null;
      result.shopifyProductId = node.product?.id ?? null;
      result.shopifyVariantId = node.id ?? null;
      result.inventoryItemId = node.inventoryItem?.id ?? null;

      const level = node.inventoryItem?.inventoryLevels?.edges?.[0]?.node;
      if (level) {
        result.locationId = level.location?.id ?? null;
        const onHand = level.quantities?.find(
          (q: { name: string; quantity: number }) => q.name === "on_hand",
        );
        result.systemQuantity = onHand?.quantity ?? null;
      }
    }
  } catch (e) {
    result.status = "error";
  }

  return result;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  const url = new URL(request.url);
  const requestedSessionId = url.searchParams.get("session");

  const sessions = await db.scanSession.findMany({
    where: { shop },
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  // Aktywna = jedyna otwarta partia (utrzymujemy najwyżej jedną otwartą).
  const openSession = sessions.find((s) => s.status === "open") ?? null;

  // Którą partię oglądamy: z parametru URL → aktywna → najnowsza.
  const viewingId =
    (requestedSessionId &&
      sessions.find((s) => s.id === requestedSessionId)?.id) ||
    openSession?.id ||
    sessions[0]?.id ||
    null;
  const viewing = sessions.find((s) => s.id === viewingId) ?? null;

  const scans = viewing
    ? await db.scannedProduct.findMany({
        where: { shop, scanSessionId: viewing.id },
        orderBy: { scannedAt: "desc" },
      })
    : [];

  const totalQuantity = scans.reduce((sum, s) => sum + s.quantity, 0);
  const matchedCount = scans.filter((s) => s.status === "matched").length;
  const notFoundCount = scans.filter((s) => s.status === "not_found").length;

  return {
    sessions: sessions.map((s) => ({
      id: s.id,
      label: s.label,
      status: s.status,
      createdAt: s.createdAt.toISOString(),
    })),
    openSessionId: openSession?.id ?? null,
    viewing: viewing
      ? {
          id: viewing.id,
          label: viewing.label,
          status: viewing.status,
          createdAt: viewing.createdAt.toISOString(),
        }
      : null,
    // Skanować i korygować można tylko w oglądanej, otwartej partii.
    isViewingActive: viewing?.status === "open",
    scans: scans.map((s) => ({
      id: s.id,
      barcode: s.barcode,
      sku: s.sku,
      name: s.name,
      status: s.status as ScanStatus,
      quantity: s.quantity,
      systemQuantity: s.systemQuantity,
      shopifyProductId: s.shopifyProductId,
      canSync: Boolean(s.inventoryItemId && s.locationId),
      syncedAt: s.inventorySyncedAt ? s.inventorySyncedAt.toISOString() : null,
      scannedAt: s.scannedAt.toISOString(),
    })),
    stats: {
      lines: scans.length,
      totalQuantity,
      matchedCount,
      notFoundCount,
      // Ile pozycji da się zapisać do Shopify (dopasowane + dane magazynowe).
      syncableCount: scans.filter(
        (s) => s.status === "matched" && s.inventoryItemId && s.locationId,
      ).length,
    },
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  // --- Zarządzanie partiami ---
  if (intent === "createSession") {
    const label = String(formData.get("label") ?? "").trim() || null;
    // Utrzymujemy najwyżej jedną otwartą partię: zamykamy poprzednie.
    await db.scanSession.updateMany({
      where: { shop, status: "open" },
      data: { status: "closed" },
    });
    const created = await db.scanSession.create({
      data: { shop, label, status: "open" },
    });
    return redirect(`/app/scanner?session=${created.id}`);
  }

  if (intent === "closeSession") {
    const id = String(formData.get("id") ?? "");
    await db.scanSession.updateMany({
      where: { id, shop, status: "open" },
      data: { status: "closed" },
    });
    return redirect(`/app/scanner?session=${id}`);
  }

  // --- Korekty ilości (działają po id, ograniczone do sklepu) ---
  if (intent === "delete") {
    const id = String(formData.get("id") ?? "");
    await db.scannedProduct.deleteMany({ where: { id, shop } });
    return { ok: true, intent: "delete" as const };
  }

  if (intent === "inc") {
    const id = String(formData.get("id") ?? "");
    await db.scannedProduct.updateMany({
      where: { id, shop },
      data: { quantity: { increment: 1 } },
    });
    return { ok: true, intent: "inc" as const };
  }

  if (intent === "dec") {
    const id = String(formData.get("id") ?? "");
    // Korekta "minus jedna sztuka": zmniejszamy ilość, a gdy spadnie do zera,
    // usuwamy cały wiersz (nie trzymamy skanów z ilością 0).
    const current = await db.scannedProduct.findFirst({
      where: { id, shop },
    });
    if (current) {
      if (current.quantity <= 1) {
        await db.scannedProduct.deleteMany({ where: { id, shop } });
      } else {
        await db.scannedProduct.updateMany({
          where: { id, shop },
          data: { quantity: { decrement: 1 } },
        });
      }
    }
    return { ok: true, intent: "dec" as const };
  }

  // --- Zapis policzonych stanów z powrotem do Shopify ---
  if (intent === "syncInventory") {
    const sessionId = String(formData.get("sessionId") ?? "");
    // Synchronizujemy tylko dopasowane pozycje, które mają komplet danych
    // magazynowych (item + lokalizacja).
    const rows = await db.scannedProduct.findMany({
      where: {
        shop,
        scanSessionId: sessionId,
        status: "matched",
        inventoryItemId: { not: null },
        locationId: { not: null },
      },
    });

    if (rows.length === 0) {
      return {
        ok: false,
        intent: "syncInventory" as const,
        synced: 0,
        error: "Brak pozycji z danymi magazynowymi do synchronizacji.",
      };
    }

    const response = await admin.graphql(
      `#graphql
      mutation setInventory($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) {
          inventoryAdjustmentGroup {
            createdAt
            reason
          }
          userErrors {
            field
            message
          }
        }
      }`,
      {
        variables: {
          input: {
            name: "on_hand",
            reason: "correction",
            // Nadpisujemy stan policzonym — bez porównywania z bieżącym.
            ignoreCompareQuantity: true,
            quantities: rows.map((r) => ({
              inventoryItemId: r.inventoryItemId,
              locationId: r.locationId,
              quantity: r.quantity,
            })),
          },
        },
      },
    );

    const json = await response.json();
    const userErrors =
      json?.data?.inventorySetQuantities?.userErrors ?? [];
    if (userErrors.length > 0) {
      return {
        ok: false,
        intent: "syncInventory" as const,
        synced: 0,
        error: userErrors
          .map((e: { message: string }) => e.message)
          .join("; "),
      };
    }

    // Po udanym zapisie: stan systemowy = policzony, oznaczamy czas synchronizacji.
    const now = new Date();
    await Promise.all(
      rows.map((r) =>
        db.scannedProduct.update({
          where: { id: r.id },
          data: { systemQuantity: r.quantity, inventorySyncedAt: now },
        }),
      ),
    );

    return {
      ok: true,
      intent: "syncInventory" as const,
      synced: rows.length,
      error: null,
    };
  }

  // --- Skanowanie ---
  if (intent === "scan") {
    const code = String(formData.get("barcode") ?? "").trim();
    if (!code) {
      return {
        ok: false,
        intent: "scan" as const,
        status: null,
        name: null,
        barcode: null,
        quantity: null,
        error: "Pusty kod.",
      };
    }

    // Skany trafiają do aktywnej (otwartej) partii. Bez niej nie skanujemy.
    const open = await db.scanSession.findFirst({
      where: { shop, status: "open" },
    });
    if (!open) {
      return {
        ok: false,
        intent: "scan" as const,
        status: null,
        name: null,
        barcode: null,
        quantity: null,
        error: "Brak aktywnej partii. Rozpocznij nową partię, aby skanować.",
      };
    }

    // Liczenie sztuk w obrębie partii: jeśli ten kod jest już w tej partii,
    // zwiększamy ilość zamiast tworzyć duplikat. Ten sam kod w innej partii to
    // osobny licznik (klucz dedupowania: scanSessionId + barcode).
    const existing = await db.scannedProduct.findFirst({
      where: { shop, scanSessionId: open.id, barcode: code },
    });
    if (existing) {
      // Już dopasowany — tylko liczymy kolejną sztukę, bez zbędnego odpytywania
      // Shopify.
      if (existing.status === "matched") {
        const updated = await db.scannedProduct.update({
          where: { id: existing.id },
          data: { quantity: { increment: 1 }, scannedAt: new Date() },
        });
        return {
          ok: true,
          intent: "scan" as const,
          status: updated.status as ScanStatus,
          name: updated.name,
          barcode: updated.barcode,
          quantity: updated.quantity,
          error: null,
        };
      }

      // Wcześniej "not_found"/"error" — produkt mógł zostać w międzyczasie
      // dodany do Shopify (albo to był przejściowy błąd API). Ponawiamy
      // dopasowanie. Sztukę liczymy niezależnie od wyniku; gdy się uda,
      // dociągamy dane produktu i podnosimy status na "matched".
      const retry = await lookupVariant(admin, code);
      const updated = await db.scannedProduct.update({
        where: { id: existing.id },
        data: {
          quantity: { increment: 1 },
          scannedAt: new Date(),
          ...(retry.status === "matched"
            ? {
                status: retry.status,
                name: retry.name,
                sku: retry.sku,
                shopifyProductId: retry.shopifyProductId,
                shopifyVariantId: retry.shopifyVariantId,
                systemQuantity: retry.systemQuantity,
                inventoryItemId: retry.inventoryItemId,
                locationId: retry.locationId,
              }
            : {}),
        },
      });
      return {
        ok: true,
        intent: "scan" as const,
        status: updated.status as ScanStatus,
        name: updated.name,
        barcode: updated.barcode,
        quantity: updated.quantity,
        error: null,
      };
    }

    // Nowy kod w tej partii — wyszukujemy wariant w Shopify i zapisujemy.
    const lookup = await lookupVariant(admin, code);

    try {
      const created = await db.scannedProduct.create({
        data: {
          shop,
          scanSessionId: open.id,
          barcode: code,
          sku: lookup.sku,
          name: lookup.name,
          status: lookup.status,
          shopifyProductId: lookup.shopifyProductId,
          shopifyVariantId: lookup.shopifyVariantId,
          systemQuantity: lookup.systemQuantity,
          inventoryItemId: lookup.inventoryItemId,
          locationId: lookup.locationId,
        },
      });

      return {
        ok: true,
        intent: "scan" as const,
        status: lookup.status,
        name: lookup.name,
        barcode: created.barcode,
        quantity: created.quantity,
        error: null,
      };
    } catch (e) {
      // Wyścig: równoległy skan tego samego nowego kodu (szybki skaner) zdążył
      // utworzyć wiersz między naszym sprawdzeniem `existing` a `create`,
      // naruszając @@unique([scanSessionId, barcode]). Zamiast crashować —
      // traktujemy to jak kolejny skan i zwiększamy ilość istniejącego wiersza.
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === "P2002"
      ) {
        const dup = await db.scannedProduct.update({
          where: {
            scanSessionId_barcode: { scanSessionId: open.id, barcode: code },
          },
          data: { quantity: { increment: 1 }, scannedAt: new Date() },
        });
        return {
          ok: true,
          intent: "scan" as const,
          status: dup.status as ScanStatus,
          name: dup.name,
          barcode: dup.barcode,
          quantity: dup.quantity,
          error: null,
        };
      }
      throw e;
    }
  }

  return { ok: false, intent: "unknown" as const, error: "Nieznana akcja." };
};

export default function Scanner() {
  const { sessions, viewing, isViewingActive, scans, stats } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const [barcode, setBarcode] = useState("");
  const [newLabel, setNewLabel] = useState("");

  const isScanning =
    fetcher.state !== "idle" && fetcher.formData?.get("intent") === "scan";

  // Po każdym zapisanym skanie: pokaż toast, wyczyść pole i ustaw kursor z
  // powrotem w polu — dzięki temu sprzętowy skaner może działać seryjnie.
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.intent === "scan") {
      const qty = fetcher.data.quantity;
      const qtySuffix = qty && qty > 1 ? ` (szt: ${qty})` : "";
      if (fetcher.data.status === "matched") {
        shopify.toast.show(`Dopasowano: ${fetcher.data.name ?? ""}${qtySuffix}`);
      } else if (fetcher.data.status === "not_found") {
        shopify.toast.show(`Nie znaleziono produktu${qtySuffix}`, {
          isError: true,
        });
      }
      setBarcode("");
      document.getElementById("scanner-input")?.focus();
    }
  }, [fetcher.state, fetcher.data, shopify]);

  // Wynik zapisu stanów do Shopify.
  useEffect(() => {
    if (
      fetcher.state === "idle" &&
      fetcher.data?.intent === "syncInventory"
    ) {
      if (fetcher.data.ok) {
        shopify.toast.show(
          `Zaktualizowano stany w Shopify: ${fetcher.data.synced} poz.`,
        );
      } else {
        shopify.toast.show(fetcher.data.error ?? "Błąd synchronizacji", {
          isError: true,
        });
      }
    }
  }, [fetcher.state, fetcher.data, shopify]);

  const isSyncing =
    fetcher.state !== "idle" &&
    fetcher.formData?.get("intent") === "syncInventory";

  // Zapis policzonych stanów do Shopify nadpisuje dane w sklepie (operacja
  // trudna do cofnięcia), więc prosimy o potwierdzenie.
  const handleSync = () => {
    if (!viewing) return;
    const confirmed = window.confirm(
      `Zapisać policzone stany (${stats.syncableCount} poz.) do Shopify? ` +
        `Nadpisze to bieżące stany „on_hand" w sklepie.`,
    );
    if (!confirmed) return;
    fetcher.submit(
      { intent: "syncInventory", sessionId: viewing.id },
      { method: "post" },
    );
  };

  const scanError =
    fetcher.data?.intent === "scan" && !fetcher.data.ok
      ? fetcher.data.error
      : null;

  // Eksport oglądanej partii do CSV. Budujemy plik z danych po stronie klienta
  // i pobieramy przez Blob — działa w iframie aplikacji osadzonej Shopify.
  const handleExportCsv = () => {
    if (!viewing) return;
    const header = [
      "Kod kreskowy",
      "SKU",
      "Nazwa",
      "Status",
      "Ilość (policzona)",
      "Stan systemowy",
      "Różnica",
      "Data skanu",
      "Shopify Product ID",
    ];
    const body = scans.map((s) => [
      s.barcode ?? "",
      s.sku ?? "",
      s.name ?? "",
      STATUS_BADGE[s.status].label,
      String(s.quantity),
      s.systemQuantity != null ? String(s.systemQuantity) : "",
      s.systemQuantity != null ? String(s.quantity - s.systemQuantity) : "",
      new Date(s.scannedAt).toLocaleString("pl-PL"),
      s.shopifyProductId ?? "",
    ]);
    // BOM (﻿) sprawia, że Excel poprawnie czyta polskie znaki.
    const csv = "﻿" + toCsv([header, ...body]);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const stamp = sessionLabel(viewing.label, viewing.createdAt)
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase();
    const a = document.createElement("a");
    a.href = url;
    a.download = `partia-${stamp || "skany"}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const sessionOptions = sessions.map((s) => ({
    label: `${sessionLabel(s.label, s.createdAt)}${
      s.status === "open" ? " — aktywna" : ""
    }`,
    value: s.id,
  }));

  return (
    <Page>
      <TitleBar title="Skaner produktów" />
      <BlockStack gap="500">
        <Layout>
          {/* --- Pasek partii roboczej --- */}
          <Layout.Section>
            <Card>
              <BlockStack gap="400">
                <InlineStack align="space-between" blockAlign="center">
                  <Text as="h2" variant="headingMd">
                    Partia robocza
                  </Text>
                  {viewing && (
                    <Badge tone={isViewingActive ? "success" : undefined}>
                      {isViewingActive ? "Aktywna" : "Zamknięta"}
                    </Badge>
                  )}
                </InlineStack>

                {sessions.length > 0 && (
                  <InlineStack gap="300" blockAlign="end" wrap={false}>
                    <div style={{ flex: 1 }}>
                      <Select
                        label="Wybierz partię do podglądu"
                        options={sessionOptions}
                        value={viewing?.id ?? ""}
                        onChange={(value) =>
                          navigate(`/app/scanner?session=${value}`)
                        }
                      />
                    </div>
                    {isViewingActive && viewing && (
                      <fetcher.Form method="post">
                        <input
                          type="hidden"
                          name="intent"
                          value="closeSession"
                        />
                        <input type="hidden" name="id" value={viewing.id} />
                        <Button submit>Zamknij partię</Button>
                      </fetcher.Form>
                    )}
                  </InlineStack>
                )}

                <Divider />

                {/* Nowa partia (zamyka bieżącą otwartą) */}
                <fetcher.Form method="post">
                  <input type="hidden" name="intent" value="createSession" />
                  <InlineStack gap="300" blockAlign="end" wrap={false}>
                    <div style={{ flex: 1 }}>
                      <TextField
                        label="Nazwa nowej partii (opcjonalnie)"
                        name="label"
                        value={newLabel}
                        onChange={setNewLabel}
                        autoComplete="off"
                        placeholder="np. Dostawa 2026-06-04"
                      />
                    </div>
                    <Button submit variant="primary">
                      Rozpocznij nową partię
                    </Button>
                  </InlineStack>
                </fetcher.Form>
                {sessions.some((s) => s.status === "open") && (
                  <Text as="p" variant="bodySm" tone="subdued">
                    Rozpoczęcie nowej partii zamyka obecnie aktywną.
                  </Text>
                )}
              </BlockStack>
            </Card>
          </Layout.Section>

          {/* --- Skanowanie (tylko gdy oglądamy aktywną partię) --- */}
          {isViewingActive && (
            <Layout.Section>
              <Card>
                <BlockStack gap="400">
                  <Text as="h2" variant="headingMd">
                    Zeskanuj kod kreskowy lub SKU
                  </Text>
                  <fetcher.Form method="post">
                    <input type="hidden" name="intent" value="scan" />
                    <InlineStack gap="300" blockAlign="end" wrap={false}>
                      <div style={{ flex: 1 }}>
                        <TextField
                          id="scanner-input"
                          label="Kod kreskowy / SKU"
                          name="barcode"
                          value={barcode}
                          onChange={setBarcode}
                          autoComplete="off"
                          autoFocus
                          placeholder="np. 5901234123457"
                        />
                      </div>
                      <Button submit variant="primary" loading={isScanning}>
                        Skanuj
                      </Button>
                    </InlineStack>
                  </fetcher.Form>

                  {scanError && <Banner tone="warning">{scanError}</Banner>}
                  {fetcher.data?.intent === "scan" &&
                    fetcher.data.status === "not_found" && (
                      <Banner tone="warning">
                        Nie znaleziono produktu dla kodu{" "}
                        <b>{fetcher.data.barcode}</b>. Skan zapisano jako „Nie
                        znaleziono".
                      </Banner>
                    )}
                  {fetcher.data?.intent === "scan" &&
                    fetcher.data.status === "error" && (
                      <Banner tone="critical">
                        Wystąpił błąd podczas wyszukiwania w Shopify. Skan
                        zapisano ze statusem „Błąd".
                      </Banner>
                    )}
                </BlockStack>
              </Card>
            </Layout.Section>
          )}

          {!isViewingActive && viewing && (
            <Layout.Section>
              <Banner tone="info">
                Ta partia jest zamknięta — podgląd tylko do odczytu. Aby
                skanować, rozpocznij nową partię.
              </Banner>
            </Layout.Section>
          )}

          {/* --- Podsumowanie partii --- */}
          {viewing && (
            <Layout.Section variant="oneThird">
              <Card>
                <BlockStack gap="200">
                  <Text as="h2" variant="headingMd">
                    Podsumowanie partii
                  </Text>
                  <InlineStack align="space-between">
                    <Text as="span" variant="bodyMd">
                      Pozycje (różne kody)
                    </Text>
                    <Text as="span" variant="bodyMd" fontWeight="bold">
                      {String(stats.lines)}
                    </Text>
                  </InlineStack>
                  <InlineStack align="space-between">
                    <Text as="span" variant="bodyMd">
                      Łącznie sztuk
                    </Text>
                    <Text as="span" variant="bodyMd" fontWeight="bold">
                      {String(stats.totalQuantity)}
                    </Text>
                  </InlineStack>
                  <InlineStack align="space-between">
                    <Text as="span" variant="bodyMd">
                      Dopasowane
                    </Text>
                    <Badge tone="success">{String(stats.matchedCount)}</Badge>
                  </InlineStack>
                  <InlineStack align="space-between">
                    <Text as="span" variant="bodyMd">
                      Nieznalezione
                    </Text>
                    <Badge tone="warning">{String(stats.notFoundCount)}</Badge>
                  </InlineStack>
                  <InlineStack align="space-between">
                    <Text as="span" variant="bodyMd">
                      Do zapisania w Shopify
                    </Text>
                    <Text as="span" variant="bodyMd" fontWeight="bold">
                      {String(stats.syncableCount)}
                    </Text>
                  </InlineStack>
                  <Divider />
                  <Button
                    variant="primary"
                    onClick={handleSync}
                    disabled={stats.syncableCount === 0}
                    loading={isSyncing}
                    fullWidth
                  >
                    Zaktualizuj stany w Shopify
                  </Button>
                  <Button
                    onClick={handleExportCsv}
                    disabled={scans.length === 0}
                    fullWidth
                  >
                    Eksportuj CSV
                  </Button>
                </BlockStack>
              </Card>
            </Layout.Section>
          )}

          {/* --- Lista skanów partii --- */}
          <Layout.Section>
            <Card padding="0">
              {!viewing ? (
                <EmptyState
                  heading="Rozpocznij pierwszą partię"
                  image="https://cdn.shopify.com/s/files/1/0262/4071/2726/files/emptystate-files.png"
                >
                  <p>
                    Utwórz partię roboczą powyżej (np. „Dostawa" lub
                    „Inwentaryzacja"), aby zacząć skanowanie.
                  </p>
                </EmptyState>
              ) : scans.length === 0 ? (
                <EmptyState
                  heading="Brak skanów w tej partii"
                  image="https://cdn.shopify.com/s/files/1/0262/4071/2726/files/emptystate-files.png"
                >
                  <p>Zeskanuj pierwszy produkt, aby zobaczyć go na liście.</p>
                </EmptyState>
              ) : (
                <IndexTable
                  resourceName={{ singular: "skan", plural: "skany" }}
                  itemCount={scans.length}
                  selectable={false}
                  headings={[
                    { title: "Kod / SKU" },
                    { title: "Produkt" },
                    { title: "Status" },
                    { title: "Ilość" },
                    { title: "System" },
                    { title: "Różnica" },
                    { title: "Data skanu" },
                    { title: "" },
                  ]}
                >
                  {scans.map((scan, index) => {
                    const badge = STATUS_BADGE[scan.status];
                    return (
                      <IndexTable.Row
                        id={scan.id}
                        key={scan.id}
                        position={index}
                      >
                        <IndexTable.Cell>
                          <Text as="span" fontWeight="semibold">
                            {scan.barcode ?? scan.sku ?? "—"}
                          </Text>
                        </IndexTable.Cell>
                        <IndexTable.Cell>{scan.name ?? "—"}</IndexTable.Cell>
                        <IndexTable.Cell>
                          <Badge tone={badge.tone}>{badge.label}</Badge>
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          {isViewingActive ? (
                            <InlineStack
                              gap="200"
                              blockAlign="center"
                              wrap={false}
                            >
                              <fetcher.Form method="post">
                                <input
                                  type="hidden"
                                  name="intent"
                                  value="dec"
                                />
                                <input
                                  type="hidden"
                                  name="id"
                                  value={scan.id}
                                />
                                <Button
                                  submit
                                  size="micro"
                                  accessibilityLabel="Odejmij jedną sztukę"
                                >
                                  −
                                </Button>
                              </fetcher.Form>
                              <Text as="span" fontWeight="semibold">
                                {String(scan.quantity)}
                              </Text>
                              <fetcher.Form method="post">
                                <input
                                  type="hidden"
                                  name="intent"
                                  value="inc"
                                />
                                <input
                                  type="hidden"
                                  name="id"
                                  value={scan.id}
                                />
                                <Button
                                  submit
                                  size="micro"
                                  accessibilityLabel="Dodaj jedną sztukę"
                                >
                                  +
                                </Button>
                              </fetcher.Form>
                            </InlineStack>
                          ) : (
                            <Text as="span" fontWeight="semibold">
                              {String(scan.quantity)}
                            </Text>
                          )}
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          {scan.systemQuantity != null
                            ? String(scan.systemQuantity)
                            : "—"}
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          {scan.syncedAt ? (
                            <Badge tone="success">Zapisano</Badge>
                          ) : scan.systemQuantity != null ? (
                            (() => {
                              const delta =
                                scan.quantity - scan.systemQuantity;
                              if (delta === 0) {
                                return (
                                  <Text as="span" tone="subdued">
                                    0
                                  </Text>
                                );
                              }
                              // Niedobór (mniej niż w systemie) = czerwony,
                              // nadwyżka = niebieski. Pokazujemy znak.
                              return (
                                <Badge tone={delta < 0 ? "critical" : "info"}>
                                  {`${delta > 0 ? "+" : ""}${delta}`}
                                </Badge>
                              );
                            })()
                          ) : (
                            "—"
                          )}
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          {new Date(scan.scannedAt).toLocaleString("pl-PL")}
                        </IndexTable.Cell>
                        <IndexTable.Cell>
                          {isViewingActive && (
                            <fetcher.Form method="post">
                              <input
                                type="hidden"
                                name="intent"
                                value="delete"
                              />
                              <input type="hidden" name="id" value={scan.id} />
                              <Button submit variant="plain" tone="critical">
                                Usuń
                              </Button>
                            </fetcher.Form>
                          )}
                        </IndexTable.Cell>
                      </IndexTable.Row>
                    );
                  })}
                </IndexTable>
              )}
            </Card>
          </Layout.Section>
        </Layout>
      </BlockStack>
    </Page>
  );
}
