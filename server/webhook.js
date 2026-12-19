import { waitUntil } from "@vercel/functions";
import { defineHandler } from "nitro";
import application from "../src/index.js";
import { getDatabase } from "../src/vercel-runtime.js";

export default defineHandler(async event => {
  const DB = await getDatabase(process.env);
  return application.fetch(event.req, { ...process.env, DB }, { waitUntil });
});
