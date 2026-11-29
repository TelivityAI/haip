-- audit_logs.user_id records who acted, taken from the token subject
-- (AuditActorCtx: `userId: user.sub`). Keycloak subjects are UUIDs, but a
-- generic OIDC provider's need not be (Zitadel's are numeric strings), so with
-- a uuid column every audited write by such a principal — creating or editing
-- a rate plan, a room, the property, a tax — ended in a 500 after the change
-- itself ("invalid input syntax for type uuid"). Same widening as 0032 did for
-- users.keycloak_sub: every existing value is kept.
ALTER TABLE audit_logs
  ALTER COLUMN user_id TYPE text;
