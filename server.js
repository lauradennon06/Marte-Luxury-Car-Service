import app from "#app";

const PORT = process.env.PORT ?? 3000;

app.listen(PORT, process.env.APP_ENV === "staging" ? "127.0.0.1" : undefined, () => {
  console.log(`Listening on port ${PORT}...`);
});
