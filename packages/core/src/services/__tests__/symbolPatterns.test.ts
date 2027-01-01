import { describe, expect, it } from 'vitest';
import { definitionPattern, languageForId, referencePattern } from '../symbolPatterns';

const defines = (symbol: string, line: string, language?: string) =>
  new RegExp(definitionPattern(symbol, language ? languageForId(language) : undefined)).test(line);

describe('definitionPattern', () => {
  it.each([
    ['computeTotal', 'export function computeTotal(items: Item[]): number {'],
    ['VerdictEngine', 'export abstract class VerdictEngine {'],
    ['onKey', '  onKey = (key: Key) => {'],
    ['add', 'static int add(int a, int b) {'],
    ['load', '    pub fn load(path: &Path) -> Result<Self> {'],
  ])('finds %s in %j', (symbol, line) => {
    expect(defines(symbol, line)).toBe(true);
  });

  // Bug: a method was found only when nothing stood between its parameters and its body, so find_symbol said
  // "None matched" of every Go method and of every TypeScript one with a return type.
  it.each([
    ['Start', 'func (s *Server) Start(ctx context.Context) error {', 'go'],
    ['Push', 'func (s Stack[T]) Push(v T) {', 'go'],
    ['start', '  async start(ctx: Context): Promise<void> {', 'typescript'],
    ['stop', '  private stop(): void {', 'typescript'],
    ['size', '  get size(): number {', 'typescript'],
    ['pick', '  static pick<K, V>(from: Map<K, V>, key: K): V {', 'typescript'],
    ['run', '  public void run() throws IOException {', 'jvm'],
    ['counts', '  public Map<String, Integer> counts() {', 'jvm'],
    ['toSlug', 'fun String.toSlug(): String = lowercase()', 'jvm'],
    ['Listen', 'void Server::Listen(int port) const {', 'c'],
    ['Server', 'Server::Server(int port) : port_(port) {', 'c'],
    ['size', '  int size() const override {', 'c'],
  ])('finds the method %s in %j', (symbol, line, language) => {
    expect(defines(symbol, line)).toBe(true);
    expect(defines(symbol, line, language)).toBe(true);
  });

  // Bug: the `{` had to stand on the same line, and the type apart from the name, so find_symbol said "None matched"
  // of most C and C# functions, and of any method with its parameters over several lines.
  it.each([
    ['parse', 'char *parse(const char *text) {', 'c'],
    ['parse', 'static struct node *parse(const char *text)', 'c'],
    ['main', 'int main(int argc, char **argv)', 'c'],
    ['main', 'int main(int argc,', 'c'],
    ['hash', 'uint32_t hash(const void *key, size_t len)\r', 'c'],
    ['Listen', 'void Server::Listen(int port) const', 'c'],
    ['Load', '        public async Task<List<Item>> Load(int id)\r', 'csharp'],
    ['Load', '    internal static Item Load(', 'csharp'],
    ['Area', '    public double Area(double r) => Math.PI * r * r;', 'csharp'],
    ['Circle', '    public Circle(double r) : base(r)', 'csharp'],
    ['run', '    public void run() throws IOException', 'jvm'],
    ['create', '  private async create(', 'typescript'],
  ])('finds %s in %j, whose body opens on a later line or stands against its type', (symbol, line, language) => {
    expect(defines(symbol, line)).toBe(true);
    expect(defines(symbol, line, language)).toBe(true);
  });

  // Bug: a word boundary was asked for after the name, and there is none after `?` or `!`.
  it.each([
    ['valid?', '  def valid?'],
    ['save!', '  def save!(options = {})'],
    ['build', '  def self.build(attributes)'],
  ])('finds the Ruby method %s in %j', (symbol, line) => {
    expect(defines(symbol, line, 'ruby')).toBe(true);
  });

  // Bug: only spaces could stand between a keyword and the name, so find_symbol said "None matched" of C macros, generic
  // Kotlin functions, Lua methods and generators with their parameters over several lines.
  it.each([
    ['MAX', '#define MAX(a, b) ((a) > (b) ? (a) : (b))', 'c'],
    ['Inject', 'public @interface Inject {', 'jvm'],
    ['walk', 'export function* walk(', 'typescript'],
    ['walk', 'function *walk(', 'typescript'],
    ['items', '  public function &items() {', 'php'],
    ['draw', 'function Button:draw()', 'lua'],
    ['draw', 'function ui.Button:draw()', 'lua'],
    ['lazyOf', 'fun <T> lazyOf(value: T): Lazy<T> = InitializedLazyImpl(value)', 'jvm'],
    ['fromJson', 'inline fun <reified T> Gson.fromJson(json: String): T =', 'jvm'],
    ['getOrPut', 'inline fun <K, V> MutableMap<K, V>.getOrPut(key: K, defaultValue: () -> V): V {', 'jvm'],
    ['orZero', 'fun <T> T?.orZero(): Int = 0', 'jvm'],
    ['Stack', 'impl<T> Stack<T> {', 'rust'],
  ])('finds %s in %j, set apart from its keyword by more than spaces', (symbol, line, language) => {
    expect(defines(symbol, line)).toBe(true);
    expect(defines(symbol, line, language)).toBe(true);
  });

  it.each([
    ['Start', '\tif err := s.Start(ctx); err != nil {'],
    ['Start', '\tgo Start(ctx)'],
    ['start', '    await start(ctx);'],
    ['start', '  start(ctx).then(() => {'],
    ['start', '  const started = ready ? start(ctx) : wait({'],
    ['start', '    case start(ctx): {'],
    ['start', '    case start(ctx): return {'],
    ['start', '    if (start(ctx)) {'],
    ['check', '    if check(x): found = {'],
    ['load', '    match Config::load(path) {'],
    ['start', 'await start(ctx)'],
    ['start', 'export default start(ctx)'],
    ['start', '  start('],
    ['start', '  return start('],
    ['start', '  const started = start('],
    ['start', '  static ready = start(ctx,'],
    ['start', '  int started = start(ctx,'],
    ['start', '  void start(ctx)'],
    ['start', 'void start(int port);'],
    ['start', '    public int Port = start(ctx)'],
    ['build', '            build<Widget>(eager = true) {'],
    ['Listen', '  auto bound = Server::Listen(3);'],
    ['run', '    return run(task);'],
    ['valid?', '    return if valid?'],
    ['string', 'void greet(const std::string& name);'],
    ['Options', 'Status Open(const leveldb::Options& options);'],
    ['vector', 'typedef std::vector<int> Ids;'],
    ['Circle', '    if let Shape::Circle { radius } = shape {'],
    ['assetfilesystem', 'package okio.assetfilesystem'],
    ['error_code', 'template <> struct formatter<std::error_code> {'],
    ['start', '  button:start()'],
    ['MAX', '#ifdef MAX'],
    ['Config', ' * @type Config'],
    ['T', 'fun <T> lazyOf(value: T) = value'],
    ['Lazy', 'fun <T> lazyOf(value: Lazy<T>) = value'],
  ])('does not take the call of %s in %j for a definition', (symbol, line) => {
    expect(defines(symbol, line)).toBe(false);
  });

  it.each([
    ['Builder', 'class VersionSet::Builder {'],
    ['Base', 'class Sinatra::Base'],
    ['orEmpty', 'inline fun String?.orEmpty(): String = this ?: ""'],
    ['second', 'val List<Int>.second get() = this[1]'],
  ])('finds %s, named with what it belongs to, in %j', (symbol, line) => {
    expect(defines(symbol, line)).toBe(true);
  });

  it('does not take a longer name for the one asked for', () => {
    expect(defines('Start', 'func (s *Server) StartAll() {')).toBe(false);
    expect(defines('start', '  restart(): void {')).toBe(false);
  });

  // No stopwatch: in one pass these megabyte lines take a moment on any machine, and a pattern that rescans the line
  // from each place in it takes minutes, far past the test's own limit (longer on Windows, vitest.shared.ts).
  it('reads a long line without the end of a definition in one pass', () => {
    const n = 100_000;
    for (const line of ['start<a> '.repeat(n), `start(${'a): b '.repeat(n)}`, `int start(${'a) const b '.repeat(n)}`, 'A::'.repeat(2 * n), `def ${'a.'.repeat(2 * n)}`,
      `void start(${') throws , '.repeat(n)};`, `void start(${', '.repeat(n)}x`, `void ${'a '.repeat(n)}`, `void start(,${' '.repeat(n)}x`,
      `fun ${'<a '.repeat(n)}`, 'fun <a> '.repeat(n), `function ${'a.'.repeat(2 * n)}`, 'function *'.repeat(n)]) {
      expect(defines('start', line)).toBe(false);
    }
  });
});

describe('referencePattern', () => {
  it('counts a name as a whole word', () => {
    expect('start(); restart(); start'.match(new RegExp(referencePattern('start'), 'g'))).toHaveLength(2);
  });

  it('counts a name that begins or ends in a character no word has', () => {
    expect('return if valid?\nsave! unless valid?'.match(new RegExp(referencePattern('valid?'), 'g'))).toHaveLength(2);
    expect('use($store); $store.set(1)'.match(new RegExp(referencePattern('$store'), 'g'))).toHaveLength(2);
  });
});
