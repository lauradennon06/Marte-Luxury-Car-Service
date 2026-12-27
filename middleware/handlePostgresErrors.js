const ERRORS = {
  INVALID_TYPE: "22P02",
  UNIQUE_VIOLATION: "23505",
  FOREIGN_KEY_VIOLATION: "23503",
};

/** Uses PostgreSQL error codes to send slightly better error messages */
export default function handlePostgresErrors(err, req, res, next) {
  switch (err.code) {
    case "ACCEPTANCE_CONFLICT":
      return res.status(409).json({ error: "Card acceptance is processing or this ride has protected acceptance history." });
    case ERRORS.INVALID_TYPE:
      return res.status(400).send("Invalid input.");
    case ERRORS.FOREIGN_KEY_VIOLATION:
      return res.status(400).send("Invalid reference.");
    case ERRORS.UNIQUE_VIOLATION:
      return res.status(400).send("A matching record already exists.");
    default:
      next(err);
  }
}
