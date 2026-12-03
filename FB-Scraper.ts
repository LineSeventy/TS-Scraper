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

// --- Site -------------------------------------------------------------------
const SITE_ORIGIN = "https://fullybookedonline.com";
const START_URL = `${SITE_ORIGIN}/books/graphic-novel/manga.html`;

// --- Database (unified BookData + price_history) ----------------------------
// `source` is what tells the two sites apart inside BookData.
const SOURCE = "Fullybooked";
const CURRENCY = "PHP"; // the site shows ₱ prices and has no currency tag
const BOOKS_TABLE = process.env.SUPABASE_BOOKS_TABLE || "BookData";
const HISTORY_TABLE = process.env.SUPABASE_HISTORY_TABLE || "price_history";
const CONFLICT_COLUMN = "href"; // must be backed by a unique constraint on BookData
const UPSERT_BATCH_SIZE = 200;
const EXISTING_LOOKUP_CHUNK_SIZE = 40; // keeps the .in("href", ...) URL short
// false: add a price_history row only for new books and when price/stock changes.
// true: add one every run (set HISTORY_EVERY_RUN=true for a one-off baseline).
const RECORD_HISTORY_EVERY_RUN = process.env.HISTORY_EVERY_RUN === "true";
// After a clean run, mark books that disappeared from the site as is_active = false.
const DEACTIVATE_MISSING = process.env.DEACTIVATE_MISSING !== "false";
const DEACTIVATE_MAX_FRACTION = 0.5;

// --- Browser ----------------------------------------------------------------
const HEADLESS = process.env.HEADLESS !== "false";
const STARTUP_TIMEOUT_MS = 600000;
const DETAIL_NAV_TIMEOUT_MS = 60000;
const DETAIL_READY_TIMEOUT_MS = 30000;
const DETAIL_CONTENT_TIMEOUT_MS = 8000;
const DESCRIPTION_CONCURRENCY =
  Number(process.env.DESCRIPTION_CONCURRENCY) || 4;

const SCROLL_STEP_DELAY_MS = 600;
const SCROLL_MAX_STEPS = 60;
const SCROLL_STABLE_ROUNDS = 3;

const PRODUCT_READY_SELECTOR = ".ProductListPage a.ProductCard-Link[href]";
const PRODUCTS_READY_TIMEOUT_MS = 600000;
const DETAIL_READY_SELECTOR = ".ProductActions-Title";
const DETAIL_CONTENT_SELECTOR =
  ".ProductInformation-Content, .ProductAttributes-ValueLabel_attribute_label_ISBN";

// --- Images -----------------------------------------------------------------
const SUPABASE_IMAGE_BUCKET =
  process.env.SUPABASE_IMAGE_BUCKET || "product-images";
const DOWNLOAD_IMAGES = true;
const IMAGE_DOWNLOAD_CONCURRENCY = 4;
const IMAGE_FETCH_TIMEOUT_MS = 30000;

// --- CSV backup -------------------------------------------------------------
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

function normalizePrice(raw: string | number | undefined): string {
  const n = Number(String(raw ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n.toFixed(2) : "";
}

async function waitForRealProducts(page: Page, timeout: number): Promise<void> {
  await page.waitForSelector(PRODUCT_READY_SELECTOR, { timeout });
}

// ---------------------------------------------------------------------------
// Catalog page (product cards)
// ---------------------------------------------------------------------------

async function scrapeVisibleProducts(page: Page): Promise<RawCard[]> {
  return page.$$eval(".ProductListPage  .ProductCard_layout_grid", (cards) =>
    cards.map((card) => {
      const text = (sel: string) =>
        card.querySelector(sel)?.textContent?.trim() ?? "";
      const link = card.querySelector(
        ".ProductCard-Link",
      ) as HTMLAnchorElement | null;
      const salesLabelText = text(".ProductCard-SalesLabel").toLowerCase();

      const imgs = Array.from(
        card.querySelectorAll("img"),
      ) as HTMLImageElement[];
      const img =
        imgs.find((el) => el.classList.contains("Image-Image")) ??
        imgs.find((el) => !!el.getAttribute("src")) ??
        null;

      const imageUrl =
        img?.getAttribute("data-src") ||
        img?.getAttribute("data-image") ||
        img?.getAttribute("src") ||
        "";

      const rawHref = link?.getAttribute("href") ?? "";

      return {
        href: rawHref ? (link as HTMLAnchorElement).href : "",
        image_url: imageUrl,
        title: text(".ProductCard-Name"),
        author: text(".ProductCard-Author"),
        price: text(".ProductPrice-PriceValue") || text(".ProductPrice"),
        isbn: "",
        out_of_stock:
          /out.?of.?stock/i.test(salesLabelText) ||
          !!card.querySelector(".ProductCard-OutOfStock"),
        hasHref: !!rawHref,
      };
    }),
  );
}

async function scrapeCurrentPage(page: Page): Promise<ProductSummary[]> {
  const collected = new Map<string, ProductSummary>();
  let staleSteps = 0;
  let lastHeight = 0;
  let cardsSeenEver = 0;

  for (
    let step = 0;
    step < SCROLL_MAX_STEPS && staleSteps < SCROLL_STABLE_ROUNDS;
    step++
  ) {
    const visible = await scrapeVisibleProducts(page);
    cardsSeenEver = Math.max(cardsSeenEver, visible.length);

    let newThisStep = 0;
    for (const card of visible) {
      if (card.hasHref && !collected.has(card.href)) {
        collected.set(card.href, {
          href: card.href,
          image_url: absoluteUrl(card.image_url),
          title: card.title,
          author: card.author,
          price: normalizePrice(card.price),
          isbn: "",
          out_of_stock: card.out_of_stock,
        });
        newThisStep++;
      }
    }

    const height = await page.evaluate(() => document.body.scrollHeight);
    const atBottom = await page.evaluate(
      () =>
        window.innerHeight + window.scrollY >= document.body.scrollHeight - 4,
    );

    if (newThisStep === 0 && height === lastHeight) {
      staleSteps++;
    } else {
      staleSteps = 0;
    }
    lastHeight = height;

    console.log(
      `[scroll] step ${step}: ${visible.length} card(s) in DOM, ${newThisStep} new, ${collected.size} total so far` +
        (atBottom ? " (at bottom)" : ""),
    );

    if (atBottom && staleSteps >= SCROLL_STABLE_ROUNDS) break;

    await page.evaluate(() =>
      window.scrollBy(0, Math.round(window.innerHeight * 0.85)),
    );
    await page.waitForTimeout(SCROLL_STEP_DELAY_MS);
  }

  const results = [...collected.values()];

  if (results.length === 0 && cardsSeenEver > 0) {
    const sampleHtml = await page
      .locator(".ProductListPage  .ProductCard_layout_grid")
      .first()
      .innerHTML()
      .catch(() => "(could not read a sample card)");
    console.warn(
      "[scrape] found cards but 0 ever had a href. Sample card markup:",
      sampleHtml,
    );
  }

  return results;
}

// ---------------------------------------------------------------------------
// Pagination (Fullybooked paginates by clicking, not by ?page=N)
// ---------------------------------------------------------------------------

const NEXT_PAGE_SELECTORS = [
  'a[aria-label="Next page"]',
  ".PaginationLink_isArrow",
  ".Pagination-Item--next",
  ".Pagination-nextItem",
  'a[rel="next"]',
  ".Pagination-ListItem--next",
];

async function getMaxPageNumber(page: Page): Promise<number> {
  const pageNumbers = await page.$$eval(".Pagination-ListItem", (items) =>
    items
      .map((el) => parseInt((el.textContent || "").trim(), 10))
      .filter((n) => !Number.isNaN(n)),
  );
  return pageNumbers.length ? Math.max(...pageNumbers) : 1;
}

async function goToNextPage(page: Page, pageNum: number): Promise<boolean> {
  const numberLocator = page
    .locator(".Pagination-ListItem")
    .filter({ hasText: new RegExp(`^${pageNum}$`) })
    .first();

  const numberCount = await numberLocator.count();
  console.log(
    `[pagination] number link for page ${pageNum} found: ${numberCount > 0}`,
  );

  if (numberCount) {
    await numberLocator.scrollIntoViewIfNeeded();
    await numberLocator.click();
    return true;
  }

  for (const selector of NEXT_PAGE_SELECTORS) {
    const next = page.locator(selector).first();
    if (await next.count()) {
      console.log(`[pagination] using fallback selector "${selector}"`);
      await next.scrollIntoViewIfNeeded();
      await next.click();
      return true;
    }
  }

  const html = await page
    .locator('[class*="Pagination"]')
    .first()
    .innerHTML()
    .catch(() => "(no pagination element found at all)");
  console.log("[pagination] no control matched. Actual markup:", html);

  return false;
}

async function goToNextPageAvailable(page: Page): Promise<boolean> {
  for (const selector of NEXT_PAGE_SELECTORS) {
    if (await page.locator(selector).count()) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Product detail page (description, ISBN, author, exact price + stock)
// ---------------------------------------------------------------------------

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
          timeout: DETAIL_NAV_TIMEOUT_MS,
        });
        // The title only exists once the real product has rendered (not the skeleton).
        await productPage.waitForSelector(DETAIL_READY_SELECTOR, {
          timeout: DETAIL_READY_TIMEOUT_MS,
        });
        // Description / attributes render with the page, but some books have no description.
        await productPage
          .waitForSelector(DETAIL_CONTENT_SELECTOR, {
            timeout: DETAIL_CONTENT_TIMEOUT_MS,
          })
          .catch(() => {});

        const raw = await productPage.evaluate(() => {
          const text = (sel: string) =>
            document.querySelector(sel)?.textContent?.trim() ?? "";
          const attr = (sel: string, name: string) =>
            document.querySelector(sel)?.getAttribute(name) ?? "";
          return {
            description: text(".ProductInformation-Content"),
            isbn: text(".ProductAttributes-ValueLabel_attribute_label_ISBN"),
            sku: text(".ProductActions-Sku"),
            author:
              text(".ProductAttributes-ValueLabel_attribute_label_Author") ||
              text(".ProductActions-Author"),
            priceText: text(".ProductActions-Price .ProductPrice-PriceValue"),
            priceAria: attr(".ProductActions-Price", "aria-label"),
            availability: attr('meta[itemprop="availability"]', "content"),
            stockText: text(".ProductActions-Stock"),
          };
        });

        const patch: Partial<ProductWithDescription> = {
          description: raw.description,
          isbn: (raw.isbn || raw.sku.replace(/^\s*SKU:\s*/i, "")).trim(),
        };

        const price = normalizePrice(
          raw.priceText || raw.priceAria.replace(/^.*?:\s*/, ""),
        );
        if (price) patch.price = price;

        if (raw.availability) {
          patch.out_of_stock = /outofstock/i.test(raw.availability);
        } else if (raw.stockText) {
          patch.out_of_stock = /out.?of.?stock/i.test(raw.stockText);
        }

        const author = raw.author
          .replace(/\u00a0/g, " ")
          .replace(/^\s*by\s+/i, "")
          .trim();
        if (author) patch.author = author;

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

// ---------------------------------------------------------------------------
// Image mirroring (Supabase Storage)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// CSV backup
// ---------------------------------------------------------------------------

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
  return path.join(CSV_BACKUP_DIR, `fb-products-backup-${timestamp}.csv`);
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

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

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
  let currentPage = 1;
  let totalProducts = 0;
  let totalImages = 0;
  const problemPages: string[] = [];

  while (true) {
    if (!context.browser()?.isConnected()) {
      throw new Error(
        `Browser was closed or crashed before page ${currentPage} — aborting run.`,
      );
    }

    await waitForRealProducts(page, PRODUCTS_READY_TIMEOUT_MS);

    const pageProducts = await scrapeCurrentPage(page);
    console.log(`Page ${currentPage}: found ${pageProducts.length} products.`);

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

    const maxPage = await getMaxPageNumber(page);
    const nextPage = currentPage + 1;

    if (currentPage >= maxPage && !(await goToNextPageAvailable(page))) break;

    const urlBefore = page.url();
    const firstHrefBefore = pageProducts[0]?.href ?? "";

    const clicked = await goToNextPage(page, nextPage);
    if (!clicked) {
      console.warn(
        `[pagination] no control found for page ${nextPage}, stopping.`,
      );
      problemPages.push(`pagination stopped: no control found for page ${nextPage}`);
      break;
    }

    try {
      await Promise.any([
        page.waitForFunction(
          (prevHref) => {
            const first = document.querySelector(
              ".ProductListPage  .ProductCard_layout_grid .ProductCard-Link",
            ) as HTMLAnchorElement | null;
            return !!first && first.href !== prevHref;
          },
          firstHrefBefore,
          { timeout: 600000 },
        ),
        page.waitForURL((u) => u.toString() !== urlBefore, { timeout: 600000 }),
      ]);
    } catch (err) {
      console.warn(
        `[pagination] page ${nextPage} never loaded new products, stopping. Reason: ${describeError(err)}`,
      );
      problemPages.push(`pagination stopped: page ${nextPage} never loaded`);
      await page
        .screenshot({ path: `debug-fail-page-${nextPage}.png`, fullPage: true })
        .catch(() => {});
      break;
    }

    currentPage = nextPage;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return { totalProducts, totalImages, problemPages };
}

async function runScraper() {
  console.log(`Starting scraper for ${START_URL} ...`);
  const runStartedAt = new Date().toISOString();

  const browser: Browser = await chromium.launch({
    headless: HEADLESS,
    timeout: STARTUP_TIMEOUT_MS,
  });
  activeBrowser = browser;
  browser.on("disconnected", () => {
    console.error("[browser] Chromium disconnected (closed or crashed).");
  });

  const context: BrowserContext = await browser.newContext();
  await context.addInitScript({
    content: "window.__name = window.__name || function (fn) { return fn; };",
  });

  try {
    const page = await context.newPage();

    page.on("pageerror", (err) => console.log("[site js error]", err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error")
        console.log("[site console error]", msg.text());
    });

    try {
      await page.goto(START_URL, {
        waitUntil: "domcontentloaded",
        timeout: STARTUP_TIMEOUT_MS,
      });
      console.log("Waiting for page container to appear...");
      await page.waitForSelector(".ProductListPage", {
        timeout: STARTUP_TIMEOUT_MS,
      });
      console.log(
        "Waiting for real product cards (skipping skeleton placeholders)...",
      );
      await waitForRealProducts(page, STARTUP_TIMEOUT_MS);
    } catch (err) {
      throw new Error(
        `Startup timed out after ${STARTUP_TIMEOUT_MS}ms waiting for ${START_URL} to render real products: ${(err as Error).message}`,
      );
    }
    await page.waitForLoadState("networkidle").catch(() => {});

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
