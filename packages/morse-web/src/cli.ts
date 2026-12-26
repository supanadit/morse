import { red, runCli } from './commands.js';

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${red('morse:')} ${message}`);
    process.exitCode = 1;
  });
