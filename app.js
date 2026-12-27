import express from "express";
const app = express();
export default app;

import usersRouter from "#routes/users";
import outboxRouter from "#routes/outbox";
import { isStaging, productionReady } from "#utils/staging";
import ridesRouter from "#routes/rides";
import paymentsRouter from "#routes/payments";
import webhooksRouter from "#routes/webhooks";
import getUserFromToken from "#middleware/getUserFromToken";
import handlePostgresErrors from "#middleware/handlePostgresErrors";
import cors from "cors";
import morgan from "morgan";

if (productionReady) {
  const host = new URL(process.env.BACKEND_URL).host;
  app.use((req, res, next) => {
    if (req.get("host") !== host) return res.sendStatus(403);
    next();
  });
}
app.use(cors({ origin: process.env.CORS_ORIGIN ?? /localhost/ }));

app.use(morgan(":method :status :response-time ms"));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Twilio callbacks use signatures instead of a user login.
app.use("/webhooks", webhooksRouter);

app.use(getUserFromToken);

app.get("/", (req, res) => res.send("Hello, World!"));

app.use("/users", usersRouter);
app.use("/rides", ridesRouter);
app.use("/payments", paymentsRouter);
if (isStaging) app.use("/staging/outbox", outboxRouter);

app.use(handlePostgresErrors);
app.use((err, req, res, next) => {
  console.error("Unhandled request error.");
  res.status(500).send("Sorry! Something went wrong.");
});
