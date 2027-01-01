/**
 * Definition-shaped search patterns for the `find_symbol` tool.
 *
 * Plain `grep` is bad at the question the planner actually asks. Searching for
 * `VerdictEngine` returns every import, call site, comment and string alongside
 * the one line that defines it, and with a hard result cap the definition is
 * often not even in the returned page. `find_symbol` spends the budget on
 * declarations first and reports references as a count plus a sample.
 *
 * This is deliberately regex over a real parser. An LSP-grade answer would mean
 * shipping per-language servers and waiting for them to index — the wrong trade
 * for the half of the architecture whose whole point is being cheap and fast.
 * The planner needs to scope tasks ("defined here, used across ~14 files in 3
 * packages"), not to prove rename-safety; that is the runner's job, and runners
 * have their own tools.
 *
 * Patterns target the Rust regex syntax ripgrep uses: non-capturing groups and
 * `\b` are available, lookaround and backreferences are not.
 */

export interface SymbolLanguage {
  id: string;
  extensions: string[];
  /** Keywords that introduce a declaration in `kw Name` position. */
  keywords: string[];
}

export const SYMBOL_LANGUAGES: SymbolLanguage[] = [
  {
    id: 'typescript',
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    keywords: ['function', 'class', 'interface', 'type', 'enum', 'const', 'let', 'var', 'namespace', 'module'],
  },
  { id: 'python', extensions: ['.py', '.pyi'], keywords: ['def', 'class'] },
  { id: 'go', extensions: ['.go'], keywords: ['func', 'type', 'var', 'const', 'package'] },
  {
    id: 'rust',
    extensions: ['.rs'],
    keywords: ['fn', 'struct', 'enum', 'trait', 'type', 'const', 'static', 'mod', 'impl', 'union', 'macro_rules!'],
  },
  {
    id: 'jvm',
    extensions: ['.java', '.kt', '.kts', '.scala', '.groovy'],
    keywords: ['class', 'interface', 'enum', 'record', 'object', 'trait', 'val', 'var', 'fun', 'def'],
  },
  {
    id: 'csharp',
    extensions: ['.cs', '.fs', '.fsi'],
    keywords: ['class', 'interface', 'enum', 'struct', 'record', 'namespace', 'delegate', 'let', 'type'],
  },
  {
    id: 'c',
    extensions: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx', '.m', '.mm'],
    keywords: ['struct', 'class', 'enum', 'union', 'typedef', 'namespace', 'define'],
  },
  { id: 'ruby', extensions: ['.rb', '.rake', '.gemspec'], keywords: ['def', 'class', 'module'] },
  { id: 'php', extensions: ['.php'], keywords: ['function', 'class', 'interface', 'trait', 'enum', 'const'] },
  {
    id: 'swift',
    extensions: ['.swift'],
    keywords: ['func', 'class', 'struct', 'enum', 'protocol', 'extension', 'var', 'let', 'typealias'],
  },
  { id: 'elixir', extensions: ['.ex', '.exs'], keywords: ['def', 'defp', 'defmodule', 'defstruct', 'defmacro'] },
  { id: 'shell', extensions: ['.sh', '.bash', '.zsh'], keywords: ['function'] },
  { id: 'lua', extensions: ['.lua'], keywords: ['function', 'local'] },
  { id: 'dart', extensions: ['.dart'], keywords: ['class', 'enum', 'mixin', 'typedef', 'extension', 'var', 'final'] },
];

/** Escape a symbol so it is matched literally inside a generated pattern. */
export function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function languageForId(id: string): SymbolLanguage | undefined {
  const wanted = id.trim().toLowerCase();
  return SYMBOL_LANGUAGES.find((l) => l.id === wanted)
    ?? SYMBOL_LANGUAGES.find((l) => l.extensions.includes(wanted.startsWith('.') ? wanted : `.${wanted}`));
}

/** The `--glob` filter that narrows a search to one language's files. */
export function includeGlobFor(language: SymbolLanguage): string {
  return language.extensions.length === 1
    ? `*${language.extensions[0]}`
    : `*{${language.extensions.map((e) => e.slice(1)).join(',')}}`;
}

function allKeywords(): string[] {
  return [...new Set(SYMBOL_LANGUAGES.flatMap((l) => l.keywords))];
}

/**
 * After these a definition may name what it belongs to (`def self.run`, `fun String.toSlug`, `class A::B`). After any
 * other keyword a qualified name is one being used: `const std::string&`, `let Enum::Variant(x)`, `package a.b.c`.
 */
const QUALIFYING_KEYWORDS = new Set(['def', 'defmodule', 'fun', 'function', 'class', 'struct', 'module', 'namespace', 'extension', 'val', 'var']);

/** What may stand before a method whose return type follows its parameters: no `if`, `case` or `return`, which stand before a call. */
const METHOD_MODIFIERS = ['public', 'private', 'protected', 'static', 'async', 'override', 'abstract', 'final', 'get', 'set', 'explicit', 'inline', 'constexpr'];

/** What a line that only a definition begins with opens on: shape 7 has no `{` to go by. */
const DECLARATION_OPENERS = ['public', 'private', 'protected', 'internal', 'static', 'virtual', 'override', 'abstract', 'sealed', 'extern', 'inline'];
const C_TYPES = ['void', 'bool', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'const', 'struct', 'enum', 'union'];

/**
 * Declarations with something between the keyword and the name, or against the keyword, each in a form that only a
 * definition has: C's `#define Name`, Java's `@interface Name`, a generator's `function* Name`, PHP's `function &Name`,
 * Lua's `function M:Name`, and the type parameters of Kotlin's `fun <T> Name` and Rust's `impl<T> Name`. Kotlin's may
 * run on into the type it extends, `fun <K, V> Map<K, V>.Name`; they are bounded as `typeArgs` is.
 */
const MARKED_DECLARATIONS = [
  '#define\\s+',
  '@interface\\s+',
  'function\\s*[*&]\\s*',
  'function\\s+(?:\\w+\\.)*\\w+:',
  '(?:fun|val|var|impl)\\s*<[^()]{0,160}>(?:\\s+(?:\\w+\\??\\.)*|\\??\\.)',
].join('|');

/** `\b` on the side of a name that ends in a word character; beside `valid?`, `save!` or `$store` it would ask for one that is not there. */
const nameStart = (symbol: string): string => (/^\w/.test(symbol) ? '\\b' : '');
const nameEnd = (symbol: string): string => (/\w$/.test(symbol) ? '\\b' : '');

/**
 * Build the definition pattern for `symbol`. These shapes cover essentially
 * every mainstream language:
 *
 *   1. `keyword Name`            — declarations across all of them, `def self.Name`, `fun Type.Name` and
 *                                  `fun <T> Name` too
 *   2. `Name = function|(`       — assigned function expressions and arrows
 *   3. `… Name(args) {`          — C/Java-style bodies with a return type before the name
 *   4. `Name(args): Type {`      — TypeScript methods, and C++ constructors with an initializer list
 *   5. `func (r Type) Name(`     — Go methods
 *   6. `Type::Name(args) {`      — C++ members defined outside the class; only unindented, as an
 *                                  indented one is as likely Rust's `match Type::name(x) {`
 *   7. `static int Name(args)`   — a body opened on the next line, parameters over several lines, or C#'s `=>`; only
 *                                  after a modifier, or unindented after a C type, as nothing else tells it from a call
 *
 * Passing a `language` narrows shape 1 to that language's keywords, which cuts
 * cross-language noise in polyglot repos.
 */
export function definitionPattern(symbol: string, language?: SymbolLanguage): string {
  const name = escapeRegex(symbol);
  const end = nameEnd(symbol);
  const keywords = language?.keywords ?? allKeywords();
  const oneOf = (words: string[]) => words.map(escapeRegex).join('|');
  // `Type.`, `Type<T>::` or `String?.`; a `<` left open is a template argument (`formatter<std::byte>`), not an owner.
  const owner = '(?:\\w+(?:<[\\w<>?]*>)?\\??(?:\\.|::))';
  const qualifying = keywords.filter((k) => QUALIFYING_KEYWORDS.has(k));

  const declaration = `(?:^|[\\s(,;])(?:(?:${oneOf(keywords)})\\s+|(?:${oneOf(qualifying)})\\s+${owner}+|${MARKED_DECLARATIONS})${name}${end}`;
  const assignment = `${nameStart(symbol)}${name}\\s*[:=]\\s*(?:async\\s+)?(?:function\\b|\\()`;
  const word = '[\\w<>\\[\\]*&:.~,?]+[\\t ]+';
  // Bounded, so that on a long minified line a backtracking grep does no more than read it.
  const typeArgs = '(?:<[^()]{0,160}>)?';
  const rest = '[^;{]{0,160}';
  const args = '[\\t ]*\\([^;{]*\\)[\\t ]*';
  const opens = `${args}(?:(?:const|noexcept|override|final|throws)\\b${rest})?\\{`;
  // With nothing before it, `name<T>(x) {` is Kotlin's call with a lambda.
  // A C pointer's star may stand against the name: `char *name(`.
  const body = `^[\\t ]*(?:(?:${word})+[*&]*${name}${typeArgs}|${name})${opens}`;
  const typedAfter = `^[\\t ]*(?:(?:${METHOD_MODIFIERS.join('|')})[\\t ]+)*(?:\\w+::)*${name}${typeArgs}${args}:[\\t ]*[^\\s;{:]${rest}\\{`;
  const receiver = `^func[\\t ]*\\([^)]*\\)[\\t ]*${name}${end}`;
  const member = `^(?:${word})*(?:[\\w<>]+::)+${name}${opens}`;

  const opener = `(?:[\\t ]*(?:${DECLARATION_OPENERS.join('|')})|${C_TYPES.join('|')}|\\w+_t)[\\t ]+`;
  const after = `\\)(?:[\\t ]*(?:const|noexcept|override|final)\\b)*(?:[\\t ]*throws\\b${rest})?`;
  const unopened = `^${opener}(?:${word})*[*&]*(?:\\w+::)*${name}${typeArgs}[\\t ]*\\((?:\\s*$|[^;{]*(?:=>|,\\s*$|${after}\\s*$))`;

  return [declaration, assignment, body, typedAfter, receiver, member, unopened].join('|');
}

/** Every mention of the symbol as a whole word — the reference side of the report. */
export function referencePattern(symbol: string): string {
  return `${nameStart(symbol)}${escapeRegex(symbol)}${nameEnd(symbol)}`;
}
