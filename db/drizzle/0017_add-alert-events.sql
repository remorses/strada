-- Every alert Strada raised. Email, webhook, Slack and MCP events all come from these rows.
CREATE TABLE `alert_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`rule_id` text,
	`reason` text NOT NULL,
	`fingerprint_hash` text,
	`details` text NOT NULL,
	`suppressed` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `org`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`rule_id`) REFERENCES `alert_rule`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `alert_event_org_id_idx` ON `alert_event` (`org_id`);
--> statement-breakpoint
CREATE INDEX `alert_event_project_id_fingerprint_hash_idx` ON `alert_event` (`project_id`,`fingerprint_hash`);
--> statement-breakpoint
CREATE INDEX `alert_event_created_at_idx` ON `alert_event` (`created_at`);
--> statement-breakpoint
CREATE INDEX `alert_event_rule_id_idx` ON `alert_event` (`rule_id`);
--> statement-breakpoint
ALTER TABLE `alert_rule` ADD COLUMN `triggers` text DEFAULT '["first_seen","spike","regression"]' NOT NULL;
--> statement-breakpoint
-- threshold 1 meant "tell me about every issue". The new default triggers do that without hourly repeats.
UPDATE `alert_rule` SET `error_threshold` = NULL WHERE `type` = 'error_threshold' AND `error_threshold` = 1;
--> statement-breakpoint
-- Custom thresholds were set to reduce noise, so these rules keep only what they alerted on before.
UPDATE `alert_rule` SET `triggers` = '["regression"]' WHERE `type` = 'error_threshold' AND `error_threshold` > 1;
--> statement-breakpoint
-- Failures in a row move from a ClickHouse query to D1. The other two are now read from alert_event.
ALTER TABLE `alert_rule` ADD COLUMN `check_failure_count` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `alert_rule` DROP COLUMN `check_last_alert_status`;
--> statement-breakpoint
ALTER TABLE `alert_rule` DROP COLUMN `last_alerted_at`;
