// A stand-in for the system's ssh: says its arguments on stderr, then either
// echoes the script it was given on stdin, or (for -N) holds a forward open
// until it is stopped.
process.stderr.write(`${JSON.stringify(process.argv.slice(2))}\n`);
if (process.argv.includes('-N')) {
  setInterval(() => {}, 1000);
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => { process.stdout.write(input); process.exit(3); });
}
