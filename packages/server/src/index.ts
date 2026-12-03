import { startServer } from "./app.js";

const port = Number(process.env.LOCALCREW_PORT ?? 4123);

startServer(port)
  .then(({ url }) => {
    console.log(`localcrew server listening at ${url}`);
  })
  .catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
