# NoraStock

Independent inventory & supply management platform by **Peaknova Software and Information Technologies**.

Multi-tenant SaaS for clinics, laboratories, beauty centres, technical service, retail and warehouses:
catalogue, units & conversion, storage locations, lots/expiry, serialized units, custody chain,
counts & reconciliation, suppliers & purchase invoices, GS1/HIBC scanning, analytics — standalone,
as a NoraMedi add-on, or through the partner API.

Extracted from NoraMedi (`MustafaBasol/DisKlinikCRM` @ `35fe2b53`). See `docs/`.

- `apps/api` — Express 5 + Prisma 7 + PostgreSQL API (`/api/v1`, integration `/api/integration/v1`)
- `apps/web` — React 18 + Vite + Tailwind web app (tr / en / fr / de)
- `packages/contracts` — versioned integration contracts shared with integrated products

Quick start: see `docs/operations/local-development.md`.
