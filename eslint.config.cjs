'use strict';

const nodeGlobals = {
    AbortController: 'readonly',
    AbortSignal: 'readonly',
    Buffer: 'readonly',
    URL: 'readonly',
    URLSearchParams: 'readonly',
    __dirname: 'readonly',
    __filename: 'readonly',
    clearInterval: 'readonly',
    clearTimeout: 'readonly',
    console: 'readonly',
    fetch: 'readonly',
    global: 'readonly',
    module: 'readonly',
    process: 'readonly',
    queueMicrotask: 'readonly',
    require: 'readonly',
    setImmediate: 'readonly',
    setInterval: 'readonly',
    setTimeout: 'readonly',
    structuredClone: 'readonly'
};

module.exports = [
    {
        ignores: [
            '**/node_modules/**',
            '_quarantine/**',
            'guard-v2/**',
            'ridgeline-*/**',
            'secure-channel/**',
            'src/core/events/interactionCreate.js',
            'src/core/interactions/buttonHandlers.js',
            'src/events/interactionHandler.js',
            'src/events/messageReactionAdd.js',
            'src/security/comress.js',
            'scripts/database/fix-all-mojibake.cjs',
            'src/dashboard/public/**',
            'src/web/public/**',
            'darklock/public/**',
            'darklock/views/**',
            'darklock/data/**',
            '**/backups/**',
            '**/dist/**',
            '**/build/**'
        ]
    },
    {
        files: [
            'src/**/*.js',
            'darklock/**/*.js',
            'file-protection/**/*.js',
            'scripts/**/*.js',
            'scripts/**/*.cjs',
            'scripts/**/*.mjs',
            'tests/security-regression.test.js'
        ],
        languageOptions: {
            ecmaVersion: 2023,
            sourceType: 'commonjs',
            globals: {
                ...nodeGlobals,
                afterAll: 'readonly',
                afterEach: 'readonly',
                beforeAll: 'readonly',
                beforeEach: 'readonly',
                describe: 'readonly',
                expect: 'readonly',
                jest: 'readonly',
                test: 'readonly'
            }
        },
        rules: {
            'constructor-super': 'error',
            'for-direction': 'error',
            'getter-return': 'error',
            'no-async-promise-executor': 'error',
            'no-class-assign': 'error',
            'no-const-assign': 'error',
            'no-dupe-args': 'error',
            'no-dupe-else-if': 'error',
            'no-dupe-keys': 'error',
            'no-duplicate-case': 'error',
            'no-ex-assign': 'error',
            'no-func-assign': 'error',
            'no-import-assign': 'error',
            'no-new-native-nonconstructor': 'error',
            'no-obj-calls': 'error',
            'no-self-assign': 'error',
            'no-setter-return': 'error',
            'no-undef': 'error',
            'no-unreachable': 'error',
            'no-unreachable-loop': 'error',
            'no-unsafe-finally': 'error',
            'no-unsafe-negation': 'error',
            'no-with': 'error',
            'require-yield': 'error',
            'use-isnan': 'error',
            'valid-typeof': 'error'
        }
    },
    {
        files: ['scripts/**/*.mjs'],
        languageOptions: {
            sourceType: 'module'
        }
    }
];
