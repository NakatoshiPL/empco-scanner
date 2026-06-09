-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "isOnline" BOOLEAN NOT NULL DEFAULT false,
    "scope" TEXT,
    "expires" TIMESTAMP(3),
    "accessToken" TEXT NOT NULL,
    "userId" BIGINT,
    "firstName" TEXT,
    "lastName" TEXT,
    "email" TEXT,
    "accountOwner" BOOLEAN NOT NULL DEFAULT false,
    "locale" TEXT,
    "collaborator" BOOLEAN DEFAULT false,
    "emailVerified" BOOLEAN DEFAULT false,
    "refreshToken" TEXT,
    "refreshTokenExpires" TIMESTAMP(3),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScanSession" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "label" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScanSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScannedProduct" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "barcode" TEXT,
    "sku" TEXT,
    "name" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "shopifyProductId" TEXT,
    "shopifyVariantId" TEXT,
    "systemQuantity" INTEGER,
    "inventoryItemId" TEXT,
    "locationId" TEXT,
    "inventorySyncedAt" TIMESTAMP(3),
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "scanSessionId" TEXT,

    CONSTRAINT "ScannedProduct_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ScanSession_shop_idx" ON "ScanSession"("shop");

-- CreateIndex
CREATE INDEX "ScannedProduct_shop_idx" ON "ScannedProduct"("shop");

-- CreateIndex
CREATE INDEX "ScannedProduct_shop_barcode_idx" ON "ScannedProduct"("shop", "barcode");

-- CreateIndex
CREATE INDEX "ScannedProduct_shop_status_idx" ON "ScannedProduct"("shop", "status");

-- CreateIndex
CREATE INDEX "ScannedProduct_scanSessionId_idx" ON "ScannedProduct"("scanSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "ScannedProduct_scanSessionId_barcode_key" ON "ScannedProduct"("scanSessionId", "barcode");

-- AddForeignKey
ALTER TABLE "ScannedProduct" ADD CONSTRAINT "ScannedProduct_scanSessionId_fkey" FOREIGN KEY ("scanSessionId") REFERENCES "ScanSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;
