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

  // Bug: a word boundary was asked for after the name, and there is none after `?` or `!`.
  it.each([
    ['valid?', '  def valid?'],
    ['save!', '  def save!(options = {})'],
    ['build', '  def self.build(attributes)'],
  ])('finds the Ruby method %s in %j', (symbol, line) => {
    expect(defines(symbol, line, 'ruby')).toBe(true);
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
    ['build', '            build<Widget>(eager = true) {'],
    ['Listen', '  auto bound = Server::Listen(3);'],
    ['run', '    return run(task);'],
    ['valid?', '    return if valid?'],
  ])('does not take the call of %s in %j for a definition', (symbol, line) => {
    expect(defines(symbol, line)).toBe(false);
  });

  it('does not take a longer name for the one asked for', () => {
    expect(defines('Start', 'func (s *Server) StartAll() {')).toBe(false);
    expect(defines('start', '  restart(): void {')).toBe(false);
  });

  it('reads a long line without the end of a definition in one pass', () => {
    const started = Date.now();
    for (const line of ['start<a> '.repeat(50_000), `start(${'a): b '.repeat(50_000)}`, `int start(${'a) const b '.repeat(50_000)}`, 'A::'.repeat(100_000)]) {
      expect(defines('start', line)).toBe(false);
    }
    expect(Date.now() - started).toBeLessThan(2_000);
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
