# Scraper

Two Playwright scrapers collect manga and graphic-novel products, save records
to Supabase, mirror product images to Supabase Storage, and write a CSV backup
for each run.

## Scrapers

| File | Source | Supabase table | CSV backup |
| --- | --- | --- | --- |
| `FB-Scraper.ts` | Fully Booked manga and graphic-novel listing | `BookData` by default | `fb-products-backup-<timestamp>.csv` |
| `NBS-Scraper.ts` | National Bookstore collection (default: `manga`) | `BookData` by default | `nbs-products-backup-<timestamp>.csv` |

Both scrapers upsert products using `href` as the conflict key. They save book
details, ISBN, price and stock status, image URLs, and tracking timestamps to
the configured Supabase table. The table defaults to `BookData` and can be
changed with `SUPABASE_BOOKS_TABLE`.

### Codebase

- `FB-Scraper.ts` scrapes the Fully Booked listing.
- `NBS-Scraper.ts` scrapes a National Bookstore collection.
- `supabase/migrations/` contains the database migration for price history.
- `.env.example` provides example Supabase credentials and optional settings.
- `package.json` defines the install dependencies and scraper commands.

Apply the SQL migration in `supabase/migrations` before running either scraper.
It targets `public."BookData"` and adds a database trigger that writes
`price_history` atomically with inserts and price or stock changes. Each page is
rejected before database writes if more than 10% of its products lack a title or
valid price; isolated invalid products are skipped. The migration also removes
exact duplicate history events before adding a unique index. If
`SUPABASE_BOOKS_TABLE` points to a different table, configure the equivalent
price-history trigger and a unique `href` index for that table.

## Requirements

- Node.js 22 or newer
- npm
- Supabase project credentials with permission to write to the configured
  tables and Storage bucket

## Setup

Install the project dependencies and Playwright's Chromium browser:

```sh
npm install
npx playwright install chromium
```

Copy `.env.example` to `.env` and set your Supabase project URL and service
role key:

```sh
cp .env.example .env
```

On Windows PowerShell, use:

```powershell
Copy-Item .env.example .env
```

Keep `.env` private. `SUPABASE_SERVICE_ROLE_KEY` is a privileged secret and
must not be committed or shared.

## Configuration

| Variable | Used by | Default | Description |
| --- | --- | --- | --- |
| `SUPABASE_URL` | Both | Required | Supabase project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Both | Required | Supabase service role key. |
| `SUPABASE_IMAGE_BUCKET` | Both | `product-images` | Storage bucket for mirrored product images. The scraper creates it as a public bucket if it does not exist. |
| `SUPABASE_BOOKS_TABLE` | Both | `BookData` | Supabase table for products. The migration in this repository targets `public."BookData"`. |
| `NBS_COLLECTION` | National Bookstore | `manga` | Collection handle appended to `https://nationalbookstore.com/collections/`. |
| `HEADLESS` | Both | Fully Booked: `true`; National Bookstore: `false` | Set to `true` to run Chromium without a visible window. |
| `DESCRIPTION_CONCURRENCY` | Both | `4` | Number of product detail pages processed concurrently. |
| `DEACTIVATE_MISSING` | Both | `true` | Set to `false` to disable deactivation of previously active products not seen in the current run. |
| `SLOW_SCROLL` | National Bookstore | `true` | Set to `false` to disable the detail-page scroll. |
| `SCROLL_STEP_PX` | National Bookstore | `400` | Distance scrolled at each step when slow scrolling is enabled. |
| `SCROLL_STEP_DELAY_MS` | National Bookstore | `250` | Delay between scroll steps in milliseconds. |

The variables in `.env.example` include defaults for the National Bookstore
scraper. Variables not needed for a run can be omitted.

## Run

Run either scraper from the project directory:

```sh
npm run scrape:fullybooked
npm run scrape:nbs
```

The CSV backup is written to the current working directory. Each run creates a
new timestamped file, so an earlier backup is not overwritten. The National
Bookstore scraper includes a UTF-8 BOM in its CSV for spreadsheet compatibility.

Both scrapers also create or use the configured Supabase Storage bucket and
upload product images. The National Bookstore scraper reports pages with rows
that were not saved; rerunning is safe because successful rows are upserted by
`href`.
