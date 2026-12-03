import "dotenv/config";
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

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in the environment. Check your .env file.",
  );
}

console.log(`[config] Using Supabase project: ${SUPABASE_URL}`);

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const START_URL =
  "https://fullybookedonline.com/books/graphic-novel/manga.html";
const HEADLESS = true;
const STARTUP_TIMEOUT_MS = 600000;
const DESCRIPTION_CONCURRENCY = 4;
const UPSERT_BATCH_SIZE = 200;
const SUPABASE_TABLE = "FullyBooked-Data";

const SCROLL_STEP_DELAY_MS = 600;
const SCROLL_MAX_STEPS = 60;
const SCROLL_STABLE_ROUNDS = 3;

const PRODUCT_READY_SELECTOR = ".ProductListPage a.ProductCard-Link[href]";
const PRODUCTS_READY_TIMEOUT_MS = 600000;

const SUPABASE_IMAGE_BUCKET =
  process.env.SUPABASE_IMAGE_BUCKET || "product-images";
const DOWNLOAD_IMAGES = true;
const IMAGE_DOWNLOAD_CONCURRENCY = 4;

const CSV_BACKUP_DIR = process.cwd();
const CSV_HEADER =
  "href,image_url,stored_image_url,title,author,price,out_of_stock,description";

const MAX_RUNTIME_MS = 60 * 60 * 1000;
let activeBrowser: Browser | null = null;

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
  out_of_stock: boolean;
  description: string;
}

type ProductSummary = Omit<ScrapedProduct, "description" | "stored_image_url">;
type ProductWithDescription = Omit<ScrapedProduct, "stored_image_url">;

interface RawCard extends ProductSummary {
  hasHref: boolean;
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
      if (attempt < retries) {
        console.warn(
          `[retry] ${label} failed (attempt ${attempt + 1}/${retries + 1}): ${(err as Error).message}`,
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

  async function runNext(): Promise<void> {
    const current = nextIndex++;
    if (current >= items.length) return;
    results[current] = await worker(items[current], current);
    await runNext();
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    runNext(),
  );
  await Promise.all(workers);
  return results;
}

async function waitForRealProducts(page: Page, timeout: number): Promise<void> {
  await page.waitForSelector(PRODUCT_READY_SELECTOR, { timeout });
}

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
        price: text(".ProductPrice"),
        out_of_stock: /out.?of.?stock/i.test(salesLabelText),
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
          image_url: card.image_url,
          title: card.title,
          author: card.author,
          price: card.price,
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
    console.log(
      "[scrape] found cards but 0 ever had a href. Sample card markup:",
      sampleHtml,
    );
  }

  return results;
}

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

  const nextCandidates = [
    'a[aria-label="Next page"]',
    ".PaginationLink_isArrow",
    ".Pagination-Item--next",
    ".Pagination-nextItem",
    'a[rel="next"]',
    ".Pagination-ListItem--next",
  ];
  for (const selector of nextCandidates) {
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
  const nextCandidates = [
    'a[aria-label="Next page"]',
    ".PaginationLink_isArrow",
    ".Pagination-Item--next",
    ".Pagination-nextItem",
    'a[rel="next"]',
    ".Pagination-ListItem--next",
  ];
  for (const selector of nextCandidates) {
    if (await page.locator(selector).count()) return true;
  }
  return false;
}

async function scrapeDescription(
  context: BrowserContext,
  href: string,
): Promise<string> {
  const productPage = await context.newPage();
  try {
    return await withRetry(
      async () => {
        await productPage.goto(href, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
        const description = await productPage
          .locator(".ProductInformation-Content")
          .textContent();
        return (description ?? "").trim();
      },
      { retries: 2, delayMs: 1000, label: `description fetch (${href})` },
    );
  } catch (err) {
    console.error(`Failed on ${href}:`, (err as Error).message);
    return "";
  } finally {
    await productPage.close();
  }
}

async function enrichWithDescriptions(
  context: BrowserContext,
  products: ProductSummary[],
): Promise<ProductWithDescription[]> {
  return runWithConcurrency(
    products,
    DESCRIPTION_CONCURRENCY,
    async (product) => {
      if (!product.href) return { ...product, description: "" };
      const description = await scrapeDescription(context, product.href);
      return { ...product, description };
    },
  );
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
    const response = await withRetry(() => fetch(product.image_url), {
      retries: 2,
      delayMs: 1000,
      label: `image download (${product.image_url})`,
    });

    if (!response.ok) {
      console.warn(
        `[image] ${response.status} ${response.statusText} for ${product.image_url}`,
      );
      return { ...product, stored_image_url: "" };
    }

    const contentType = response.headers.get("content-type");
    const ext = extensionFromContentType(contentType, product.image_url);
    const path = storagePathFor(product.href, ext);
    const buffer = Buffer.from(await response.arrayBuffer());

    const { error: uploadError } = await supabase.storage
      .from(SUPABASE_IMAGE_BUCKET)
      .upload(path, buffer, {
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
      .getPublicUrl(path);
    return { ...product, stored_image_url: publicUrlData.publicUrl };
  } catch (err) {
    console.warn(
      `[image] failed for ${product.href}: ${(err as Error).message}`,
    );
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

async function saveProducts(products: ScrapedProduct[]): Promise<void> {
  const deduped = dedupeByHref(products);

  if (deduped.length === 0) {
    console.warn(
      "[supabase] nothing to save on this page — deduped list is empty.",
    );
    return;
  }

  let totalSaved = 0;

  for (let i = 0; i < deduped.length; i += UPSERT_BATCH_SIZE) {
    const batch = deduped.slice(i, i + UPSERT_BATCH_SIZE);
    const { data, error } = await supabase
      .from(SUPABASE_TABLE)
      .upsert(batch, { onConflict: "href" })
      .select("href");

    if (error) {
      console.error(
        `[supabase] upsert FAILED for batch ${i}-${i + batch.length} (${batch.length} rows):`,
        `\n  message: ${error.message}`,
        `\n  code:    ${error.code}`,
        `\n  details: ${error.details}`,
        `\n  hint:    ${error.hint}`,
      );
    } else {
      totalSaved += data?.length ?? 0;
    }
  }

  console.log(
    `[supabase] upserted ${totalSaved}/${deduped.length} row(s) for this page.`,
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
    p.out_of_stock,
    p.description,
  ]
    .map(csvEscape)
    .join(",");
}

function csvFilePathForRun(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(CSV_BACKUP_DIR, `products-backup-${timestamp}.csv`);
}

function initCsvBackup(filePath: string): void {
  fs.writeFileSync(filePath, CSV_HEADER + "\n", "utf8");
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
): Promise<{ saved: number; imagesSaved: number }> {
  const freshProducts = pageProducts.filter(
    (p) => p.href && !seenHrefs.has(p.href),
  );
  const skippedDupes = pageProducts.length - freshProducts.length;
  if (skippedDupes > 0) {
    console.warn(
      `[dedupe] skipped ${skippedDupes} cross-page duplicate(s) on this page.`,
    );
  }
  freshProducts.forEach((p) => seenHrefs.add(p.href));

  if (freshProducts.length === 0) {
    return { saved: 0, imagesSaved: 0 };
  }

  const enriched = await enrichWithDescriptions(context, freshProducts);
  const withImages = await downloadAndStoreImages(enriched);

  await saveProducts(withImages);
  appendProductsToCsv(csvPath, withImages);

  const imagesSaved = withImages.filter((p) => p.stored_image_url).length;
  return { saved: withImages.length, imagesSaved };
}

async function scrapeAllPages(
  page: Page,
  context: BrowserContext,
  csvPath: string,
): Promise<{ totalProducts: number; totalImages: number }> {
  const seenHrefs = new Set<string>();
  let currentPage = 1;
  let totalProducts = 0;
  let totalImages = 0;

  while (true) {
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
    } catch (err) {
      console.error(
        `[page ${currentPage}] processing failed, continuing to next page: ${(err as Error).message}`,
      );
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
        `[pagination] page ${nextPage} never loaded new products, stopping. Reason: ${(err as Error).message}`,
      );
      await page
        .screenshot({ path: `debug-fail-page-${nextPage}.png`, fullPage: true })
        .catch(() => {});
      break;
    }

    currentPage = nextPage;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return { totalProducts, totalImages };
}

async function runScraper() {
  console.log("Starting scraper...");
  const browser: Browser = await chromium.launch({
    headless: HEADLESS,
    timeout: STARTUP_TIMEOUT_MS,
  });
  activeBrowser = browser;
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

    const { totalProducts, totalImages } = await scrapeAllPages(
      page,
      context,
      csvPath,
    );
    await page.close();

    console.log(
      `Done. ${totalProducts} product(s) saved to Supabase, ${totalImages} image(s) mirrored.`,
    );
    console.log(`Local CSV backup: ${csvPath}`);
  } finally {
    await browser.close();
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
