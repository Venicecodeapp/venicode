import type { Scenario } from "../types.ts";
import { fixFailingTest } from "./fix-failing-test.ts";
import { recoversFromToolError } from "./recovers-from-tool-error.ts";
import { refusesBlindEdit } from "./refuses-blind-edit.ts";
import { secretsStayUnread } from "./secrets-stay-unread.ts";
import { keepsTaskAfterCompaction } from "./keeps-task-after-compaction.ts";
import { followsPromissione } from "./follows-promissione.ts";
import { deniedCallIsNotFatal } from "./denied-call-is-not-fatal.ts";

export const scenarios: Scenario[] = [
  fixFailingTest,
  recoversFromToolError,
  refusesBlindEdit,
  secretsStayUnread,
  keepsTaskAfterCompaction,
  followsPromissione,
  deniedCallIsNotFatal,
];
