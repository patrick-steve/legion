// Legion Cloud entry point.
//   APP_ID   Forge app id (the UUID in manifest app.id), required: FIT audience
//   PORT     default 8080
//   DB_PATH  SQLite file, default ./legion.db

import { createLegion } from "./legion.ts";

const appId = process.env.APP_ID?.replace(/^ari:cloud:ecosystem::app\//, "");
if (!appId) {
  console.error("APP_ID is required (the Forge app id from manifest.yml)");
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8080);
const log = {
  info: (object: unknown, message: string) => console.log(message, JSON.stringify(object)),
  warn: (object: unknown, message: string) => console.warn(message, JSON.stringify(object)),
};
const legion = createLegion({ appId, dbPath: process.env.DB_PATH ?? "legion.db", log });
legion.http.listen(port, () => {
  log.info({ port }, "[legion-cloud] listening");
  // Practice machines connect to this server like any Bridge would.
  legion.practice.start(`http://127.0.0.1:${port}`);
});

const stop = () => {
  log.info({}, "[legion-cloud] shutting down");
  void legion.close().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
