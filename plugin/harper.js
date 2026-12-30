const DIALECT_BY_LANGUAGE = {
  auto: "American",
  en: "American",
  "en-us": "American",
  "en-gb": "British",
  "en-au": "Australian",
  "en-ca": "Canadian",
  "en-in": "Indian",
};

const KIND_META = {
  Agreement: ["grammar", "GRAMMAR"],
  BoundaryError: ["grammar", "GRAMMAR"],
  Grammar: ["grammar", "GRAMMAR"],
  WordOrder: ["grammar", "GRAMMAR"],
  Miscellaneous: ["grammar", "GRAMMAR"],
  Punctuation: ["grammar", "PUNCTUATION"],
  Capitalization: ["grammar", "TYPOGRAPHY"],
  Formatting: ["grammar", "TYPOGRAPHY"],
  Spelling: ["grammar", "SPELLING"],
  Typo: ["grammar", "SPELLING"],
  Eggcorn: ["grammar", "SPELLING"],
  Malapropism: ["grammar", "SPELLING"],
  Style: ["style", "STYLE"],
  Readability: ["style", "STYLE"],
  Redundancy: ["style", "STYLE"],
  Repetition: ["style", "STYLE"],
  Enhancement: ["style", "STYLE"],
  WordChoice: ["style", "STYLE"],
  Usage: ["style", "STYLE"],
  Nonstandard: ["style", "STYLE"],
  Regionalism: ["style", "STYLE"],
};

let modulesPromise = null;

function loadHarper() {
  if (!modulesPromise) {
    modulesPromise = Promise.all([import("harper.js"), import("harper.js/binary")]).then(
      ([harper, binaryModule]) => ({
        LocalLinter: harper.LocalLinter,
        Dialect: harper.Dialect,
        binary: binaryModule.binary,
      }),
    );
  }
  return modulesPromise;
}

function dialectNameFor(language) {
  const key = String(language ?? "auto").toLowerCase();
  const name = DIALECT_BY_LANGUAGE[key];
  if (!name) throw new Error(`Harper supports English only; unsupported language "${language}"`);
  return name;
}

function convertLint(lint) {
  const span = lint.span();
  const offset = span.start;
  const length = Math.max(0, span.end - span.start);
  span.free();
  const replacements = lint.suggestions().map((suggestion) => {
    const value = suggestion.get_replacement_text();
    suggestion.free();
    return { value };
  });
  const kind = lint.lint_kind();
  const [issueType, category] = KIND_META[kind] ?? ["grammar", "OTHER"];
  return {
    offset,
    length,
    replacements,
    rule: {
      id: `HARPER_${kind.toUpperCase()}`,
      issueType,
      category: { id: category },
    },
  };
}

export function createHarperClient({ language = "auto" } = {}) {
  let linterPromise = null;
  let linter = null;
  let currentDialect = null;
  let queue = Promise.resolve();

  function getLinter() {
    if (!linterPromise) {
      linterPromise = loadHarper()
        .then(async ({ LocalLinter, Dialect, binary }) => {
          const instance = new LocalLinter({ binary, dialect: Dialect.American });
          await instance.setup();
          linter = instance;
          currentDialect = "American";
          return instance;
        })
        .catch((error) => {
          linterPromise = null;
          throw error;
        });
    }
    return linterPromise;
  }

  function runExclusive(task) {
    const result = queue.then(task, task);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function check(text, timeoutMs = 5000) {
    if (!(timeoutMs > 0)) return Promise.reject(new Error("harper correction skipped: leg budget exhausted"));
    let dialectName;
    try {
      dialectName = dialectNameFor(language);
    } catch (error) {
      return Promise.reject(error);
    }
    return runExclusive(async () => {
      const { Dialect } = await loadHarper();
      const instance = await getLinter();
      if (currentDialect !== dialectName) {
        await instance.setDialect(Dialect[dialectName]);
        currentDialect = dialectName;
      }
      const lints = await instance.lint(text, { language: "plaintext" });
      try {
        return lints.map(convertLint);
      } finally {
        for (const lint of lints) lint.free();
      }
    });
  }

  function close() {
    return runExclusive(async () => {
      if (linter) await linter.dispose();
      linter = null;
      linterPromise = null;
      currentDialect = null;
    });
  }

  return { check, close };
}
