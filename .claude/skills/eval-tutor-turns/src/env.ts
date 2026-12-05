import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The backend env (Supabase, LangSmith), as the server's CLI jobs read it. The shell wins over the files. */
for (const file of [".env.local", ".env"]) {
  const path = fileURLToPath(new URL(`../../../../services/api/${file}`, import.meta.url));
  if (existsSync(path)) process.loadEnvFile(path);
}

/** The repo's gitignored `.local/eval/tutor-lesson-turns/`: learner data, never committed. */
export const LOCAL_DIR = fileURLToPath(new URL("../../../../.local/eval/tutor-lesson-turns/", import.meta.url));
