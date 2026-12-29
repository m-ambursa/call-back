import { execSync } from "node:child_process";

export default function setup(): void {
  try {
    process.loadEnvFile();
  } catch {
    // CI provides the variables directly.
  }
  const url =
    process.env.TEST_DATABASE_URL ?? "postgresql://callbook:callbook@127.0.0.1:5440/callbook_test";
  execSync("npx prisma migrate deploy", {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });
}
