/**
 * Removes MongoDB operators ("$gt", "$ne", "$where"…) from anything a client
 * sends: body, query string and route params.
 *
 * Without this, a login sent as {"email": {"$ne": null}} reaches
 * User.findOne({ email }) as a query operator instead of a value — the classic
 * NoSQL injection. Real data never has keys starting with "$", so stripping
 * them changes nothing for genuine requests.
 */
const strip = (value, depth = 0) => {
  if (depth > 20 || value === null || typeof value !== "object") return value;
  if (Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = strip(value[i], depth + 1);
    return value;
  }
  for (const key of Object.keys(value)) {
    if (key.startsWith("$") || key === "__proto__" || key === "constructor" || key === "prototype") {
      delete value[key];
    } else {
      value[key] = strip(value[key], depth + 1);
    }
  }
  return value;
};

const stripOperators = (req, res, next) => {
  if (req.body) strip(req.body);
  if (req.query) strip(req.query);
  if (req.params) strip(req.params);
  next();
};

module.exports = { stripOperators, strip };
