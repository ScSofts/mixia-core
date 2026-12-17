/** Locate the declaration a reader sees, including an enclosing export or property. */
function declaration(node) {
    const parent = node.parent
    if (parent.type === 'VariableDeclarator') {
        return parent.parent
    }
    if (['Property', 'AssignmentExpression', 'ReturnStatement'].includes(parent.type)) {
        return parent
    }
    return node
}

/** Require a description directly above a callable, method signature or module export. */
function create(context) {
    const source = context.sourceCode
    const reported = new Set()

    /** Check the outer declaration once, even if both function and export visitors reach it. */
    function requireComment(node) {
        const target = node.parent.type === 'ExportNamedDeclaration' ? node.parent : node
        if (reported.has(target)) {
            return
        }
        reported.add(target)
        const comment = source.getCommentsBefore(target).at(-1)
        if (comment && comment.loc.end.line === target.loc.start.line - 1 && /\p{L}/u.test(comment.value)) {
            return
        }
        context.report({ node: target, messageId: 'missing' })
    }

    /** Inline arguments share their surrounding operation's description. Check individually bound functions. */
    function callable(node) {
        const target = declaration(node)
        if (target !== node || node.id || node.type === 'FunctionDeclaration') {
            requireComment(target)
        }
    }

    return {
        FunctionDeclaration: callable,
        FunctionExpression: callable,
        ArrowFunctionExpression: callable,
        TSMethodSignature: requireComment,
        ExportNamedDeclaration: requireComment,
        ExportAllDeclaration: requireComment,
        ExportDefaultDeclaration: requireComment,
    }
}

/** Make the project documentation requirement available to ESLint without a separate plugin dependency. */
export default {
    meta: {
        type: 'suggestion',
        schema: [],
        messages: { missing: 'Add a comment describing this function or export on the line above.' },
    },
    create,
}
