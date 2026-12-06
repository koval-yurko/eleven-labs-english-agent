import type { Suite } from "../core/run.ts";
import { tutorTurns } from "./tutor-turns/index.ts";

/** Every suite `pnpm eval <name>` can run. Add a suite here. */
export const SUITES: Suite[] = [tutorTurns];
