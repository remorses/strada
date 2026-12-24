-- Unwrap legacy SQLite double-encoded JSON objects written by better-auth-drizzle-adapter < 1.2.0
-- (which set supportsJSON: false on SQLite while Drizzle columns used { mode: "json" }).
-- Safe and idempotent: updates only rows whose outer JSON value is a text string containing a valid
-- JSON object. Leaves single-encoded objects, arrays, plain strings, malformed text, and NULL untouched.
-- Nested CASE WHEN guarantees json_type/json_extract never execute on invalid JSON text.

UPDATE `oauth_client`
SET `metadata` = json_extract(`metadata`, '$')
WHERE CASE
	WHEN `metadata` IS NOT NULL AND json_valid(`metadata`) = 1 THEN
		CASE
			WHEN json_type(`metadata`) = 'text' AND json_valid(json_extract(`metadata`, '$')) = 1 THEN
				json_type(json_extract(`metadata`, '$')) = 'object'
			ELSE 0
		END
	ELSE 0
END = 1;
--> statement-breakpoint
UPDATE `oauth_resource`
SET `custom_claims` = json_extract(`custom_claims`, '$')
WHERE CASE
	WHEN `custom_claims` IS NOT NULL AND json_valid(`custom_claims`) = 1 THEN
		CASE
			WHEN json_type(`custom_claims`) = 'text' AND json_valid(json_extract(`custom_claims`, '$')) = 1 THEN
				json_type(json_extract(`custom_claims`, '$')) = 'object'
			ELSE 0
		END
	ELSE 0
END = 1;
--> statement-breakpoint
UPDATE `oauth_resource`
SET `metadata` = json_extract(`metadata`, '$')
WHERE CASE
	WHEN `metadata` IS NOT NULL AND json_valid(`metadata`) = 1 THEN
		CASE
			WHEN json_type(`metadata`) = 'text' AND json_valid(json_extract(`metadata`, '$')) = 1 THEN
				json_type(json_extract(`metadata`, '$')) = 'object'
			ELSE 0
		END
	ELSE 0
END = 1;
--> statement-breakpoint
UPDATE `oauth_client_resource`
SET `metadata` = json_extract(`metadata`, '$')
WHERE CASE
	WHEN `metadata` IS NOT NULL AND json_valid(`metadata`) = 1 THEN
		CASE
			WHEN json_type(`metadata`) = 'text' AND json_valid(json_extract(`metadata`, '$')) = 1 THEN
				json_type(json_extract(`metadata`, '$')) = 'object'
			ELSE 0
		END
	ELSE 0
END = 1;
--> statement-breakpoint
UPDATE `oauth_refresh_token`
SET `confirmation` = json_extract(`confirmation`, '$')
WHERE CASE
	WHEN `confirmation` IS NOT NULL AND json_valid(`confirmation`) = 1 THEN
		CASE
			WHEN json_type(`confirmation`) = 'text' AND json_valid(json_extract(`confirmation`, '$')) = 1 THEN
				json_type(json_extract(`confirmation`, '$')) = 'object'
			ELSE 0
		END
	ELSE 0
END = 1;
--> statement-breakpoint
UPDATE `oauth_access_token`
SET `confirmation` = json_extract(`confirmation`, '$')
WHERE CASE
	WHEN `confirmation` IS NOT NULL AND json_valid(`confirmation`) = 1 THEN
		CASE
			WHEN json_type(`confirmation`) = 'text' AND json_valid(json_extract(`confirmation`, '$')) = 1 THEN
				json_type(json_extract(`confirmation`, '$')) = 'object'
			ELSE 0
		END
	ELSE 0
END = 1;
