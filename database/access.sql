-- Access rules for a hosted database. Run by `npm run install-db` after schema.sql,
-- with search_path = tms. Not used by docker-compose.

-- Supabase's public API roles get nothing here (these roles only exist on Supabase).
DO $$
DECLARE r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA tms FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA tms FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA tms FROM %I', r);
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON SCHEMA tms FROM PUBLIC;

GRANT USAGE ON SCHEMA tms TO tms_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA tms TO tms_api;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA tms TO tms_api;
-- The audit log can be added to and read, never changed.
REVOKE UPDATE, DELETE ON audit_logs FROM tms_api;

-- Row-level security on every table, with a policy for the API's role only. Any other role
-- sees no rows even if it is granted access by mistake. The API itself checks who may see what.
DO $$
DECLARE t TEXT;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'tms' LOOP
    EXECUTE format('ALTER TABLE tms.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tms_api_access ON tms.%I', t);
    EXECUTE format('CREATE POLICY tms_api_access ON tms.%I TO tms_api USING (TRUE) WITH CHECK (TRUE)', t);
  END LOOP;
END $$;
