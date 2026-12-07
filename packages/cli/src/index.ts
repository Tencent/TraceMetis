export interface CliOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

const HELP = `TraceMetis — toward agent comprehensibility.

Usage: tracemetis [--help | --version]
       tracemetis web [--port 8765] [--open]
         Start the local web app: find sessions, run analyses, watch trees grow, edit settings.
       tracemetis sessions list | scan | import <file.jsonl> [--format <format>]
       tracemetis config <key> [<value>]
       tracemetis config --help
       tracemetis trajectory <format> <file.jsonl> [--work-dir <directory>]
       tracemetis analyze <format> <trace.jsonl> --out <directory>
         [--agent <agent>] [--model <model>] [--<stage>-agent <agent>] [--<stage>-model <model>]
         [--material <file>] [--resume] [--watch | --finish] [--no-web]
         Run the complete AnyAgent pipeline; see analyze --help for all options.
       tracemetis export <analysis-directory> [--out <page.html>] [--title <title>]
         Write an offline page with the tree, its details and timeline replay.
       tracemetis upgrade [--check]
         Install the latest release from npm; --check only reports whether there is one.

       tracemetis analyze-goals <format> <trace.jsonl> --out <session.goals.json>
         [--standards-dir <repo>] [--engine cli|anyagent] [--rounds 3] [--watch | --finish] [--material <path>]
         [--agent claude|codex|pi|cursor|codebuddy|antigravity] [--model <model>] [--<stage>-agent <agent>] [--<stage>-model <model>]
         [--no-names] [--run-dir <directory>] [--resume]
       tracemetis goals <actions.jsonl> --candidate <snapshot.json> --out <session.goals.json>
       tracemetis generate-presentation <session.goals.json> --actions <actions.jsonl>
         --out <presentation.json> --run-dir <directory> [--html <session.html>]
         [--model <model>] [--agent claude|codex|pi|cursor|codebuddy|antigravity] [--events <events.jsonl>] [--display <display.json>] [--material <file>] [--resume]

<format> is claude-code, codex, cursor, workbuddy, antigravity or pi.
Analyze trajectories in incremental batches. Use --finish when the run has ended,
--watch for continuous reads, and --resume --run-dir <directory> to continue.
The trajectory command extracts actions and resumes automatically after an append.
The work directory defaults to ~/.tracemetis. Override with TRACEMETIS_WORK_DIR
or --work-dir (takes precedence). Commands in a terminal look for a new release once
a day in the background; TRACEMETIS_NO_UPDATE_CHECK=1 turns that off.
`;

export function runCli(
  args: readonly string[],
  version: string,
  output: CliOutput,
): number | Promise<number> {
  if (args[0] && CHECKED.has(args[0]))
    return import('./environment.js')
      .then(({ checkEnvironment }) => checkEnvironment(args, output))
      .then((refused) => refused ?? dispatch(args, version, output));
  return dispatch(args, version, output);
}

/** Commands that write the work directory or remove their own files. */
const CHECKED = new Set([
  'web',
  'analyze',
  'analyze-goals',
  'generate-presentation',
  'trajectory',
  'sessions',
]);

function dispatch(
  args: readonly string[],
  version: string,
  output: CliOutput,
): number | Promise<number> {
  if (args[0] === 'analyze') {
    return Promise.all([
      import('./analysis.js'),
      import('./service.js'),
      import('./paths.js'),
    ]).then(([{ runAnalysis }, { announceAnalysis }, { defaultWorkDirectory }]) =>
      runAnalysis(args.slice(1), output, {
        announce: (start) =>
          announceAnalysis(start, output, { workDirectory: defaultWorkDirectory(), version }),
      }),
    );
  }
  if (args[0] === 'web') {
    return import('./service.js').then(({ runWeb }) => runWeb(args.slice(1), output, version));
  }
  if (args[0] === 'sessions') {
    return import('./commands.js').then(({ runSessions }) => runSessions(args.slice(1), output));
  }
  if (args[0] === 'export') {
    return import('./commands.js').then(({ runExport }) => runExport(args.slice(1), output));
  }
  if (args[0] === 'upgrade') {
    return import('./upgrade.js').then(({ runUpgrade }) =>
      runUpgrade(args.slice(1), output, version),
    );
  }
  if (args[0] === 'generate-presentation') {
    return import('./presentation.js').then(({ runPresentation }) =>
      runPresentation(args.slice(1), output),
    );
  }
  if (args[0] === 'config') {
    return import('./config.js').then(({ runConfig }) => runConfig(args.slice(1), output));
  }
  if (args[0] === 'analyze-goals') {
    return import('./analyze.js').then(({ runGoalAnalysis }) =>
      runGoalAnalysis(args.slice(1), output),
    );
  }
  if (args[0] === 'goals') {
    return import('./goals.js').then(({ runGoals }) => runGoals(args.slice(1), output));
  }
  if (args[0] === 'trajectory') {
    return import('./trajectory.js').then(({ runTrajectory }) =>
      runTrajectory(args.slice(1), output),
    );
  }
  if (args.length === 0 || (args.length === 1 && ['--help', '-h'].includes(args[0]!))) {
    output.stdout(HELP);
    return 0;
  }
  if (args.length === 1 && ['--version', '-v'].includes(args[0]!)) {
    output.stdout(`${version}\n`);
    return 0;
  }
  output.stderr('TraceMetis: unknown command. Use --help.\n');
  return 2;
}
