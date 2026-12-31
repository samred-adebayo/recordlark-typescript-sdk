// The service's rule for numbers. testdata/numbers/table.json is the Go SDK's
// table, and keeps the two in step.

/** The reason for a number that would not be kept as it is. */
export const inexactNumber =
  "is a number that cannot be kept exactly; send it as a string";

/**
 * Reports whether a JavaScript number can be sent: it is finite and no further
 * from zero than 2^53 - 1. Beyond that, a whole number may already have lost
 * digits before it got here.
 */
export function isExactNumber(value: number): boolean {
  return Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

/**
 * Reports whether the canonical form (RFC 8785) of the JSON number in text has
 * the same value as the text.
 */
export function isExactNumberText(text: string): boolean {
  const written = splitNumber(text);
  // Zero is zero whatever its exponent says.
  if (written.digits === "") return true;
  if (!written.inRange) return false;
  // A number too big gives infinity, and one too small gives 0.
  const value = Number(text);
  if (!Number.isFinite(value) || value === 0) return false;
  // String gives the canonical form of a number.
  const canonical = splitNumber(String(value));
  return (
    written.digits === canonical.digits && written.power === canonical.power
  );
}

// Splits the text of a JSON number, without its sign, into digits with no zero
// at either end and the power of ten to multiply them by. Zero has no digits.
// inRange is false if the exponent is outside a 32-bit integer, and then power
// means nothing.
function splitNumber(text: string) {
  const [mantissa = "", exponentText = "0"] = text
    .replace(/^-/, "")
    .split(/e/i);
  const [whole = "", fraction = ""] = mantissa.split(".");
  const all = (whole + fraction).replace(/^0+/, "");
  // Not /0+$/, which takes very long on a long run of zeros inside a number.
  let end = all.length;
  while (all[end - 1] === "0") end--;
  const exponent = Number(exponentText);
  return {
    digits: all.slice(0, end),
    power: exponent + (all.length - end) - fraction.length,
    inRange: exponent >= -(2 ** 31) && exponent < 2 ** 31,
  };
}
