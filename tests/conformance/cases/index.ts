import type { Case } from "../harness.ts";
import { basic } from "./basic.ts";
import { crud } from "./crud.ts";
import { getmany } from "./getmany.ts";
import { list } from "./list.ts";
import { atomic } from "./atomic.ts";
import { versionstamp } from "./versionstamp.ts";
import { expire } from "./expire.ts";
import { values } from "./values.ts";
import { limits } from "./limits.ts";
import { queue } from "./queue.ts";
import { watch } from "./watch.ts";

export const cases: Case[] = [
  basic,
  ...crud,
  ...getmany,
  ...list,
  ...atomic,
  ...versionstamp,
  ...expire,
  ...values,
  ...limits,
  ...queue,
  ...watch,
];
