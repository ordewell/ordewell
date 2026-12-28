// The contract checks' own small harness: each promise is a name and a function that throws when it is broken.
export function run(promises) {
  let broken = 0;
  for (const [name, holds] of promises) {
    try {
      holds();
    } catch (error) {
      broken++;
      console.log(`broken: ${name}: ${error.message.split('\n')[0]}`);
    }
  }
  console.log(`${promises.length - broken} of ${promises.length} promises hold`);
  process.exitCode = broken ? 1 : 0;
}
