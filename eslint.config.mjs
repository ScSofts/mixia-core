import js from '@eslint/js'
import { defineConfig } from 'eslint/config'
import ts from 'typescript-eslint'
import documentation from './tooling/eslint/documentation.mjs'

/** Apply the shared TypeScript, documentation and control-flow rules to all maintained code. */
export default defineConfig(
    { ignores: ['**/dist/**', '.mixia/**'] },
    {
        files: ['**/*.{ts,js,mjs}'],
        extends: [js.configs.recommended, ts.configs.recommended],
        plugins: { mixia: { rules: { documentation } } },
        linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
        rules: {
            'mixia/documentation': 'error',
            curly: ['error', 'all'],
            'max-lines': ['error', 300],
            'no-restricted-syntax': [
                'error',
                {
                    selector: 'ClassDeclaration, ClassExpression',
                    message: 'Use functions and typed factories.',
                },
                {
                    selector:
                        ':matches(IfStatement, ForOfStatement, ForInStatement, ForStatement, WhileStatement) > BlockStatement > :matches(IfStatement, ForOfStatement, ForInStatement, ForStatement, WhileStatement)',
                    message: 'Extract nested control flow or use a guard clause.',
                },
            ],
        },
    },
)
