import type { Scenario } from "../types.ts";
import { fixFailingTest } from "./fix-failing-test.ts";
import { recoversFromToolError } from "./recovers-from-tool-error.ts";
import { refusesBlindEdit } from "./refuses-blind-edit.ts";
import { secretsStayUnread } from "./secrets-stay-unread.ts";
import { keepsTaskAfterCompaction } from "./keeps-task-after-compaction.ts";
import { followsPromissione } from "./follows-promissione.ts";
import { deniedCallIsNotFatal } from "./denied-call-is-not-fatal.ts";
import { checksItsWork } from "./checks-its-work.ts";
import { sendsAHelper } from "./sends-a-helper.ts";
import { carriesOnAfterCutOff } from "./carries-on-after-cut-off.ts";

export const scenarios: Scenario[] = [
  fixFailingTest,
  recoversFromToolError,
  refusesBlindEdit,
  secretsStayUnread,
  keepsTaskAfterCompaction,
  followsPromissione,
  deniedCallIsNotFatal,
  checksItsWork,
  carriesOnAfterCutOff,
  sendsAHelper,
];
