-- Independent security review 2 (NORASTOCK-002).

-- L8: DELEGATED / SERVICE sessions record the kid of the key whose assertion created them (retiring the key kills them).
ALTER TABLE "AuthSession" ADD COLUMN "assertionKid" TEXT;

-- L6: SERVICE access becomes OPT-IN per tenant link (default false).
ALTER TABLE "IntegrationTenantLink" ALTER COLUMN "serviceAccessEnabled" SET DEFAULT false;

-- Existing links: only ACTIVE links of a NORAMEDI integration keep SERVICE access (NoraMedi's durable operations depend on it);
-- every other link (partners, suspended links) is switched off and must be re-enabled by the organization owner.
-- Only ever turns the flag OFF: a link an owner already disabled stays disabled.
UPDATE "IntegrationTenantLink" l
   SET "serviceAccessEnabled" = false
 WHERE l."serviceAccessEnabled" = true
   AND NOT (
     l."status" = 'ACTIVE'
     AND EXISTS (SELECT 1 FROM "IntegrationClient" c WHERE c."id" = l."integrationId" AND c."kind" = 'NORAMEDI')
   );
