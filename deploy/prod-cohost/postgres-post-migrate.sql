-- Idempotent post-migrate hardening, run as postgres (peer) after every migrate (norastock-stack.service ExecStartPost):
--   psql -p 5433 -d norastock -v ON_ERROR_STOP=1 -f postgres-post-migrate.sql
-- The default privileges of postgres-roles.sql.example give the runtime role DML on every table the migrator creates, including Prisma's own
-- _prisma_migrations bookkeeping table. The runtime role only needs to READ it (/readyz compares bundled vs applied migrations).
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public._prisma_migrations FROM norastock_app;
    GRANT SELECT ON public._prisma_migrations TO norastock_app;
  END IF;
END $$;
