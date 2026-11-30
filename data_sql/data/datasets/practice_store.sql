-- Shopify-style practice dataset for SQL pair-programming prep (PostgreSQL 12+).
-- Paste the whole file into a Postgres editor (CoderPad sandbox, db-fiddle.com, or local psql) and run it.
-- It is synthetic and deterministic (same data every run). It contains deliberate data-quality issues to find.

DROP VIEW IF EXISTS clean_orders;
DROP TABLE IF EXISTS events, refunds, order_line_items, orders, products, customers, shops CASCADE;
SELECT setseed(0.42);

CREATE TABLE shops (
  id          INT PRIMARY KEY,
  name        TEXT,
  plan        TEXT,          -- basic / shopify / advanced / plus
  country     TEXT,          -- ISO-ish code (watch casing)
  currency    TEXT,
  created_at  TIMESTAMP
);

CREATE TABLE customers (
  id          INT PRIMARY KEY,
  shop_id     INT REFERENCES shops(id),
  email       TEXT,
  country     TEXT,
  accepts_marketing BOOLEAN,
  created_at  TIMESTAMP
);

CREATE TABLE products (
  id          INT PRIMARY KEY,
  shop_id     INT REFERENCES shops(id),
  title       TEXT,
  product_type TEXT,
  price       NUMERIC(10,2),
  created_at  TIMESTAMP
);

CREATE TABLE orders (
  id            INT PRIMARY KEY,
  shop_id       INT REFERENCES shops(id),
  customer_id   INT,           -- NULL = guest checkout
  created_at    TIMESTAMP,     -- UTC
  status        TEXT,          -- paid / refunded / partially_refunded / cancelled / pending
  channel       TEXT,          -- online_store / pos / shop_app / instagram
  discount_code TEXT,
  total_price   NUMERIC(10,2), -- in shop currency, after discounts
  is_test       BOOLEAN
);

CREATE TABLE order_line_items (
  id          INT PRIMARY KEY,
  order_id    INT REFERENCES orders(id),
  product_id  INT,             -- may reference a deleted product
  quantity    INT,
  unit_price  NUMERIC(10,2)
);

CREATE TABLE refunds (
  id          INT PRIMARY KEY,
  order_id    INT REFERENCES orders(id),
  amount      NUMERIC(10,2),
  created_at  TIMESTAMP
);

-- storefront funnel events (one row per event)
CREATE TABLE events (
  id          BIGINT PRIMARY KEY,
  shop_id     INT,
  session_id  TEXT,
  customer_id INT,
  event_type  TEXT,           -- page_view / add_to_cart / checkout_started / checkout_completed
  occurred_at TIMESTAMP
);

-- ---------- shops ----------
INSERT INTO shops
SELECT g,
       (ARRAY['Maple','Aurora','Cedar','Nimbus','Harbor','Pixel','Juniper','Summit','Lumen','Fable'])[1 + (g-1) % 10]
         || ' ' || (ARRAY['Goods','Apparel','Coffee','Studio','Supply'])[1 + (g-1) % 5],
       (ARRAY['basic','shopify','advanced','plus'])[1 + floor(random()*4)::int],
       (ARRAY['CA','US','us','GB','DE','Ca','AU'])[1 + floor(random()*7)::int],
       NULL,
       TIMESTAMP '2023-01-01' + random() * INTERVAL '900 days'
FROM generate_series(1, 20) g;
UPDATE shops SET currency = CASE upper(country) WHEN 'CA' THEN 'CAD' WHEN 'US' THEN 'USD' WHEN 'GB' THEN 'GBP'
                                                 WHEN 'DE' THEN 'EUR' WHEN 'AU' THEN 'AUD' END;

-- ---------- customers ----------
INSERT INTO customers
SELECT g,
       1 + floor(random()*20)::int,
       CASE WHEN random() < 0.03 THEN NULL ELSE 'cust' || g || '@example.com' END,
       (ARRAY['CA','US','GB','DE','AU',NULL])[1 + floor(random()*6)::int],
       random() < 0.4,
       TIMESTAMP '2024-01-01' + random() * INTERVAL '640 days'
FROM generate_series(1, 6000) g;
-- duplicate customer emails (same person, two accounts)
UPDATE customers SET email = 'cust' || (id - 1) || '@example.com' WHERE id % 97 = 0;

-- ---------- products ----------
INSERT INTO products
SELECT g,
       1 + (g-1) % 20,
       (ARRAY['Classic','Organic','Limited','Everyday','Premium'])[1 + floor(random()*5)::int] || ' ' ||
       (ARRAY['Tee','Hoodie','Mug','Beans','Candle','Tote','Cap','Notebook'])[1 + floor(random()*8)::int],
       (ARRAY['Apparel','Home','Food','Accessories', NULL])[1 + floor(random()*5)::int],
       round((5 + random()*120)::numeric, 2),
       TIMESTAMP '2023-06-01' + random() * INTERVAL '500 days'
FROM generate_series(1, 160) g;
UPDATE products SET price = 0 WHERE id IN (7, 88);  -- free samples / bad data

-- ---------- orders (Jan 2025 - Oct 2026, growing volume, Black Friday spike) ----------
INSERT INTO orders (id, shop_id, customer_id, created_at, status, channel, discount_code, total_price, is_test)
SELECT g, NULL, NULL,
       TIMESTAMP '2025-01-01' + (sqrt(random()) * INTERVAL '669 days'),  -- skewed toward recent dates
       NULL, NULL, NULL, NULL, false
FROM generate_series(1, 12000) g;
-- Black Friday / Cyber Monday spikes
UPDATE orders SET created_at = TIMESTAMP '2025-11-28' + random() * INTERVAL '4 days' WHERE id % 23 = 0;

UPDATE orders o SET
  customer_id = CASE WHEN random() < 0.12 THEN NULL ELSE 1 + floor(power(random(), 1.6) * 6000)::int END,
  status = (ARRAY['paid','paid','paid','paid','paid','paid','paid','refunded','partially_refunded','cancelled','pending'])[1 + floor(random()*11)::int],
  channel = (ARRAY['online_store','online_store','online_store','pos','shop_app','instagram'])[1 + floor(random()*6)::int],
  discount_code = CASE WHEN random() < 0.18 THEN (ARRAY['WELCOME10','BFCM25','FREESHIP','vip20'])[1 + floor(random()*4)::int] END,
  is_test = random() < 0.01;
UPDATE orders o SET shop_id = COALESCE((SELECT c.shop_id FROM customers c WHERE c.id = o.customer_id), 1 + floor(random()*20)::int);
-- a gap: shop 19 had an outage, no orders 2026-03-10..2026-03-16
DELETE FROM orders WHERE shop_id = 19 AND created_at >= '2026-03-10' AND created_at < '2026-03-17';
-- orders placed before the customer account existed (clock/data issue)
-- (left in on purpose; compare orders.created_at with customers.created_at)

-- ---------- line items ----------
INSERT INTO order_line_items (id, order_id, product_id, quantity, unit_price)
SELECT row_number() OVER (), o.id, NULL, 1 + floor(random()*3)::int, NULL
FROM orders o CROSS JOIN LATERAL generate_series(1, (ARRAY[1,1,1,2,2,3,4])[1 + ((o.id::bigint * 2654435761) % 7)::int]) n;
-- each shop owns 8 products (ids shop_id, shop_id+20, ... shop_id+140)
UPDATE order_line_items li SET product_id = o.shop_id + 20 * floor(random()*8)::int
FROM orders o WHERE li.order_id = o.id;
UPDATE order_line_items li SET unit_price = p.price FROM products p WHERE p.id = li.product_id;
-- references to products that were deleted
UPDATE order_line_items SET product_id = 999 WHERE id % 211 = 0;
-- a few negative quantities (returns logged as line items)
UPDATE order_line_items SET quantity = -1 WHERE id % 503 = 0;

-- order totals = sum of lines, minus discount; a few rows deliberately don't reconcile
UPDATE orders o SET total_price = round(t.s * CASE o.discount_code WHEN 'WELCOME10' THEN 0.9 WHEN 'BFCM25' THEN 0.75
                                                     WHEN 'vip20' THEN 0.8 ELSE 1 END, 2)
FROM (SELECT order_id, SUM(quantity * unit_price) s FROM order_line_items GROUP BY order_id) t
WHERE t.order_id = o.id;
UPDATE orders SET total_price = total_price + 10 WHERE id % 331 = 0;

-- exact duplicate orders (double-fired webhook): same shop/customer/time/total, new id
INSERT INTO orders
SELECT id + 100000, shop_id, customer_id, created_at, status, channel, discount_code, total_price, is_test
FROM orders WHERE id % 157 = 0;

-- ---------- refunds ----------
INSERT INTO refunds
SELECT row_number() OVER (), id,
       CASE WHEN status = 'refunded' THEN total_price ELSE round(total_price * (0.2 + random()*0.5)::numeric, 2) END,
       created_at + (1 + random()*20) * INTERVAL '1 day'
FROM orders WHERE status IN ('refunded', 'partially_refunded') AND id < 100000;

-- ---------- funnel events (Sep-Oct 2026 only) ----------
WITH s AS (
  SELECT g AS sid, 1 + floor(random()*20)::int AS shop_id,
         CASE WHEN random() < 0.5 THEN 1 + floor(random()*6000)::int END AS customer_id,
         TIMESTAMP '2026-09-01' + random() * INTERVAL '60 days' AS t0,
         random() AS r
  FROM generate_series(1, 20000) g
)
INSERT INTO events (id, shop_id, session_id, customer_id, event_type, occurred_at)
SELECT row_number() OVER (), shop_id, 'sess_' || sid, customer_id, e.event_type, t0 + e.k * INTERVAL '3 minutes'
FROM s, LATERAL (VALUES (0,'page_view',1.0),(1,'add_to_cart',0.30),(2,'checkout_started',0.14),(3,'checkout_completed',0.08)) e(k, event_type, p)
WHERE s.r < e.p
   OR (e.event_type = 'page_view');
-- some sessions log a duplicate page_view
INSERT INTO events SELECT id + 1000000, shop_id, session_id, customer_id, event_type, occurred_at + INTERVAL '1 second'
FROM events WHERE event_type = 'page_view' AND id % 9 = 0;

-- Reusable clean base used by many questions:
-- real (non-test), completed (not cancelled/pending), de-duplicated orders.
CREATE OR REPLACE VIEW clean_orders AS
SELECT DISTINCT ON (shop_id, customer_id, created_at, total_price) *
FROM orders
WHERE NOT is_test AND status NOT IN ('cancelled', 'pending')
ORDER BY shop_id, customer_id, created_at, total_price, id;

ANALYZE;
SELECT 'shops' t, count(*) FROM shops UNION ALL SELECT 'customers', count(*) FROM customers
UNION ALL SELECT 'products', count(*) FROM products UNION ALL SELECT 'orders', count(*) FROM orders
UNION ALL SELECT 'order_line_items', count(*) FROM order_line_items UNION ALL SELECT 'refunds', count(*) FROM refunds
UNION ALL SELECT 'events', count(*) FROM events;
