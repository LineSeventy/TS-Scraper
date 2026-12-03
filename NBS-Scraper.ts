import "dotenv/config";
import dns from "node:dns";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import { createClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

dns.setDefaultResultOrder("ipv4first");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in the environment. Check your .env file.",
  );
}

console.log(`[config] Using Supabase project: ${SUPABASE_URL}`);

const SUPABASE_FETCH_RETRIES = 4;
const SUPABASE_FETCH_DELAY_MS = 2000;

function describeError(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string } };
  const code = e?.cause?.code ? ` [${e.cause.code}]` : "";
  return `${e?.message ?? String(err)}${code}`;
}

async function fetchWithRetry(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  const maxAttempts = SUPABASE_FETCH_RETRIES + 1;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(input, init);
      const retryable = res.status === 429 || res.status >= 502;
      if (!retryable || attempt === maxAttempts) return res;
      console.warn(
        `[supabase-fetch] HTTP ${res.status} (attempt ${attempt}/${maxAttempts}), retrying...`,
      );
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) throw err;
      console.warn(
        `[supabase-fetch] network error (attempt ${attempt}/${maxAttempts}): ${describeError(err)}`,
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, SUPABASE_FETCH_DELAY_MS * attempt),
    );
  }
  throw lastErr;
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  global: { fetch: fetchWithRetry },
});

const SITE_ORIGIN = "https://nationalbookstore.com";
const COLLECTION_HANDLE = process.env.NBS_COLLECTION || "manga";
const START_URL = `${SITE_ORIGIN}/collections/${COLLECTION_HANDLE}`;

const HEADLESS = process.env.HEADLESS === "true";
const NAV_TIMEOUT_MS = 60000;
const PRODUCTS_READY_TIMEOUT_MS = 30000;
const DESCRIPTION_CONCURRENCY =
  Number(process.env.DESCRIPTION_CONCURRENCY) || 4;
const UPSERT_BATCH_SIZE = 200;

// --- Database (unified BookData + price_history) ----------------------------
// `source` is what tells the two sites apart inside BookData.
const SOURCE = "National Bookstore";
const CURRENCY = "PHP"; // matches priceCurrency in the product page's ld+json
const BOOKS_TABLE = process.env.SUPABASE_BOOKS_TABLE || "BookData";
const HISTORY_TABLE = process.env.SUPABASE_HISTORY_TABLE || "price_history";
const CONFLICT_COLUMN = "href"; // must be backed by a unique constraint on BookData
const EXISTING_LOOKUP_CHUNK_SIZE = 40; // keeps the .in("href", ...) URL short
// false: add a price_history row only for new books and when price/stock changes.
// true: add one every run (set HISTORY_EVERY_RUN=true for a one-off baseline).
const RECORD_HISTORY_EVERY_RUN = process.env.HISTORY_EVERY_RUN === "true";
// After a clean run, mark books that disappeared from the site as is_active = false.
const DEACTIVATE_MISSING = process.env.DEACTIVATE_MISSING !== "false";
const DEACTIVATE_MAX_FRACTION = 0.5;

const PRODUCT_READY_SELECTOR = ".product-grid a.product-card__link[href]";

const SUPABASE_IMAGE_BUCKET =
  process.env.SUPABASE_IMAGE_BUCKET || "product-images";
const DOWNLOAD_IMAGES = true;
const IMAGE_DOWNLOAD_CONCURRENCY = 4;
const IMAGE_FETCH_TIMEOUT_MS = 30000;
const IMAGE_TARGET_WIDTH = 1600;

const SLOW_SCROLL = process.env.SLOW_SCROLL !== "false";
const SCROLL_STEP_PX = Number(process.env.SCROLL_STEP_PX) || 400;
const SCROLL_STEP_DELAY_MS = Number(process.env.SCROLL_STEP_DELAY_MS) || 250;
const SCROLL_MAX_STEPS = 40;
const SCROLL_MAX_MS = 15000;

const CSV_BACKUP_DIR = process.cwd();
const CSV_HEADER =
  "href,image_url,stored_image_url,title,author,price,isbn,out_of_stock,description";

const MAX_RUNTIME_MS = 60 * 60 * 1000;
let activeBrowser: Browser | null = null;
let detailFailureCount = 0;

console.log(
  `[watchdog] Program will force-quit after ${MAX_RUNTIME_MS / 60000} minutes if it hasn't finished by then.`,
);

const runtimeWatchdog = setTimeout(async () => {
  console.error(
    `[watchdog] ${MAX_RUNTIME_MS / 60000}-minute runtime limit reached — forcing shutdown.`,
  );
  try {
    await activeBrowser?.close();
  } catch (err) {
    console.warn(
      `[watchdog] error while closing browser during forced shutdown: ${(err as Error).message}`,
    );
  } finally {
    process.exit(1);
  }
}, MAX_RUNTIME_MS);

interface ScrapedProduct {
  href: string;
  image_url: string;
  stored_image_url: string;
  title: string;
  author: string;
  price: string;
  isbn: string;
  out_of_stock: boolean;
  description: string;
}

type ProductSummary = Omit<ScrapedProduct, "description" | "stored_image_url">;
type ProductWithDescription = Omit<ScrapedProduct, "stored_image_url">;

interface RawCard extends ProductSummary {
  hasHref: boolean;
}

function isBrowserClosedError(err: unknown): boolean {
  return /has been closed|Target closed|browser has been closed|Browser closed/i.test(
    (err as Error)?.message ?? "",
  );
}

async function withRetry<T>(
  fn: () => Promise<T>,
  {
    retries = 2,
    delayMs = 1000,
    label = "operation",
  }: { retries?: number; delayMs?: number; label?: string } = {},
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isBrowserClosedError(err)) throw err;
      if (attempt < retries) {
        console.warn(
          `[retry] ${label} failed (attempt ${attempt + 1}/${retries + 1}): ${describeError(err)}`,
        );
        await new Promise((resolve) =>
          setTimeout(resolve, delayMs * (attempt + 1)),
        );
      }
    }
  }
  throw lastErr;
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function runLoop(): Promise<void> {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  }

  const loops = Array.from({ length: Math.min(limit, items.length) }, () =>
    runLoop(),
  );
  await Promise.all(loops);
  return results;
}


function absoluteUrl(maybeRelative: string): string {
  if (!maybeRelative) return "";
  if (maybeRelative.startsWith("//")) return `https:${maybeRelative}`;
  try {
    return new URL(maybeRelative, SITE_ORIGIN).toString();
  } catch {
    return maybeRelative;
  }
}

function stripVariantParam(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.delete("variant");
    return u.toString();
  } catch {
    return url;
  }
}

function withPageParam(baseUrl: string, pageNum: number): string {
  const u = new URL(baseUrl);
  u.searchParams.set("page", String(pageNum));
  return u.toString();
}

function upsizeShopifyImage(url: string, width: number): string {
  if (!url) return url;
  try {
    const u = new URL(url);
    u.searchParams.set("width", String(width));
    return u.toString();
  } catch {
    return url;
  }
}

function normalizePrice(raw: string | number | undefined): string {
  const n = Number(String(raw ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n.toFixed(2) : "";
}


async function waitForRealProducts(page: Page, timeout: number): Promise<void> {
  await page.waitForSelector(PRODUCT_READY_SELECTOR, { timeout });
}

async function loadCollectionPage(page: Page, pageNum: number): Promise<void> {
  await withRetry(
    async () => {
      await page.goto(withPageParam(START_URL, pageNum), {
        waitUntil: "domcontentloaded",
        timeout: NAV_TIMEOUT_MS,
      });
      await waitForRealProducts(page, PRODUCTS_READY_TIMEOUT_MS);
    },
    { retries: 2, delayMs: 3000, label: `collection page ${pageNum} load` },
  );
}

async function getMaxPage(page: Page): Promise<number> {
  const attr = await page
    .locator(".product-grid")
    .first()
    .getAttribute("data-last-page", { timeout: 5000 })
    .catch(() => null);
  const fromAttr = attr ? parseInt(attr, 10) : NaN;
  if (!Number.isNaN(fromAttr) && fromAttr > 0) return fromAttr;

  const pageNumbers = await page.$$eval(".pagination__link--page", (items) =>
    items
      .map((el) => parseInt((el.textContent || "").trim(), 10))
      .filter((n) => !Number.isNaN(n)),
  );
  return pageNumbers.length ? Math.max(...pageNumbers) : 1;
}

async function scrapeVisibleProducts(page: Page): Promise<RawCard[]> {
  return page.$$eval(
    ".product-grid li.product-grid__item",
    (cards) => {
      return cards.map((card) => {
        const link = card.querySelector(
          "a.product-card__link",
        ) as HTMLAnchorElement | null;
        const rawHref = link?.getAttribute("href") ?? "";

        const hiddenTitle =
          link?.querySelector(".visually-hidden")?.textContent?.trim() ?? "";
        const headingTitle =
          card
            .querySelector(".product-grid-view-zoom-out--details h3")
            ?.textContent?.trim() ?? "";
        const title = hiddenTitle || headingTitle;

        const featuredMedia =
          card
            .querySelector("[data-featured-media-url]")
            ?.getAttribute("data-featured-media-url") ?? "";
        const imgSrc =
          card.querySelector("img.product-media__image")?.getAttribute("src") ??
          "";
        const imageUrl = featuredMedia || imgSrc;

        const author =
          card
            .querySelector(".group-block-content rte-formatter p")
            ?.textContent?.trim() ?? "";

        const price =
          card.querySelector("product-price .price")?.textContent?.trim() ?? "";

        const badgeText =
          card
            .querySelector(".product-badges__badge")
            ?.textContent?.trim()
            .toLowerCase() ?? "";
        const disabledInput = card.querySelector('input[name="id"][disabled]');
        const outOfStock = badgeText.includes("sold out") || !!disabledInput;

        return {
          href: rawHref,
          image_url: imageUrl,
          title,
          author,
          price,
          isbn: "",
          out_of_stock: outOfStock,
          hasHref: !!rawHref,
        };
      });
    },
  );
}

async function scrapeCurrentPage(page: Page): Promise<ProductSummary[]> {
  const rawCards = await scrapeVisibleProducts(page);

  const seen = new Set<string>();
  const results: ProductSummary[] = [];
  for (const card of rawCards) {
    if (!card.hasHref) continue;
    const key = stripVariantParam(absoluteUrl(card.href));
    if (seen.has(key)) continue;
    seen.add(key);
    const { hasHref, ...rest } = card;
    results.push({
      ...rest,
      href: key,
      price: normalizePrice(rest.price),
      image_url: upsizeShopifyImage(
        absoluteUrl(rest.image_url),
        IMAGE_TARGET_WIDTH,
      ),
    });
  }

  if (results.length === 0 && rawCards.length > 0) {
    console.warn(
      "[scrape] found product cards but none had a usable href — check PRODUCT_READY_SELECTOR/markup.",
    );
  }

  return results;
}


interface ProductLdJson {
  description?: string;
  sku?: string;
  gtin?: string;
  image?: string;
  name?: string;
  offers?: {
    price?: string;
    priceCurrency?: string;
    availability?: string;
    url?: string;
  };
}

async function extractProductLdJson(
  productPage: Page,
): Promise<ProductLdJson | null> {
  const scripts = await productPage.$$eval(
    'script[type="application/ld+json"]',
    (nodes) => nodes.map((n) => n.textContent || ""),
  );

  for (const raw of scripts) {
    try {
      const parsed = JSON.parse(raw);
      const candidates = Array.isArray(parsed) ? parsed : [parsed];
      const product = candidates.find((c) => c && c["@type"] === "Product");
      if (product) return product as ProductLdJson;
    } catch {
    }
  }
  return null;
}

async function slowScroll(page: Page): Promise<void> {
  if (!SLOW_SCROLL) return;
  try {
    const startedAt = Date.now();
    for (let step = 0; step < SCROLL_MAX_STEPS; step++) {
      if (Date.now() - startedAt > SCROLL_MAX_MS) break;

      const atBottom = await page.evaluate((dy) => {
        window.scrollBy(0, dy);
        return (
          window.scrollY + window.innerHeight >=
          document.documentElement.scrollHeight - 2
        );
      }, SCROLL_STEP_PX);

      if (atBottom) break;
      await page.waitForTimeout(SCROLL_STEP_DELAY_MS + Math.random() * 100);
    }
  } catch (err) {
    if (isBrowserClosedError(err)) throw err;
    console.warn(`[scroll] skipped: ${(err as Error).message}`);
  }
}

async function scrapeProductDetail(
  context: BrowserContext,
  href: string,
): Promise<Partial<ProductWithDescription> | null> {
  let productPage: Page;
  try {
    productPage = await context.newPage();
  } catch (err) {
    console.error(`Failed on ${href}:`, (err as Error).message);
    return null;
  }

  try {
    return await withRetry(
      async () => {
        await productPage.goto(href, {
          waitUntil: "domcontentloaded",
          timeout: NAV_TIMEOUT_MS,
        });

        const ld = await extractProductLdJson(productPage);

        const patch: Partial<ProductWithDescription> = {
          description: (ld?.description ?? "").trim(),
          isbn: (ld?.gtin ?? ld?.sku ?? "").trim(),
        };

        if (ld?.offers?.price) {
          const price = normalizePrice(ld.offers.price);
          if (price) patch.price = price;
        }
        if (ld?.offers?.availability) {
          patch.out_of_stock = /outofstock/i.test(ld.offers.availability);
        }
        if (ld?.image) {
          patch.image_url = upsizeShopifyImage(
            absoluteUrl(ld.image),
            IMAGE_TARGET_WIDTH,
          );
        }

        const authorEl = await productPage.$(".product__author");
        const authorRaw = authorEl
          ? ((await authorEl.textContent()) ?? "")
          : "";
        const author = authorRaw
          .replace(/\u00a0/g, " ")
          .replace(/^\s*by\s+/i, "")
          .trim();
        if (author) patch.author = author;

        await slowScroll(productPage);

        return patch;
      },
      { retries: 2, delayMs: 1000, label: `product detail fetch (${href})` },
    );
  } catch (err) {
    console.error(`Failed on ${href}:`, (err as Error).message);
    return null;
  } finally {
    await productPage.close().catch(() => {});
  }
}

async function enrichWithDescriptions(
  context: BrowserContext,
  products: ProductSummary[],
): Promise<{ products: ProductWithDescription[]; failedHrefs: Set<string> }> {
  const failedHrefs = new Set<string>();

  const enriched = await runWithConcurrency(
    products,
    DESCRIPTION_CONCURRENCY,
    async (product): Promise<ProductWithDescription> => {
      if (!product.href) return { ...product, description: "" };

      const patch = await scrapeProductDetail(context, product.href);
      if (!patch) {
        failedHrefs.add(product.href);
        return { ...product, description: "" };
      }

      return {
        href: product.href,
        title: product.title,
        image_url: patch.image_url ?? product.image_url,
        author: patch.author ?? product.author,
        price: patch.price ?? product.price,
        isbn: patch.isbn ?? product.isbn,
        out_of_stock: patch.out_of_stock ?? product.out_of_stock,
        description: patch.description ?? "",
      };
    },
  );

  return { products: enriched, failedHrefs };
}


async function ensureBucketExists(bucket: string): Promise<void> {
  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) {
    console.warn(
      `[storage] could not list buckets, skipping auto-create: ${error.message}`,
    );
    return;
  }
  if (buckets?.some((b) => b.name === bucket)) {
    console.log(`[storage] using existing bucket "${bucket}".`);
    return;
  }
  const { error: createError } = await supabase.storage.createBucket(bucket, {
    public: true,
  });
  if (createError) {
    console.warn(
      `[storage] could not create bucket "${bucket}": ${createError.message}`,
    );
  } else {
    console.log(`[storage] created public bucket "${bucket}".`);
  }
}

function extensionFromContentType(
  contentType: string | null,
  fallbackUrl: string,
): string {
  if (contentType) {
    if (contentType.includes("jpeg") || contentType.includes("jpg"))
      return "jpg";
    if (contentType.includes("png")) return "png";
    if (contentType.includes("webp")) return "webp";
    if (contentType.includes("gif")) return "gif";
  }
  const match = fallbackUrl.match(/\.([a-zA-Z0-9]+)(?:\?.*)?$/);
  return match ? match[1].toLowerCase() : "jpg";
}

function storagePathFor(href: string, ext: string): string {
  const hash = createHash("sha1").update(href).digest("hex");
  return `${hash}.${ext}`;
}

async function downloadAndStoreImage(
  product: ProductWithDescription,
): Promise<ScrapedProduct> {
  if (!DOWNLOAD_IMAGES || !product.image_url) {
    return { ...product, stored_image_url: "" };
  }

  try {
    const response = await withRetry(
      async () => {
        const res = await fetch(product.image_url, {
          signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
        });
        if (res.status === 429 || res.status >= 500)
          throw new Error(`HTTP ${res.status}`);
        return res;
      },
      {
        retries: 2,
        delayMs: 1000,
        label: `image download (${product.image_url})`,
      },
    );

    if (!response.ok) {
      console.warn(
        `[image] ${response.status} ${response.statusText} for ${product.image_url}`,
      );
      return { ...product, stored_image_url: "" };
    }

    const contentType = response.headers.get("content-type");
    const ext = extensionFromContentType(contentType, product.image_url);
    const storagePath = storagePathFor(product.href, ext);
    const buffer = Buffer.from(await response.arrayBuffer());

    const { error: uploadError } = await supabase.storage
      .from(SUPABASE_IMAGE_BUCKET)
      .upload(storagePath, buffer, {
        contentType:
          contentType ?? (ext === "jpg" ? "image/jpeg" : `image/${ext}`),
        upsert: true,
      });

    if (uploadError) {
      console.warn(
        `[image] upload failed for ${product.href}: ${uploadError.message}`,
      );
      return { ...product, stored_image_url: "" };
    }

    const { data: publicUrlData } = supabase.storage
      .from(SUPABASE_IMAGE_BUCKET)
      .getPublicUrl(storagePath);
    return { ...product, stored_image_url: publicUrlData.publicUrl };
  } catch (err) {
    console.warn(`[image] failed for ${product.href}: ${describeError(err)}`);
    return { ...product, stored_image_url: "" };
  }
}

async function downloadAndStoreImages(
  products: ProductWithDescription[],
): Promise<ScrapedProduct[]> {
  return runWithConcurrency(
    products,
    IMAGE_DOWNLOAD_CONCURRENCY,
    downloadAndStoreImage,
  );
}


// ---------------------------------------------------------------------------
// Persistence: BookData (one row per product) + price_history (change log)
// ---------------------------------------------------------------------------

interface BookRow {
  source: string;
  href: string;
  isbn: string;
  title: string;
  author: string;
  description: string;
  currency: string;
  price: number | null;
  previous_price: number | null;
  out_of_stock: boolean;
  is_active: boolean;
  image_url: string;
  stored_image_url: string | null;
  price_changed_at: string | null;
  last_seen_at: string;
  updated_at: string;
  inserted_at?: string;
}

interface ExistingBook {
  id: number;
  href: string;
  isbn: string | null;
  price: number | string | null;
  previous_price: number | string | null;
  price_changed_at: string | null;
  out_of_stock: boolean | null;
  stored_image_url: string | null;
}

interface PlannedBook {
  row: BookRow;
  isNew: boolean;
  recordHistory: boolean;
}

interface PriceHistoryRow {
  book_id: number;
  price: number;
  out_of_stock: boolean;
  recorded_at: string;
}

function toNumberOrNull(
  value: string | number | null | undefined,
): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function formatSupabaseError(error: {
  message: string;
  code?: string;
  details?: string;
  hint?: string;
}): string {
  return `${error.message}${error.code ? ` (code ${error.code})` : ""}${
    error.details ? ` | details: ${error.details}` : ""
  }${error.hint ? ` | hint: ${error.hint}` : ""}`;
}

function dedupeByHref(products: ScrapedProduct[]): ScrapedProduct[] {
  const seen = new Map<string, ScrapedProduct>();
  let skipped = 0;

  for (const p of products) {
    if (!p.href) {
      skipped++;
      continue;
    }
    seen.set(p.href, p);
  }

  if (skipped) {
    console.warn(`[dedupe] skipped ${skipped} product(s) with no href.`);
  }
  const collapsed = products.length - skipped - seen.size;
  if (collapsed > 0) {
    console.warn(`[dedupe] collapsed ${collapsed} duplicate href(s).`);
  }

  return [...seen.values()];
}

/** Looks up the current BookData rows for these hrefs so we can compare prices. */
async function fetchExistingBooks(
  hrefs: string[],
): Promise<Map<string, ExistingBook>> {
  const existing = new Map<string, ExistingBook>();

  for (const hrefChunk of chunk(hrefs, EXISTING_LOOKUP_CHUNK_SIZE)) {
    const data = await withRetry(
      async () => {
        const { data, error } = await supabase
          .from(BOOKS_TABLE)
          .select(
            "id, href, isbn, price, previous_price, price_changed_at, out_of_stock, stored_image_url",
          )
          .in("href", hrefChunk);
        if (error) throw new Error(formatSupabaseError(error));
        return data;
      },
      {
        retries: 2,
        delayMs: 3000,
        label: `supabase existing-book lookup (${hrefChunk.length} href(s))`,
      },
    );
    for (const row of (data ?? []) as ExistingBook[]) {
      existing.set(row.href, row);
    }
  }

  return existing;
}

/**
 * Turns scraped products into BookData rows, filling every column:
 *  - price / previous_price / price_changed_at are driven by comparing against the stored row
 *  - last_seen_at / updated_at / is_active are refreshed because we just saw the product
 *  - stored_image_url, isbn fall back to the stored value when this run has none
 */
function planBookRows(
  products: ScrapedProduct[],
  existing: Map<string, ExistingBook>,
  now: string,
): PlannedBook[] {
  return products.map((p) => {
    const prev = existing.get(p.href);
    const scrapedPrice = toNumberOrNull(p.price);
    const prevPrice = toNumberOrNull(prev?.price);
    const price = scrapedPrice ?? prevPrice;

    const priceChanged =
      !!prev &&
      scrapedPrice !== null &&
      prevPrice !== null &&
      Math.abs(scrapedPrice - prevPrice) >= 0.005;
    const firstPriceSeen = !!prev && prevPrice === null && scrapedPrice !== null;
    const stockChanged = !!prev && prev.out_of_stock !== p.out_of_stock;

    const row: BookRow = {
      source: SOURCE,
      href: p.href,
      isbn: p.isbn || prev?.isbn || "",
      title: p.title,
      author: p.author,
      description: p.description,
      currency: CURRENCY,
      price,
      previous_price: priceChanged
        ? prevPrice
        : toNumberOrNull(prev?.previous_price),
      out_of_stock: p.out_of_stock,
      is_active: true,
      image_url: p.image_url,
      stored_image_url: p.stored_image_url || prev?.stored_image_url || null,
      price_changed_at: priceChanged ? now : (prev?.price_changed_at ?? null),
      last_seen_at: now,
      updated_at: now,
    };
    if (!prev) row.inserted_at = now;

    return {
      row,
      isNew: !prev,
      recordHistory:
        RECORD_HISTORY_EVERY_RUN ||
        !prev ||
        priceChanged ||
        firstPriceSeen ||
        stockChanged,
    };
  });
}

async function upsertBookRows(
  rows: BookRow[],
  label: string,
): Promise<Map<string, number>> {
  const idByHref = new Map<string, number>();

  for (const [index, batch] of chunk(rows, UPSERT_BATCH_SIZE).entries()) {
    try {
      const data = await withRetry(
        async () => {
          const { data, error } = await supabase
            .from(BOOKS_TABLE)
            .upsert(batch, { onConflict: CONFLICT_COLUMN })
            .select("id, href");
          if (error) throw new Error(formatSupabaseError(error));
          return data;
        },
        {
          retries: 2,
          delayMs: 3000,
          label: `supabase upsert (${label}, batch ${index + 1})`,
        },
      );
      for (const row of (data ?? []) as { id: number; href: string }[]) {
        idByHref.set(row.href, row.id);
      }
    } catch (err) {
      console.error(
        `[supabase] upsert FAILED (${label}, batch ${index + 1}, ${batch.length} rows): ${describeError(err)}`,
      );
    }
  }

  return idByHref;
}

async function insertPriceHistory(rows: PriceHistoryRow[]): Promise<number> {
  let inserted = 0;

  for (const [index, batch] of chunk(rows, UPSERT_BATCH_SIZE).entries()) {
    try {
      await withRetry(
        async () => {
          const { error } = await supabase.from(HISTORY_TABLE).insert(batch);
          if (error) throw new Error(formatSupabaseError(error));
        },
        {
          retries: 2,
          delayMs: 3000,
          label: `supabase price_history insert (batch ${index + 1})`,
        },
      );
      inserted += batch.length;
    } catch (err) {
      console.error(
        `[supabase] price_history insert FAILED (batch ${index + 1}, ${batch.length} rows): ${describeError(err)}`,
      );
    }
  }

  return inserted;
}

/** Saves one page of products. Returns the hrefs that were written to BookData. */
async function saveProducts(products: ScrapedProduct[]): Promise<Set<string>> {
  const deduped = dedupeByHref(products);

  if (deduped.length === 0) {
    console.warn(
      "[supabase] nothing to save on this page — deduped list is empty.",
    );
    return new Set();
  }

  const now = new Date().toISOString();
  const existing = await fetchExistingBooks(deduped.map((p) => p.href));
  const planned = planBookRows(deduped, existing, now);

  // New rows and existing rows are upserted separately so every row in a batch
  // has the same set of keys (inserted_at is only sent for brand-new books).
  const idByHref = new Map<string, number>();
  const newRows = planned.filter((p) => p.isNew).map((p) => p.row);
  const knownRows = planned.filter((p) => !p.isNew).map((p) => p.row);

  if (newRows.length > 0) {
    for (const [href, id] of await upsertBookRows(newRows, "new books")) {
      idByHref.set(href, id);
    }
  }
  if (knownRows.length > 0) {
    for (const [href, id] of await upsertBookRows(knownRows, "known books")) {
      idByHref.set(href, id);
    }
  }

  const historyRows: PriceHistoryRow[] = [];
  for (const { row, recordHistory } of planned) {
    const bookId = idByHref.get(row.href);
    if (bookId === undefined || !recordHistory || row.price === null) continue;
    historyRows.push({
      book_id: bookId,
      price: row.price,
      out_of_stock: row.out_of_stock,
      recorded_at: now,
    });
  }
  const historyInserted = await insertPriceHistory(historyRows);

  console.log(
    `[supabase] ${BOOKS_TABLE}: upserted ${idByHref.size}/${deduped.length} row(s) ` +
      `(${newRows.length} new, ${knownRows.length} existing); ` +
      `${HISTORY_TABLE}: ${historyInserted}/${historyRows.length} row(s) added.`,
  );
  return new Set(idByHref.keys());
}

/**
 * After a clean, complete run: flag this site's books that were not seen as
 * is_active = false. Skipped when the run had problems, or when it would deactivate
 * more than DEACTIVATE_MAX_FRACTION of the catalogue (a sign the scrape was incomplete).
 */
async function deactivateUnseenBooks(
  runStartedAt: string,
  seenCount: number,
): Promise<void> {
  if (!DEACTIVATE_MISSING) return;

  const staleFilter = `last_seen_at.is.null,last_seen_at.lt.${runStartedAt}`;

  const { count: staleCount, error: countError } = await supabase
    .from(BOOKS_TABLE)
    .select("id", { count: "exact", head: true })
    .eq("source", SOURCE)
    .eq("is_active", true)
    .or(staleFilter);

  if (countError) {
    console.warn(
      `[deactivate] could not count unseen books: ${formatSupabaseError(countError)}`,
    );
    return;
  }
  if (!staleCount) {
    console.log("[deactivate] every active book was seen this run.");
    return;
  }

  const fraction = staleCount / (staleCount + seenCount);
  if (fraction > DEACTIVATE_MAX_FRACTION) {
    console.warn(
      `[deactivate] skipped: ${staleCount} unseen vs ${seenCount} seen ` +
        `(${Math.round(fraction * 100)}% would be deactivated; limit ${Math.round(DEACTIVATE_MAX_FRACTION * 100)}%).`,
    );
    return;
  }

  const { data, error } = await supabase
    .from(BOOKS_TABLE)
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq("source", SOURCE)
    .eq("is_active", true)
    .or(staleFilter)
    .select("id");

  if (error) {
    console.warn(
      `[deactivate] update failed: ${formatSupabaseError(error)}`,
    );
    return;
  }
  console.log(
    `[deactivate] marked ${data?.length ?? 0} unseen ${SOURCE} book(s) as inactive.`,
  );
}


function csvEscape(value: string | number | boolean): string {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function productToCsvRow(p: ScrapedProduct): string {
  return [
    p.href,
    p.image_url,
    p.stored_image_url,
    p.title,
    p.author,
    p.price,
    p.isbn,
    p.out_of_stock,
    p.description,
  ]
    .map(csvEscape)
    .join(",");
}

function csvFilePathForRun(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(CSV_BACKUP_DIR, `nbs-products-backup-${timestamp}.csv`);
}

function initCsvBackup(filePath: string): void {
  fs.writeFileSync(filePath, "\uFEFF" + CSV_HEADER + "\n", "utf8");
  console.log(`[csv] backup file created at ${filePath}`);
}

function appendProductsToCsv(
  filePath: string,
  products: ScrapedProduct[],
): void {
  if (products.length === 0) return;
  try {
    const rows = products.map(productToCsvRow).join("\n") + "\n";
    fs.appendFileSync(filePath, rows, "utf8");
  } catch (err) {
    console.error(
      `[csv] failed to append ${products.length} row(s): ${(err as Error).message}`,
    );
  }
}


async function processAndPersistPage(
  context: BrowserContext,
  pageProducts: ProductSummary[],
  seenHrefs: Set<string>,
  csvPath: string,
): Promise<{ saved: number; imagesSaved: number; unsaved: number }> {
  const freshProducts = pageProducts.filter(
    (p) => p.href && !seenHrefs.has(p.href),
  );
  const skippedDupes = pageProducts.length - freshProducts.length;
  if (skippedDupes > 0) {
    console.warn(
      `[dedupe] skipped ${skippedDupes} cross-page duplicate(s) on this page.`,
    );
  }

  if (freshProducts.length === 0) {
    return { saved: 0, imagesSaved: 0, unsaved: 0 };
  }

  const { products: enriched, failedHrefs } = await enrichWithDescriptions(
    context,
    freshProducts,
  );
  const withImages = await downloadAndStoreImages(enriched);

  const toSave = withImages.filter((p) => !failedHrefs.has(p.href));
  if (failedHrefs.size > 0) {
    detailFailureCount += failedHrefs.size;
    console.warn(
      `[supabase] skipping ${failedHrefs.size} product(s) whose detail page failed (still written to CSV). Re-run to retry them.`,
    );
  }

  const savedHrefs = await saveProducts(toSave);

  savedHrefs.forEach((h) => seenHrefs.add(h));

  appendProductsToCsv(csvPath, withImages);

  const imagesSaved = withImages.filter((p) => p.stored_image_url).length;
  const unsaved = toSave.length - savedHrefs.size;
  return { saved: savedHrefs.size, imagesSaved, unsaved };
}


interface ScrapeSummary {
  totalProducts: number;
  totalImages: number;
  problemPages: string[];
}

async function scrapeAllPages(
  page: Page,
  context: BrowserContext,
  csvPath: string,
): Promise<ScrapeSummary> {
  const seenHrefs = new Set<string>();
  let totalProducts = 0;
  let totalImages = 0;
  const problemPages: string[] = [];

  await loadCollectionPage(page, 1);

  const maxPage = await getMaxPage(page);
  console.log(
    `[pagination] collection "${COLLECTION_HANDLE}" has ${maxPage} page(s).`,
  );

  for (let currentPage = 1; currentPage <= maxPage; currentPage++) {
    if (!context.browser()?.isConnected()) {
      throw new Error(
        `Browser was closed or crashed before page ${currentPage} — aborting run.`,
      );
    }

    if (currentPage > 1) {
      await loadCollectionPage(page, currentPage);
    }

    const pageProducts = await scrapeCurrentPage(page);
    console.log(
      `Page ${currentPage}/${maxPage}: found ${pageProducts.length} product(s).`,
    );

    let saved = 0;
    let imagesSaved = 0;
    try {
      const result = await processAndPersistPage(
        context,
        pageProducts,
        seenHrefs,
        csvPath,
      );
      saved = result.saved;
      imagesSaved = result.imagesSaved;
      console.log(
        `Page ${currentPage}: saved ${saved} product(s) to Supabase, ${imagesSaved} image(s) mirrored, CSV updated.`,
      );
      if (result.unsaved > 0) {
        problemPages.push(
          `page ${currentPage}: ${result.unsaved} row(s) not saved to Supabase`,
        );
      }
    } catch (err) {
      if (isBrowserClosedError(err)) throw err;
      console.error(
        `[page ${currentPage}] processing failed, continuing to next page: ${describeError(err)}`,
      );
      problemPages.push(`page ${currentPage}: ${describeError(err)}`);
    }
    totalProducts += saved;
    totalImages += imagesSaved;
  }

  return { totalProducts, totalImages, problemPages };
}


async function runScraper() {
  console.log(`Starting scraper for ${START_URL} ...`);
  const runStartedAt = new Date().toISOString();
  const browser: Browser = await chromium.launch({
    headless: HEADLESS,
    timeout: NAV_TIMEOUT_MS,
  });
  activeBrowser = browser;
  browser.on("disconnected", () => {
    console.error("[browser] Chromium disconnected (closed or crashed).");
  });

  const context: BrowserContext = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  });

  await context.addInitScript(
    "window.__name = function (target) { return target; };",
  );

  try {
    const page = await context.newPage();

    page.on("pageerror", (err) => console.log("[site js error]", err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error")
        console.log("[site console error]", msg.text());
    });

    console.log(
      `Ensuring Supabase Storage bucket "${SUPABASE_IMAGE_BUCKET}" exists...`,
    );
    await ensureBucketExists(SUPABASE_IMAGE_BUCKET);

    const csvPath = csvFilePathForRun();
    initCsvBackup(csvPath);

    const { totalProducts, totalImages, problemPages } = await scrapeAllPages(
      page,
      context,
      csvPath,
    );
    await page.close();

    console.log(
      `Done. ${totalProducts} product(s) saved to Supabase, ${totalImages} image(s) mirrored.`,
    );
    console.log(`Local CSV backup: ${csvPath}`);

    if (problemPages.length === 0 && detailFailureCount === 0) {
      await deactivateUnseenBooks(runStartedAt, totalProducts);
    } else {
      console.warn(
        "[deactivate] skipped: this run had problems, so unseen books may just be unscraped.",
      );
    }

    if (problemPages.length > 0) {
      console.warn(
        `[summary] ${problemPages.length} problem(s) — re-run to fill the gaps (upserts are idempotent):`,
      );
      problemPages.forEach((p) => console.warn(`  - ${p}`));
      process.exitCode = 1;
    }
  } finally {
    await browser.close().catch(() => {});
    activeBrowser = null;
  }
}

runScraper()
  .catch((err) => {
    console.error("Scraper failed:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    clearTimeout(runtimeWatchdog);
  });
