/**
 * ESLint: the rules that need a syntax tree.
 *
 * `scripts/lint.mjs` still owns the conventions that can be checked by reading
 * bytes — the byte-order mark, line endings, trailing whitespace, and the
 * AGENTS.md rules about `readline`, stdout and renderer access. That script says
 * a rule needing a parse tree belongs in a real tool; this is it.
 *
 * The baseline is `recommended` from ESLint and typescript-eslint: unused
 * bindings, unreachable code, promise and comparison mistakes, and the hook
 * order rules. No rule that needs the compiler's type information is enabled
 * yet — `tests/`, `scripts/` and `plugins/` belong to neither tsconfig, so a
 * project service spanning them would cost more than the rules would catch. They
 * can come once those trees have a tsconfig of their own.
 *
 * Errors fail the build; warnings are for the reader. `react-hooks/exhaustive-deps`
 * is a warning on purpose: adding the dependency it asks for changes behaviour,
 * so it is a decision for whoever touches the effect, not a gate.
 *
 *   npm run lint        # scripts/lint.mjs, then this
 *   npm run lint:eslint # this alone, while fixing a file
 */
import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

/** The renderer and the remote page: browser globals, hooks rules. */
const browser = ['src/renderer/**/*.{ts,tsx}', 'src/remote/**/*.{ts,tsx}']

/** Everything that runs in the main process, the preload, or in Node tooling. */
const node = [
  'src/main/**/*.ts',
  'src/preload/**/*.ts',
  'src/shared/**/*.ts',
  'tests/**/*.{ts,mjs,cjs}',
  'scripts/**/*.{mjs,cjs,js}',
  'plugins/**/*.ts',
  // A plugin may ship Node scripts of its own (a load check, a smoke test);
  // they are not part of a tsconfig, but they are programs, not page code.
  'plugins/**/*.{mjs,cjs,js}',
  '*.config.{ts,mjs}'
]

export default tseslint.config(
  {
    ignores: [
      'node_modules/',
      'out/',
      'dist/',
      'release/',
      'build/',
      'output/',
      '.vite/',
      '.playwright-cli/',
      '.playwright-mcp/',
      '.pi-desktop-build/',
      // Working files from an investigation, ignored by git as well.
      '.tmp*',
      // Agent teamwork scratch (gitignored): a sibling worktree carries its own
      // tsconfig, and two candidate roots make every config file inside it a
      // parse error for the whole run.
      '.agents/',
      // The same rule for the worktrees Claude Code keeps under the project.
      // They are agent scratch outside the repository's sources, and linting
      // them turns the whole run into a tsconfigRootDir parse error. The repo
      // linter skips `.claude` for the same reason.
      '.claude/worktrees/'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
    rules: {
      // `catch {}` is used where the failure is already reported by whoever
      // asked for the work; the empty block is the statement of that, not an
      // oversight. An empty `if`/`for` body stays an error.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // An underscore is the deliberate "not used here" spelling, and a rest
      // sibling is how a property is dropped before something is written back.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'none',
          ignoreRestSiblings: true
        }
      ],
      // The main process reports through `console.error`/`console.warn` on
      // purpose (stderr is diagnostics); the renderer has its own toast.
      'no-console': 'off',
      // Terminal and stream handling strip escape sequences with the control
      // characters they are made of; that is the one place a control class is
      // the intent rather than a mistake.
      'no-control-regex': 'off'
    }
  },
  {
    files: node,
    languageOptions: { globals: globals.node }
  },
  {
    files: browser,
    languageOptions: { globals: globals.browser }
  },
  {
    // The renderer regression suite is a Node driver that also holds the
    // function it stringifies into the page, so both sets of globals answer to
    // one file.
    files: ['tests/ui-regressions.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } }
  },
  {
    // The composer input instrument is the same shape: a Node driver whose
    // `probe` function is stringified into the isolated renderer.
    files: ['scripts/perf/composer-input.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } }
  },
  {
    // A probe injected into the page, and the script that paints the startup
    // screen before React: browser code that lives outside `src/renderer`.
    files: ['scripts/verify-update/probe.js', 'src/renderer/public/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.browser,
        // Substituted by the verification script before the probe is injected.
        __MANUAL_CHECK__: 'readonly',
        __CLOSE_SETTINGS__: 'readonly'
      }
    }
  },
  {
    // The phone companion's service worker: a classic worker the page registers
    // only when the origin is secure, so it runs against worker globals rather
    // than window's (and has no DOM at all).
    files: ['src/remote/public/sw.js'],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
        ...globals.browser
      }
    }
  },
  {
    // Tests build fixtures out of partial stand-ins for the bridge, the window
    // and Pi's records; writing the cast out in full would drown the case.
    files: ['tests/**'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' }
  },
  {
    // A `.cjs` file is CommonJS by definition: `require` is its import.
    files: ['**/*.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' }
  },
  {
    files: browser,
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn'
    }
  },
  {
    // AGENTS.md: the main process is the app's server.
    //
    // A synchronous child process blocks the whole process, so every IPC the
    // window is waiting for waits with it. The private-data-folder check used
    // to run that way at module scope and held the process for about 330 ms
    // before the window could exist. One file keeps a synchronous call, with a
    // reason, and the block after this one exempts it.
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts'],
    ignores: ['src/main/settings.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.name=/^(execFileSync|execSync|spawnSync)$/]',
          message:
            "The main process is the app's server, and the preload runs before the page's scripts: a synchronous child process blocks every IPC the window is waiting for, and in the preload it delays the first paint. Use the asynchronous form."
        }
      ]
    }
  },
  {
    // The one synchronous call that stays, and why.
    //
    // `settings.ts` keeps the synchronous folder check because the tests call
    // it directly; the launch awaits the asynchronous pass instead, and the
    // rule above refuses that import in the main process.
    files: ['src/main/settings.ts'],
    rules: { 'no-restricted-syntax': 'off' }
  },
  {
    // AGENTS.md, non-negotiable 1: Pi's JSONL is split on bytes in rpc-client.ts.
    // `readline` treats U+2028/U+2029 as line breaks and corrupts records, so the
    // import is refused at the place it would be written.
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'readline',
              message: 'The Pi protocol is split on bytes in rpc-client.ts; readline corrupts JSON strings.'
            },
            {
              name: 'node:readline',
              message: 'The Pi protocol is split on bytes in rpc-client.ts; readline corrupts JSON strings.'
            },
            {
              name: 'node:readline/promises',
              message: 'The Pi protocol is split on bytes in rpc-client.ts; readline corrupts JSON strings.'
            }
          ],
          patterns: [
            {
              // The launch must not block on a child process. The
              // private-data-folder check used to run synchronously at module
              // scope, which held the main process for about 330 ms before
              // the window could exist. The launch now awaits the
              // asynchronous pass, so the check overlaps Electron's own
              // start-up; importing the synchronous one would put that wait
              // back in front of the window.
              group: ['**/settings'],
              importNames: ['secureUserDataDirectory'],
              message:
                'The launch awaits secureUserDataDirectoryAsync so the check overlaps Electron\'s start-up; the synchronous pass holds the main process before the window exists.'
            }
          ]
        }
      ]
    }
  }
)
