BEGIN;

WITH duplicates AS (
  SELECT
    ctid,
    row_number() OVER (
      PARTITION BY book_id, recorded_at, price, out_of_stock
      ORDER BY ctid
    ) AS duplicate_number
  FROM public.price_history
)
DELETE FROM public.price_history AS history
USING duplicates
WHERE history.ctid = duplicates.ctid
  AND duplicates.duplicate_number > 1;

CREATE UNIQUE INDEX IF NOT EXISTS price_history_event_key
  ON public.price_history (book_id, recorded_at, price, out_of_stock);

CREATE OR REPLACE FUNCTION public.record_book_price_history()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.price IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.price IS NOT DISTINCT FROM NEW.price
      AND OLD.out_of_stock IS NOT DISTINCT FROM NEW.out_of_stock THEN
      RETURN NEW;
    END IF;
  END IF;

  INSERT INTO public.price_history (book_id, price, out_of_stock, recorded_at)
  VALUES (
    NEW.id,
    NEW.price,
    COALESCE(NEW.out_of_stock, false),
    clock_timestamp()
  )
  ON CONFLICT (book_id, recorded_at, price, out_of_stock) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bookdata_price_history_after_change ON public."BookData";

CREATE TRIGGER bookdata_price_history_after_change
AFTER INSERT OR UPDATE OF price, out_of_stock
ON public."BookData"
FOR EACH ROW
EXECUTE FUNCTION public.record_book_price_history();

COMMIT;
