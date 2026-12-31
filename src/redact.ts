// Which keys hold a secret. Only keys inside changes and each metadata are
// matched: see encode.ts.

/** What is sent in place of a hidden value. */
export const redactedValue = "[redacted]";

// Always hidden. No setting removes one.
const builtInNames = ["password", "token", "secret", "pin", "bvn", "nin"];

/**
 * Returns a function that reports whether a key, or one of its words, is one of
 * the built-in names or the added ones, ignoring capitals. Spaces around an
 * added name are dropped, and so is a blank name. A name that is only part of a
 * word does not count.
 */
export function secretKeyMatcher(
  added: readonly string[],
): (key: string) => boolean {
  const names = [
    ...builtInNames,
    ...added.map((name) => name.trim()).filter((name) => name !== ""),
  ];
  const escaped = names.map((name) =>
    name.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"),
  );
  // With the flags i and u, capitals are compared by Unicode's simple case
  // folding.
  const pattern = new RegExp(`^(?:${escaped.join("|")})$`, "iu");
  return (key) =>
    pattern.test(key) || splitWords(key).some((word) => pattern.test(word));
}

// A word is an unbroken run of letters. A new one also starts at a capital that
// follows a small letter, as in accessToken, and at the last of several capitals
// when a small letter follows it, as in APIToken.
function splitWords(key: string): string[] {
  const words: string[] = [];
  let word = "";
  let last = "";
  const end = () => {
    if (word !== "") words.push(word);
    word = "";
    last = "";
  };
  const characters = Array.from(key);
  for (const [i, character] of characters.entries()) {
    if (!/\p{L}/u.test(character)) {
      end();
      continue;
    }
    if (
      /\p{Lu}/u.test(character) &&
      (/\p{Ll}/u.test(last) ||
        (/\p{Lu}/u.test(last) && /\p{Ll}/u.test(characters[i + 1] ?? "")))
    ) {
      end();
    }
    word += character;
    last = character;
  }
  end();
  return words;
}
