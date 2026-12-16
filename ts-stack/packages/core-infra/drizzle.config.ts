import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  tablesFilter: ["sessions", "messages", "approval_requests", "rag_documents", "push_devices"],
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "",
  },
});
